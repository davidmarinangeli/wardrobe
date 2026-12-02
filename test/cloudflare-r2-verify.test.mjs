import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { R2RequestError, s3ErrorCode } from "../scripts/cloudflare-r2-client.mjs";
import { classifyR2Failure, createR2Verifier, r2Fingerprints } from "../scripts/cloudflare-r2-verify.mjs";
import { readCloudflareR2Config } from "../shared/cloudflare-r2-config.mjs";

const SECRET = "5ec4e75ec4e75ec4e75ec4e75ec4e75ec4e75ec4e75ec4e75ec4e75ec4e7abcd";
const config = (overrides = {}) => readCloudflareR2Config({
  CLOUDFLARE_R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  CLOUDFLARE_R2_BUCKET: "wardrobe-backup",
  CLOUDFLARE_R2_ACCESS_KEY_ID: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
  CLOUDFLARE_R2_SECRET_ACCESS_KEY: SECRET,
  ...overrides,
});

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wardrobe-r2-verify-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function okFetch(calls) {
  const objects = new Map();
  return async (request) => {
    calls.push(request.method);
    if (request.method === "GET" && new URL(request.url).searchParams.has("list-type")) return new Response("<ListBucketResult><KeyCount>0</KeyCount></ListBucketResult>", { status: 200 });
    if (request.method === "GET") return new Response(objects.get(request.url), { status: 200 });
    if (request.method === "PUT") { objects.set(request.url, new Uint8Array(await request.arrayBuffer())); return new Response(null, { status: 200 }); }
    return new Response(null, { status: 204 });
  };
}

test("s3ErrorCode reads only the code and classification falls back safely", () => {
  assert.equal(s3ErrorCode("<Error><Code>NoSuchBucket</Code><Message>x</Message></Error>"), "NoSuchBucket");
  assert.equal(s3ErrorCode("not xml"), "");
  assert.equal(classifyR2Failure(new Error("boom")), "r2_unexpected_response");
  assert.equal(classifyR2Failure(new R2RequestError({ operation: "head", status: 403 })), "r2_access_denied");
  assert.equal(classifyR2Failure(new R2RequestError({ operation: "list", status: 401 })), "r2_credentials_invalid");
  assert.equal(classifyR2Failure(new R2RequestError({ operation: "list", status: 400, code: "InvalidArgument" })), "r2_credentials_invalid");
  assert.equal(classifyR2Failure(new R2RequestError({ operation: "list", status: 429 })), "r2_unavailable");
});

test("fingerprints separate the destination from the credentials", () => {
  const base = r2Fingerprints(config());
  const rotated = r2Fingerprints(config({ CLOUDFLARE_R2_SECRET_ACCESS_KEY: "e".repeat(64) }));
  const moved = r2Fingerprints(config({ CLOUDFLARE_R2_PREFIX: "other" }));
  const eu = r2Fingerprints(config({ CLOUDFLARE_R2_JURISDICTION: "eu" }));
  assert.equal(rotated.targetFingerprint, base.targetFingerprint);
  assert.notEqual(rotated.credentialFingerprint, base.credentialFingerprint);
  assert.notEqual(moved.targetFingerprint, base.targetFingerprint);
  assert.notEqual(eu.targetFingerprint, base.targetFingerprint);
  assert.ok(!JSON.stringify(base).includes(SECRET));
});

test("concurrent verifications share one run and the result survives a new verifier", async (t) => {
  const dataDir = await tempDir(t);
  const calls = [];
  const logs = [];
  const verifier = createR2Verifier({ dataDir, fetchImpl: okFetch(calls), log: (line) => logs.push(line) });
  const [first, second] = await Promise.all([verifier.verify(config()), verifier.verify(config())]);
  assert.deepEqual(calls, ["GET", "PUT", "GET", "DELETE"]);
  assert.equal(first, second);
  assert.equal(first.ok, true);
  const reloaded = createR2Verifier({ dataDir, fetchImpl: () => { throw new Error("no network"); } });
  assert.equal((await reloaded.current(config())).current, true);
  assert.equal((await reloaded.current(config({ CLOUDFLARE_R2_BUCKET: "other-bucket" }))).current, false);
  assert.deepEqual(logs, []);
});

test("a request that never answers times out as unreachable without logging secrets", async (t) => {
  const dataDir = await tempDir(t);
  const logs = [];
  const hanging = (request, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  const verifier = createR2Verifier({ dataDir, fetchImpl: hanging, timeoutMs: 50, log: (line) => logs.push(line) });
  const result = await verifier.verify(config());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "r2_unreachable");
  assert.ok(logs.every((line) => !line.includes(SECRET) && !line.includes("a1b2c3d4e5f60718293a4b5c6d7e8f90")));
});

test("different bytes read back are an unexpected response and the probe is still deleted", async (t) => {
  const dataDir = await tempDir(t);
  const calls = [];
  const logs = [];
  const fetchImpl = async (request) => {
    calls.push(request.method);
    if (request.method === "GET" && new URL(request.url).searchParams.has("list-type")) return new Response("<ListBucketResult><KeyCount>0</KeyCount></ListBucketResult>", { status: 200 });
    if (request.method === "GET") return new Response("x", { status: 200 });
    return new Response(null, { status: request.method === "DELETE" ? 204 : 200 });
  };
  const result = await createR2Verifier({ dataDir, fetchImpl, log: (line) => logs.push(line) }).verify(config());
  assert.equal(result.error.code, "r2_unexpected_response");
  assert.ok(calls.includes("DELETE"));
  assert.match(logs[0], /read back 1 bytes, wrote \d+\)/);
});

test("a HEAD without a real Content-Length (Cloudflare edge) no longer matters: the probe is read with GET", async (t) => {
  const dataDir = await tempDir(t);
  const calls = [];
  const inner = okFetch(calls);
  const fetchImpl = (request, init) => (request.method === "HEAD" ? Promise.resolve(new Response(null, { status: 200, headers: { "content-length": "0" } })) : inner(request, init));
  const result = await createR2Verifier({ dataDir, fetchImpl, log: () => {} }).verify(config());
  assert.equal(result.ok, true);
  assert.ok(!calls.includes("HEAD"));
});

test("failures log the step and HTTP status, never credentials", async (t) => {
  const dataDir = await tempDir(t);
  const logs = [];
  const fetchImpl = async () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
  const result = await createR2Verifier({ dataDir, fetchImpl, log: (line) => logs.push(line) }).verify(config());
  assert.equal(result.error.code, "r2_access_denied");
  assert.equal(logs[0], "[cloudflare-r2] connection test failed: r2_access_denied (list HTTP 403 AccessDenied)");
});
