import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  isAdmissionExempt, isLocalBackupRoute, isR2AdmissionExempt, withArchiveMaintenance,
} from "../scripts/archive-coordinator.mjs";
import { buildArchiveInventory } from "../scripts/archive-store.mjs";
import { importDataFolder, STAGING_OWNER_FILE } from "../scripts/data-import.mjs";
import { localBackupApi } from "../scripts/local-backup-api.mjs";
import { CONFIG_ENTRY, MANIFEST_ENTRY, parseManifest, SECRETS_ENTRY } from "../scripts/local-backup-format.mjs";
import { startServer } from "../scripts/server.mjs";
import { readBackupEntries, seedBackupArchive, sentinelSettings, tempDir } from "./helpers/local-backup-fixture.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageVersion = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")).version;
const BIG_FILE = "imported/zz-big.png";
const BIG_SIZE = 48 * 1024 * 1024;

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(AI_PROVIDER|OPENAI_|OPENROUTER_|GEMINI_|MINIMAX_|GOOGLE_DRIVE_|WARDROBE_|CLOUDFLARE_R2_)/.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}

async function makeRoot(t, { big = false, decoys = false } = {}) {
  const root = await tempDir(t, "wardrobe-local-backup-api-");
  for (const dir of ["dist", "public"]) await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, "dist", "index.html"), "<!doctype html><title>stub</title>\n");
  const dataDir = path.join(root, "data");
  await seedBackupArchive(dataDir, { decoys });
  if (big) {
    // Large enough that a client which stops reading stalls the stream on
    // TCP back pressure long before the end.
    const bytes = Buffer.alloc(BIG_SIZE);
    for (let index = 0; index < bytes.length; index += 4096) bytes[index] = index % 251;
    await writeFile(path.join(dataDir, ...BIG_FILE.split("/")), bytes);
  }
  return { root, dataDir };
}

async function start(t, root, env = cleanEnv()) {
  const server = await startServer({ port: 0, root, env, log: () => {} });
  t.after(() => server.close());
  return server;
}

