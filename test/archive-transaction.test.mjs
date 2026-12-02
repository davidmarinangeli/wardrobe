import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { buildArchiveInventory } from "../scripts/archive-store.mjs";
import { withArchiveMaintenance } from "../scripts/archive-coordinator.mjs";
import { copyInventory, inventoryFingerprint, readSwapJournal, recoverArchiveSwap, runArchiveSwap, syncFile } from "../scripts/archive-transaction.mjs";
import { seedPopulated, tempDir } from "./helpers/r2-archive-fixture.mjs";

const KIND = "test-provider";

async function prepare(t) {
  const base = await tempDir(t, "wardrobe-swap-");
  const root = path.join(base, "data");
  const remote = path.join(base, "remote");
  await seedPopulated(root, { count: 2, tag: "local" });
  await seedPopulated(remote, { count: 3, tag: "remote", generation: 7 });
  const controlDir = path.join(root, ".control", "restore");
  await mkdir(controlDir, { recursive: true });
  const transactionId = randomUUID();
  const incomingDir = path.join(controlDir, transactionId, "incoming");
  const remoteInventory = await buildArchiveInventory(remote);
  await copyInventory(remote, incomingDir, remoteInventory);
  const localInventory = await buildArchiveInventory(root);
  return { root, remote, controlDir, transactionId, incomingDir, remoteInventory, localInventory };
}

function withoutControl(inventory) {
  return inventory.files.filter((file) => !["archive-metadata.json", "browser-state.json"].includes(file.path));
}

test("runArchiveSwap replaces the archive, bumps the generation and cleans up", async (t) => {
  const s = await prepare(t);
  const seen = [];
  const result = await withArchiveMaintenance(s.root, () => runArchiveSwap({
    root: s.root, controlDir: s.controlDir, transactionId: s.transactionId, incomingDir: s.incomingDir,
    expectedLocalFingerprint: inventoryFingerprint(s.localInventory), minimumGeneration: 9, kind: KIND,
    hooks: { beforeCommit: async ({ archiveGeneration }) => seen.push(["before", archiveGeneration]), afterCommit: async ({ archiveGeneration }) => seen.push(["after", archiveGeneration]) },
  }));
  assert.equal(result.archiveGeneration, 10);
  assert.deepEqual(seen, [["before", 10], ["after", 10]]);
  const live = await buildArchiveInventory(s.root);
  assert.deepEqual(withoutControl(live), withoutControl(s.remoteInventory));
  assert.ok(!live.files.some((file) => file.path.startsWith("imported/local-")), "local-only files are removed");
  const metadata = JSON.parse(await readFile(path.join(s.root, "archive-metadata.json"), "utf8"));
  const browser = JSON.parse(await readFile(path.join(s.root, "browser-state.json"), "utf8"));
  assert.equal(metadata.archiveGeneration, 10);
  assert.equal(browser.archiveGeneration, 10);
  assert.equal(browser.migrationSealed, true);
  assert.deepEqual(await readdir(s.controlDir), []);
});

test("runArchiveSwap refuses a local archive that changed after the preview, before moving anything", async (t) => {
  const s = await prepare(t);
  await writeFile(path.join(s.root, "imported", "local-0.png"), "changed");
  const before = await buildArchiveInventory(s.root);
  await assert.rejects(withArchiveMaintenance(s.root, () => runArchiveSwap({
    root: s.root, controlDir: s.controlDir, transactionId: s.transactionId, incomingDir: s.incomingDir,
    expectedLocalFingerprint: inventoryFingerprint(s.localInventory), kind: KIND,
  })), { code: "local_changed_after_preview" });
  assert.deepEqual(await buildArchiveInventory(s.root), before);
  assert.equal(await readSwapJournal(s.controlDir, { kind: KIND }), null);
});

test("an error during the swap rolls back byte for byte", async (t) => {
  const s = await prepare(t);
  let renames = 0;
  await assert.rejects(withArchiveMaintenance(s.root, () => runArchiveSwap({
    root: s.root, controlDir: s.controlDir, transactionId: s.transactionId, incomingDir: s.incomingDir, kind: KIND,
    hooks: { onRename: async (label) => { if (label.endsWith(":after") && ++renames === 5) throw new Error("injected"); } },
  })), /injected/);
  assert.deepEqual(await buildArchiveInventory(s.root), s.localInventory);
  assert.deepEqual(await readdir(s.controlDir), []);
});

