import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { buildArchiveInventory } from "../scripts/archive-store.mjs";
import { headKey, manifestKey, objectKey } from "../scripts/cloudflare-r2-layout.mjs";
import { readR2SyncState } from "../scripts/cloudflare-r2-sync.mjs";
import { seedPopulated, tempDir } from "./helpers/r2-archive-fixture.mjs";
import { activateLocal, fakeS3, makeWorker, manualClock } from "./helpers/r2-sync-harness.mjs";

const PREFIX = "wardrobe/";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

function head(fake) { return JSON.parse(fake.get(headKey(PREFIX)).toString("utf8")); }
function manifestOf(fake) { return JSON.parse(fake.get(manifestKey(PREFIX, head(fake).snapshotId)).toString("utf8")); }

test("first cycle uploads every blob, the manifest and the pointer; an unchanged second cycle costs nothing", async (t) => {
  const dataDir = await tempDir(t);
  await seedPopulated(dataDir, { count: 3, decoys: true });
  const fake = await fakeS3(t);
  const { worker, config } = makeWorker(t, { dataDir, fake });
  const status = await activateLocal(worker, config);
  assert.equal(status.state, "idle", JSON.stringify(status.error));
  assert.equal(status.enabled, true);
  const inventory = await buildArchiveInventory(dataDir);
  const pointer = head(fake);
  assert.equal(pointer.fileCount, inventory.files.length);
  assert.equal(pointer.writer.label, "Test-PC");
  assert.equal(pointer.encryption, null);
  assert.deepEqual(manifestOf(fake).files, inventory.files);
  for (const file of inventory.files) {
    const bytes = fake.get(objectKey(PREFIX, file.sha256));
    assert.ok(bytes, file.path);
    assert.equal(sha(bytes), file.sha256);
  }
  // Archive boundary: no decoy ever reaches the bucket.
  const decoyHashes = new Set([sha(Buffer.from("decoy")), sha(Buffer.from("CLOUDFLARE_R2_SECRET_ACCESS_KEY=decoy\n"))]);
  for (const key of fake.keys()) {
    assert.ok(!/\.env|\.google-drive|\.cloudflare-r2|jobs\/|\.tmp/.test(key), key);
    assert.ok(!decoyHashes.has(key.split("/").at(-1)), key);
  }
  assert.ok(fake.get(`${PREFIX}wardrobe-r2.json`));
  assert.equal(status.lastCompleted.fileCount, inventory.files.length);

  fake.resetCounts();
  const again = await worker.runOnce();
  assert.equal(again.state, "idle");
  assert.equal(fake.counts.classA, 0, "no Class A operation");
  assert.equal(fake.counts.classB, 0, "no remote check before it is due");
});

test("only changed blobs are uploaded; a deleted image is garbage collected after 24 h and one more publish", async (t) => {
  const dataDir = await tempDir(t);
  const { items } = await seedPopulated(dataDir, { count: 3 });
  const fake = await fakeS3(t);
  const now = manualClock();
  const { worker, config } = makeWorker(t, { dataDir, fake, now });
  await activateLocal(worker, config);
  const firstSnapshot = head(fake).snapshotId;

  // Catalog change + a new image.
  const library = JSON.parse(await readFile(path.join(dataDir, "library.json"), "utf8"));
  library.push({ id: "new", image: "imported/new.png" });
  await writeFile(path.join(dataDir, "imported", "new.png"), "brand new image");
  await writeFile(path.join(dataDir, "library.json"), JSON.stringify(library));
  fake.resetCounts();
  now.advance(1_000);
  await worker.runOnce();
  assert.equal(fake.counts.byOp.put, 4, "library blob, image blob, manifest, pointer");
  assert.notEqual(head(fake).snapshotId, firstSnapshot);

  // Delete an image (and its record).
  const removed = items[0].image;
  const removedHash = sha(await readFile(path.join(dataDir, removed)));
  await writeFile(path.join(dataDir, "library.json"), JSON.stringify(library.filter((item) => item.image !== removed)));
  await rm(path.join(dataDir, removed));
  now.advance(1_000);
  await worker.runOnce();
  assert.ok(!manifestOf(fake).files.some((file) => file.path === removed));
  assert.ok(fake.get(objectKey(PREFIX, removedHash)), "still there during the grace period");
  const state = await readR2SyncState(dataDir);
  assert.ok(state.gc.some((entry) => entry.key === objectKey(PREFIX, removedHash)));

  // 24 h later but without another publication: kept.
  now.advance(25 * 60 * 60_000);
  await worker.runOnce();
  assert.ok(fake.get(objectKey(PREFIX, removedHash)), "needs one more successful publication");
  // One more change → publish → GC removes it.
  await writeFile(path.join(dataDir, "outfits.json"), "[]\n\n");
  now.advance(1_000);
  await worker.runOnce();
  assert.equal(fake.get(objectKey(PREFIX, removedHash)), undefined);
});

