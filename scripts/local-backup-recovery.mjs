import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { withArchiveMaintenance } from "./archive-coordinator.mjs";
import { recoverArchiveSwap, saveJson } from "./archive-transaction.mjs";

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
 *   one, the transaction is cleaned;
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
export function crashResult(journal, outcome, now = Date.now) {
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
  };
}

export async function recoverLocalBackupImport({ dataDir, onRename, onJournalSave, onDurability, now = Date.now } = {}) {
  const root = path.resolve(dataDir);
  const { dir, journal } = localBackupImportPaths(root);
  const info = await lstat(journal).catch((error) => (error.code === "ENOENT" || error.code === "ENOTDIR" ? null : Promise.reject(error)));
  if (!info) return { recovered: false };
  return withArchiveMaintenance(root, () => recoverArchiveSwap({
    root, controlDir: dir, kind: LOCAL_BACKUP_KIND, onRename, onJournalSave, onDurability,
    onCommitted: (j) => writeLastImportResult(root, crashResult(j, "committed", now)),
    onRolledBack: (j) => writeLastImportResult(root, crashResult(j, "rolled_back", now)),
  }), { recovery: true });
}
