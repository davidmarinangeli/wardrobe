import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { buildArchiveInventory } from "../scripts/archive-store.mjs";
import { createR2ArchiveManager } from "../scripts/cloudflare-r2-archive.mjs";
import { runR2ExportCli } from "../scripts/cloudflare-r2-export.mjs";
import { headKey, manifestKey, markerKey } from "../scripts/cloudflare-r2-layout.mjs";
import { readR2SyncState } from "../scripts/cloudflare-r2-sync.mjs";
import { importDataFolder } from "../scripts/data-import.mjs";
import { seedPopulated, tempDir } from "./helpers/r2-archive-fixture.mjs";
import { activateLocal, fakeS3, makeWorker, manualClock, r2Env, testClientFactory } from "./helpers/r2-sync-harness.mjs";

const PREFIX = "wardrobe/";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const CONTROL = new Set(["archive-metadata.json", "browser-state.json"]);
const content = (inventory) => inventory.files.filter((file) => !CONTROL.has(file.path));

async function installation(t, { fake, dataDir, now = manualClock(), drive = null, hostname = "PC", hooks = {} }) {
  const { worker, config } = makeWorker(t, { dataDir, fake, now, hostname });
  const manager = createR2ArchiveManager({ dataDir, worker, getConfig: () => config, clientFactory: testClientFactory, drive, now, ...hooks });
  await manager.init();
  t.after(() => manager.stop());
  return { worker, manager, config, now, dataDir };
}

