import assert from "node:assert/strict";
import test from "node:test";
import {
  CANCEL_ROUTE, CHECK_ROUTE, CONFIRM_ROUTE, createLocalBackupController, formatArchiveSummary, formatBackupBytes, LOCAL_BACKUP_STATUS_ERROR,
  localBackupDownloadUrl, presentLocalBackupError, RECOVER_ROUTE, STATUS_ROUTE, UPLOAD_ROUTE,
} from "../src/local-backup.js";

const STATUS = { managed: false, archive: { files: 3120, bytes: 2_147_483_648 }, export: { running: false }, import: null, maintenance: { active: false } };
const CHECK = { ok: true, files: 3120, bytes: 2_147_483_648, zipBytes: 2_148_000_000, settings: null, warnings: [] };

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/** A scripted server: `routes[path]` is a function (options) → response or a promise of one. */
function fakeServer(routes) {
  const calls = [];
  const request = async (path, options = {}) => {
    calls.push({ path, method: options.method || "GET", body: options.body });
    const route = routes[path];
    if (!route) return response(404, { error: { code: "not_found" } });
    return route(options);
  };
  return { request, calls };
}

function controllerFor(server, extra = {}) {
  const downloads = [];
  const timers = [];
  const controller = createLocalBackupController({
    request: server.request,
    startDownload: (url) => downloads.push(url),
    setTimeoutFn: (fn, delay) => { timers.push(delay); return timers.length; },
    clearTimeoutFn: () => {},
    ...extra,
  });
  return { controller, downloads, timers };
}

test("formatting: Italian numbers and decimal units", () => {
  assert.equal(formatArchiveSummary({ files: 3120, bytes: 2_100_000_000 }), "3.120 file · 2,1 GB");
  assert.equal(formatBackupBytes(0), "0 byte");
  assert.equal(formatBackupBytes(999), "999 byte");
  assert.equal(formatBackupBytes(1_500), "1,5 kB");
  assert.equal(formatBackupBytes(312_000_000), "312 MB");
  assert.equal(formatArchiveSummary(null), "");
  assert.equal(localBackupDownloadUrl({ settings: true }), "/api/local-backup/export/download?settings=1");
  assert.equal(localBackupDownloadUrl(), "/api/local-backup/export/download?settings=0");
});

test("a successful check starts the browser download with the chosen settings", async () => {
  const server = fakeServer({
    [STATUS_ROUTE]: () => response(200, STATUS),
    [CHECK_ROUTE]: () => response(200, { ...CHECK, settings: { config: ["AI_PROVIDER"], dropped: [] } }),
  });
  const { controller, downloads } = controllerFor(server);
  await controller.start();
  assert.deepEqual(controller.getSnapshot().status.archive, { files: 3120, bytes: 2_147_483_648 });

  const seen = [];
  controller.subscribe(() => seen.push(controller.getSnapshot().busy));
  assert.equal(await controller.exportBackup({ settings: true }), true);
  assert.ok(seen.includes("export"), "busy while checking");
  assert.deepEqual(downloads, ["/api/local-backup/export/download?settings=1"]);
  const check = server.calls.find((call) => call.path === CHECK_ROUTE);
  assert.equal(check.method, "POST");
  assert.deepEqual(JSON.parse(check.body), { settings: true }, "never asks for secrets");
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.busy, null);
  assert.equal(snapshot.exportError, null);
  assert.deepEqual(snapshot.exported, { files: 3120, bytes: 2_147_483_648, zipBytes: 2_148_000_000, settings: { config: ["AI_PROVIDER"] } });
  controller.stop();
});

