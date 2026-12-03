import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { ARCHIVE_SCHEMA_VERSION, buildArchiveInventory, createRawArchiveSnapshot, hashArchiveFile, isAllowedArchivePath, resolveArchiveFile, validateArchive } from "./archive-store.mjs";
import { safeArchivePath } from "../shared/portable-assets.mjs";
import { ArchiveMaintenanceError } from "./archive-coordinator.mjs";
import { fsyncDirectory } from "./fs-durability.mjs";

/**
 * The archive swap transaction shared by the Google Drive restore
 * (`archive-restore.mjs`) and the Cloudflare R2 restore.
 *
 * The primitives below were extracted from `archive-restore.mjs` without
 * changing their logic: a rollback copy of the live archive, a persistent
 * journal, one rename per path with a journal record before and after it,
 * a verified rollback, and the generation transform that makes every browser
 * reload the restored archive. Drive keeps its own journal format and
 * validation (they must stay readable across updates); `runArchiveSwap` and
 * `recoverArchiveSwap` drive the same primitives for a provider that only
 * needs a generic journal (R2), under a caller-chosen `controlDir`.
 *
 * One behavioural fix applies to both: on Windows `FileHandle.sync()` on a
 * handle opened read-only fails with EPERM (FlushFileBuffers needs write
 * access), so `syncFile` opens with "r+" there.
 */

export const BROWSER_MIGRATED_FIELDS = Object.freeze(["itemEdits", "deletedIds", "colorProfile", "declutterKeptIds", "dismissedNudges", "modelTier", "onboardingDismissed", "wornToday"]);
const SWAP_JOURNAL = "restore-journal.json";
const SWAP_PHASES = Object.freeze(["prepared", "swapping", "rolling-back", "committed", "rolled-back"]);

export async function ensurePrivateDir(dir, create = false) {
  let s = await lstat(dir).catch((e) => e.code === "ENOENT" ? null : Promise.reject(e));
  if (s && (s.isSymbolicLink() || !s.isDirectory())) throw new ArchiveMaintenanceError("archive_control_invalid");
  if (!s && create) { await mkdir(dir, { mode: 0o700 }); s = await lstat(dir); }
  if (s?.isSymbolicLink() || (s && !s.isDirectory())) throw new ArchiveMaintenanceError("archive_control_invalid");
  if (s) await chmod(dir, 0o700);
  return Boolean(s);
}

/** fsync of a regular file. Windows needs a writable handle for FlushFileBuffers. */
export async function syncFile(file, onDurability, { platform = process.platform } = {}) {
  const handle = await open(file, platform === "win32" ? "r+" : "r");
  try { await handle.sync(); } finally { await handle.close(); }
  await onDurability?.("file", file);
}

export async function syncDirectory(directory, onDurability) {
  await fsyncDirectory(directory);
  await onDurability?.("directory", directory);
}

export async function syncDirectoryChain(directory, root, onDurability) {
  let current = path.resolve(directory), boundary = path.resolve(root);
  while (current === boundary || current.startsWith(boundary + path.sep)) {
    await syncDirectory(current, onDurability);
    if (current === boundary) break;
    current = path.dirname(current);
  }
}

export async function syncTree(directory, onDurability) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory()) await syncTree(child, onDurability);
    else if (entry.isFile()) await syncFile(child, onDurability);
    else throw new ArchiveMaintenanceError("archive_control_invalid");
  }
  await syncDirectory(directory, onDurability);
  await syncDirectory(path.dirname(directory), onDurability);
}

/** Atomic JSON write (tmp + fsync + rename + directory fsync). */
export async function saveJson(file, value, onDurability) {
  const tmp = file + "." + randomUUID() + ".tmp", handle = await open(tmp, "wx", 0o600);
  try { await handle.writeFile(JSON.stringify(value, null, 2) + "\n"); await handle.sync(); } finally { await handle.close(); }
  await onDurability?.("file", tmp);
  await rename(tmp, file);
  await syncDirectory(path.dirname(file), onDurability);
}

