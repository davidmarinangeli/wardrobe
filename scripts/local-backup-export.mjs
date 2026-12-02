/**
 * Local backup export: a consistent capture of the portable archive, the zip
 * stream, the export to a file and the `export-data` CLI.
 *
 * The capture runs inside one short writer lease (without the
 * `onArchiveWritten` notification: a read must not start a sync cycle). The
 * lease does not exclude other writers, it only keeps a swap from starting, so
 * the order matters:
 *
 *   (a) read the catalogs into memory (size and SHA-256 from those bytes),
 *   (b) enumerate the media with `buildArchiveInventory` (stat only),
 *   (c) check portable names and the file limit,
 *   (d) hard-link every media file into `<dataDir>/.local-backup/export/<id>/files/`,
 *   (e) read the catalogs again (any change → start over),
 *   (f) validate the snapshot structurally (`validateArchiveSnapshot`).
 *
 * Up to three attempts, then `archive_changed`; `archive_invalid` only when
 * the same problems show up in two consecutive attempts. When the volume
 * cannot hard-link (FAT/exFAT, `EXDEV`, …) the whole capture switches to
 * `live` mode: no links, and every file is checked against its recorded
 * `stat` before and after it is read. A `dryRun` capture makes no links at all
 * and leaves nothing on disk (status and export checks).
 *
 * The zip is then written from the links (or the live files) after the lease
 * is released, with SHA-256 computed while streaming; the manifest
 * (`backup.json`, with the real hashes) is the last entry and its size is
 * known in advance, so the final zip size (`zipBytes`) is exact before any
 * byte is read.
 *
 * Secrets are encrypted inside the capture (their size is part of
 * `zipBytes`). Nothing here logs, and no error, summary or file outside the
 * encrypted envelope carries a secret value or the passphrase.
 */

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link as fsLink, lstat, mkdir, open, readdir, readFile, realpath, rm, statfs as fsStatfs, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { parseArgs } from "node:util";
import {
  LEGACY_GEMINI_KEY, normalizePortableSettings, PORTABLE_CONFIG_KEY_LIST, PORTABLE_SECRET_KEY_LIST,
} from "../shared/portable-settings.mjs";
import { archiveMaintenanceStatus, ArchiveMaintenanceError, withArchiveWriteLease } from "./archive-coordinator.mjs";
import { ARCHIVE_CATALOGS, ARCHIVE_SCHEMA_VERSION, buildArchiveInventory, validateArchiveSnapshot } from "./archive-store.mjs";
import { readEnvFile } from "./env-file.mjs";
import { readFileWithRetry, renameWithRetry } from "./fs-durability.mjs";
import {
  BACKUP_SOURCES, CONFIG_ENTRY, createConfigDocument, createManifest, DATA_PREFIX, LocalBackupError,
  localBackupErrorPayload, MANIFEST_ENTRY, manifestByteLength, MAX_BACKUP_FILES, MAX_SETTINGS_BYTES,
  PLACEHOLDER_SHA256, portablePathsError, SECRETS_ENTRY, serializeManifest,
} from "./local-backup-format.mjs";
import { encryptSecrets, passphraseError, secretsAad } from "./local-backup-secrets.mjs";
import { backupZipSize, writeBackupZip } from "./local-backup-zip.mjs";
import { isManagedConfigValue, MANAGED_CONFIG_ENV } from "./runtime-config.mjs";

/** The private working area inside the data folder (never archive content). */
export const LOCAL_BACKUP_DIR = ".local-backup";
export const EXPORT_DIR = "export";
export const OWNER_FILE = "owner.json";
/** Capture attempts before `archive_changed`. */
export const CAPTURE_ATTEMPTS = 3;
/** `exportBackupToFile` captures again this many times after `archive_changed`. */
export const EXPORT_ATTEMPTS = 3;
/** An export folder without a readable owner record is removed once it is this old. */
export const STALE_EXPORT_MS = 60 * 60 * 1000;
/** Free space kept on top of the zip size: 5 %, at least 64 MiB. */
export const SPACE_MARGIN_RATIO = 0.05;
export const MIN_SPACE_MARGIN_BYTES = 64 * 1024 * 1024;

export const EXPORT_DATA_EXIT = Object.freeze({ ok: 0, failed: 1, invalid: 2, targetExists: 3 });

const MAX_REPORTED = 100;
const MAX_PASSPHRASE_INPUT_BYTES = 16 * 1024;
const APP_VERSION = /^[0-9A-Za-z.+_-]{1,64}$/;
const SYSTEM_ERROR = /^E[A-Z0-9]+$/;
/** Export folders of captures this process holds (their owner pid is alive by definition). */
const activeExports = new Set();

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function statKey(info) {
  return { size: info.size, mtimeMs: info.mtimeMs, ino: Number(info.ino), ctimeMs: info.ctimeMs };
}

function sameKey(a, b) {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino && a.ctimeMs === b.ctimeMs;
}

async function lstatOrNull(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; }
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

