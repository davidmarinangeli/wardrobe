import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createServer as createTcpServer } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, loadConfigFromFile } from "vite";
import { ensureArchiveRecovered } from "../scripts/archive-coordinator.mjs";
import { buildArchiveInventory } from "../scripts/archive-store.mjs";
import { startServer } from "../scripts/server.mjs";
import { seedPopulated } from "./helpers/r2-archive-fixture.mjs";
import { manualClock } from "./helpers/r2-sync-harness.mjs";
import { tempDir } from "./helpers/local-backup-fixture.mjs";
import { contentMap, importFolder, makeBackupZip, makeManager, uploadReady, waitStage } from "./helpers/local-backup-import-fixture.mjs";

// A verified preview of the web import outlives a restart of its server
// (docs/local-backup-feature-06.md): `stop()` releases it with its
// `staging.json`, the next manager adopts it at its first request with a new
// token, and `init()` removes what can no longer be adopted.

const REPO = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOUR = 60 * 60_000;

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(AI_PROVIDER|OPENAI_|OPENROUTER_|GEMINI_|MINIMAX_|GOOGLE_DRIVE_|WARDROBE_|CLOUDFLARE_R2_)/.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}

async function exists(file) {
  try { await lstat(file); return true; } catch { return false; }
}

const stagingDir = (dataDir, importId) => path.join(dataDir, ".local-backup", "import", importId);
const readRecord = async (dataDir, importId) => JSON.parse(await readFile(path.join(stagingDir(dataDir, importId), "staging.json"), "utf8"));
const writeRecord = (dataDir, importId, record) => writeFile(path.join(stagingDir(dataDir, importId), "staging.json"), JSON.stringify(record));

async function localArchive(t, { generation = 4 } = {}) {
  const dataDir = path.join(await tempDir(t), "data");
  await seedPopulated(dataDir, { count: 2, tag: "local", generation });
  return dataDir;
}

/** A preview released by a stopped manager: `{ importId, ready }`. */
async function keptPreview(t, dataDir, backup, options = {}) {
  const first = makeManager(t, dataDir, options);
  await first.init();
  const ready = await uploadReady(first, backup);
  assert.equal(ready.stage, "ready", JSON.stringify(ready.error));
  await first.stop();
  assert.deepEqual(await importFolder(dataDir), [ready.importId]);
  return { importId: ready.importId, ready };
}

function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}

function pidOf(child) {
  return new Promise((resolve, reject) => {
    child.once("spawn", () => resolve(child.pid));
    child.once("error", reject);
  });
}

/** The pid of a process that has exited. */
async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = await pidOf(child);
  await new Promise((resolve) => child.once("exit", resolve));
  return pid;
}

