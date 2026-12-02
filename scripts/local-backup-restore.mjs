import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, statfs as fsStatfs } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { groupOfKey } from "../shared/portable-settings.mjs";
import { ArchiveMaintenanceError, archiveMaintenanceStatus, withArchiveMaintenance } from "./archive-coordinator.mjs";
import { buildArchiveInventory, validateArchive } from "./archive-store.mjs";
import { inventoryFingerprint, runArchiveSwap } from "./archive-transaction.mjs";
import { contentFingerprint } from "./cloudflare-r2-layout.mjs";
import { readRestoreIntent } from "./cloudflare-r2-recovery.mjs";
import { isSemanticallyEmpty } from "./google-drive-sync.mjs";
import { toLocalBackupError } from "./local-backup-export.mjs";
import { LocalBackupError, MANIFEST_ENTRY, MAX_BACKUP_BYTES, PLACEHOLDER_SHA256 } from "./local-backup-format.mjs";
import { applySettingsToEnvFile, assertImportSpace, backupSettingsGroups, extractBackup, inspectBackup, parseSettingsGroups, readBackupSettings } from "./local-backup-import.mjs";
import {
  LAST_RESULT_FILE, LOCAL_BACKUP_CONTROL_DIR, LOCAL_BACKUP_KIND, localBackupImportPaths, readLastImportResult, removeLastImportResult, writeLastImportResult,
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
 *    pending R2 restore, no Drive sync, no review jobs, not managed, space for
 *    the rollback copy), requires `replaceConfirmed` over a populated archive,
 *    reads the settings (the passphrase is verified here, before anything
 *    changes), then runs in the background: the R2 sync paused with
 *    `pausedReason: "local_import"` persisted → `withArchiveMaintenance` →
 *    the preconditions again (a job created after the confirmation fails the
 *    import) → `runArchiveSwap` (journal under `.local-backup/import`) → the
 *    outcome in `last-result.json` → the chosen settings written to `.env`
 *    → `onEnvSaved`.
 * 4. A swap is never aborted: shutdown stops uploads and extraction only;
 *    `settled()` waits for a running swap. A killed process is recovered by
 *    `recoverLocalBackupImport` (the coordinator's default recovery).
 * 5. After a commit, and after a crash either way, the R2 sync stays paused
 *    (`local_import`): the user picks the copy to keep in its activation
 *    preview. After an error before the swap or an in-process rollback it
 *    goes back to its previous mode.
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
  "local_changed_after_preview", "import_jobs_pending", "drive_sync_active", "sync_restore_pending",
  "archive_maintenance", "insufficient_space", "managed_by_desktop",
]);
/** Fingerprint that never matches: a local archive that could not be read at preview time. */
const UNREADABLE_LOCAL = "unreadable-local-archive";

/** Imports in flight in this process (staging folders), across managers: Vite restarts create a new one. */
const inFlight = new Set();

