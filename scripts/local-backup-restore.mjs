import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, rename, rm, statfs as fsStatfs } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { groupOfKey } from "../shared/portable-settings.mjs";
import {
  ArchiveMaintenanceError, archiveMaintenanceStatus, ensureArchiveRecovered, processAlive, withArchiveMaintenance,
} from "./archive-coordinator.mjs";
import { buildArchiveInventory, validateArchive } from "./archive-store.mjs";
import { inventoryFingerprint, runArchiveSwap, syncDirectory } from "./archive-transaction.mjs";
import { contentFingerprint } from "./cloudflare-r2-layout.mjs";
import { readRestoreIntent } from "./cloudflare-r2-recovery.mjs";
import { isSemanticallyEmpty, readGoogleDriveSyncMode } from "./google-drive-sync.mjs";
import { toLocalBackupError } from "./local-backup-export.mjs";
import { LocalBackupError, MANIFEST_ENTRY, MAX_BACKUP_BYTES, PLACEHOLDER_SHA256 } from "./local-backup-format.mjs";
import {
  applySettingsToEnvFile, assertImportSpace, backupSettingsGroups, extractBackup, inspectBackup, inspectStagedBackup, parseSettingsGroups, readBackupSettings,
} from "./local-backup-import.mjs";
import {
  LAST_RESULT_FILE, LOCAL_BACKUP_CONTROL_DIR, LOCAL_BACKUP_KIND, freePreviousArchiveName, keepPreviousArchive, localBackupImportPaths, readLastImportResult,
  removeLastImportResult, writeLastImportResult,
} from "./local-backup-recovery.mjs";
import { openBackupZip } from "./local-backup-zip.mjs";

export { LOCAL_BACKUP_CONTROL_DIR, LOCAL_BACKUP_KIND };

/**
 * The web import of a local backup (docs/local-backup-feature-06.md): it
 * replaces the archive while the server runs, so every step below follows
 * the plan's data safety rules.
 *
 * 1. `receiveUpload` streams the zip to `.local-backup/import/<importId>/upload.zip`
 *    (one import at a time, `Content-Length` required, disk space checked for
 *    2× the upload), then in the background: `extractBackup` into
 *    `<importId>/incoming` (verified entry by entry), `inspectBackup` for the
 *    metadata, a copy of `backup.json` and `settings/*` into `<importId>/meta`
 *    (checked against the manifest), and only then the zip is deleted and the
 *    preview computed (stage `ready`).
 * 2. The preview hands out a single-use `actionToken` (10 minutes) bound to
 *    the import, to the full-hash fingerprint of the local archive and to the
 *    fingerprint of the staging.
 * 3. `confirm` checks the token and the preconditions (no maintenance, no
 *    pending R2 restore, no Drive sync (read from its state on disk and
 *    refused when unreadable), no review jobs, not managed, space for the
 *    rollback copy), requires `replaceConfirmed` over a populated archive,
 *    reads the settings (the passphrase is verified here, before anything
 *    changes), then runs in the background: the R2 sync paused with
 *    `pausedReason: "local_import"` persisted → `withArchiveMaintenance` →
 *    the preconditions again (a job created after the confirmation fails the
 *    import) → `runArchiveSwap` (journal under `.local-backup/import`) → the
 *    previous archive kept → the outcome in `last-result.json` → the chosen
 *    settings written to `.env` → `onEnvSaved`. Over a populated archive the
 *    journal carries the name chosen beforehand for the previous archive
 *    (`extra.keepPrevious`): right after the commit the swap's verified
 *    rollback copy is renamed to `<data>.before-import-<timestamp>` (or to
 *    `<data>/.local-backup/<name>` when that fails), in process or by the crash
 *    recovery, instead of being deleted with the transaction.
 * 4. A swap is never aborted: shutdown stops uploads and extraction only;
 *    `settled()` waits for a running swap. A killed process is recovered by
 *    `recoverLocalBackupImport` (the coordinator's default recovery).
 *    A verified preview outlives the server: `<importId>/staging.json`
 *    records the owner pid and, once `ready`, the backup id and the two
 *    staging fingerprints (never a value, a secret or the token). `stop()`
 *    releases a recorded `ready` staging instead of deleting it, and the next
 *    manager adopts it at its first request (the metadata verified again from
 *    `meta/`, the local archive read again, a new token). A staging not
 *    confirmed within 24 hours is removed at the next start.
 * 5. After a commit, and after a crash either way, the R2 sync stays paused
 *    (`local_import`): the user picks the copy to keep in its activation
 *    preview. After an error before the swap or an in-process rollback it
 *    goes back to its previous mode.
 * 6. A swap that wrote its journal and could not be closed verifiably leaves
 *    the stage `recovery_required`, with the journal and the transaction
 *    folder as evidence. The journal on disk is the only truth: once it is
 *    gone, whoever resolved it (`recover()`, the "riprova il ripristino" of
 *    the card, any writer's recovery, a restart), the import is let go at the
 *    next request and the status shows the outcome the recovery recorded.
 *    `recover()` runs the recovery a restart runs (`ensureArchiveRecovered`).
 *    A coordination error before the journal moved nothing: a plain failure.
 *
 * Every error is a `LocalBackupError`: messages come from the code table,
 * details carry only paths, key names, reason codes and numbers. Passphrases
 * and secret values stay in memory for the duration of one confirmation and
 * are never logged, returned or written anywhere but `.env`.
 */

const TOKEN_TTL_MS = 10 * 60_000;
const MAINTENANCE_DRAIN_MS = 60_000;
const ACTIVE_STAGES = Object.freeze(["uploading", "extracting", "verifying", "swapping", "applying_settings"]);
const CANCELLABLE_STAGES = Object.freeze(["uploading", "extracting", "verifying", "ready"]);
/** Errors after which the verified staging is kept and a new preview is offered. */
const RETRY_IN_PLACE = Object.freeze([
  "local_changed_after_preview", "import_jobs_pending", "drive_sync_active", "drive_sync_unreadable", "sync_restore_pending",
  "archive_maintenance", "insufficient_space", "managed_by_desktop",
]);
/** Fingerprint that never matches: a local archive that could not be read at preview time. */
const UNREADABLE_LOCAL = "unreadable-local-archive";

/** The record of a staging, next to `incoming/` and `meta/`. */
const STAGING_RECORD = "staging.json";
const STAGING_RECORD_VERSION = 1;
const MAX_STAGING_RECORD_BYTES = 16 * 1024;
/** A staging not confirmed within this time is removed at the next start. */
const STAGING_KEEP_MS = 24 * 60 * 60_000;
/** What an adoptable staging may hold: anything else (`rollback/`, `upload.zip`…) means a step was interrupted. */
const STAGING_ENTRIES = Object.freeze(["incoming", "meta", STAGING_RECORD]);
const STRAY_RECORD = /^staging\.json\.[0-9a-f-]{36}\.tmp$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** File system errors that an antivirus or an indexer can cause for a moment (Windows): retried, never final. */
const TRANSIENT_FS = new Set(["EBUSY", "EPERM", "EACCES", "EMFILE", "ENFILE", "EAGAIN"]);
const RECORD_RENAME_ATTEMPTS = 5;
const RECORD_RENAME_DELAY_MS = 50;

