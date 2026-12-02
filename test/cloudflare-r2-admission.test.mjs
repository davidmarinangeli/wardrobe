import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { isR2ArchiveRoute, withArchiveMaintenance } from "../scripts/archive-coordinator.mjs";
import { startServer } from "../scripts/server.mjs";
import { seedArchive, tempDir } from "./helpers/r2-archive-fixture.mjs";

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(AI_PROVIDER|OPENAI_|OPENROUTER_|GEMINI_|MINIMAX_|GOOGLE_DRIVE_|WARDROBE_|CLOUDFLARE_R2_)/.test(key)) delete env[key];
  return { ...env, ...extra };
}

export async function makeServerRoot(t) {
  const root = await tempDir(t, "wardrobe-r2-server-");
  for (const dir of ["dist", "public"]) await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, "dist", "index.html"), "<!doctype html><title>stub</title>\n");
  await seedArchive(path.join(root, "data"));
  return root;
}

function request(server, pathname, { method = "GET", body } = {}) {
  return new Promise((resolve, reject) => {
    const host = `localhost:${server.port}`;
    const headers = { host, ...(method !== "GET" ? { origin: `http://${host}`, "content-type": "application/json" } : {}) };
    const req = http.request({ host: "127.0.0.1", port: server.port, path: pathname, method, headers }, (res) => {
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

test("R2 archive routes are exempt from admission; settings writes are not", () => {
  assert.equal(isR2ArchiveRoute("/api/cloudflare-r2/archive/sync-now"), true);
  assert.equal(isR2ArchiveRoute("/api/cloudflare-r2/config"), false);
  assert.equal(isR2ArchiveRoute("/api/cloudflare-r2/archives"), false);
});

test("GET /api/cloudflare-r2/status answers during maintenance; POST config gets archive_maintenance", async (t) => {
  const root = await makeServerRoot(t);
  const server = await startServer({ port: 0, root, env: cleanEnv(), log: () => {} });
  t.after(() => server.close());
  await withArchiveMaintenance(path.join(root, "data"), async () => {
    const status = await request(server, "/api/cloudflare-r2/status");
    assert.equal(status.status, 200, status.text);
    assert.equal(status.json.maintenance.active, true);
    const config = await request(server, "/api/cloudflare-r2/config");
    assert.equal(config.status, 200);
    const write = await request(server, "/api/cloudflare-r2/config", { method: "POST", body: { values: { bucket: "wardrobe-backup" } } });
    assert.equal(write.status, 503);
    assert.equal(write.json.error.code, "archive_maintenance");
  }, { waitMs: 5_000 });
  const after = await request(server, "/api/cloudflare-r2/status");
  assert.equal(after.json.maintenance.active, false);
});