async function settle(manager, stages = ["complete", "failed", "interrupted", "recovery_required"]) {
  for (let i = 0; i < 1_000; i += 1) {
    const status = await manager.status();
    if (status && stages.includes(status.stage)) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("restore did not settle");
}

async function publishFrom(t, fake, { count = 3, tag = "a", hostname = "Studio" } = {}) {
  const dataDir = await tempDir(t);
  await seedPopulated(dataDir, { count, tag });
  const node = await installation(t, { fake, dataDir, hostname });
  const preview = await node.manager.preview("activation");
  assert.equal(preview.decision, "local_to_empty");
  assert.deepEqual(preview.choices, ["use-local", "cancel"]);
  assert.equal((await node.manager.choose({ actionToken: preview.actionToken, choice: "use-local", operation: "activation" })).status, "complete");
  const status = await node.worker.runOnce();
  assert.equal(status.state, "idle", JSON.stringify(status.error));
  return node;
}

test("decision matrix: empty, populated, equivalent, different, unreachable, denied and unsupported remotes", async (t) => {
  const fake = await fakeS3(t);
  // Empty local + empty remote → initialize; cancel resumes the previous mode.
  const emptyDir = await tempDir(t);
  const empty = await installation(t, { fake, dataDir: emptyDir });
  let preview = await empty.manager.preview("activation");
  assert.equal(preview.decision, "initialize");
  assert.equal((await empty.manager.choose({ actionToken: preview.actionToken, choice: "cancel", operation: "activation" })).status, "cancelled");
  // The token is single use.
  await assert.rejects(empty.manager.choose({ actionToken: preview.actionToken, choice: "cancel", operation: "activation" }), { code: "sync_conflict" });

  const a = await publishFrom(t, fake);
  // Restore preview on the empty one → r2_to_empty.
  preview = await empty.manager.preview("activation");
  assert.equal(preview.decision, "r2_to_empty");
  assert.equal(preview.remote.writerLabel, "Studio");
  assert.equal(preview.remote.files, (await buildArchiveInventory(a.dataDir)).files.length);
  await empty.manager.choose({ actionToken: preview.actionToken, choice: "cancel" });

  // Same content elsewhere → equivalent; different content → different.
  const twinDir = await tempDir(t);
  await seedPopulated(twinDir, { count: 3, tag: "a", generation: 5 });
  const twin = await installation(t, { fake, dataDir: twinDir });
  preview = await twin.manager.preview("activation");
  assert.equal(preview.decision, "equivalent");
  await twin.manager.choose({ actionToken: preview.actionToken, choice: "cancel" });
  const otherDir = await tempDir(t);
  await seedPopulated(otherDir, { count: 2, tag: "b" });
  const other = await installation(t, { fake, dataDir: otherDir });
  preview = await other.manager.preview("activation");
  assert.equal(preview.decision, "different");
  assert.deepEqual(preview.choices, ["use-local", "use-r2", "cancel"]);
  await other.manager.choose({ actionToken: preview.actionToken, choice: "cancel" });

  // Remote failures are "unavailable", never an empty bucket.
  for (const [kind, code] of [["denied", "r2_access_denied"], ["500", "r2_unavailable"], ["reset", "r2_unreachable"]]) {
    fake.fail({ op: "get", kind, times: 1 });
    preview = await other.manager.preview("activation");
    assert.equal(preview.decision, "unavailable", kind);
    assert.equal(preview.remote.error.code, code, kind);
    assert.deepEqual(preview.choices, ["cancel"]);
    await other.manager.choose({ actionToken: preview.actionToken, choice: "cancel" });
  }
  // An encrypted (future) layout is unsupported, not empty.
  const headBytes = fake.get(headKey(PREFIX));
  const head = JSON.parse(headBytes.toString("utf8"));
  fake.objects.get(headKey(PREFIX)).bytes = Buffer.from(JSON.stringify({ ...head, encryption: { algorithm: "AES-256-GCM" } }));
  preview = await other.manager.preview("activation");
  assert.equal(preview.decision, "unavailable");
  assert.equal(preview.remote.error.code, "r2_layout_unsupported");
  await other.manager.choose({ actionToken: preview.actionToken, choice: "cancel" });
  fake.objects.get(headKey(PREFIX)).bytes = headBytes;

  // Stale evidence: the pointer changed after the preview → 409.
  preview = await other.manager.preview("activation");
  fake.objects.get(headKey(PREFIX)).etag = "0".repeat(32);
  await assert.rejects(other.manager.choose({ actionToken: preview.actionToken, choice: "use-local", operation: "activation" }), { code: "sync_conflict" });
  // Response bodies never carry ETags, tokens of other actions, keys or paths.
  assert.ok(!JSON.stringify(preview).match(/etag|objects\/sha256|\.cloudflare-r2/i));
});

test("restore onto an empty installation: byte-identical archive, sync on, the claim uploads only the two control catalogs", async (t) => {
  const fake = await fakeS3(t);
  const a = await publishFrom(t, fake, { count: 4 });
  const source = await buildArchiveInventory(a.dataDir);
  const bDir = await tempDir(t);
  const b = await installation(t, { fake, dataDir: bDir, hostname: "Laptop" });
  const preview = await b.manager.preview("activation");
  assert.equal(preview.decision, "r2_to_empty");
  const started = await b.manager.choose({ actionToken: preview.actionToken, choice: "use-r2", operation: "activation" });
  assert.equal(started.status, "running");
  fake.resetCounts();
  const done = await settle(b.manager);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
  const restored = await buildArchiveInventory(bDir);
  assert.deepEqual(content(restored), content(source));
  const generation = JSON.parse(await readFile(path.join(bDir, "archive-metadata.json"), "utf8")).archiveGeneration;
  assert.ok(generation > JSON.parse(await readFile(path.join(a.dataDir, "archive-metadata.json"), "utf8")).archiveGeneration);
  assert.equal(JSON.parse(await readFile(path.join(bDir, "browser-state.json"), "utf8")).migrationSealed, true);
  // The claim.
  const claimed = await b.worker.runOnce();
  assert.equal(claimed.enabled, true);
  assert.equal(claimed.state, "idle", JSON.stringify(claimed.error));
  const blobPuts = fake.log.filter((entry) => entry.op === "put" && entry.key.includes("objects/sha256")).length;
  assert.equal(blobPuts, 2, "only archive-metadata.json and browser-state.json");
  const bInstallation = JSON.parse(await readFile(path.join(bDir, ".cloudflare-r2", "installation.json"), "utf8"));
  assert.equal(JSON.parse(fake.get(headKey(PREFIX)).toString()).writer.installationId, bInstallation.installationId);
  assert.deepEqual(await readdir(path.join(bDir, ".cloudflare-r2", "restore")), []);

  // A's next cycle sees another writer: conflict, no writes.
  fake.resetCounts();
  await writeFile(path.join(a.dataDir, "outfits.json"), "[]\n\n");
  a.now.advance(10 * 60_000);
  const aStatus = await a.worker.runOnce();
  assert.equal(aStatus.state, "conflict");
  assert.equal(aStatus.conflict.remoteWriterLabel, bInstallation.label);
  assert.equal(fake.counts.byOp.put || 0, 0);
  // A resolves with "use this computer": overwrite with a fresh If-Match.
  const review = await a.manager.preview("activation");
  assert.equal(review.decision, "different");
  assert.equal(review.remote.writerLabel, bInstallation.label);
  await a.manager.choose({ actionToken: review.actionToken, choice: "use-local", operation: "activation" });
  const overwritten = await a.worker.runOnce();
  assert.equal(overwritten.state, "idle", JSON.stringify(overwritten.error));
  assert.equal(JSON.parse(fake.get(headKey(PREFIX)).toString()).writer.label, "Studio");
  // B then goes into conflict on its next check.
  await writeFile(path.join(bDir, "outfits.json"), "[]\n\n\n");
  b.now.advance(10 * 60_000);
  assert.equal((await b.worker.runOnce()).state, "conflict");
});

test("restore over a different populated archive replaces everything, including local-only files", async (t) => {
  const fake = await fakeS3(t);
  const a = await publishFrom(t, fake, { count: 2, tag: "remote" });
  const bDir = await tempDir(t);
  await seedPopulated(bDir, { count: 3, tag: "local", generation: 40 });
  const b = await installation(t, { fake, dataDir: bDir });
  const preview = await b.manager.preview("restore");
  assert.equal(preview.decision, "different");
  assert.deepEqual(preview.choices, ["use-r2", "cancel"]);
  await b.manager.choose({ actionToken: preview.actionToken, choice: "use-r2", operation: "restore" });
  const done = await settle(b.manager);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
  const restored = await buildArchiveInventory(bDir);
  assert.deepEqual(content(restored), content(await buildArchiveInventory(a.dataDir)));
  assert.ok(!restored.files.some((file) => file.path.includes("local-")));
  assert.ok(JSON.parse(await readFile(path.join(bDir, "archive-metadata.json"), "utf8")).archiveGeneration > 40);
  assert.equal((await readR2SyncState(bDir)).enabled, true, "a manual R2 restore turns the sync on");
});

test("a pointer changed during the download abandons with snapshot_changed and leaves the local archive intact", async (t) => {
  const fake = await fakeS3(t);
  const a = await publishFrom(t, fake, { count: 3 });
  const bDir = await tempDir(t);
  await seedPopulated(bDir, { count: 1, tag: "mine" });
  const before = await buildArchiveInventory(bDir);
  const b = await installation(t, { fake, dataDir: bDir });
  const preview = await b.manager.preview("restore");
  fake.fail({ op: "get", key: /objects\/sha256/, kind: "latency", ms: 200 });
  await b.manager.choose({ actionToken: preview.actionToken, choice: "use-r2", operation: "restore" });
  // Another writer publishes meanwhile.
  await writeFile(path.join(a.dataDir, "outfits.json"), "[]\n\n");
  a.now.advance(1_000);
  await a.worker.runOnce();
  const done = await settle(b.manager);
  assert.equal(done.stage, "failed");
  assert.equal(done.error.code, "snapshot_changed");
  assert.deepEqual(await buildArchiveInventory(bDir), before);
});

test("a local change during the download stops before the swap and a new confirmation reuses the downloads", async (t) => {
  const fake = await fakeS3(t);
  await publishFrom(t, fake, { count: 4 });
  const bDir = await tempDir(t);
  await seedPopulated(bDir, { count: 1, tag: "mine" });
  const b = await installation(t, { fake, dataDir: bDir });
  let preview = await b.manager.preview("restore");
  fake.fail({ op: "get", key: /objects\/sha256/, kind: "latency", ms: 150 });
  await b.manager.choose({ actionToken: preview.actionToken, choice: "use-r2", operation: "restore" });
  await writeFile(path.join(bDir, "imported", "mine-0.png"), "edited during the download");
  const failed = await settle(b.manager);
  assert.equal(failed.stage, "failed");
  assert.equal(failed.error.code, "local_changed_after_preview");
  assert.equal((await readFile(path.join(bDir, "imported", "mine-0.png"), "utf8")), "edited during the download");
  fake.resetCounts();
  preview = await b.manager.preview("restore");
  await b.manager.choose({ actionToken: preview.actionToken, choice: "use-r2", operation: "restore" });
  const done = await settle(b.manager);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
  const blobGets = fake.log.filter((entry) => entry.op === "get" && entry.key.includes("objects/sha256")).length;
  // Preview reads nothing but control documents for a populated remote; the restore re-downloads
  // only the two control catalogs the first swap attempt had transformed.
  assert.ok(blobGets <= 2, `blob downloads after the new confirmation: ${blobGets}`);
});

test("Drive coexistence: the first complete R2 snapshot turns an active Drive sync off", async (t) => {
  const fake = await fakeS3(t);
  const dataDir = await tempDir(t);
  await seedPopulated(dataDir, { count: 2 });
  let driveEnabled = true;
  let disabled = 0;
  const drive = { getSyncWorker: () => ({ getSafeStatus: async () => ({ backupEnabled: driveEnabled }), disable: async () => { disabled += 1; driveEnabled = false; return { backupEnabled: false }; } }) };
  const node = await installation(t, { fake, dataDir, drive });
  const preview = await node.manager.preview("activation");
  await node.manager.choose({ actionToken: preview.actionToken, choice: "use-local", operation: "activation" });
  const status = await node.worker.runOnce();
  assert.equal(status.state, "idle");
  assert.equal(disabled, 1);
  assert.ok(status.driveRetiredAt);
  // A Drive disable failure is reported and retried, without blocking R2.
  const failingDrive = { getSyncWorker: () => ({ getSafeStatus: async () => ({ backupEnabled: true }), disable: async () => { throw new Error("drive down"); } }) };
  const otherDir = await tempDir(t);
  await seedPopulated(otherDir, { count: 1 });
  const fake2 = await fakeS3(t);
  const other = await installation(t, { fake: fake2, dataDir: otherDir, drive: failingDrive });
  const p2 = await other.manager.preview("activation");
  await other.manager.choose({ actionToken: p2.actionToken, choice: "use-local", operation: "activation" });
  const s2 = await other.worker.runOnce();
  assert.equal(s2.error?.code, "drive_disable_failed");
  assert.ok(fake2.get(headKey(PREFIX)), "R2 published anyway");
  assert.equal((await readR2SyncState(otherDir)).firstSnapshotPending, true);
});

test("r2-export writes a folder import-data accepts and refuses a populated destination", async (t) => {
  const fake = await fakeS3(t);
  const a = await publishFrom(t, fake, { count: 2 });
  const out = path.join(await tempDir(t), "export");
  const lines = [];
  const stdout = { write: (text) => lines.push(text) };
  const env = r2Env(fake);
  assert.equal(await runR2ExportCli(["--to", out, "--root", await tempDir(t)], { stdout, stderr: stdout, env }), 0);
  const summary = JSON.parse(lines.at(-1));
  assert.equal(summary.ok, true);
  assert.ok(!JSON.stringify(summary).includes(env.CLOUDFLARE_R2_SECRET_ACCESS_KEY));
  assert.deepEqual(await buildArchiveInventory(out), await buildArchiveInventory(a.dataDir));
  const imported = path.join(await tempDir(t), "data");
  await importDataFolder({ from: out, to: imported });
  assert.deepEqual(content(await buildArchiveInventory(imported)), content(await buildArchiveInventory(a.dataDir)));
  assert.equal(await runR2ExportCli(["--to", out], { stdout, stderr: stdout, env }), 3);
  assert.equal(await runR2ExportCli([], { stdout, stderr: stdout, env }), 2);
  const emptyDir = path.join(await tempDir(t), "none");
  await mkdir(emptyDir);
  assert.equal(await runR2ExportCli(["--to", emptyDir], { stdout, stderr: stdout, env: {} }), 2, "not configured");
  void markerKey; void manifestKey; void sha;
});
