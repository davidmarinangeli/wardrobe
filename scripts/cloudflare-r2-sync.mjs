import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { archiveMaintenanceStatus, ensureArchiveRecovered, onArchiveWritten } from "./archive-coordinator.mjs";
import { ARCHIVE_CATALOGS, buildArchiveInventory, createFileHashCache, hashArchiveFile, resolveArchiveFile, validateArchiveSnapshot } from "./archive-store.mjs";
import { R2RequestError } from "./cloudflare-r2-client.mjs";
import { readInstallationId } from "./cloudflare-r2-installation.mjs";
import {
  contentFingerprint, createHead, createMarker, filesFingerprint, hashFromObjectKey, headKey, layoutBytes, manifestFromInventory,
  manifestHashes, manifestKey, manifestsPrefix, markerKey, MAX_HEAD_BYTES, MAX_MANIFEST_BYTES, MAX_MARKER_BYTES, newSnapshotId,
  objectKey, objectsPrefix, R2LayoutError, snapshotIdFromManifestKey, validateHead, validateManifest, validateMarker,
} from "./cloudflare-r2-layout.mjs";
import { createTransferTracker } from "./cloudflare-r2-progress.mjs";
import { classifyR2Failure, R2_PRIVATE_DIRECTORY, r2Fingerprints, r2SafeError } from "./cloudflare-r2-verify.mjs";

/**
 * The Cloudflare R2 backup worker: keeps `bucket/<prefix>/` equal to the
 * local archive, one direction only (local → R2). See
 * docs/cloudflare-r2-implementation.md and cloudflare-r2-feature-03.md.
 *
 * One worker per data directory (`getR2SyncWorker`), cycles serialized in
 * process and across processes (`.cloudflare-r2/sync.lock`). A cycle:
 * inventory (hash cache) → pointer check (`head.json`) → candidate (staged
 * catalogs, structural validation) → content-addressed uploads (pool, PUT or
 * resumable multipart) → second enumeration → manifest (If-None-Match) →
 * pointer (If-Match) → re-read → GC queue. A changed pointer or a 412 is a
 * `conflict` (pause, no write, no delete). Remote read errors are never an
 * empty bucket.
 */

export const R2_SYNC_DEFAULTS = Object.freeze({
  debounceMs: 10_000,
  maxDebounceMs: 60_000,
  scanIntervalMs: 60_000,
  remoteCheckMs: 5 * 60_000,
  verifyIntervalMs: 24 * 60 * 60_000,
  fullHashIntervalMs: 24 * 60 * 60_000,
  gcGraceMs: 24 * 60 * 60_000,
  sweepIntervalMs: 7 * 24 * 60 * 60_000,
  retryBaseMs: 1_000,
  retryMaxMs: 5 * 60_000,
  stopTimeoutMs: 5_000,
});
export const R2_SYNC_LIMITS = Object.freeze({
  uploadConcurrency: 4,
  partConcurrency: 3,
  multipartThreshold: 64 * 1024 * 1024,
  partSize: 16 * 1024 * 1024,
  maxFileBytes: 2 * 1024 * 1024 * 1024,
});

export const R2_OUTAGE_NOTICE = "Le modifiche vengono salvate sul computer. Quando Cloudflare R2 sarà di nuovo raggiungibile, verranno caricate nel bucket.";

const STATE_VERSION = 1;
const FATAL_CODES = new Set([
  "r2_credentials_invalid", "r2_signature_invalid", "r2_access_denied", "r2_write_denied", "r2_delete_denied",
  "r2_bucket_not_found", "r2_layout_unsupported", "r2_layout_invalid", "sync_state_invalid", "configuration_incomplete",
  "configuration_invalid", "file_too_large",
]);

export const R2_SYNC_ERRORS = Object.freeze({
  sync_conflict: "Un altro computer ha aggiornato il backup su Cloudflare R2.",
  target_changed: "Bucket o prefisso di Cloudflare R2 sono cambiati. Rivedi l’archivio prima di riprendere.",
  sync_state_invalid: "Lo stato privato della sincronizzazione Cloudflare R2 non è leggibile. Non è stato modificato.",
  r2_layout_unsupported: "Il backup su Cloudflare R2 usa un formato che questa versione non sa leggere.",
  r2_layout_invalid: "Il contenuto del bucket non è un backup Wardrobe valido.",
  archive_invalid: "L’archivio locale non è completo o non è valido: il backup aspetta che venga riparato.",
  file_too_large: "Un file supera i 2 GB e non può essere caricato.",
  local_changed: "L’archivio è cambiato durante il caricamento: riprovo.",
  drive_disable_failed: "Non è stato possibile disattivare la sincronizzazione con Google Drive: riprovo.",
  archive_maintenance: "L’archivio è in manutenzione. Riprova tra poco.",
});

export class R2SyncError extends Error {
  constructor(code, { retryable = false, status = 409, cause } = {}) {
    super(code, cause ? { cause } : undefined);
    this.name = "R2SyncError";
    this.code = code;
    this.retryable = retryable;
    this.status = status;
  }
}

/** Safe `{ code, message, retryable }` for any error of the sync. */
export function r2SyncSafeError(error) {
  const code = typeof error?.code === "string" ? error.code : null;
  if (code && R2_SYNC_ERRORS[code]) return { code, message: R2_SYNC_ERRORS[code], retryable: !FATAL_CODES.has(code) && code !== "sync_conflict" && code !== "target_changed" };
  if (error instanceof R2LayoutError) return { code: error.code, message: R2_SYNC_ERRORS[error.code] || R2_SYNC_ERRORS.r2_layout_invalid, retryable: false };
  if (error instanceof R2RequestError) return r2SafeError(classifyR2Failure(error));
  if (code && /^r2_/.test(code)) return r2SafeError(code);
  if (code && ["configuration_incomplete", "configuration_invalid"].includes(code)) return r2SafeError(code);
  return r2SafeError("r2_unexpected_response");
}

function sha256Hex(value) { return createHash("sha256").update(value).digest("hex"); }

export function defaultR2SyncState() { return defaultState(); }

function defaultState() {
  return {
    version: STATE_VERSION, enabled: false, paused: false, pausedReason: null, epoch: 0, target: null, installationId: null,
    remote: null, phase: "disabled", candidate: null, retry: { attempts: 0, at: null }, lastCompleted: null,
    lastVerifiedAt: null, lastFullHashAt: null, lastRemoteCheckAt: null, lastSweepAt: null, verifyCursor: 0,
    gc: [], conflict: null, lastError: null, driveRetiredAt: null, firstSnapshotPending: false, restoreTransactionId: null,
    previousMode: null,
  };
}

function isPlainObject(value) { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }

function validState(value) {
  return isPlainObject(value) && value.version === STATE_VERSION && typeof value.enabled === "boolean" && typeof value.paused === "boolean"
    && Number.isSafeInteger(value.epoch) && value.epoch >= 0 && Array.isArray(value.gc) && isPlainObject(value.retry)
    && (value.remote === null || (isPlainObject(value.remote) && typeof value.remote.snapshotId === "string"))
    && (value.target === null || (isPlainObject(value.target) && /^[a-f0-9]{64}$/.test(value.target.targetFingerprint || "")))
    && (value.candidate === null || (isPlainObject(value.candidate) && Array.isArray(value.candidate.uploaded)));
}

export function r2PrivatePaths(dataDir) {
  const root = path.resolve(dataDir);
  const dir = path.join(root, R2_PRIVATE_DIRECTORY);
  return {
    root, dir,
    state: path.join(dir, "sync-state.json"),
    remoteManifest: path.join(dir, "remote-manifest.json"),
    hashCache: path.join(dir, "hash-cache.json"),
    lock: path.join(dir, "sync.lock"),
    uploads: path.join(dir, "uploads"),
    stage: path.join(dir, "stage"),
    restore: path.join(dir, "restore"),
  };
}

async function ensurePrivateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new R2SyncError("sync_state_invalid");
}

async function writeJsonAtomic(file, value) {
  await ensurePrivateDir(path.dirname(file));
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    for (let attempt = 0; ; attempt += 1) {
      try { await rename(temporary, file); break; }
      catch (error) {
        // Windows: a reader holding the file makes the rename fail briefly.
        if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt >= 10) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** Reads the persisted state. Missing → default; corrupt → `sync_state_invalid` (the file is preserved). */
export async function readR2SyncState(dataDir) {
  const file = r2PrivatePaths(dataDir).state;
  let text;
  try { text = await readFile(file, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return defaultState(); throw new R2SyncError("sync_state_invalid", { cause: error }); }
  let value;
  try { value = JSON.parse(text); } catch (cause) { throw new R2SyncError("sync_state_invalid", { cause }); }
  if (!validState(value)) throw new R2SyncError("sync_state_invalid");
  return { ...defaultState(), ...value };
}

export async function writeR2SyncState(dataDir, state) {
  if (!validState(state)) throw new R2SyncError("sync_state_invalid");
  await writeJsonAtomic(r2PrivatePaths(dataDir).state, state);
}

/** Read-modify-write of the persisted state (callers serialize with the worker). */
export async function updateR2SyncState(dataDir, mutator) {
  const state = await readR2SyncState(dataDir);
  await mutator(state);
  await writeR2SyncState(dataDir, state);
  return state;
}

export async function readRemoteManifest(dataDir) {
  try { return validateManifest(JSON.parse(await readFile(r2PrivatePaths(dataDir).remoteManifest, "utf8"))); }
  catch { return null; }
}

export async function writeRemoteManifest(dataDir, manifest) {
  await writeJsonAtomic(r2PrivatePaths(dataDir).remoteManifest, manifest);
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** Cross-process lock for one cycle. Returns a release function, or null when another live process holds it. */
async function acquireSyncLock(file) {
  await ensurePrivateDir(path.dirname(file));
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const handle = await open(file, "wx", 0o600);
      const owner = randomUUID();
      try { await handle.writeFile(JSON.stringify({ pid: process.pid, owner, createdAt: Date.now() })); }
      finally { await handle.close(); }
      return async () => {
        try {
          const current = JSON.parse(await readFile(file, "utf8"));
          if (current.owner === owner) await unlink(file);
        } catch { /* already gone */ }
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let holder = null;
      try { holder = JSON.parse(await readFile(file, "utf8")); } catch { holder = null; }
      if (holder && processAlive(holder.pid) && holder.pid !== process.pid) return null;
      if (holder?.pid === process.pid) return null;
      await unlink(file).catch(() => {});
    }
  }
  return null;
}

/** A stream that hashes what passes through and reports cumulative bytes. */
function hashingStream(onBytes) {
  const hash = createHash("sha256");
  let sent = 0;
  const stream = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      sent += chunk.length;
      onBytes?.(sent);
      callback(null, chunk);
    },
  });
  stream.digest = () => hash.digest("hex");
  stream.sent = () => sent;
  return stream;
}

