import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { chmod, lstat, link, mkdir, open, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fsyncDirectory, isSharingViolation } from "./fs-durability.mjs";

const CONTROLS = "archive-coordination";
const leasesContext = new AsyncLocalStorage();
const recoveryByRoot = new Map();
const recoveryPending = new Map();
const writersInFlight = new Set();
const writtenListeners = new Map();

// Recovery providers run in this order, before any writer. A provider that
// has not registered a callback (the CLI, or a plugin not configured yet)
// runs its worker-less default, so an interrupted restore of any provider
// always blocks or repairs the archive before the first write. "local-backup"
// is the web import of a local backup (docs/local-backup-feature-06.md).
const DEFAULT_RECOVERY_ORDER = Object.freeze(["google-drive", "cloudflare-r2", "local-backup"]);
const DEFAULT_RECOVERIES = Object.freeze({
  "google-drive": async (root) => (await import("./archive-restore.mjs")).recoverArchiveRestore({ dataDir: root }),
  "cloudflare-r2": async (root) => (await import("./cloudflare-r2-recovery.mjs")).recoverR2Restore({ dataDir: root }),
  "local-backup": async (root) => (await import("./local-backup-recovery.mjs")).recoverLocalBackupImport({ dataDir: root }),
});

export class ArchiveMaintenanceError extends Error {
  constructor(code = "archive_maintenance", { cause } = {}) {
    super(code === "archive_maintenance" ? "Archive maintenance is in progress" : "Archive coordination state is invalid", cause ? { cause } : undefined);
    this.name = "ArchiveMaintenanceError";
    this.code = code;
    this.status = code === "archive_maintenance" ? 503 : 500;
    this.retryable = code === "archive_maintenance";
  }
}

function controlPaths(dataDir) {
  const root = path.resolve(dataDir);
  const privateDir = path.join(root, ".google-drive");
  const directory = path.join(privateDir, CONTROLS);
  return { root, privateDir, directory, gate: path.join(directory, "gate.lock"), leases: path.join(directory, "leases"), maintenance: path.join(directory, "maintenance.json") };
}

async function syncDirectory(directory) {
  await fsyncDirectory(directory);
}

