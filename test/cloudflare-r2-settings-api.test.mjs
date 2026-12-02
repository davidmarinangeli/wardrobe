import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildArchiveInventory } from "../scripts/archive-store.mjs";
import { parseEnvContent, removeEnvKeys, updateEnvFile } from "../scripts/env-file.mjs";
import { startServer } from "../scripts/server.mjs";
import { cloudflareR2SettingsApi } from "../scripts/cloudflare-r2-settings-api.mjs";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ACCESS_KEY = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const SECRET = "5ec4e75ec4e75ec4e75ec4e75ec4e75ec4e75ec4e75ec4e75ec4e75ec4e7abcd";
const INDEX_HTML = "<!doctype html><title>stub</title>\n";

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(AI_PROVIDER|OPENAI_|OPENROUTER_|GEMINI_|MINIMAX_|GOOGLE_DRIVE_|WARDROBE_|CLOUDFLARE_R2_)/.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}

async function makeRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-r2-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(path.join(root, "dist"), { recursive: true });
  await mkdir(path.join(root, "data"), { recursive: true });
  await mkdir(path.join(root, "public"), { recursive: true });
  await writeFile(path.join(root, "dist", "index.html"), INDEX_HTML);
  return root;
}

async function start(t, root, { env = {}, ...options } = {}) {
  const server = await startServer({ port: 0, root, env: cleanEnv(env), log: () => {}, ...options });
  t.after(() => server.close());
  return server;
}

