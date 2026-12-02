import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createR2Client, R2RequestError } from "../scripts/cloudflare-r2-client.mjs";
import { fakeClientOptions, startFakeS3 } from "./helpers/fake-s3.mjs";

const SECRET = "fake-secret-0000000000000000000000000000000000";
const ACCESS = "AKIAFAKEFAKEFAKEFAKE0000";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function setup(t, options = {}) {
  const fake = await startFakeS3(options);
  t.after(() => fake.close());
  const client = createR2Client(fakeClientOptions(fake, { timeoutMs: 2_000 }));
  t.after(() => client.destroy());
  return { fake, client };
}

async function readStream(body) {
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test("put, get, head, range and delete round-trip with metadata and an exact checksum", async (t) => {
  const { fake, client } = await setup(t);
  const bytes = Buffer.from("0123456789abcdefghij");
  const { etag } = await client.putObject("p/objects/a", bytes, { contentLength: bytes.length, checksumSha256: sha(bytes), metadata: { sha256: sha(bytes), size: String(bytes.length) } });
  assert.match(etag, /^[a-f0-9]{32}$/);
  assert.deepEqual(fake.get("p/objects/a"), bytes);
  assert.equal(fake.log.at(-1).headers["x-amz-checksum-sha256"], Buffer.from(sha(bytes), "hex").toString("base64"));
  assert.equal(fake.log.at(-1).headers["x-amz-checksum-crc32"], undefined, "WHEN_REQUIRED: no default CRC32");
  const head = await client.headObject("p/objects/a");
  assert.equal(head.size, 20);
  assert.equal(head.metadata.sha256, sha(bytes));
  const middle = await client.getObjectStream("p/objects/a", { range: { start: 5, end: 9 } });
  assert.equal((await readStream(middle.body)).toString(), "56789");
  assert.equal(await client.headObject("p/missing"), null);
  assert.equal(await client.getObjectStream("p/missing"), null);
  assert.equal(await client.getJson("p/missing"), null);
  await client.deleteObject("p/objects/a");
  assert.equal(fake.get("p/objects/a"), undefined);
});

test("a wrong SHA-256 checksum is refused and nothing is stored", async (t) => {
  const { fake, client } = await setup(t);
  const bytes = Buffer.from("payload");
  await assert.rejects(client.putObject("k", bytes, { contentLength: bytes.length, checksumSha256: sha(Buffer.from("other")) }), (error) => error instanceof R2RequestError && error.status === 400 && !error.retryable);
  assert.equal(fake.get("k"), undefined);
});

test("conditional writes map 412 to r2_precondition_failed", async (t) => {
  const { client } = await setup(t);
  const first = await client.putObject("head.json", Buffer.from("{}"), { ifNoneMatch: "*" });
  await assert.rejects(client.putObject("head.json", Buffer.from("{}"), { ifNoneMatch: "*" }), { code: "r2_precondition_failed" });
  const second = await client.putObject("head.json", Buffer.from('{"a":1}'), { ifMatch: first.etag });
  await assert.rejects(client.putObject("head.json", Buffer.from('{"a":2}'), { ifMatch: first.etag }), { code: "r2_precondition_failed" });
  const json = await client.getJson("head.json");
  assert.deepEqual(json.value, { a: 1 });
  assert.equal(json.etag, second.etag);
});

test("listing 2,500 keys takes three pages; an interrupted page is an error, never a partial list", async (t) => {
  const { fake, client } = await setup(t);
  for (let i = 0; i < 2_500; i += 1) fake.objects.set(`p/objects/${String(i).padStart(5, "0")}`, { bytes: Buffer.from("x"), etag: "e", metadata: {}, contentType: "x", lastModified: Date.now() });
  fake.objects.set("other/x", { bytes: Buffer.from("x"), etag: "e", metadata: {}, contentType: "x", lastModified: Date.now() });
  fake.resetCounts();
  const keys = await client.listAllKeys({ prefix: "p/objects/" });
  assert.equal(keys.length, 2_500);
  assert.equal(fake.counts.byOp.list, 3);
  fake.fail({ op: "list", kind: "truncate", times: 1, key: () => true });
  await assert.rejects(client.listAllKeys({ prefix: "p/objects/" }), (error) => error instanceof R2RequestError);
  fake.fail({ op: "list", kind: "500" });
  await assert.rejects(client.listAllKeys({ prefix: "p/objects/" }), (error) => error.retryable === true && error.status === 500);
});

test("multipart: three equal parts plus a smaller last one, listParts and completion after recreating the client", async (t) => {
  const { fake } = await setup(t, { minPartSize: 1024 });
  const options = fakeClientOptions(fake);
  const part = 4096;
  const bytes = Buffer.alloc(part * 3 + 1000);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 251;
  const first = createR2Client(options);
  const { uploadId } = await first.createMultipart("big");
  const etags = [];
  for (let n = 1; n <= 2; n += 1) {
    const body = bytes.subarray((n - 1) * part, n * part);
    etags.push((await first.uploadPart({ key: "big", uploadId, partNumber: n, body, contentLength: body.length })).etag);
  }
  first.destroy();
  // "Restart": a new client reconciles with ListParts and uploads only the rest.
  const second = createR2Client(options);
  t.after(() => second.destroy());
  const listed = await second.listParts({ key: "big", uploadId });
  assert.deepEqual(listed.map((p) => [p.partNumber, p.etag]), [[1, etags[0]], [2, etags[1]]]);
  fake.resetCounts();
  for (let n = 3; n <= 4; n += 1) {
    const body = bytes.subarray((n - 1) * part, Math.min(n * part, bytes.length));
    listed.push({ partNumber: n, etag: (await second.uploadPart({ key: "big", uploadId, partNumber: n, body, contentLength: body.length })).etag });
  }
  assert.equal(fake.counts.byOp.part, 2, "only the missing parts are uploaded");
  const { etag } = await second.completeMultipart({ key: "big", uploadId, parts: listed, ifNoneMatch: "*" });
  assert.match(etag, /-4$/);
  assert.deepEqual(fake.get("big"), bytes);
  assert.equal(await second.listParts({ key: "big", uploadId }), null, "a completed upload no longer exists");
  // Completion with If-None-Match on an existing key is refused.
  const again = await second.createMultipart("big");
  const body = bytes.subarray(0, part);
  const p1 = await second.uploadPart({ key: "big", uploadId: again.uploadId, partNumber: 1, body, contentLength: body.length });
  await assert.rejects(second.completeMultipart({ key: "big", uploadId: again.uploadId, parts: [{ partNumber: 1, etag: p1.etag }], ifNoneMatch: "*" }), { code: "r2_precondition_failed" });
  await second.abortMultipart({ key: "big", uploadId: again.uploadId });
  assert.equal(await second.listParts({ key: "big", uploadId: again.uploadId }), null);
});

test("errors are classified and never carry credentials, signed headers or XML", async (t) => {
  const { fake, client } = await setup(t);
  const logged = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...args) => logged.push(args.join(" "));
  try {
    const cases = [["denied", 403, "AccessDenied", false], ["slowdown", 503, "SlowDown", true], ["skew", 403, "RequestTimeTooSkewed", true], ["500", 500, "InternalError", true]];
    for (const [kind, status, code, retryable] of cases) {
      fake.fail({ op: "put", kind });
      const error = await client.putObject("x", Buffer.from("x")).catch((e) => e);
      assert.ok(error instanceof R2RequestError, kind);
      assert.equal(error.status, status, kind);
      assert.equal(error.s3Code, code, kind);
      assert.equal(error.retryable, retryable, kind);
      for (const text of [error.message, String(error.stack), JSON.stringify(error)]) {
        assert.ok(!text.includes(SECRET) && !text.includes(ACCESS) && !text.includes("Authorization") && !text.includes("<Error>") && !text.includes("X-Amz-Signature"), kind);
      }
    }
    fake.fail({ op: "get", kind: "reset" });
    const network = await client.getObject("x").catch((e) => e);
    assert.equal(network.network, true);
    assert.equal(network.retryable, true);
    const aborted = new AbortController();
    fake.fail({ op: "get", kind: "hang" });
    const pending = client.getObject("x", { signal: aborted.signal }).catch((e) => e);
    setTimeout(() => aborted.abort(), 50);
    const abortError = await pending;
    assert.equal(abortError.aborted, true);
    assert.equal(abortError.retryable, false);
  } finally { Object.assign(console, original); }
  assert.ok(logged.every((line) => !line.includes(SECRET) && !line.includes(ACCESS)));
});

test("a wrong bucket is NoSuchBucket, never an empty listing", async (t) => {
  const fake = await startFakeS3();
  t.after(() => fake.close());
  const client = createR2Client(fakeClientOptions(fake, { bucket: "other-bucket" }));
  t.after(() => client.destroy());
  await assert.rejects(client.listKeys({ prefix: "" }), (error) => error.s3Code === "NoSuchBucket" && error.status === 404);
  await assert.rejects(client.getJson("head.json"), (error) => error.s3Code === "NoSuchBucket");
});