export function safeRelativeArchivePath(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.includes("\0")) return false;
  try { return safeArchivePath(value) === value && isAllowedArchivePath(value); } catch { return false; }
}

export function validInventory(inv) {
  if (!inv || inv.version !== ARCHIVE_SCHEMA_VERSION || !Array.isArray(inv.files) || inv.files.length > 50_000) return false;
  const seen = new Set(); let total = 0;
  return inv.files.every((e) => {
    if (!e || !safeRelativeArchivePath(e.path) || seen.has(e.path) || !Number.isSafeInteger(e.size) || e.size < 0 || !/^[a-f0-9]{64}$/.test(e.sha256 || "")) return false;
    total += e.size; if (!Number.isSafeInteger(total) || total > 2 ** 50) return false;
    seen.add(e.path); return true;
  }) && inv.files.every((entry, index) => index === 0 || inv.files[index - 1].path.localeCompare(entry.path, "en") <= 0);
}

export function inventoryFingerprint(inventory) {
  return createHash("sha256").update(Buffer.from(JSON.stringify(inventory))).digest("hex");
}

export async function copyInventory(source, destination, inventory) {
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const e of inventory.files) {
    const from = await resolveArchiveFile(source, e.path), to = path.join(destination, ...e.path.split("/"));
    await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
    await pipeline(createReadStream(from), createWriteStream(to, { flags: "wx", mode: 0o600 }));
    const d = await hashArchiveFile(to); if (d.size !== e.size || d.sha256 !== e.sha256) throw new Error("Archive staging checksum mismatch");
  }
}

async function readCatalog(root, name, fallback) {
  try { return JSON.parse(await readFile(await resolveArchiveFile(root, name), "utf8")); }
  catch (e) { if (e.code === "ENOENT") return structuredClone(fallback); throw e; }
}

/** The `archiveGeneration` of one control catalog, 0 when absent or unreadable. */
export async function catalogGeneration(root, name) {
  try { const n = JSON.parse(await readFile(path.join(root, name), "utf8")).archiveGeneration; return Number.isSafeInteger(n) ? n : 0; } catch { return 0; }
}

/**
 * Bumps the generation of the incoming archive above the previous local one,
 * the incoming catalogs and `minimumGeneration` (a remote pointer's value),
 * and seals the legacy browser migration. Returns the new generation.
 */
export async function transformRestoredArchive(incoming, old, onDurability, { minimumGeneration = 0 } = {}) {
  const metadata = await readCatalog(incoming, "archive-metadata.json", { schemaVersion: 1, archiveGeneration: 0, referenceSources: {} });
  const state = await readCatalog(incoming, "browser-state.json", { version: 1, archiveGeneration: 1, revision: 0, migrationSealed: false, migratedFields: [], declutterKeptIds: [], dismissedNudges: [], modelTier: "standard", onboardingDismissed: false, wornToday: { day: "", ids: [] } });
  const archiveGeneration = Math.max(await catalogGeneration(old, "archive-metadata.json"), await catalogGeneration(old, "browser-state.json"), metadata.archiveGeneration || 0, state.archiveGeneration || 0, Number.isSafeInteger(minimumGeneration) ? minimumGeneration : 0) + 1;
  await saveJson(path.join(incoming, "archive-metadata.json"), { ...metadata, schemaVersion: 1, archiveGeneration }, onDurability);
  await saveJson(path.join(incoming, "browser-state.json"), { ...state, version: 1, archiveGeneration, revision: Math.max(state.revision || 0, 0), migrationSealed: true, migratedFields: [...BROWSER_MIGRATED_FIELDS] }, onDurability);
  return archiveGeneration;
}

export async function entryAt(root, relative) {
  try { return { path: relative, ...(await hashArchiveFile(await resolveArchiveFile(root, relative))) }; } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}