async function ensureControlDirectory(dataDir) {
  const paths = controlPaths(dataDir);
  const rootInfo = await lstat(paths.root).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (rootInfo && (rootInfo.isSymbolicLink() || !rootInfo.isDirectory())) throw new ArchiveMaintenanceError("archive_control_invalid");
  if (!rootInfo) await mkdir(paths.root, { recursive: true, mode: 0o700 });
  const checkedRoot = await lstat(paths.root);
  if (checkedRoot.isSymbolicLink() || !checkedRoot.isDirectory()) throw new ArchiveMaintenanceError("archive_control_invalid");
  const ensurePrivateDir = async (directory) => {
    const info = await lstat(directory).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
    if (info && (info.isSymbolicLink() || !info.isDirectory())) throw new ArchiveMaintenanceError("archive_control_invalid");
    if (!info) {
      try { await mkdir(directory, { mode: 0o700 }); await syncDirectory(path.dirname(directory)); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    const latest = await lstat(directory);
    if (latest.isSymbolicLink() || !latest.isDirectory()) throw new ArchiveMaintenanceError("archive_control_invalid");
    await chmod(directory, 0o700);
  };
  await ensurePrivateDir(paths.privateDir);
  await ensurePrivateDir(paths.directory);
  await ensurePrivateDir(paths.leases);
  return paths;
}

/** True while `pid` runs; a process of another user (`EPERM`) counts as running. */
export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

async function readRecord(file, expectedKind) {
  const info = await lstat(file).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!info) return null;
  if (info.isSymbolicLink() || !info.isFile() || info.size < 1 || info.size > 16 * 1024) throw new ArchiveMaintenanceError("archive_control_invalid");
  let bytes;
  try { bytes = await readFile(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (bytes.length > 16 * 1024) throw new ArchiveMaintenanceError("archive_control_invalid");
  let value;
  try { value = JSON.parse(bytes.toString("utf8")); } catch (cause) { throw new ArchiveMaintenanceError("archive_control_invalid", { cause }); }
  if (!value || typeof value !== "object" || Array.isArray(value) || value.kind !== expectedKind
      || !Number.isSafeInteger(value.pid) || value.pid < 1 || typeof value.owner !== "string"
      || !/^[a-f0-9-]{36}$/i.test(value.owner) || !Number.isFinite(value.createdAt)) {
    throw new ArchiveMaintenanceError("archive_control_invalid");
  }
  return value;
}

async function acquireGate(paths, timeoutMs = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const lock = { pid: process.pid, owner: randomUUID(), createdAt: Date.now() };
    const candidate = `${paths.gate}.${lock.owner}.tmp`;
    try {
      const handle = await open(candidate, "wx", 0o600);
      try { await handle.writeFile(JSON.stringify(lock)); await handle.sync(); }
      finally { await handle.close(); }
      // Publish a complete gate record in one no-clobber filesystem operation.
      // Opening gate.lock and writing it in place lets another process observe
      // a transient empty/partial JSON document and mistake normal contention
      // for corrupted private control state.
      await link(candidate, paths.gate);
      await unlink(candidate).catch(() => {});
      await syncDirectory(paths.directory);
      return async () => {
        let current;
        try { current = JSON.parse(await readFile(paths.gate, "utf8")); }
        catch (error) { if (error.code === "ENOENT") return; throw new ArchiveMaintenanceError("archive_control_invalid", { cause: error }); }
        if (current?.owner !== lock.owner || current.pid !== process.pid) throw new ArchiveMaintenanceError("archive_control_invalid");
        await unlink(paths.gate).catch((error) => { if (error.code !== "ENOENT") throw error; });
        await syncDirectory(paths.directory);
      };
    } catch (error) {
      await unlink(candidate).catch(() => {});
      if (error.code !== "EEXIST") throw error;
      // A gate is only held while one tiny control record is changed. If its
      // owner died, remove it after verifying the on-disk owner and PID.
      const info = await lstat(paths.gate).catch((e) => e.code === "ENOENT" ? null : Promise.reject(e));
      if (info?.isSymbolicLink() || (info && (!info.isFile() || info.size < 1 || info.size > 16 * 1024))) throw new ArchiveMaintenanceError("archive_control_invalid");
      if (info) {
        let bytes;
        try { bytes = await readFile(paths.gate); }
        catch (cause) {
          // The prior holder can release between our lstat and readFile. That
          // is ordinary gate contention, not malformed private control data.
          // On Windows a gate that is being deleted cannot be opened yet
          // (EPERM, delete pending) instead of being already gone.
          if (cause.code === "ENOENT") continue;
          if (isSharingViolation(cause)) { await new Promise((resolve) => setTimeout(resolve, 10)); continue; }
          throw new ArchiveMaintenanceError("archive_control_invalid", { cause });
        }
        if (!bytes.length || bytes.length > 16 * 1024) throw new ArchiveMaintenanceError("archive_control_invalid");
        let raw;
        try { raw = JSON.parse(bytes.toString("utf8")); }
        catch (cause) { throw new ArchiveMaintenanceError("archive_control_invalid", { cause }); }
        if (!raw || !Number.isSafeInteger(raw.pid) || raw.pid < 1 || typeof raw.owner !== "string" || !/^[a-f0-9-]{36}$/i.test(raw.owner)) throw new ArchiveMaintenanceError("archive_control_invalid");
        if (!processAlive(raw.pid)) {
          const latest = await readFile(paths.gate, "utf8").catch((e) => e.code === "ENOENT" ? "" : Promise.reject(e));
          if (latest === JSON.stringify(raw)) await unlink(paths.gate).catch(() => {});
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new ArchiveMaintenanceError("archive_maintenance");
}

async function writeExclusiveJson(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try { await handle.writeFile(`${JSON.stringify(value)}\n`); await handle.sync(); }
  finally { await handle.close(); }
  await rename(tmp, file);
  await syncDirectory(path.dirname(file));
}

async function assertMaintenance(paths, { reapDead = false } = {}) {
  const record = await readRecord(paths.maintenance, "maintenance");
  if (!record) return null;
  if (!processAlive(record.pid)) {
    const latest = await readRecord(paths.maintenance, "maintenance");
    if (reapDead && latest?.owner === record.owner && !processAlive(latest.pid)) {
      await unlink(paths.maintenance).catch((error) => { if (error.code !== "ENOENT") throw error; });
      return null;
    }
  }
  return record;
}

async function acquireWriter(dataDir) {
  const paths = await ensureControlDirectory(dataDir);
  let releaseGate = await acquireGate(paths);
  try {
    // Plugins start concurrently, so the Drive plugin's startup recovery can
    // hold maintenance while another plugin asks for a writer. That recovery
    // belongs to this process and finishes on its own: wait instead of failing.
    let maintenance;
    while ((maintenance = await assertMaintenance(paths))?.recovery && maintenance.pid === process.pid) {
      const release = releaseGate;
      releaseGate = null;
      await release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      releaseGate = await acquireGate(paths);
    }
    if (maintenance) throw new ArchiveMaintenanceError();
    const owner = randomUUID();
    let generation = null;
    try {
      const metadata = JSON.parse(await readFile(path.join(dataDir, "archive-metadata.json"), "utf8"));
      if (Number.isSafeInteger(metadata.archiveGeneration) && metadata.archiveGeneration >= 1) generation = metadata.archiveGeneration;
    } catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
    const record = { kind: "writer", pid: process.pid, owner, createdAt: Date.now(), generation };
    await writeExclusiveJson(path.join(paths.leases, `${owner}.json`), record);
    return { paths, owner, generation };
  } finally { await releaseGate?.(); }
}

async function releaseWriter(lease) {
  if (!lease) return;
  const record = await readRecord(path.join(lease.paths.leases, `${lease.owner}.json`), "writer");
  if (record?.owner === lease.owner && record.pid === process.pid) {
    await unlink(path.join(lease.paths.leases, `${lease.owner}.json`)).catch((error) => { if (error.code !== "ENOENT") throw error; });
    await syncDirectory(lease.paths.leases);
  }
}

function activeLease(dataDir) {
  const root = path.resolve(dataDir);
  const context = leasesContext.getStore();
  return context?.root === root ? context : null;
}

/**
 * Runs `task` inside a writer lease for the archive root. With
 * `notify: false` the release does not call the `onArchiveWritten`
 * listeners: for a lease that only reads (the local backup capture), so a
 * read never starts a sync cycle. An inherited lease runs the task directly
 * and never notifies on its own.
 */
export async function withArchiveWriteLease(dataDir, task, { notify = true } = {}) {
  if (typeof task !== "function") throw new TypeError("Archive writer task is required");
  const root = path.resolve(dataDir);
  const inherited = activeLease(root);
  if (inherited) return task(inherited);
  const run = runWithNewWriteLease(root, task, { notify });
  writersInFlight.add(run);
  run.finally(() => writersInFlight.delete(run)).catch(() => {});
  return run;
}

async function runWithNewWriteLease(root, task, { notify = true } = {}) {
  await ensureArchiveRecovered(root);
  const lease = await acquireWriter(root);
  const context = { root, lease, background: new Set() };
  try {
    const result = await leasesContext.run(context, () => task(lease));
    return result;
  }
  finally {
    await drainBackground(context);
    await releaseWriter(lease);
    if (notify) notifyArchiveWritten(root);
  }
}

/**
 * Subscribes to "a writer lease was released" for one archive root, the
 * in-process signal backup workers debounce. The payload is `{ root, at }`
 * only. Returns the unsubscribe function.
 */
export function onArchiveWritten(dataDir, listener) {
  if (typeof listener !== "function") throw new TypeError("Archive written listener is required");
  const root = path.resolve(dataDir);
  if (!writtenListeners.has(root)) writtenListeners.set(root, new Set());
  writtenListeners.get(root).add(listener);
  return () => { writtenListeners.get(root)?.delete(listener); };
}

function notifyArchiveWritten(root) {
  const listeners = writtenListeners.get(root);
  if (!listeners?.size) return;
  const event = Object.freeze({ root, at: Date.now() });
  for (const listener of [...listeners]) {
    try { listener(event); } catch { /* a listener never breaks a writer */ }
  }
}

/**
 * Resolves once every writer lease this process opened (and the background
 * work it tracks) has been released. The standalone server awaits it on
 * shutdown so in-flight archive writes finish before the process exits.
 */
export async function drainArchiveWriters() {
  while (writersInFlight.size) await Promise.allSettled([...writersInFlight]);
}

async function drainBackground(context) {
  while (context.background.size) await Promise.allSettled([...context.background]);
}

/** Keeps an HTTP-originated background continuation inside the admitted writer lifetime. */
export function trackArchivePromise(dataDir, promiseOrFactory) {
  const root = path.resolve(dataDir);
  const context = activeLease(root);
  if (!context) {
    if (typeof promiseOrFactory !== "function") throw new TypeError("Use a promise factory so archive work starts after admission");
    return withArchiveWriteLease(root, () => promiseOrFactory());
  }
  const tracked = Promise.resolve().then(() => typeof promiseOrFactory === "function" ? promiseOrFactory() : promiseOrFactory);
  context.background.add(tracked);
  tracked.finally(() => context.background.delete(tracked)).catch(() => {});
  return tracked;
}

/**
 * Wraps an API middleware in the archive writer lifetime. The HTTP response
 * can disappear while an async handler is still awaiting a provider; keeping
 * the handler promise in the lease prevents maintenance from swapping files
 * underneath that continuation.
 */
export function createArchiveRequestHandler(dataDir, handler) {
  if (typeof handler !== "function") throw new TypeError("Archive request handler is required");
  return function archiveRequestHandler(req, res, next) {
    const url = new URL(req.url || "/", "http://localhost");
    if (!url.pathname.startsWith("/api/")) return handler(req, res, next);
    // Routes admission lets through without a lease must not take one here
    // either: during maintenance the lease fails and the request would hang.
    if (isAdmissionExempt(req.method, url.pathname) && !activeLease(dataDir)) return handler(req, res, next);
    return trackArchivePromise(dataDir, async () => {
      try { return await handler(req, res, next); }
      catch (error) { return next(error); }
    });
  };
}

/** Routes of the R2 archive plugin that manage the archive gate on their own. */
export function isR2ArchiveRoute(pathname) {
  return typeof pathname === "string" && pathname.startsWith("/api/cloudflare-r2/archive/");
}

/** R2 requests that run without a writer lease: status/config reads and archive routes. */
export function isR2AdmissionExempt(method, pathname) {
  if (isR2ArchiveRoute(pathname)) return true;
  return method === "GET" && (pathname === "/api/cloudflare-r2/status" || pathname === "/api/cloudflare-r2/config");
}

/** Routes of the local backup plugin: they take a short lease (export capture) or maintenance themselves. */
export function isLocalBackupRoute(pathname) {
  return typeof pathname === "string" && (pathname === "/api/local-backup" || pathname.startsWith("/api/local-backup/"));
}

/**
 * Requests admission lets through without a writer lease: the R2 exemptions
 * (`isR2AdmissionExempt`) and every local backup route. A local backup
 * download can stream for an hour; a lease held for its whole length would
 * keep every Drive or R2 restore waiting (`withArchiveMaintenance` waits for
 * leases), so those routes take only the short lease of the export capture.
 */
export function isAdmissionExempt(method, pathname) {
  return isR2AdmissionExempt(method, pathname) || isLocalBackupRoute(pathname);
}

export function createArchiveAdmissionMiddleware(dataDir) {
  const root = path.resolve(dataDir);
  return function archiveAdmission(req, res, next) {
    const url = new URL(req.url || "/", "http://localhost");
    if (!url.pathname.startsWith("/api/") || url.pathname === "/api/google-drive/status" || url.pathname.startsWith("/api/google-drive/")) return next();
    // Cloudflare R2 settings reads stay available during maintenance (they
    // report it); their writes and the connection test wait for the lease.
    // R2 archive decisions (preview, choice, restore, sync-now, disable) take
    // maintenance themselves; inside a writer lease they would wait on it.
    // Local backup routes take their own short lease (see isAdmissionExempt).
    if (isAdmissionExempt(req.method, url.pathname)) return next();
    void withArchiveWriteLease(root, () => new Promise((resolve) => {
      // The client can hang up while the lease is being acquired (a page
      // reload aborts its in-flight fetches). Its close event has then already
      // fired, so waiting for it would hold this lease, and block every later
      // maintenance, forever.
      if (res.closed || res.destroyed) { resolve(); return; }
      let settled = false;
      const finish = () => { if (!settled) { settled = true; resolve(); } };
      res.once?.("finish", finish);
      res.once?.("close", finish);
      try { next(); } catch (error) { finish(); throw error; }
    })).catch((error) => {
      if (res.headersSent || res.writableEnded) return;
      const status = error instanceof ArchiveMaintenanceError ? error.status : 500;
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ error: { code: error.code || "archive_unavailable", message: status === 503 ? "L’archivio è in manutenzione. Riprova tra poco." : "L’archivio non è disponibile in modo sicuro.", retryable: status === 503 } }));
    });
  };
}

export async function withArchiveMaintenance(dataDir, task, { recovery = false, waitMs = Infinity } = {}) {
  if (typeof task !== "function") throw new TypeError("Archive maintenance task is required");
  const root = path.resolve(dataDir);
  const inherited = activeLease(root);
  if (inherited) throw new ArchiveMaintenanceError("archive_maintenance");
  if (!recovery) await ensureArchiveRecovered(root);
  const paths = await ensureControlDirectory(root);
  const releaseGate = await acquireGate(paths);
  let owner = null;
  try {
    if (await assertMaintenance(paths, { reapDead: recovery })) {
      throw new ArchiveMaintenanceError();
    }
    owner = randomUUID();
    await writeExclusiveJson(paths.maintenance, { kind: "maintenance", pid: process.pid, owner, createdAt: Date.now(), recovery });
  } finally { await releaseGate(); }
  try {
    const started = Date.now();
    while (true) {
      const names = await readdir(paths.leases);
      let waiting = 0;
      for (const name of names) {
        if (!/^[a-f0-9-]{36}\.json$/i.test(name)) throw new ArchiveMaintenanceError("archive_control_invalid");
        const file = path.join(paths.leases, name);
        const lease = await readRecord(file, "writer");
        if (!lease) continue;
        if (!processAlive(lease.pid)) {
          const latest = await readRecord(file, "writer");
          if (latest?.owner === lease.owner && !processAlive(latest.pid)) await unlink(file).catch(() => {});
        } else waiting += 1;
      }
      if (!waiting) break;
      if (Number.isFinite(waitMs) && Date.now() - started >= waitMs) throw new ArchiveMaintenanceError();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return await task({ owner, dataDir: root });
  } finally {
    const release = await acquireGate(paths);
    try {
      const current = await readRecord(paths.maintenance, "maintenance");
      if (current?.owner === owner && current.pid === process.pid) await unlink(paths.maintenance).catch((error) => { if (error.code !== "ENOENT") throw error; });
      await syncDirectory(paths.directory);
    } finally { await release(); }
  }
}

/**
 * Registers the recovery of one provider for one archive root. Registrations
 * keep their first-registration order; registering a name again replaces its
 * callback in place.
 */
export function registerArchiveRecovery(dataDir, name, recovery) {
  if (typeof name !== "string" || !name) throw new TypeError("Archive recovery name is required");
  if (typeof recovery !== "function") throw new TypeError("Archive recovery callback is required");
  const root = path.resolve(dataDir);
  if (!recoveryByRoot.has(root)) recoveryByRoot.set(root, new Map());
  recoveryByRoot.get(root).set(name, recovery);
}

/** The Google Drive registration, kept under its historical name. */
export function setArchiveRecovery(dataDir, recovery) {
  registerArchiveRecovery(dataDir, "google-drive", recovery);
}

function recoveriesFor(root) {
  const registered = recoveryByRoot.get(root) || new Map();
  const names = [...DEFAULT_RECOVERY_ORDER, ...[...registered.keys()].filter((name) => !DEFAULT_RECOVERY_ORDER.includes(name))];
  return names.map((name) => [name, registered.get(name) || (() => DEFAULT_RECOVERIES[name](root))]);
}

/**
 * Runs every provider's recovery for the root, in order and one at a time.
 * A failure does not skip the providers after it (each recovers its own
 * journal); the first error is rethrown once all have run, so writers stay
 * blocked. Resolves to `{ [name]: result }`.
 */
export async function ensureArchiveRecovered(dataDir) {
  const root = path.resolve(dataDir);
  if (recoveryPending.has(root)) return recoveryPending.get(root);
  const task = (async () => {
    const results = {};
    let firstError = null;
    for (const [name, recovery] of recoveriesFor(root)) {
      try { results[name] = await recovery(); }
      catch (error) { firstError ||= error; }
    }
    if (firstError) throw firstError;
    const result = results["google-drive"] ?? results;
    const paths = await ensureControlDirectory(root);
    const release = await acquireGate(paths);
    try {
      const stale = await readRecord(paths.maintenance, "maintenance");
      if (stale && !processAlive(stale.pid)) {
        const latest = await readRecord(paths.maintenance, "maintenance");
        if (latest?.owner === stale.owner && latest.pid === stale.pid && !processAlive(latest.pid)) {
          await unlink(paths.maintenance).catch((error) => { if (error.code !== "ENOENT") throw error; });
        }
      }
    } finally { await release(); }
    return result;
  })();
  recoveryPending.set(root, task);
  try { return await task; }
  finally { if (recoveryPending.get(root) === task) recoveryPending.delete(root); }
}

/**
 * Read-only view of who is using an archive root, for commands that run
 * without the coordinator (`import-data` on a folder a server might still
 * use): `{ maintenance, writers }` where `maintenance` is true when a
 * maintenance record of a live process exists and `writers` counts the writer
 * leases of live processes. Creates nothing; unreadable records are ignored.
 */
export async function archiveActivity(dataDir) {
  const paths = controlPaths(dataDir);
  let maintenance = false;
  try {
    const record = await readRecord(paths.maintenance, "maintenance");
    maintenance = Boolean(record && processAlive(record.pid));
  } catch { /* unreadable control state: not proof of a live owner */ }
  let names = [];
  try { names = await readdir(paths.leases); } catch { /* no lease directory */ }
  let writers = 0;
  for (const name of names) {
    if (!/^[a-f0-9-]{36}\.json$/i.test(name)) continue;
    try {
      const lease = await readRecord(path.join(paths.leases, name), "writer");
      if (lease && processAlive(lease.pid)) writers += 1;
    } catch { /* unreadable lease record */ }
  }
  return { maintenance, writers };
}

export function archiveMaintenanceStatus(dataDir) {
  const paths = controlPaths(dataDir);
  return readRecord(paths.maintenance, "maintenance").then((maintenance) => ({ active: Boolean(maintenance) }))
    .catch((error) => ({ active: true, error: error.code || "archive_control_invalid" }));
}