function samePath(a, b) {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  if (relative === "") return true;
  if (process.platform === "win32" && path.parse(parent).root.toLowerCase() !== path.parse(child).root.toLowerCase()) return false;
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

function exportRoot(dataDir) {
  return path.join(dataDir, LOCAL_BACKUP_DIR, EXPORT_DIR);
}

/**
 * Any failure as a `LocalBackupError`: maintenance → `archive_maintenance`,
 * unreadable coordination state → `recovery_required`,
 * a catalog held open by another program → `archive_changed` (retryable),
 * everything else → `internal_error` (the original kept as a non-enumerable
 * cause, only a system error code such as `EACCES` in `details.reason`).
 */
export function toLocalBackupError(error) {
  if (error instanceof LocalBackupError) return error;
  if (error instanceof ArchiveMaintenanceError && error.code === "archive_maintenance") return new LocalBackupError("archive_maintenance", {}, { cause: error });
  if (error instanceof ArchiveMaintenanceError && error.code === "archive_control_invalid") return new LocalBackupError("recovery_required", {}, { cause: error });
  if (error?.code === "catalog_busy") return new LocalBackupError("archive_changed", {}, { cause: error });
  const reason = typeof error?.code === "string" && SYSTEM_ERROR.test(error.code) ? { reason: error.code } : {};
  return new LocalBackupError("internal_error", reason, { cause: error });
}

// ---------------------------------------------------------------- private folder

async function ensurePrivateDirectory(directory) {
  const info = await lstatOrNull(directory);
  if (info && (info.isSymbolicLink() || !info.isDirectory())) throw new LocalBackupError("internal_error", { reason: "private_directory_invalid" });
  if (!info) {
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const created = await lstat(directory);
    if (created.isSymbolicLink() || !created.isDirectory()) throw new LocalBackupError("internal_error", { reason: "private_directory_invalid" });
  }
}

async function ensureExportRoot(dataDir) {
  await ensurePrivateDirectory(path.join(dataDir, LOCAL_BACKUP_DIR));
  await ensurePrivateDirectory(exportRoot(dataDir));
  return exportRoot(dataDir);
}

async function removeTree(directory) {
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function readOwner(directory) {
  const file = path.join(directory, OWNER_FILE);
  const info = await lstatOrNull(file);
  if (!info || info.isSymbolicLink() || !info.isFile() || info.size > 4096) return null;
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    if (!value || !Number.isSafeInteger(value.pid) || value.pid < 1) return null;
    return value;
  } catch { return null; }
}

/**
 * Removes the export folders left behind by captures that are gone: the
 * owner pid (`owner.json`, written first) is no longer alive, or it is this
 * process and the capture is not active any more, or there is no readable
 * owner record and the folder is older than an hour. The live export of
 * another process (the desktop CLI next to an HTTP download) is never
 * touched. Resolves with the removed folder names.
 */
export async function cleanStaleExports(dataDir, { now = Date.now } = {}) {
  const root = exportRoot(path.resolve(dataDir));
  const rootInfo = await lstatOrNull(root);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return [];
  const removed = [];
  for (const name of await readdir(root)) {
    const directory = path.join(root, name);
    const info = await lstatOrNull(directory);
    if (!info) continue;
    let stale;
    if (!info.isDirectory() || info.isSymbolicLink()) stale = true;
    else {
      const owner = await readOwner(directory);
      if (owner) stale = owner.pid === process.pid ? !activeExports.has(directory) : !processAlive(owner.pid);
      else stale = now() - info.mtimeMs > STALE_EXPORT_MS;
    }
    if (!stale) continue;
    await removeTree(directory).catch(() => {});
    removed.push(name);
  }
  return removed;
}

async function createExportDirectory(dataDir, exportId, now) {
  const root = await ensureExportRoot(dataDir);
  const directory = path.join(root, exportId);
  await mkdir(directory, { mode: 0o700 });
  activeExports.add(directory);
  try {
    const handle = await open(path.join(directory, OWNER_FILE), "wx", 0o600);
    try { await handle.writeFile(`${JSON.stringify({ pid: process.pid, createdAt: new Date(now()).toISOString() })}\n`); }
    finally { await handle.close(); }
  } catch (error) {
    activeExports.delete(directory);
    await removeTree(directory).catch(() => {});
    throw error;
  }
  return directory;
}

// ---------------------------------------------------------------- capture

/** A structural problem of the archive: retried, `archive_invalid` when it repeats. */
class CaptureProblem extends Error {
  constructor(errors) {
    super("archive problem");
    this.errors = errors;
  }
}

/** The archive changed under the capture: start over. */
class CaptureChanged extends Error {}

async function readCatalogs(dataDir) {
  const catalogs = new Map();
  for (const name of ARCHIVE_CATALOGS) {
    const file = path.join(dataDir, name);
    const info = await lstatOrNull(file);
    if (!info) continue;
    if (info.isSymbolicLink() || !info.isFile()) throw new CaptureProblem([`Archive catalog is not a file: ${name}`]);
    let bytes;
    try { bytes = await readFileWithRetry(file); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    catalogs.set(name, { size: bytes.length, sha256: sha256(bytes), bytes });
  }
  return catalogs;
}

function sameCatalogs(a, b) {
  if (a.size !== b.size) return false;
  for (const [name, entry] of a) {
    const other = b.get(name);
    if (!other || other.sha256 !== entry.sha256 || other.size !== entry.size) return false;
  }
  return true;
}

/**
 * Enumerates the archive through `buildArchiveInventory` without reading
 * a byte: its hash cache hook receives the `lstat` of every file. Returns the
 * inventory (placeholder digests) and `path → stat key`.
 */
async function enumerateArchive(dataDir) {
  const keys = new Map();
  const hashCache = {
    get(relative, info) {
      keys.set(relative, statKey(info));
      return { size: info.size, sha256: PLACEHOLDER_SHA256 };
    },
    set() {},
  };
  try {
    const inventory = await buildArchiveInventory(dataDir, { hashCache, hashFile: () => { throw new Error("unexpected read"); } });
    return { inventory, keys };
  } catch (error) {
    // A file system error other than a vanished path is not an archive
    // problem: it surfaces as it is.
    if (typeof error?.code === "string" && SYSTEM_ERROR.test(error.code) && error.code !== "ENOENT") throw error;
    throw new CaptureProblem([String(error?.message || error).slice(0, 300)]);
  }
}

function archiveGenerationOf(catalogs) {
  let generation = 0;
  for (const name of ["archive-metadata.json", "browser-state.json"]) {
    const entry = catalogs.get(name);
    if (!entry) continue;
    try {
      const value = JSON.parse(entry.bytes.toString("utf8"));
      if (Number.isSafeInteger(value?.archiveGeneration) && value.archiveGeneration >= 0) generation = Math.max(generation, value.archiveGeneration);
    } catch { /* validation reports a broken catalog */ }
  }
  return generation;
}

const LINK_FALLBACK = Symbol("link fallback");

async function linkMedia({ dataDir, filesDir, media, link }) {
  const created = new Set();
  for (const entry of media) {
    const source = path.join(dataDir, ...entry.path.split("/"));
    const destination = path.join(filesDir, ...entry.path.split("/"));
    const parent = path.dirname(destination);
    if (!created.has(parent)) {
      await mkdir(parent, { recursive: true, mode: 0o700 });
      created.add(parent);
    }
    try { await link(source, destination); }
    catch (error) {
      if (error?.code === "ENOENT") throw new CaptureChanged();
      return LINK_FALLBACK;
    }
    // The link must be the very file that was enumerated.
    const info = await lstat(destination);
    if (info.size !== entry.size || Number(info.ino) !== entry.key.ino) throw new CaptureChanged();
  }
  return null;
}

function problemsKey(errors) {
  return JSON.stringify([...errors].sort());
}

async function captureArchive({ dataDir, directory, dryRun, link }) {
  let mode = dryRun ? "dry-run" : "hardlink";
  let previousProblems = null;
  let attempts = 0;
  while (attempts < CAPTURE_ATTEMPTS) {
    attempts += 1;
    const filesDir = path.join(directory, "files");
    const catalogDir = path.join(directory, "catalogs");
    await removeTree(filesDir);
    await removeTree(catalogDir);
    try {
      // (a) catalogs, (b) media, in this order: a catalog read later than the
      // enumeration could cite media the enumeration did not see.
      const catalogs = await readCatalogs(dataDir);
      const { inventory, keys } = await enumerateArchive(dataDir);
      const enumeratedCatalogs = inventory.files.filter((file) => ARCHIVE_CATALOGS.includes(file.path)).map((file) => file.path);
      if (enumeratedCatalogs.length !== catalogs.size || enumeratedCatalogs.some((name) => !catalogs.has(name))) throw new CaptureChanged();
      const files = inventory.files.map((file) => {
        const catalog = catalogs.get(file.path);
        if (catalog) return { path: file.path, size: catalog.size, sha256: catalog.sha256 };
        return { path: file.path, size: file.size, sha256: PLACEHOLDER_SHA256, key: keys.get(file.path) };
      });

      // (c) names every system can create, and the file limit.
      const unportable = portablePathsError(files.map((file) => file.path));
      if (unportable) throw new LocalBackupError("backup_unportable_path", { paths: unportable.slice(0, MAX_REPORTED) });
      if (files.length > MAX_BACKUP_FILES) throw new LocalBackupError("backup_too_large", { files: files.length });

      // (d) hard links: deletions from now on cannot break the export.
      const media = files.filter((file) => !catalogs.has(file.path));
      if (mode === "hardlink") {
        await mkdir(filesDir, { mode: 0o700 });
        if (await linkMedia({ dataDir, filesDir, media, link }) === LINK_FALLBACK) {
          // Creating and removing links changed the ctime of the files linked
          // so far: start over in live mode (not counted as an attempt) so the
          // recorded stat keys are the current ones.
          await removeTree(filesDir);
          mode = "live";
          attempts -= 1;
          previousProblems = null;
          continue;
        }
      }

      // (e) the catalogs must not have changed meanwhile.
      if (!sameCatalogs(catalogs, await readCatalogs(dataDir))) throw new CaptureChanged();

      // (f) structural validation against the catalogs read in (a).
      await mkdir(catalogDir, { mode: 0o700 });
      for (const [name, entry] of catalogs) await writeFile(path.join(catalogDir, name), entry.bytes, { flag: "wx", mode: 0o600 });
      const validation = await validateArchiveSnapshot({
        catalogDir,
        inventory: { version: ARCHIVE_SCHEMA_VERSION, files: files.map(({ path: relative, size, sha256: digest }) => ({ path: relative, size, sha256: digest })) },
      });
      await removeTree(catalogDir);
      const errors = [...validation.errors];
      if (!catalogs.has("library.json")) errors.unshift("No library.json: this is not a Wardrobe data folder");
      if (errors.length) throw new CaptureProblem(errors);
      return { catalogs, files, mode, historicalMissing: validation.historicalMissing || [] };
    } catch (error) {
      if (error instanceof CaptureProblem) {
        const key = problemsKey(error.errors);
        if (previousProblems === key) throw new LocalBackupError("archive_invalid", { errors: error.errors.slice(0, MAX_REPORTED) });
        previousProblems = key;
        continue;
      }
      if (error instanceof CaptureChanged) { previousProblems = null; continue; }
      throw error;
    }
  }
  throw new LocalBackupError("archive_changed");
}

function settingsInput(settings) {
  if (settings === null || settings === undefined) return null;
  if (typeof settings !== "object") throw new LocalBackupError("invalid_request");
  const config = settings.config ?? {};
  const secrets = settings.secrets ?? {};
  const normalized = normalizePortableSettings({ config, secrets });
  if (normalized.dropped.length) {
    throw new LocalBackupError("settings_invalid", { invalid: normalized.dropped.slice(0, MAX_REPORTED).map(({ key, reason }) => ({ key: String(key).slice(0, 100), reason })) });
  }
  const hasSecrets = Object.keys(normalized.secrets).length > 0;
  if (hasSecrets) {
    const weakness = passphraseError(settings.passphrase);
    if (weakness) throw new LocalBackupError(weakness);
  }
  return { config: normalized.config, secrets: normalized.secrets, passphrase: hasSecrets ? settings.passphrase : null };
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function buildSettingsEntries({ settings, backupId }) {
  if (!settings) return { entries: [], manifest: null, summary: null };
  const entries = [];
  let config = null;
  let secrets = null;
  const configKeys = Object.keys(settings.config);
  if (configKeys.length) {
    const bytes = jsonBytes(createConfigDocument(settings.config));
    if (bytes.length > MAX_SETTINGS_BYTES) throw new LocalBackupError("settings_invalid", { invalid: [] });
    config = { size: bytes.length, sha256: sha256(bytes), keys: configKeys };
    entries.push({ name: CONFIG_ENTRY, size: bytes.length, kind: "settings", bytes });
  }
  const secretNames = Object.keys(settings.secrets);
  if (secretNames.length) {
    const aad = secretsAad({ backupId, configSha256: config?.sha256 ?? null });
    const envelope = await encryptSecrets({ values: settings.secrets, passphrase: settings.passphrase, aad });
    const bytes = jsonBytes(envelope);
    if (bytes.length > MAX_SETTINGS_BYTES) throw new LocalBackupError("settings_invalid", { invalid: [] });
    secrets = { size: bytes.length, sha256: sha256(bytes), names: secretNames };
    entries.push({ name: SECRETS_ENTRY, size: bytes.length, kind: "settings", bytes });
  }
  if (!config && !secrets) return { entries: [], manifest: null, summary: null };
  return {
    entries,
    manifest: { config, secrets },
    summary: { config: config ? [...config.keys] : [], secrets: secrets ? [...secrets.names] : [] },
  };
}

/**
 * Captures the archive for one export. `settings` is `null` or
 * `{ config, secrets, passphrase }` (the halves from
 * `collectPortableSettings`; the passphrase is needed only with secrets).
 *
 * Resolves `{ exportId, backupId, createdAt, manifestDraft, entries, files,
 * bytes, zipBytes, settings: { config: [keys], secrets: [names] } | null,
 * warnings, mode: "hardlink" | "live" | "dry-run", dataDir, release() }`.
 * Whoever obtains a capture awaits `release()` in a `finally` (idempotent);
 * a dry run has already released everything when it resolves.
 *
 * Throws `LocalBackupError`: `archive_maintenance`, `archive_invalid`
 * (`errors`), `backup_unportable_path` (`paths`), `backup_too_large`,
 * `archive_changed`, `settings_invalid`, `passphrase_required`,
 * `passphrase_weak`, `invalid_request`, `internal_error`.
 *
 * `link` replaces `fs.link` (tests force the live fallback with it).
 */
export async function captureExport({
  dataDir, settings = null, source = "cli", appVersion = "0.0.0", now = () => new Date(), dryRun = false, link = fsLink,
} = {}) {
  if (typeof dataDir !== "string" || !dataDir) throw new LocalBackupError("invalid_request");
  if (!BACKUP_SOURCES.includes(source)) throw new LocalBackupError("invalid_request");
  const version = typeof appVersion === "string" && APP_VERSION.test(appVersion) ? appVersion : "0.0.0";
  const root = path.resolve(dataDir);
  const requestedSettings = settingsInput(settings);

  const rootInfo = await lstatOrNull(root);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new LocalBackupError("archive_invalid", { errors: ["The data directory does not exist or is not a folder"] });
  }
  if ((await archiveMaintenanceStatus(root)).active) throw new LocalBackupError("archive_maintenance");
  await cleanStaleExports(root).catch(() => {});

  const exportId = randomUUID();
  const createdAt = now();
  let directory = null;
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    if (!directory) return;
    try { await removeTree(directory); }
    finally { activeExports.delete(directory); }
  };
  try {
    directory = await createExportDirectory(root, exportId, () => createdAt);
    const captured = await withArchiveWriteLease(root, () => captureArchive({ dataDir: root, directory, dryRun, link }), { notify: false });

    const backupId = exportId;
    const settingsParts = await buildSettingsEntries({ settings: requestedSettings, backupId });
    const warnings = captured.historicalMissing.map((name) => `Historical source photo not in the archive (kept as a reference only): ${name}`);
    const filesDir = path.join(directory, "files");
    const catalogEntries = [];
    const mediaEntries = [];
    for (const file of captured.files) {
      const name = `${DATA_PREFIX}${file.path}`;
      const catalog = captured.catalogs.get(file.path);
      if (catalog) catalogEntries.push({ name, size: catalog.size, kind: "catalog", path: file.path, sha256: catalog.sha256, bytes: catalog.bytes });
      else {
        mediaEntries.push({
          name,
          size: file.size,
          kind: "media",
          path: file.path,
          source: captured.mode === "hardlink" ? path.join(filesDir, ...file.path.split("/")) : path.join(root, ...file.path.split("/")),
          key: file.key,
        });
      }
    }
    const inventory = { version: ARCHIVE_SCHEMA_VERSION, files: captured.files.map(({ path: relative, size, sha256: digest }) => ({ path: relative, size, sha256: digest })) };
    const manifestDraft = createManifest({
      backupId,
      createdAt,
      appVersion: version,
      source,
      archiveGeneration: archiveGenerationOf(captured.catalogs),
      inventory,
      settings: settingsParts.manifest,
    });
    const manifestSize = manifestByteLength(manifestDraft);
    const entries = [...catalogEntries, ...mediaEntries, ...settingsParts.entries, { name: MANIFEST_ENTRY, size: manifestSize, kind: "manifest" }];
    const zipBytes = backupZipSize(entries.map(({ name, size }) => ({ name, size })));
    const capture = {
      exportId,
      backupId,
      createdAt: manifestDraft.createdAt,
      manifestDraft,
      entries,
      files: manifestDraft.archive.files,
      bytes: manifestDraft.archive.bytes,
      zipBytes,
      settings: settingsParts.summary,
      warnings,
      mode: captured.mode,
      dataDir: root,
      release,
    };
    if (dryRun) await release();
    return capture;
  } catch (error) {
    await release().catch(() => {});
    throw toLocalBackupError(error);
  }
}

// ---------------------------------------------------------------- stream

function waitClosed(stream) {
  if (stream.closed !== false) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    stream.once("close", () => { clearTimeout(timer); resolve(); });
  });
}

