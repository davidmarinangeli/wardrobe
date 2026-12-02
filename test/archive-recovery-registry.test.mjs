import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { ArchiveMaintenanceError, ensureArchiveRecovered, onArchiveWritten, registerArchiveRecovery, setArchiveRecovery, withArchiveWriteLease } from "../scripts/archive-coordinator.mjs";
import { seedArchive, tempDir } from "./helpers/r2-archive-fixture.mjs";

test("registered recoveries run in order, one at a time, before the first writer", async (t) => {
  const root = await tempDir(t);
  await seedArchive(root);
  const events = [];
  let running = 0;
  const recovery = (name, delay) => async () => {
    running += 1;
    assert.equal(running, 1, "recoveries are serialized");
    events.push(`${name}:start`);
    await new Promise((resolve) => setTimeout(resolve, delay));
    events.push(`${name}:end`);
    running -= 1;
    return { recovered: false };
  };
  registerArchiveRecovery(root, "cloudflare-r2", recovery("r2", 5));
  setArchiveRecovery(root, recovery("drive", 20));
  await withArchiveWriteLease(root, async () => events.push("writer"));
  assert.deepEqual(events, ["drive:start", "drive:end", "r2:start", "r2:end", "writer"]);
});

test("an error in the first recovery blocks writes and does not silently skip the second", async (t) => {
  const root = await tempDir(t);
  await seedArchive(root);
  const ran = [];
  setArchiveRecovery(root, async () => { ran.push("drive"); throw new ArchiveMaintenanceError(); });
  registerArchiveRecovery(root, "cloudflare-r2", async () => { ran.push("r2"); return { recovered: false }; });
  await assert.rejects(withArchiveWriteLease(root, async () => ran.push("writer")), { code: "archive_maintenance" });
  assert.deepEqual(ran, ["drive", "r2"]);
});

test("without registrations (CLI) an interrupted R2 restore journal blocks writers", async (t) => {
  const root = await tempDir(t);
  await seedArchive(root);
  await withArchiveWriteLease(root, async () => {});
  await mkdir(path.join(root, ".cloudflare-r2", "restore"), { recursive: true });
  await writeFile(path.join(root, ".cloudflare-r2", "restore", "restore-journal.json"), "{}");
  await assert.rejects(ensureArchiveRecovered(root), (error) => error instanceof ArchiveMaintenanceError);
  await assert.rejects(withArchiveWriteLease(root, async () => {}), (error) => error instanceof ArchiveMaintenanceError);
});

test("onArchiveWritten fires once per released writer lease with only { root, at }", async (t) => {
  const root = await tempDir(t);
  await seedArchive(root);
  const events = [];
  const unsubscribe = onArchiveWritten(root, (event) => events.push(event));
  await withArchiveWriteLease(root, async () => {
    // A nested (inherited) lease is the same writer: no extra event.
    await withArchiveWriteLease(root, async () => {});
  });
  assert.equal(events.length, 1);
  assert.deepEqual(Object.keys(events[0]).sort(), ["at", "root"]);
  assert.equal(events[0].root, path.resolve(root));
  unsubscribe();
  await withArchiveWriteLease(root, async () => {});
  assert.equal(events.length, 1);
  // A throwing listener never breaks the writer.
  onArchiveWritten(root, () => { throw new Error("listener"); });
  assert.equal(await withArchiveWriteLease(root, async () => 42), 42);
});
