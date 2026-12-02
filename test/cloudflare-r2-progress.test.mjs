import assert from "node:assert/strict";
import test from "node:test";
import { createTransferTracker } from "../scripts/cloudflare-r2-progress.mjs";

test("the tracker keeps totals fixed, counters monotonic and capped, and the ETA null while warming up", () => {
  let t = 1_000_000;
  const tracker = createTransferTracker({ now: () => t });
  assert.equal(tracker.snapshot(), null);
  tracker.begin({ direction: "upload", files: 2, bytes: 1_000, skippedFiles: 5 });
  tracker.progress("a", 300);
  t += 1_000;
  let snap = tracker.snapshot();
  assert.deepEqual([snap.files, snap.doneFiles, snap.bytes, snap.doneBytes, snap.skippedFiles], [2, 0, 1_000, 300, 5]);
  assert.equal(snap.bytesPerSecond, null, "no rate in the first 3 s");
  assert.equal(snap.etaSeconds, null);
  // A retried file never decreases or double counts.
  tracker.progress("a", 100);
  tracker.progress("a", 400);
  assert.equal(tracker.snapshot().doneBytes, 400);
  t += 3_000;
  tracker.progress("a", 500);
  tracker.fileDone("a", 500);
  tracker.fileDone("a", 500);
  snap = tracker.snapshot();
  assert.equal(snap.doneFiles, 1);
  assert.ok(snap.bytesPerSecond > 0);
  assert.equal(snap.etaSeconds, Math.ceil((1_000 - 500) / snap.bytesPerSecond));
  // Over-reporting is capped at the totals.
  tracker.progress("b", 10_000);
  tracker.fileDone("b", 10_000);
  tracker.fileDone("c", 1);
  snap = tracker.snapshot();
  assert.equal(snap.doneBytes, 1_000);
  assert.equal(snap.doneFiles, 2);
  assert.equal(snap.direction, "upload");
  assert.equal(snap.startedAt, new Date(1_000_000).toISOString());
  tracker.phase("publishing");
  assert.equal(tracker.snapshot().phase, "publishing");
  assert.throws(() => tracker.phase("unknown"));
  tracker.end();
  assert.equal(tracker.snapshot(), null);
});

test("the rate is an average over the window and the ETA disappears when nothing moves", () => {
  let t = 0;
  const tracker = createTransferTracker({ now: () => t });
  tracker.begin({ direction: "download", files: 1, bytes: 100_000_000 });
  for (let i = 1; i <= 10; i += 1) { t += 1_000; tracker.progress("f", i * 1_000_000); }
  const moving = tracker.snapshot();
  assert.ok(Math.abs(moving.bytesPerSecond - 1_000_000) < 50_000, `rate ${moving.bytesPerSecond}`);
  assert.ok(moving.etaSeconds > 80 && moving.etaSeconds < 100);
  for (let i = 0; i < 10; i += 1) { t += 1_000; tracker.progress("f", 10_000_000); }
  // No new bytes: the samples stop, the rate decays only on progress; a zero rate yields no ETA.
  const tracker2 = createTransferTracker({ now: () => t });
  tracker2.begin({ direction: "upload", files: 1, bytes: 10 });
  t += 5_000;
  tracker2.progress("x", 0);
  assert.equal(tracker2.snapshot().etaSeconds, null);
});