async function openLiveMedia(entry) {
  const before = await lstatOrNull(entry.source);
  if (!before || !before.isFile() || !sameKey(statKey(before), entry.key)) throw new LocalBackupError("archive_changed");
  const input = createReadStream(entry.source);
  const checked = new Transform({
    transform(chunk, _encoding, done) { done(null, chunk); },
    flush(done) {
      waitClosed(input)
        .then(() => lstatOrNull(entry.source))
        .then((after) => {
          if (!after || !sameKey(statKey(after), entry.key)) done(new LocalBackupError("archive_changed"));
          else done();
        }, done);
    },
  });
  input.on("error", (error) => checked.destroy(error));
  checked.on("close", () => { if (!input.closed) input.destroy(); });
  return input.pipe(checked);
}

function openEntry(entry, mode) {
  if (entry.kind === "catalog" || entry.kind === "settings") return Readable.from([entry.bytes]);
  if (entry.kind === "media") return mode === "live" ? openLiveMedia(entry) : createReadStream(entry.source);
  throw new TypeError(`Unexpected entry kind: ${entry.kind}`);
}

/**
 * Writes the zip of a capture to `output` (a new file path or a writable
 * stream). Every media file is hashed while it streams; a file whose size,
 * or in live mode whose `stat`, differs from the capture fails the export
 * with `archive_changed` before the central directory is written. The last
 * entry is `backup.json` with the real hashes, exactly as long as planned.
 * `onProgress({ files, doneFiles, bytes, doneBytes })` counts zip entries.
 * Resolves `{ manifest, bytes }`.
 */
