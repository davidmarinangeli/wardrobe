/**
 * `node scripts/server.mjs import-data --from <dir|file.zip> --to <dataDir> [--replace]`
 *
 * Copies an existing Wardrobe data folder (a repo clone's `data/`, a restored
 * backup) or a local backup zip (`export-data`) into the data directory the
 * desktop app uses. Only the portable archive is copied: the catalogs, the
 * media roots and the canonical reference photos, through the same inventory,
 * allowlist and validation the Google Drive archive uses. `.env`,
 * `.google-drive/`, `jobs/`, locks, temp files and backups never travel.
 *
 * The copy is staged next to the target and verified before it is renamed into
 * place, so a failed import leaves the target as it was. A zip is extracted
 * straight into that staging folder (one copy), each file verified against the
 * backup's manifest. The staging folder carries an owner record (`owner.json`):
 * one left by a killed run is removed by the next import into the same folder
 * and at server start (`cleanStaleImportStagings`). When the target already
 * held an archive, the staged one gets an archive generation above it (open
 * tabs then take the imported state instead of discarding it as older). With
 * `--settings apply` the settings a backup carries are written to
 * `<root>/.env` once the data is in place. The server must not be running on
 * `<dataDir>` while this runs.
 *
 * Exit codes: 0 imported (JSON summary on stdout), 1 unexpected failure,
 * 2 usage error, invalid source or wrong passphrase (report on stderr),
 * 3 the target already holds a wardrobe and --replace was not given.
 */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { groupOfKey } from "../shared/portable-settings.mjs";
import { archiveActivity, processAlive } from "./archive-coordinator.mjs";
import { buildArchiveInventory, createArchiveSnapshot, hashArchiveFile, validateArchive } from "./archive-store.mjs";
import { catalogGeneration, transformRestoredArchive } from "./archive-transaction.mjs";
import { LocalBackupError, localBackupErrorPayload } from "./local-backup-format.mjs";
import { importTimestamp } from "./local-backup-recovery.mjs";
import { isManagedConfigValue, MANAGED_CONFIG_ENV } from "./runtime-config.mjs";

export const IMPORT_DATA_EXIT = Object.freeze({ ok: 0, failed: 1, invalid: 2, targetPopulated: 3 });

export class DataImportError extends Error {
  constructor(code, message, { exitCode = IMPORT_DATA_EXIT.failed, details = {} } = {}) {
    super(message);
    this.name = "DataImportError";
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

async function lstatOrNull(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function samePath(a, b) {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// Shared with the web import, which names its kept previous archive the same way;
// still exported from here, where it was first defined.
export { importTimestamp };

async function freeSibling(base) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = attempt ? `${base}-${attempt}` : base;
    if (!(await lstatOrNull(candidate))) return candidate;
  }
  throw new DataImportError("target_busy", `Could not find a free name next to ${base}`);
}

/** The owner record in an import staging folder: `{ pid, token, createdAt }`. */
export const STAGING_OWNER_FILE = "owner.json";
/** A staging folder without an owner record is a leftover once it is this old (killed before writing it, or made by an older version). */
export const STALE_IMPORT_STAGING_MS = 60 * 60 * 1000;
/** No import runs this long: an older staging is a leftover even if its pid now belongs to another live program. */
export const MAX_IMPORT_STAGING_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_OWNER_BYTES = 4 * 1024;
/** `readStagingOwner`: the record exists but could not be read now (the folder is left for a later sweep). */
const UNREADABLE_OWNER = Symbol("unreadable owner");

/**
 * Owner tokens of the stagings the imports of this process are using. It
 * lives on `globalThis` because Vite bundles the config with these scripts
 * inlined: the server's copy of this module and one imported directly must
 * share it.
 */
const activeStagings = (globalThis[Symbol.for("wardrobe.data-import.active-stagings")] ??= new Set());

/**
 * Creates the staging folder `<parent>/.<name>.import-<stamp>[-N]` of an
 * import into `target`, exclusively (two imports never share one), and writes
 * its owner record. Resolves `{ root, token }`; release it with
 * `releaseImportStaging`.
 */
export async function createImportStaging(target, stamp) {
  const base = path.join(path.dirname(target), `.${path.basename(target)}.import-${stamp}`);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const root = attempt ? `${base}-${attempt}` : base;
    try { await mkdir(root, { mode: 0o700 }); }
    catch (error) { if (error.code === "EEXIST") continue; throw error; }
    const token = randomUUID();
    // In the set before the record exists: a sweep of this process never sees it as released.
    activeStagings.add(token);
    try {
      const handle = await open(path.join(root, STAGING_OWNER_FILE), "wx", 0o600);
      try { await handle.writeFile(`${JSON.stringify({ pid: process.pid, token, createdAt: Date.now() })}\n`); }
      finally { await handle.close(); }
    } catch (error) {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
      activeStagings.delete(token);
      throw error;
    }
    return { root, token };
  }
  throw new DataImportError("target_busy", `Could not find a free name next to ${base}`);
}

/** Removes a staging folder, then releases its token: a folder whose removal failed is a leftover for the next sweep. */
export async function releaseImportStaging({ root, token }) {
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
  activeStagings.delete(token);
}

/**
 * The owner record of a staging folder: `{ pid, token, createdAt }`, `null`
 * when there is no usable one (missing, not a regular file, too large, not
 * JSON, no valid pid), `UNREADABLE_OWNER` on any other read error.
 */
async function readStagingOwner(directory) {
  const file = path.join(directory, STAGING_OWNER_FILE);
  let bytes;
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_OWNER_BYTES) return null;
    bytes = await readFile(file);
  } catch (error) {
    return error.code === "ENOENT" ? null : UNREADABLE_OWNER;
  }
  if (bytes.length > MAX_OWNER_BYTES) return null;
  let value;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { return null; }
  if (!value || typeof value !== "object" || !Number.isSafeInteger(value.pid) || value.pid < 1) return null;
  return {
    pid: value.pid,
    token: typeof value.token === "string" ? value.token : null,
    createdAt: Number.isFinite(value.createdAt) ? value.createdAt : null,
  };
}