test("a pointer changed by another writer pauses in conflict: no writes, no deletes, not even GC", async (t) => {
  const dataDir = await tempDir(t);
  await seedPopulated(dataDir, { count: 2 });
  const fake = await fakeS3(t);
  const now = manualClock();
  const { worker, config } = makeWorker(t, { dataDir, fake, now });
  await activateLocal(worker, config);
  const foreign = { ...head(fake), writer: { installationId: "11111111-2222-3333-4444-555555555555", label: "MacBook-di-Anna" }, publishedAt: "2026-12-02T11:03:00.000Z" };
  fake.objects.get(headKey(PREFIX)).bytes = Buffer.from(JSON.stringify(foreign));
  fake.objects.get(headKey(PREFIX)).etag = "f".repeat(32);
  await writeFile(path.join(dataDir, "outfits.json"), "[]\n\n");
  fake.resetCounts();
  now.advance(1_000);
  const status = await worker.runOnce();
  assert.equal(status.state, "conflict");
  assert.equal(status.conflict.remoteWriterLabel, "MacBook-di-Anna");
  assert.equal(status.conflict.remotePublishedAt, "2026-12-02T11:03:00.000Z");
  assert.equal(fake.counts.byOp.put || 0, 0);
  assert.equal(fake.counts.byOp.delete || 0, 0);
  now.advance(48 * 60 * 60_000);
  fake.resetCounts();
  await worker.runOnce();
  assert.equal(fake.counts.classA + (fake.counts.byOp.delete || 0), 0, "a paused conflict does nothing");
  const envelope = JSON.stringify(status);
  assert.ok(!/etag|uploadId|installationId|wardrobe\//i.test(envelope.replace(/remoteWriterLabel/g, "")), envelope);
});

test("a lost pointer acknowledgement is resolved by re-reading the pointer, without publishing twice", async (t) => {
  const dataDir = await tempDir(t);
  await seedPopulated(dataDir, { count: 1 });
  const fake = await fakeS3(t);
  const { worker, config } = makeWorker(t, { dataDir, fake });
  fake.fail({ op: "put", key: headKey(PREFIX), kind: "lostAck" });
  const status = await activateLocal(worker, config);
  assert.equal(status.state, "idle", JSON.stringify(status));
  assert.equal(fake.keys(`${PREFIX}manifests/`).length, 1);
  const state = await readR2SyncState(dataDir);
  assert.equal(state.remote.snapshotId, head(fake).snapshotId);
});

test("lost acknowledgements on a blob and on the manifest are retried without duplicates", async (t) => {
  const dataDir = await tempDir(t);
  await seedPopulated(dataDir, { count: 2 });
  const fake = await fakeS3(t);
  const now = manualClock();
  const { worker, config } = makeWorker(t, { dataDir, fake, now });
  fake.fail({ op: "put", key: /objects\/sha256/, kind: "lostAck" });
  const first = await activateLocal(worker, config);
  assert.equal(first.state, "retry_wait");
  assert.equal(first.error.code, "r2_unreachable");
  assert.ok(first.retryAt);
  assert.equal(first.outageNotice, "Le modifiche vengono salvate sul computer. Quando Cloudflare R2 sarà di nuovo raggiungibile, verranno caricate nel bucket.");
  fake.fail({ op: "put", key: /manifests\//, kind: "lostAck" });
  now.advance(10_000);
  const second = await worker.runOnce();
  assert.equal(second.state, "retry_wait");
  now.advance(10 * 60_000);
  const third = await worker.runOnce();
  assert.equal(third.state, "idle", JSON.stringify(third.error));
  assert.equal(fake.keys(`${PREFIX}manifests/`).length, 1, "one manifest");
  const inventory = await buildArchiveInventory(dataDir);
  assert.equal(fake.keys(`${PREFIX}objects/`).length, new Set(inventory.files.map((file) => file.sha256)).size);
});

test("403 and NoSuchBucket stop the sync without retry loops or deletions; the backoff survives a restart", async (t) => {
  const dataDir = await tempDir(t);
  await seedPopulated(dataDir, { count: 1 });
  const fake = await fakeS3(t);
  const now = manualClock();
  const { worker, config } = makeWorker(t, { dataDir, fake, now });
  fake.fail({ op: "get", kind: "denied", times: 1 });
  const denied = await activateLocal(worker, config);
  assert.equal(denied.state, "error");
  assert.equal(denied.error.code, "r2_access_denied");
  assert.equal(denied.retryAt, null);
  fake.resetCounts();
  now.advance(60 * 60_000);
  await worker.runOnce();
  assert.equal(fake.counts.classA + fake.counts.classB, 0, "a fatal error is not retried automatically");
  // "Sincronizza ora" retries it.
  const manual = await worker.syncNow();
  assert.equal(manual.state, "idle", JSON.stringify(manual.error));
  assert.equal(fake.counts.byOp.delete || 0, 0);

  // A retryable failure persists its backoff.
  await writeFile(path.join(dataDir, "outfits.json"), "[]\n\n");
  fake.fail({ op: "put", kind: "500", times: 10 });
  now.advance(1_000);
  const failed = await worker.runOnce();
  assert.equal(failed.state, "retry_wait");
  const persisted = await readR2SyncState(dataDir);
  assert.ok(persisted.retry.at > now());
  await worker.stop();
  const restarted = makeWorker(t, { dataDir, fake, now, config }).worker;
  fake.resetCounts();
  await restarted.runOnce();
  assert.equal(fake.counts.classA + fake.counts.classB, 0, "the restarted worker waits for retry.at");
});

test("a changed destination pauses with target_changed; rotated credentials do not", async (t) => {
  const dataDir = await tempDir(t);
  await seedPopulated(dataDir, { count: 1 });
  const fake = await fakeS3(t);
  const now = manualClock();
  let config;
  const holder = makeWorker(t, { dataDir, fake, now });
  config = holder.config;
  await activateLocal(holder.worker, config);
  const { r2Config } = await import("./helpers/r2-sync-harness.mjs");
  const moved = r2Config(fake, { prefix: "elsewhere" });
  const other = makeWorker(t, { dataDir, fake, now, config: moved }).worker;
  await writeFile(path.join(dataDir, "outfits.json"), "[]\n\n");
  await holder.worker.stop();
  const status = await other.runOnce();
  assert.equal(status.state, "paused");
  assert.equal(status.pausedReason, "target_changed");
  assert.equal(fake.keys("elsewhere/").length, 0);
});

test("stop() during a transfer ends within the timeout and the next worker resumes", async (t) => {
  const dataDir = await tempDir(t);
  await seedPopulated(dataDir, { count: 4 });
  const fake = await fakeS3(t);
  const { worker, config } = makeWorker(t, { dataDir, fake });
  fake.fail({ op: "put", key: /objects\/sha256/, kind: "hang", times: 1 });
  const running = activateLocal(worker, config);
  // Wait until the hanging blob upload is really in flight.
  for (let i = 0; i < 500 && !fake.log.some((entry) => entry.op === "put" && entry.key.includes("objects/sha256")); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  const started = Date.now();
  await worker.stop();
  assert.ok(Date.now() - started < 5_000, `stop took ${Date.now() - started} ms`);
  await running.catch(() => {});
  const state = await readR2SyncState(dataDir);
  assert.equal(state.enabled, true);
  const next = makeWorker(t, { dataDir, fake, config }).worker;
  const status = await next.runOnce();
  assert.equal(status.state, "idle", JSON.stringify(status.error));
  assert.ok(fake.get(headKey(PREFIX)));
});