export async function streamExport(capture, output, { signal, onProgress } = {}) {
  if (!capture || !Array.isArray(capture.entries) || !capture.manifestDraft) throw new TypeError("streamExport needs a capture");
  const digests = new Map();
  let manifest = null;
  const manifestEntry = capture.entries.find((entry) => entry.kind === "manifest");
  const totalBytes = capture.entries.reduce((total, entry) => total + entry.size, 0);
  const buildManifest = async () => {
    if (capture.mode === "live" && (await archiveMaintenanceStatus(capture.dataDir)).active) throw new LocalBackupError("archive_maintenance");
    for (const entry of capture.entries) {
      if (entry.kind === "manifest") continue;
      const digest = digests.get(entry.name);
      if (!digest) throw new LocalBackupError("internal_error", { reason: "missing_digest" });
      if ((entry.kind === "catalog" || entry.kind === "settings") && digest !== (entry.sha256 ?? sha256(entry.bytes))) throw new LocalBackupError("archive_changed");
    }
    const draft = capture.manifestDraft;
    const files = draft.archive.inventory.files.map((file) => ({ path: file.path, size: file.size, sha256: digests.get(`${DATA_PREFIX}${file.path}`) }));
    manifest = createManifest({
      backupId: draft.backupId,
      createdAt: draft.createdAt,
      appVersion: draft.app.version,
      source: draft.app.source,
      archiveGeneration: draft.archive.archiveGeneration,
      inventory: { version: draft.archive.inventory.version, files },
      settings: draft.settings
        ? {
          config: draft.settings.config ? { size: draft.settings.config.size, sha256: draft.settings.config.sha256, keys: draft.settings.config.keys } : null,
          secrets: draft.settings.secrets ? { size: draft.settings.secrets.size, sha256: draft.settings.secrets.sha256, names: draft.settings.secrets.names } : null,
        }
        : null,
    });
    const bytes = serializeManifest(manifest);
    if (bytes.length !== manifestEntry.size) throw new LocalBackupError("internal_error", { reason: "manifest_size" });
    return Readable.from([bytes]);
  };
  const entries = capture.entries.map((entry) => ({
    name: entry.name,
    size: entry.size,
    open: entry.kind === "manifest" ? buildManifest : () => openEntry(entry, capture.mode),
  }));
  try {
    const result = await writeBackupZip({
      output,
      entries,
      signal,
      onEntry: ({ name, sha256: digest }) => { digests.set(name, digest); },
      onProgress: onProgress ? ({ doneFiles, doneBytes }) => onProgress({ files: entries.length, doneFiles, bytes: totalBytes, doneBytes }) : undefined,
    });
    return { manifest, bytes: result.bytes };
  } catch (error) {
    // A file that vanished while streaming (live mode, or a removed link).
    if (error?.code === "ENOENT") throw new LocalBackupError("archive_changed", {}, { cause: error });
    throw toLocalBackupError(error);
  }
}

