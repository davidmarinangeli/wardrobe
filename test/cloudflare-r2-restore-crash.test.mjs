import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { withArchiveWriteLease } from "../scripts/archive-coordinator.mjs";
import { buildArchiveInventory } from "../scripts/archive-store.mjs";
import { createR2ArchiveManager } from "../scripts/cloudflare-r2-archive.mjs";
import { readRestoreIntent } from "../scripts/cloudflare-r2-recovery.mjs";
import { readR2SyncState } from "../scripts/cloudflare-r2-sync.mjs";
import { seedPopulated, tempDir } from "./helpers/r2-archive-fixture.mjs";
import { fakeS3, makeWorker, r2Env, testClientFactory } from "./helpers/r2-sync-harness.mjs";

const CHILD = fileURLToPath(new URL("./helpers/r2-restore-child.mjs", import.meta.url));
const CONTROL = new Set(["archive-metadata.json", "browser-state.json"]);
const content = (inventory) => inventory.files.filter((file) => !CONTROL.has(file.path));

async function node(t, fake, dataDir) {
  const { worker, config, now } = makeWorker(t, { dataDir, fake });
  const manager = createR2ArchiveManager({ dataDir, worker, getConfig: () => config, clientFactory: testClientFactory, now });
  await manager.init();
  t.after(() => manager.stop());
  return { worker, manager, config };
}

async function publish(t, fake, count = 4) {
  const dataDir = await tempDir(t);
  await seedPopulated(dataDir, { count, tag: "remote" });
  const a = await node(t, fake, dataDir);
  const preview = await a.manager.preview("activation");
  await a.manager.choose({ actionToken: preview.actionToken, choice: "use-local", operation: "activation" });
  await a.worker.runOnce();
  return { ...a, dataDir };
}

async function settle(manager, stages) {
  for (let i = 0; i < 1_000; i += 1) {
    const status = await manager.status();
    if (status && stages.includes(status.stage)) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("did not settle");
}

test("a download interrupted by a restart is offered for resume and never re-downloads verified files", async (t) => {
  const fake = await fakeS3(t);
  const a = await publish(t, fake, 6);
  const bDir = await tempDir(t);
  const b = await node(t, fake, bDir);
  const preview = await b.manager.preview("activation");
  assert.equal(preview.decision, "r2_to_empty");
  let gets = 0;
  fake.fail({ op: "get", key: (key) => key.includes("objects/sha256") && ++gets === 4, kind: "hang" });
  await b.manager.choose({ actionToken: preview.actionToken, choice: "use-r2", operation: "activation" });
  for (let i = 0; i < 500 && gets < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  // Let the three answered downloads finish writing and verifying.
  for (let i = 0; i < 200 && ((await b.manager.status())?.transfer?.doneFiles || 0) < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  // The sidecar restarts (a configuration save): manager and worker stop.
  await b.manager.stop();
  await b.worker.stop();
  assert.ok(await readRestoreIntent(bDir), "the consent survives");
  assert.deepEqual((await buildArchiveInventory(bDir)).files, [], "the local archive is untouched");

  // "Restart": a new manager reports the interrupted restore and does not resume on its own.
  const restarted = await node(t, fake, bDir);
  const status = await restarted.manager.status();
  assert.equal(status.stage, "interrupted");
  assert.equal(status.resumable, true);
  fake.resetCounts();
  await restarted.manager.resume();
  const done = await settle(restarted.manager, ["complete", "failed", "recovery_required"]);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
  const blobGets = fake.log.filter((entry) => entry.op === "get" && entry.key.includes("objects/sha256")).length;
  const total = new Set((await buildArchiveInventory(a.dataDir)).files.map((file) => file.sha256)).size;
  assert.ok(blobGets < total, `downloads after resume: ${blobGets} of ${total}`);
  assert.deepEqual(content(await buildArchiveInventory(bDir)), content(await buildArchiveInventory(a.dataDir)));
  assert.equal((await readR2SyncState(bDir)).enabled, true);
  await restarted.worker.runOnce();
});

test("abandon removes the staging and the consent", async (t) => {
  const fake = await fakeS3(t);
  await publish(t, fake, 3);
  const bDir = await tempDir(t);
  const b = await node(t, fake, bDir);
  const preview = await b.manager.preview("activation");
  fake.fail({ op: "get", key: /objects\/sha256/, kind: "hang" });
  await b.manager.choose({ actionToken: preview.actionToken, choice: "use-r2", operation: "activation" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await b.manager.stop();
  await b.worker.stop();
  const restarted = await node(t, fake, bDir);
  assert.equal((await restarted.manager.abandon()).status, "abandoned");
  assert.equal(await readRestoreIntent(bDir), null);
  assert.deepEqual((await readdir(path.join(bDir, ".cloudflare-r2", "restore"))).filter((name) => name !== "preview"), []);
  assert.equal(await restarted.manager.status(), null);
});

function runChild(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

test("a crash at swap boundaries is resolved at startup: rollback or finalization, never a mixed archive", async (t) => {
  const fake = await fakeS3(t);
  const a = await publish(t, fake, 3);
  const remoteContent = content(await buildArchiveInventory(a.dataDir));
  // Count the boundaries of one clean run first.
  const probeDir = await tempDir(t);
  await seedPopulated(probeDir, { count: 2, tag: "local" });
  const clean = await runChild({ R2_ENV_JSON: JSON.stringify(r2Env(fake)), DATA_DIR: probeDir, CRASH_AT: "100000" });
  const total = Number(clean.output.trim().split(" ").at(-1));
  assert.match(clean.output, /^complete/, clean.output);
  assert.ok(total > 10, `boundaries: ${total}`);
  for (const crashAt of [1, 2, Math.floor(total / 3), Math.floor(total / 2), total - 2, total - 1, total]) {
    const bDir = await tempDir(t);
    await seedPopulated(bDir, { count: 2, tag: "local" });
    const before = await buildArchiveInventory(bDir);
    const run = await runChild({ R2_ENV_JSON: JSON.stringify(r2Env(fake)), DATA_DIR: bDir, CRASH_AT: String(crashAt) });
    assert.equal(run.code, 42, `crash ${crashAt}: ${run.output}`);
    // Startup: the first writer runs every recovery (here the worker-less default).
    await withArchiveWriteLease(bDir, async () => {});
    const after = await buildArchiveInventory(bDir);
    const state = await readR2SyncState(bDir);
    if (JSON.stringify(content(after)) === JSON.stringify(remoteContent)) {
      assert.equal(state.enabled, true, `crash ${crashAt}: finalized and enabled`);
      assert.equal(state.restoreTransactionId, null);
      assert.equal(await readRestoreIntent(bDir), null);
    } else {
      assert.deepEqual(after, before, `crash ${crashAt}: rolled back byte for byte`);
      assert.notEqual(state.enabled && !state.paused && state.restoreTransactionId, true);
      assert.equal(state.restoreTransactionId ?? null, null);
    }
    const restoreDir = path.join(bDir, ".cloudflare-r2", "restore");
    assert.ok(!(await readdir(restoreDir)).includes("restore-journal.json"), `crash ${crashAt}: journal resolved`);
    void readFile;
  }
});