test("a failed check shows the message and the archive problems and downloads nothing", async () => {
  const errors = Array.from({ length: 25 }, (_, index) => `Missing referenced media: imported/missing-${index}.png`);
  const server = fakeServer({
    [STATUS_ROUTE]: () => response(200, STATUS),
    [CHECK_ROUTE]: () => response(409, { error: { code: "archive_invalid", message: "L'archivio locale non è valido.", retryable: false, errors } }),
  });
  const { controller, downloads } = controllerFor(server);
  await controller.start();
  assert.equal(await controller.exportBackup(), false);
  assert.deepEqual(downloads, []);
  const error = controller.getSnapshot().exportError;
  assert.equal(error.code, "archive_invalid");
  assert.equal(error.message, "L'archivio locale non è valido.");
  assert.equal(error.problems.length, 20);
  assert.equal(error.problems[0], errors[0]);
  assert.equal(error.moreProblems, 5);
  assert.equal(controller.getSnapshot().busy, null);

  const unportable = presentLocalBackupError({ code: "backup_unportable_path", paths: [{ path: "imported/a:b.png", reason: "invalid_character" }] });
  assert.deepEqual(unportable.problems, ["imported/a:b.png (invalid_character)"]);
  const unknown = presentLocalBackupError({ code: "something_new", message: "<script>" });
  assert.notEqual(unknown.message, "<script>", "unknown codes use the fallback copy");
  const unreachable = presentLocalBackupError({ code: "server_unreachable" });
  assert.match(unreachable.message, /server/);
  controller.stop();
});

test("a server that cannot be reached is an error, not a download", async () => {
  const server = { request: async (path) => { if (path === STATUS_ROUTE) return response(200, STATUS); throw new TypeError("Failed to fetch"); } };
  const { controller, downloads } = controllerFor(server);
  await controller.start();
  assert.equal(await controller.exportBackup(), false);
  assert.deepEqual(downloads, []);
  assert.equal(controller.getSnapshot().exportError.code, "server_unreachable");
  controller.stop();
});

test("managed mode: no export from the browser", async () => {
  const server = fakeServer({ [STATUS_ROUTE]: () => response(200, { ...STATUS, managed: true, archive: null }), [CHECK_ROUTE]: () => response(200, CHECK) });
  const { controller, downloads } = controllerFor(server);
  await controller.start();
  assert.equal(controller.getSnapshot().status.managed, true);
  assert.equal(await controller.exportBackup(), false);
  assert.deepEqual(downloads, []);
  assert.equal(server.calls.some((call) => call.path === CHECK_ROUTE), false);
  controller.stop();
});

test("maintenance: the export waits, the status is polled fast, and it unlocks when maintenance ends", async () => {
  let maintenance = true;
  const server = fakeServer({
    [STATUS_ROUTE]: () => response(200, { ...STATUS, maintenance: { active: maintenance } }),
    [CHECK_ROUTE]: () => response(200, CHECK),
  });
  const { controller, downloads, timers } = controllerFor(server, { pollIntervalMs: 15_000, fastPollMs: 2_000 });
  await controller.start();
  assert.equal(controller.getSnapshot().status.maintenance.active, true);
  assert.equal(timers.at(-1), 2_000, "fast polling during maintenance");
  assert.equal(await controller.exportBackup(), false);
  assert.deepEqual(downloads, []);

  maintenance = false;
  await controller.refresh();
  assert.equal(timers.at(-1), 15_000);
  assert.equal(await controller.exportBackup(), true);
  assert.equal(downloads.length, 1);
  controller.stop();
});

test("a failed status read keeps the last status and shows an error", async () => {
  let fail = false;
  const server = fakeServer({ [STATUS_ROUTE]: () => (fail ? response(500, { error: { code: "internal_error" } }) : response(200, STATUS)) });
  const { controller } = controllerFor(server);
  await controller.start();
  fail = true;
  await controller.refresh();
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.statusError, LOCAL_BACKUP_STATUS_ERROR);
  assert.deepEqual(snapshot.status.archive, STATUS.archive, "the last status stays");
  controller.stop();
});

test("a response arriving after stop() is dropped", async () => {
  let release;
  const server = fakeServer({
    [STATUS_ROUTE]: () => response(200, STATUS),
    [CHECK_ROUTE]: () => new Promise((resolve) => { release = () => resolve(response(200, CHECK)); }),
  });
  const { controller, downloads } = controllerFor(server);
  await controller.start();
  const pending = controller.exportBackup();
  await new Promise((resolve) => setImmediate(resolve));
  controller.stop();
  release();
  assert.equal(await pending, false);
  assert.deepEqual(downloads, [], "no download after the panel closed");
});