// ---------------------------------------------------------------- file export

async function checkDestination({ dataDir, to, force }) {
  if (typeof to !== "string" || !to || !/\.zip$/i.test(to)) throw new LocalBackupError("invalid_request", { reason: "destination_not_zip" });
  const target = path.resolve(to);
  const parent = path.dirname(target);
  const parentInfo = await lstatOrNull(parent);
  if (!parentInfo || !parentInfo.isDirectory()) throw new LocalBackupError("invalid_request", { reason: "destination_folder_missing" });
  const root = path.resolve(dataDir);
  let realParent = parent;
  let realRoot = root;
  try { realParent = await realpath(parent); } catch { /* keep the lexical path */ }
  try { realRoot = await realpath(root); } catch { /* keep the lexical path */ }
  if (isInside(root, target) || isInside(realRoot, path.join(realParent, path.basename(target)))) {
    throw new LocalBackupError("invalid_request", { reason: "destination_inside_data_dir" });
  }
  const existing = await lstatOrNull(target);
  if (existing) {
    if (!force) throw new LocalBackupError("target_exists");
    if (!existing.isFile() || existing.isSymbolicLink()) throw new LocalBackupError("invalid_request", { reason: "destination_not_a_file" });
  }
  return target;
}

async function checkSpace({ directory, zipBytes, statfs }) {
  let info;
  try { info = await statfs(directory); }
  catch { return; }
  const available = Number(info.bavail) * Number(info.bsize);
  if (!Number.isFinite(available)) return;
  const required = zipBytes + Math.max(Math.ceil(zipBytes * SPACE_MARGIN_RATIO), MIN_SPACE_MARGIN_BYTES);
  if (available < required) throw new LocalBackupError("insufficient_space", { requiredBytes: required, availableBytes: available });
}

