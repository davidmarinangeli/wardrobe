import assert from "node:assert/strict";
import test from "node:test";
import {
  createCloudflareR2StorageController,
  formatCheckedAgo,
  presentR2Error,
  R2_SETTINGS_RESUME_KEY,
  R2_STATUS_READ_ERROR,
  r2StatusBadge,
  readR2Resume,
} from "../src/cloudflare-r2-storage.js";

const CONFIG = {
  managed: false,
  editable: true,
  state: "configured",
  missing: [],
  invalid: [],
  values: { accountId: "0123456789abcdef0123456789abcdef", jurisdiction: "eu", bucket: "wardrobe-backup", prefix: "wardrobe" },
  endpoint: "https://0123456789abcdef0123456789abcdef.eu.r2.cloudflarestorage.com",
  endpointOverridden: false,
  credentials: { accessKeyId: { present: true, hint: "…8f90" }, secretAccessKey: { present: true, hint: "…abcd", value: "LEAKED-SECRET" } },
  lockedFields: [],
  secretAccessKey: "LEAKED-SECRET",
};
const STATUS = { configured: true, state: "configured", missing: [], invalid: [], managed: false, target: { bucket: "wardrobe-backup", prefix: "wardrobe/", jurisdiction: "eu", endpointHost: "x" }, verification: null, backup: null, restore: null, maintenance: { active: false } };
const VERIFIED = { ok: true, checkedAt: "2026-12-02T10:00:00.000Z", current: true, capabilities: { list: true, write: true, delete: true }, remote: { kind: "unknown" }, error: null };

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    values,
  };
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
  const controller = createCloudflareR2StorageController({
    request: server.request,
    getWindow: () => null,
    storage: memoryStorage(),
    setTimeoutFn: () => 0,
    clearTimeoutFn: () => {},
    ...extra,
  });
  return controller;
}

test("start loads config and status and keeps only safe fields", async () => {
  const server = fakeServer({
    "/api/cloudflare-r2/config": () => response(200, CONFIG),
    "/api/cloudflare-r2/status": () => response(200, STATUS),
  });
  const controller = controllerFor(server);
  await controller.start();
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.config.values.bucket, "wardrobe-backup");
  assert.equal(snapshot.config.credentials.accessKeyId.hint, "…8f90");
  assert.equal(snapshot.status.state, "configured");
  assert.ok(!JSON.stringify(snapshot).includes("LEAKED-SECRET"), "unknown fields never reach the view");
  controller.stop();
});

test("a failed status read keeps the last status and shows an error", async () => {
  let fail = false;
  const server = fakeServer({
    "/api/cloudflare-r2/config": () => response(200, CONFIG),
    "/api/cloudflare-r2/status": () => (fail ? Promise.reject(new Error("offline")) : response(200, { ...STATUS, state: "connected", verification: VERIFIED })),
  });
  const controller = controllerFor(server);
  await controller.start();
  fail = true;
  await controller.poll();
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.status.state, "connected");
  assert.equal(snapshot.statusError, R2_STATUS_READ_ERROR);
  controller.stop();
});

test("saving on the standalone server refreshes and tests the connection", async () => {
  let saved = false;
  const server = fakeServer({
    "/api/cloudflare-r2/config": (options) => {
      if (options.method === "POST") { saved = true; return response(200, { saved: true, restarting: false, config: CONFIG }); }
      return response(200, { ...CONFIG, state: "unconfigured" });
    },
    "/api/cloudflare-r2/status": () => response(200, saved ? STATUS : { ...STATUS, configured: false, state: "unconfigured" }),
    "/api/cloudflare-r2/verify": () => response(200, { verification: VERIFIED }),
  });
  const controller = controllerFor(server);
  await controller.start();
  const result = await controller.saveConfig({ values: { bucket: "wardrobe-backup" }, credentials: { accessKeyId: "a", secretAccessKey: "b" } });
  assert.equal(result.saved, true);
  const post = server.calls.find((call) => call.method === "POST" && call.path === "/api/cloudflare-r2/config");
  assert.deepEqual(JSON.parse(post.body), { values: { bucket: "wardrobe-backup" }, credentials: { accessKeyId: "a", secretAccessKey: "b" } });
  assert.ok(server.calls.some((call) => call.path === "/api/cloudflare-r2/verify"));
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.busy, null);
  assert.equal(snapshot.lastVerification.ok, true);
  assert.deepEqual(snapshot.lastVerification.capabilities, { list: true, write: true, delete: true });
  controller.stop();
});