function stagingIsStale(owner, info, now) {
  if (!owner) return now - info.mtimeMs > STALE_IMPORT_STAGING_MS;
  // This process (also a server that got the pid of a killed import): stale once released.
  if (owner.pid === process.pid) return !activeStagings.has(owner.token);
  if (!processAlive(owner.pid)) return true;
  return now - (owner.createdAt ?? info.mtimeMs) > MAX_IMPORT_STAGING_AGE_MS;
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A path compared the way the file system does: NFC, and without case on Windows and macOS. */
function foldPath(value) {
  const normal = value.normalize("NFC");
  return process.platform === "win32" || process.platform === "darwin" ? normal.toLowerCase() : normal;
}

/** Each path as given and, when it exists, through its links. */
async function withRealPaths(paths) {
  const out = [];
  for (const entry of paths) {
    const resolved = path.resolve(entry);
    out.push(resolved);
    const real = await realpath(resolved).catch(() => null);
    if (real && real !== resolved) out.push(real);
  }
  return out;
}

/**
 * Removes the staging folders that imports into `target` left next to it
 * when they were killed (or could not remove them): `.<name>.import-<stamp>[-N]`
 * real directories (never files, symlinks or junctions) whose owner process
 * has ended, whose owner is this process but no longer uses them, whose owner
 * record is older than `MAX_IMPORT_STAGING_AGE_MS`, or that have no owner
 * record and are older than `STALE_IMPORT_STAGING_MS`. A folder whose record
 * exists but cannot be read now is left for a later sweep, and so is one that
 * holds a path of `keep` (the source of the running import). Every folder is
 * judged before any is removed. Resolves the names removed.
 */
export async function cleanStaleImportStagings(target, { now = Date.now, keep = [] } = {}) {
  const resolved = path.resolve(target);
  const name = path.basename(resolved);
  if (!name) return [];
  const parent = path.dirname(resolved);
  let names;
  try { names = await readdir(parent); }
  catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return []; throw error; }
  const pattern = new RegExp(`^\\.${escapeRegExp(name.normalize("NFC"))}\\.import-\\d{8}T\\d{6}Z(?:-\\d{1,2})?$`, "iu");
  const kept = (await withRealPaths(keep)).map(foldPath);
  const parents = [...new Set([parent, await realpath(parent).catch(() => parent)])];
  const stale = [];
  for (const entry of names) {
    if (!pattern.test(entry.normalize("NFC"))) continue;
    const holdsKept = parents.some((folder) => {
      const directory = foldPath(path.join(folder, entry));
      return kept.some((file) => isInside(directory, file));
    });
    if (holdsKept) continue;
    const directory = path.join(parent, entry);
    const info = await lstat(directory).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
    const owner = await readStagingOwner(directory);
    if (owner === UNREADABLE_OWNER || !stagingIsStale(owner, info, now())) continue;
    stale.push(entry);
  }
  const removed = [];
  for (const entry of stale) {
    try {
      await rm(path.join(parent, entry), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      removed.push(entry);
    } catch {
      // Still there (a file held open on Windows): the next sweep tries again.
    }
  }
  return removed;
}

/**
 * Validates the source like an archive snapshot: the inventory must be
 * complete, every inventoried file must match, and every referenced media file
 * must exist. Returns the validation, or throws `archive_invalid`.
 */
export async function validateImportSource(from) {
  const info = await lstatOrNull(from);
  if (!info) throw new DataImportError("source_missing", `Source folder not found: ${from}`, { exitCode: IMPORT_DATA_EXIT.invalid });
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new DataImportError("source_invalid", `Source is not a folder: ${from}`, { exitCode: IMPORT_DATA_EXIT.invalid });
  }
  let inventory;
  try { inventory = await buildArchiveInventory(from); }
  catch (error) {
    throw new DataImportError("archive_invalid", `The source is not a valid Wardrobe archive: ${error.message}`, {
      exitCode: IMPORT_DATA_EXIT.invalid,
      details: { errors: [error.message], historicalMissing: [] },
    });
  }
  const validation = await validateArchive(from, inventory);
  const errors = [...validation.errors];
  if (!inventory.files.some((entry) => entry.path === "library.json")) {
    errors.unshift(`No library.json in ${from}: this is not a Wardrobe data folder`);
  }
  if (errors.length) {
    throw new DataImportError("archive_invalid", "The source is not a valid, complete Wardrobe archive", {
      exitCode: IMPORT_DATA_EXIT.invalid,
      details: { errors, historicalMissing: validation.historicalMissing || [] },
    });
  }
  return validation;
}

