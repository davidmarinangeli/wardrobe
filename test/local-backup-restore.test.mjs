import assert from "node:assert/strict";
import { cp, lstat, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { ArchiveMaintenanceError, ensureArchiveRecovered, registerArchiveRecovery, withArchiveWriteLease } from "../scripts/archive-coordinator.mjs";
import { buildArchiveInventory, validateArchive } from "../scripts/archive-store.mjs";
import { writeRestoreIntent } from "../scripts/cloudflare-r2-recovery.mjs";
import { readR2SyncState } from "../scripts/cloudflare-r2-sync.mjs";
import { headKey } from "../scripts/cloudflare-r2-layout.mjs";
import { importDataFolder } from "../scripts/data-import.mjs";
import { readGoogleDriveSyncMode } from "../scripts/google-drive-sync.mjs";
import { localBackupApi } from "../scripts/local-backup-api.mjs";
import {
  freePreviousArchiveName, importTimestamp, keepPreviousArchive, normalizeImportResult, readLastImportResult, recoverLocalBackupImport,
} from "../scripts/local-backup-recovery.mjs";
import { startServer } from "../scripts/server.mjs";
import { seedPopulated } from "./helpers/r2-archive-fixture.mjs";
import { activateLocal, fakeS3, makeWorker, manualClock } from "./helpers/r2-sync-harness.mjs";
import { sentinelSettings, tempDir } from "./helpers/local-backup-fixture.mjs";
import { contentMap, importFolder, makeBackupZip, makeManager, upload, uploadReady, waitStage } from "./helpers/local-backup-import-fixture.mjs";

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(AI_PROVIDER|OPENAI_|OPENROUTER_|GEMINI_|MINIMAX_|GOOGLE_DRIVE_|WARDROBE_|CLOUDFLARE_R2_)/.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}

async function makeRoot(t, { generation = 9 } = {}) {
  const root = await tempDir(t, "wardrobe-local-import-");
  for (const dir of ["dist", "public"]) await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, "dist", "index.html"), "<!doctype html><title>stub</title>\n");
  const dataDir = path.join(root, "data");
  await seedPopulated(dataDir, { count: 3, tag: "local", generation });
  return { root, dataDir };
}

