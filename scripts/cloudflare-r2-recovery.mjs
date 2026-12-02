import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { withArchiveMaintenance } from "./archive-coordinator.mjs";
import { recoverArchiveSwap, saveJson } from "./archive-transaction.mjs";

/**
 * Startup recovery of an interrupted Cloudflare R2 restore, and the
 * persisted restore consent (`restore/intent.json`).
 *
 * The recovery needs no running worker: everything it decides is in the
 * journal and in `.cloudflare-r2/sync-state.json`, so the CLI (bulk import,
 * import-data) and a server whose R2 plugin has not started yet recover the
 * same way, before any writer:
 * - journal "committed": finish (the sync state already adopted the restored
 *   snapshot before the marker; clear the restore fence, drop the intent);
 * - any other phase: verified rollback, then the sync state goes back to its
 *   pre-swap copy (paused). The intent stays: the UI offers to resume;
 * - a rollback that cannot be proven throws: maintenance stays closed and
 *   the journal is kept as evidence.
 */
export const R2_RESTORE_CONTROL_DIR = path.join(".cloudflare-r2", "restore");
export const R2_RESTORE_KIND = "cloudflare-r2";

export function restorePaths(dataDir) {
  const dir = path.join(path.resolve(dataDir), R2_RESTORE_CONTROL_DIR);
  return { dir, journal: path.join(dir, "restore-journal.json"), intent: path.join(dir, "intent.json") };
}

function validIntent(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && value.version === 1
    && /^[0-9a-f-]{36}$/i.test(value.transactionId || "") && /^[a-f0-9]{64}$/.test(value.targetFingerprint || "")
    && typeof value.headEtag === "string" && value.headEtag.length <= 128 && /^[a-f0-9]{64}$/.test(value.manifestSha256 || "")
    && typeof value.snapshotId === "string" && ["activation", "restore"].includes(value.kind);
}

export async function readRestoreIntent(dataDir) {
  let text;
  try { text = await readFile(restorePaths(dataDir).intent, "utf8"); }
  catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; }
  const value = JSON.parse(text);
  if (!validIntent(value)) throw Object.assign(new Error("Invalid R2 restore intent"), { code: "sync_state_invalid" });
  return value;
}

export async function writeRestoreIntent(dataDir, intent) {
  if (!validIntent(intent)) throw new TypeError("Invalid R2 restore intent");
  const { dir, intent: file } = restorePaths(dataDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await saveJson(file, intent);
}

export async function removeRestoreIntent(dataDir) {
  await rm(restorePaths(dataDir).intent, { force: true });
}

export async function recoverR2Restore({ dataDir, onRename, onJournalSave, onDurability } = {}) {
  const root = path.resolve(dataDir);
  const { dir, journal } = restorePaths(root);
  const info = await lstat(journal).catch((error) => (error.code === "ENOENT" || error.code === "ENOTDIR" ? null : Promise.reject(error)));
  if (!info) return { recovered: false };
  // Imported lazily: the sync module imports the coordinator, which imports this file's loader.
  const { finalizeRestore, revertRestore } = await import("./cloudflare-r2-archive.mjs");
  return withArchiveMaintenance(root, () => recoverArchiveSwap({
    root, controlDir: dir, kind: R2_RESTORE_KIND, onRename, onJournalSave, onDurability,
    onCommitted: (j) => finalizeRestore(root, j.id),
    onRolledBack: (j) => revertRestore(root, j.id, path.join(dir, j.id)),
  }), { recovery: true });
}