export async function renameWithHook(from, to, hook, label, onDurability, destinationRoot) {
  await hook?.(label + ":before", { from, to });
  await rename(from, to);
  await syncDirectory(path.dirname(from), onDurability);
  if (path.dirname(to) !== path.dirname(from)) {
    if (destinationRoot) await syncDirectoryChain(path.dirname(to), destinationRoot, onDurability);
    else await syncDirectory(path.dirname(to), onDurability);
  }
  await hook?.(label + ":after", { from, to });
}

export async function journalSave(journalFile, j, hook, onDurability) {
  await hook?.("journal:before", structuredClone(j));
  await saveJson(journalFile, j, onDurability);
  await hook?.("journal:after", structuredClone(j));
}

export async function verifyInventoryBytes(root, inventory) {
  if (JSON.stringify(await buildArchiveInventory(root)) !== JSON.stringify(inventory)) throw new ArchiveMaintenanceError("archive_control_invalid");
  for (const entry of inventory.files) {
    const digest = await hashArchiveFile(await resolveArchiveFile(root, entry.path));
    if (digest.size !== entry.size || digest.sha256 !== entry.sha256) throw new ArchiveMaintenanceError("archive_control_invalid");
  }
}

/**
 * Restores every path of `j.operations` to `op.old` from the rollback copy,
 * in reverse order, then proves the bytes match `j.previousInventory`.
 * Leaves the journal in phase "rolled-back".
 */
export async function rollbackOperations(root, j, { journalFile, onRename, onJournalSave, onDurability } = {}) {
  j.phase = "rolling-back"; await journalSave(journalFile, j, onJournalSave, onDurability);
  for (const op of [...j.operations].reverse()) {
    const current = await entryAt(root, op.path);
    if (op.old && !(current?.sha256 === op.old.sha256 && current.size === op.old.size)) {
      if (current && (!op.next || current.sha256 !== op.next.sha256 || current.size !== op.next.size)) throw new ArchiveMaintenanceError("archive_control_invalid");
      const backup = path.join(j.rollbackDirectory, ...op.path.split("/")), d = await hashArchiveFile(backup).catch((e) => e.code === "ENOENT" ? null : Promise.reject(e));
      if (!d || d.sha256 !== op.old.sha256 || d.size !== op.old.size) throw new ArchiveMaintenanceError("archive_control_invalid");
      const tmp = path.join(j.rollbackDirectory, "restore-" + randomUUID() + ".tmp"); await pipeline(createReadStream(backup), createWriteStream(tmp, { flags: "wx", mode: 0o600 })); await syncFile(tmp, onDurability);
      const target = path.join(root, ...op.path.split("/")); await mkdir(path.dirname(target), { recursive: true, mode: 0o700 }); await renameWithHook(tmp, target, onRename, "rollback:" + op.path, onDurability, root);
    } else if (!op.old && current) {
      if (!op.next || current.sha256 !== op.next.sha256 || current.size !== op.next.size) throw new ArchiveMaintenanceError("archive_control_invalid");
      await unlink(path.join(root, ...op.path.split("/")));
      await syncDirectory(path.dirname(path.join(root, ...op.path.split("/"))), onDurability);
    }
    await journalSave(journalFile, j, onJournalSave, onDurability);
  }
  await verifyInventoryBytes(root, j.previousInventory);
  j.phase = "rolled-back";
  await journalSave(journalFile, j, onJournalSave, onDurability);
}

/**
 * Removes the transaction directory, then the journal (in that order: the
 * journal is the evidence). The removal is retried while an antivirus or an
 * indexer holds a file of the rollback copy for a moment (Windows).
 */