/**
 * Imports in flight in this process (staging folders), shared by every
 * manager. It lives on `globalThis` because Vite bundles the config with
 * these scripts inlined and evaluates them again at every restart: module
 * state does not outlive a restart, and the new manager's `init()` runs
 * before the old server is closed.
 */
const inFlight = (globalThis[Symbol.for("wardrobe.local-backup.import.in-flight")] ??= new Set());

async function lstatOrNull(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** An error (or one of its causes) that a later attempt may not meet. */
function transientFsError(error) {
  for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth += 1) {
    if (TRANSIENT_FS.has(current.code)) return true;
  }
  return false;
}

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const hasExactKeys = (value, keys) => isPlainObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isoDate = (value) => typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));

/** `<importId>/staging.json`: `{ version, importId, pid, createdAt, ready: null | { preparedAt, backupId, stagedFingerprint, incomingContent } }`. */
function validStagingRecord(value, importId) {
  if (!hasExactKeys(value, ["version", "importId", "pid", "createdAt", "ready"])) return false;
  if (value.version !== STAGING_RECORD_VERSION || value.importId !== importId || !UUID.test(importId)) return false;
  if (!Number.isSafeInteger(value.pid) || value.pid < 1 || !isoDate(value.createdAt)) return false;
  if (value.ready === null) return true;
  const ready = value.ready;
  return hasExactKeys(ready, ["preparedAt", "backupId", "stagedFingerprint", "incomingContent"])
    && isoDate(ready.preparedAt) && typeof ready.backupId === "string" && ready.backupId.length > 0 && ready.backupId.length <= 200
    && HEX64.test(ready.stagedFingerprint) && HEX64.test(ready.incomingContent);
}

/** The preview's `backup` and `settingsSummary` from an inspection summary (`inspectBackup` or `inspectStagedBackup`). */
function previewFields(summary) {
  return {
    backup: {
      backupId: summary.backup.backupId, createdAt: summary.backup.createdAt, appVersion: summary.backup.appVersion, source: summary.backup.source,
      files: summary.archive.files, bytes: summary.archive.bytes, archiveGeneration: summary.archive.archiveGeneration, aiMode: summary.archive.aiMode,
    },
    settingsSummary: summary.settings
      ? { config: { ...summary.settings.config }, secretNames: [...summary.settings.secretNames], invalid: summary.settings.invalid.map(({ key, reason }) => ({ key, reason })) }
      : null,
  };
}

/** `{ files, bytes }` of an archive from one enumeration with `stat` only. */
async function archiveSize(dataDir) {
  const hashCache = { get: (_relative, info) => ({ size: info.size, sha256: PLACEHOLDER_SHA256 }), set() {} };
  const inventory = await buildArchiveInventory(dataDir, { hashCache, hashFile: () => { throw new Error("unexpected read"); } });
  return { files: inventory.files.length, bytes: inventory.files.reduce((total, file) => total + file.size, 0) };
}

/** Maps the swap's own errors onto the local backup codes. */
export function toImportError(error) {
  if (error instanceof LocalBackupError) return error;
  if (error instanceof ArchiveMaintenanceError) return toLocalBackupError(error);
  if (error?.code === "local_changed_after_preview" || error?.code === "snapshot_changed") return new LocalBackupError("local_changed_after_preview", {}, { cause: error });
  if (error?.code === "archive_invalid") return new LocalBackupError("backup_invalid", { errors: ["The imported archive did not validate; nothing was changed."] }, { cause: error });
  if (error?.code === "ECONNRESET" || error?.code === "ERR_STREAM_PREMATURE_CLOSE" || error?.name === "AbortError") return new LocalBackupError("cancelled", {}, { cause: error });
  return toLocalBackupError(error);
}

/** `{ code, message, retryable, …safe details }` for the status. */
function presentError(error) {
  const safe = toImportError(error);
  const body = { code: safe.code, message: safe.message, retryable: safe.retryable };
  for (const key of ["errors", "paths", "invalid", "requiredBytes", "availableBytes"]) {
    if (safe.details?.[key] !== undefined) body[key] = safe.details[key];
  }
  return body;
}

/**
 * Options:
 * - `dataDir`: the archive root; `root`: the project root whose `.env` the
 *   settings are written to;
 * - `sync`: `{ r2Worker, r2Manager, driveService }` accessors (each may be
 *   missing or return null). Whether the Drive sync is on is read from
 *   `<dataDir>/.google-drive/sync-state.json` (`readGoogleDriveSyncMode`),
 *   not taken from a worker;
 * - `env`: the environment that may shadow `.env` values (`process.env`);
 * - `onEnvSaved({ envPath, content, removed })`: the standalone server's
 *   in-place reload (Vite restarts itself on the `.env` write instead);
 * - `managed()`: true in the desktop app (every import is refused);
 * - `swapHooks`: `onRename` / `onJournalSave` / `onDurability` passed to
 *   `runArchiveSwap` (crash and shutdown tests);
 * - tests: `now`, `statfs`, `testHooks.beforeMaintenance()` (between the
 *   confirmation and the maintenance), `testHooks.beforeAdoptionPreview()`
 *   (before an adopted staging reads the local archive), `log`.
 */