/** An unpacked backup zip: its archive is the `data/` folder inside, which is what to import. */
async function refuseUnpackedBackup(source) {
  const manifest = await lstatOrNull(path.join(source, "backup.json"));
  const data = await lstatOrNull(path.join(source, "data"));
  if (manifest?.isFile() && data?.isDirectory()) {
    const inner = path.join(source, "data");
    throw new DataImportError("usage", `${source} is an unpacked backup: import its data folder with --from ${inner}`, {
      exitCode: IMPORT_DATA_EXIT.invalid,
      details: { from: inner },
    });
  }
}

/**
 * The target as it is now. Refuses a target that is not a folder
 * (`target_invalid`), a populated one without `replace` (`target_populated`),
 * and one a live process is using as an archive root (a maintenance record or
 * a writer lease of a live pid: `archive_maintenance`).
 */
async function inspectTarget(target, replace) {
  const targetInfo = await lstatOrNull(target);
  if (targetInfo && (targetInfo.isSymbolicLink() || !targetInfo.isDirectory())) {
    throw new DataImportError("target_invalid", `Target is not a folder: ${target}`);
  }
  const targetEntries = targetInfo ? await readdir(target) : [];
  const populated = targetEntries.includes("library.json");
  if (populated && !replace) {
    throw new DataImportError("target_populated", `${target} already contains a wardrobe (library.json). Pass --replace to move it aside and import over it.`, {
      exitCode: IMPORT_DATA_EXIT.targetPopulated,
    });
  }
  if (targetInfo) {
    const activity = await archiveActivity(target);
    if (activity.maintenance || activity.writers) throw new LocalBackupError("archive_maintenance");
  }
  return {
    targetInfo,
    targetEntries,
    populated,
    holdsArchive: populated || targetEntries.includes("archive-metadata.json"),
  };
}