// ---------------------------------------------------------------- web import (Feature 06)

const PREVIEW = {
  actionToken: "token-1", expiresInMs: 600_000,
  backup: { backupId: "b", createdAt: "2026-12-01T10:00:00.000Z", appVersion: "0.2.0", source: "web", files: 10, bytes: 1000, aiMode: "prod" },
  local: { valid: true, populated: true, files: 5, bytes: 500 },
  decision: "different",
  settings: { config: { AI_PROVIDER: "openai" }, secretNames: ["OPENAI_API_KEY"], invalid: [], groups: [{ id: "ai", available: true, blockedReason: null, config: { AI_PROVIDER: "openai" }, secretNames: ["OPENAI_API_KEY"] }] },
  sync: { r2Enabled: true, driveEnabled: false, driveLinked: false },
  jobsPending: 0, blockers: [],
};

test("import: upload with progress, preview, confirmation without keeping the passphrase, one archive reload", async () => {
  let stage = null;
  const server = fakeServer({
    [STATUS_ROUTE]: () => response(200, {
      ...STATUS,
      maintenance: { active: stage === "swapping" },
      import: stage === null ? null
        : stage === "ready" ? { stage, importId: "imp-1", transfer: null, preview: PREVIEW, result: null, error: null }
          : stage === "complete" ? { stage, importId: "imp-1", transfer: null, preview: null, result: { outcome: "committed", importId: "imp-1", settings: { applied: ["ai"], skipped: [], shadowed: [] } }, error: null }
            : { stage, importId: "imp-1", transfer: null, preview: null, result: null, error: null },
    }),
    [CONFIRM_ROUTE]: () => { stage = "swapping"; return response(202, { status: "running", importId: "imp-1" }); },
  });
  const uploads = [];
  const reloads = [];
  const maintenance = [];
  const { controller, timers } = controllerFor(server, {
    uploadFile: async ({ url, file, onProgress }) => {
      uploads.push({ url, name: file.name });
      onProgress({ loaded: 50, total: 100 });
      stage = "extracting";
      return { ok: true, status: 202, body: { importId: "imp-1", stage: "extracting" } };
    },
    onArchiveChanged: () => reloads.push(Date.now()),
    onMaintenanceChange: (active) => maintenance.push(active),
  });
  await controller.start();
  const progress = [];
  controller.subscribe(() => { const value = controller.getSnapshot().uploadProgress; if (value) progress.push(value.loaded); });
  assert.equal(await controller.uploadBackup({ name: "backup.zip", size: 100 }), true);
  assert.deepEqual(uploads, [{ url: UPLOAD_ROUTE, name: "backup.zip" }]);
  assert.ok(progress.includes(50));
  await controller.refresh();
  assert.equal(timers.at(-1), 1_000, "fast polling while the server extracts");

  stage = "ready";
  await controller.refresh();
  assert.equal(controller.getSnapshot().status.import.preview.actionToken, "token-1");
  assert.equal(timers.at(-1), 15_000);
  assert.equal(await controller.confirmImport({ replaceConfirmed: true, groups: ["ai"], passphrase: "correct horse battery staple" }), true);
  const sent = JSON.parse(server.calls.find((call) => call.path === CONFIRM_ROUTE).body);
  assert.deepEqual(sent, { importId: "imp-1", actionToken: "token-1", replaceConfirmed: true, settings: { groups: ["ai"], passphrase: "correct horse battery staple" } });
  assert.equal(JSON.stringify(controller.getSnapshot()).includes("correct horse"), false, "the passphrase is not kept");
  await controller.refresh();
  assert.ok(maintenance.includes(true), "maintenance reported to the app");

  stage = "complete";
  await controller.refresh();
  await controller.refresh();
  assert.equal(reloads.length, 1, "one reload after the import");
  assert.equal(maintenance.at(-1), false);
  controller.stop();
});