async function lstatOrNull(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; }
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
 * - `sync`: `{ r2Worker, r2Manager, driveWorker, driveService }` accessors
 *   (each may be missing or return null);
 * - `env`: the environment that may shadow `.env` values (`process.env`);
 * - `onEnvSaved({ envPath, content, removed })`: the standalone server's
 *   in-place reload (Vite restarts itself on the `.env` write instead);
 * - `managed()`: true in the desktop app (every import is refused);
 * - `swapHooks`: `onRename` / `onJournalSave` / `onDurability` passed to
 *   `runArchiveSwap` (crash and shutdown tests);
 * - tests: `now`, `statfs`, `testHooks.beforeMaintenance()` (between the
 *   confirmation and the maintenance), `log`.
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

  const call = async (fn, fallback = null) => {
    try { return typeof fn === "function" ? await fn() : fallback; } catch { return fallback; }
  };

  // ------------------------------------------------------------ environment

  async function syncState() {
    const r2 = await call(() => sync.r2Worker?.()) || null;
    const drive = await call(() => sync.driveWorker?.()) || null;
    const service = await call(() => sync.driveService?.()) || null;
    const [r2Status, driveStatus, driveAuth] = await Promise.all([
      r2 ? call(() => r2.getSafeStatus()) : null,
      drive ? call(() => drive.getSafeStatus()) : null,
      service ? call(() => service.getStatus()) : null,
    ]);
    return {
      r2Enabled: Boolean(r2Status?.enabled),
      driveEnabled: Boolean(driveStatus?.backupEnabled),
      driveLinked: Boolean(driveStatus?.backupEnabled) || ["connected", "reconnect_required", "target_changed"].includes(driveAuth?.state),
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
    if ((await syncState()).driveEnabled) throw new LocalBackupError("drive_sync_active");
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

  function begin(importId) {
    const entry = {
      importId, stage: "uploading", transfer: null, error: null, result: null,
      controller: new AbortController(), promise: null,
      manifest: null, backup: null, settingsSummary: null, stagedFingerprint: null,
      local: null, token: null, preview: null, cancelled: false,
    };
    current = entry;
    inFlight.add(transactionDir(importId));
    return entry;
  }

  async function discard(entry) {
    await rm(transactionDir(entry.importId), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    inFlight.delete(transactionDir(entry.importId));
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
    if (state.driveEnabled) blockers.push("drive_sync_active");
    if (jobsPending) blockers.push("import_jobs_pending");
    return { state, jobsPending, blockers, groups: settingsGroups(entry, state) };
  }

  /** A new preview and token for a verified staging (stage `ready`). */
  async function refreshPreview(entry) {
    const local = await readLocal();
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
      entry.backup = {
        backupId: summary.backup.backupId, createdAt: summary.backup.createdAt, appVersion: summary.backup.appVersion, source: summary.backup.source,
        files: summary.archive.files, bytes: summary.archive.bytes, archiveGeneration: summary.archive.archiveGeneration, aiMode: summary.archive.aiMode,
      };
      entry.settingsSummary = summary.settings
        ? { config: { ...summary.settings.config }, secretNames: [...summary.settings.secretNames], invalid: summary.settings.invalid.map(({ key, reason }) => ({ key, reason })) }
        : null;
      entry.stagedFingerprint = inventoryFingerprint(extracted.inventory);
      entry.incomingContent = contentFingerprint(extracted.inventory);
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
    if (confirming || (current && (ACTIVE_STAGES.includes(current.stage) || current.stage === "ready"))) throw new LocalBackupError("import_running");
    if ([...inFlight].some((directory) => path.dirname(directory) === paths.dir)) throw new LocalBackupError("import_running");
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
    const entry = current;
    if (!entry || entry.importId !== importId) throw new LocalBackupError("sync_conflict");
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
    let archiveGeneration = null;
    const backupInfo = { createdAt: entry.backup.createdAt, appVersion: entry.backup.appVersion, source: entry.backup.source, files: entry.backup.files, bytes: entry.backup.bytes };
    const baseResult = () => ({
      version: 1, importId: entry.importId, backupId: entry.backup.backupId, outcome: "committed", recoveredAfterCrash: false,
      completedAt: new Date(now()).toISOString(), archiveGeneration, backup: backupInfo,
    });
    try {
      // The staging must still be exactly what the preview verified.
      const staged = await buildArchiveInventory(incomingDir(entry.importId));
      if (inventoryFingerprint(staged) !== token.stagedFingerprint) throw new LocalBackupError("backup_invalid", { errors: ["The extracted backup changed after the preview"] });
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
          extra: { backupId: entry.backup.backupId, backup: backupInfo, settingsGroups: groups },
          hooks: {
            onRename: swapHooks.onRename, onJournalSave: swapHooks.onJournalSave, onDurability: swapHooks.onDurability,
            afterCommit: async ({ archiveGeneration: generation }) => {
              committed = true;
              archiveGeneration = generation;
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
      if (safe.code === "recovery_required") {
        // A rollback that could not be proven: everything stays as evidence,
        // the R2 sync stays paused.
        entry.stage = "recovery_required";
        entry.error = presentError(safe);
        log("[local-backup] import swap could not be closed verifiably; recovery is required");
        return null;
      }
      if (paused) await call(() => r2.restoreAfterLocalImport(previousMode));
      if (RETRY_IN_PLACE.includes(safe.code) && await lstatOrNull(incomingDir(entry.importId)) && !stopping) {
        // Nothing moved: the verified staging stays, with a new preview.
        try {
          await refreshPreview(entry);
          entry.error = presentError(safe);
          return null;
        } catch { /* fall through to failed */ }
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
  }

  // ------------------------------------------------------------ cancel and status

  /**
   * Up to `ready`: stops the upload or extraction and deletes the staging.
   * On a finished import (`complete`/`failed`) it dismisses the outcome
   * (and `last-result.json`).
   */
  async function cancel({ importId } = {}) {
    const entry = current;
    if (!entry) {
      if (await journalExists()) throw new LocalBackupError("recovery_required");
      if (await readLastImportResult(archiveRoot)) { await removeLastImportResult(archiveRoot); return { status: "dismissed" }; }
      return { status: "idle" };
    }
    if (importId !== undefined && importId !== null && importId !== entry.importId) throw new LocalBackupError("sync_conflict");
    if (confirming || ["swapping", "applying_settings"].includes(entry.stage)) throw new LocalBackupError("import_running");
    if (entry.stage === "recovery_required") throw new LocalBackupError("recovery_required");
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
   * `{ stage, importId, transfer, preview, result, error }` or null. Without
   * an import in memory: a journal on disk is `recovery_required`; otherwise
   * the last outcome (`last-result.json`), if any.
   */
  async function status() {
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
    /** Startup: removes stagings without a journal (an interrupted upload is not resumed). */
    async init() {
      try {
        if (await journalExists()) return;
        let names = [];
        try { names = await readdir(paths.dir); } catch { return; }
        for (const name of names) {
          if (name === LAST_RESULT_FILE) continue;
          const full = path.join(paths.dir, name);
          if (inFlight.has(full)) continue;
          await rm(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
        }
      } catch { /* best effort */ }
    },
    receiveUpload, confirm, cancel, status,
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
     * Server close: stops the transfers, waits for a running swap, then drops
     * a staging nobody can confirm any more (the next manager does not know it).
     */
    async stop() {
      stopping = true;
      if (current && ["uploading", "extracting", "verifying"].includes(current.stage)) current.controller.abort();
      await settled();
      const entry = current;
      if (entry && ["ready", "failed"].includes(entry.stage)) {
        await discard(entry);
        if (current === entry) current = null;
      }
    },
  });
}