/** The inventory with fresh size and hash for the two catalogs the generation transform rewrites. */
async function refreshGenerationCatalogs(directory, inventory) {
  const files = new Map(inventory.files.map((entry) => [entry.path, entry]));
  for (const name of ["archive-metadata.json", "browser-state.json"]) {
    const file = path.join(directory, name);
    if (await lstatOrNull(file)) files.set(name, { path: name, ...(await hashArchiveFile(file)) });
  }
  return { version: inventory.version, files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path, "en")) };
}

const summed = (inventory) => inventory.files.reduce((total, entry) => total + entry.size, 0);

/**
 * Stages the archive next to the target (`prepare(stagingRoot)` resolves
 * `{ directory, inventory }`), lifts its generation above the archive the
 * target holds (if any), then puts it in place: a target with content is
 * moved to `<to>.before-import-<stamp>` first, and put back if the final
 * rename fails. The staging folder is removed at the end; if this process is
 * killed first, its owner record lets `cleanStaleImportStagings` remove it.
 */
async function stageAndPlace({ target, state, now, warnings, prepare, onProgress, signal }) {
  const stamp = importTimestamp(now());
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });
  // Staged next to the target, on the same volume, so placing it is a rename.
  const staging = await createImportStaging(target, stamp);
  let backup = null;
  try {
    const staged = await prepare(staging.root);
    let inventory = staged.inventory;
    let archiveGeneration;
    if (state.holdsArchive) {
      // Contract 9: the imported archive must be newer than the one it replaces.
      archiveGeneration = await transformRestoredArchive(staged.directory, target);
      inventory = await refreshGenerationCatalogs(staged.directory, inventory);
    } else {
      archiveGeneration = Math.max(await catalogGeneration(staged.directory, "archive-metadata.json"), await catalogGeneration(staged.directory, "browser-state.json"));
    }
    const files = inventory.files.length;
    const bytes = summed(inventory);
    onProgress?.({ phase: "placing", files, doneFiles: 0, bytes, doneBytes: 0 });
    if (signal?.aborted) throw new LocalBackupError("cancelled");
    if (state.targetEntries.length) {
      backup = await freeSibling(`${target}.before-import-${stamp}`);
      try { await rename(target, backup); }
      catch (error) {
        // The caller may have stopped its server already (the desktop app
        // does): on Windows any open file in the folder blocks the rename.
        throw new DataImportError("target_busy", `Could not move ${target} aside (${error.code || error.message}). A file in it is open in another program (a Wardrobe server still running on it, an editor, a backup or antivirus tool). Close it and try again.`);
      }
      if (!state.populated) warnings.push(`${target} held files but no wardrobe; they were moved to ${backup}`);
    } else if (state.targetInfo) {
      await rmdir(target);
    }
    try { await rename(staged.directory, target); }
    catch (error) {
      if (backup) await rename(backup, target).catch(() => {});
      throw error;
    }
    onProgress?.({ phase: "placing", files, doneFiles: files, bytes, doneBytes: bytes });
    return { files, bytes, warnings, to: target, backup, archiveGeneration };
  } finally {
    await releaseImportStaging(staging);
  }
}

const historicalWarnings = (names) => names.map((name) => `Historical source photo not in the archive (kept as a reference only): ${name}`);

function isBackupZip(source, info) {
  return Boolean(info?.isFile()) && /\.zip$/i.test(source);
}

/**
 * Imports `from` (a data folder or a backup zip) into `to`. Resolves with
 * `{ files, bytes, warnings, to, backup, source, archiveGeneration, settings }`:
 * `source` is `{ kind: "folder" | "backup", backupId, createdAt, appVersion }`
 * (null fields for a folder), `archiveGeneration` the generation of the
 * archive now in place, `settings` `{ applied, skipped: [{ group, reason }], shadowed }`
 * with `settings: "apply"`, otherwise null.
 *
 * - `to` missing or empty: the staged copy becomes `to`, byte for byte.
 * - `to` holds a `library.json`: refused (`target_populated`) unless `replace`,
 *   which first moves `to` to `<to>.before-import-<timestamp>`.
 * - `to` holds other files but no wardrobe (what a server leaves behind after
 *   one start): moved aside the same way, with a warning, so nothing is lost.
 * - `to` held an archive (`library.json` or `archive-metadata.json`): the
 *   imported generation is lifted above it (`transformRestoredArchive`).
 *
 * Backup options: `settings` (`"skip"` default, or `"apply"`: write the
 * chosen groups to `<root>/.env` after the data is in place; refused for a
 * folder and with `WARDROBE_MANAGED_CONFIG` on in `env`), `settingsGroups`
 * (default: every group the backup has), `passphrase` (a string, or a
 * function resolving it, called only when a chosen group has secrets; it is
 * checked before the target is touched), `onProgress({ phase, files,
 * doneFiles, bytes, doneBytes })` with phases `extracting`, `verifying`,
 * `placing` (always `verifying` first), `signal`, `statfs` (tests).
 *
 * Before the target and the free space are checked, the staging folders a
 * killed import into `to` left next to it are removed
 * (`cleanStaleImportStagings`), never one that holds `from`.
 */