async function mapPool(items, concurrency, fn, signal) {
  let index = 0;
  let failure = null;
  async function runner() {
    while (index < items.length && !failure) {
      if (signal?.aborted) throw signal.reason || new Error("aborted");
      const item = items[index++];
      try { await fn(item); } catch (error) { failure ||= error; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runner));
  if (failure) throw failure;
}

/**
 * The worker. `getConfig()` returns `readCloudflareR2Config(...)`;
 * `clientFactory(config)` returns an `R2Client` (cloudflare-r2-client.mjs).
 */
export function createR2SyncWorker({
  dataDir, getConfig, clientFactory, now = Date.now, random = Math.random, intervals = {}, limits = {},
  log = (line) => console.warn(line), sendChecksums = true, hostname,
} = {}) {
  if (!dataDir || typeof getConfig !== "function" || typeof clientFactory !== "function") throw new TypeError("dataDir, getConfig and clientFactory are required");
  const timing = { ...R2_SYNC_DEFAULTS, ...intervals };
  const size = { ...R2_SYNC_LIMITS, ...limits };
  const paths = r2PrivatePaths(dataDir);
  const tracker = createTransferTracker({ now });
  const firstSnapshotListeners = new Set();
  let chain = Promise.resolve();
  let activeRun = null;
  let runController = null;
  let liveEpoch = null;
  let started = false;
  let stopping = false;
  let stopPromise = null;
  let scanTimer = null;
  let debounceTimer = null;
  let debounceFirstAt = null;
  let unsubscribeWritten = null;
  let rerunRequested = false;
  let cachedClient = null;
  let cachedClientKey = null;
  let phaseLabel = null;
  let lastStateError = null;
  // Synchronous answer for the Settings plugin; refreshed on every state read.
  let lastKnownEnabled = false;

  function serialize(task) {
    const next = chain.then(task, task);
    chain = next.catch(() => {});
    return next;
  }

  function clientFor(config) {
    const key = JSON.stringify([config.endpoint, config.values.bucket, config.credentials.accessKeyId, sha256Hex(config.credentials.secretAccessKey)]);
    if (cachedClientKey !== key) {
      cachedClient?.destroy?.();
      cachedClient = clientFactory(config);
      cachedClientKey = key;
    }
    return cachedClient;
  }

  async function readState() {
    try { const state = await readR2SyncState(dataDir); lastStateError = null; lastKnownEnabled = state.enabled; return state; }
    catch (error) { lastStateError = error; throw error; }
  }
  const writeState = (state) => writeR2SyncState(dataDir, state);

  function assertEpoch(epoch) {
    if (stopping || liveEpoch !== epoch || runController?.signal.aborted) throw new R2SyncError("stale_epoch", { retryable: true });
  }

  async function updateState(mutator) {
    const state = await readState();
    const result = await mutator(state);
    await writeState(state);
    return result ?? state;
  }

  // -------------------------------------------------------------------------
  // Remote reads.

  async function readHead(client, prefix, signal) {
    const object = await client.getJson(headKey(prefix), { maxBytes: MAX_HEAD_BYTES, signal });
    if (!object) return null;
    return { value: validateHead(object.value, { prefix }), etag: object.etag };
  }

  async function readManifest(client, prefix, head, signal) {
    const object = await client.getJson(head.value.manifestKey, { maxBytes: MAX_MANIFEST_BYTES, signal });
    if (!object) throw new R2LayoutError("r2_layout_invalid", "manifest missing");
    if (sha256Hex(object.bytes) !== head.value.manifestSha256) throw new R2LayoutError("r2_layout_invalid", "manifest hash");
    return validateManifest(object.value);
  }

  async function ensureMarker(client, prefix, signal) {
    const existing = await client.getJson(markerKey(prefix), { maxBytes: MAX_MARKER_BYTES, signal });
    if (existing) { validateMarker(existing.value); return; }
    try { await client.putObject(markerKey(prefix), layoutBytes(createMarker(now())), { contentType: "application/json", ifNoneMatch: "*", signal }); }
    catch (error) {
      if (error?.code !== "r2_precondition_failed") throw error;
      const raced = await client.getJson(markerKey(prefix), { maxBytes: MAX_MARKER_BYTES, signal });
      validateMarker(raced?.value);
    }
  }

  // -------------------------------------------------------------------------
  // Uploads.

  async function uploadSingle({ client, key, file, entry, signal, onBytes }) {
    const source = createReadStream(file);
    const hashing = hashingStream(onBytes);
    // The SDK consumes `hashing`; a vanished source must fail the PUT, never
    // become an unhandled stream error.
    hashing.on("error", () => {});
    source.on("error", (error) => hashing.destroy(error));
    source.pipe(hashing);
    try {
      await client.putObject(key, hashing, {
        contentLength: entry.size, contentType: "application/octet-stream",
        checksumSha256: sendChecksums ? entry.sha256 : undefined,
        metadata: { sha256: entry.sha256, size: String(entry.size) }, signal,
      });
    } catch (error) {
      if (error instanceof R2RequestError && error.status === 400 && ["BadDigest", "InvalidDigest", "XAmzContentSHA256Mismatch", "IncompleteBody"].includes(error.s3Code)) {
        throw new R2SyncError("local_changed", { retryable: true });
      }
      // A file that changed size while streaming breaks the request itself:
      // tell it apart from a real network failure by its current bytes.
      if (!signal?.aborted) {
        const current = await hashArchiveFile(file).catch(() => null);
        if (!current || current.sha256 !== entry.sha256) throw new R2SyncError("local_changed", { retryable: true });
      }
      throw error;
    } finally { source.destroy(); }
    if (hashing.sent() !== entry.size || hashing.digest() !== entry.sha256) {
      // The server did not verify our checksum: never leave wrong bytes under a content address.
      await client.deleteObject(key, { signal }).catch(() => {});
      throw new R2SyncError("local_changed", { retryable: true });
    }
  }

  async function readSession(sha) {
    try {
      const value = JSON.parse(await readFile(path.join(paths.uploads, `${sha}.json`), "utf8"));
      if (isPlainObject(value) && typeof value.uploadId === "string" && Array.isArray(value.parts)) return value;
    } catch { /* none */ }
    return null;
  }
  const writeSession = (sha, session) => writeJsonAtomic(path.join(paths.uploads, `${sha}.json`), session);
  const removeSession = (sha) => rm(path.join(paths.uploads, `${sha}.json`), { force: true });

  async function uploadMultipart({ client, key, file, entry, signal, onBytes }) {
    const partSize = size.partSize;
    const partCount = Math.ceil(entry.size / partSize);
    let session = await readSession(entry.sha256);
    if (session && (session.key !== key || session.partSize !== partSize || session.size !== entry.size)) {
      await client.abortMultipart({ key: session.key, uploadId: session.uploadId, signal }).catch(() => {});
      await removeSession(entry.sha256);
      session = null;
    }
    if (session) {
      const listed = await client.listParts({ key, uploadId: session.uploadId, signal });
      if (!listed) { await removeSession(entry.sha256); session = null; }
      else {
        const expectedSize = (n) => (n < partCount ? partSize : entry.size - partSize * (partCount - 1));
        session.parts = listed.filter((part) => part.partNumber >= 1 && part.partNumber <= partCount && part.size === expectedSize(part.partNumber)).map((part) => ({ n: part.partNumber, etag: part.etag }));
        await writeSession(entry.sha256, session);
      }
    }
    if (!session) {
      const { uploadId } = await client.createMultipart(key, { metadata: { sha256: entry.sha256, size: String(entry.size) }, signal });
      session = { key, uploadId, partSize, size: entry.size, parts: [] };
      await writeSession(entry.sha256, session);
    }
    const done = new Map(session.parts.map((part) => [part.n, part.etag]));
    const sentPerPart = new Map();
    const report = () => onBytes?.([...sentPerPart.values()].reduce((a, b) => a + b, 0));
    for (const n of done.keys()) sentPerPart.set(n, n < partCount ? partSize : entry.size - partSize * (partCount - 1));
    report();
    const todo = [];
    for (let n = 1; n <= partCount; n += 1) if (!done.has(n)) todo.push(n);
    let persist = Promise.resolve();
    await mapPool(todo, size.partConcurrency, async (n) => {
      const start = (n - 1) * partSize;
      const end = Math.min(entry.size, start + partSize) - 1;
      const length = end - start + 1;
      const buffer = Buffer.alloc(length);
      const handle = await open(file, "r");
      try {
        let offset = 0;
        while (offset < length) {
          const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
          if (!bytesRead) throw new R2SyncError("local_changed", { retryable: true });
          offset += bytesRead;
        }
      } finally { await handle.close(); }
      const { etag } = await client.uploadPart({ key, uploadId: session.uploadId, partNumber: n, body: buffer, contentLength: length, signal });
      sentPerPart.set(n, length);
      report();
      done.set(n, etag);
      persist = persist.then(() => writeSession(entry.sha256, { ...session, parts: [...done.entries()].sort((a, b) => a[0] - b[0]).map(([pn, et]) => ({ n: pn, etag: et })) }));
      await persist;
    }, signal);
    // The parts were read independently: prove the whole file still has the expected hash.
    const digest = await hashArchiveFile(file);
    if (digest.sha256 !== entry.sha256 || digest.size !== entry.size) {
      await client.abortMultipart({ key, uploadId: session.uploadId, signal }).catch(() => {});
      await removeSession(entry.sha256);
      throw new R2SyncError("local_changed", { retryable: true });
    }
    const parts = [...done.entries()].sort((a, b) => a[0] - b[0]).map(([partNumber, etag]) => ({ partNumber, etag }));
    try {
      await client.completeMultipart({ key, uploadId: session.uploadId, parts, signal });
    } catch (error) {
      // Lost acknowledgement: the object may already be complete.
      const head = await client.headObject(key, { signal }).catch(() => null);
      if (!(head && head.metadata?.sha256 === entry.sha256)) {
        if (error?.code === "r2_upload_not_found") await removeSession(entry.sha256);
        throw error;
      }
    }
    await removeSession(entry.sha256);
  }

  async function uploadBlob(context, entry, sourceFile) {
    const { client, prefix, signal } = context;
    if (entry.size > size.maxFileBytes) throw new R2SyncError("file_too_large");
    const key = objectKey(prefix, entry.sha256);
    const onBytes = (sent) => tracker.progress(entry.sha256, sent);
    if (entry.size > size.multipartThreshold) await uploadMultipart({ client, key, file: sourceFile, entry, signal, onBytes });
    else await uploadSingle({ client, key, file: sourceFile, entry, signal, onBytes });
    tracker.fileDone(entry.sha256, entry.size);
  }

  // -------------------------------------------------------------------------
  // Candidate staging.

  async function stageCatalogs(snapshotId, inventory) {
    const directory = path.join(paths.stage, snapshotId);
    await rm(directory, { recursive: true, force: true });
    await ensurePrivateDir(directory);
    const byPath = new Map(inventory.files.map((file) => [file.path, file]));
    for (const name of ARCHIVE_CATALOGS) {
      const entry = byPath.get(name);
      if (!entry) continue;
      const target = path.join(directory, name);
      await copyFile(await resolveArchiveFile(dataDir, name), target);
      const digest = await hashArchiveFile(target);
      if (digest.sha256 !== entry.sha256 || digest.size !== entry.size) throw new R2SyncError("local_changed", { retryable: true });
    }
    return directory;
  }

  async function pruneStage(keep = null) {
    let names = [];
    try { names = await readdir(paths.stage); } catch { return; }
    for (const name of names) if (name !== keep) await rm(path.join(paths.stage, name), { recursive: true, force: true }).catch(() => {});
  }

  // -------------------------------------------------------------------------
  // GC and verification.

  async function collectGarbage(context, state, manifest) {
    const { client, signal } = context;
    const referenced = new Set([...manifestHashes(manifest)].map((sha) => objectKey(context.prefix, sha)));
    referenced.add(manifestKey(context.prefix, state.remote.snapshotId));
    const keep = [];
    for (const entry of state.gc) {
      const ripe = now() - entry.unreferencedAt >= timing.gcGraceMs && entry.afterSnapshotId !== state.remote.snapshotId;
      if (referenced.has(entry.key)) continue; // referenced again: drop from the queue
      if (!ripe) { keep.push(entry); continue; }
      try { await client.deleteObject(entry.key, { signal }); }
      catch (error) { if (signal?.aborted) throw error; keep.push(entry); }
    }
    state.gc = keep;
    if (!state.lastSweepAt || now() - state.lastSweepAt >= timing.sweepIntervalMs) {
      const candidateKeys = new Set((state.candidate?.uploaded || []).map((sha) => objectKey(context.prefix, sha)));
      const queued = new Set(state.gc.map((entry) => entry.key));
      for (const listPrefix of [objectsPrefix(context.prefix), manifestsPrefix(context.prefix)]) {
        const keys = await client.listAllKeys({ prefix: listPrefix, signal });
        for (const item of keys) {
          const known = hashFromObjectKey(context.prefix, item.key) || snapshotIdFromManifestKey(context.prefix, item.key);
          if (!known || referenced.has(item.key) || candidateKeys.has(item.key) || queued.has(item.key)) continue;
          if (item.lastModified && now() - item.lastModified < timing.gcGraceMs) continue;
          await client.deleteObject(item.key, { signal }).catch((error) => { if (signal?.aborted) throw error; });
        }
      }
      state.lastSweepAt = now();
    }
  }

  async function verifyRemoteSample(context, state, manifest, inventory) {
    if (state.lastVerifiedAt && now() - state.lastVerifiedAt < timing.verifyIntervalMs) return;
    const blobs = [...new Map(manifest.files.map((file) => [file.sha256, file])).values()];
    if (!blobs.length) { state.lastVerifiedAt = now(); return; }
    const sampleSize = Math.max(1, Math.ceil(blobs.length / 7));
    const start = (state.verifyCursor || 0) % blobs.length;
    const localByHash = new Map(inventory.files.map((file) => [file.sha256, file]));
    for (let i = 0; i < Math.min(sampleSize, blobs.length); i += 1) {
      const entry = blobs[(start + i) % blobs.length];
      const head = await context.client.headObject(objectKey(context.prefix, entry.sha256), { signal: context.signal });
      const metaSize = head ? Number(head.metadata?.size) : NaN;
      const sizeOk = head && (Number.isFinite(metaSize) ? metaSize === entry.size : head.size === entry.size);
      if (sizeOk) continue;
      const local = localByHash.get(entry.sha256);
      if (!local) continue; // nothing to re-upload from; the next publish replaces the manifest
      tracker.begin({ direction: "upload", files: 1, bytes: local.size });
      await uploadBlob(context, local, await resolveArchiveFile(dataDir, local.path));
      tracker.end();
    }
    state.verifyCursor = (start + sampleSize) % blobs.length;
    state.lastVerifiedAt = now();
  }

  // -------------------------------------------------------------------------
  // The cycle.

  function failureState(state, error) {
    const safe = r2SyncSafeError(error);
    state.lastError = { ...safe, at: new Date(now()).toISOString() };
    if (safe.retryable) {
      const attempts = (state.retry?.attempts || 0) + 1;
      const delay = Math.min(timing.retryMaxMs, timing.retryBaseMs * 2 ** (attempts - 1));
      state.retry = { attempts, at: now() + Math.round(delay * (0.5 + random() * 0.5)) };
      state.phase = "retry_wait";
    } else {
      state.retry = { attempts: (state.retry?.attempts || 0) + 1, at: null };
      state.phase = "error";
      state.fatalConfig = state.target?.credentialFingerprint ? `${state.target.targetFingerprint}:${state.target.credentialFingerprint}` : null;
    }
  }

  function enterConflict(state, remoteHead) {
    state.paused = true;
    state.pausedReason = "conflict";
    state.phase = "conflict";
    state.conflict = {
      detectedAt: new Date(now()).toISOString(),
      remoteWriterLabel: remoteHead?.value?.writer?.label || null,
      remotePublishedAt: remoteHead?.value?.publishedAt || null,
      remoteFileCount: Number.isSafeInteger(remoteHead?.value?.fileCount) ? remoteHead.value.fileCount : null,
      remoteMissing: !remoteHead,
    };
  }

  async function cycle({ force = false } = {}) {
    let state = await readState();
    if (!state.enabled || state.paused || state.conflict || state.restoreTransactionId) return;
    if (!force && state.retry?.at && state.retry.at > now()) return;
    const config = getConfig();
    if (!config?.configured) {
      state.lastError = { ...r2SafeError(config?.state === "configuration_invalid" ? "configuration_invalid" : "configuration_incomplete"), at: new Date(now()).toISOString() };
      state.phase = "error";
      await writeState(state);
      return;
    }
    const fingerprints = r2Fingerprints(config);
    if (state.target?.targetFingerprint && state.target.targetFingerprint !== fingerprints.targetFingerprint) {
      state.paused = true;
      state.pausedReason = "target_changed";
      state.phase = "paused";
      state.lastError = { code: "target_changed", message: R2_SYNC_ERRORS.target_changed, retryable: false, at: new Date(now()).toISOString() };
      await writeState(state);
      return;
    }
    // A fatal error waits for a configuration change or "Sincronizza ora".
    if (!force && state.phase === "error" && state.lastError && !state.lastError.retryable) {
      const configKey = `${fingerprints.targetFingerprint}:${fingerprints.credentialFingerprint}`;
      if (state.fatalConfig === configKey) return;
    }
    if ((await archiveMaintenanceStatus(dataDir)).active) return;
    state.target = { ...(state.target || {}), ...fingerprints };
    const epoch = state.epoch;
    liveEpoch = epoch;
    const signal = runController.signal;
    const client = clientFor(config);
    const prefix = config.keyPrefix;
    const context = { client, prefix, signal };
    const installation = await readInstallationId(dataDir, { hostname });
    state.installationId = installation.installationId;

    const cache = await createFileHashCache({ file: paths.hashCache }).load();
    if (!state.lastFullHashAt || now() - state.lastFullHashAt >= timing.fullHashIntervalMs) {
      cache.clear();
      state.lastFullHashAt = now();
    }
    phaseLabel = "scanning";
    let inventory = await buildArchiveInventory(dataDir, { hashCache: cache });
    await cache.flush();
    assertEpoch(epoch);
    let fingerprint = filesFingerprint(inventory);
    const remoteCheckDue = force || !state.lastRemoteCheckAt || now() - state.lastRemoteCheckAt >= timing.remoteCheckMs;
    const unchanged = state.lastCompleted?.fingerprint === fingerprint && !state.candidate;
    if (unchanged && state.firstSnapshotPending && state.lastCompleted) {
      // Retry the first-snapshot hooks (Drive retirement) without any traffic.
      state.firstSnapshotPending = false;
      await writeState(state);
      await notifyFirstSnapshot(state.lastCompleted.snapshotId);
      state = await readState();
    }
    if (unchanged && !remoteCheckDue) {
      state.phase = "idle";
      if (!state.firstSnapshotPending) state.lastError = null;
      state.retry = { attempts: 0, at: null };
      await writeState(state);
      return;
    }

    // Pointer check (Class B): a different ETag means another writer.
    const head = await readHead(client, prefix, signal);
    assertEpoch(epoch);
    state.lastRemoteCheckAt = now();
    if ((state.remote?.headEtag ?? null) !== (head?.etag ?? null)) {
      enterConflict(state, head);
      await writeState(state);
      return;
    }
    const knownManifest = state.remote ? await readRemoteManifest(dataDir) : null;
    if (state.remote && !knownManifest) {
      // Our copy of the published manifest is gone: read it back (never assume an empty bucket).
      const fetched = await readManifest(client, prefix, head, signal);
      await writeRemoteManifest(dataDir, fetched);
    }
    const remoteManifest = state.remote ? (knownManifest || await readRemoteManifest(dataDir)) : null;

    if (unchanged) {
      if (remoteManifest) {
        await verifyRemoteSample(context, state, remoteManifest, inventory);
        await collectGarbage(context, state, remoteManifest);
      }
      state.phase = "idle";
      // A pending Drive retirement keeps its error visible until it succeeds.
      if (!state.firstSnapshotPending) state.lastError = null;
      state.retry = { attempts: 0, at: null };
      await writeState(state);
      return;
    }

    await ensureMarker(client, prefix, signal);
    assertEpoch(epoch);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      // Candidate: staged catalogs + structural validation, persisted before any remote write.
      const snapshotId = state.candidate?.inventoryFingerprint === fingerprint ? state.candidate.snapshotId : newSnapshotId(now());
      const uploaded = new Set(state.candidate?.uploaded || []);
      let stageDir;
      try { stageDir = await stageCatalogs(snapshotId, inventory); }
      catch (error) {
        if (error?.code !== "local_changed") throw error;
        inventory = await buildArchiveInventory(dataDir, { hashCache: cache });
        fingerprint = filesFingerprint(inventory);
        continue;
      }
      const validation = await validateArchiveSnapshot({ catalogDir: stageDir, inventory });
      if (!validation.valid) throw new R2SyncError("archive_invalid", { retryable: true });
      const known = new Set(remoteManifest ? manifestHashes(remoteManifest) : []);
      const byHash = new Map();
      for (const file of inventory.files) if (!known.has(file.sha256) && !uploaded.has(file.sha256) && !byHash.has(file.sha256)) byHash.set(file.sha256, file);
      const pending = [...byHash.values()];
      state.candidate = { snapshotId, inventoryFingerprint: fingerprint, uploaded: [...uploaded] };
      state.phase = "syncing";
      await writeState(state);
      await pruneStage(snapshotId);

      const uniqueTotal = new Set(inventory.files.map((file) => file.sha256)).size;
      tracker.begin({ direction: "upload", files: pending.length, bytes: pending.reduce((sum, file) => sum + file.size, 0), skippedFiles: uniqueTotal - pending.length });
      phaseLabel = "transferring";
      let persistChain = Promise.resolve();
      let changed = false;
      try {
        await mapPool(pending, size.uploadConcurrency, async (entry) => {
          const source = ARCHIVE_CATALOGS.includes(entry.path) ? path.join(stageDir, entry.path) : await resolveArchiveFile(dataDir, entry.path);
          try { await uploadBlob(context, entry, source); }
          catch (error) {
            if (error?.code === "local_changed" || error?.code === "ENOENT") { changed = true; return; }
            throw error;
          }
          assertEpoch(epoch);
          uploaded.add(entry.sha256);
          state.candidate.uploaded = [...uploaded];
          persistChain = persistChain.then(() => writeState(state));
          await persistChain;
        }, signal);
      } finally { await persistChain.catch(() => {}); }
      assertEpoch(epoch);

      // Second enumeration: the candidate must still be the archive.
      tracker.phase("verifying");
      phaseLabel = "verifying";
      const after = await buildArchiveInventory(dataDir, { hashCache: cache });
      await cache.flush();
      const afterFingerprint = filesFingerprint(after);
      if (changed || afterFingerprint !== fingerprint) {
        inventory = after;
        fingerprint = afterFingerprint;
        state.candidate = { snapshotId: newSnapshotId(now()), inventoryFingerprint: fingerprint, uploaded: [...uploaded] };
        await writeState(state);
        continue;
      }

      // Publish: manifest (immutable), then the pointer (conditional), then re-read.
      tracker.phase("publishing");
      phaseLabel = "publishing";
      state.phase = "publishing";
      await writeState(state);
      if ((await archiveMaintenanceStatus(dataDir)).active) throw new R2SyncError("archive_maintenance", { retryable: true });
      const manifest = manifestFromInventory(inventory);
      const manifestBytes = layoutBytes(manifest);
      const mKey = manifestKey(prefix, snapshotId);
      try { await client.putObject(mKey, manifestBytes, { contentType: "application/json", ifNoneMatch: "*", checksumSha256: sendChecksums ? sha256Hex(manifestBytes) : undefined, signal }); }
      catch (error) {
        if (error?.code !== "r2_precondition_failed") throw error;
        const existing = await client.getJson(mKey, { maxBytes: MAX_MANIFEST_BYTES, signal });
        if (!existing || !Buffer.from(existing.bytes).equals(manifestBytes)) throw new R2LayoutError("r2_layout_invalid", "manifest collision");
      }
      assertEpoch(epoch);
      const headValue = createHead({ prefix, snapshotId, manifestBytes, manifest, archiveGeneration: await stagedGeneration(stageDir), writer: { installationId: installation.installationId, label: installation.label }, now: now() });
      const headBytes = layoutBytes(headValue);
      let published = false;
      try {
        await client.putObject(headKey(prefix), headBytes, {
          contentType: "application/json", signal,
          ...(state.remote?.headEtag ? { ifMatch: state.remote.headEtag } : { ifNoneMatch: "*" }),
        });
        published = true;
      } catch (error) {
        if (error?.code !== "r2_precondition_failed" && !(error instanceof R2RequestError && error.network && !error.aborted)) throw error;
        // Lost ack or a retried write: the pointer decides.
      }
      const confirmed = await readHead(client, prefix, signal);
      if (!confirmed || confirmed.value.snapshotId !== snapshotId) {
        if (published) throw new R2LayoutError("r2_layout_invalid", "pointer not confirmed");
        enterConflict(state, confirmed);
        tracker.end();
        await writeState(state);
        return;
      }
      // Committed remotely: from here only local bookkeeping.
      const previousManifest = remoteManifest;
      const previousSnapshotId = state.remote?.snapshotId || null;
      const newHashes = manifestHashes(manifest);
      const gc = state.gc.filter((entry) => !newHashes.has(hashFromObjectKey(prefix, entry.key)));
      if (previousManifest) {
        const queued = new Set(gc.map((entry) => entry.key));
        for (const file of previousManifest.files) {
          if (newHashes.has(file.sha256)) continue;
          const key = objectKey(prefix, file.sha256);
          if (!queued.has(key)) { gc.push({ key, size: file.size, unreferencedAt: now(), afterSnapshotId: snapshotId }); queued.add(key); }
        }
        if (previousSnapshotId) gc.push({ key: manifestKey(prefix, previousSnapshotId), size: 0, unreferencedAt: now(), afterSnapshotId: snapshotId });
      }
      await writeRemoteManifest(dataDir, manifest);
      state = { ...state, gc };
      state.remote = { headEtag: confirmed.etag, snapshotId, manifestSha256: headValue.manifestSha256, publishedAt: headValue.publishedAt, fileCount: headValue.fileCount, totalBytes: headValue.totalBytes, writerIsThisInstallation: true };
      state.lastCompleted = { snapshotId, completedAt: new Date(now()).toISOString(), fileCount: headValue.fileCount, totalBytes: headValue.totalBytes, fingerprint };
      state.candidate = null;
      state.phase = "idle";
      state.lastError = null;
      state.retry = { attempts: 0, at: null };
      const notifyFirst = state.firstSnapshotPending === true;
      state.firstSnapshotPending = false;
      await writeState(state);
      tracker.end();
      await pruneStage();
      if (notifyFirst) await notifyFirstSnapshot(snapshotId);
      try {
        const latest = await readState();
        await collectGarbage(context, latest, manifest);
        await writeState(latest);
      } catch (error) { if (signal.aborted) throw error; }
      return;
    }
    // The archive kept changing: try again later (debounce keeps this rare).
    tracker.end();
    rerunRequested = true;
  }

  /** Runs the first-snapshot listeners; a failure is reported and retried on the next cycle. */
  async function notifyFirstSnapshot(snapshotId) {
    for (const listener of [...firstSnapshotListeners]) {
      try { await listener({ snapshotId }); }
      catch (error) {
        await updateState((s) => {
          s.lastError = { ...r2SyncSafeError({ code: error?.code || "drive_disable_failed" }), retryable: true, at: new Date(now()).toISOString() };
          s.firstSnapshotPending = true;
        });
      }
    }
  }

  // The generation of the staged metadata catalog (0 when absent).
  async function stagedGeneration(stageDir) {
    try {
      const value = JSON.parse(await readFile(path.join(stageDir, "archive-metadata.json"), "utf8")).archiveGeneration;
      return Number.isSafeInteger(value) && value >= 0 ? value : 0;
    } catch { return 0; }
  }

  async function runCycle({ force = false } = {}) {
    if (stopping) return getSafeStatus();
    return serialize(async () => {
      if (stopping) return getSafeStatus();
      const release = await acquireSyncLock(paths.lock).catch(() => null);
      if (!release) return getSafeStatus();
      runController = new AbortController();
      const run = (async () => {
        try { await cycle({ force }); }
        catch (error) {
          tracker.end();
          if (error?.code === "stale_epoch" || runController.signal.aborted) return;
          if (error?.code === "sync_state_invalid") { log(`[cloudflare-r2] sync state is invalid; it is preserved and the sync waits`); return; }
          try {
            const state = await readState();
            failureState(state, error);
            await writeState(state);
            log(`[cloudflare-r2] sync cycle failed: ${state.lastError.code}${error instanceof R2RequestError ? ` (${error.operation}${error.status ? ` HTTP ${error.status}` : ""}${error.s3Code ? ` ${error.s3Code}` : ""}${error.network ? " network" : ""})` : ""}`);
          } catch { /* state unreadable: reported by status */ }
        } finally {
          phaseLabel = null;
        }
      })();
      activeRun = run;
      try { await run; }
      finally {
        activeRun = null;
        runController = null;
        liveEpoch = null;
        await release().catch(() => {});
      }
      if (rerunRequested && !stopping) {
        rerunRequested = false;
        scheduleDebounced();
      }
      return getSafeStatus();
    });
  }

  function scheduleDebounced() {
    if (stopping || !started) return;
    const at = now();
    debounceFirstAt ??= at;
    const wait = Math.max(0, Math.min(timing.debounceMs, debounceFirstAt + timing.maxDebounceMs - at));
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      debounceFirstAt = null;
      void runCycle().catch(() => {});
    }, wait);
    debounceTimer.unref?.();
  }

  async function abortActive() {
    runController?.abort(new R2SyncError("stale_epoch", { retryable: true }));
    if (activeRun) await activeRun.catch(() => {});
  }

  // -------------------------------------------------------------------------
  // Status.

  function stateLabel(state) {
    if (!state.enabled) return "disabled";
    if (state.conflict) return "conflict";
    if (state.paused) return "paused";
    if (phaseLabel === "publishing") return "publishing";
    if (phaseLabel === "transferring" || phaseLabel === "verifying") return "syncing";
    if (phaseLabel === "scanning") return "scanning";
    if (state.phase === "retry_wait" && state.retry?.at) return "retry_wait";
    if (state.phase === "error") return "error";
    return "idle";
  }

  async function getSafeStatus() {
    let state;
    try { state = await readState(); }
    catch (error) {
      return { enabled: false, paused: true, pending: false, state: "error", transfer: null, lastCompletedAt: null, lastCompleted: null, remote: null, conflict: null, retryAt: null, error: r2SyncSafeError(error), outageNotice: null, driveRetiredAt: null };
    }
    const transfer = tracker.snapshot();
    const label = stateLabel(state);
    const error = state.lastError ? { code: state.lastError.code, message: state.lastError.message, retryable: Boolean(state.lastError.retryable) } : null;
    const offline = state.enabled && error && ["r2_unreachable", "r2_unavailable"].includes(error.code);
    const gcBytes = state.gc.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0);
    return {
      enabled: state.enabled,
      paused: state.paused,
      pausedReason: state.pausedReason || null,
      pending: Boolean(state.candidate) || Boolean(transfer),
      state: label,
      transfer,
      lastCompletedAt: state.lastCompleted?.completedAt || null,
      lastCompleted: state.lastCompleted ? { completedAt: state.lastCompleted.completedAt, fileCount: state.lastCompleted.fileCount, totalBytes: state.lastCompleted.totalBytes } : null,
      remote: state.remote ? {
        fileCount: state.remote.fileCount ?? null, totalBytes: state.remote.totalBytes ?? null, publishedAt: state.remote.publishedAt || null,
        writerIsThisInstallation: state.remote.writerIsThisInstallation !== false, storageBytes: (state.remote.totalBytes || 0) + gcBytes,
      } : null,
      conflict: state.conflict ? {
        detectedAt: state.conflict.detectedAt, remoteWriterLabel: state.conflict.remoteWriterLabel,
        remotePublishedAt: state.conflict.remotePublishedAt, remoteFileCount: state.conflict.remoteFileCount,
      } : null,
      retryAt: state.retry?.at && label === "retry_wait" ? new Date(state.retry.at).toISOString() : null,
      error,
      outageNotice: offline ? R2_OUTAGE_NOTICE : null,
      driveRetiredAt: state.driveRetiredAt || null,
    };
  }

  // -------------------------------------------------------------------------
  // Lifecycle and internal API for the archive manager (Feature 04).

  function start() {
    if (started || stopping) return;
    started = true;
    unsubscribeWritten = onArchiveWritten(dataDir, () => scheduleDebounced());
    scanTimer = setInterval(() => { void runCycle().catch(() => {}); }, timing.scanIntervalMs);
    scanTimer.unref?.();
    void ensureArchiveRecovered(dataDir).then(() => runCycle(), () => {}).catch(() => {});
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopping = true;
    if (scanTimer) clearInterval(scanTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    scanTimer = debounceTimer = null;
    unsubscribeWritten?.();
    stopPromise = (async () => {
      runController?.abort(new R2SyncError("stale_epoch", { retryable: true }));
      if (activeRun) {
        let timer;
        await Promise.race([activeRun.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, timing.stopTimeoutMs); timer.unref?.(); })]);
        clearTimeout(timer);
      }
      cachedClient?.destroy?.();
      cachedClient = null;
    })();
    return stopPromise;
  }

  /** Stops the current cycle and pauses (keeps `enabled`). Returns the previous mode. */
  async function pauseAndDrain() {
    await abortActive();
    return serialize(async () => {
      const state = await readState();
      const previous = { enabled: state.enabled, paused: state.paused };
      state.paused = true;
      state.pausedReason = state.pausedReason || "archive_decision";
      state.epoch += 1;
      await writeState(state);
      tracker.end();
      return previous;
    });
  }

  /**
   * Before a web import of a local backup replaces the archive
   * (docs/local-backup-feature-06.md, rule 4): stops the current cycle and,
   * when the sync is enabled, persists `paused: true` with
   * `pausedReason: "local_import"` right away, so a crash during the swap
   * leaves it paused and the user chooses which copy to keep through the
   * activation preview (`activate()` clears the reason). Returns the previous
   * mode `{ enabled, paused, pausedReason }` for `restoreAfterLocalImport`.
   */
  async function pauseForLocalImport() {
    await abortActive();
    return serialize(async () => {
      const state = await readState();
      const previous = { enabled: state.enabled, paused: state.paused, pausedReason: state.pausedReason || null };
      if (state.enabled) {
        state.paused = true;
        state.pausedReason = "local_import";
      }
      state.epoch += 1;
      await writeState(state);
      tracker.end();
      return previous;
    });
  }

  /**
   * After a web import that did not replace the archive (an error before the
   * swap, or an in-process rollback): puts back the mode `pauseForLocalImport`
   * returned. Only while the pause is still the import's own (`local_import`);
   * resumes (and runs a cycle) only when the sync was enabled and not paused.
   */
  async function restoreAfterLocalImport(previous) {
    const resumed = await serialize(async () => {
      const state = await readState();
      if (!state.enabled || state.pausedReason !== "local_import" || !previous) return false;
      const resume = previous.enabled && !previous.paused && !state.conflict;
      state.paused = resume ? false : Boolean(previous.paused);
      state.pausedReason = resume ? null : (previous.paused ? previous.pausedReason || "archive_decision" : null);
      state.epoch += 1;
      await writeState(state);
      return resume;
    });
    if (resumed) queueMicrotask(() => { void runCycle().catch(() => {}); });
    return getSafeStatus();
  }

  /** Resumes after a cancelled decision (only when enabled and not in conflict). */
  async function resume() {
    const result = await serialize(async () => {
      const state = await readState();
      if (!state.enabled || state.conflict) return false;
      state.paused = false;
      state.pausedReason = null;
      state.epoch += 1;
      await writeState(state);
      return true;
    });
    if (result) queueMicrotask(() => { void runCycle().catch(() => {}); });
    return getSafeStatus();
  }

  /** Turns the sync off. Both copies stay. */
  async function disable() {
    await abortActive();
    await serialize(async () => {
      const state = await readState();
      if (state.restoreTransactionId) throw new R2SyncError("archive_maintenance", { retryable: true, status: 503 });
      Object.assign(state, { enabled: false, paused: false, pausedReason: null, phase: "disabled", conflict: null, candidate: null, lastError: null, retry: { attempts: 0, at: null }, epoch: state.epoch + 1, firstSnapshotPending: false });
      await writeState(state);
    });
    tracker.end();
    await pruneStage().catch(() => {});
    return getSafeStatus();
  }

  /**
   * Enables the sync from an archive decision. `remote` is the evidence the
   * user saw: `{ headEtag, head, manifest }` (null for an empty prefix).
   * `choice`: "use-local" / "initialize" (publish local over it) or
   * "equivalent" (adopt the remote as the last completed snapshot).
   */
  async function activate({ choice, remote = null, targetFingerprints, localFingerprint = null } = {}) {
    await abortActive();
    await serialize(async () => {
      let state;
      state = await readState();
      const installation = await readInstallationId(dataDir, { hostname });
      Object.assign(state, {
        enabled: true, paused: false, pausedReason: null, conflict: null, lastError: null, retry: { attempts: 0, at: null },
        epoch: state.epoch + 1, target: targetFingerprints, installationId: installation.installationId, candidate: null,
        phase: "idle", lastRemoteCheckAt: null, firstSnapshotPending: true, gc: [], lastSweepAt: null,
      });
      if (remote?.headEtag && remote.head) {
        state.remote = {
          headEtag: remote.headEtag, snapshotId: remote.head.snapshotId, manifestSha256: remote.head.manifestSha256,
          publishedAt: remote.head.publishedAt, fileCount: remote.head.fileCount, totalBytes: remote.head.totalBytes,
          writerIsThisInstallation: remote.head.writer?.installationId === installation.installationId,
        };
        if (remote.manifest) await writeRemoteManifest(dataDir, remote.manifest);
      } else {
        state.remote = null;
        await rm(paths.remoteManifest, { force: true });
      }
      if (choice === "equivalent" && remote?.head && localFingerprint) {
        state.lastCompleted = { snapshotId: remote.head.snapshotId, completedAt: new Date(now()).toISOString(), fileCount: remote.head.fileCount, totalBytes: remote.head.totalBytes, fingerprint: localFingerprint };
      } else state.lastCompleted = null;
      await writeState(state);
    });
    queueMicrotask(() => { void runCycle({ force: true }).catch(() => {}); });
    return getSafeStatus();
  }

  /** Invalidates in-flight cycles (a restore took over). */
  async function invalidateEpoch() {
    await abortActive();
    return serialize(() => updateState((state) => { state.epoch += 1; }));
  }

  /**
   * After a committed R2 restore: the remote snapshot becomes the known one,
   * so the next cycle uploads only the changed control catalogs and claims
   * the pointer with `If-Match: headEtag`. Enables the sync.
   */
  async function adoptRestoredSnapshot({ manifest, head, headEtag, targetFingerprints, transactionId = null }) {
    await abortActive();
    await serialize(async () => {
      const state = await readState().catch((error) => { if (error?.code === "sync_state_invalid") return defaultState(); throw error; });
      await applyRestoredSnapshot(dataDir, state, { manifest, head, headEtag, targetFingerprints, transactionId, now });
    });
    tracker.end();
    queueMicrotask(() => { void runCycle({ force: true }).catch(() => {}); });
    return getSafeStatus();
  }

  return Object.freeze({
    dataDir: paths.root,
    start, stop,
    runOnce: () => runCycle(),
    syncNow: async () => {
      await serialize(() => updateState((state) => { state.retry = { ...state.retry, at: null }; }).catch(() => {}));
      return runCycle({ force: true });
    },
    getSafeStatus,
    /** True when the sync is enabled, even paused or in conflict (last state read). */
    isBackupActive: () => lastKnownEnabled,
    async refreshActive() { try { await readState(); } catch { lastKnownEnabled = true; } return lastKnownEnabled; },
    pauseAndDrain, resume, disable, activate, invalidateEpoch, adoptRestoredSnapshot,
    pauseForLocalImport, restoreAfterLocalImport,
    onFirstCompletedSnapshot(listener) { firstSnapshotListeners.add(listener); return () => firstSnapshotListeners.delete(listener); },
    tracker,
    get lastStateError() { return lastStateError; },
    /** True once `stop()` was called: a stopped worker never runs again. */
    get stopped() { return stopping; },
  });
}