function request(port, pathname, { method = "GET", body } = {}) {
  return new Promise((resolve, reject) => {
    const host = `localhost:${port}`;
    const raw = Buffer.isBuffer(body);
    const payload = body === undefined ? undefined : raw ? body : Buffer.from(JSON.stringify(body));
    const headers = {
      host, ...(method !== "GET" ? { origin: `http://${host}` } : {}),
      ...(payload ? { "content-type": raw ? "application/zip" : "application/json", "content-length": String(payload.length) } : {}),
    };
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode, text, json });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitHttpStage(port, stages, timeoutMs = 30_000) {
  const started = Date.now();
  for (;;) {
    const current = (await request(port, "/api/local-backup/status")).json?.import;
    if (current && stages.includes(current.stage)) return current;
    if (Date.now() - started > timeoutMs) throw new Error(`stage: ${JSON.stringify(current)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function unusedPort() {
  const server = createTcpServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("restart order: the new manager leaves a held staging alone, then adopts the released preview with a new token", async (t) => {
  const dataDir = await localArchive(t);
  const backup = await makeBackupZip(t);
  // A second evaluation of the module, as Vite's config bundle gives at every restart.
  const second = await import("../scripts/local-backup-restore.mjs?instance=restart-order");
  const makeSecond = () => {
    const manager = second.createLocalBackupImportManager({ dataDir, root: path.dirname(dataDir), env: {}, log: () => {} });
    t.after(() => manager.stop());
    return manager;
  };

  // 1) An upload in progress: the next manager's init() (which Vite runs
  //    before closing the old server) keeps it.
  const oldManager = makeManager(t, dataDir);
  const body = new PassThrough();
  const bytes = await readFile(backup.zip);
  const uploading = oldManager.receiveUpload(body, { contentLength: bytes.length });
  body.write(bytes.subarray(0, 1024));
  const early = await waitStage(oldManager, ["uploading"]);
  await makeSecond().init();
  assert.deepEqual(await importFolder(dataDir), [early.importId], "upload staging kept");
  body.end(bytes.subarray(1024));
  await uploading;
  const ready = await waitStage(oldManager, ["ready", "failed"]);
  assert.equal(ready.stage, "ready", JSON.stringify(ready.error));

  // 2) While the old manager holds the preview, the new one neither removes nor adopts it.
  const newManager = makeSecond();
  await newManager.init();
  assert.equal(await newManager.status(), null);
  assert.deepEqual(await importFolder(dataDir), [ready.importId]);
  await assert.rejects(newManager.receiveUpload(createReadStream(backup.zip), { contentLength: backup.size }), { code: "import_running" });

  // 3) The old server closes: the staging stays with its record.
  await oldManager.stop();
  assert.deepEqual((await readdir(stagingDir(dataDir, ready.importId))).sort(), ["incoming", "meta", "staging.json"]);

  // 4) The new manager adopts it: same import, same backup, a new token.
  const adopted = await waitStage(newManager, ["ready", "failed"]);
  assert.equal(adopted.stage, "ready", JSON.stringify(adopted.error));
  assert.equal(adopted.importId, ready.importId);
  assert.notEqual(adopted.preview.actionToken, ready.preview.actionToken);
  assert.deepEqual(adopted.preview.backup, ready.preview.backup);
  assert.deepEqual(adopted.preview.local, ready.preview.local);
  assert.equal(adopted.preview.decision, ready.preview.decision);

  // The token from before the restart is refused with a fresh preview; the new one imports.
  await assert.rejects(newManager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true }), { code: "sync_conflict" });
  const fresh = await newManager.status();
  await newManager.confirm({ importId: ready.importId, actionToken: fresh.preview.actionToken, replaceConfirmed: true });
  const done = await waitStage(newManager, ["complete", "failed"]);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
  assert.deepEqual(await contentMap(dataDir), await contentMap(backup.sourceDir));
  assert.deepEqual(await importFolder(dataDir), ["last-result.json"]);
});

test("standalone server: a preview survives close() and a new startServer on the same root", async (t) => {
  const root = await tempDir(t, "wardrobe-local-import-restart-");
  for (const dir of ["dist", "public"]) await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, "dist", "index.html"), "<!doctype html><title>stub</title>\n");
  const dataDir = path.join(root, "data");
  await seedPopulated(dataDir, { count: 3, tag: "local", generation: 9 });
  const backup = await makeBackupZip(t);

  const first = await startServer({ port: 0, root, env: cleanEnv(), log: () => {} });
  t.after(() => first.close());
  const uploaded = await request(first.port, "/api/local-backup/import/upload", { method: "PUT", body: await readFile(backup.zip) });
  assert.equal(uploaded.status, 202, uploaded.text);
  const ready = await waitHttpStage(first.port, ["ready", "failed"]);
  assert.equal(ready.stage, "ready", JSON.stringify(ready.error));
  await first.close();
  assert.deepEqual(await importFolder(dataDir), [ready.importId]);

  const second = await startServer({ port: 0, root, env: cleanEnv(), log: () => {} });
  t.after(() => second.close());
  const adopted = await waitHttpStage(second.port, ["ready", "failed"]);
  assert.equal(adopted.stage, "ready", JSON.stringify(adopted.error));
  assert.equal(adopted.importId, ready.importId);
  assert.notEqual(adopted.preview.actionToken, ready.preview.actionToken);
  const stale = await request(second.port, "/api/local-backup/import/confirm", { method: "POST", body: { importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, "sync_conflict");
  const current = await waitHttpStage(second.port, ["ready"]);
  const confirmed = await request(second.port, "/api/local-backup/import/confirm", { method: "POST", body: { importId: ready.importId, actionToken: current.preview.actionToken, replaceConfirmed: true } });
  assert.equal(confirmed.status, 202, confirmed.text);
  const done = await waitHttpStage(second.port, ["complete", "failed", "recovery_required"]);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
  assert.deepEqual(await contentMap(dataDir), await contentMap(backup.sourceDir));
});

test("init() keeps an adoptable preview and removes expired, unfinished, interrupted or unreadable stagings", async (t) => {
  const backup = await makeBackupZip(t);
  const now = manualClock();
  const source = await localArchive(t);
  const { importId } = await keptPreview(t, source, backup, { now });
  const original = await readRecord(source, importId);

  /** A copy of the kept preview in a new data folder, changed by `mutate`; resolves the folder left after init(). */
  async function afterInit(mutate, options = {}) {
    const dataDir = await localArchive(t);
    await cp(stagingDir(source, importId), stagingDir(dataDir, importId), { recursive: true });
    await mutate?.(dataDir);
    const manager = makeManager(t, dataDir, { now, ...options });
    await manager.init();
    return { dataDir, left: await importFolder(dataDir) };
  }

  now.advance(23 * HOUR);
  assert.deepEqual((await afterInit()).left, [importId], "kept within 24 hours");
  const strays = await afterInit((dataDir) => writeFile(path.join(stagingDir(dataDir, importId), `staging.json.${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.tmp`), "{"));
  assert.deepEqual(strays.left, [importId]);
  assert.deepEqual((await readdir(stagingDir(strays.dataDir, importId))).sort(), ["incoming", "meta", "staging.json"], "a temporary record is removed");
  assert.deepEqual((await afterInit(null, { managed: () => true })).left, [], "the desktop app never adopts one");

  const removed = {
    "no record": (dataDir) => rm(path.join(stagingDir(dataDir, importId), "staging.json")),
    "upload not finished": (dataDir) => writeRecord(dataDir, importId, { ...original, ready: null }),
    "swap started": (dataDir) => mkdir(path.join(stagingDir(dataDir, importId), "rollback")),
    "zip left": (dataDir) => writeFile(path.join(stagingDir(dataDir, importId), "upload.zip"), "zip"),
    "upload part left": (dataDir) => writeFile(path.join(stagingDir(dataDir, importId), "upload.zip.part"), "zip"),
    "corrupt record": (dataDir) => writeFile(path.join(stagingDir(dataDir, importId), "staging.json"), "{ not json"),
    "oversized record": (dataDir) => writeFile(path.join(stagingDir(dataDir, importId), "staging.json"), JSON.stringify({ ...original, pad: "x".repeat(17 * 1024) })),
    "record with extra field": (dataDir) => writeRecord(dataDir, importId, { ...original, token: "x" }),
    "record of another folder": (dataDir) => writeRecord(dataDir, importId, { ...original, importId: "22222222-2222-4222-8222-222222222222" }),
    "meta missing": (dataDir) => rm(path.join(stagingDir(dataDir, importId), "meta"), { recursive: true }),
  };
  for (const [label, mutate] of Object.entries(removed)) {
    assert.deepEqual((await afterInit(mutate)).left, [], label);
  }

  now.advance(2 * HOUR);
  assert.deepEqual((await afterInit()).left, [], "expired after 24 hours");
});

test("adoption verifies meta/ again; a staging changed after adoption is refused at the confirmation", async (t) => {
  const backup = await makeBackupZip(t);

  // Metadata of another backup: removed, nothing to show.
  const tampered = await localArchive(t);
  const kept = await keptPreview(t, tampered, backup);
  const manifestFile = path.join(stagingDir(tampered, kept.importId), "meta", "backup.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  await writeFile(manifestFile, JSON.stringify({ ...manifest, backupId: "33333333-3333-4333-8333-333333333333" }));
  const refusing = makeManager(t, tampered);
  await refusing.init();
  assert.equal(await refusing.status(), null);
  assert.deepEqual(await importFolder(tampered), []);

  // ai-mode.json that no longer matches the manifest: removed too.
  const aiMode = await localArchive(t);
  const keptAi = await keptPreview(t, aiMode, backup);
  await writeFile(path.join(stagingDir(aiMode, keptAi.importId), "incoming", "ai-mode.json"), JSON.stringify({ mode: "test" }));
  assert.equal(await makeManager(t, aiMode).status(), null);
  assert.deepEqual(await importFolder(aiMode), []);

  // A media file changed after the adoption: the confirmation rehashes and moves nothing.
  const changed = await localArchive(t);
  const keptChanged = await keptPreview(t, changed, backup);
  const manager = makeManager(t, changed);
  const adopted = await waitStage(manager, ["ready", "failed"]);
  assert.equal(adopted.stage, "ready", JSON.stringify(adopted.error));
  const before = await buildArchiveInventory(changed);
  await writeFile(path.join(stagingDir(changed, keptChanged.importId), "incoming", "imported", "a.png"), "changed");
  await manager.confirm({ importId: adopted.importId, actionToken: adopted.preview.actionToken, replaceConfirmed: true });
  const failed = await waitStage(manager, ["failed", "complete"]);
  assert.equal(failed.stage, "failed");
  assert.equal(failed.error.code, "backup_invalid");
  assert.deepEqual(await buildArchiveInventory(changed), before, "archive intact");
});

test("a preview of a live process is left alone until it expires; a dead owner's is adopted and keeps its expiry", async (t) => {
  const backup = await makeBackupZip(t);
  const now = manualClock();

  const dataDir = await localArchive(t);
  const { importId } = await keptPreview(t, dataDir, backup, { now });
  const original = await readRecord(dataDir, importId);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => child.kill());
  const livePid = await pidOf(child);
  await writeRecord(dataDir, importId, { ...original, pid: livePid });
  const neighbour = makeManager(t, dataDir, { now });
  await neighbour.init();
  assert.equal(await neighbour.status(), null, "not adopted");
  assert.deepEqual(await importFolder(dataDir), [importId], "not removed");
  now.advance(25 * HOUR);
  await makeManager(t, dataDir, { now }).init();
  assert.deepEqual(await importFolder(dataDir), [], "expiry wins over a live owner");

  // A dead owner: adopted, the record now names this process with its first dates.
  const clock = manualClock();
  const other = await localArchive(t);
  const kept = await keptPreview(t, other, backup, { now: clock });
  const first = await readRecord(other, kept.importId);
  await writeRecord(other, kept.importId, { ...first, pid: await deadPid() });
  clock.advance(20 * HOUR);
  const adopter = makeManager(t, other, { now: clock });
  await adopter.init();
  const adopted = await waitStage(adopter, ["ready", "failed"]);
  assert.equal(adopted.stage, "ready", JSON.stringify(adopted.error));
  const restamped = await readRecord(other, kept.importId);
  assert.equal(restamped.pid, process.pid);
  assert.deepEqual({ ...restamped, pid: first.pid }, first, "createdAt and preparedAt unchanged");
  await adopter.stop();
  clock.advance(5 * HOUR);
  await makeManager(t, other, { now: clock }).init();
  assert.deepEqual(await importFolder(other), [], "still expires 24 hours after the first preview");
});

test("during the adoption's read of the local archive: stop() and cancel() do not wait for it, a confirmation is a conflict", async (t) => {
  const backup = await makeBackupZip(t);
  const dataDir = await localArchive(t);
  const { importId, ready } = await keptPreview(t, dataDir, backup);

  const held = gate();
  const slow = makeManager(t, dataDir, { testHooks: { beforeAdoptionPreview: () => held.promise } });
  const verifying = await slow.status();
  assert.equal(verifying.stage, "verifying");
  assert.equal(verifying.importId, importId);
  assert.equal(verifying.preview, null);
  await assert.rejects(slow.confirm({ importId, actionToken: ready.preview.actionToken, replaceConfirmed: true }), { code: "sync_conflict" });
  await assert.rejects(slow.receiveUpload(createReadStream(backup.zip), { contentLength: backup.size }), { code: "import_running" });
  await slow.stop();
  assert.deepEqual((await readdir(stagingDir(dataDir, importId))).sort(), ["incoming", "meta", "staging.json"], "kept for the next manager");

  // Another manager of the same process can adopt it at once (nothing left in flight).
  const next = makeManager(t, dataDir);
  const adopted = await waitStage(next, ["ready", "failed"]);
  assert.equal(adopted.stage, "ready", JSON.stringify(adopted.error));
  held.open();
  await slow.settled();
  assert.equal((await next.status()).preview.actionToken, adopted.preview.actionToken, "the released run changed nothing");
  await next.stop();

  // Cancel while verifying: deleted right away.
  const heldAgain = gate();
  const cancelling = makeManager(t, dataDir, { testHooks: { beforeAdoptionPreview: () => heldAgain.promise } });
  assert.equal((await cancelling.status()).stage, "verifying");
  assert.deepEqual(await cancelling.cancel({ importId }), { status: "cancelled" });
  assert.deepEqual(await importFolder(dataDir), []);
  assert.equal(await cancelling.status(), null);
  heldAgain.open();
  await cancelling.settled();
  assert.equal(await cancelling.status(), null);
});

test("recovery_required then stop(): the next manager reports it, and accepts an upload once the journal is recovered", async (t) => {
  const backup = await makeBackupZip(t);
  const dataDir = await localArchive(t);
  let renames = 0;
  const broken = makeManager(t, dataDir, {
    swapHooks: { onRename: async () => { renames += 1; if (renames >= 2) throw Object.assign(new Error("disk gone"), { code: "EIO" }); } },
  });
  const ready = await uploadReady(broken, backup);
  await broken.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true });
  const stuck = await waitStage(broken, ["recovery_required", "complete", "failed", "ready"]);
  assert.equal(stuck.stage, "recovery_required", JSON.stringify(stuck));
  await broken.stop();

  const next = makeManager(t, dataDir);
  await next.init();
  assert.equal((await next.status()).stage, "recovery_required");
  await assert.rejects(next.receiveUpload(createReadStream(backup.zip), { contentLength: backup.size }), { code: "recovery_required" });

  await ensureArchiveRecovered(dataDir);
  assert.equal(await exists(path.join(dataDir, ".local-backup", "import", "restore-journal.json")), false);
  const again = await uploadReady(next, backup);
  assert.equal(again.stage, "ready", JSON.stringify(again.error));
});

test("a real Vite restart keeps the open preview; the config bundle re-evaluates the import manager", async (t) => {
  const base = await tempDir(t, "wardrobe-local-import-vite-");
  const dataDir = path.join(base, "data");
  await seedPopulated(dataDir, { count: 2, tag: "local", generation: 4 });
  const backup = await makeBackupZip(t);
  const port = await unusedPort();
  // An absolute path, not a file URL: Vite externalizes a file URL, and only
  // a bundled import is evaluated again at every restart as in `npm run dev`.
  const apiPath = path.join(REPO, "scripts", "local-backup-api.mjs").replaceAll("\\", "/");
  const configFile = path.join(base, "vite.config.mjs");
  await writeFile(configFile, [
    `import { localBackupApi } from ${JSON.stringify(apiPath)};`,
    "export default {",
    "  appType: \"custom\",",
    "  logLevel: \"silent\",",
    `  envDir: ${JSON.stringify(base.replaceAll("\\", "/"))},`,
    "  optimizeDeps: { noDiscovery: true, include: [] },",
    `  server: { host: "127.0.0.1", port: ${port}, strictPort: true, watch: null },`,
    `  plugins: [localBackupApi({ env: { WARDROBE_DATA_DIR: ${JSON.stringify(dataDir.replaceAll("\\", "/"))} }, processEnv: {} })],`,
    "};",
    "",
  ].join("\n"));
  const loaded = await loadConfigFromFile({ command: "serve", mode: "development" }, configFile, base, "silent");
  const restorePath = path.join(REPO, "scripts", "local-backup-restore.mjs").toLowerCase();
  assert.ok(loaded.dependencies.some((dependency) => path.resolve(dependency).toLowerCase() === restorePath), "the import manager is bundled into the config");

  const server = await createViteServer({ configFile, root: base, logLevel: "silent" });
  t.after(() => server.close());
  await server.listen();
  const uploaded = await request(port, "/api/local-backup/import/upload", { method: "PUT", body: await readFile(backup.zip) });
  assert.equal(uploaded.status, 202, uploaded.text);
  const ready = await waitHttpStage(port, ["ready", "failed"]);
  assert.equal(ready.stage, "ready", JSON.stringify(ready.error));

  await server.restart();
  const adopted = await waitHttpStage(port, ["ready", "failed"]);
  assert.equal(adopted.stage, "ready", JSON.stringify(adopted.error));
  assert.equal(adopted.importId, ready.importId);
  assert.notEqual(adopted.preview.actionToken, ready.preview.actionToken);
  const stale = await request(port, "/api/local-backup/import/confirm", { method: "POST", body: { importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, "sync_conflict");
  const current = await waitHttpStage(port, ["ready"]);
  const confirmed = await request(port, "/api/local-backup/import/confirm", { method: "POST", body: { importId: ready.importId, actionToken: current.preview.actionToken, replaceConfirmed: true } });
  assert.equal(confirmed.status, 202, confirmed.text);
  const done = await waitHttpStage(port, ["complete", "failed", "recovery_required"]);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
  assert.deepEqual(await contentMap(dataDir), await contentMap(backup.sourceDir));
  assert.deepEqual(await importFolder(dataDir), ["last-result.json"]);
});