export async function importDataFolder({
  from, to, replace = false, now = () => new Date(),
  settings = "skip", settingsGroups = null, passphrase = null, root = process.cwd(), env = process.env,
  onProgress, signal, statfs,
} = {}) {
  if (!from || !to) throw new DataImportError("usage", "Both --from and --to are required", { exitCode: IMPORT_DATA_EXIT.invalid });
  const source = path.resolve(from);
  const target = path.resolve(to);
  if (samePath(source, target) || isInside(source, target) || isInside(target, source)) {
    throw new DataImportError("usage", "--from and --to must be separate folders, neither inside the other", { exitCode: IMPORT_DATA_EXIT.invalid });
  }
  if (settings !== "skip" && settings !== "apply") throw new LocalBackupError("invalid_request", { reason: "invalid_settings_mode" });

  // Removing a leftover and validating the source both take a while: report
  // the phase first, so a caller with an inactivity timeout (the desktop app)
  // keeps receiving progress lines meanwhile.
  onProgress?.({ phase: "verifying", files: 0, doneFiles: 0, bytes: 0, doneBytes: 0 });
  // Before the space check, so the space a leftover held counts.
  await cleanStaleImportStagings(target, { keep: [source] }).catch(() => {});

  const sourceInfo = await lstatOrNull(source);
  if (isBackupZip(source, sourceInfo)) {
    return importBackupZip({ source, target, replace, now, settings, settingsGroups, passphrase, root, env, onProgress, signal, statfs });
  }
  if (settings === "apply") throw new LocalBackupError("invalid_request", { reason: "settings_need_backup" });
  if (sourceInfo?.isDirectory()) await refuseUnpackedBackup(source);

  const validation = await validateImportSource(source);
  const state = await inspectTarget(target, replace);
  const sourceBytes = summed(validation.inventory);
  onProgress?.({ phase: "extracting", files: validation.inventory.files.length, doneFiles: 0, bytes: sourceBytes, doneBytes: 0 });
  const placed = await stageAndPlace({
    target,
    state,
    now,
    warnings: historicalWarnings(validation.historicalMissing),
    onProgress,
    signal,
    prepare: async (stagingRoot) => {
      const snapshot = await createArchiveSnapshot({ sourceDir: source, stagingRoot });
      return { directory: snapshot.directory, inventory: snapshot.inventory };
    },
  });
  return { ...placed, source: { kind: "folder", backupId: null, createdAt: null, appVersion: null }, settings: null };
}

