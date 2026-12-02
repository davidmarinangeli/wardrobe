import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { ArchiveMaintenanceError, archiveMaintenanceStatus, withArchiveMaintenance } from "./archive-coordinator.mjs";
import { ARCHIVE_CATALOGS, buildArchiveInventory, validateArchive } from "./archive-store.mjs";
import { inventoryFingerprint, runArchiveSwap, saveJson } from "./archive-transaction.mjs";
import { downloadManifestFiles } from "./cloudflare-r2-download.mjs";
import { contentFingerprint, headKey, inventoryFromManifest, markerKey, MAX_HEAD_BYTES, MAX_MANIFEST_BYTES, MAX_MARKER_BYTES, R2LayoutError, validateHead, validateManifest, validateMarker } from "./cloudflare-r2-layout.mjs";
import { createTransferTracker } from "./cloudflare-r2-progress.mjs";
import { R2_RESTORE_KIND, recoverR2Restore, readRestoreIntent, writeRestoreIntent, removeRestoreIntent, restorePaths } from "./cloudflare-r2-recovery.mjs";
import { applyRestoredSnapshot, defaultR2SyncState, readR2SyncState, r2PrivatePaths, r2SyncSafeError, R2_SYNC_ERRORS, updateR2SyncState, writeR2SyncState } from "./cloudflare-r2-sync.mjs";
import { r2Fingerprints } from "./cloudflare-r2-verify.mjs";
import { copyFile } from "node:fs/promises";
import { isSemanticallyEmpty } from "./google-drive-sync.mjs";

/**
 * Cloudflare R2 archive decisions: activation (with its preview), manual
 * restore, resumable download, swap under maintenance, automatic activation
 * after a restore, and the "R2 replaces the Drive sync" rule.
 * See docs/cloudflare-r2-feature-04.md.
 */

const TOKEN_TTL_MS = 10 * 60_000;
const MAX_TOKENS = 24;
const RESTORE_DRAIN_MS = 60_000;
const ACTIVATION_CHOICES = Object.freeze({
  local_to_empty: ["use-local", "cancel"],
  initialize: ["initialize", "cancel"],
  r2_to_empty: ["use-r2", "cancel"],
  equivalent: ["equivalent", "cancel"],
  different: ["use-local", "use-r2", "cancel"],
  local_invalid: ["use-r2", "cancel"],
  unavailable: ["cancel"],
});

export const R2_ARCHIVE_ERRORS = Object.freeze({
  ...R2_SYNC_ERRORS,
  snapshot_changed: "Il backup su Cloudflare R2 è cambiato dopo l’anteprima. Rivedi la scelta.",
  local_changed_after_preview: "L’archivio su questo computer è cambiato dopo l’anteprima. Conferma di nuovo: i file già scaricati verranno riusati.",
  restore_not_resumable: "Non c’è un ripristino da riprendere.",
  restore_running: "Un ripristino è già in corso.",
  archive_invalid: "Il backup su Cloudflare R2 non è completo o non è valido.",
  recovery_required: "Il ripristino non si è chiuso in modo verificabile. Non toccare la cartella .cloudflare-r2 e riapri Settings più tardi.",
});

export function r2ArchiveSafeError(error) {
  const code = typeof error?.code === "string" ? error.code : null;
  if (code && R2_ARCHIVE_ERRORS[code] && !["sync_conflict", "snapshot_changed", "local_changed_after_preview", "restore_not_resumable", "restore_running", "recovery_required"].includes(code)) return r2SyncSafeError(error);
  if (code && R2_ARCHIVE_ERRORS[code]) return { code, message: R2_ARCHIVE_ERRORS[code], retryable: false };
  if (code === "sync_conflict") return { code, message: "La scelta dell’archivio è scaduta o non corrisponde all’anteprima.", retryable: false };
  return r2SyncSafeError(error);
}

function conflict(code = "sync_conflict") {
  return Object.assign(new Error(code), { code, status: 409 });
}

function sizeOf(files) {
  return { files: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0) };
}