export function createLocalBackupImportManager({
  dataDir, sync = {}, root = process.cwd(), env = process.env, onEnvSaved = null, managed = () => false,
  now = Date.now, swapHooks = {}, statfs = fsStatfs, testHooks = {}, log = (line) => console.warn(line),
} = {}) {
  if (!dataDir) throw new TypeError("dataDir is required");
  const archiveRoot = path.resolve(dataDir);
  const projectRoot = path.resolve(root);
  const paths = localBackupImportPaths(archiveRoot);
  /** The import of this manager: see `present()` for the public part. */
  let current = null;
  let confirming = false;
  let stopping = false;
  /** The adoption of a staging left by a previous manager, while its quick checks run. */
  let adopting = null;
  /** The recovery `recover()` runs (one at a time). */
  let recovering = null;

  const call = async (fn, fallback = null) => {
    try { return typeof fn === "function" ? await fn() : fallback; } catch { return fallback; }
  };

  // ------------------------------------------------------------ environment

  /**
   * `driveSync` is `"on"`, `"off"` or `"unreadable"`: the Drive sync state of
   * this archive read from disk, failing closed. An unreadable state refuses
   * the import (rule 3) and counts as linked, so the `google-drive` settings
   * group is not written.
   */
  async function syncState() {
    const r2 = await call(() => sync.r2Worker?.()) || null;
    const service = await call(() => sync.driveService?.()) || null;
    const [r2Status, driveSync, driveAuth] = await Promise.all([
      r2 ? call(() => r2.getSafeStatus()) : null,
      readGoogleDriveSyncMode(archiveRoot).catch(() => "unreadable"),
      service ? call(() => service.getStatus()) : null,
    ]);
    return {
      r2Enabled: Boolean(r2Status?.enabled),
      driveSync,
      driveEnabled: driveSync === "on",
      driveLinked: driveSync !== "off" || ["connected", "reconnect_required", "target_changed"].includes(driveAuth?.state),
    };
  }

  /** An R2 restore that runs or can be resumed (its consent is on disk). */
  async function r2RestorePending() {
    try { if (await readRestoreIntent(archiveRoot)) return true; }
    catch { return true; }
    const manager = await call(() => sync.r2Manager?.());
    if (!manager) return false;
    const status = await call(() => manager.status());
    return Boolean(status && ["downloading", "verifying", "swapping", "interrupted"].includes(status.stage));
  }

  /** Review jobs of the garment import (`<dataDir>/jobs/<id>/`). */
  async function pendingJobs() {
    let entries;
    try { entries = await readdir(path.join(archiveRoot, "jobs"), { withFileTypes: true }); }
    catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return 0; throw error; }
    return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).length;
  }

  async function journalExists() {
    return Boolean(await lstatOrNull(paths.journal));
  }

  /**
   * The preconditions of rule 3, checked at the confirmation and again inside
   * the maintenance (where the maintenance check is ours and is skipped).
   */
  async function assertPreconditions({ inMaintenance = false } = {}) {
    if (managed()) throw new LocalBackupError("managed_by_desktop");
    if (!inMaintenance) {
      const maintenance = await archiveMaintenanceStatus(archiveRoot);
      if (maintenance.error) throw new LocalBackupError("recovery_required");
      if (maintenance.active) throw new LocalBackupError("archive_maintenance");
    }
    if (await r2RestorePending()) throw new LocalBackupError("sync_restore_pending");
    const { driveSync } = await syncState();
    if (driveSync === "on") throw new LocalBackupError("drive_sync_active");
    if (driveSync === "unreadable") throw new LocalBackupError("drive_sync_unreadable");
    if (await pendingJobs()) throw new LocalBackupError("import_jobs_pending");
    // The rollback copy of the local archive is the swap's first step.
    const local = await archiveSize(archiveRoot).catch(() => ({ bytes: 0 }));
    await assertImportSpace({ directory: paths.dir, bytes: local.bytes, statfs });
  }

  // ------------------------------------------------------------ staging

  async function ensureControlDir() {
    for (const directory of [path.dirname(paths.dir), paths.dir]) {
      const info = await lstatOrNull(directory);
      if (info && (info.isSymbolicLink() || !info.isDirectory())) throw new LocalBackupError("internal_error", { reason: "private_directory_invalid" });
      if (!info) {
        try { await mkdir(directory, { recursive: true, mode: 0o700 }); }
        catch (error) { if (error.code !== "EEXIST") throw error; }
      }
    }
  }

  const transactionDir = (importId) => path.join(paths.dir, importId);
  const incomingDir = (importId) => path.join(transactionDir(importId), "incoming");
  const metaDir = (importId) => path.join(transactionDir(importId), "meta");

  function begin(importId, { createdAt = new Date(now()).toISOString() } = {}) {
    const entry = {
      importId, stage: "uploading", transfer: null, error: null, result: null,
      controller: new AbortController(), promise: null,
      manifest: null, backup: null, settingsSummary: null, stagedFingerprint: null,
      local: null, token: null, preview: null, cancelled: false,
      // `staging.json`: `persisted` once it describes this staging as written.
      createdAt, readyRecord: null, persisted: false, adopted: false,
      // `recovery_required` only: puts the R2 sync back in its mode when no recovery was needed after all.
      resumeSync: null,
    };
    current = entry;
    inFlight.add(transactionDir(importId));
    return entry;
  }

  const removeTree = (directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});

  async function discard(entry) {
    await removeTree(transactionDir(entry.importId));
    inFlight.delete(transactionDir(entry.importId));
  }

  /** An import of this data folder held by any manager of this process. */
  const importInFlight = () => [...inFlight].some((directory) => path.dirname(directory) === paths.dir);

  /** Lets go of a staging without deleting it: the next manager may adopt it. */
  function release(entry) {
    inFlight.delete(transactionDir(entry.importId));
    if (current === entry) current = null;
  }

  /**
   * Writes `staging.json` (temporary file, fsync, rename retried while an
   * antivirus holds the file, fsync of the folder). Best effort: false when
   * it failed, and the staging is then dropped at shutdown as before.
   */
  async function writeStagingRecord(importId, { createdAt, ready }) {
    const file = path.join(transactionDir(importId), STAGING_RECORD);
    const tmp = `${file}.${randomUUID()}.tmp`;
    const record = { version: STAGING_RECORD_VERSION, importId, pid: process.pid, createdAt, ready };
    try {
      const handle = await open(tmp, "wx", 0o600);
      try { await handle.writeFile(`${JSON.stringify(record)}\n`); await handle.sync(); } finally { await handle.close(); }
      for (let attempt = 1; ; attempt += 1) {
        try { await rename(tmp, file); break; }
        catch (error) {
          if (attempt >= RECORD_RENAME_ATTEMPTS || !TRANSIENT_FS.has(error.code)) throw error;
          await delay(RECORD_RENAME_DELAY_MS);
        }
      }
      await syncDirectory(path.dirname(file));
      return true;
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      log(`[local-backup] import preview record failed: ${error?.code || error?.name || "error"}`);
      return false;
    }
  }

  async function persistEntry(entry) {
    entry.persisted = await writeStagingRecord(entry.importId, { createdAt: entry.createdAt, ready: entry.readyRecord });
  }

  /** The valid `staging.json` of a staging folder, or null. Throws only a read error. */
  async function readStagingRecord(directory) {
    const file = path.join(directory, STAGING_RECORD);
    const info = await lstatOrNull(file);
    if (!info || info.isSymbolicLink() || !info.isFile() || info.size < 1 || info.size > MAX_STAGING_RECORD_BYTES) return null;
    let value;
    try { value = JSON.parse(await readFile(file, "utf8")); }
    catch (error) { if (error instanceof SyntaxError || error.code === "ENOENT") return null; throw error; }
    return validStagingRecord(value, path.basename(directory)) ? value : null;
  }

  /** True once the record is older than `STAGING_KEEP_MS` (from its preview, or from its creation before one). */
  function stagingExpired(record) {
    return now() - Date.parse(record.ready?.preparedAt ?? record.createdAt) > STAGING_KEEP_MS;
  }

  /**
   * What may be done with one entry of `.local-backup/import/`:
   * - `busy`: an import of this process holds it (any manager);
   * - `foreign`: a live server of another process owns it (until it expires);
   * - `adoptable`: a verified preview nobody holds, with `strays` (temporary
   *   record files to remove);
   * - `stale`: anything else, to remove;
   * - `unsure`: it could not be read now (kept, judged again later).
   */
  async function judgeStaging(name) {
    const directory = path.join(paths.dir, name);
    if (inFlight.has(directory)) return { name, directory, kind: "busy" };
    try {
      const info = await lstatOrNull(directory);
      if (!info) return { name, directory, kind: "gone" };
      if (info.isSymbolicLink() || !info.isDirectory()) return { name, directory, kind: "stale" };
      const record = await readStagingRecord(directory);
      if (!record || stagingExpired(record)) return { name, directory, kind: "stale" };
      if (record.pid !== process.pid && processAlive(record.pid)) return { name, directory, kind: "foreign" };
      if (!record.ready) return { name, directory, kind: "stale" };
      const strays = [];
      for (const child of await readdir(directory, { withFileTypes: true })) {
        if (STRAY_RECORD.test(child.name)) strays.push(child.name);
        else if (!STAGING_ENTRIES.includes(child.name)) return { name, directory, kind: "stale" };
        else if (child.name !== STAGING_RECORD && !child.isDirectory()) return { name, directory, kind: "stale" };
      }
      for (const folder of ["incoming", "meta"]) {
        const child = await lstatOrNull(path.join(directory, folder));
        if (!child || child.isSymbolicLink() || !child.isDirectory()) return { name, directory, kind: "stale" };
      }
      return { name, directory, kind: "adoptable", record, strays };
    } catch {
      return { name, directory, kind: "unsure" };
    }
  }

  async function scanStagings() {
    let names;
    try { names = await readdir(paths.dir); }
    catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return []; throw error; }
    const out = [];
    for (const name of names) {
      if (name === LAST_RESULT_FILE) continue;
      out.push(await judgeStaging(name));
    }
    return out;
  }

  async function removeStrays(staging) {
    for (const name of staging.strays) await rm(path.join(staging.directory, name), { force: true }).catch(() => {});
  }

  /** `backup.json` and the settings halves, verified, kept after the zip is deleted. */
  async function copyMeta(zipFile, destination, manifest) {
    const zip = await openBackupZip(zipFile);
    try {
      await zip.extractTo(MANIFEST_ENTRY, path.join(destination, MANIFEST_ENTRY), { size: zip.entries.get(MANIFEST_ENTRY)?.size });
      for (const half of [manifest.settings?.config, manifest.settings?.secrets]) {
        if (half) await zip.extractTo(half.path, path.join(destination, ...half.path.split("/")), { size: half.size, sha256: half.sha256 });
      }
    } finally { await zip.close(); }
    // The folder must read back as the same backup (sizes and hashes against the manifest).
    const check = await readBackupSettings({ from: destination, includeSecrets: false });
    if (check.manifest.backupId !== manifest.backupId) throw new LocalBackupError("backup_invalid", { errors: ["The backup metadata changed while it was copied"] });
  }

  async function readLocal() {
    try {
      const inventory = await buildArchiveInventory(archiveRoot);
      const valid = (await validateArchive(archiveRoot, inventory)).valid;
      const populated = !(await isSemanticallyEmpty(inventory, archiveRoot));
      return {
        valid, populated, files: inventory.files.length, bytes: inventory.files.reduce((total, file) => total + file.size, 0),
        fingerprint: inventoryFingerprint(inventory), content: contentFingerprint(inventory),
      };
    } catch {
      return { valid: false, populated: true, files: 0, bytes: 0, fingerprint: null, content: null };
    }
  }

  function decide(local, incomingContent) {
    if (!local.valid) return "local_invalid";
    if (!local.populated) return "to_empty";
    if (local.content === incomingContent) return "equivalent";
    return "different";
  }

  /** The settings groups of the backup with what blocks each one now. */
  function settingsGroups(entry, state) {
    const summary = entry.settingsSummary;
    if (!summary) return [];
    const configKeys = Object.keys(summary.config);
    return backupSettingsGroups(entry.manifest).map((id) => {
      const invalid = summary.invalid.some((item) => groupOfKey(item.key) === id)
        || configKeys.some((key) => groupOfKey(key) === id && summary.config[key].includes("$"));
      const blockedReason = invalid ? "invalid"
        : id === "cloudflare-r2" && state.r2Enabled ? "r2_sync_active"
          : id === "google-drive" && state.driveLinked ? "drive_linked"
            : null;
      return {
        id,
        available: !blockedReason,
        blockedReason,
        config: Object.fromEntries(configKeys.filter((key) => groupOfKey(key) === id).map((key) => [key, summary.config[key]])),
        secretNames: summary.secretNames.filter((name) => groupOfKey(name) === id),
      };
    });
  }

  /** What may change while the preview is open: sync, jobs, blockers, group availability. */
  async function liveParts(entry) {
    const [state, jobsPending, restorePending, maintenance] = await Promise.all([
      syncState(), pendingJobs().catch(() => 0), r2RestorePending(), archiveMaintenanceStatus(archiveRoot),
    ]);
    const blockers = [];
    if (maintenance.active) blockers.push(maintenance.error ? "recovery_required" : "archive_maintenance");
    if (restorePending) blockers.push("sync_restore_pending");
    if (state.driveSync === "on") blockers.push("drive_sync_active");
    if (state.driveSync === "unreadable") blockers.push("drive_sync_unreadable");
    if (jobsPending) blockers.push("import_jobs_pending");
    return { state, jobsPending, blockers, groups: settingsGroups(entry, state) };
  }

  /** A new preview and token for a verified staging (stage `ready`). */
  async function refreshPreview(entry) {
    applyPreview(entry, await readLocal());
  }

  function applyPreview(entry, local) {
    entry.local = local;
    entry.token = {
      value: randomUUID(), expiresAt: now() + TOKEN_TTL_MS,
      localFingerprint: local.fingerprint, stagedFingerprint: entry.stagedFingerprint,
    };
    entry.preview = {
      decision: decide(local, entry.incomingContent),
      local: { valid: local.valid, populated: local.populated, files: local.files, bytes: local.bytes },
    };
    entry.stage = "ready";
    entry.transfer = null;
  }

  async function prepare(entry) {
    const { signal } = entry.controller;
    const zipFile = path.join(transactionDir(entry.importId), "upload.zip");
    try {
      const extracted = await extractBackup({
        from: zipFile,
        targetDir: incomingDir(entry.importId),
        signal,
        onProgress: (progress) => {
          if (current !== entry) return;
          entry.stage = progress.phase;
          entry.transfer = { phase: progress.phase, files: progress.files, doneFiles: progress.doneFiles, bytes: progress.bytes, doneBytes: progress.doneBytes };
        },
      });
      entry.stage = "verifying";
      const summary = await inspectBackup({ from: zipFile });
      if (summary.backup.backupId !== extracted.manifest.backupId) throw new LocalBackupError("backup_invalid", { errors: ["The backup changed while it was read"] });
      await copyMeta(zipFile, metaDir(entry.importId), extracted.manifest);
      if (signal.aborted) throw new LocalBackupError("cancelled");
      // Only now: metadata and settings are safe in meta/.
      await rm(zipFile, { force: true });
      entry.manifest = extracted.manifest;
      Object.assign(entry, previewFields(summary));
      entry.stagedFingerprint = inventoryFingerprint(extracted.inventory);
      entry.incomingContent = contentFingerprint(extracted.inventory);
      if (signal.aborted) throw new LocalBackupError("cancelled");
      // The record lets the next manager adopt this preview after a restart.
      entry.readyRecord = {
        preparedAt: new Date(now()).toISOString(), backupId: entry.backup.backupId,
        stagedFingerprint: entry.stagedFingerprint, incomingContent: entry.incomingContent,
      };
      await persistEntry(entry);
      if (signal.aborted) throw new LocalBackupError("cancelled");
      await refreshPreview(entry);
    } catch (error) {
      await discard(entry);
      if (entry.cancelled || stopping || signal.aborted) {
        if (current === entry) current = null;
        return;
      }
      entry.stage = "failed";
      entry.transfer = null;
      entry.error = presentError(error);
      logFailure("preparation", error);
    }
  }

  function logFailure(step, error) {
    const safe = toImportError(error);
    if (safe.code === "internal_error") log(`[local-backup] import ${step} failed: ${safe.details?.reason || safe.cause?.code || safe.cause?.name || "error"}`);
  }

  // ------------------------------------------------------------ upload

  /**
   * Streams the request body (the zip) to the private staging. Resolves
   * `{ importId, stage }` once the body is on disk; extraction and
   * verification continue in the background.
   */
  async function receiveUpload(req, { contentLength } = {}) {
    if (managed()) throw new LocalBackupError("managed_by_desktop");
    if (stopping) throw new LocalBackupError("cancelled");
    if (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > MAX_BACKUP_BYTES) throw new LocalBackupError("invalid_request", { reason: "content_length_required" });
    if (current?.stage === "recovery_required") await settleRecovered();
    if (current?.stage === "recovery_required") throw new LocalBackupError("recovery_required");
    // A preview kept from before a restart is the import in progress.
    await ensureAdopted();
    if (stopping) throw new LocalBackupError("cancelled");
    if (confirming || (current && (ACTIVE_STAGES.includes(current.stage) || current.stage === "ready"))) throw new LocalBackupError("import_running");
    if (importInFlight()) throw new LocalBackupError("import_running");
    if (await journalExists()) throw new LocalBackupError("recovery_required");
    // The zip and its extraction live side by side until the zip is deleted.
    await assertImportSpace({ directory: paths.dir, bytes: 2 * contentLength, statfs });
    await ensureControlDir();
    const importId = randomUUID();
    const entry = begin(importId);
    entry.transfer = { phase: "uploading", files: 1, doneFiles: 0, bytes: contentLength, doneBytes: 0 };
    const directory = transactionDir(importId);
    const part = path.join(directory, "upload.zip.part");
    let finish;
    entry.promise = new Promise((resolve) => { finish = resolve; });
    try {
      await mkdir(directory, { mode: 0o700 });
      await persistEntry(entry);
      let received = 0;
      const counter = new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length;
          if (received > contentLength) { callback(new LocalBackupError("invalid_request", { reason: "upload_too_large" })); return; }
          entry.transfer.doneBytes = received;
          callback(null, chunk);
        },
      });
      await pipeline(req, counter, createWriteStream(part, { flags: "wx", mode: 0o600 }), { signal: entry.controller.signal });
      if (received !== contentLength) throw new LocalBackupError("invalid_request", { reason: "upload_incomplete" });
      await rename(part, path.join(directory, "upload.zip"));
      if (entry.controller.signal.aborted) throw new LocalBackupError("cancelled");
    } catch (error) {
      await discard(entry);
      if (current === entry) current = null;
      finish();
      throw entry.controller.signal.aborted ? new LocalBackupError("cancelled") : toImportError(error);
    }
    entry.stage = "extracting";
    entry.transfer = { phase: "extracting", files: 0, doneFiles: 0, bytes: 0, doneBytes: 0 };
    entry.promise = prepare(entry).finally(finish);
    return { importId, stage: entry.stage };
  }

  // ------------------------------------------------------------ confirmation

  function validToken(entry, token) {
    return Boolean(entry.token) && typeof token === "string" && token === entry.token.value && entry.token.expiresAt > now();
  }

  /**
   * `{ importId, actionToken, replaceConfirmed, settings: { groups, passphrase } | null }`
   * → `{ status: "running", importId }` (the HTTP route answers 202).
   */
  async function confirm({ importId, actionToken, replaceConfirmed = false, settings = null } = {}) {
    await ensureAdopted();
    const entry = current;
    if (!entry || entry.importId !== importId) throw new LocalBackupError("sync_conflict");
    // An adopted preview gets a new token: one from before the restart never matches.
    if (entry.adopted && entry.stage === "verifying") throw new LocalBackupError("sync_conflict");
    if (confirming || ACTIVE_STAGES.includes(entry.stage)) throw new LocalBackupError("import_running");
    if (entry.stage !== "ready") throw new LocalBackupError("sync_conflict");
    // A cancel or a shutdown that already started is deleting this staging.
    const withdrawn = () => stopping || entry.cancelled || current !== entry;
    if (withdrawn()) throw new LocalBackupError("sync_conflict");
    confirming = true;
    try {
      if (!validToken(entry, actionToken)) {
        // Expired or not this preview's: a new preview replaces it.
        await refreshPreview(entry);
        throw new LocalBackupError("sync_conflict");
      }
      entry.error = null;
      if (entry.preview.local.populated && replaceConfirmed !== true) throw new LocalBackupError("invalid_request", { reason: "replace_not_confirmed" });
      await assertPreconditions();
      // Groups the backup carries. One blocked by a sync, or with an invalid
      // value, is reported as skipped after the import, with its reason.
      const groups = parseSettingsGroups(settings?.groups ?? []) ?? [];
      const present = backupSettingsGroups(entry.manifest);
      if (groups.some((group) => !present.includes(group))) throw new LocalBackupError("invalid_request", { reason: "settings_group_unavailable" });
      let values = null;
      if (groups.length) {
        const secretNames = entry.manifest.settings?.secrets?.names ?? [];
        const needSecrets = secretNames.some((name) => groups.includes(groupOfKey(name)));
        const passphrase = needSecrets && typeof settings?.passphrase === "string" ? settings.passphrase : null;
        // A wrong passphrase stops here, before anything changes.
        const read = await readBackupSettings({ from: metaDir(entry.importId), passphrase, includeSecrets: needSecrets });
        if (read.manifest.backupId !== entry.backup.backupId) throw new LocalBackupError("backup_invalid", { errors: ["The backup metadata changed after the preview"] });
        values = { config: read.config, secrets: read.secrets, invalid: read.invalid };
      }
      // `stop()` does not wait for a confirmation in progress: checked again
      // right before the job starts, with no await in between.
      if (withdrawn()) throw new LocalBackupError("sync_conflict");
      const token = entry.token;
      entry.token = null; // single use
      entry.stage = "swapping";
      entry.transfer = null;
      entry.promise = runImport(entry, { token, groups, values });
      return { status: "running", importId: entry.importId };
    } catch (error) {
      // The staging went away under the checks (cancel, shutdown): not an internal error.
      if (withdrawn()) throw new LocalBackupError("sync_conflict", {}, { cause: error });
      throw error;
    } finally {
      confirming = false;
    }
  }

  async function runImport(entry, { token, groups, values }) {
    const r2 = await call(() => sync.r2Worker?.()) || null;
    let previousMode = null;
    let paused = false;
    let committed = false;
    // Set when the swap starts writing its journal: from then on the archive may have moved.
    let journaled = false;
    let archiveGeneration = null;
    const backupInfo = { createdAt: entry.backup.createdAt, appVersion: entry.backup.appVersion, source: entry.backup.source, files: entry.backup.files, bytes: entry.backup.bytes };
    let previousArchive = null;
    const baseResult = () => ({
      version: 1, importId: entry.importId, backupId: entry.backup.backupId, outcome: "committed", recoveredAfterCrash: false,
      completedAt: new Date(now()).toISOString(), archiveGeneration, backup: backupInfo, previousArchive,
    });
    try {
      // The staging must still be exactly what the preview verified.
      const staged = await buildArchiveInventory(incomingDir(entry.importId));
      if (inventoryFingerprint(staged) !== token.stagedFingerprint) throw new LocalBackupError("backup_invalid", { errors: ["The extracted backup changed after the preview"] });
      // The archive the preview showed populated is kept after the commit
      // (the swap proves it is still that one). `false`: no usable name.
      const keepPrevious = entry.preview.local.populated ? (await freePreviousArchiveName(archiveRoot, new Date(now()))) || false : null;
      if (r2 && typeof r2.pauseForLocalImport === "function") {
        previousMode = await r2.pauseForLocalImport();
        paused = true;
      }
      await testHooks.beforeMaintenance?.();
      const state = await syncState();
      const blocked = new Map();
      if (state.r2Enabled) blocked.set("cloudflare-r2", "r2_sync_active");
      if (state.driveLinked) blocked.set("google-drive", "drive_linked");
      const swap = await withArchiveMaintenance(archiveRoot, async () => {
        // Rule 3: again, after the drain and before anything moves.
        await assertPreconditions({ inMaintenance: true });
        return runArchiveSwap({
          root: archiveRoot, controlDir: paths.dir, transactionId: entry.importId, incomingDir: incomingDir(entry.importId),
          expectedLocalFingerprint: token.localFingerprint || UNREADABLE_LOCAL, kind: LOCAL_BACKUP_KIND,
          extra: { backupId: entry.backup.backupId, backup: backupInfo, settingsGroups: groups, keepPrevious },
          hooks: {
            onRename: swapHooks.onRename,
            onJournalSave: async (label, journal) => {
              journaled = true;
              await swapHooks.onJournalSave?.(label, journal);
            },
            onDurability: swapHooks.onDurability,
            afterCommit: async ({ journal, archiveGeneration: generation }) => {
              committed = true;
              archiveGeneration = generation;
              // Before the cleanup, which would delete the rollback copy. Never throws.
              previousArchive = await keepPreviousArchive({ root: archiveRoot, journal, onRename: swapHooks.onRename, onDurability: swapHooks.onDurability });
              if (previousArchive && !previousArchive.kept) log(`[local-backup] previous archive not kept: ${previousArchive.reason}`);
              // Recorded before .env is touched: settings count as not applied until they are.
              const pending = groups.length ? { applied: [], skipped: groups.map((group) => ({ group, reason: blocked.get(group) || "interrupted" })), shadowed: [] } : null;
              try { await writeLastImportResult(archiveRoot, { ...baseResult(), settings: pending }); }
              catch (error) { logFailure("result", error); }
            },
          },
        });
      }, { waitMs: MAINTENANCE_DRAIN_MS });
      archiveGeneration = swap.archiveGeneration;
      inFlight.delete(transactionDir(entry.importId));

      // Settings: after the commit, never for a group whose sync is on.
      entry.stage = "applying_settings";
      let settings = null;
      let saved = null;
      if (groups.length) {
        const skipped = groups.filter((group) => blocked.has(group)).map((group) => ({ group, reason: blocked.get(group) }));
        const chosen = groups.filter((group) => !blocked.has(group));
        try {
          saved = await applySettingsToEnvFile({ root: projectRoot, settings: values, groups: chosen, env });
          settings = { applied: saved.applied, skipped: [...skipped, ...saved.skipped], shadowed: saved.shadowed };
        } catch (error) {
          logFailure("settings", error);
          settings = { applied: [], skipped: [...skipped, ...chosen.map((group) => ({ group, reason: "write_failed" }))], shadowed: [] };
        }
      }
      values = null;
      const result = { ...baseResult(), settings };
      try { await writeLastImportResult(archiveRoot, result); }
      catch (error) { logFailure("result", error); }
      if (saved?.content != null && typeof onEnvSaved === "function") {
        try { await onEnvSaved({ envPath: path.join(projectRoot, ".env"), content: saved.content, removed: saved.removed ?? [] }); }
        catch (error) { logFailure("reload", error); }
      }
      entry.result = (await readLastImportResult(archiveRoot)) || result;
      entry.stage = "complete";
      return entry.result;
    } catch (error) {
      values = null;
      const safe = toImportError(error);
      if (committed) {
        // The archive is the imported one (the journal, if left, finishes at the next writer).
        entry.result = (await readLastImportResult(archiveRoot)) || { ...baseResult(), settings: groups.length ? { applied: [], skipped: groups.map((group) => ({ group, reason: "interrupted" })), shadowed: [] } : null };
        entry.stage = "complete";
        inFlight.delete(transactionDir(entry.importId));
        logFailure("completion", error);
        return entry.result;
      }
      if (safe.code === "recovery_required" && journaled) {
        // A swap that could not be closed verifiably: everything stays as
        // evidence, the R2 sync stays paused. `settleRecovered` lets the
        // import go once the journal is resolved.
        entry.stage = "recovery_required";
        entry.error = presentError(safe);
        entry.resumeSync = paused ? () => call(() => r2.restoreAfterLocalImport(previousMode)) : null;
        log("[local-backup] import swap could not be closed verifiably; recovery is required");
        return null;
      }
      // Nothing moved, or the rollback was proven: the sync goes back to its
      // mode. That includes a coordination error before the journal (an
      // unreadable maintenance record), which fails with `recovery_required`.
      if (paused) await call(() => r2.restoreAfterLocalImport(previousMode));
      if (RETRY_IN_PLACE.includes(safe.code) && await lstatOrNull(incomingDir(entry.importId))) {
        // Nothing moved and `incoming/` was not transformed: during a shutdown
        // the recorded staging is left to the next manager.
        if (stopping && entry.persisted) {
          release(entry);
          return null;
        }
        // Otherwise the verified staging stays, with a new preview.
        if (!stopping) {
          try {
            await refreshPreview(entry);
            entry.error = presentError(safe);
            return null;
          } catch { /* fall through to failed */ }
        }
      }
      await discard(entry);
      entry.stage = "failed";
      entry.transfer = null;
      entry.error = presentError(safe);
      logFailure("swap", error);
      return null;
    }
  }

  async function settled() {
    while (current?.promise) {
      const pending = current.promise;
      await pending.catch(() => {});
      if (current?.promise === pending) break;
    }
    await recovering?.catch(() => {});
  }

  // ------------------------------------------------------------ recovery

  /**
   * Lets go of an import in `recovery_required` once its journal is gone (a
   * journal that cannot be checked counts as present: an error never drops
   * the evidence). The recovery removes the transaction folder before the
   * journal, so no journal means nothing is left to prove.
   * - The recovery recorded this import's outcome (`last-result.json`): the
   *   status shows it from now on, and the R2 sync stays paused as after any
   *   recovery.
   * - Nothing was recorded: no recovery ran, the swap itself rolled back
   *   (or never moved a file) before failing on its control state. The import
   *   becomes a plain failure and the R2 sync goes back to its mode.
   */
  async function settleRecovered() {
    const entry = current;
    if (entry?.stage !== "recovery_required") return;
    if (await journalExists().catch(() => true)) return;
    // An outcome file that cannot be read counts as this import's: the sync then stays paused.
    const last = await readLastImportResult(archiveRoot);
    const recorded = last ? last.importId === entry.importId : await lstatOrNull(paths.lastResult).then(Boolean, () => true);
    if (current !== entry || entry.stage !== "recovery_required") return;
    if (recorded) current = null;
    else {
      entry.stage = "failed";
      entry.transfer = null;
    }
    await discard(entry);
    if (!recorded) await entry.resumeSync?.();
    entry.resumeSync = null;
  }

  async function runRecovery() {
    const had = current?.stage === "recovery_required" || await journalExists().catch(() => true);
    let failure = null;
    try { await ensureArchiveRecovered(archiveRoot); }
    catch (error) { failure = error; }
    await settleRecovered();
    if (await journalExists().catch(() => true)) {
      // Codes only: the cause helps the manual procedure, never a path or a value.
      log(`[local-backup] import recovery failed: ${failure?.code || failure?.cause?.code || failure?.name || "journal_kept"}`);
      if (failure instanceof ArchiveMaintenanceError && failure.code === "archive_maintenance") throw toImportError(failure);
      // A raw EBUSY/EPERM of a rollback rename is not wrapped by the coordinator.
      throw new LocalBackupError("recovery_required", {}, failure ? { cause: failure } : {});
    }
    // Another provider's recovery (Drive, R2) failed: writers stay blocked by it.
    if (failure) throw toImportError(failure);
    return { status: had ? "recovered" : "idle" };
  }

  /**
   * "Riprova il ripristino": runs the recovery a restart runs
   * (`ensureArchiveRecovered`: every provider of this archive root, shared
   * with the writers' own), then lets go of an import whose journal is
   * resolved. `{ status: "recovered" }` when there was something to recover,
   * `{ status: "idle" }` otherwise; `recovery_required` while the journal
   * stays, `archive_maintenance` while the archive is busy.
   */
  function recover() {
    if (managed()) return Promise.reject(new LocalBackupError("managed_by_desktop"));
    if (stopping) return Promise.reject(new LocalBackupError("cancelled"));
    if (confirming || (current && ACTIVE_STAGES.includes(current.stage))) return Promise.reject(new LocalBackupError("import_running"));
    recovering ??= runRecovery().finally(() => { recovering = null; });
    return recovering;
  }

  // ------------------------------------------------------------ adoption

  /**
   * Adopts a verified preview left by a previous manager (a Vite restart, a
   * restart of the standalone server, a crash), if this manager holds no
   * import. Called by every request, lazily: under Vite the first request
   * reaches the new server only after the old one was closed, so the old
   * manager has released its staging by then. Never throws.
   */
  function ensureAdopted() {
    if (current || stopping || managed()) return Promise.resolve();
    adopting ??= adoptStaging().catch(() => {}).finally(() => { adopting = null; });
    return adopting;
  }

  /**
   * The quick part, awaited by the caller: the record, `meta/` verified
   * against its manifest, `ai-mode.json` against the manifest's inventory.
   * The entry then shows `verifying` while `finishAdoption` reads the local
   * archive (full hashes, possibly long) for the new preview and token.
   * `incoming/` is not hashed here: the confirmation hashes it against the
   * recorded fingerprint before anything moves.
   */
  async function adoptStaging() {
    if (importInFlight() || await journalExists()) return;
    const candidates = (await scanStagings()).filter((staging) => staging.kind === "adoptable");
    if (!candidates.length) return;
    candidates.sort((a, b) => Date.parse(b.record.ready.preparedAt) - Date.parse(a.record.ready.preparedAt));
    const [chosen, ...older] = candidates;
    // One import at a time: only the newest preview is kept.
    for (const staging of older) await removeTree(staging.directory);
    const { name: importId, record } = chosen;
    let inspected;
    try {
      await removeStrays(chosen);
      inspected = await inspectStagedBackup({ metaDir: metaDir(importId), incomingDir: incomingDir(importId) });
      if (inspected.manifest.backupId !== record.ready.backupId) throw new LocalBackupError("backup_invalid", { errors: ["The kept preview does not match its backup"] });
    } catch (error) {
      // A file held for a moment is judged again at the next request; anything else is final.
      if (!transientFsError(error)) await removeTree(chosen.directory);
      return;
    }
    if (current || stopping || managed() || importInFlight()) return;
    // This process owns it from now on (the dates stay: the expiry counts from the first preview).
    if (record.pid !== process.pid) await writeStagingRecord(importId, { createdAt: record.createdAt, ready: record.ready });
    if (current || stopping || managed() || importInFlight()) return;
    const entry = begin(importId, { createdAt: record.createdAt });
    entry.stage = "verifying";
    entry.adopted = true;
    entry.persisted = true;
    entry.readyRecord = record.ready;
    entry.manifest = inspected.manifest;
    Object.assign(entry, previewFields(inspected.summary));
    entry.stagedFingerprint = record.ready.stagedFingerprint;
    entry.incomingContent = record.ready.incomingContent;
    entry.promise = finishAdoption(entry);
  }

  /**
   * Reads the local archive for the adopted preview. Read-only: a run that
   * lost its entry (released by `stop()`, deleted by `cancel()`) changes
   * nothing.
   */
  async function finishAdoption(entry) {
    try {
      await testHooks.beforeAdoptionPreview?.();
      const local = await readLocal();
      if (current !== entry || stopping || entry.cancelled) return;
      applyPreview(entry, local);
    } catch {
      if (current === entry) release(entry);
    }
  }

  // ------------------------------------------------------------ cancel and status

  /**
   * Up to `ready`: stops the upload or extraction and deletes the staging.
   * On a finished import (`complete`/`failed`) it dismisses the outcome
   * (and `last-result.json`).
   */
  async function cancel({ importId } = {}) {
    if (current?.stage === "recovery_required") await settleRecovered();
    await ensureAdopted();
    const entry = current;
    if (!entry) {
      if (await journalExists()) throw new LocalBackupError("recovery_required");
      if (await readLastImportResult(archiveRoot)) { await removeLastImportResult(archiveRoot); return { status: "dismissed" }; }
      return { status: "idle" };
    }
    if (importId !== undefined && importId !== null && importId !== entry.importId) throw new LocalBackupError("sync_conflict");
    if (confirming || ["swapping", "applying_settings"].includes(entry.stage)) throw new LocalBackupError("import_running");
    if (entry.stage === "recovery_required") throw new LocalBackupError("recovery_required");
    if (entry.adopted && entry.stage === "verifying") {
      // Its only work is a read of the local archive: deleted at once, not after it.
      entry.cancelled = true;
      current = null;
      await discard(entry);
      return { status: "cancelled" };
    }
    if (!CANCELLABLE_STAGES.includes(entry.stage)) {
      current = null;
      if (entry.stage === "complete") await removeLastImportResult(archiveRoot).catch(() => {});
      return { status: "dismissed" };
    }
    entry.cancelled = true;
    entry.controller.abort();
    await entry.promise?.catch(() => {});
    await discard(entry);
    if (current === entry) current = null;
    return { status: "cancelled" };
  }

  async function present(entry) {
    const out = {
      stage: entry.stage, importId: entry.importId,
      transfer: entry.transfer ? { ...entry.transfer } : null,
      preview: null, result: entry.result, error: entry.error,
    };
    if (entry.stage === "ready" && entry.token) {
      const live = await liveParts(entry);
      out.preview = {
        actionToken: entry.token.value,
        expiresInMs: Math.max(0, entry.token.expiresAt - now()),
        backup: { ...entry.backup },
        local: { ...entry.preview.local },
        decision: entry.preview.decision,
        settings: entry.settingsSummary
          ? {
            config: { ...entry.settingsSummary.config },
            secretNames: [...entry.settingsSummary.secretNames],
            invalid: entry.settingsSummary.invalid.map((item) => ({ ...item })),
            groups: live.groups,
          }
          : null,
        sync: { r2Enabled: live.state.r2Enabled, driveEnabled: live.state.driveEnabled, driveLinked: live.state.driveLinked },
        jobsPending: live.jobsPending,
        blockers: live.blockers,
      };
    }
    return out;
  }

  /**
   * `{ stage, importId, transfer, preview, result, error }` or null. An
   * import in `recovery_required` is let go once its journal is resolved.
   * Without an import in memory: a journal on disk is `recovery_required`;
   * otherwise the last outcome (`last-result.json`), if any.
   */
  async function status() {
    if (current?.stage === "recovery_required") await settleRecovered();
    await ensureAdopted();
    if (current) return present(current);
    if (await journalExists().catch(() => true)) {
      return { stage: "recovery_required", importId: null, transfer: null, preview: null, result: null, error: presentError(new LocalBackupError("recovery_required")) };
    }
    const result = await readLastImportResult(archiveRoot);
    if (result) return { stage: result.outcome === "committed" ? "complete" : "failed", importId: result.importId, transfer: null, preview: null, result, error: null };
    return null;
  }

  return Object.freeze({
    dataDir: archiveRoot,
    /**
     * Startup, without a journal (a journal is the recovery's): keeps a
     * verified preview that the first request adopts (not in the desktop
     * app, which never adopts one), skips the stagings an import of this
     * process or a live server of another process holds, and removes the
     * rest: interrupted uploads and extractions (never resumed), swaps that
     * started, stagings without a valid record and previews older than 24
     * hours.
     */
    async init() {
      try {
        if (await journalExists()) return;
        for (const staging of await scanStagings()) {
          if (staging.kind === "adoptable" && !managed()) await removeStrays(staging);
          else if (staging.kind === "adoptable" || staging.kind === "stale") await removeTree(staging.directory);
        }
      } catch { /* best effort */ }
    },
    receiveUpload, confirm, cancel, status, recover,
    /** True while an import holds the staging or the archive (upload to swap). */
    isRunning: () => Boolean(current && ACTIVE_STAGES.includes(current.stage)),
    /** Shutdown: stops uploads and extraction. A swap is never aborted. */
    abortTransfers() {
      stopping = true;
      if (current && ["uploading", "extracting", "verifying"].includes(current.stage)) current.controller.abort();
    },
    /** Resolves once the running step (upload, extraction or swap) has finished. */
    settled,
    /**
     * Server close: stops the transfers, waits for a running swap, then lets
     * go of its import. A recorded preview (`ready`, or an adoption still
     * reading the local archive, which is not waited for) stays on disk for
     * the next manager; a failed one, or a preview without a record, is
     * deleted; any other stage (`recovery_required` while its journal
     * stays, `complete`) leaves its files as they are. Afterwards no folder
     * of this manager is in flight.
     */
    async stop() {
      stopping = true;
      if (current?.adopted && current.stage === "verifying") release(current);
      if (current && ["uploading", "extracting", "verifying"].includes(current.stage)) current.controller.abort();
      await adopting;
      await settled();
      await settleRecovered();
      const entry = current;
      if (!entry) return;
      if (entry.stage === "failed" || (entry.stage === "ready" && !entry.persisted)) await discard(entry);
      release(entry);
    },
  });
}
