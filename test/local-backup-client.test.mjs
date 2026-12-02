import assert from "node:assert/strict";
import test from "node:test";
import {
  CHECK_ROUTE, createLocalBackupController, formatArchiveSummary, formatBackupBytes, LOCAL_BACKUP_STATUS_ERROR,
  localBackupDownloadUrl, presentLocalBackupError, STATUS_ROUTE,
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