export async function cleanupTransaction(controlDir, journalFile, transactionId, onDurability) {
  await rm(path.join(controlDir, transactionId), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  await syncDirectory(controlDir, onDurability);
  await unlink(journalFile).catch((e) => { if (e.code !== "ENOENT") throw e; });
  await syncDirectory(controlDir, onDurability);
}

/** Builds the per-path operations of a swap from the previous and incoming inventories. */
export function swapOperations(previousInventory, incomingInventory) {
  const map = new Map();
  for (const e of previousInventory.files) map.set(e.path, { path: e.path, old: e, next: null, status: "pending" });
  for (const e of incomingInventory.files) { const op = map.get(e.path) || { path: e.path, old: null, next: null, status: "pending" }; op.next = e; map.set(e.path, op); }
  return [...map.values()].sort((x, y) => x.path.localeCompare(y.path, "en"));
}

/** Performs the renames of a prepared journal (phase "swapping"), recording each step. */
export async function applySwapOperations(root, journal, { journalFile, transactionDir, onRename, onJournalSave, onDurability }) {
  for (let i = 0; i < journal.operations.length; i += 1) {
    const op = journal.operations[i], live = path.join(root, ...op.path.split("/")), local = await entryAt(root, op.path);
    if (local) {
      if (!op.old || local.size !== op.old.size || local.sha256 !== op.old.sha256) throw Object.assign(new Error("Local archive changed"), { code: "snapshot_changed", status: 409 });
      const displaced = path.join(transactionDir, "displaced", ...op.path.split("/")); await mkdir(path.dirname(displaced), { recursive: true, mode: 0o700 });
      op.status = "old-intent"; journal.operationIndex = i; await journalSave(journalFile, journal, onJournalSave, onDurability);
      await renameWithHook(live, displaced, onRename, "old:" + op.path, onDurability, transactionDir); op.status = "old-moved"; await journalSave(journalFile, journal, onJournalSave, onDurability);
    }
    if (op.next) {
      const source = path.join(journal.incomingDirectory, ...op.path.split("/")); await mkdir(path.dirname(live), { recursive: true, mode: 0o700 });
      op.status = "new-intent"; journal.operationIndex = i; await journalSave(journalFile, journal, onJournalSave, onDurability);
      await renameWithHook(source, live, onRename, "new:" + op.path, onDurability, root); op.status = "new-moved"; await journalSave(journalFile, journal, onJournalSave, onDurability);
    }
  }
}

// ---------------------------------------------------------------------------
// Generic swap journal (used by Cloudflare R2; Drive keeps its own format).

export function swapPaths(controlDir) {
  const dir = path.resolve(controlDir);
  return { dir, journal: path.join(dir, SWAP_JOURNAL) };
}

function validOperationList(j) {
  const byPath = (inventory) => new Map(inventory.files.map((entry) => [entry.path, entry]));
  const previous = byPath(j.previousInventory), incoming = byPath(j.incomingInventory);
  const expected = new Set([...previous.keys(), ...incoming.keys()]);
  const seen = new Set();
  return Array.isArray(j.operations) && j.operations.length === expected.size && j.operations.every((op) => {
    if (!op || !safeRelativeArchivePath(op.path) || seen.has(op.path) || !["pending", "old-intent", "old-moved", "new-intent", "new-moved"].includes(op.status)) return false;
    seen.add(op.path);
    const old = previous.get(op.path) || null, next = incoming.get(op.path) || null;
    return JSON.stringify(op.old ?? null) === JSON.stringify(old) && JSON.stringify(op.next ?? null) === JSON.stringify(next)
      && expected.has(op.path) && !(op.old === null && op.status.startsWith("old")) && !(op.next === null && op.status.startsWith("new"));
  });
}

/**
 * Reads and strictly validates a generic swap journal under `controlDir`.
 * Returns null when there is none. `kind` must match the writer's.
 */
export async function readSwapJournal(controlDir, { kind } = {}) {
  const p = swapPaths(controlDir);
  if (!await ensurePrivateDir(p.dir)) return null;
  const info = await lstat(p.journal).catch((e) => e.code === "ENOENT" ? null : Promise.reject(e));
  if (!info) return null;
  if (info.isSymbolicLink() || !info.isFile() || info.size < 1 || info.size > 16 * 1024 * 1024) throw new ArchiveMaintenanceError("archive_control_invalid");
  let j;
  try { j = JSON.parse(await readFile(p.journal, "utf8")); }
  catch (cause) { if (cause.code === "ENOENT") return null; throw new ArchiveMaintenanceError("archive_control_invalid", { cause }); }
  const tx = path.join(p.dir, j?.id || "invalid");
  if (!j || j.version !== 1 || j.kind !== kind || !/^[0-9a-f-]{36}$/i.test(j.id || "") || !SWAP_PHASES.includes(j.phase)
      || !validInventory(j.previousInventory) || !validInventory(j.incomingInventory)
      || inventoryFingerprint(j.previousInventory) !== j.previousFingerprint || inventoryFingerprint(j.incomingInventory) !== j.stagedFingerprint
      || j.incomingDirectory !== path.join(tx, "incoming")
      || path.dirname(j.rollbackDirectory || "") !== path.join(tx, "rollback") || !/^raw-[0-9a-f-]{36}$/i.test(path.basename(j.rollbackDirectory || ""))
      || !Number.isSafeInteger(j.archiveGeneration) || j.archiveGeneration < 1
      || !Number.isSafeInteger(j.operationIndex) || j.operationIndex < 0 || j.operationIndex > j.operations?.length
      || !validOperationList(j) || (j.extra !== undefined && (typeof j.extra !== "object" || Array.isArray(j.extra)))) {
    throw new ArchiveMaintenanceError("archive_control_invalid");
  }
  for (const directory of [tx, path.join(tx, "rollback"), j.rollbackDirectory, j.incomingDirectory]) {
    const dirInfo = await lstat(directory).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
    if (dirInfo && (dirInfo.isSymbolicLink() || !dirInfo.isDirectory())) throw new ArchiveMaintenanceError("archive_control_invalid");
    if (!dirInfo && !["committed", "rolled-back"].includes(j.phase)) throw new ArchiveMaintenanceError("archive_control_invalid");
  }
  return j;
}

/**
 * Swaps the archive at `root` for the verified files in `incomingDir`, which
 * must be `<controlDir>/<transactionId>/incoming`. Must run inside
 * `withArchiveMaintenance` (the caller owns the gate and the drain).
 *
 * - captures a raw rollback copy of the live archive under
 *   `<controlDir>/<transactionId>/rollback/` and compares its fingerprint
 *   with `expectedLocalFingerprint` (when given): a change since the user's
 *   consent throws `local_changed_after_preview` before anything is moved;
 * - bumps the incoming generation above local, incoming and
 *   `minimumGeneration`, seals `browser-state.json`, validates;
 * - writes the journal, moves path by path, validates the live result;
 * - `hooks.beforeCommit({ journal, archiveGeneration })` runs before the
 *   "committed" marker (a failure there still rolls back), and
 *   `hooks.afterCommit(...)` after it (a failure there leaves a committed
 *   journal for recovery to finish);
 * - cleans the transaction and journal on success.
 *
 * On any failure before the commit marker the archive is rolled back and
 * verified byte for byte, the transaction is cleaned, and the error is
 * rethrown. A rollback that cannot be proven leaves the journal in place
 * and throws `archive_control_invalid` (maintenance stays closed via
 * recovery).
 */
export async function runArchiveSwap({
  root: rootDir, controlDir, transactionId, incomingDir, expectedLocalFingerprint = null,
  minimumGeneration = 0, kind, extra = {}, hooks = {},
}) {
  const root = path.resolve(rootDir);
  const { onRename, onJournalSave, onDurability, beforeCommit, afterCommit, afterRollback } = hooks;
  const p = swapPaths(controlDir);
  const tx = path.join(p.dir, transactionId);
  if (path.resolve(incomingDir) !== path.join(tx, "incoming")) throw new TypeError("incomingDir must be <controlDir>/<transactionId>/incoming");
  if (await readSwapJournal(p.dir, { kind })) throw new ArchiveMaintenanceError("archive_control_invalid");
  let journal = null;
  try {
    const old = await createRawArchiveSnapshot({ sourceDir: root, stagingRoot: path.join(tx, "rollback") });
    if (expectedLocalFingerprint && old.fingerprint !== expectedLocalFingerprint) {
      throw Object.assign(new Error("Local archive changed after preview"), { code: "local_changed_after_preview", status: 409 });
    }
    const archiveGeneration = await transformRestoredArchive(incomingDir, old.directory, onDurability, { minimumGeneration });
    const next = await buildArchiveInventory(incomingDir);
    if (!(await validateArchive(incomingDir, next)).valid) throw Object.assign(new Error("Restored archive invalid"), { code: "archive_invalid", status: 409 });
    await syncTree(tx, onDurability);
    journal = {
      version: 1, kind, id: transactionId, phase: "prepared", archiveGeneration,
      previousFingerprint: old.fingerprint, stagedFingerprint: inventoryFingerprint(next),
      rollbackDirectory: old.directory, incomingDirectory: path.join(tx, "incoming"),
      previousInventory: old.inventory, incomingInventory: next, operationIndex: 0,
      operations: swapOperations(old.inventory, next), extra,
    };
    await journalSave(p.journal, journal, onJournalSave, onDurability);
    journal.phase = "swapping"; await journalSave(p.journal, journal, onJournalSave, onDurability);
    await applySwapOperations(root, journal, { journalFile: p.journal, transactionDir: tx, onRename, onJournalSave, onDurability });
    const actual = await buildArchiveInventory(root);
    if (JSON.stringify(actual) !== JSON.stringify(next) || !(await validateArchive(root, actual)).valid) throw Object.assign(new Error("Replacement validation failed"), { code: "archive_invalid", status: 409 });
    await beforeCommit?.({ journal: structuredClone(journal), archiveGeneration });
    journal.phase = "committed"; await journalSave(p.journal, journal, onJournalSave, onDurability);
  } catch (error) {
    if (!journal) {
      // Nothing was moved: drop the rollback copy, keep the verified incoming
      // files (a new confirmation of the same snapshot reuses them).
      await rm(path.join(tx, "rollback"), { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    try {
      await rollbackOperations(root, journal, { journalFile: p.journal, onRename, onJournalSave, onDurability });
      await afterRollback?.({ journal: structuredClone(journal) });
      await cleanupTransaction(p.dir, p.journal, transactionId, onDurability);
    } catch (failure) {
      throw new ArchiveMaintenanceError("archive_control_invalid", { cause: failure });
    }
    throw error;
  }
  await afterCommit?.({ journal: structuredClone(journal), archiveGeneration: journal.archiveGeneration });
  await cleanupTransaction(p.dir, p.journal, transactionId, onDurability);
  return { archiveGeneration: journal.archiveGeneration };
}

/**
 * Startup recovery of a generic swap journal. Must run inside
 * `withArchiveMaintenance(..., { recovery: true })`.
 * - committed: verifies the live archive equals the incoming inventory, calls
 *   `onCommitted(journal)`, cleans up;
 * - rolled-back: verifies the previous bytes, `onRolledBack`, cleans up;
 * - anything else: verified rollback, `onRolledBack`, cleans up.
 * Returns `{ recovered, outcome, journal }`.
 */
export async function recoverArchiveSwap({ root: rootDir, controlDir, kind, onCommitted, onRolledBack, onRename, onJournalSave, onDurability }) {
  const root = path.resolve(rootDir);
  const p = swapPaths(controlDir);
  const j = await readSwapJournal(p.dir, { kind });
  if (!j) return { recovered: false };
  if (j.phase === "committed") {
    const inv = await buildArchiveInventory(root);
    if (JSON.stringify(inv) !== JSON.stringify(j.incomingInventory) || !(await validateArchive(root, inv)).valid) throw new ArchiveMaintenanceError("archive_control_invalid");
    await onCommitted?.(j);
    await cleanupTransaction(p.dir, p.journal, j.id, onDurability);
    return { recovered: true, outcome: "committed", journal: j };
  }
  if (j.phase === "rolled-back") await verifyInventoryBytes(root, j.previousInventory);
  else await rollbackOperations(root, j, { journalFile: p.journal, onRename, onJournalSave, onDurability });
  await onRolledBack?.(j);
  await cleanupTransaction(p.dir, p.journal, j.id, onDurability);
  return { recovered: true, outcome: "rolled_back", journal: j };
}
