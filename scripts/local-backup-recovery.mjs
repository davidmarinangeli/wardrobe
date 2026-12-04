import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { withArchiveMaintenance } from "./archive-coordinator.mjs";
import { buildArchiveInventory } from "./archive-store.mjs";
import { recoverArchiveSwap, saveJson, syncDirectory } from "./archive-transaction.mjs";
import { renameWithRetry } from "./fs-durability.mjs";

/**
 * Startup recovery of an interrupted web import of a local backup
 * (docs/local-backup-feature-06.md, rule 1), and its last outcome
 * (`.local-backup/import/last-result.json`).
 *
 * A light module, on the model of `cloudflare-r2-recovery.mjs`: it imports
 * neither `yauzl` nor the import manager, so the coordinator can load it as
 * the default "local-backup" recovery and every writer (the server before its
 * plugin starts, `bulk-import`, the CLI) resolves an interrupted swap first:
 * - no journal: nothing happens and nothing is created;
 * - journal "committed": the live archive is verified to be the imported
 *   one, the previous archive is kept (see `keepPreviousArchive`), the
 *   transaction is cleaned;
 * - any other phase: verified rollback to the previous archive;
 * - a rollback that cannot be proven throws `archive_control_invalid`:
 *   maintenance stays closed and the journal is kept as evidence.
 * Either way `last-result.json` records the outcome with
 * `recoveredAfterCrash: true` and the settings as not applied. The Cloudflare
 * R2 sync is not touched: it was persisted paused (`local_import`) before the
 * swap started, and stays so until the user chooses in the activation preview.
 */
export const LOCAL_BACKUP_CONTROL_DIR = path.join(".local-backup", "import");
export const LOCAL_BACKUP_KIND = "local-backup";
export const LAST_RESULT_FILE = "last-result.json";
const MAX_LAST_RESULT_BYTES = 64 * 1024;

export function localBackupImportPaths(dataDir) {
  const dir = path.join(path.resolve(dataDir), LOCAL_BACKUP_CONTROL_DIR);
  return { dir, journal: path.join(dir, "restore-journal.json"), lastResult: path.join(dir, LAST_RESULT_FILE) };
}

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const SETTINGS_GROUP = /^(\*|ai|google-drive|cloudflare-r2)$/;
const REASON = /^[a-z0-9_]{1,40}$/;
const KEY = /^[A-Z][A-Z0-9_]{0,99}$/;

function cleanSettings(value) {
  if (!isRecord(value)) return null;
  const groups = (list) => (Array.isArray(list) ? list.filter((group) => typeof group === "string" && SETTINGS_GROUP.test(group)).slice(0, 10) : []);
  return {
    applied: groups(value.applied),
    skipped: Array.isArray(value.skipped)
      ? value.skipped.filter((entry) => isRecord(entry) && SETTINGS_GROUP.test(entry.group || "") && REASON.test(entry.reason || "")).slice(0, 10).map(({ group, reason }) => ({ group, reason }))
      : [],
    shadowed: Array.isArray(value.shadowed) ? value.shadowed.filter((key) => typeof key === "string" && KEY.test(key)).slice(0, 100) : [],
  };
}

const text = (value, max = 64) => (typeof value === "string" && value.length <= max ? value : null);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

// ---------------------------------------------------------------------------
// The previous archive kept after a committed import.

/** `<data>.before-import-<stamp>[-N]`: one path component, never a path. */
const PREVIOUS_NAME = /^[^\\/\0]{1,200}\.before-import-\d{8}T\d{6}Z(-\d{1,2})?$/;
const MAX_PREVIOUS_NAME_BYTES = 240;
const PREVIOUS_LOCATIONS = Object.freeze(["beside_data", "inside_data"]);
const MAX_NAME_SUFFIX = 100;

const previousNameValid = (name) => typeof name === "string" && PREVIOUS_NAME.test(name) && name !== "." && name !== ".."
  && Buffer.byteLength(name) <= MAX_PREVIOUS_NAME_BYTES;

/** `20261126T153012Z`: sortable and safe in a file name on every platform. */
export function importTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/**
 * Where the previous archive of `root` may be kept, in the order an import
 * tries them: next to the data folder (like the command line import), then
 * inside it under `.local-backup/` (a data folder on its own volume, at a
 * drive root, or with an unwritable parent). `.local-backup/import/` is not
 * used: the import manager empties it.
 */
export function previousArchiveTargets(root, name) {
  const resolved = path.resolve(root);
  const inside = ["inside_data", path.join(resolved, ".local-backup", name)];
  return path.basename(resolved) ? [["beside_data", path.join(path.dirname(resolved), name)], inside] : [inside];
}