/** Moves the finished `.part` file onto `target`; without `force` it never replaces a file that appeared meanwhile. */
async function placeFile(part, target, force) {
  if (force) { await renameWithRetry(part, target); return; }
  try {
    await fsLink(part, target);
    await unlink(part).catch(() => {});
    return;
  } catch (error) {
    if (error?.code === "EEXIST") throw new LocalBackupError("target_exists");
    // No hard links on this volume: check, then rename.
  }
  if (await lstatOrNull(target)) throw new LocalBackupError("target_exists");
  await renameWithRetry(part, target);
}

/**
 * Exports the archive (and optional settings) to the zip file `to`: it must
 * end in `.zip`, its folder must exist, it must not be inside `dataDir`, and
 * it must not exist unless `force` (then it is replaced atomically). The
 * free space is checked first (`insufficient_space`). The zip is written to
 * `<to>.<uuid>.part` and renamed at the end; on `archive_changed` the whole
 * export runs again, up to three times; on failure no `.part` remains.
 * `onProgress({ phase: "scanning" | "writing", files, doneFiles, bytes, doneBytes })`.
 *
 * Resolves the `export-data` summary
 * `{ ok: true, to, backupId, files, bytes, zipBytes, settings, warnings }`.
 */
export async function exportBackupToFile({
  dataDir, to, settings = null, force = false, source = "cli", appVersion, onProgress, now, signal,
  link = fsLink, statfs = fsStatfs, warnings: extraWarnings = [],
} = {}) {
  if (typeof dataDir !== "string" || !dataDir) throw new LocalBackupError("invalid_request");
  const target = await checkDestination({ dataDir, to, force });
  let lastError = null;
  for (let attempt = 0; attempt < EXPORT_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) throw new LocalBackupError("cancelled");
    onProgress?.({ phase: "scanning", files: 0, doneFiles: 0, bytes: 0, doneBytes: 0 });
    const part = `${target}.${randomUUID()}.part`;
    let capture = null;
    try {
      capture = await captureExport({ dataDir, settings, source, appVersion, ...(now ? { now } : {}), link });
      await checkSpace({ directory: path.dirname(target), zipBytes: capture.zipBytes, statfs });
      const written = await streamExport(capture, part, {
        signal,
        onProgress: onProgress ? (state) => onProgress({ phase: "writing", ...state }) : undefined,
      });
      if (written.bytes !== capture.zipBytes) throw new LocalBackupError("internal_error", { reason: "zip_size" });
      await placeFile(part, target, force);
      return {
        ok: true,
        to: target,
        backupId: capture.backupId,
        files: capture.files,
        bytes: capture.bytes,
        zipBytes: written.bytes,
        settings: capture.settings,
        warnings: [...extraWarnings, ...capture.warnings],
      };
    } catch (error) {
      lastError = toLocalBackupError(error);
      if (lastError.code !== "archive_changed") throw lastError;
    } finally {
      await rm(part, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
      await capture?.release();
    }
  }
  throw lastError || new LocalBackupError("archive_changed");
}