function request(server, pathname, { method = "GET", headers = {}, body, origin = method !== "GET" } = {}) {
  return new Promise((resolve, reject) => {
    const host = `localhost:${server.port}`;
    const raw = Buffer.isBuffer(body);
    const payload = body === undefined ? undefined : raw ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const allHeaders = {
      host, ...(origin ? { origin: `http://${host}` } : {}),
      ...(payload ? { "content-type": raw ? "application/zip" : "application/json", "content-length": String(payload.length) } : {}),
      ...headers,
    };
    const req = http.request({ host: "127.0.0.1", port: server.port, path: pathname, method, headers: allHeaders }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitHttpStage(server, stages, timeoutMs = 30_000) {
  const started = Date.now();
  for (;;) {
    const status = await request(server, "/api/local-backup/status");
    const current = status.json?.import;
    if (current && stages.includes(current.stage)) return current;
    if (Date.now() - started > timeoutMs) throw new Error(`stage: ${JSON.stringify(current)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Writes `<dataDir>/.google-drive/sync-state.json` (an object is written as JSON, a string as is). */
async function writeDriveState(dataDir, state) {
  await mkdir(path.join(dataDir, ".google-drive"), { recursive: true });
  await writeFile(path.join(dataDir, ".google-drive", "sync-state.json"), typeof state === "string" ? state : JSON.stringify(state));
}

async function generationOf(dataDir) {
  return JSON.parse(await readFile(path.join(dataDir, "archive-metadata.json"), "utf8")).archiveGeneration;
}

async function withConsoleCapture(task) {
  const lines = [];
  const original = {};
  for (const method of ["log", "info", "warn", "error", "debug"]) {
    original[method] = console[method];
    console[method] = (...args) => { lines.push(args.map(String).join(" ")); };
  }
  try { return { result: await task(), lines }; }
  finally { Object.assign(console, original); }
}

async function exists(file) {
  try { await lstat(file); return true; } catch { return false; }
}

/** The previous archives kept next to `dataDir` (`<data>.before-import-*`). */
async function keptBeside(dataDir) {
  const prefix = `${path.basename(dataDir)}.before-import-`;
  return (await readdir(path.dirname(dataDir))).filter((name) => name.startsWith(prefix)).sort();
}

/** The `previousArchive` of a result that kept an archive with `inventory`. */
function keptResult(inventory, location, name) {
  return { kept: true, location, name, files: inventory.files.length, bytes: inventory.files.reduce((total, file) => total + file.size, 0), reason: null };
}

test("over a real server: upload, preview, confirmation and an archive replaced by the backup", async (t) => {
  const { root, dataDir } = await makeRoot(t);
  const backup = await makeBackupZip(t);
  const server = await startServer({ port: 0, root, env: cleanEnv(), log: () => {} });
  t.after(() => server.close());
  // Read once the plugins have started (they may normalize catalogs).
  const before = await buildArchiveInventory(dataDir);

  // Wrong method, cross-origin, wrong type: refused before any byte is kept.
  assert.equal((await request(server, "/api/local-backup/import/upload", { method: "POST", body: {} })).status, 405);
  const crossOrigin = await request(server, "/api/local-backup/import/upload", { method: "PUT", body: await readFile(backup.zip), origin: false, headers: { origin: "https://evil.example" } });
  assert.equal(crossOrigin.status, 403);
  const wrongType = await request(server, "/api/local-backup/import/upload", { method: "PUT", body: "{}", headers: { "content-type": "application/json" } });
  assert.equal(wrongType.status, 400);
  assert.deepEqual(await importFolder(dataDir), []);

  const uploaded = await request(server, "/api/local-backup/import/upload", { method: "PUT", body: await readFile(backup.zip) });
  assert.equal(uploaded.status, 202, uploaded.text);
  assert.match(uploaded.json.importId, /^[0-9a-f-]{36}$/);
  const second = await request(server, "/api/local-backup/import/upload", { method: "PUT", body: await readFile(backup.zip) });
  assert.equal(second.status, 409);
  assert.equal(second.json.error.code, "import_running");

  const ready = await waitHttpStage(server, ["ready", "failed"]);
  assert.equal(ready.stage, "ready", JSON.stringify(ready.error));
  const preview = ready.preview;
  assert.equal(preview.decision, "different");
  assert.equal(preview.local.populated, true);
  assert.equal(preview.local.files, before.files.length);
  assert.equal(preview.backup.archiveGeneration, 3);
  assert.equal(preview.backup.aiMode, "prod");
  assert.equal(preview.settings, null);
  assert.deepEqual(preview.blockers, []);
  assert.ok(preview.expiresInMs > 9 * 60_000);
  // The zip is gone once extracted; metadata, incoming files and the record stay.
  const staging = path.join(dataDir, ".local-backup", "import", uploaded.json.importId);
  assert.deepEqual((await readdir(staging)).sort(), ["incoming", "meta", "staging.json"]);
  const record = JSON.parse(await readFile(path.join(staging, "staging.json"), "utf8"));
  assert.deepEqual(Object.keys(record).sort(), ["createdAt", "importId", "pid", "ready", "version"]);
  assert.equal(record.importId, uploaded.json.importId);
  assert.equal(record.pid, process.pid);
  assert.equal(record.ready.backupId, preview.backup.backupId);
  assert.equal(JSON.stringify(record).includes(preview.actionToken), false, "the token is never written");

  // A populated archive needs the explicit "replace everything".
  const unconfirmed = await request(server, "/api/local-backup/import/confirm", { method: "POST", body: { importId: uploaded.json.importId, actionToken: preview.actionToken } });
  assert.equal(unconfirmed.status, 400);
  assert.equal(unconfirmed.json.error.code, "invalid_request");
  assert.deepEqual(await buildArchiveInventory(dataDir), before);
  const extraKey = await request(server, "/api/local-backup/import/confirm", { method: "POST", body: { importId: uploaded.json.importId, actionToken: preview.actionToken, replaceConfirmed: true, secrets: true } });
  assert.equal(extraKey.status, 400);

  // The confirmation is not blocked by archive admission (its route is exempt).
  const confirmed = await request(server, "/api/local-backup/import/confirm", { method: "POST", body: { importId: uploaded.json.importId, actionToken: preview.actionToken, replaceConfirmed: true } });
  assert.equal(confirmed.status, 202, confirmed.text);
  assert.deepEqual(confirmed.json, { status: "running", importId: uploaded.json.importId });
  const done = await waitHttpStage(server, ["complete", "failed", "recovery_required"]);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));

  assert.deepEqual(await contentMap(dataDir), await contentMap(backup.sourceDir));
  assert.ok(await generationOf(dataDir) > 9, "the generation goes above the previous local one");
  assert.equal(done.result.archiveGeneration, await generationOf(dataDir));
  assert.equal((await validateArchive(dataDir, await buildArchiveInventory(dataDir))).valid, true);
  assert.deepEqual(await importFolder(dataDir), ["last-result.json"], "staging and journal removed");
  const last = await readLastImportResult(dataDir);
  assert.equal(last.outcome, "committed");
  assert.equal(last.recoveredAfterCrash, false);
  assert.equal(last.settings, null);

  // The replaced archive is kept next to the data folder, byte for byte.
  const kept = await keptBeside(dataDir);
  assert.equal(kept.length, 1, kept.join(", "));
  assert.match(kept[0], /^data\.before-import-\d{8}T\d{6}Z$/);
  assert.deepEqual(await buildArchiveInventory(path.join(root, kept[0])), before);
  assert.deepEqual(done.result.previousArchive, keptResult(before, "beside_data", kept[0]));
  assert.deepEqual(last.previousArchive, done.result.previousArchive);
  if (process.platform !== "win32") assert.equal((await stat(path.join(root, kept[0]))).mode & 0o777, 0o700);

  // The token was single use.
  const reused = await request(server, "/api/local-backup/import/confirm", { method: "POST", body: { importId: uploaded.json.importId, actionToken: preview.actionToken, replaceConfirmed: true } });
  assert.equal(reused.status, 409);
  assert.equal(reused.json.error.code, "sync_conflict");

  // The outcome stays readable until dismissed.
  assert.equal((await request(server, "/api/local-backup/status")).json.import.result.importId, uploaded.json.importId);
  const dismissed = await request(server, "/api/local-backup/import/cancel", { method: "POST", body: {} });
  assert.equal(dismissed.status, 200);
  assert.equal((await request(server, "/api/local-backup/status")).json.import, null);
});

test("an empty local archive needs no replace confirmation; decision to_empty", async (t) => {
  const dataDir = path.join(await tempDir(t), "data");
  await mkdir(dataDir, { recursive: true });
  const backup = await makeBackupZip(t);
  const manager = makeManager(t, dataDir);
  const ready = await uploadReady(manager, backup);
  assert.equal(ready.preview.decision, "to_empty");
  assert.equal(ready.preview.local.populated, false);
  await manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken });
  const done = await waitStage(manager, ["complete", "failed"]);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
  assert.deepEqual(await contentMap(dataDir), await contentMap(backup.sourceDir));
  // Nothing worth keeping: no copy of the empty archive.
  assert.equal(done.result.previousArchive, null);
  assert.deepEqual(await keptBeside(dataDir), []);
  assert.deepEqual(await readdir(path.join(dataDir, ".local-backup")), ["import"]);
});

test("the previous archive: kept beside the data folder and usable, a taken name gets a suffix, the fallback inside .local-backup, never a failed import", async (t) => {
  const clock = Date.parse("2026-12-03T08:09:10.000Z");
  const stamp = importTimestamp(new Date(clock));
  assert.equal(stamp, "20261203T080910Z");
  const backup = await makeBackupZip(t);
  const backupContent = await contentMap(backup.sourceDir);

  async function importWith({ onRename, prepare, name = "data" } = {}) {
    const dataDir = path.join(await tempDir(t), name);
    await seedPopulated(dataDir, { count: 2, tag: "local", generation: 4 });
    await prepare?.(dataDir);
    const before = await buildArchiveInventory(dataDir);
    const lines = [];
    const manager = makeManager(t, dataDir, { now: () => clock, swapHooks: { onRename }, log: (line) => lines.push(line) });
    const ready = await uploadReady(manager, backup);
    await manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true });
    const done = await waitStage(manager, ["complete", "failed", "recovery_required"]);
    assert.equal(done.stage, "complete", JSON.stringify(done.error));
    assert.deepEqual(await contentMap(dataDir), backupContent, "the archive is the backup's");
    assert.deepEqual(await importFolder(dataDir), ["last-result.json"], "no journal or staging left");
    assert.deepEqual((await readLastImportResult(dataDir)).previousArchive, done.result.previousArchive);
    return { dataDir, before, done, lines, manager };
  }

  // 1) Kept beside the data folder, under the stamp of the import; usable by import-data.
  const plain = await importWith();
  assert.deepEqual(await keptBeside(plain.dataDir), [`data.before-import-${stamp}`]);
  const plainCopy = path.join(path.dirname(plain.dataDir), `data.before-import-${stamp}`);
  assert.deepEqual(plain.done.result.previousArchive, keptResult(plain.before, "beside_data", `data.before-import-${stamp}`));
  assert.deepEqual(await buildArchiveInventory(plainCopy), plain.before);
  assert.deepEqual(plain.lines, []);
  const previousContent = await contentMap(plainCopy);
  await plain.manager.stop();
  await importDataFolder({ from: plainCopy, to: plain.dataDir, replace: true });
  assert.deepEqual(await contentMap(plain.dataDir), previousContent, "the kept copy brings the previous archive back");

  // 2) A folder already has the name: the next suffix, the folder untouched.
  const taken = await importWith({
    prepare: async (dataDir) => {
      await mkdir(path.join(path.dirname(dataDir), `data.before-import-${stamp}`));
      await writeFile(path.join(path.dirname(dataDir), `data.before-import-${stamp}`, "mine.txt"), "not Wardrobe's");
    },
  });
  const takenParent = path.dirname(taken.dataDir);
  assert.deepEqual(await keptBeside(taken.dataDir), [`data.before-import-${stamp}`, `data.before-import-${stamp}-1`]);
  assert.deepEqual(await readdir(path.join(takenParent, `data.before-import-${stamp}`)), ["mine.txt"]);
  assert.equal(await readFile(path.join(takenParent, `data.before-import-${stamp}`, "mine.txt"), "utf8"), "not Wardrobe's");
  assert.deepEqual(taken.done.result.previousArchive, keptResult(taken.before, "beside_data", `data.before-import-${stamp}-1`));
  assert.deepEqual(await buildArchiveInventory(path.join(takenParent, `data.before-import-${stamp}-1`)), taken.before);

  // 3) The rename next to the data folder fails (another volume, no permission): kept inside .local-backup.
  const labels = [];
  const inside = await importWith({
    onRename: async (label) => {
      if (label.startsWith("keep:")) labels.push(label);
      if (label === "keep:beside_data:before") throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    },
  });
  assert.deepEqual(labels, ["keep:beside_data:before", "keep:inside_data:before", "keep:inside_data:after"]);
  assert.deepEqual(await keptBeside(inside.dataDir), []);
  assert.deepEqual(inside.done.result.previousArchive, keptResult(inside.before, "inside_data", `data.before-import-${stamp}`));
  assert.deepEqual(await buildArchiveInventory(path.join(inside.dataDir, ".local-backup", `data.before-import-${stamp}`)), inside.before);

  // 4) Every rename fails: the import still completes and says the copy is gone.
  const failed = await importWith({
    onRename: async (label) => {
      if (label.startsWith("keep:") && label.endsWith(":before")) throw Object.assign(new Error("held"), { code: "EPERM" });
    },
  });
  assert.deepEqual(await keptBeside(failed.dataDir), []);
  assert.deepEqual(await readdir(path.join(failed.dataDir, ".local-backup")), ["import"]);
  assert.deepEqual(failed.done.result.previousArchive, {
    kept: false, location: null, name: null, files: failed.before.files.length, bytes: keptResult(failed.before).bytes, reason: "move_failed",
  });
  assert.deepEqual(failed.lines, ["[local-backup] previous archive not kept: move_failed"]);

  // 5) No usable name (a data folder name too long to extend): no copy, and the outcome says so.
  const long = await importWith({ name: "d".repeat(205) });
  assert.deepEqual(await keptBeside(long.dataDir), []);
  assert.deepEqual(await readdir(path.join(long.dataDir, ".local-backup")), ["import"]);
  assert.deepEqual(long.done.result.previousArchive, {
    kept: false, location: null, name: null, files: long.before.files.length, bytes: keptResult(long.before).bytes, reason: "name_unavailable",
  });
  assert.deepEqual(long.lines, ["[local-backup] previous archive not kept: name_unavailable"]);
});

test("the previous archive name is chosen without ever failing, and recovery reports only the real copy", async (t) => {
  const base = await tempDir(t);
  const date = new Date(Date.parse("2026-12-03T08:09:10.000Z"));
  assert.equal(await freePreviousArchiveName(path.join(base, "data"), date), "data.before-import-20261203T080910Z");
  assert.equal(await freePreviousArchiveName(path.join(base, "x".repeat(230)), date), null, "too long");
  assert.equal(await freePreviousArchiveName(path.join(base, "data"), new Date(Number.NaN)), null, "invalid date");
  await mkdir(path.join(base, "data", ".local-backup", "data.before-import-20261203T080910Z"), { recursive: true });
  assert.equal(await freePreviousArchiveName(path.join(base, "data"), date), "data.before-import-20261203T080910Z-1", "free in both places");

  // A copy of a real previous archive, as the swap leaves it in its journal.
  const dataDir = path.join(base, "data");
  await seedPopulated(dataDir, { count: 2, tag: "prev", generation: 2 });
  const previousInventory = await buildArchiveInventory(dataDir);
  const rollback = path.join(dataDir, ".local-backup", "import", "tx", "rollback", "raw-1");
  const copyArchive = async (to) => {
    await mkdir(to, { recursive: true });
    for (const file of previousInventory.files) {
      await mkdir(path.dirname(path.join(to, ...file.path.split("/"))), { recursive: true });
      await cp(path.join(dataDir, ...file.path.split("/")), path.join(to, ...file.path.split("/")));
    }
  };
  const name = "data.before-import-20261203T080910Z-1";
  const journal = (extra, rollbackDirectory = rollback) => ({ id: "tx", rollbackDirectory, previousInventory, extra });

  // Nothing asked (an empty archive, a journal written before this existed).
  assert.equal(await keepPreviousArchive({ root: dataDir, journal: journal({ backupId: "b" }) }), null);
  assert.equal(await keepPreviousArchive({ root: dataDir, journal: journal({ keepPrevious: null }) }), null);
  assert.equal((await keepPreviousArchive({ root: dataDir, journal: journal({ keepPrevious: false }) })).reason, "name_unavailable");
  assert.equal((await keepPreviousArchive({ root: dataDir, journal: journal({ keepPrevious: "../escape.before-import-20261203T080910Z" }) })).reason, "name_unavailable");

  // A partial copy (a cleanup interrupted after a failed move) is never kept, and left where it is.
  await copyArchive(rollback);
  const partialFile = path.join(rollback, ...previousInventory.files.at(-1).path.split("/"));
  await rm(partialFile);
  assert.deepEqual(await keepPreviousArchive({ root: dataDir, journal: journal({ keepPrevious: name }) }), {
    kept: false, location: null, name: null, files: previousInventory.files.length, bytes: keptResult(previousInventory).bytes, reason: "incomplete",
  });
  assert.equal(await exists(rollback), true);
  assert.equal(await exists(path.join(base, name)), false);
  await rm(rollback, { recursive: true });

  // Recovery after the rename (no rollback copy any more): a foreign folder next to the data folder is not the copy.
  await mkdir(path.join(base, name));
  await writeFile(path.join(base, name, "library.json"), "[]");
  const missing = await keepPreviousArchive({ root: dataDir, journal: journal({ keepPrevious: name }) });
  assert.equal(missing.kept, false);
  assert.equal(missing.reason, "missing");
  await copyArchive(path.join(dataDir, ".local-backup", name));
  assert.deepEqual(await keepPreviousArchive({ root: dataDir, journal: journal({ keepPrevious: name }) }), keptResult(previousInventory, "inside_data", name));
  assert.deepEqual(await readdir(path.join(base, name)), ["library.json"], "the foreign folder is untouched");
});

test("the outcome file carries only a validated name for the previous archive, never a path", () => {
  const base = {
    version: 1, importId: "11111111-1111-4111-8111-111111111111", backupId: "22222222-2222-4222-8222-222222222222", outcome: "committed",
    recoveredAfterCrash: false, completedAt: "2026-12-03T08:09:10.000Z", archiveGeneration: 4, backup: null, settings: null,
  };
  assert.equal(normalizeImportResult(base).previousArchive, null, "an outcome written before this existed");
  const good = { kept: true, location: "beside_data", name: "data.before-import-20261203T080910Z-2", files: 3, bytes: 99, reason: null };
  assert.deepEqual(normalizeImportResult({ ...base, previousArchive: good }).previousArchive, good);
  for (const name of ["../data.before-import-20261203T080910Z", "a/data.before-import-20261203T080910Z", "C:\\data.before-import-20261203T080910Z", "..", "data", "/abs/x"]) {
    const value = normalizeImportResult({ ...base, previousArchive: { ...good, name } }).previousArchive;
    assert.equal(value.name, null, name);
    assert.equal(value.kept, false, name);
  }
  const unknown = normalizeImportResult({ ...base, previousArchive: { ...good, location: "/srv/elsewhere", extra: "x" } }).previousArchive;
  assert.equal(unknown.location, null);
  assert.equal(unknown.kept, false);
  assert.equal(Object.hasOwn(unknown, "extra"), false);
  assert.equal(normalizeImportResult({ ...base, previousArchive: { ...good, kept: false, reason: "Not A Reason!" } }).previousArchive.reason, null);
  assert.equal(normalizeImportResult({ ...base, previousArchive: "data.before-import-20261203T080910Z" }).previousArchive, null);
});

test("an expired token gives a new preview; a local change after the preview moves nothing", async (t) => {
  const dataDir = path.join(await tempDir(t), "data");
  await seedPopulated(dataDir, { count: 2, tag: "local", generation: 4 });
  const backup = await makeBackupZip(t);
  const now = manualClock();
  const manager = makeManager(t, dataDir, { now });
  const ready = await uploadReady(manager, backup);
  now.advance(11 * 60_000);
  await assert.rejects(manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true }), { code: "sync_conflict" });
  const fresh = await manager.status();
  assert.equal(fresh.stage, "ready");
  assert.notEqual(fresh.preview.actionToken, ready.preview.actionToken);
  await assert.rejects(manager.confirm({ importId: ready.importId, actionToken: "not-the-token", replaceConfirmed: true }), { code: "sync_conflict" });
  await assert.rejects(manager.confirm({ importId: "00000000-0000-0000-0000-000000000000", actionToken: "x" }), { code: "sync_conflict" });

  // The archive changes after the preview: the swap refuses before moving anything.
  const current = await manager.status();
  await writeFile(path.join(dataDir, "imported", "new-after-preview.png"), "new");
  const changed = await buildArchiveInventory(dataDir);
  await manager.confirm({ importId: ready.importId, actionToken: current.preview.actionToken, replaceConfirmed: true });
  const back = await waitStage(manager, ["ready", "failed", "complete"]);
  assert.equal(back.stage, "ready");
  assert.equal(back.error.code, "local_changed_after_preview");
  assert.deepEqual(await buildArchiveInventory(dataDir), changed, "archive intact");
  assert.notEqual(back.preview.actionToken, current.preview.actionToken);

  // A new confirmation reuses the verified staging.
  await manager.confirm({ importId: ready.importId, actionToken: back.preview.actionToken, replaceConfirmed: true });
  const done = await waitStage(manager, ["complete", "failed"]);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
  assert.deepEqual(await contentMap(dataDir), await contentMap(backup.sourceDir));
});

test("preconditions: review jobs (also when created after the confirmation), an R2 restore pending, a Drive sync on", async (t) => {
  const dataDir = path.join(await tempDir(t), "data");
  await seedPopulated(dataDir, { count: 2, tag: "local", generation: 4 });
  const before = await buildArchiveInventory(dataDir);
  const backup = await makeBackupZip(t);
  let injectJob = false;
  const manager = makeManager(t, dataDir, {
    testHooks: {
      async beforeMaintenance() {
        if (injectJob) await mkdir(path.join(dataDir, "jobs", "job-after-confirm"), { recursive: true });
      },
    },
  });
  const ready = await uploadReady(manager, backup);

  await mkdir(path.join(dataDir, "jobs", "job-1"), { recursive: true });
  assert.equal((await manager.status()).preview.jobsPending, 1);
  assert.deepEqual((await manager.status()).preview.blockers, ["import_jobs_pending"]);
  await assert.rejects(manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true }), { code: "import_jobs_pending" });
  const { rm } = await import("node:fs/promises");
  await rm(path.join(dataDir, "jobs"), { recursive: true });

  // A job that appears between the confirmation and the maintenance fails the import.
  injectJob = true;
  await manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true });
  const refused = await waitStage(manager, ["ready", "failed", "complete"]);
  assert.equal(refused.stage, "ready");
  assert.equal(refused.error.code, "import_jobs_pending");
  assert.deepEqual((await buildArchiveInventory(dataDir)).files, before.files, "nothing was swapped");
  injectJob = false;
  await rm(path.join(dataDir, "jobs"), { recursive: true });

  // An R2 restore that can be resumed.
  await writeRestoreIntent(dataDir, {
    version: 1, transactionId: "11111111-1111-4111-8111-111111111111", targetFingerprint: "a".repeat(64), headEtag: "\"etag\"",
    snapshotId: "snap", manifestSha256: "b".repeat(64), kind: "restore", createdAt: new Date().toISOString(),
  });
  await assert.rejects(manager.confirm({ importId: ready.importId, actionToken: refused.preview.actionToken, replaceConfirmed: true }), { code: "sync_restore_pending" });
  await rm(path.join(dataDir, ".cloudflare-r2"), { recursive: true });

  // A Drive sync on (also paused), read from the archive's own Drive state:
  // the import cannot be confirmed (Drive has no resume). No worker is wired.
  for (const paused of [false, true]) {
    await writeDriveState(dataDir, { version: 1, enabled: true, paused, phase: "idle" });
    const blocked = (await manager.status()).preview;
    assert.deepEqual(blocked.blockers, ["drive_sync_active"]);
    assert.equal(blocked.sync.driveEnabled, true);
    await assert.rejects(manager.confirm({ importId: ready.importId, actionToken: refused.preview.actionToken, replaceConfirmed: true }), { code: "drive_sync_active" });
    assert.deepEqual((await buildArchiveInventory(dataDir)).files, before.files);
  }
  await writeDriveState(dataDir, { version: 1, enabled: false, paused: true, phase: "disabled" });
  assert.deepEqual((await manager.status()).preview.blockers, []);

  // Desktop app: refused.
  const managed = makeManager(t, path.join(await tempDir(t), "data"), { managed: () => true });
  await assert.rejects(upload(managed, backup), { code: "managed_by_desktop" });
});

test("readGoogleDriveSyncMode: on/off from the persisted Drive state, unreadable never reads as off, nothing is written", async (t) => {
  const base = await tempDir(t);
  const dataDir = path.join(base, "data");
  await mkdir(dataDir, { recursive: true });
  const privateDir = path.join(dataDir, ".google-drive");
  const stateFile = path.join(privateDir, "sync-state.json");

  // No Drive folder: off, and the folder is not created.
  assert.equal(await readGoogleDriveSyncMode(dataDir), "off");
  assert.equal(await lstat(privateDir).catch((error) => error.code), "ENOENT");
  assert.equal(await readGoogleDriveSyncMode(path.join(base, "missing")), "off");
  // Only the archive coordination folder: off.
  await mkdir(path.join(privateDir, "archive-coordination"), { recursive: true });
  assert.equal(await readGoogleDriveSyncMode(dataDir), "off");

  const cases = [
    [{ version: 1, enabled: true, paused: false }, "on"],
    [{ version: 1, enabled: true, paused: true }, "on"],
    [{ enabled: true, candidate: { name: "not a valid candidate" } }, "on"],
    [{ version: 1, enabled: false, paused: true }, "off"],
    ["{ not json", "unreadable"],
    ["", "unreadable"],
    [{ version: 1, paused: false }, "unreadable"],
    [{ version: 1, enabled: "yes" }, "unreadable"],
    [{ version: 1, enabled: 1 }, "unreadable"],
    [[{ enabled: false }], "unreadable"],
    ["null", "unreadable"],
  ];
  for (const [state, expected] of cases) {
    await writeFile(stateFile, typeof state === "string" ? state : JSON.stringify(state));
    const before = await stat(stateFile);
    const bytes = await readFile(stateFile);
    assert.equal(await readGoogleDriveSyncMode(dataDir), expected, JSON.stringify(state));
    assert.deepEqual(await readFile(stateFile), bytes, "the state is not rewritten");
    assert.equal((await stat(stateFile)).mtimeMs, before.mtimeMs);
  }

  // A state file that is not a file.
  await rm(stateFile);
  await mkdir(stateFile);
  assert.equal(await readGoogleDriveSyncMode(dataDir), "unreadable");
  await rm(stateFile, { recursive: true });
  assert.equal(await readGoogleDriveSyncMode(dataDir), "off");

  // A Drive folder that is a file, or a link (a junction on Windows) to a
  // folder whose state says off: unreadable, never followed.
  await rm(privateDir, { recursive: true });
  await writeFile(privateDir, "not a folder");
  assert.equal(await readGoogleDriveSyncMode(dataDir), "unreadable");
  await rm(privateDir);
  const elsewhere = path.join(base, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(path.join(elsewhere, "sync-state.json"), JSON.stringify({ version: 1, enabled: false }));
  await symlink(elsewhere, privateDir, "junction");
  assert.equal(await readGoogleDriveSyncMode(dataDir), "unreadable");
});

test("readGoogleDriveSyncMode: a symlinked state file is unreadable", { skip: process.platform === "win32" && "file symlinks need a privilege on Windows" }, async (t) => {
  const base = await tempDir(t);
  const dataDir = path.join(base, "data");
  await mkdir(path.join(dataDir, ".google-drive"), { recursive: true });
  await writeFile(path.join(base, "state.json"), JSON.stringify({ version: 1, enabled: false }));
  await symlink(path.join(base, "state.json"), path.join(dataDir, ".google-drive", "sync-state.json"));
  assert.equal(await readGoogleDriveSyncMode(dataDir), "unreadable");
});

test("an unreadable Drive sync state refuses the web import (fail closed) and keeps the verified staging", async (t) => {
  const settings = sentinelSettings();
  const dataDir = path.join(await tempDir(t), "data");
  await seedPopulated(dataDir, { count: 2, tag: "local", generation: 4 });
  const before = await buildArchiveInventory(dataDir);
  const backup = await makeBackupZip(t, { settings });
  const manager = makeManager(t, dataDir);
  const ready = await uploadReady(manager, backup);
  assert.equal(ready.stage, "ready");
  const google = (preview) => preview.settings.groups.find((group) => group.id === "google-drive");
  assert.equal(google(ready.preview).available, true, "no Drive state: off, the group may be written");

  const stateFile = path.join(dataDir, ".google-drive", "sync-state.json");
  const unreadable = [
    ["invalid JSON", () => writeDriveState(dataDir, "{ broken")],
    ["no enabled", () => writeDriveState(dataDir, { version: 1, paused: false })],
    ["enabled not a boolean", () => writeDriveState(dataDir, { version: 1, enabled: "yes" })],
    ["a folder", async () => { await rm(stateFile, { force: true }); await mkdir(stateFile, { recursive: true }); }],
  ];
  for (const [label, make] of unreadable) {
    await make();
    const current = await manager.status();
    assert.equal(current.stage, "ready", label);
    assert.equal(current.importId, ready.importId, label);
    assert.deepEqual(current.preview.blockers, ["drive_sync_unreadable"], label);
    assert.equal(current.preview.sync.driveEnabled, false, label);
    assert.equal(current.preview.sync.driveLinked, true, label);
    assert.equal(google(current.preview).available, false, label);
    assert.equal(google(current.preview).blockedReason, "drive_linked", label);
    await assert.rejects(
      manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true }),
      { code: "drive_sync_unreadable", retryable: true, status: 409 },
      label,
    );
    assert.deepEqual((await buildArchiveInventory(dataDir)).files, before.files, label);
    assert.deepEqual(await importFolder(dataDir), [ready.importId], `${label}: the staging is kept`);
    await rm(stateFile, { recursive: true, force: true });
  }

  // Readable again and off: the blocker clears and the same staging imports.
  await writeDriveState(dataDir, { version: 1, enabled: false, paused: true, phase: "disabled" });
  const clear = await manager.status();
  assert.deepEqual(clear.preview.blockers, []);
  assert.equal(google(clear.preview).available, true);
  await manager.confirm({ importId: ready.importId, actionToken: clear.preview.actionToken, replaceConfirmed: true });
  const done = await waitStage(manager, ["complete", "failed"]);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
  assert.deepEqual(await contentMap(dataDir), await contentMap(backup.sourceDir));
});

test("a Drive sync state that turns unreadable before the maintenance fails the import in place; the R2 sync goes back to its mode", async (t) => {
  const dataDir = path.join(await tempDir(t), "data");
  await seedPopulated(dataDir, { count: 2, tag: "local", generation: 4 });
  const before = await buildArchiveInventory(dataDir);
  const backup = await makeBackupZip(t);
  const r2Calls = [];
  const r2 = {
    getSafeStatus: async () => ({ enabled: false }),
    pauseForLocalImport: async () => { r2Calls.push("pause"); return { enabled: true, paused: false }; },
    restoreAfterLocalImport: async (mode) => { r2Calls.push(["restore", mode]); },
  };
  let corrupt = true;
  const manager = makeManager(t, dataDir, {
    sync: { r2Worker: () => r2 },
    testHooks: {
      async beforeMaintenance() {
        if (corrupt) await writeDriveState(dataDir, "{ truncated");
      },
    },
  });
  const ready = await uploadReady(manager, backup);
  await writeDriveState(dataDir, { version: 1, enabled: false, paused: true, phase: "disabled" });
  assert.deepEqual((await manager.status()).preview.blockers, []);

  await manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true });
  const back = await waitStage(manager, ["ready", "failed", "complete"]);
  assert.equal(back.stage, "ready");
  assert.equal(back.error.code, "drive_sync_unreadable");
  assert.equal(back.error.retryable, true);
  assert.notEqual(back.preview.actionToken, ready.preview.actionToken, "a new preview");
  assert.deepEqual(back.preview.blockers, ["drive_sync_unreadable"]);
  assert.deepEqual((await buildArchiveInventory(dataDir)).files, before.files, "nothing was swapped");
  assert.deepEqual(r2Calls, ["pause", ["restore", { enabled: true, paused: false }]]);

  corrupt = false;
  await writeDriveState(dataDir, { version: 1, enabled: false, paused: true, phase: "disabled" });
  const retry = await manager.status();
  await manager.confirm({ importId: ready.importId, actionToken: retry.preview.actionToken, replaceConfirmed: true });
  const done = await waitStage(manager, ["complete", "failed"]);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
});

test("with the R2 sync on: paused for the import, nothing published after it; an error before the swap restores it", async (t) => {
  const fake = await fakeS3(t);
  const dataDir = path.join(await tempDir(t), "data");
  await seedPopulated(dataDir, { count: 3, tag: "local", generation: 2 });
  const { worker, config } = makeWorker(t, { dataDir, fake });
  await activateLocal(worker, config);
  const head = fake.get(headKey(config.keyPrefix));
  assert.ok(head, "a snapshot was published");
  const backup = await makeBackupZip(t);
  let injectJob = false;
  const manager = makeManager(t, dataDir, {
    sync: { r2Worker: () => worker },
    testHooks: { async beforeMaintenance() { if (injectJob) await mkdir(path.join(dataDir, "jobs", "late"), { recursive: true }); } },
  });

  // 1) An error before the swap: the sync goes back to its previous mode (on, not paused).
  let ready = await uploadReady(manager, backup);
  assert.equal(ready.preview.sync.r2Enabled, true);
  injectJob = true;
  await manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true });
  ready = await waitStage(manager, ["ready", "failed", "complete"]);
  assert.equal(ready.error.code, "import_jobs_pending");
  let state = await readR2SyncState(dataDir);
  assert.equal(state.enabled, true);
  assert.equal(state.paused, false);
  assert.equal(state.pausedReason, null);
  injectJob = false;
  const { rm } = await import("node:fs/promises");
  await rm(path.join(dataDir, "jobs"), { recursive: true });
  await worker.runOnce();

  // 2) The import: paused with local_import, no write reaches R2 afterwards.
  const headBefore = fake.get(headKey(config.keyPrefix));
  const writesBefore = fake.log.filter((entry) => ["PUT", "POST", "DELETE"].includes(entry.method)).length;
  await manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true });
  const done = await waitStage(manager, ["complete", "failed"]);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
  state = await readR2SyncState(dataDir);
  assert.equal(state.enabled, true);
  assert.equal(state.paused, true);
  assert.equal(state.pausedReason, "local_import");
  assert.equal((await worker.getSafeStatus()).pausedReason, "local_import");
  await worker.runOnce();
  await worker.syncNow();
  const writesAfter = fake.log.filter((entry) => ["PUT", "POST", "DELETE"].includes(entry.method)).length;
  assert.equal(writesAfter, writesBefore, "no write to R2 after the swap");
  assert.deepEqual(fake.get(headKey(config.keyPrefix)), headBefore, "the remote snapshot is intact");
  assert.deepEqual(await contentMap(dataDir), await contentMap(backup.sourceDir));
});

test("settings: applied after the commit, wrong passphrase refused first, R2 skipped while its sync is on, no secret anywhere", async (t) => {
  const settings = sentinelSettings();
  const backup = await makeBackupZip(t, { settings });
  const base = await tempDir(t);
  const dataDir = path.join(base, "data");
  await seedPopulated(dataDir, { count: 2, tag: "local", generation: 4 });
  const before = await buildArchiveInventory(dataDir);
  await writeFile(path.join(base, ".env"), "KEEP_ME=1\n");
  const saved = [];
  const r2Previous = { enabled: true, paused: false, pausedReason: null };
  const r2Calls = [];
  const fakeR2 = {
    getSafeStatus: async () => ({ enabled: true }),
    pauseForLocalImport: async () => { r2Calls.push("pause"); return r2Previous; },
    restoreAfterLocalImport: async () => { r2Calls.push("restore"); },
  };
  const manager = makeManager(t, dataDir, { root: base, env: {}, sync: { r2Worker: () => fakeR2 }, onEnvSaved: async (value) => { saved.push(value); } });

  const { lines, result: outputs } = await withConsoleCapture(async () => {
    const ready = await uploadReady(manager, backup);
    const outputsSeen = [JSON.stringify(ready)];
    const groups = Object.fromEntries(ready.preview.settings.groups.map((group) => [group.id, group]));
    assert.equal(groups["cloudflare-r2"].available, false);
    assert.equal(groups["cloudflare-r2"].blockedReason, "r2_sync_active");
    assert.deepEqual(groups.ai.secretNames, ["OPENAI_API_KEY"]);
    assert.equal(ready.preview.settings.config.OPENAI_IMAGE_MODEL, "gpt-image-sentinel-model", "non-secret values are shown");

    const wrong = manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true, settings: { groups: ["ai"], passphrase: "wrong passphrase here" } });
    await assert.rejects(wrong, (error) => error.code === "passphrase_invalid" && error.status === 400 && !error.message.includes("wrong"));
    await assert.rejects(manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true, settings: { groups: ["ai"] } }), { code: "passphrase_required" });
    assert.deepEqual(await buildArchiveInventory(dataDir), before, "nothing changed");
    assert.equal(await readFile(path.join(base, ".env"), "utf8"), "KEEP_ME=1\n");
    assert.deepEqual(r2Calls, []);

    const response = await manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true, settings: { groups: ["ai", "google-drive", "cloudflare-r2"], passphrase: settings.passphrase } });
    outputsSeen.push(JSON.stringify(response));
    const done = await waitStage(manager, ["complete", "failed"]);
    outputsSeen.push(JSON.stringify(done), JSON.stringify(await manager.status()));
    assert.equal(done.stage, "complete", JSON.stringify(done.error));
    assert.deepEqual(done.result.settings.applied, ["ai", "google-drive"]);
    assert.deepEqual(done.result.settings.skipped, [{ group: "cloudflare-r2", reason: "r2_sync_active" }]);
    return outputsSeen;
  });
  assert.deepEqual(r2Calls, ["pause"], "kept paused after the commit");
  const env = await readFile(path.join(base, ".env"), "utf8");
  assert.match(env, /^KEEP_ME=1$/m);
  assert.match(env, new RegExp(`^OPENAI_API_KEY=${settings.secrets.OPENAI_API_KEY}$`, "m"));
  assert.match(env, /^GOOGLE_DRIVE_FOLDER_ID=SentinelFolder_123$/m);
  assert.doesNotMatch(env, /CLOUDFLARE_R2_/);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].content, env);

  const lastResult = await readFile(path.join(dataDir, ".local-backup", "import", "last-result.json"), "utf8");
  const everything = [...outputs, ...lines, lastResult].join("\n");
  for (const secret of [...Object.values(settings.secrets), settings.passphrase, "wrong passphrase here"]) {
    assert.equal(everything.includes(secret), false, `secret leaked: ${secret.slice(0, 6)}`);
  }
});

test("cancel up to ready removes the staging; startup removes stagings without a journal", async (t) => {
  const dataDir = path.join(await tempDir(t), "data");
  await seedPopulated(dataDir, { count: 2, tag: "local" });
  const backup = await makeBackupZip(t);
  const manager = makeManager(t, dataDir);
  const ready = await uploadReady(manager, backup);
  assert.deepEqual(await manager.cancel({ importId: ready.importId }), { status: "cancelled" });
  assert.deepEqual(await importFolder(dataDir), []);
  assert.equal(await manager.status(), null);

  // A staging left by a stopped process: the next manager removes it.
  await mkdir(path.join(dataDir, ".local-backup", "import", "22222222-2222-4222-8222-222222222222", "incoming"), { recursive: true });
  const next = makeManager(t, dataDir);
  await next.init();
  assert.deepEqual(await importFolder(dataDir), []);
});

test("a confirmation racing a cancel or a shutdown never starts the import job", async (t) => {
  for (const race of ["cancel-first", "stop-first", "stop-while-confirming"]) {
    const dataDir = path.join(await tempDir(t), "data");
    await seedPopulated(dataDir, { count: 2, tag: "local", generation: 4 });
    const before = await buildArchiveInventory(dataDir);
    const backup = await makeBackupZip(t);
    let jobs = 0;
    let gate = null;
    const statfs = async () => { await gate; return { bavail: 1e9, bsize: 4096 }; };
    const manager = makeManager(t, dataDir, { statfs, testHooks: { beforeMaintenance: () => { jobs += 1; } } });
    const ready = await uploadReady(manager, backup);
    const confirm = () => manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true });
    if (race === "stop-while-confirming") {
      // The confirmation waits in its checks while the server closes.
      let release;
      gate = new Promise((resolve) => { release = resolve; });
      const confirming = confirm();
      await manager.stop();
      release();
      await assert.rejects(confirming, { code: "sync_conflict" }, race);
    } else {
      const withdrawing = race === "cancel-first" ? manager.cancel({ importId: ready.importId }) : manager.stop();
      await assert.rejects(confirm(), { code: "sync_conflict" }, race);
      await withdrawing;
    }
    await manager.settled();
    assert.equal(jobs, 0, race);
    assert.deepEqual(await buildArchiveInventory(dataDir), before, race);
    // A cancel deletes the staging; a shutdown keeps the verified preview for the next start.
    if (race === "cancel-first") assert.deepEqual(await importFolder(dataDir), [], race);
    else {
      assert.deepEqual(await importFolder(dataDir), [ready.importId], race);
      const record = JSON.parse(await readFile(path.join(dataDir, ".local-backup", "import", ready.importId, "staging.json"), "utf8"));
      assert.equal(record.ready.backupId, ready.preview.backup.backupId, race);
    }
  }
});

test("the default recovery creates nothing when there is no journal", async (t) => {
  const dataDir = path.join(await tempDir(t), "data");
  await seedPopulated(dataDir, { count: 1, tag: "x" });
  const results = await ensureArchiveRecovered(dataDir);
  assert.equal(await exists(path.join(dataDir, ".local-backup")), false);
  void results;
});

test("shutdown: close() during an upload drops the staging; during the swap it waits for the commit", async (t) => {
  // 1) Upload in progress.
  const { root, dataDir } = await makeRoot(t);
  const backup = await makeBackupZip(t);
  const server = await startServer({ port: 0, root, env: cleanEnv(), log: () => {} });
  t.after(() => server.close());
  const bytes = await readFile(backup.zip);
  const req = http.request({
    host: "127.0.0.1", port: server.port, path: "/api/local-backup/import/upload", method: "PUT",
    headers: { host: `localhost:${server.port}`, origin: `http://localhost:${server.port}`, "content-type": "application/zip", "content-length": String(bytes.length) },
  });
  req.on("error", () => {});
  req.on("response", (res) => res.resume());
  req.write(bytes.subarray(0, 1024));
  // The staging record is written before the body is read: wait for the first bytes.
  let uploading = await waitHttpStage(server, ["uploading"]);
  for (const waitStarted = Date.now(); uploading.transfer.doneBytes === 0 && Date.now() - waitStarted < 10_000;) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    uploading = await waitHttpStage(server, ["uploading"]);
  }
  assert.ok(uploading.transfer.doneBytes > 0);
  const started = Date.now();
  await server.close();
  assert.ok(Date.now() - started < 5_000, "close does not wait for the client");
  req.destroy();
  assert.deepEqual(await importFolder(dataDir), [], "staging removed");

  // 2) Swap in progress: the close waits for the commit.
  const other = await makeRoot(t);
  let release;
  let blockedAt = null;
  const gate = new Promise((resolve) => { release = resolve; });
  let renames = 0;
  const plugin = localBackupApi({ env: cleanEnv(), swapHooks: { onRename: async () => { renames += 1; if (renames === 3) { blockedAt = Date.now(); await gate; } } } });
  const swapping = await startServer({ port: 0, root: other.root, env: cleanEnv(), plugins: [plugin], log: () => {} });
  t.after(() => swapping.close());
  const uploaded = await request(swapping, "/api/local-backup/import/upload", { method: "PUT", body: bytes });
  assert.equal(uploaded.status, 202, uploaded.text);
  const ready = await waitHttpStage(swapping, ["ready", "failed"]);
  const confirmed = await request(swapping, "/api/local-backup/import/confirm", { method: "POST", body: { importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true } });
  assert.equal(confirmed.status, 202, confirmed.text);
  for (let i = 0; i < 1_000 && !blockedAt; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(blockedAt, "the swap reached the third rename");
  let closed = false;
  const closing = swapping.close().then(() => { closed = true; });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(closed, false, "close waits for the swap");
  release();
  await closing;
  assert.deepEqual(await contentMap(other.dataDir), await contentMap(backup.sourceDir), "committed");
  assert.deepEqual(await importFolder(other.dataDir), ["last-result.json"]);
});

test("over HTTP: wrong passphrase is a 400 before any change, settings reach .env, no secret in any response", async (t) => {
  const settings = sentinelSettings();
  const { root, dataDir } = await makeRoot(t);
  const backup = await makeBackupZip(t, { settings });
  const env = cleanEnv();
  const server = await startServer({ port: 0, root, env, log: () => {} });
  t.after(() => server.close());
  const before = await buildArchiveInventory(dataDir);
  const texts = [];
  const uploaded = await request(server, "/api/local-backup/import/upload", { method: "PUT", body: await readFile(backup.zip) });
  texts.push(uploaded.text);
  const ready = await waitHttpStage(server, ["ready", "failed"]);
  texts.push(JSON.stringify(ready));
  const body = (passphrase) => ({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true, settings: { groups: ["ai"], passphrase } });
  const wrong = await request(server, "/api/local-backup/import/confirm", { method: "POST", body: body("not the right passphrase") });
  texts.push(wrong.text);
  assert.equal(wrong.status, 400);
  assert.equal(wrong.json.error.code, "passphrase_invalid");
  assert.deepEqual(await buildArchiveInventory(dataDir), before);
  assert.equal(await exists(path.join(root, ".env")), false);

  const confirmed = await request(server, "/api/local-backup/import/confirm", { method: "POST", body: body(settings.passphrase) });
  texts.push(confirmed.text);
  assert.equal(confirmed.status, 202, confirmed.text);
  const done = await waitHttpStage(server, ["complete", "failed"]);
  texts.push(JSON.stringify(done), (await request(server, "/api/local-backup/status")).text);
  assert.equal(done.stage, "complete", JSON.stringify(done.error));
  assert.deepEqual(done.result.settings.applied, ["ai"]);
  const written = await readFile(path.join(root, ".env"), "utf8");
  assert.match(written, new RegExp(`^OPENAI_API_KEY=${settings.secrets.OPENAI_API_KEY}$`, "m"));
  // The standalone server reloads .env in place.
  assert.equal(server.env.OPENAI_API_KEY, settings.secrets.OPENAI_API_KEY);
  const all = texts.join("\n");
  for (const secret of [...Object.values(settings.secrets), settings.passphrase, "not the right passphrase"]) {
    assert.equal(all.includes(secret), false, `secret in a response: ${secret.slice(0, 6)}`);
  }
});

// ------------------------------------------------------------ recovery_required

/** An R2 worker that records whether the import paused it and put it back. */
function recordingR2() {
  const calls = [];
  return {
    calls,
    worker: {
      getSafeStatus: async () => ({ enabled: true }),
      pauseForLocalImport: async () => { calls.push("pause"); return { enabled: true, paused: false, pausedReason: null }; },
      restoreAfterLocalImport: async () => { calls.push("restore"); },
    },
  };
}

/**
 * A rename hook for the swap: the second rename of the swap fails (after one
 * file was moved) and, while `held.value` is true, every rollback rename
 * fails too, like a file an antivirus keeps open.
 */
function failingRenames(held) {
  let renames = 0;
  return async (label) => {
    if (!label.endsWith(":before")) return;
    if (label.startsWith("rollback:")) {
      if (held.value) throw Object.assign(new Error("held by another program"), { code: "EBUSY" });
      return;
    }
    renames += 1;
    if (renames === 2) throw Object.assign(new Error("disk gone"), { code: "EIO" });
  };
}

const journalFile = (dataDir) => path.join(dataDir, ".local-backup", "import", "restore-journal.json");

async function stuckImport(t, dataDir, backup, options = {}) {
  const manager = makeManager(t, dataDir, options);
  const ready = await uploadReady(manager, backup);
  assert.equal(ready.stage, "ready", JSON.stringify(ready.error));
  await manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true });
  const stuck = await waitStage(manager, ["recovery_required", "complete", "failed", "ready"]);
  assert.equal(stuck.stage, "recovery_required", JSON.stringify(stuck));
  return { manager, importId: ready.importId };
}

test("an unprovable rollback: recovery_required, a failed retry keeps the evidence, a successful retry restores the previous archive and frees the import", async (t) => {
  const dataDir = path.join(await tempDir(t), "data");
  await seedPopulated(dataDir, { count: 2, tag: "local", generation: 4 });
  const before = await buildArchiveInventory(dataDir);
  const backup = await makeBackupZip(t);
  const held = { value: true };
  const r2 = recordingR2();
  const { manager, importId } = await stuckImport(t, dataDir, backup, { swapHooks: { onRename: failingRenames(held) }, sync: { r2Worker: () => r2.worker } });

  assert.equal(await exists(journalFile(dataDir)), true, "the journal is kept as evidence");
  assert.equal(await exists(path.join(dataDir, ".local-backup", "import", importId)), true);
  await assert.rejects(upload(manager, backup), { code: "recovery_required" }, "not import_running");
  await assert.rejects(manager.cancel({ importId }), { code: "recovery_required" });
  assert.deepEqual(r2.calls, ["pause"]);

  // The recovery a restart runs, with the file still held: refused, nothing dropped.
  registerArchiveRecovery(dataDir, "local-backup", () => recoverLocalBackupImport({ dataDir, onRename: failingRenames(held) }));
  await assert.rejects(manager.recover(), { code: "recovery_required" });
  assert.equal(await exists(journalFile(dataDir)), true);
  assert.equal(await exists(path.join(dataDir, ".local-backup", "import", importId)), true);
  assert.equal((await manager.status()).stage, "recovery_required");

  // The file is released: the retry rolls back to the previous archive.
  held.value = false;
  assert.deepEqual(await manager.recover(), { status: "recovered" });
  assert.deepEqual(await buildArchiveInventory(dataDir), before, "the previous archive, byte for byte");
  assert.deepEqual(await importFolder(dataDir), ["last-result.json"]);
  const outcome = await manager.status();
  assert.equal(outcome.stage, "failed");
  assert.equal(outcome.importId, importId);
  assert.equal(outcome.result.outcome, "rolled_back");
  assert.equal(outcome.result.recoveredAfterCrash, true);
  assert.deepEqual(r2.calls, ["pause"], "the R2 sync stays paused after a recovery");

  // Nothing left to recover; the import is free again.
  assert.deepEqual(await manager.recover(), { status: "idle" });
  const again = await uploadReady(manager, backup);
  assert.equal(again.stage, "ready", JSON.stringify(again.error));
  assert.deepEqual(await manager.cancel({ importId: again.importId }), { status: "cancelled" });
  assert.deepEqual(await manager.cancel(), { status: "dismissed" });
  assert.equal(await manager.status(), null);
});

test("any writer resolving the journal releases the import of the running manager", async (t) => {
  const dataDir = path.join(await tempDir(t), "data");
  await seedPopulated(dataDir, { count: 2, tag: "local", generation: 4 });
  const before = await buildArchiveInventory(dataDir);
  const backup = await makeBackupZip(t);
  const r2 = recordingR2();
  const { manager, importId } = await stuckImport(t, dataDir, backup, { swapHooks: { onRename: failingRenames({ value: true }) }, sync: { r2Worker: () => r2.worker } });

  // A writer request runs the default recovery before its own write.
  await withArchiveWriteLease(dataDir, async () => {});
  assert.equal(await exists(journalFile(dataDir)), false);
  const outcome = await manager.status();
  assert.equal(outcome.stage, "failed");
  assert.equal(outcome.importId, importId);
  assert.equal(outcome.result.outcome, "rolled_back");
  assert.equal(outcome.result.recoveredAfterCrash, true);
  assert.deepEqual(await buildArchiveInventory(dataDir), before);
  assert.deepEqual(r2.calls, ["pause"]);
  const again = await uploadReady(manager, backup);
  assert.equal(again.stage, "ready", JSON.stringify(again.error));
});

test("a coordination error before the journal is a plain failure: staging removed, R2 back to its mode, archive untouched", async (t) => {
  const dataDir = path.join(await tempDir(t), "data");
  await seedPopulated(dataDir, { count: 2, tag: "local", generation: 4 });
  const before = await buildArchiveInventory(dataDir);
  const backup = await makeBackupZip(t);
  const r2 = recordingR2();
  const maintenance = path.join(dataDir, ".google-drive", "archive-coordination", "maintenance.json");
  let corrupt = true;
  const manager = makeManager(t, dataDir, {
    sync: { r2Worker: () => r2.worker },
    testHooks: {
      async beforeMaintenance() {
        if (!corrupt) return;
        await mkdir(path.dirname(maintenance), { recursive: true });
        await writeFile(maintenance, "not a maintenance record");
      },
    },
  });
  const ready = await uploadReady(manager, backup);
  await manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true });
  const failed = await waitStage(manager, ["failed", "recovery_required", "complete"]);
  assert.equal(failed.stage, "failed", JSON.stringify(failed));
  assert.equal(failed.error.code, "recovery_required");
  assert.deepEqual(await importFolder(dataDir), [], "the staging is removed");
  assert.deepEqual(r2.calls, ["pause", "restore"]);
  assert.deepEqual(await buildArchiveInventory(dataDir), before);

  corrupt = false;
  const { rm } = await import("node:fs/promises");
  await rm(maintenance, { force: true });
  assert.deepEqual(await manager.cancel(), { status: "dismissed" });
  const again = await uploadReady(manager, backup);
  assert.equal(again.stage, "ready", JSON.stringify(again.error));
});