export function createR2ArchiveManager({ dataDir, worker, getConfig, clientFactory, drive = null, now = Date.now, onJournalSave, onRename } = {}) {
  const root = path.resolve(dataDir);
  const paths = restorePaths(root);
  const actions = new Map();
  let activeToken = null;
  let busy = false;
  let operation = null; // { operationId, stage, startedAt, completedAt, error, kind }
  let running = null;
  let controller = null;
  const tracker = createTransferTracker({ now });
  let stopping = false;

  function config() {
    const value = getConfig();
    if (!value?.configured) throw Object.assign(new Error("not configured"), { code: value?.state === "configuration_invalid" ? "configuration_invalid" : "configuration_incomplete", status: 409 });
    return value;
  }

  async function readRemote(client, prefix) {
    const result = { valid: true, exists: false, populated: false, head: null, headEtag: null, manifest: null, error: null, inventory: { version: 1, files: [] }, markerFound: false };
    try {
      const marker = await client.getJson(markerKey(prefix), { maxBytes: MAX_MARKER_BYTES });
      if (marker) { validateMarker(marker.value); result.markerFound = true; }
      const head = await client.getJson(headKey(prefix), { maxBytes: MAX_HEAD_BYTES });
      if (!head) return result;
      result.head = validateHead(head.value, { prefix });
      result.headEtag = head.etag;
      const manifest = await client.getJson(result.head.manifestKey, { maxBytes: MAX_MANIFEST_BYTES });
      if (!manifest) throw new R2LayoutError("r2_layout_invalid", "manifest missing");
      const { createHash } = await import("node:crypto");
      if (createHash("sha256").update(manifest.bytes).digest("hex") !== result.head.manifestSha256) throw new R2LayoutError("r2_layout_invalid", "manifest hash");
      result.manifest = validateManifest(manifest.value);
      result.inventory = inventoryFromManifest(result.manifest);
      result.exists = true;
      return result;
    } catch (error) {
      return { ...result, valid: false, exists: false, error: r2SyncSafeError(error) };
    }
  }

  /** Remote "populated": any media, or a catalog that is not the empty default (read from R2). */
  async function remotePopulated(client, prefix, remote, token) {
    if (!remote.manifest) return false;
    if (remote.manifest.files.some((file) => !ARCHIVE_CATALOGS.includes(file.path))) return true;
    const directory = path.join(paths.dir, "preview", token);
    try {
      await downloadManifestFiles({ client, prefix, manifest: remote.manifest, targetDir: directory });
      return !(await isSemanticallyEmpty(remote.inventory, directory));
    } finally { await rm(directory, { recursive: true, force: true }).catch(() => {}); }
  }

  async function readLocal() {
    try {
      const inventory = await buildArchiveInventory(root);
      const valid = (await validateArchive(root, inventory)).valid;
      const populated = !(await isSemanticallyEmpty(inventory, root));
      return { valid, populated, inventory, fingerprint: inventoryFingerprint(inventory), contentFingerprint: contentFingerprint(inventory) };
    } catch {
      return { valid: false, populated: true, inventory: { version: 1, files: [] }, fingerprint: null, contentFingerprint: null };
    }
  }

  function decide(local, remote, kind) {
    if (kind === "restore") {
      if (!remote.valid || !remote.exists || !remote.populated) return "unavailable";
    } else if (!remote.valid) return "unavailable";
    if (local.valid && local.populated && !remote.populated) return "local_to_empty";
    if (local.valid && !local.populated && !remote.populated) return "initialize";
    if (remote.populated && !local.populated) return local.valid ? "r2_to_empty" : "local_invalid";
    if (local.valid && local.populated && remote.populated && local.contentFingerprint === contentFingerprint(remote.manifest)) return "equivalent";
    if (local.valid && local.populated && remote.populated) return "different";
    return remote.populated ? "local_invalid" : "unavailable";
  }

  function choicesFor(decision, kind) {
    if (kind === "restore") return decision === "unavailable" ? ["cancel"] : ["use-r2", "cancel"];
    return ACTIVATION_CHOICES[decision];
  }

  function restoreRunning() {
    return Boolean(running) || (operation && ["downloading", "verifying", "swapping"].includes(operation.stage));
  }

  async function prune() {
    for (const [token, action] of [...actions]) {
      if (action.expiresAt > now() && actions.size <= MAX_TOKENS) continue;
      actions.delete(token);
      if (activeToken === token) { activeToken = null; await resumePrevious(action.previousMode).catch(() => {}); }
    }
  }

  async function resumePrevious(previousMode) {
    if (previousMode?.enabled && !previousMode.paused) await worker.resume();
  }

  async function preview(kind = "activation") {
    await prune();
    if (busy || activeToken || restoreRunning()) throw new ArchiveMaintenanceError();
    const cfg = config();
    busy = true;
    try {
      const previousMode = await worker.pauseAndDrain();
      try {
        const token = randomUUID();
        const client = clientFactory(cfg);
        const [local, remote] = await Promise.all([readLocal(), readRemote(client, cfg.keyPrefix)]);
        if (remote.valid && remote.exists) remote.populated = await remotePopulated(client, cfg.keyPrefix, remote, token);
        const decision = decide(local, remote, kind);
        const installation = (await readR2SyncState(root).catch(() => null))?.installationId || null;
        actions.set(token, {
          kind, decision, choices: choicesFor(decision, kind), previousMode, expiresAt: now() + TOKEN_TTL_MS,
          targetFingerprint: r2Fingerprints(cfg).targetFingerprint, headEtag: remote.headEtag, head: remote.head, manifest: remote.manifest,
          localFingerprint: local.fingerprint, localContent: local.contentFingerprint,
        });
        activeToken = token;
        return {
          actionToken: token, operation: kind, decision, choices: choicesFor(decision, kind), expiresInMs: TOKEN_TTL_MS,
          local: { valid: local.valid, populated: local.populated, ...sizeOf(local.inventory.files) },
          remote: {
            valid: remote.valid, exists: remote.exists, populated: remote.populated, ...sizeOf(remote.inventory.files),
            publishedAt: remote.head?.publishedAt || null, writerLabel: remote.head?.writer?.label || null,
            writerIsThisInstallation: Boolean(installation && remote.head?.writer?.installationId === installation), error: remote.error,
          },
        };
      } catch (error) {
        await resumePrevious(previousMode).catch(() => {});
        throw error;
      }
    } finally { busy = false; }
  }

  async function choose({ actionToken, choice, operation: kind } = {}) {
    await prune();
    if (busy) throw new ArchiveMaintenanceError();
    const action = actions.get(actionToken);
    if (!action || activeToken !== actionToken || action.expiresAt <= now() || (kind && kind !== action.kind) || !action.choices.includes(choice)) throw conflict();
    busy = true;
    try {
      actions.delete(actionToken);
      activeToken = null;
      if (choice === "cancel") { await resumePrevious(action.previousMode); return { status: "cancelled" }; }
      // The evidence must still hold: destination, pointer and (for the local side) the archive.
      let cfg;
      try {
        cfg = config();
        if (r2Fingerprints(cfg).targetFingerprint !== action.targetFingerprint) throw conflict();
        const head = await clientFactory(cfg).getJson(headKey(cfg.keyPrefix), { maxBytes: MAX_HEAD_BYTES });
        if ((head?.etag ?? null) !== (action.headEtag ?? null)) throw conflict();
        if (choice !== "use-r2") {
          const local = await readLocal();
          if (local.fingerprint !== action.localFingerprint) throw conflict();
        }
      } catch (error) {
        await resumePrevious(action.previousMode).catch(() => {});
        throw error;
      }
      if (choice === "use-r2") return startRestore(action, cfg);
      await worker.activate({
        choice,
        remote: action.head ? { headEtag: action.headEtag, head: action.head, manifest: action.manifest } : null,
        targetFingerprints: r2Fingerprints(cfg),
        localFingerprint: action.localFingerprint,
      });
      return { status: "complete", backupEnabled: true };
    } finally { busy = false; }
  }

  async function startRestore(action, cfg) {
    const previous = await readRestoreIntent(root).catch(() => null);
    // A new consent for the same snapshot reuses the files already downloaded.
    const transactionId = previous && previous.headEtag === action.headEtag && previous.manifestSha256 === action.head.manifestSha256 ? previous.transactionId : randomUUID();
    if (previous && previous.transactionId !== transactionId) await rm(path.join(paths.dir, previous.transactionId), { recursive: true, force: true });
    const intent = {
      version: 1, transactionId, targetFingerprint: action.targetFingerprint, headEtag: action.headEtag, snapshotId: action.head.snapshotId,
      manifestSha256: action.head.manifestSha256, localFingerprint: action.localFingerprint, activateAfter: true, kind: action.kind,
      previousMode: action.previousMode, createdAt: new Date(now()).toISOString(),
    };
    await writeRestoreIntent(root, intent);
    await worker.invalidateEpoch();
    return launch(intent, cfg);
  }

  function launch(intent, cfg) {
    const operationId = randomUUID();
    operation = { operationId, kind: intent.kind, stage: "downloading", startedAt: new Date(now()).toISOString(), completedAt: null, error: null };
    controller = new AbortController();
    running = perform(intent, cfg, operationId, controller.signal).finally(() => { running = null; controller = null; tracker.end(); });
    running.catch(() => {});
    return { status: "running", operationId };
  }

  async function perform(intent, cfg, operationId, signal) {
    const set = (patch) => { if (operation?.operationId === operationId) operation = { ...operation, ...patch }; };
    const client = clientFactory(cfg);
    const prefix = cfg.keyPrefix;
    const txDir = path.join(paths.dir, intent.transactionId);
    const incoming = path.join(txDir, "incoming");
    try {
      if (r2Fingerprints(cfg).targetFingerprint !== intent.targetFingerprint) throw conflict("target_changed");
      const headObject = await client.getJson(headKey(prefix), { maxBytes: MAX_HEAD_BYTES, signal });
      if (!headObject || headObject.etag !== intent.headEtag) throw conflict("snapshot_changed");
      const head = validateHead(headObject.value, { prefix });
      const manifestObject = await client.getJson(head.manifestKey, { maxBytes: MAX_MANIFEST_BYTES, signal });
      const { createHash } = await import("node:crypto");
      if (!manifestObject || createHash("sha256").update(manifestObject.bytes).digest("hex") !== intent.manifestSha256) throw new R2LayoutError("r2_layout_invalid", "manifest");
      const manifest = validateManifest(manifestObject.value);
      await mkdir(txDir, { recursive: true, mode: 0o700 });
      await downloadManifestFiles({ client, prefix, manifest, targetDir: incoming, tracker, signal });
      set({ stage: "verifying" });
      tracker.phase("verifying");
      const staged = await buildArchiveInventory(incoming);
      if (JSON.stringify(staged.files) !== JSON.stringify(manifest.files) || !(await validateArchive(incoming, staged)).valid) throw Object.assign(new Error("invalid"), { code: "archive_invalid" });
      // The consent was for this snapshot: another writer may have published meanwhile.
      const recheck = await client.getJson(headKey(prefix), { maxBytes: MAX_HEAD_BYTES, signal });
      if (!recheck || recheck.etag !== intent.headEtag) throw conflict("snapshot_changed");
      set({ stage: "swapping" });
      tracker.phase("swapping");
      const targetFingerprints = r2Fingerprints(cfg);
      const result = await withArchiveMaintenance(root, () => runArchiveSwap({
        root, controlDir: paths.dir, transactionId: intent.transactionId, incomingDir: incoming,
        expectedLocalFingerprint: intent.localFingerprint, minimumGeneration: head.archiveGeneration, kind: R2_RESTORE_KIND,
        extra: { headEtag: intent.headEtag, snapshotId: head.snapshotId, targetFingerprint: intent.targetFingerprint },
        hooks: {
          onJournalSave, onRename,
          beforeCommit: async () => {
            // Kept in the transaction until the commit, for a rollback.
            const previous = await readR2SyncState(root).catch(() => null);
            if (previous) await saveJson(path.join(txDir, "previous-sync-state.json"), previous);
            await copyFile(r2PrivatePaths(root).remoteManifest, path.join(txDir, "previous-remote-manifest.json")).catch(() => {});
            await applyRestoredSnapshot(root, previous || defaultR2SyncState(), { manifest, head, headEtag: intent.headEtag, targetFingerprints, transactionId: intent.transactionId, now });
          },
          afterCommit: async () => { await finalizeRestore(root, intent.transactionId); },
          afterRollback: async () => { await revertRestore(root, intent.transactionId, txDir); },
        },
      }), { waitMs: RESTORE_DRAIN_MS });
      await removeRestoreIntent(root);
      set({ stage: "complete", completedAt: new Date(now()).toISOString(), archiveGeneration: result.archiveGeneration });
      void worker.runOnce().catch(() => {});
      return result;
    } catch (error) {
      if (signal.aborted || stopping) { set({ stage: "interrupted", error: null }); return null; }
      if (error instanceof ArchiveMaintenanceError && error.code === "archive_control_invalid") {
        set({ stage: "recovery_required", error: r2ArchiveSafeError({ code: "recovery_required" }) });
        throw error;
      }
      const code = error?.code;
      if (code === "local_changed_after_preview") {
        // Keep the downloads and the consent record: a new confirmation reuses them.
        set({ stage: "failed", error: r2ArchiveSafeError(error), resumable: false });
        await resumePrevious(intent.previousMode).catch(() => {});
        throw error;
      }
      if (["snapshot_changed", "target_changed", "archive_invalid", "r2_layout_invalid", "r2_layout_unsupported"].includes(code)) {
        await abandonFiles(intent);
        set({ stage: "failed", error: r2ArchiveSafeError(error) });
        await resumePrevious(intent.previousMode).catch(() => {});
        throw error;
      }
      // Network or temporary failure during the download: resumable.
      set({ stage: "interrupted", error: r2ArchiveSafeError(error) });
      throw error;
    }
  }

  async function abandonFiles(intent) {
    await rm(path.join(paths.dir, intent.transactionId), { recursive: true, force: true }).catch(() => {});
    await removeRestoreIntent(root).catch(() => {});
  }

  async function resume() {
    if (busy || restoreRunning()) throw conflict("restore_running");
    const intent = await readRestoreIntent(root);
    if (!intent) throw conflict("restore_not_resumable");
    const cfg = config();
    await worker.pauseAndDrain();
    return launch(intent, cfg);
  }

  async function abandon() {
    if (busy || restoreRunning()) throw conflict("restore_running");
    const intent = await readRestoreIntent(root);
    if (!intent) throw conflict("restore_not_resumable");
    await abandonFiles(intent);
    operation = null;
    await resumePrevious(intent.previousMode).catch(() => {});
    return { status: "abandoned" };
  }

  async function status() {
    const maintenance = await archiveMaintenanceStatus(root);
    if (operation) {
      const intent = operation.stage === "interrupted" || operation.stage === "failed" ? await readRestoreIntent(root).catch(() => null) : null;
      return {
        stage: operation.stage, operationId: operation.operationId, kind: operation.kind,
        resumable: operation.stage === "interrupted" && Boolean(intent),
        transfer: tracker.snapshot(), startedAt: operation.startedAt, completedAt: operation.completedAt,
        error: operation.error, maintenance: maintenance.active,
      };
    }
    const intent = await readRestoreIntent(root).catch(() => null);
    if (intent) {
      // Interrupted before the swap (a restart): never resumed on its own.
      return { stage: "interrupted", operationId: null, kind: intent.kind, resumable: true, transfer: null, startedAt: intent.createdAt, completedAt: null, error: null, maintenance: maintenance.active };
    }
    return null;
  }

  async function disable() {
    if (restoreRunning()) throw conflict("restore_running");
    return worker.disable();
  }

  /** Drive coexistence: the first complete R2 snapshot turns the Drive sync off (both copies stay). */
  async function retireDrive() {
    const driveWorker = drive?.getSyncWorker?.();
    if (!driveWorker) return;
    const driveStatus = await driveWorker.getSafeStatus();
    if (!driveStatus?.backupEnabled) return;
    try { await driveWorker.disable(); }
    catch (cause) { throw Object.assign(new Error("drive disable failed"), { code: "drive_disable_failed", cause }); }
    await updateR2SyncState(root, (state) => { state.driveRetiredAt = new Date(now()).toISOString(); });
  }

  return Object.freeze({
    async init() {
      worker.onFirstCompletedSnapshot(() => retireDrive());
    },
    recover: () => recoverR2Restore({ dataDir: root }),
    preview, choose, resume, abandon, status, disable,
    safeError: r2ArchiveSafeError,
    async stop() {
      stopping = true;
      controller?.abort(new Error("stopping"));
      if (running) {
        let timer;
        await Promise.race([running.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, 5_000); timer.unref?.(); })]);
        clearTimeout(timer);
      }
    },
  });
}

