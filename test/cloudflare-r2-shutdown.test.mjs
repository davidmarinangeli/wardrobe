import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { cloudflareR2ArchiveApi } from "../scripts/cloudflare-r2-archive-api.mjs";
import { cloudflareR2SettingsApi } from "../scripts/cloudflare-r2-settings-api.mjs";
import { googleDriveApi } from "../scripts/google-drive-api.mjs";
import { startServer } from "../scripts/server.mjs";
import { seedArchive, tempDir } from "./helpers/r2-archive-fixture.mjs";
import { fakeS3, r2Env } from "./helpers/r2-sync-harness.mjs";

// The desktop sidecar is scripts/server.mjs: this is its shutdown contract
// with an R2 upload in flight (docs/cloudflare-r2-feature-06.md). Small
// multipart limits keep the test fast; production uses 64 MiB / 16 MiB.
const LIMITS = { multipartThreshold: 64 * 1024, partSize: 16 * 1024 };

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(AI_PROVIDER|OPENAI_|OPENROUTER_|GEMINI_|MINIMAX_|GOOGLE_DRIVE_|WARDROBE_|CLOUDFLARE_R2_)/.test(key)) delete env[key];
  return { ...env, ...extra };
}

function plugins(env) {
  const drive = googleDriveApi({ env });
  const archive = cloudflareR2ArchiveApi({ env, drivePlugin: drive, limits: LIMITS });
  return [drive, cloudflareR2SettingsApi({ env, isBackupActive: () => archive.isBackupActive(), archiveStatus: () => archive.archiveStatus() }), archive];
}

function post(server, pathname, body = {}) {
  return new Promise((resolve, reject) => {
    const host = `localhost:${server.port}`;
    const req = http.request({ host: "127.0.0.1", port: server.port, path: pathname, method: "POST", headers: { host, origin: `http://${host}`, "content-type": "application/json" } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

test("closing the server during a multipart upload ends in time and the next server resumes the parts", async (t) => {
  const root = await tempDir(t, "wardrobe-r2-shutdown-");
  for (const dir of ["dist", "public"]) await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, "dist", "index.html"), "<!doctype html><title>stub</title>\n");
  const big = Buffer.alloc(200 * 1024);
  for (let i = 0; i < big.length; i += 1) big[i] = (i * 31) % 251;
  await seedArchive(path.join(root, "data"), { items: [{ id: "big", image: "imported/big.png" }], images: { "imported/big.png": big } });
  const fake = await fakeS3(t);
  const env = cleanEnv(r2Env(fake));

  const first = await startServer({ port: 0, root, env, log: () => {}, plugins: plugins(env) });
  let parts = 0;
  fake.fail({ op: "part", kind: "hang", key: () => ++parts === 5 });
  const preview = await post(first, "/api/cloudflare-r2/archive/activation/preview");
  assert.equal(preview.json.decision, "local_to_empty");
  assert.equal((await post(first, "/api/cloudflare-r2/archive/activation/choice", { actionToken: preview.json.actionToken, choice: "use-local" })).status, 202);
  for (let i = 0; i < 500 && parts < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(parts >= 5, "the multipart upload is in flight");
  const started = Date.now();
  await first.close();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 10_000, `shutdown took ${elapsed} ms (the sidecar allows 10 s)`);
  const confirmed = [...fake.uploads.values()][0]?.parts.size ?? 0;
  assert.ok(confirmed >= 3, `confirmed parts: ${confirmed}`);

  fake.resetCounts();
  const second = await startServer({ port: 0, root, env, log: () => {}, plugins: plugins(env) });
  t.after(() => second.close());
  const synced = await post(second, "/api/cloudflare-r2/archive/sync-now");
  assert.equal(synced.json.backup.state, "idle", JSON.stringify(synced.json));
  assert.equal(fake.counts.byOp.create || 0, 0, "the same multipart upload is resumed");
  assert.equal(fake.counts.byOp.part, Math.ceil(big.length / LIMITS.partSize) - confirmed, "only the missing parts");
});