test("a control error of the swap after a proven rollback: no recovery is needed, a plain failure with R2 back to its mode", async (t) => {
  const dataDir = path.join(await tempDir(t), "data");
  await seedPopulated(dataDir, { count: 2, tag: "local", generation: 4 });
  const before = await buildArchiveInventory(dataDir);
  const backup = await makeBackupZip(t);
  const r2 = recordingR2();
  let thrown = false;
  const onJournalSave = async (label, journal) => {
    if (!thrown && label === "journal:after" && journal.phase === "swapping") {
      thrown = true;
      throw new ArchiveMaintenanceError("archive_control_invalid");
    }
  };
  const manager = makeManager(t, dataDir, { swapHooks: { onJournalSave }, sync: { r2Worker: () => r2.worker } });
  const ready = await uploadReady(manager, backup);
  await manager.confirm({ importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true });
  // The status sees no journal and no recorded outcome: nothing is left to recover.
  const failed = await waitStage(manager, ["failed", "recovery_required", "complete", "ready"]);
  assert.ok(thrown);
  assert.equal(failed.stage, "failed", JSON.stringify(failed));
  assert.equal(failed.importId, ready.importId);
  assert.equal(await exists(journalFile(dataDir)), false, "the swap rolled back and cleaned its journal");
  assert.equal(failed.error.code, "recovery_required");
  assert.deepEqual(r2.calls, ["pause", "restore"]);
  assert.deepEqual(await importFolder(dataDir), []);
  assert.deepEqual(await buildArchiveInventory(dataDir), before);
  assert.deepEqual(await manager.cancel(), { status: "dismissed" });
  assert.equal(await manager.status(), null);
});