test("import: refused upload and wrong passphrase are shown; cancel sends the import id", async () => {
  const server = fakeServer({
    [STATUS_ROUTE]: () => response(200, { ...STATUS, import: { stage: "ready", importId: "imp-2", transfer: null, preview: PREVIEW, result: null, error: null } }),
    [CONFIRM_ROUTE]: () => response(400, { error: { code: "passphrase_invalid", message: "Passphrase errata.", retryable: false } }),
    [CANCEL_ROUTE]: () => response(200, { status: "cancelled" }),
  });
  const { controller } = controllerFor(server, { uploadFile: async () => response(409, { error: { code: "import_running" } }) });
  await controller.start();
  assert.equal(await controller.uploadBackup({ name: "b.zip", size: 1 }), false, "no new upload while a preview is open");
  assert.equal(await controller.confirmImport({ replaceConfirmed: true, groups: ["ai"], passphrase: "nope nope nope" }), false);
  assert.equal(controller.getSnapshot().importError.code, "passphrase_invalid");
  assert.equal(controller.getSnapshot().importError.message, "Passphrase errata.");
  assert.equal(await controller.cancelImport(), true);
  assert.deepEqual(JSON.parse(server.calls.find((call) => call.path === CANCEL_ROUTE).body), { importId: "imp-2" });
  controller.stop();

  const idle = fakeServer({ [STATUS_ROUTE]: () => response(200, STATUS) });
  const { controller: other } = controllerFor(idle, { uploadFile: async () => ({ ok: false, status: 400, body: { error: { code: "backup_invalid", message: "Il file non è un backup Wardrobe valido o è danneggiato.", errors: ["missing entry: backup.json"] } } }) });
  await other.start();
  assert.equal(await other.uploadBackup({ name: "x.zip", size: 1 }), false);
  assert.equal(other.getSnapshot().importError.code, "backup_invalid");
  assert.deepEqual(other.getSnapshot().importError.problems, ["missing entry: backup.json"]);
  const offline = controllerFor(idle, { uploadFile: async () => { throw new TypeError("network"); } }).controller;
  await offline.start();
  assert.equal(await offline.uploadBackup({ name: "x.zip", size: 1 }), false);
  assert.equal(offline.getSnapshot().importError.code, "upload_failed");
  other.stop();
  offline.stop();
});

test("recoverImport posts an empty body, shows a refusal and treats a lost connection as a status refresh", async () => {
  let answer = () => response(409, { error: { code: "recovery_required", message: "Ripristino non riuscito.", retryable: false } });
  const stuck = { stage: "recovery_required", importId: "imp-3", transfer: null, preview: null, result: null, error: { code: "recovery_required" } };
  const server = fakeServer({
    [STATUS_ROUTE]: () => response(200, { ...STATUS, import: stuck }),
    [RECOVER_ROUTE]: () => answer(),
  });
  const { controller } = controllerFor(server);
  await controller.start();
  const busy = [];
  controller.subscribe(() => busy.push(controller.getSnapshot().importBusy));

  assert.equal(await controller.recoverImport(), false);
  const sent = server.calls.find((call) => call.path === RECOVER_ROUTE);
  assert.equal(sent.method, "POST");
  assert.deepEqual(JSON.parse(sent.body), {});
  assert.ok(busy.includes("recover"));
  assert.equal(controller.getSnapshot().importBusy, null);
  assert.equal(controller.getSnapshot().importError.code, "recovery_required");
  assert.equal(controller.getSnapshot().importError.message, "Ripristino non riuscito.");

  // The connection drops while the server recovers: not an error, the status tells.
  answer = () => { throw new TypeError("network"); };
  const statusReads = server.calls.filter((call) => call.path === STATUS_ROUTE).length;
  assert.equal(await controller.recoverImport(), false);
  assert.equal(controller.getSnapshot().importError, null);
  assert.ok(server.calls.filter((call) => call.path === STATUS_ROUTE).length > statusReads, "the status is read again");

  answer = () => response(200, { status: "recovered" });
  assert.equal(await controller.recoverImport(), true);
  assert.equal(controller.getSnapshot().importError, null);
  controller.stop();
});