/** After the committed marker: the restored snapshot is the known remote, the sync runs. */
export async function finalizeRestore(dataDir, transactionId) {
  const state = await readR2SyncState(dataDir).catch(() => null);
  if (state?.restoreTransactionId === transactionId) {
    state.restoreTransactionId = null;
    await writeR2SyncState(dataDir, state);
  }
  await removeRestoreIntent(dataDir).catch(() => {});
}

/** After a rollback: the sync state goes back to what it was before the swap (kept paused). */
export async function revertRestore(dataDir, transactionId, transactionDir) {
  const state = await readR2SyncState(dataDir).catch(() => null);
  if (state?.restoreTransactionId !== transactionId) return;
  let previous = null;
  try { previous = JSON.parse(await readFile(path.join(transactionDir, "previous-sync-state.json"), "utf8")); } catch { previous = null; }
  const restored = previous ? { ...previous, paused: true, pausedReason: previous.pausedReason || "archive_decision", restoreTransactionId: null, epoch: Math.max(previous.epoch, state.epoch) + 1 }
    : { ...state, enabled: false, paused: false, restoreTransactionId: null, remote: null, epoch: state.epoch + 1, phase: "disabled" };
  await writeR2SyncState(dataDir, restored);
  const manifestFile = r2PrivatePaths(dataDir).remoteManifest;
  const saved = path.join(transactionDir, "previous-remote-manifest.json");
  if (await lstat(saved).catch(() => null)) await copyFile(saved, manifestFile);
  else await rm(manifestFile, { force: true });
}