async function importBackupZip({ source, target, replace, now, settings, settingsGroups, passphrase, root, env, onProgress, signal, statfs }) {
  const backupImport = await import("./local-backup-import.mjs");
  try {
    const apply = settings === "apply";
    if (apply && isManagedConfigValue(env?.[MANAGED_CONFIG_ENV])) throw new LocalBackupError("managed_by_desktop");
    const requestedGroups = backupImport.parseSettingsGroups(settingsGroups);

    // The backup first: manifest, entries and settings hashes, and the
    // passphrase when a chosen group has secrets. Nothing is touched yet.
    const preview = await backupImport.readBackupSettings({ from: source, includeSecrets: false });
    const { manifest } = preview;
    let groups = [];
    let backupSettings = null;
    if (apply) {
      groups = requestedGroups ?? backupImport.backupSettingsGroups(manifest);
      const needsSecrets = (manifest.settings?.secrets?.names ?? []).some((name) => groups.includes(groupOfKey(name)));
      if (needsSecrets) {
        const value = typeof passphrase === "function" ? await passphrase() : passphrase;
        backupSettings = await backupImport.readBackupSettings({ from: source, passphrase: value });
      } else {
        backupSettings = preview;
      }
    }

    const state = await inspectTarget(target, replace);
    await backupImport.assertImportSpace({ directory: path.dirname(target), bytes: manifest.archive.bytes, ...(statfs ? { statfs } : {}) });

    const warnings = [];
    const placed = await stageAndPlace({
      target,
      state,
      now,
      warnings,
      onProgress,
      signal,
      prepare: async (stagingRoot) => {
        const directory = path.join(stagingRoot, "data");
        const extracted = await backupImport.extractBackup({ from: source, targetDir: directory, signal, onProgress });
        if (extracted.manifest.backupId !== manifest.backupId || JSON.stringify(extracted.manifest.settings) !== JSON.stringify(manifest.settings)) {
          throw new LocalBackupError("backup_invalid", { errors: ["The backup file changed while it was being imported"] });
        }
        warnings.push(...historicalWarnings(extracted.historicalMissing));
        return { directory, inventory: extracted.inventory };
      },
    });

    // The data is in place: a failed settings write no longer undoes it.
    let settingsSummary = null;
    if (apply) {
      settingsSummary = { applied: [], skipped: [], shadowed: [] };
      if (groups.length) {
        try {
          const result = await backupImport.applySettingsToEnvFile({ root, settings: backupSettings, groups, env });
          settingsSummary = { applied: result.applied, skipped: result.skipped, shadowed: result.shadowed };
        } catch {
          settingsSummary = { applied: [], skipped: groups.map((group) => ({ group, reason: "write_failed" })), shadowed: [] };
          placed.warnings.push(`The data was imported, but the settings could not be written to ${path.join(root, ".env")}`);
        }
      }
    }
    return {
      ...placed,
      source: { kind: "backup", backupId: manifest.backupId, createdAt: manifest.createdAt, appVersion: manifest.app.version },
      settings: settingsSummary,
    };
  } catch (error) {
    if (error instanceof DataImportError || error instanceof LocalBackupError) throw error;
    throw backupImportError(error);
  }
}

function backupImportError(error) {
  const reason = typeof error?.code === "string" && /^E[A-Z0-9]+$/.test(error.code) ? { reason: error.code } : {};
  return new LocalBackupError("internal_error", reason, { cause: error });
}

export const IMPORT_DATA_HELP = `Usage: node scripts/server.mjs import-data --from <dir> --to <dataDir> [--replace]
       node scripts/server.mjs import-data --from <file.zip> --to <dataDir> [--replace]
         [--settings apply|skip] [--settings-groups ai,google-drive,cloudflare-r2]
         [--root <dir>] [--passphrase-stdin] [--progress]

Copies a Wardrobe data folder, or the archive of a local backup zip made by
export-data, into <dataDir>: catalogs, images and the reference photos. Never
copies .env, .google-drive/, jobs/, locks or backups. Stop the Wardrobe
server that uses <dataDir> first.

  --from <dir|file.zip>  The data folder to import (for example a clone's
                         data/; for an unpacked backup zip, its data/ folder)
                         or a backup zip
  --to <dataDir>         The data directory to fill
  --replace              If <dataDir> already holds a wardrobe, move it to
                         <dataDir>.before-import-<timestamp> and import anyway
  --settings apply|skip  With a backup zip: also write the settings it carries
                         to <root>/.env once the data is in place (default
                         skip; refused when WARDROBE_MANAGED_CONFIG is on)
  --settings-groups <list>  Only these groups (default: every group the
                         backup has); each group is applied whole or not at all
  --root <dir>           Folder whose .env receives the settings (default:
                         the current directory)
  --passphrase-stdin     Read the secrets passphrase from the first line of
                         stdin (otherwise it is asked for when stdin is a
                         terminal and a chosen group has secrets)
  --progress             Print {"progress":{…}} lines on stderr
  -h, --help             Show this help

Prints {"files","bytes","warnings","to","backup","source","archiveGeneration",
"settings"} as JSON on stdout. When <dataDir> already held an archive, the
imported one gets a higher archive generation so open tabs reload it. The
copy is staged in .<name>.import-<timestamp> next to <dataDir>; a staging
folder left by an interrupted run is removed by the next import-data (or
server start) once the process that made it has ended.
Exit codes: 0 imported, 1 failed, 2 usage error, invalid source or wrong
passphrase (JSON report on stderr), 3 <dataDir> already holds a wardrobe (use
--replace).
`;