async function lstatOrNull(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; }
}

/**
 * A name for the previous archive of `root` that is free in every target,
 * chosen before the swap and written to its journal, so a crash recovery
 * keeps the copy under the same name. Never throws: null when no usable name
 * exists (a too long folder name, an invalid date, a target that cannot be
 * checked, every suffix taken).
 */
export async function freePreviousArchiveName(root, date = new Date()) {
  try {
    const base = `${path.basename(path.resolve(root)) || "data"}.before-import-${importTimestamp(date)}`;
    for (let attempt = 0; attempt < MAX_NAME_SUFFIX; attempt += 1) {
      const name = attempt ? `${base}-${attempt}` : base;
      if (!previousNameValid(name)) return null;
      let free = true;
      for (const [, target] of previousArchiveTargets(root, name)) {
        if (await lstatOrNull(target)) { free = false; break; }
      }
      if (free) return name;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * True when `directory` holds exactly the paths and sizes of `inventory`
 * (`stat` only: no file is read). A copy left partial by an interrupted
 * cleanup, or a foreign folder, is never reported as the previous archive.
 */
async function holdsInventory(directory, inventory) {
  try {
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    const statOnly = { get: (_relative, entry) => ({ size: entry.size, sha256: "" }), set() {} };
    const found = await buildArchiveInventory(directory, { hashCache: statOnly, hashFile: () => { throw new Error("unexpected read"); } });
    const shape = (files) => JSON.stringify(files.map((file) => [file.path, file.size]));
    return shape(found.files) === shape(inventory.files);
  } catch {
    return false;
  }
}

/**
 * Keeps the verified rollback copy of a committed import (`journal.rollbackDirectory`,
 * byte for byte the archive it replaced) under the name the import chose
 * (`journal.extra.keepPrevious`), by renaming it: next to the data folder,
 * or inside `.local-backup/` when that fails. Runs after the "committed"
 * marker and before the cleanup that would delete the copy, in process and in
 * crash recovery. Never throws and never fails the import:
 * - null: nothing to keep (an empty archive, a journal written before this
 *   existed);
 * - `{ kept: true, location, name, files, bytes, reason: null }`;
 * - `{ kept: false, …, reason }` with `name_unavailable` (no name could be
 *   chosen), `move_failed` (every rename failed: the cleanup then deletes the
 *   copy as before), `incomplete` (the copy is not the whole previous
 *   archive) or `missing` (recovery: the copy is nowhere).
 * Never renames over an existing entry. A throw from `onRename`
 * (`keep:<location>:before|after`) counts as a failed rename of that target
 * before it, and is ignored after it.
 */
export async function keepPreviousArchive({ root, journal, onRename, onDurability } = {}) {
  const wanted = isRecord(journal?.extra) ? journal.extra.keepPrevious : undefined;
  if (wanted === undefined || wanted === null) return null;
  const files = Array.isArray(journal?.previousInventory?.files) ? journal.previousInventory.files : [];
  const summary = { files: files.length, bytes: files.reduce((total, file) => total + (Number.isSafeInteger(file?.size) ? file.size : 0), 0) };
  const notKept = (reason) => ({ kept: false, location: null, name: null, ...summary, reason });
  const kept = (location, name) => ({ kept: true, location, name, ...summary, reason: null });
  try {
    if (!previousNameValid(wanted)) return notKept("name_unavailable");
    const targets = previousArchiveTargets(root, wanted);
    const source = typeof journal.rollbackDirectory === "string" ? journal.rollbackDirectory : null;
    if (!source || !await lstatOrNull(source)) {
      // A crash after the rename: only this code creates `.local-backup/<name>`, so it is looked at first.
      for (const [location, target] of [...targets].reverse()) {
        if (await holdsInventory(target, journal.previousInventory)) return kept(location, wanted);
      }
      return notKept("missing");
    }
    if (!await holdsInventory(source, journal.previousInventory)) return notKept("incomplete");
    for (const [location, target] of targets) {
      try {
        if (await lstatOrNull(target)) continue;
        await onRename?.(`keep:${location}:before`, { from: source, to: target });
        await renameWithRetry(source, target);
      } catch {
        continue;
      }
      for (const directory of [path.dirname(source), path.dirname(target)]) {
        try { await syncDirectory(directory, onDurability); } catch { /* the rename is done */ }
      }
      try { await onRename?.(`keep:${location}:after`, { from: source, to: target }); } catch { /* the rename is done */ }
      return kept(location, wanted);
    }
    return notKept("move_failed");
  } catch {
    return notKept("move_failed");
  }
}

function cleanPreviousArchive(value) {
  if (!isRecord(value)) return null;
  const name = previousNameValid(value.name) ? value.name : null;
  const location = PREVIOUS_LOCATIONS.includes(value.location) ? value.location : null;
  return {
    kept: value.kept === true && Boolean(name) && Boolean(location),
    location, name,
    files: count(value.files), bytes: count(value.bytes),
    reason: typeof value.reason === "string" && REASON.test(value.reason) ? value.reason : null,
  };
}

/**
 * The shape kept on disk and returned by the status, rebuilt field by field
 * so nothing else (and never a value) can pass through.
 */
export function normalizeImportResult(value) {
  if (!isRecord(value) || value.version !== 1 || !["committed", "rolled_back"].includes(value.outcome)) return null;
  return {
    version: 1,
    importId: /^[0-9a-f-]{36}$/i.test(value.importId || "") ? value.importId : null,
    backupId: /^[0-9a-f-]{36}$/i.test(value.backupId || "") ? value.backupId : null,
    outcome: value.outcome,
    recoveredAfterCrash: value.recoveredAfterCrash === true,
    completedAt: text(value.completedAt),
    archiveGeneration: Number.isSafeInteger(value.archiveGeneration) && value.archiveGeneration >= 1 ? value.archiveGeneration : null,
    backup: isRecord(value.backup)
      ? { createdAt: text(value.backup.createdAt), appVersion: text(value.backup.appVersion), source: text(value.backup.source, 16), files: count(value.backup.files), bytes: count(value.backup.bytes) }
      : null,
    settings: cleanSettings(value.settings),
    previousArchive: cleanPreviousArchive(value.previousArchive),
  };
}

/** The last import outcome, or null (missing, unreadable or malformed). */
export async function readLastImportResult(dataDir) {
  const file = localBackupImportPaths(dataDir).lastResult;
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > MAX_LAST_RESULT_BYTES) return null;
    return normalizeImportResult(JSON.parse(await readFile(file, "utf8")));
  } catch { return null; }
}

/** Atomic write of the last outcome (private folder, `0600`). */
export async function writeLastImportResult(dataDir, result) {
  const value = normalizeImportResult(result);
  if (!value) throw new TypeError("Invalid local backup import result");
  const { dir, lastResult } = localBackupImportPaths(dataDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await saveJson(lastResult, value);
  return value;
}

export async function removeLastImportResult(dataDir) {
  await rm(localBackupImportPaths(dataDir).lastResult, { force: true });
}

/** The `extra` of a swap journal written by the import manager. */
function journalBackup(journal) {
  const extra = isRecord(journal?.extra) ? journal.extra : {};
  return {
    backupId: extra.backupId ?? null,
    backup: isRecord(extra.backup) ? extra.backup : null,
    settingsChosen: Array.isArray(extra.settingsGroups) && extra.settingsGroups.length > 0,
  };
}

/** The outcome a crash recovery records: the settings were never applied. */
export function crashResult(journal, outcome, now = Date.now, previousArchive = null) {
  const info = journalBackup(journal);
  return {
    version: 1,
    importId: journal.id,
    backupId: info.backupId,
    outcome,
    recoveredAfterCrash: true,
    completedAt: new Date(now()).toISOString(),
    archiveGeneration: outcome === "committed" ? journal.archiveGeneration : null,
    backup: info.backup,
    settings: info.settingsChosen ? { applied: [], skipped: [{ group: "*", reason: "interrupted" }], shadowed: [] } : null,
    previousArchive,
  };
}

export async function recoverLocalBackupImport({ dataDir, onRename, onJournalSave, onDurability, now = Date.now } = {}) {
  const root = path.resolve(dataDir);
  const { dir, journal } = localBackupImportPaths(root);
  const info = await lstat(journal).catch((error) => (error.code === "ENOENT" || error.code === "ENOTDIR" ? null : Promise.reject(error)));
  if (!info) return { recovered: false };
  return withArchiveMaintenance(root, () => recoverArchiveSwap({
    root, controlDir: dir, kind: LOCAL_BACKUP_KIND, onRename, onJournalSave, onDurability,
    onCommitted: async (j) => {
      const previousArchive = await keepPreviousArchive({ root, journal: j, onRename, onDurability });
      return writeLastImportResult(root, crashResult(j, "committed", now, previousArchive));
    },
    onRolledBack: (j) => writeLastImportResult(root, crashResult(j, "rolled_back", now)),
  }), { recovery: true });
}
