#!/usr/bin/env node
/**
 * Manual spike of the Cloudflare R2 S3 API (docs/cloudflare-r2-feature-02.md).
 * Not part of the app or the desktop bundle; never run by `npm test`.
 *
 *   node scripts/r2-spike.mjs [--env <file>]
 *
 * Reads CLOUDFLARE_R2_* from the given env file (default: ./.env), works only
 * under `<prefix>spike-<timestamp>/`, deletes everything it wrote (and aborts
 * its multipart uploads) at the end, and prints results only: booleans, HTTP
 * statuses and S3 codes. It never prints a credential, a signed URL or a body.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { GetBucketLifecycleConfigurationCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { readCloudflareR2Config } from "../shared/cloudflare-r2-config.mjs";
import { parseEnvContent } from "./env-file.mjs";
import { createR2Client, R2RequestError } from "./cloudflare-r2-client.mjs";

const MiB = 1024 * 1024;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const results = [];
function record(name, value) { results.push({ name, value }); console.log(`${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`); }
function describe(error) {
  if (error instanceof R2RequestError) return `error HTTP ${error.status || "-"} ${error.s3Code || ""}${error.network ? " network" : ""}`.trim();
  const status = error?.$metadata?.httpStatusCode;
  return `error ${status ? `HTTP ${status} ` : ""}${/^[A-Za-z.]{1,64}$/.test(error?.name || "") ? error.name : "unknown"}`;
}
async function attempt(name, fn) {
  try { record(name, await fn()); } catch (error) { record(name, describe(error)); }
}

const envIndex = process.argv.indexOf("--env");
const envFile = path.resolve(envIndex > 0 ? process.argv[envIndex + 1] : ".env");
const values = parseEnvContent(await readFile(envFile, "utf8"));
const config = readCloudflareR2Config((name) => values[name] || "");
if (!config.configured) {
  console.error(`R2 is not configured in ${envFile} (state: ${config.state}).`);
  process.exit(2);
}
const base = `${config.keyPrefix}spike-${new Date().toISOString().replace(/[-:.]/g, "")}/`;
const client = createR2Client({ endpoint: config.endpoint, bucket: config.values.bucket, ...config.credentials, timeoutMs: 120_000 });
const written = new Set();
const uploads = [];
const key = (name) => { const full = `${base}${name}`; written.add(full); return full; };

console.log(`R2 spike on bucket "${config.values.bucket}" under "${base}" (jurisdiction ${config.values.jurisdiction})`);
try {
  // 1. Conditional PUT.
  const head = key("head.json");
  const first = await client.putObject(head, Buffer.from('{"v":1}'), { ifNoneMatch: "*", contentType: "application/json" });
  record("1a put If-None-Match:* on a new key", "ok");
  await attempt("1b put If-None-Match:* on an existing key", async () => { await client.putObject(head, Buffer.from('{"v":2}'), { ifNoneMatch: "*" }); return "accepted (NOT 412)"; });
  const second = await client.putObject(head, Buffer.from('{"v":2}'), { ifMatch: first.etag });
  record("1c put If-Match current ETag", second.etag !== first.etag ? "ok (new ETag)" : "ok (same ETag?)");
  await attempt("1d put If-Match stale ETag", async () => { await client.putObject(head, Buffer.from('{"v":3}'), { ifMatch: first.etag }); return "accepted (NOT 412)"; });
  const read = await client.getJson(head);
  record("1e content after the refused writes", read?.value?.v === 2 ? "v=2 (unchanged)" : `unexpected ${JSON.stringify(read?.value)}`);

  // 2. ChecksumSHA256 on PutObject.
  const payload = Buffer.from("checksum payload ".repeat(64));
  await attempt("2a put with correct x-amz-checksum-sha256", async () => { await client.putObject(key("sum-ok"), payload, { contentLength: payload.length, checksumSha256: sha(payload) }); return "accepted"; });
  await attempt("2b put with WRONG x-amz-checksum-sha256", async () => { await client.putObject(key("sum-bad"), payload, { contentLength: payload.length, checksumSha256: sha(Buffer.from("other")) }); return "accepted (checksum NOT verified)"; });
  record("2c object stored after the wrong checksum", (await client.headObject(`${base}sum-bad`)) ? "yes" : "no");
  const md5 = createHash("md5").update(payload).digest("base64");
  await attempt("2d put with WRONG Content-MD5", async () => { await client.putObject(key("md5-bad"), payload, { contentLength: payload.length, contentMd5: createHash("md5").update("x").digest("base64") }); return "accepted (MD5 NOT verified)"; });
  await attempt("2e put with correct Content-MD5", async () => { await client.putObject(key("md5-ok"), payload, { contentLength: payload.length, contentMd5: md5 }); return "accepted"; });

  // Metadata, HEAD size and Range.
  await client.putObject(key("meta"), payload, { contentLength: payload.length, metadata: { sha256: sha(payload), size: String(payload.length) } });
  const meta = await client.headObject(`${base}meta`);
  record("2f x-amz-meta-sha256 round-trip", meta?.metadata?.sha256 === sha(payload));
  record("2g HEAD Content-Length equals size", meta?.size === payload.length ? true : `reported ${meta?.size}`);
  const ranged = await client.getObjectStream(`${base}meta`, { range: { start: 10, end: 19 } });
  const chunks = []; for await (const c of ranged.body) chunks.push(c);
  record("2h Range GET returns the slice", Buffer.concat(chunks).equals(payload.subarray(10, 20)));

  // 3. SDK default checksum behaviour (WHEN_SUPPORTED adds CRC32).
  const defaults = new S3Client({ endpoint: config.endpoint, region: "auto", forcePathStyle: true, credentials: config.credentials, maxAttempts: 1 });
  await attempt("3a put with SDK default checksum settings (CRC32)", async () => {
    await defaults.send(new PutObjectCommand({ Bucket: config.values.bucket, Key: key("sdk-default"), Body: payload }));
    return "accepted";
  });
  await attempt("3b put with WHEN_REQUIRED (our client)", async () => { await client.putObject(key("sdk-required"), payload, { contentLength: payload.length }); return "accepted"; });

  // 4. Multipart: 16 MiB parts, smaller last part, ListParts after a "restart".
  const partSize = 16 * MiB;
  const big = Buffer.alloc(partSize * 2 + 3 * MiB);
  for (let i = 0; i < big.length; i += 4096) big.writeUInt32LE(i, i);
  const bigKey = key("multipart.bin");
  const { uploadId } = await client.createMultipart(bigKey);
  uploads.push({ key: bigKey, uploadId });
  const p1 = await client.uploadPart({ key: bigKey, uploadId, partNumber: 1, body: big.subarray(0, partSize), contentLength: partSize });
  const restarted = createR2Client({ endpoint: config.endpoint, bucket: config.values.bucket, ...config.credentials, timeoutMs: 120_000 });
  const listed = await restarted.listParts({ key: bigKey, uploadId });
  record("4a ListParts after a new client", listed?.length === 1 && listed[0].etag === p1.etag ? "1 part, same ETag" : JSON.stringify(listed?.map((p) => p.partNumber)));
  const p2 = await restarted.uploadPart({ key: bigKey, uploadId, partNumber: 2, body: big.subarray(partSize, partSize * 2), contentLength: partSize });
  const p3 = await restarted.uploadPart({ key: bigKey, uploadId, partNumber: 3, body: big.subarray(partSize * 2), contentLength: big.length - partSize * 2 });
  // 6. Complete with If-None-Match:* (new key).
  await attempt("6a complete with If-None-Match:* on a new key", async () => {
    const done = await restarted.completeMultipart({ key: bigKey, uploadId, parts: [{ partNumber: 1, etag: p1.etag }, { partNumber: 2, etag: p2.etag }, { partNumber: 3, etag: p3.etag }], ifNoneMatch: "*" });
    uploads.pop();
    return `ok, ETag form ${/-\d+$/.test(done.etag) ? "<hash>-N" : "plain"}`;
  });
  const back = await restarted.getObjectStream(bigKey);
  const hash = createHash("sha256"); let size = 0;
  for await (const c of back.body) { hash.update(c); size += c.length; }
  record("4b multipart bytes round-trip", hash.digest("hex") === sha(big) && size === big.length);
  // 6b: complete onto an existing key with If-None-Match:*.
  const again = await restarted.createMultipart(bigKey);
  uploads.push({ key: bigKey, uploadId: again.uploadId });
  const q1 = await restarted.uploadPart({ key: bigKey, uploadId: again.uploadId, partNumber: 1, body: big.subarray(0, 5 * MiB), contentLength: 5 * MiB });
  await attempt("6b complete with If-None-Match:* on an existing key", async () => { await restarted.completeMultipart({ key: bigKey, uploadId: again.uploadId, parts: [{ partNumber: 1, etag: q1.etag }], ifNoneMatch: "*" }); uploads.pop(); return "accepted (NOT 412)"; });
  // UploadPart with ChecksumSHA256 (with and without ChecksumAlgorithm on create).
  await attempt("2i upload part with x-amz-checksum-sha256 (create without algorithm)", async () => {
    const m = await restarted.createMultipart(key("part-sum.bin")); uploads.push({ key: `${base}part-sum.bin`, uploadId: m.uploadId });
    const body = big.subarray(0, 5 * MiB);
    await restarted.uploadPart({ key: `${base}part-sum.bin`, uploadId: m.uploadId, partNumber: 1, body, contentLength: body.length, checksumSha256: sha(body) });
    return "accepted";
  });
  await attempt("2j upload part with WRONG x-amz-checksum-sha256 (create with SHA256 algorithm)", async () => {
    const m = await restarted.createMultipart(key("part-bad.bin"), { checksumAlgorithm: "SHA256" }); uploads.push({ key: `${base}part-bad.bin`, uploadId: m.uploadId });
    const body = big.subarray(0, 5 * MiB);
    await restarted.uploadPart({ key: `${base}part-bad.bin`, uploadId: m.uploadId, partNumber: 1, body, contentLength: body.length, checksumSha256: sha(Buffer.from("x")) });
    return "accepted (part checksum NOT verified)";
  });
  restarted.destroy();

  // 5. Bucket lifecycle (abort of incomplete multipart uploads).
  await attempt("5 lifecycle rules (incomplete multipart abort)", async () => {
    const output = await defaults.send(new GetBucketLifecycleConfigurationCommand({ Bucket: config.values.bucket }));
    return (output.Rules || []).map((rule) => ({ status: rule.Status, abortDays: rule.AbortIncompleteMultipartUpload?.DaysAfterInitiation ?? null, prefix: rule.Filter?.Prefix ?? rule.Prefix ?? "" }));
  });
  defaults.destroy();
} catch (error) {
  record("spike aborted", describe(error));
} finally {
  for (const upload of uploads) await client.abortMultipart(upload).catch(() => {});
  let left = 0;
  for (const name of written) await client.deleteObject(name).catch(() => {});
  try { left = (await client.listAllKeys({ prefix: base })).length; } catch (error) { left = describe(error); }
  record("cleanup: objects left under the spike prefix", left);
  client.destroy();
}
