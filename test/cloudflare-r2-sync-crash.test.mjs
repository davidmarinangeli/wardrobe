import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { headKey, manifestKey, objectKey } from "../scripts/cloudflare-r2-layout.mjs";
import { seedArchive, seedPopulated, tempDir } from "./helpers/r2-archive-fixture.mjs";
import { activateLocal, fakeS3, makeWorker } from "./helpers/r2-sync-harness.mjs";

const PREFIX = "wardrobe/";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const PART = 16 * 1024;

async function seedWithBigImage(dataDir, bytes) {
  await seedArchive(dataDir, { items: [{ id: "big", image: "imported/big.png" }], images: { "imported/big.png": bytes } });
}

function bigBytes(size = 200 * 1024) {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) bytes[i] = (i * 7) % 253;
  return bytes;
}

async function waitFor(predicate, ms = 5_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > ms) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a multipart upload interrupted by a stop resumes with only the missing parts", async (t) => {
  const dataDir = await tempDir(t);
  const bytes = bigBytes();
  await seedWithBigImage(dataDir, bytes);
  const fake = await fakeS3(t);
  const first = makeWorker(t, { dataDir, fake });
  let parts = 0;
  fake.fail({ op: "part", kind: "hang", key: () => ++parts === 6 });
  const running = activateLocal(first.worker, first.config);
  await waitFor(() => parts >= 6);
  await first.worker.stop();
  await running.catch(() => {});
  const sessions = await readdir(path.join(dataDir, ".cloudflare-r2", "uploads"));
  assert.equal(sessions.length, 1, "the multipart session is persisted");
  const session = JSON.parse(await readFile(path.join(dataDir, ".cloudflare-r2", "uploads", sessions[0]), "utf8"));
  assert.ok(session.parts.length >= 4, `confirmed parts: ${session.parts.length}`);
  const confirmedOnServer = fake.uploads.get(session.uploadId).parts.size;

  fake.resetCounts();
  const second = makeWorker(t, { dataDir, fake, config: first.config });
  const status = await second.worker.runOnce();
  assert.equal(status.state, "idle", JSON.stringify(status.error));
  const total = Math.ceil(bytes.length / PART);
  assert.equal(fake.counts.byOp.create || 0, 0, "the same UploadId is reused");
  assert.equal(fake.counts.byOp.part, total - confirmedOnServer, "only the missing parts are uploaded");
  assert.deepEqual(fake.get(objectKey(PREFIX, sha(bytes))), bytes);
  assert.deepEqual(await readdir(path.join(dataDir, ".cloudflare-r2", "uploads")), []);
});

test("a session the server no longer knows starts over with a new UploadId", async (t) => {
  const dataDir = await tempDir(t);
  const bytes = bigBytes(100 * 1024);
  await seedWithBigImage(dataDir, bytes);
  const fake = await fakeS3(t);
  const first = makeWorker(t, { dataDir, fake });
  let parts = 0;
  fake.fail({ op: "part", kind: "hang", key: () => ++parts === 3 });
  const running = activateLocal(first.worker, first.config);
  await waitFor(() => parts >= 3);
  await first.worker.stop();
  await running.catch(() => {});
  fake.uploads.clear(); // lifecycle abort of incomplete uploads
  fake.resetCounts();
  const second = makeWorker(t, { dataDir, fake, config: first.config });
  const status = await second.worker.runOnce();
  assert.equal(status.state, "idle", JSON.stringify(status.error));
  assert.equal(fake.counts.byOp.create, 1);
  assert.equal(fake.counts.byOp.part, Math.ceil(bytes.length / PART));
  assert.deepEqual(fake.get(objectKey(PREFIX, sha(bytes))), bytes);
});

test("a lost acknowledgement on a part and on the completion is recovered without duplicates", async (t) => {
  const dataDir = await tempDir(t);
  const bytes = bigBytes(80 * 1024);
  await seedWithBigImage(dataDir, bytes);
  const fake = await fakeS3(t);
  const { worker, config, now } = makeWorker(t, { dataDir, fake });
  fake.fail({ op: "part", kind: "lostAck" });
  const first = await activateLocal(worker, config);
  assert.equal(first.state, "retry_wait");
  fake.fail({ op: "complete", kind: "lostAck" });
  now.advance(10 * 60_000);
  const second = await worker.runOnce();
  assert.equal(second.state, "idle", JSON.stringify(second.error));
  assert.deepEqual(fake.get(objectKey(PREFIX, sha(bytes))), bytes);
  assert.equal(fake.uploads.size, 0);
  assert.equal(fake.keys(`${PREFIX}manifests/`).length, 1);
});

test("a file modified during the upload is never stored under the old hash; the new content is published", async (t) => {
  const dataDir = await tempDir(t);
  await seedPopulated(dataDir, { count: 3 });
  const fake = await fakeS3(t);
  const { worker, config } = makeWorker(t, { dataDir, fake, limits: { uploadConcurrency: 1 } });
  const target = path.join(dataDir, "imported", "a-2.png");
  const oldHash = sha(await readFile(target));
  let edited = false;
  // Slow down the first blob; meanwhile the last image changes on disk.
  fake.fail({ op: "put", key: /objects\/sha256/, kind: "latency", ms: 300 });
  const running = activateLocal(worker, config);
  await waitFor(() => fake.log.some((entry) => entry.op === "put" && entry.key.includes("objects/sha256")));
  await writeFile(target, "edited while uploading");
  edited = true;
  const status = await running;
  assert.ok(edited);
  const final = status.state === "idle" ? status : await worker.runOnce();
  assert.equal(final.state, "idle", JSON.stringify(final.error));
  const head = JSON.parse(fake.get(headKey(PREFIX)).toString("utf8"));
  const manifest = JSON.parse(fake.get(manifestKey(PREFIX, head.snapshotId)).toString("utf8"));
  const entry = manifest.files.find((file) => file.path === "imported/a-2.png");
  assert.equal(entry.sha256, sha(Buffer.from("edited while uploading")));
  const stale = fake.get(objectKey(PREFIX, oldHash));
  assert.ok(!stale || sha(stale) === oldHash, "no wrong bytes under a content address");
  for (const file of manifest.files) assert.equal(sha(fake.get(objectKey(PREFIX, file.sha256))), file.sha256, file.path);
});

test("a catalog that references a missing media is never published", async (t) => {
  const dataDir = await tempDir(t);
  await seedPopulated(dataDir, { count: 2 });
  await rm(path.join(dataDir, "imported", "a-1.png"));
  const fake = await fakeS3(t);
  const { worker, config } = makeWorker(t, { dataDir, fake });
  const status = await activateLocal(worker, config);
  assert.equal(status.error?.code, "archive_invalid");
  assert.equal(fake.get(headKey(PREFIX)), undefined);
  assert.equal(fake.keys(`${PREFIX}manifests/`).length, 0);
});