test("a beforeCommit failure rolls back; the committed marker is never written", async (t) => {
  const s = await prepare(t);
  await assert.rejects(withArchiveMaintenance(s.root, () => runArchiveSwap({
    root: s.root, controlDir: s.controlDir, transactionId: s.transactionId, incomingDir: s.incomingDir, kind: KIND,
    hooks: { beforeCommit: async () => { throw Object.assign(new Error("refused"), { code: "refused" }); } },
  })), { code: "refused" });
  assert.deepEqual(await buildArchiveInventory(s.root), s.localInventory);
});

/**
 * Simulates a process crash: the hook at the n-th boundary never resolves,
 * so the swap stops mid-way without its in-process rollback. A fresh
 * recovery must then leave either the old or the new archive, never a mix.
 */
async function crashAt(t, predicate) {
  const s = await prepare(t);
  let reached = false;
  const hang = () => new Promise(() => {});
  const hook = async (label, value) => {
    if (!reached && predicate(label, value)) { reached = true; return hang(); }
  };
  const swap = runArchiveSwap({
    root: s.root, controlDir: s.controlDir, transactionId: s.transactionId, incomingDir: s.incomingDir, kind: KIND,
    hooks: { onRename: hook, onJournalSave: hook },
  });
  void swap.catch(() => {});
  for (let i = 0; i < 400 && !reached; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(reached, "the crash point was reached");
  const committed = [];
  const recovered = await recoverArchiveSwap({ root: s.root, controlDir: s.controlDir, kind: KIND, onCommitted: async (j) => committed.push(j.id), onRolledBack: async () => {} });
  return { s, recovered, committed };
}

test("a crash at every journal and rename boundary recovers to one whole archive", async (t) => {
  const boundaries = [];
  // Enumerate the boundaries of one clean run.
  {
    const s = await prepare(t);
    const record = async (label, value) => { boundaries.push(typeof label === "string" ? label : `journal:${value?.phase}`); };
    await runArchiveSwap({ root: s.root, controlDir: s.controlDir, transactionId: s.transactionId, incomingDir: s.incomingDir, kind: KIND, hooks: { onRename: record, onJournalSave: async (label, j) => record(`${label}:${j.phase}`) } });
  }
  assert.ok(boundaries.length > 20, `boundaries: ${boundaries.length}`);
  const sample = [...new Set([0, 1, 2, 3, 5, 8, 13, Math.floor(boundaries.length / 2), boundaries.length - 3, boundaries.length - 2, boundaries.length - 1])];
  for (const index of sample) {
    let count = -1;
    const { s, recovered } = await crashAt(t, () => (count += 1) === index);
    const live = await buildArchiveInventory(s.root);
    if (recovered.outcome === "committed") assert.deepEqual(withoutControl(live), withoutControl(s.remoteInventory), `boundary ${index}`);
    else assert.deepEqual(live, s.localInventory, `boundary ${index} (${boundaries[index]})`);
    // Before the first journal record nothing was moved: the staging stays
    // (R2 resumes from it); afterwards recovery removes the whole transaction.
    if (recovered.recovered) assert.deepEqual(await readdir(s.controlDir), [], `boundary ${index} cleaned`);
    else assert.ok(!(await readdir(s.controlDir)).includes("restore-journal.json"), `boundary ${index} has no journal`);
  }
});

test("a crash right after the committed marker is finalized by recovery", async (t) => {
  const { s, recovered, committed } = await crashAt(t, (label, value) => label === "journal:after" && value?.phase === "committed");
  assert.equal(recovered.outcome, "committed");
  assert.equal(committed.length, 1);
  assert.deepEqual(withoutControl(await buildArchiveInventory(s.root)), withoutControl(s.remoteInventory));
});

test("syncFile opens a writable handle on Windows so fsync does not fail with EPERM", async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, "fresh.bin");
  await writeFile(file, "just written");
  const events = [];
  await syncFile(file, (kind) => events.push(kind), { platform: "win32" });
  await syncFile(file, (kind) => events.push(kind), { platform: "linux" === process.platform ? "linux" : process.platform });
  assert.deepEqual(events, ["file", "file"]);
  assert.equal(await readFile(file, "utf8"), "just written");
});