// Resolves once the text is handed to the OS, so the process.exit() that
// follows in server.mjs cannot cut a piped summary short.
function write(stream, text) {
  return new Promise((resolve) => { stream.write(text, () => resolve()); });
}

const UNEXPECTED_ARGUMENT = "Unexpected argument: this command does not take positional arguments (pass the passphrase with --passphrase-stdin).";

function errorJson(error) {
  if (error instanceof LocalBackupError) return `${JSON.stringify({ error: localBackupErrorPayload(error) })}\n`;
  return `${JSON.stringify({ error: { code: error.code || "import_failed", message: error.message || String(error), ...(error.details || {}) } })}\n`;
}

/**
 * CLI entry for `server.mjs import-data`. Resolves with the exit code.
 * `io`: `{ stdin, stdout, stderr, env, cwd, now, statfs }`.
 */
export async function runImportDataCli(argv, {
  stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env, cwd = process.cwd(), now, statfs,
} = {}) {
  let flags;
  try {
    ({ values: flags } = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        from: { type: "string" },
        to: { type: "string" },
        replace: { type: "boolean", default: false },
        settings: { type: "string" },
        "settings-groups": { type: "string" },
        root: { type: "string" },
        "passphrase-stdin": { type: "boolean", default: false },
        progress: { type: "boolean", default: false },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (error) {
    // parseArgs quotes a stray positional argument, which could be a
    // passphrase typed by mistake: that one message is replaced.
    const message = error?.code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL" ? UNEXPECTED_ARGUMENT : error.message;
    await write(stderr, `${message}\n\n${IMPORT_DATA_HELP}`);
    return IMPORT_DATA_EXIT.invalid;
  }
  if (flags.help) { await write(stdout, IMPORT_DATA_HELP); return IMPORT_DATA_EXIT.ok; }
  if (!flags.from || !flags.to) {
    await write(stderr, `Both --from and --to are required.\n\n${IMPORT_DATA_HELP}`);
    return IMPORT_DATA_EXIT.invalid;
  }
  let reporter = { update() {}, stop() {} };
  try {
    const settings = flags.settings ?? "skip";
    if (settings !== "apply" && settings !== "skip") throw new LocalBackupError("invalid_request", { reason: "invalid_settings_mode" });
    if (flags["settings-groups"] !== undefined && settings !== "apply") throw new LocalBackupError("invalid_request", { reason: "settings_groups_without_apply" });
    // The CLI helpers live with the export (yazl); loaded only when needed.
    const helpers = () => import("./local-backup-export.mjs");
    if (flags.progress) reporter = (await helpers()).progressReporter(stderr, { enabled: true });
    const passphrase = async () => {
      const { promptHidden, readFirstLine } = await helpers();
      if (flags["passphrase-stdin"]) {
        const value = await readFirstLine(stdin);
        if (value === null) throw new LocalBackupError("passphrase_required");
        return value;
      }
      if (stdin?.isTTY && typeof stdin.setRawMode === "function") return promptHidden(stdin, stderr, "Passphrase of the backup secrets: ");
      throw new LocalBackupError("passphrase_required");
    };
    const summary = await importDataFolder({
      from: path.resolve(cwd, flags.from),
      to: path.resolve(cwd, flags.to),
      replace: flags.replace,
      settings,
      settingsGroups: flags["settings-groups"] ?? null,
      passphrase,
      root: path.resolve(cwd, flags.root || "."),
      env,
      onProgress: (state) => reporter.update(state),
      ...(now ? { now } : {}),
      ...(statfs ? { statfs } : {}),
    });
    reporter.stop();
    await write(stdout, `${JSON.stringify(summary)}\n`);
    return IMPORT_DATA_EXIT.ok;
  } catch (error) {
    reporter.stop();
    await write(stderr, errorJson(error));
    if (error instanceof DataImportError || error instanceof LocalBackupError) return error.exitCode;
    return IMPORT_DATA_EXIT.failed;
  }
}