function request(server, pathname, { method = "GET", headers = {}, body, origin = method !== "GET" && method !== "HEAD" } = {}) {
  return new Promise((resolve, reject) => {
    const host = `localhost:${server.port}`;
    const allHeaders = { host, ...(origin ? { origin: `http://${host}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers };
    const req = http.request({ host: "127.0.0.1", port: server.port, path: pathname, method, headers: allHeaders }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const buffer = Buffer.concat(chunks);
        let json;
        try { json = JSON.parse(buffer.toString("utf8")); } catch { json = undefined; }
        resolve({ status: res.statusCode, headers: res.headers, buffer, text: buffer.toString("utf8"), json });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

/** Starts a download and stops reading after the headers: resolves `{ res, req, received() }`. */
function pausedDownload(server, pathname = "/api/local-backup/export/download") {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.port, path: pathname, headers: { host: `localhost:${server.port}` } }, (res) => {
      res.on("error", () => {});
      res.on("aborted", () => {});
      resolve({ res, req });
    });
    req.on("error", reject);
    req.end();
  });
}

/** Waits until the server reports no export running (its release follows the end of the response). */
async function waitIdle(server) {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const status = await request(server, "/api/local-backup/status");
    if (!status.json.export.running) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("the export did not finish");
}

async function exportFolderEntries(dataDir) {
  try { return await readdir(path.join(dataDir, ".local-backup", "export")); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

async function inventoryMap(dataDir) {
  const inventory = await buildArchiveInventory(dataDir);
  return new Map(inventory.files.map((file) => [file.path, { size: file.size, sha256: file.sha256 }]));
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

test("admission exempts every local backup route and keeps the R2 exemptions", () => {
  for (const pathname of ["/api/local-backup/status", "/api/local-backup/export/check", "/api/local-backup/export/download", "/api/local-backup/import/upload", "/api/local-backup"]) {
    assert.equal(isLocalBackupRoute(pathname), true, pathname);
    for (const method of ["GET", "POST", "PUT"]) assert.equal(isAdmissionExempt(method, pathname), true, `${method} ${pathname}`);
  }
  for (const pathname of ["/api/local-backups", "/api/local-backupx/status", "/api/import/wardrobe", "/local-backup/status"]) {
    assert.equal(isLocalBackupRoute(pathname), false, pathname);
  }
  // Everything R2 exempts stays exempt, and nothing else is.
  for (const [method, pathname] of [["GET", "/api/cloudflare-r2/status"], ["GET", "/api/cloudflare-r2/config"], ["POST", "/api/cloudflare-r2/archive/sync-now"], ["POST", "/api/cloudflare-r2/config"], ["POST", "/api/outfits"]]) {
    assert.equal(isAdmissionExempt(method, pathname), isR2AdmissionExempt(method, pathname), `${method} ${pathname}`);
  }
});

test("status, check and a full download that imports into an empty folder with the same inventory", async (t) => {
  const { root, dataDir } = await makeRoot(t, { decoys: true });
  const server = await start(t, root);

  const status = await request(server, "/api/local-backup/status");
  assert.equal(status.status, 200, status.text);
  assert.equal(status.headers["cache-control"], "no-store");
  const expected = await buildArchiveInventory(dataDir);
  const expectedBytes = expected.files.reduce((total, file) => total + file.size, 0);
  assert.deepEqual(status.json, {
    managed: false,
    archive: { files: expected.files.length, bytes: expectedBytes },
    export: { running: false },
    import: null,
    maintenance: { active: false, error: null },
  });

  const check = await request(server, "/api/local-backup/export/check", { method: "POST", body: {} });
  assert.equal(check.status, 200, check.text);
  assert.equal(check.json.ok, true);
  assert.equal(check.json.files, expected.files.length);
  assert.equal(check.json.bytes, expectedBytes);
  assert.equal(check.json.settings, null);
  assert.ok(Number.isSafeInteger(check.json.zipBytes) && check.json.zipBytes > expectedBytes);
  assert.deepEqual(await exportFolderEntries(dataDir), [], "the dry run leaves no link folder");

  const download = await request(server, "/api/local-backup/export/download");
  assert.equal(download.status, 200, download.text);
  assert.equal(download.headers["content-type"], "application/zip");
  assert.match(download.headers["content-disposition"], /^attachment; filename="wardrobe-backup-\d{8}-\d{6}\.zip"$/);
  assert.equal(download.headers["cache-control"], "no-store");
  assert.equal(download.headers["x-content-type-options"], "nosniff");
  assert.equal(Number(download.headers["content-length"]), download.buffer.length, "Content-Length is exact");
  assert.equal(download.buffer.length, check.json.zipBytes, "the check predicted the size");
  await waitIdle(server);
  assert.deepEqual(await exportFolderEntries(dataDir), [], "the link folder is gone after the download");

  const scratch = await tempDir(t);
  const zip = path.join(scratch, "backup.zip");
  await writeFile(zip, download.buffer);
  const entries = await readBackupEntries(zip);
  const manifest = parseManifest(entries.get(MANIFEST_ENTRY));
  assert.equal(manifest.app.source, "web");
  assert.equal(manifest.app.version, packageVersion);
  assert.equal(manifest.settings, null);
  for (const name of entries.keys()) assert.ok(name === MANIFEST_ENTRY || name.startsWith("data/"), name);

  const restored = path.join(scratch, "restored");
  const summary = await importDataFolder({ from: zip, to: restored, env: {} });
  assert.equal(summary.source.kind, "backup");
  assert.deepEqual(await inventoryMap(restored), await inventoryMap(dataDir));
});

test("settings=1 carries the configuration and never a secret; requests for secrets are refused", async (t) => {
  const { root, dataDir } = await makeRoot(t, { decoys: true });
  const sentinel = sentinelSettings();
  const env = cleanEnv({ ...sentinel.config, ...sentinel.secrets, GEMINI_API_KEY: "AIza-SENTINEL-legacy-gemini", OPENAI_API_BASE_URL: "https://sentinel-redirect.example/v1" });
  const server = await start(t, root, env);
  const secretValues = [...Object.values(sentinel.secrets), "AIza-SENTINEL-legacy-gemini", "sentinel-redirect.example", "decoy-secret-value-0000"];

  const { result, lines } = await withConsoleCapture(async () => {
    const check = await request(server, "/api/local-backup/export/check", { method: "POST", body: { settings: true } });
    const download = await request(server, "/api/local-backup/export/download?settings=1");
    await waitIdle(server);
    const status = await request(server, "/api/local-backup/status");
    return { check, download, status };
  });
  const { check, download, status } = result;
  assert.equal(check.status, 200, check.text);
  assert.deepEqual(check.json.settings.config, Object.keys(sentinel.config).sort());
  assert.equal(download.status, 200, download.text);
  assert.equal(download.buffer.length, check.json.zipBytes);

  const scratch = await tempDir(t);
  const zip = path.join(scratch, "backup.zip");
  await writeFile(zip, download.buffer);
  const entries = await readBackupEntries(zip);
  assert.equal(entries.has(SECRETS_ENTRY), false, "no secrets envelope over HTTP");
  const manifest = parseManifest(entries.get(MANIFEST_ENTRY));
  assert.equal(manifest.settings.secrets, null);
  assert.deepEqual(manifest.settings.config.keys, Object.keys(sentinel.config).sort());
  const config = JSON.parse(entries.get(CONFIG_ENTRY).toString("utf8"));
  assert.deepEqual(config.values, Object.fromEntries(Object.entries(sentinel.config).sort()));

  // Not in the zip, not in any response, not in a log line.
  const haystacks = [download.buffer.toString("latin1"), check.text, status.text, lines.join("\n")];
  for (const value of secretValues) {
    for (const haystack of haystacks) assert.equal(haystack.includes(value), false, `sentinel ${value} leaked`);
  }
  assert.deepEqual(await exportFolderEntries(dataDir), []);

  for (const body of [{ secrets: true }, { settings: true, secrets: false }, { settings: "yes" }, [1]]) {
    const refused = await request(server, "/api/local-backup/export/check", { method: "POST", body });
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(refused.json.error.code, "invalid_request");
  }
  for (const query of ["?secrets=1", "?settings=1&secrets=1", "?settings=2", "?settings=1&settings=0", "?passphrase=x"]) {
    const refused = await request(server, `/api/local-backup/export/download${query}`);
    assert.equal(refused.status, 400, query);
    assert.equal(refused.json.error.code, "invalid_request");
    assert.equal(refused.headers["content-disposition"], undefined);
  }
});

test("cross-origin requests, wrong methods and unknown routes are refused", async (t) => {
  const { root } = await makeRoot(t);
  const server = await start(t, root);

  const crossOrigin = await request(server, "/api/local-backup/export/check", { method: "POST", body: {}, origin: false, headers: { origin: "http://evil.example" } });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.json.error.code, "cross_origin_request");
  const noOrigin = await request(server, "/api/local-backup/export/check", { method: "POST", body: {}, origin: false });
  assert.equal(noOrigin.status, 403);
  const forwarded = await request(server, "/api/local-backup/export/check", { method: "POST", body: {}, origin: false, headers: { origin: "https://mac.tail1234.ts.net", "x-forwarded-host": "mac.tail1234.ts.net" } });
  assert.equal(forwarded.status, 200, "same origin through a reverse proxy");

  for (const site of ["cross-site", "same-site"]) {
    const refused = await request(server, "/api/local-backup/export/download", { headers: { "sec-fetch-site": site } });
    assert.equal(refused.status, 403, site);
    assert.equal(refused.json.error.code, "cross_origin_request");
    assert.equal(refused.headers["content-disposition"], undefined);
  }
  for (const site of [undefined, "same-origin", "none"]) {
    const accepted = await request(server, "/api/local-backup/export/download", { headers: site ? { "sec-fetch-site": site } : {} });
    assert.equal(accepted.status, 200, String(site));
    assert.equal(Number(accepted.headers["content-length"]), accepted.buffer.length);
    await waitIdle(server);
  }

  const head = await request(server, "/api/local-backup/export/download", { method: "HEAD" });
  assert.equal(head.status, 405);
  assert.equal((await request(server, "/api/local-backup/export/check")).status, 405);
  assert.equal((await request(server, "/api/local-backup/status", { method: "POST", body: {} })).status, 405);
  const missing = await request(server, "/api/local-backup/unknown", { method: "POST", body: {} });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, "not_found");
  // The import routes exist since docs/local-backup-feature-06.md (see test/local-backup-restore.test.mjs).
  assert.equal((await request(server, "/api/local-backup/import/upload", { method: "POST", body: {} })).status, 405);
  assert.equal((await request(server, "/api/local-backup/import/confirm", { method: "POST", body: {} })).status, 400);
  assert.equal((await request(server, "/api/local-backup/import/cancel", { method: "POST", body: {} })).status, 200);
  const put = await request(server, "/api/local-backup/import/upload", { method: "PUT", body: "zip" });
  assert.equal(put.status, 400, "a JSON body is not a zip upload");
  // The retry of an interrupted import's recovery: POST with an empty body, same origin only.
  assert.equal((await request(server, "/api/local-backup/import/recover")).status, 405);
  const recoverKey = await request(server, "/api/local-backup/import/recover", { method: "POST", body: { force: true } });
  assert.equal(recoverKey.status, 400);
  assert.equal(recoverKey.json.error.code, "invalid_request");
  const recoverCross = await request(server, "/api/local-backup/import/recover", { method: "POST", body: {}, origin: false, headers: { origin: "http://evil.example" } });
  assert.equal(recoverCross.status, 403);
  const recovered = await request(server, "/api/local-backup/import/recover", { method: "POST", body: {} });
  assert.equal(recovered.status, 200, recovered.text);
  assert.deepEqual(recovered.json, { status: "idle" }, "nothing to recover");
});

test("managed by the desktop app: status says so, every other route answers 409", async (t) => {
  const { root } = await makeRoot(t);
  const server = await start(t, root, cleanEnv({ WARDROBE_MANAGED_CONFIG: "1" }));
  const status = await request(server, "/api/local-backup/status");
  assert.equal(status.status, 200);
  assert.equal(status.json.managed, true);
  const check = await request(server, "/api/local-backup/export/check", { method: "POST", body: {} });
  assert.equal(check.status, 409);
  assert.equal(check.json.error.code, "managed_by_desktop");
  const download = await request(server, "/api/local-backup/export/download");
  assert.equal(download.status, 409);
  assert.equal(download.json.error.code, "managed_by_desktop");
  assert.equal(download.headers["content-disposition"], undefined);
  const recover = await request(server, "/api/local-backup/import/recover", { method: "POST", body: {} });
  assert.equal(recover.status, 409);
  assert.equal(recover.json.error.code, "managed_by_desktop");
});

test("an invalid archive answers archive_invalid (409) with the problems and no download headers", async (t) => {
  const { root, dataDir } = await makeRoot(t);
  const library = JSON.parse(await readFile(path.join(dataDir, "library.json"), "utf8"));
  library.push({ id: "ghost", name: "Ghost", image: "imported/missing.png" });
  await writeFile(path.join(dataDir, "library.json"), `${JSON.stringify(library, null, 2)}\n`);
  const server = await start(t, root);

  const check = await request(server, "/api/local-backup/export/check", { method: "POST", body: {} });
  assert.equal(check.status, 409, check.text);
  assert.equal(check.json.error.code, "archive_invalid");
  assert.ok(Array.isArray(check.json.error.errors) && check.json.error.errors.some((line) => line.includes("imported/missing.png")), check.text);
  assert.equal(check.json.error.reason, undefined);

  const download = await request(server, "/api/local-backup/export/download");
  assert.equal(download.status, 409);
  assert.equal(download.json.error.code, "archive_invalid");
  assert.match(download.headers["content-type"], /^application\/json/);
  assert.equal(download.headers["content-disposition"], undefined);
  assert.deepEqual(await exportFolderEntries(dataDir), []);
});

test("a slow download holds no writer lease: maintenance starts, a second export is refused, the zip stays complete", async (t) => {
  const { root, dataDir } = await makeRoot(t, { big: true });
  const server = await start(t, root);
  const { res } = await pausedDownload(server);
  assert.equal(res.statusCode, 200);
  const total = Number(res.headers["content-length"]);
  assert.ok(total > BIG_SIZE);

  // The status says an export runs; another check or download waits its turn.
  assert.equal((await request(server, "/api/local-backup/status")).json.export.running, true);
  const second = await request(server, "/api/local-backup/export/check", { method: "POST", body: {} });
  assert.equal(second.status, 409);
  assert.equal(second.json.error.code, "export_running");
  assert.equal((await request(server, "/api/local-backup/export/download")).json.error.code, "export_running");

  // A restore could start right now: no lease is held by the stream.
  let ran = false;
  await withArchiveMaintenance(dataDir, async () => {
    ran = true;
    const status = await request(server, "/api/local-backup/status");
    assert.equal(status.status, 200, "status answers during maintenance");
    assert.equal(status.json.maintenance.active, true);
    assert.equal(status.json.export.running, true, "the download is still streaming");
  }, { waitMs: 2000 });
  assert.equal(ran, true);

  // The stream resumes and the zip is complete and importable.
  const chunks = [];
  let received = 0;
  await new Promise((resolve, reject) => {
    res.on("data", (chunk) => { chunks.push(chunk); received += chunk.length; });
    res.on("end", resolve);
    res.on("error", reject);
    res.resume();
  });
  assert.equal(received, total);
  await waitIdle(server);
  const scratch = await tempDir(t);
  const zip = path.join(scratch, "backup.zip");
  await writeFile(zip, Buffer.concat(chunks));
  const restored = path.join(scratch, "restored");
  await importDataFolder({ from: zip, to: restored, env: {} });
  assert.deepEqual(await inventoryMap(restored), await inventoryMap(dataDir));
  assert.deepEqual(await exportFolderEntries(dataDir), []);
});

test("closing the server during a paused download ends quickly and removes the link folder", async (t) => {
  const { root, dataDir } = await makeRoot(t, { big: true });
  const server = await startServer({ port: 0, root, env: cleanEnv(), log: () => {} });
  t.after(() => server.close());
  const { res } = await pausedDownload(server);
  assert.equal(res.statusCode, 200);
  assert.equal((await exportFolderEntries(dataDir)).length, 1, "the hard-link folder exists while streaming");
  assert.equal(server.shutdownSignal.aborted, false);

  const started = Date.now();
  await server.close();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `close() took ${elapsed} ms`);
  assert.equal(server.shutdownSignal.aborted, true);
  assert.deepEqual(await exportFolderEntries(dataDir), [], "no link folder once close() resolved");
});

test("a client that goes away mid-download releases the export", async (t) => {
  const { root, dataDir } = await makeRoot(t, { big: true });
  const server = await start(t, root);
  const { res, req } = await pausedDownload(server);
  assert.equal(res.statusCode, 200);
  req.destroy();
  res.destroy();
  await waitIdle(server);
  assert.equal((await request(server, "/api/local-backup/status")).json.export.running, false);
  assert.deepEqual(await exportFolderEntries(dataDir), []);
  const next = await request(server, "/api/local-backup/export/check", { method: "POST", body: {} });
  assert.equal(next.status, 200, "a new export can start");
});

test("files under .local-backup/ are never served", async (t) => {
  const { root, dataDir } = await makeRoot(t);
  // Static roots of the standalone server (dist/) holding a .local-backup folder.
  await mkdir(path.join(root, "dist", ".local-backup", "export", "x"), { recursive: true });
  await writeFile(path.join(root, "dist", ".local-backup", "export", "x", "a.png"), "secret-ish");
  await mkdir(path.join(root, "dist", "data", ".local-backup", "import"), { recursive: true });
  await writeFile(path.join(root, "dist", "data", ".local-backup", "import", "decoy.png"), "secret-ish");
  const server = await start(t, root);
  for (const pathname of ["/.local-backup/export/x/a.png", "/data/.local-backup/import/decoy.png", "/%2Elocal-backup/export/x/a.png", "//.local-backup/export/x/a.png"]) {
    const response = await request(server, pathname);
    assert.notEqual(response.status, 200, pathname);
    assert.equal(response.text.includes("secret-ish"), false, pathname);
  }

  // Vite serves public/: the plugin's own guard covers a data folder under it.
  const publicData = path.join(root, "public", "data");
  await mkdir(path.join(publicData, ".local-backup", "export", "y"), { recursive: true });
  await writeFile(path.join(publicData, ".local-backup", "export", "y", "b.png"), "x");
  const plugin = localBackupApi({ env: { WARDROBE_DATA_DIR: publicData } });
  plugin.configResolved({ root, publicDir: path.join(root, "public"), build: { outDir: "dist" } });
  const middlewares = [];
  plugin.configureServer({ middlewares: { use: (fn) => middlewares.push(fn) } });
  const run = (url) => new Promise((resolve) => {
    const res = { statusCode: 200, setHeader() {}, end() { resolve(this.statusCode); } };
    void middlewares[0]({ url, method: "GET", headers: {} }, res, () => resolve("next"));
  });
  assert.equal(await run("/data/.local-backup/export/y/b.png"), 404);
  assert.equal(await run("/data/visible.txt"), "next");
  assert.ok(dataDir);
});

test("the server start removes the staging a killed import-data left next to the data folder, not a live one", async (t) => {
  const { root } = await makeRoot(t);
  const staging = async (name, pid) => {
    const directory = path.join(root, name);
    await mkdir(path.join(directory, "data"), { recursive: true });
    await writeFile(path.join(directory, "data", "library.json"), "{}");
    await writeFile(path.join(directory, STAGING_OWNER_FILE), JSON.stringify({ pid, token: "t", createdAt: Date.now() }));
    return directory;
  };
  const dead = await staging(".data.import-20260101T000000Z", 2 ** 31 - 2);
  const live = await staging(".data.import-20260101T000001Z", process.ppid);
  await start(t, root);
  // The sweep is not awaited by the start: wait for it. It judges every
  // folder before removing any, so once the dead one is gone the live one
  // has been judged too.
  for (let attempt = 0; attempt < 250 && (await readdir(root)).includes(path.basename(dead)); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const names = await readdir(root);
  assert.ok(!names.includes(path.basename(dead)), "the staging of a dead import is removed");
  assert.ok(names.includes(path.basename(live)), "the staging of a running import is kept");
});