// ---------------------------------------------------------------- settings

/**
 * The portable settings this installation has: every allowlisted key read
 * with `setting(name)` (empty values skipped), secrets only when
 * `includeSecrets`. The legacy `GEMINI_API_KEY` is used as
 * `GEMINI_API_KEY_PROD` when that is not set. Returns
 * `{ config, secrets, dropped: [{ key, reason }] }` (never values in `dropped`).
 */
export function collectPortableSettings({ setting, includeSecrets = false } = {}) {
  if (typeof setting !== "function") throw new TypeError("collectPortableSettings needs a setting(name) reader");
  const read = (name) => {
    const value = setting(name);
    return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
  };
  const config = {};
  for (const key of PORTABLE_CONFIG_KEY_LIST) {
    const value = read(key);
    if (value !== "") config[key] = value;
  }
  const secrets = {};
  if (includeSecrets) {
    for (const key of PORTABLE_SECRET_KEY_LIST) {
      const value = read(key);
      if (value !== "") secrets[key] = value;
    }
    if (!secrets.GEMINI_API_KEY_PROD) {
      const legacy = read(LEGACY_GEMINI_KEY);
      if (legacy !== "") secrets[LEGACY_GEMINI_KEY] = legacy;
    }
  }
  return normalizePortableSettings({ config, secrets });
}

// ---------------------------------------------------------------- CLI

export const EXPORT_DATA_HELP = `Usage: node scripts/server.mjs export-data --to <file.zip> [options]

Writes a local backup of the Wardrobe archive (catalogs, images, reference
photos) to a new zip file. Never includes .env, .google-drive/,
.cloudflare-r2/, .local-backup/, jobs/, locks or caches. Safe to run while the
server is running.

  --to <file.zip>       The backup file to create (its folder must exist)
  --data-dir <dir>      Data directory (default WARDROBE_DATA_DIR or <root>/data)
  --root <dir>          Folder whose .env is read for --settings (default: the
                        current directory; .env is not read when
                        WARDROBE_MANAGED_CONFIG is on)
  --settings            Include the non-secret settings (provider, models,
                        cloud destination IDs) in settings/config.json
  --secrets             Also include the API keys and credentials, encrypted
                        with a passphrase (implies --settings)
  --passphrase-stdin    Read the passphrase from the first line of stdin
                        (otherwise it is asked for when stdin is a terminal)
  --source <cli|desktop>  Recorded in the backup (default cli)
  --force               Replace <file.zip> if it exists
  --progress            Print {"progress":{…}} lines on stderr
  -h, --help            Show this help

Prints {"ok":true,"to","backupId","files","bytes","zipBytes","settings",
"warnings"} as JSON on stdout. Errors are one {"error":{…}} JSON line on
stderr. Exit codes: 0 exported, 1 failed, 2 usage error, invalid archive or
passphrase, 3 <file.zip> exists (use --force).
`;

// Resolves once the text is handed to the OS, so the process.exit() that
// follows in server.mjs cannot cut a piped line short.
function write(stream, text) {
  return new Promise((resolve) => {
    try { stream.write(text, () => resolve()); }
    catch { resolve(); }
  });
}

function errorLine(error) {
  return `${JSON.stringify({ error: localBackupErrorPayload(error) })}\n`;
}

/** The first line of `stdin` (without the line break), at most 16 KiB; `null` without stdin. */
export async function readFirstLine(stdin) {
  if (!stdin || typeof stdin.on !== "function") return null;
  const chunks = [];
  let total = 0;
  const bytes = await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      stdin.pause?.();
    };
    const finish = (value) => { if (settled) return; settled = true; cleanup(); resolve(value); };
    const onData = (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const newline = buffer.indexOf(0x0a);
      const part = newline >= 0 ? buffer.subarray(0, newline) : buffer;
      chunks.push(Buffer.from(part));
      total += part.length;
      if (newline >= 0 || total > MAX_PASSPHRASE_INPUT_BYTES) finish(Buffer.concat(chunks));
    };
    const onEnd = () => finish(Buffer.concat(chunks));
    const onError = (error) => { if (settled) return; settled = true; cleanup(); reject(error); };
    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("error", onError);
    stdin.resume?.();
  });
  for (const chunk of chunks) chunk.fill(0);
  const text = bytes.toString("utf8").replace(/\r$/, "");
  bytes.fill(0);
  return text;
}

/** Reads one line from a terminal without echoing it. */
export function promptHidden(stdin, stderr, prompt) {
  return new Promise((resolve, reject) => {
    let value = "";
    stderr.write(prompt);
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.setEncoding?.("utf8");
    const done = (error) => {
      stdin.off("data", onData);
      try { stdin.setRawMode(wasRaw); } catch { /* the terminal is gone */ }
      stdin.pause();
      stderr.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const character of String(chunk)) {
        if (character === "\r" || character === "\n" || character === "\u0004") { done(); return; }
        if (character === "\u0003") { done(new LocalBackupError("cancelled")); return; }
        if (character === "\u007f" || character === "\b") value = Array.from(value).slice(0, -1).join("");
        else if (character >= " ") value += character;
      }
    };
    stdin.on("data", onData);
    stdin.resume();
  });
}