function request(server, pathname, { method = "GET", headers = {}, body, origin = true } = {}) {
  return new Promise((resolve, reject) => {
    const host = `localhost:${server.port}`;
    const allHeaders = { host, ...(origin && method !== "GET" ? { origin: `http://${host}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers };
    const req = http.request({ host: "127.0.0.1", port: server.port, path: pathname, method, headers: allHeaders }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

const post = (server, pathname, body = {}, options = {}) => request(server, pathname, { method: "POST", body, ...options });

function assertNoSecrets(response) {
  assert.ok(!response.text.includes(SECRET), "the secret never leaves the server");
  assert.ok(!response.text.includes(ACCESS_KEY), "the full access key id never leaves the server");
}

const FULL = {
  values: { accountId: ACCOUNT.toUpperCase(), jurisdiction: "eu", bucket: "wardrobe-backup", prefix: "/wardrobe/" },
  credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET },
};

/** A tiny S3 stand-in on loopback. `scenario` picks the answer per operation. */
async function fakeS3(t, scenario = {}) {
  const objects = new Map();
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    seen.push({ method: req.method, path: url.pathname, search: url.search, authorization: req.headers.authorization || "" });
    const isList = req.method === "GET" && url.searchParams.has("list-type");
    const operation = isList ? "list" : req.method.toLowerCase();
    const forced = scenario[operation];
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (forced) {
        res.statusCode = forced.status;
        res.setHeader("Content-Type", "application/xml");
        res.end(forced.code && req.method !== "HEAD" ? `<?xml version="1.0"?><Error><Code>${forced.code}</Code><Message>secret detail ${ACCESS_KEY}</Message></Error>` : "");
        return;
      }
      if (req.method === "GET" && !isList) {
        const object = objects.get(url.pathname);
        res.statusCode = object ? 200 : 404;
        res.end(object || "");
      } else if (req.method === "GET") {
        res.setHeader("Content-Type", "application/xml");
        res.end(`<?xml version="1.0"?><ListBucketResult><KeyCount>${objects.size ? 1 : 0}</KeyCount></ListBucketResult>`);
      } else if (req.method === "PUT") {
        objects.set(url.pathname, Buffer.concat(chunks));
        res.end();
      } else if (req.method === "HEAD") {
        const object = objects.get(url.pathname);
        res.statusCode = object ? 200 : 404;
        if (object) res.setHeader("Content-Length", String(object.length));
        res.end();
      } else if (req.method === "DELETE") {
        objects.delete(url.pathname);
        res.statusCode = 204;
        res.end();
      } else {
        res.statusCode = 405;
        res.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { endpoint: `http://127.0.0.1:${server.address().port}`, objects, seen };
}

test("env-file edits keep other lines, remove keys and never lose concurrent updates", async (t) => {
  assert.equal(removeEnvKeys("# keep\nA=1\nexport B=2\nC=3\n", ["A", "B"]), "# keep\nC=3\n");
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-env-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, ".env"), "# my comment\nOPENAI_API_KEY=sk-x\n");
  await Promise.all([
    updateEnvFile(root, { set: { ONE: "1" } }),
    updateEnvFile(root, { set: { TWO: "2" } }),
    updateEnvFile(root, { remove: ["OPENAI_API_KEY"] }),
  ]);
  const content = await readFile(path.join(root, ".env"), "utf8");
  assert.match(content, /^# my comment\n/);
  assert.deepEqual(parseEnvContent(content), { ONE: "1", TWO: "2" });
  const { removed } = await updateEnvFile(root, { remove: ["ONE", "MISSING"] });
  assert.deepEqual(removed, ["ONE"]);
});

test("R2 settings: unconfigured reads work without an AI key and writes need the same origin", async (t) => {
  const root = await makeRoot(t);
  const server = await start(t, root);
  const config = await request(server, "/api/cloudflare-r2/config");
  assert.equal(config.status, 200);
  assert.equal(config.json.state, "unconfigured");
  assert.equal(config.json.managed, false);
  assert.equal(config.json.editable, true);
  assert.deepEqual(config.json.credentials, { accessKeyId: { present: false, hint: null }, secretAccessKey: { present: false, hint: null } });
  const status = await request(server, "/api/cloudflare-r2/status");
  assert.equal(status.status, 200);
  assert.equal(status.json.state, "unconfigured");
  assert.equal(status.json.verification, null);
  assert.equal(status.json.backup, null);
  assert.equal(status.json.maintenance.active, false);

  assert.equal((await post(server, "/api/cloudflare-r2/config", FULL, { headers: { origin: "http://evil.example" } })).status, 403);
  assert.equal((await post(server, "/api/cloudflare-r2/config", FULL, { origin: false })).status, 403);
  assert.equal((await post(server, "/api/cloudflare-r2/config", "not json")).status, 400);
  assert.equal((await request(server, "/api/cloudflare-r2/verify")).status, 405);
  assert.equal((await request(server, "/api/cloudflare-r2/unknown")).status, 404);
  await assert.rejects(stat(path.join(root, ".env")), { code: "ENOENT" });
});

test("R2 settings: save, mask, replace and remove credentials in .env without a restart", async (t) => {
  const root = await makeRoot(t);
  await writeFile(path.join(root, ".env"), "# hand-written\nOPENAI_MODEL=keep-me\n");
  const server = await start(t, root);

  const halfPair = await post(server, "/api/cloudflare-r2/config", { credentials: { accessKeyId: ACCESS_KEY } });
  assert.equal(halfPair.status, 400);
  assert.equal(halfPair.json.error.code, "validation_failed");
  assert.ok(halfPair.json.error.fields.secretAccessKey);

  const badBucket = await post(server, "/api/cloudflare-r2/config", { values: { bucket: "Bad_Bucket" } });
  assert.equal(badBucket.status, 400);
  assert.ok(badBucket.json.error.fields.bucket);

  const saved = await post(server, "/api/cloudflare-r2/config", FULL);
  assert.equal(saved.status, 200, saved.text);
  assertNoSecrets(saved);
  assert.equal(saved.json.restarting, false);
  assert.equal(saved.json.config.state, "configured");
  assert.deepEqual(saved.json.config.values, { accountId: ACCOUNT, jurisdiction: "eu", bucket: "wardrobe-backup", prefix: "wardrobe" });
  assert.equal(saved.json.config.endpoint, `https://${ACCOUNT}.eu.r2.cloudflarestorage.com`);
  assert.deepEqual(saved.json.config.credentials, { accessKeyId: { present: true, hint: "…8f90" }, secretAccessKey: { present: true, hint: "…abcd" } });

  const file = await readFile(path.join(root, ".env"), "utf8");
  assert.match(file, /^# hand-written\nOPENAI_MODEL=keep-me\n/);
  assert.deepEqual(parseEnvContent(file), {
    OPENAI_MODEL: "keep-me",
    CLOUDFLARE_R2_ACCOUNT_ID: ACCOUNT,
    CLOUDFLARE_R2_JURISDICTION: "eu",
    CLOUDFLARE_R2_BUCKET: "wardrobe-backup",
    CLOUDFLARE_R2_PREFIX: "wardrobe",
    CLOUDFLARE_R2_ACCESS_KEY_ID: ACCESS_KEY,
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: SECRET,
  });

  const status = await request(server, "/api/cloudflare-r2/status");
  assertNoSecrets(status);
  assert.equal(status.json.state, "configured");
  assert.deepEqual(status.json.target, { bucket: "wardrobe-backup", prefix: "wardrobe/", jurisdiction: "eu", endpointHost: `${ACCOUNT}.eu.r2.cloudflarestorage.com` });

  assert.equal((await post(server, "/api/cloudflare-r2/config", { values: { bucket: "wardrobe-backup" } })).json.error.code, "nothing_to_save");
  // Back to the default jurisdiction and the bucket root: the keys disappear.
  const reset = await post(server, "/api/cloudflare-r2/config", { values: { jurisdiction: "default", prefix: "" } });
  assert.equal(reset.status, 200);
  const afterReset = parseEnvContent(await readFile(path.join(root, ".env"), "utf8"));
  assert.equal(afterReset.CLOUDFLARE_R2_JURISDICTION, undefined);
  assert.equal(afterReset.CLOUDFLARE_R2_PREFIX, undefined);
  assert.equal(reset.json.config.values.jurisdiction, "default");
  assert.equal(reset.json.config.values.prefix, "");

  const cleared = await post(server, "/api/cloudflare-r2/credentials/clear");
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.config.state, "configuration_incomplete");
  assert.deepEqual(cleared.json.config.missing, ["accessKeyId", "secretAccessKey"]);
  assert.equal(cleared.json.config.credentials.secretAccessKey.present, false);
  const afterClear = parseEnvContent(await readFile(path.join(root, ".env"), "utf8"));
  assert.equal(afterClear.CLOUDFLARE_R2_SECRET_ACCESS_KEY, undefined);
  assert.equal(afterClear.CLOUDFLARE_R2_BUCKET, "wardrobe-backup");

  const all = await post(server, "/api/cloudflare-r2/config/clear");
  assert.equal(all.status, 200);
  assert.equal(all.json.config.state, "unconfigured");
  const final = parseEnvContent(await readFile(path.join(root, ".env"), "utf8"));
  assert.deepEqual(final, { OPENAI_MODEL: "keep-me" });
});

test("R2 settings: the desktop app's managed mode is read-only but can still test", async (t) => {
  const root = await makeRoot(t);
  const s3 = await fakeS3(t);
  const server = await start(t, root, {
    env: {
      WARDROBE_MANAGED_CONFIG: "1",
      CLOUDFLARE_R2_ACCOUNT_ID: ACCOUNT,
      CLOUDFLARE_R2_BUCKET: "wardrobe-backup",
      CLOUDFLARE_R2_ACCESS_KEY_ID: ACCESS_KEY,
      CLOUDFLARE_R2_SECRET_ACCESS_KEY: SECRET,
      CLOUDFLARE_R2_ENDPOINT: s3.endpoint,
    },
  });
  const config = await request(server, "/api/cloudflare-r2/config");
  assertNoSecrets(config);
  assert.equal(config.json.managed, true);
  assert.equal(config.json.editable, false);
  assert.equal(config.json.state, "configured");
  assert.equal(config.json.credentials.accessKeyId.hint, "…8f90");
  for (const route of ["config", "credentials/clear", "config/clear"]) {
    const refused = await post(server, `/api/cloudflare-r2/${route}`, route === "config" ? FULL : {});
    assert.equal(refused.status, 409, route);
    assert.equal(refused.json.error.code, "managed_by_desktop");
  }
  await assert.rejects(stat(path.join(root, ".env")), { code: "ENOENT" });
  const verified = await post(server, "/api/cloudflare-r2/verify");
  assert.equal(verified.status, 200, verified.text);
  assert.equal(verified.json.verification.ok, true);
});

test("R2 settings: values from the process environment are locked", async (t) => {
  const root = await makeRoot(t);
  const previous = process.env.CLOUDFLARE_R2_BUCKET;
  process.env.CLOUDFLARE_R2_BUCKET = "from-shell";
  t.after(() => { if (previous === undefined) delete process.env.CLOUDFLARE_R2_BUCKET; else process.env.CLOUDFLARE_R2_BUCKET = previous; });
  const server = await start(t, root, { env: { CLOUDFLARE_R2_BUCKET: "from-shell" } });
  const config = await request(server, "/api/cloudflare-r2/config");
  assert.deepEqual(config.json.lockedFields, ["bucket"]);
  const refused = await post(server, "/api/cloudflare-r2/config", { values: { bucket: "other-bucket" } });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error.code, "env_locked");
  assert.ok(refused.json.error.fields.bucket);
  // Other fields stay editable.
  assert.equal((await post(server, "/api/cloudflare-r2/config", { values: { accountId: ACCOUNT } })).status, 200);
});

test("R2 connection test: success, staleness after a change and readable failures", async (t) => {
  const root = await makeRoot(t);
  const s3 = await fakeS3(t);
  const server = await start(t, root, { env: { CLOUDFLARE_R2_ENDPOINT: s3.endpoint } });

  const unconfigured = await post(server, "/api/cloudflare-r2/verify");
  assert.equal(unconfigured.status, 409);
  assert.equal(unconfigured.json.error.code, "configuration_incomplete");

  assert.equal((await post(server, "/api/cloudflare-r2/config", FULL)).status, 200);
  const verified = await post(server, "/api/cloudflare-r2/verify");
  assert.equal(verified.status, 200, verified.text);
  assertNoSecrets(verified);
  assert.deepEqual(verified.json.verification.capabilities, { list: true, write: true, delete: true });
  assert.equal(verified.json.verification.current, true);
  assert.equal(verified.json.verification.error, null);
  assert.equal(s3.objects.size, 0, "the probe object is removed");

  const methods = s3.seen.map((entry) => entry.method);
  assert.deepEqual(methods, ["GET", "PUT", "GET", "DELETE"]);
  assert.equal(s3.seen[0].path, "/wardrobe-backup");
  assert.match(s3.seen[0].search, /list-type=2/);
  assert.match(s3.seen[0].search, /prefix=wardrobe%2F/);
  assert.match(s3.seen[1].path, /^\/wardrobe-backup\/wardrobe\/\.wardrobe-probe\/[0-9a-f-]{36}\.txt$/);
  assert.match(s3.seen[0].authorization, new RegExp(`^AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/\\d{8}/auto/s3/aws4_request`));

  let status = await request(server, "/api/cloudflare-r2/status");
  assert.equal(status.json.state, "connected");
  const record = JSON.parse(await readFile(path.join(root, "data", ".cloudflare-r2", "verification.json"), "utf8"));
  assert.ok(!JSON.stringify(record).includes(SECRET) && !JSON.stringify(record).includes(ACCESS_KEY));

  // The private record is control state, never archive content.
  const inventory = await buildArchiveInventory(path.join(root, "data"));
  assert.ok(inventory.files.every((file) => !file.path.includes(".cloudflare-r2")));

  // A new destination makes the result stale.
  await post(server, "/api/cloudflare-r2/config", { values: { prefix: "elsewhere" } });
  status = await request(server, "/api/cloudflare-r2/status");
  assert.equal(status.json.state, "configured");
  assert.equal(status.json.verification.current, false);
});

test("R2 connection test maps S3 failures to safe codes", async (t) => {
  const cases = [
    [{ list: { status: 403, code: "InvalidAccessKeyId" } }, "r2_credentials_invalid", false],
    [{ list: { status: 403, code: "SignatureDoesNotMatch" } }, "r2_signature_invalid", false],
    [{ list: { status: 404, code: "NoSuchBucket" } }, "r2_bucket_not_found", false],
    [{ list: { status: 403, code: "AccessDenied" } }, "r2_access_denied", false],
    [{ put: { status: 403, code: "AccessDenied" } }, "r2_write_denied", false],
    [{ delete: { status: 403, code: "AccessDenied" } }, "r2_delete_denied", false],
    [{ list: { status: 403, code: "RequestTimeTooSkewed" } }, "r2_clock_skew", true],
    [{ list: { status: 503, code: "ServiceUnavailable" } }, "r2_unavailable", true],
    [{ list: { status: 400, code: "SomethingNew" } }, "r2_unexpected_response", true],
  ];
  for (const [scenario, code, retryable] of cases) {
    const root = await makeRoot(t);
    const s3 = await fakeS3(t, scenario);
    const server = await start(t, root, { env: { CLOUDFLARE_R2_ENDPOINT: s3.endpoint } });
    await post(server, "/api/cloudflare-r2/config", FULL);
    const response = await post(server, "/api/cloudflare-r2/verify");
    assert.equal(response.status, 200, code);
    assertNoSecrets(response);
    assert.ok(!response.text.includes("secret detail"), "the raw S3 message is never forwarded");
    assert.equal(response.json.verification.ok, false, code);
    assert.equal(response.json.verification.error.code, code);
    assert.equal(response.json.verification.error.retryable, retryable, code);
    if (scenario.delete) assert.ok(s3.seen.filter((entry) => entry.method === "DELETE").length >= 2, "the probe deletion is retried once");
    const status = await request(server, "/api/cloudflare-r2/status");
    assert.equal(status.json.state, "error", code);
  }
});

test("R2 connection test reports an unreachable endpoint", async (t) => {
  const root = await makeRoot(t);
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${closed.address().port}`;
  await new Promise((resolve) => closed.close(resolve));
  const server = await start(t, root, { env: { CLOUDFLARE_R2_ENDPOINT: endpoint } });
  await post(server, "/api/cloudflare-r2/config", FULL);
  const response = await post(server, "/api/cloudflare-r2/verify");
  assert.equal(response.json.verification.error.code, "r2_unreachable");
  assert.equal(response.json.verification.error.retryable, true);
});

test("the R2 private directory is guarded when the data folder sits under public/", async (t) => {
  // Vite serves public/; the plugin installs a private-file guard in front of it.
  const root = await makeRoot(t);
  const dataDir = path.join(root, "public", "data");
  await mkdir(path.join(dataDir, ".cloudflare-r2"), { recursive: true });
  await writeFile(path.join(dataDir, ".cloudflare-r2", "verification.json"), "{}");
  const plugin = cloudflareR2SettingsApi({ env: { WARDROBE_DATA_DIR: dataDir } });
  plugin.configResolved({ root, publicDir: path.join(root, "public"), build: { outDir: "dist" } });
  const middlewares = [];
  plugin.configureServer({ middlewares: { use: (fn) => middlewares.push(fn) } });
  const run = (url) => new Promise((resolve) => {
    const res = { statusCode: 200, setHeader() {}, end() { resolve(this.statusCode); } };
    void middlewares[0]({ url, method: "GET", headers: {} }, res, () => resolve("next"));
  });
  assert.equal(await run("/data/.cloudflare-r2/verification.json"), 404);
  assert.equal(await run("/data/visible.txt"), "next");
});
