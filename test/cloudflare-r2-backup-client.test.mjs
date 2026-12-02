import assert from "node:assert/strict";
import test from "node:test";
import { createCloudflareR2StorageController, formatEta, formatR2Bytes, formatTransfer, r2TransferActive } from "../src/cloudflare-r2-storage.js";

const CONFIG = { managed: false, editable: true, state: "configured", missing: [], invalid: [], values: { accountId: "0123456789abcdef0123456789abcdef", jurisdiction: "default", bucket: "b", prefix: "" }, credentials: {}, lockedFields: [] };
const BASE = { configured: true, state: "connected", missing: [], invalid: [], managed: false, target: null, verification: null, restore: null, maintenance: { active: false }, archiveGeneration: 3 };
const IDLE = { ...BASE, backup: { enabled: true, state: "idle", transfer: null, remote: { fileCount: 3, totalBytes: 10, storageBytes: 10 }, lastCompleted: null } };
const TRANSFER = { direction: "upload", phase: "transferring", files: 450, doneFiles: 120, bytes: 312_000_000, doneBytes: 85_300_000, skippedFiles: 0, bytesPerSecond: 2_400_000, etaSeconds: 94, startedAt: "2026-12-02T10:15:00.000Z" };

const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function harness(routes) {
  const calls = [];
  const timers = [];
  const request = async (path, options = {}) => {
    calls.push({ path, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
    const route = routes[path];
    if (!route) return response(404, { error: { code: "not_found" } });
    return route(options);
  };
  const archives = [];
  const controller = createCloudflareR2StorageController({
    request, getWindow: () => null, storage: null,
    setTimeoutFn: (fn, delay) => { timers.push(delay); return timers.length; }, clearTimeoutFn: () => {},
    onArchiveChanged: (info) => archives.push(info),
  });
  return { controller, calls, timers, archives };
}

test("formatTransfer writes Italian numbers, units and ETAs", () => {
  assert.equal(formatTransfer(TRANSFER).line, "Caricamento · 120/450 file · 85,3/312,0 MB · 2,4 MB/s · circa 2 min");
  assert.equal(formatTransfer({ direction: "download", files: 1, doneFiles: 0, bytes: 0, doneBytes: 0, bytesPerSecond: null, etaSeconds: null }).line, "Scaricamento · 0/1 file");
  const big = formatTransfer({ direction: "download", files: 3_120, doneFiles: 1_204, bytes: 2_034_000_000, doneBytes: 1_017_000_000, bytesPerSecond: 800_000, etaSeconds: 7_200 });
  assert.equal(big.line, "Scaricamento · 1.204/3.120 file · 1,0/2,0 GB · 800,0 kB/s · circa 2 h");
  assert.equal(big.ratio, 0.5);
  assert.equal(formatTransfer({ direction: "upload", files: 2, doneFiles: 1, bytes: 900, doneBytes: 300, bytesPerSecond: 0, etaSeconds: null }).bytesText, "300/900 B");
  assert.equal(formatTransfer({ ...TRANSFER, phase: "publishing" }).label, "Pubblicazione");
  assert.equal(formatTransfer(null), null);
  assert.equal(formatEta(null), "");
  assert.equal(formatEta(20), "meno di un minuto");
  assert.equal(formatR2Bytes(512), "512 B");
  assert.equal(formatR2Bytes(1_500), "1,5 kB");
  assert.equal(formatTransfer({ ...TRANSFER, bytes: 0, doneBytes: 0 }).ratio, null, "unknown totals: indeterminate");
});

test("polling runs at 1 s during a transfer or a restore and at 15 s at rest", async () => {
  let status = { ...IDLE, backup: { ...IDLE.backup, state: "syncing", transfer: TRANSFER } };
  const { controller, timers } = harness({ "/api/cloudflare-r2/config": () => response(200, CONFIG), "/api/cloudflare-r2/status": () => response(200, status) });
  await controller.start();
  assert.equal(timers.at(-1), 1_000);
  status = IDLE;
  await controller.poll();
  assert.equal(timers.at(-1), 15_000);
  status = { ...IDLE, restore: { stage: "downloading", transfer: { ...TRANSFER, direction: "download" } } };
  await controller.poll();
  assert.equal(timers.at(-1), 1_000);
  assert.equal(r2TransferActive({ ...IDLE, maintenance: { active: true } }), true);
  controller.stop();
});

test("activation preview, a destructive choice and a stale response that never resurrects the preview", async () => {
  const preview = { actionToken: "tok-1", operation: "activation", decision: "different", choices: ["use-local", "use-r2", "cancel"], local: { valid: true, populated: true, files: 5, bytes: 50 }, remote: { valid: true, exists: true, populated: true, files: 7, bytes: 70, publishedAt: "2026-12-02T11:03:00.000Z", writerLabel: "MacBook-di-Anna" } };
  let resolveChoice;
  const { controller, calls } = harness({
    "/api/cloudflare-r2/config": () => response(200, CONFIG),
    "/api/cloudflare-r2/status": () => response(200, IDLE),
    "/api/cloudflare-r2/archive/activation/preview": () => response(200, preview),
    "/api/cloudflare-r2/archive/activation/choice": () => new Promise((resolve) => { resolveChoice = resolve; }),
  });
  await controller.start();
  await controller.previewActivation();
  const snap = controller.getSnapshot();
  assert.equal(snap.preview.decision, "different");
  assert.equal(snap.preview.remote.writerLabel, "MacBook-di-Anna");
  assert.ok(!JSON.stringify(snap.preview).includes("etag"));
  const choosing = controller.choose("use-r2");
  assert.equal(controller.getSnapshot().busy, "choose-use-r2");
  // Another action while busy is ignored.
  assert.equal(await controller.syncNow(), null);
  resolveChoice(response(202, { status: "running", operationId: "op" }));
  await choosing;
  assert.equal(controller.getSnapshot().preview, null);
  assert.equal(controller.getSnapshot().archiveNotice, "restore-started");
  const choice = calls.find((call) => call.path.endsWith("activation/choice"));
  assert.deepEqual(choice.body, { actionToken: "tok-1", choice: "use-r2" });

  controller.stop();
});

test("a stale-evidence error drops the preview; requestClose cancels an owned preview first", async () => {
  const preview = { actionToken: "tok-2", decision: "local_to_empty", choices: ["use-local", "cancel"], local: { valid: true, populated: true, files: 3, bytes: 30 }, remote: { valid: true, exists: false, populated: false, files: 0, bytes: 0 } };
  let choiceResponse = () => response(409, { error: { code: "sync_conflict", message: "x", retryable: false } });
  const { controller, calls } = harness({
    "/api/cloudflare-r2/config": () => response(200, CONFIG),
    "/api/cloudflare-r2/status": () => response(200, IDLE),
    "/api/cloudflare-r2/archive/activation/preview": () => response(200, preview),
    "/api/cloudflare-r2/archive/activation/choice": (options) => choiceResponse(options),
  });
  await controller.start();
  await controller.previewActivation();
  await controller.choose("use-local");
  assert.equal(controller.getSnapshot().preview, null);
  assert.equal(controller.getSnapshot().actionError.code, "sync_conflict");
  assert.match(controller.getSnapshot().actionError.message, /scaduta/);

  choiceResponse = () => response(200, { status: "cancelled" });
  await controller.previewActivation();
  assert.ok(controller.getSnapshot().preview);
  assert.equal(await controller.requestClose(), true);
  const cancel = calls.filter((call) => call.path.endsWith("activation/choice")).at(-1);
  assert.deepEqual(cancel.body, { actionToken: "tok-2", choice: "cancel" });
  assert.equal(controller.getSnapshot().preview, null);
  assert.equal(await controller.requestClose(), true, "nothing owned: closes at once");
  controller.stop();
});

test("restore actions, interrupted restore and the archive generation change", async () => {
  let status = { ...IDLE, restore: { stage: "interrupted", resumable: true, transfer: null } };
  const { controller, calls, archives } = harness({
    "/api/cloudflare-r2/config": () => response(200, CONFIG),
    "/api/cloudflare-r2/status": () => response(200, status),
    "/api/cloudflare-r2/archive/restore/resume": () => response(202, { status: "running", operationId: "op" }),
    "/api/cloudflare-r2/archive/restore/abandon": () => response(200, { status: "abandoned" }),
    "/api/cloudflare-r2/archive/restore/preview": () => response(200, { actionToken: "tok-3", decision: "r2_to_empty", choices: ["use-r2", "cancel"], local: {}, remote: { valid: true, exists: true, populated: true, files: 3, bytes: 3 } }),
    "/api/cloudflare-r2/archive/restore/confirm": () => response(202, { status: "running", operationId: "op2" }),
    "/api/cloudflare-r2/archive/sync-now": () => response(200, { backup: IDLE.backup }),
    "/api/cloudflare-r2/archive/disable": () => response(200, { backup: { enabled: false } }),
  });
  await controller.start();
  assert.equal(controller.getSnapshot().status.restore.stage, "interrupted");
  await controller.resumeRestore();
  assert.equal(controller.getSnapshot().archiveNotice, "restore-started");
  await controller.abandonRestore();
  await controller.previewRestore();
  assert.equal(controller.getSnapshot().preview.operation, "restore");
  await controller.confirmRestore();
  assert.ok(calls.some((call) => call.path.endsWith("restore/confirm") && call.body.choice === "use-r2"));
  await controller.syncNow();
  await controller.disable();
  assert.equal(controller.getSnapshot().archiveNotice, "disabled");
  // The restore completes: a new generation reloads the views once.
  status = { ...IDLE, archiveGeneration: 4, restore: { stage: "complete" } };
  await controller.poll();
  await controller.poll();
  assert.deepEqual(archives, [{ archiveGeneration: 4 }]);
  controller.stop();
});

test("a failed status read keeps the last confirmed snapshot (mode never flips)", async () => {
  let fail = false;
  const { controller } = harness({
    "/api/cloudflare-r2/config": () => response(200, CONFIG),
    "/api/cloudflare-r2/status": () => (fail ? Promise.reject(new Error("offline")) : response(200, IDLE)),
  });
  await controller.start();
  fail = true;
  await controller.poll();
  assert.equal(controller.getSnapshot().status.backup.enabled, true);
  assert.ok(controller.getSnapshot().statusError);
  controller.stop();
});