async function obtainPassphrase({ fromStdin, stdin, stderr }) {
  if (fromStdin) {
    const value = await readFirstLine(stdin);
    if (value === null) throw new LocalBackupError("passphrase_required");
    return value;
  }
  if (stdin?.isTTY && typeof stdin.setRawMode === "function") {
    const first = await promptHidden(stdin, stderr, "Passphrase for the secrets (at least 12 characters): ");
    const weakness = passphraseError(first);
    if (weakness) throw new LocalBackupError(weakness);
    const second = await promptHidden(stdin, stderr, "Repeat the passphrase: ");
    if (first !== second) throw new LocalBackupError("invalid_request", { reason: "passphrase_mismatch" });
    return first;
  }
  throw new LocalBackupError("passphrase_required");
}

/**
 * `{ progress: { phase, files, doneFiles, bytes, doneBytes } }` lines on
 * stderr: at most one every `intervalMs`, and the latest state again at
 * least every `heartbeatMs` while the command works.
 */
export function progressReporter(stderr, { enabled, intervalMs = 250, heartbeatMs = 5000 } = {}) {
  if (!enabled) return { update() {}, stop() {} };
  let state = null;
  let lastAt = 0;
  const emit = () => {
    if (!state) return;
    lastAt = Date.now();
    try { stderr.write(`${JSON.stringify({ progress: state })}\n`); } catch { /* stderr is gone */ }
  };
  const timer = setInterval(() => { if (Date.now() - lastAt >= heartbeatMs - 50) emit(); }, Math.min(heartbeatMs, 1000));
  timer.unref?.();
  return {
    update(next) {
      const phaseChanged = !state || state.phase !== next.phase;
      state = { phase: next.phase, files: next.files, doneFiles: next.doneFiles, bytes: next.bytes, doneBytes: next.doneBytes };
      if (phaseChanged || Date.now() - lastAt >= intervalMs) emit();
    },
    stop() { clearInterval(timer); },
  };
}

function usageError(reason) {
  return new LocalBackupError("invalid_request", { reason, help: "node scripts/server.mjs export-data --help" });
}

export function parseReason(error) {
  // parseArgs messages can quote a stray argument (it could be a secret typed
  // by mistake), so only the kind of mistake is reported.
  switch (error?.code) {
    case "ERR_PARSE_ARGS_UNKNOWN_OPTION": return "unknown_option";
    case "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL": return "unexpected_argument";
    case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE": return "invalid_option_value";
    default: return "invalid_arguments";
  }
}

/**
 * CLI entry for `server.mjs export-data`. Resolves with the exit code.
 * `io`: `{ stdin, stdout, stderr, env, cwd, now, appVersion }` (tests also
 * pass `link` and `statfs`).
 */
export async function runExportDataCli(argv, {
  stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env, cwd = process.cwd(),
  now, appVersion, link, statfs,
} = {}) {
  let flags;
  try {
    ({ values: flags } = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        to: { type: "string" },
        "data-dir": { type: "string" },
        root: { type: "string" },
        settings: { type: "boolean", default: false },
        secrets: { type: "boolean", default: false },
        "passphrase-stdin": { type: "boolean", default: false },
        source: { type: "string" },
        force: { type: "boolean", default: false },
        progress: { type: "boolean", default: false },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (error) {
    const failure = usageError(parseReason(error));
    await write(stderr, errorLine(failure));
    return failure.exitCode;
  }
  if (flags.help) { await write(stdout, EXPORT_DATA_HELP); return EXPORT_DATA_EXIT.ok; }

  const reporter = progressReporter(stderr, { enabled: flags.progress });
  try {
    if (!flags.to) throw usageError("missing_to");
    const source = flags.source ?? "cli";
    if (!["cli", "desktop"].includes(source)) throw usageError("invalid_source");
    const root = path.resolve(cwd, flags.root || ".");
    const dataDir = path.resolve(root, flags["data-dir"] || env.WARDROBE_DATA_DIR || "data");
    const includeSecrets = flags.secrets;
    const includeSettings = flags.settings || includeSecrets;
    const warnings = [];
    let settings = null;
    if (includeSettings) {
      const fileEnv = isManagedConfigValue(env[MANAGED_CONFIG_ENV]) ? {} : await readEnvFile(root);
      const setting = (name) => env[name] || fileEnv[name] || "";
      const collected = collectPortableSettings({ setting, includeSecrets });
      for (const { key, reason } of collected.dropped) warnings.push(`Setting ${key} was not exported (${reason})`);
      if (includeSecrets && !Object.keys(collected.secrets).length) warnings.push("No secrets are configured: the backup holds no settings/secrets.json");
      let passphrase = null;
      if (Object.keys(collected.secrets).length) {
        passphrase = await obtainPassphrase({ fromStdin: flags["passphrase-stdin"], stdin, stderr });
        const weakness = passphraseError(passphrase);
        if (weakness) throw new LocalBackupError(weakness);
      }
      if (!Object.keys(collected.config).length && !Object.keys(collected.secrets).length) warnings.push("No settings are configured: the backup holds no settings");
      settings = { config: collected.config, secrets: collected.secrets, passphrase };
    }
    const summary = await exportBackupToFile({
      dataDir,
      to: path.resolve(cwd, flags.to),
      settings,
      force: flags.force,
      source,
      appVersion,
      now,
      link,
      statfs,
      warnings,
      onProgress: (state) => reporter.update(state),
    });
    reporter.stop();
    await write(stdout, `${JSON.stringify(summary)}\n`);
    return EXPORT_DATA_EXIT.ok;
  } catch (error) {
    reporter.stop();
    const failure = toLocalBackupError(error);
    await write(stderr, errorLine(failure));
    return failure.exitCode;
  }
}