test("a save that restarts Vite leaves a resume flag and does not test yet", async () => {
  const storage = memoryStorage();
  const server = fakeServer({
    "/api/cloudflare-r2/config": (options) => response(200, options.method === "POST" ? { saved: true, restarting: true, config: CONFIG } : CONFIG),
    "/api/cloudflare-r2/status": () => response(200, STATUS),
    "/api/cloudflare-r2/verify": () => response(200, { verification: VERIFIED }),
  });
  const controller = controllerFor(server, { storage });
  await controller.start();
  await controller.saveConfig({ values: { prefix: "x" } });
  assert.equal(controller.getSnapshot().restarting, true);
  assert.deepEqual(JSON.parse(storage.getItem(R2_SETTINGS_RESUME_KEY)), { verify: true });
  assert.equal(readR2Resume(storage), true);
  assert.ok(!server.calls.some((call) => call.path === "/api/cloudflare-r2/verify"));
  controller.stop();

  // After the reload: the new controller finishes the job.
  const reloaded = controllerFor(server, { storage });
  await reloaded.start();
  assert.ok(server.calls.some((call) => call.path === "/api/cloudflare-r2/verify"));
  reloaded.stop();
});

test("a poll answered after a newer action started does not overwrite its state", async () => {
  let releasePoll;
  let pollCount = 0;
  const server = fakeServer({
    "/api/cloudflare-r2/config": () => response(200, CONFIG),
    "/api/cloudflare-r2/status": () => {
      pollCount += 1;
      if (pollCount === 2) return new Promise((resolve) => { releasePoll = () => resolve(response(200, { ...STATUS, state: "error" })); });
      return response(200, { ...STATUS, state: "connected", verification: VERIFIED });
    },
    "/api/cloudflare-r2/verify": () => response(200, { verification: VERIFIED }),
  });
  const controller = controllerFor(server);
  await controller.start();
  const slowPoll = controller.poll();
  await controller.verify();
  releasePoll();
  await slowPoll;
  assert.equal(controller.getSnapshot().status.state, "connected");
  controller.stop();
});

test("server errors become readable messages with field details", async () => {
  const server = fakeServer({
    "/api/cloudflare-r2/config": (options) => (options.method === "POST"
      ? response(400, { error: { code: "validation_failed", message: "x", retryable: false, fields: { bucket: "Nome non valido." } } })
      : response(200, CONFIG)),
    "/api/cloudflare-r2/status": () => response(200, STATUS),
    "/api/cloudflare-r2/credentials/clear": () => response(409, { error: { code: "managed_by_desktop" } }),
  });
  const controller = controllerFor(server);
  await controller.start();
  assert.equal(await controller.saveConfig({ values: { bucket: "B" } }), null);
  assert.deepEqual(controller.getSnapshot().fieldErrors, { bucket: "Nome non valido." });
  assert.equal(controller.getSnapshot().actionError.code, "validation_failed");
  assert.equal(await controller.clearCredentials(), null);
  assert.match(controller.getSnapshot().actionError.message, /app desktop/);
  assert.equal(controller.getSnapshot().busy, null);
  assert.equal(await controller.requestClose(), true);
  controller.stop();
});

test("badges, relative times and error copy", () => {
  assert.deepEqual(r2StatusBadge({ state: "connected" }), { tone: "ok", label: "Connesso" });
  assert.equal(r2StatusBadge({ state: "configuration_incomplete" }).tone, "warn");
  assert.equal(r2StatusBadge({ state: "error" }).tone, "error");
  assert.equal(r2StatusBadge(null).label, "…");
  const now = Date.parse("2026-12-02T10:10:00.000Z");
  assert.equal(formatCheckedAgo("2026-12-02T10:09:40.000Z", now), "adesso");
  assert.equal(formatCheckedAgo("2026-12-02T10:00:00.000Z", now), "10 min fa");
  assert.equal(formatCheckedAgo("garbage", now), "");
  const bucket = presentR2Error({ code: "r2_bucket_not_found", retryable: false });
  assert.match(bucket.action, /giurisdizione/);
  assert.equal(presentR2Error({ code: "made_up" }).message, "Non riesco a completare l’operazione su Cloudflare R2.");
});