/**
 * Writes the "restored snapshot adopted" state (used by the worker and by
 * the worker-less startup recovery): enabled, not paused, the restored head
 * as the known remote, `firstSnapshotPending` so the claim retires Drive.
 */
export async function applyRestoredSnapshot(dataDir, state, { manifest, head, headEtag, targetFingerprints, transactionId = null, now = Date.now }) {
  const installation = await readInstallationId(dataDir);
  Object.assign(state, {
    enabled: true, paused: false, pausedReason: null, conflict: null, lastError: null, retry: { attempts: 0, at: null },
    epoch: state.epoch + 1, target: targetFingerprints || state.target, installationId: installation.installationId,
    candidate: null, phase: "idle", lastRemoteCheckAt: null, firstSnapshotPending: true, gc: [], lastSweepAt: null,
    restoreTransactionId: transactionId,
    remote: {
      headEtag, snapshotId: head.snapshotId, manifestSha256: head.manifestSha256, publishedAt: head.publishedAt,
      fileCount: head.fileCount, totalBytes: head.totalBytes, writerIsThisInstallation: head.writer?.installationId === installation.installationId,
    },
    lastCompleted: null,
  });
  await writeRemoteManifest(dataDir, manifest);
  await writeR2SyncState(dataDir, state);
}

/** Content fingerprint helper re-exported for the archive manager. */
export { contentFingerprint, filesFingerprint };

const workers = new Map();
/**
 * One live worker per data directory. A stopped one is replaced: Vite
 * restarts its server in the same process (a `.env` change) and the new
 * server needs a running worker.
 */
export function getR2SyncWorker(options) {
  const key = path.resolve(options.dataDir);
  if (!workers.has(key) || workers.get(key).stopped) workers.set(key, createR2SyncWorker(options));
  return workers.get(key);
}
