import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { googleDriveApi } from "../scripts/google-drive-api.mjs";
import { headKey } from "../scripts/cloudflare-r2-layout.mjs";
import { startServer } from "../scripts/server.mjs";
import { seedPopulated, tempDir } from "./helpers/r2-archive-fixture.mjs";
import { fakeS3, r2Env, TEST_ACCESS_KEY, TEST_SECRET } from "./helpers/r2-sync-harness.mjs";

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(AI_PROVIDER|OPENAI_|OPENROUTER_|GEMINI_|MINIMAX_|GOOGLE_DRIVE_|WARDROBE_|CLOUDFLARE_R2_)/.test(key)) delete env[key];
  return { ...env, ...extra };
}

async function serverRoot(t) {
  const root = await tempDir(t, "wardrobe-r2-api-");
  for (const dir of ["dist", "public"]) await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, "dist", "index.html"), "<!doctype html><title>stub</title>\n");
  await seedPopulated(path.join(root, "data"), { count: 2, decoys: true });
  return root;
}

function request(server, pathname, { method = "GET", body, origin = true, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const host = `localhost:${server.port}`;
    const all = { host, ...(origin && method !== "GET" ? { origin: `http://${host}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers };
    const req = http.request({ host: "127.0.0.1", port: server.port, path: pathname, method, headers: all }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json; try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}
const post = (server, pathname, body = {}, options = {}) => request(server, pathname, { method: "POST", body, ...options });

function assertSafe(response) {
  assert.ok(!response.text.includes(TEST_SECRET) && !response.text.includes(TEST_ACCESS_KEY), "no credentials");
  assert.ok(!/etag|uploadId|installationId|objects\/sha256|\.cloudflare-r2/i.test(response.text), `no internals: ${response.text.slice(0, 300)}`);
}

test("the server: backup envelope, activation through HTTP, sync now, guards and r2_in_use", async (t) => {
  const root = await serverRoot(t);
  const fake = await fakeS3(t);
  const server = await startServer({ port: 0, root, env: cleanEnv(r2Env(fake)), log: () => {} });
  t.after(() => server.close());

  let status = await request(server, "/api/cloudflare-r2/status");
  assert.equal(status.status, 200);
  assertSafe(status);
  assert.equal(status.json.backup.enabled, false);
  assert.equal(status.json.backup.state, "disabled");
  assert.equal(status.json.restore, null);
  assert.equal(status.json.archiveGeneration, 1);

  assert.equal((await request(server, "/api/cloudflare-r2/archive/sync-now")).status, 405);
  assert.equal((await post(server, "/api/cloudflare-r2/archive/sync-now", {}, { origin: false })).status, 403);
  assert.equal((await post(server, "/api/cloudflare-r2/archive/unknown")).status, 404);

  const preview = await post(server, "/api/cloudflare-r2/archive/activation/preview");
  assert.equal(preview.status, 200, preview.text);
  assertSafe(preview);
  assert.equal(preview.json.decision, "local_to_empty");
  const choice = await post(server, "/api/cloudflare-r2/archive/activation/choice", { actionToken: preview.json.actionToken, choice: "use-local" });
  assert.equal(choice.status, 202, choice.text);
  const synced = await post(server, "/api/cloudflare-r2/archive/sync-now");
  assert.equal(synced.status, 200);
  assertSafe(synced);
  assert.equal(synced.json.backup.state, "idle", synced.text);
  assert.ok(fake.get(headKey("wardrobe/")));
  for (const key of fake.keys()) assert.ok(!/\.env|\.google-drive|\.cloudflare-r2|jobs\//.test(key), key);

  status = await request(server, "/api/cloudflare-r2/status");
  assertSafe(status);
  assert.equal(status.json.backup.enabled, true);
  assert.equal(status.json.backup.lastCompleted.fileCount, status.json.backup.remote.fileCount);

  // Destination changes are refused while the backup is on.
  const moved = await post(server, "/api/cloudflare-r2/config", { values: { prefix: "elsewhere" } });
  assert.equal(moved.status, 409);
  assert.equal(moved.json.error.code, "r2_in_use");

  const disabled = await post(server, "/api/cloudflare-r2/archive/disable");
  assert.equal(disabled.status, 200);
  assert.equal(disabled.json.backup.enabled, false);
  assert.ok(fake.get(headKey("wardrobe/")), "disable keeps the R2 copy");
});

test("Drive: activation is retired unless a Drive sync is already on; restore routes are untouched", async (t) => {
  const root = await tempDir(t, "wardrobe-drive-retired-");
  const dataDir = path.join(root, "data");
  await seedPopulated(dataDir, { count: 1 });
  let backupEnabled = false;
  const calls = [];
  const service = {
    privateDir: path.join(dataDir, ".google-drive"), callbackOrigin: "http://localhost:5173", callbackUrl: "http://localhost:5173/api/google-drive/oauth/callback",
    getStatus: async () => ({ configured: true }), getTarget: async () => ({}),
  };
  const syncWorker = {
    start() {}, stop: async () => {}, runOnce: async () => ({}), getSafeStatus: async () => ({ backupEnabled }),
    recoverOrphanRestoreAuthorization: async () => false,
    pauseAndDrain: async () => { calls.push("pause"); return {}; },
    preview: async () => { calls.push("preview"); throw Object.assign(new Error("stop here"), { code: "google_unavailable", status: 503 }); },
    resume: async () => {}, cancelPreview: async () => {},
  };
  const plugin = googleDriveApi({ env: { WARDROBE_DATA_DIR: dataDir }, service, syncWorker });
  await plugin.configResolved({ root, publicDir: path.join(root, "public"), build: { outDir: "dist" }, command: "serve" });
  const middlewares = [];
  plugin.configureServer({ middlewares: { use: (fn) => middlewares.push(fn) } });
  const handler = middlewares.at(-1);
  const call = (url) => new Promise((resolve) => {
    const req = Object.assign(Readable.from([Buffer.from("{}")]), { url, method: "POST", headers: { origin: "http://localhost:5173", "content-type": "application/json" } });
    const res = { statusCode: 200, headers: {}, setHeader(name, value) { this.headers[name] = value; }, end(body) { resolve({ status: this.statusCode, json: JSON.parse(body) }); } };
    void handler(req, res, () => resolve({ status: "next" }));
  });
  for (const route of ["/api/google-drive/archive/activation/preview", "/api/google-drive/archive/activation/choice"]) {
    const refused = await call(route);
    assert.equal(refused.status, 409, route);
    assert.equal(refused.json.error.code, "drive_sync_retired");
    assert.match(refused.json.error.message, /sostituita da Cloudflare R2/);
  }
  assert.deepEqual(calls, []);
  // Restore preview keeps working (reaches the worker).
  const restore = await call("/api/google-drive/archive/restore/preview");
  assert.notEqual(restore.json?.error?.code, "drive_sync_retired");
  assert.ok(calls.includes("pause"));
  // An already active Drive sync can still be reviewed.
  backupEnabled = true;
  calls.length = 0;
  const active = await call("/api/google-drive/archive/activation/preview");
  assert.notEqual(active.json?.error?.code, "drive_sync_retired");
  assert.ok(calls.includes("pause"));
});
