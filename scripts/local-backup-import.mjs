/**
 * Local backup import: inspection, verified extraction, settings and the
 * `backup-inspect` CLI.
 *
 * A backup zip is read through `openBackupZip` (STORE-only, regular files,
 * strict names). Everything here trusts nothing in the zip:
 *
 * - `backup.json` passes `parseManifest` (schema, allowlist, portable names,
 *   limits), and the zip must hold exactly the entries the manifest lists
 *   (`data/<path>` with the declared size, the settings halves it declares and
 *   the manifest itself): anything extra or missing is `backup_invalid`;
 * - extraction writes only manifest entries, each one checked for size and
 *   SHA-256 while it streams and refused when the destination file system
 *   already shows another backup path under that name (case, normalization
 *   or an NTFS 8.3 short name), then confirms that the extracted folder is
 *   exactly the manifest's archive (`buildArchiveInventory` fed with the
 *   digests just verified, so no media file is read twice) and that its
 *   catalogs are valid and cite only present media (`validateArchiveSnapshot`);
 * - `settings/config.json` and `settings/secrets.json` must match the size
 *   and hash of the manifest; the secrets envelope is bound to the backup id
 *   and to the configuration hash (AAD), and the decrypted names must equal
 *   the names the manifest lists.
 *
 * Nothing here logs. Errors are `LocalBackupError`s whose messages never carry
 * a value; secret values only leave this module as return values of
 * `readBackupSettings`, and through `applySettingsToEnvFile` into `.env`.
 */

import { createHash } from "node:crypto";
import { lstat, mkdir, open, rm, stat, statfs as fsStatfs } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { groupOfKey, normalizePortableSettings, portableValueError, SETTINGS_GROUPS } from "../shared/portable-settings.mjs";
import { ARCHIVE_SCHEMA_VERSION, buildArchiveInventory, validateArchiveSnapshot } from "./archive-store.mjs";
import { readEnvFile, updateEnvFile } from "./env-file.mjs";
import { MIN_SPACE_MARGIN_BYTES, parseReason, readFirstLine, SPACE_MARGIN_RATIO, toLocalBackupError } from "./local-backup-export.mjs";
import {
  CONFIG_ENTRY, CONFIG_FORMAT, CONFIG_VERSION, DATA_PREFIX, isLocalBackupError, LocalBackupError, localBackupErrorPayload,
  MANIFEST_ENTRY, MAX_MANIFEST_BYTES, MAX_SETTINGS_BYTES, parseManifest, SECRETS_ENTRY,
} from "./local-backup-format.mjs";
import { decryptSecrets, secretsAad } from "./local-backup-secrets.mjs";
import { openBackupZip } from "./local-backup-zip.mjs";
import { isManagedConfigValue, MANAGED_CONFIG_ENV } from "./runtime-config.mjs";

export const BACKUP_INSPECT_EXIT = Object.freeze({ ok: 0, failed: 1, invalid: 2, targetExists: 3 });

const MAX_REPORTED = 100;
const MAX_AI_MODE_BYTES = 64 * 1024;
const label = (value) => String(value).slice(0, 300);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const invalid = (errors, extra = {}) => new LocalBackupError("backup_invalid", { errors: errors.slice(0, MAX_REPORTED), ...extra });

async function lstatOrNull(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; }
}

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const hasExactKeys = (value, keys) => isObject(value)
  && Object.keys(value).length === keys.length
  && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));

// ---------------------------------------------------------------- sources

/**
 * A backup source: the zip itself, or a folder that holds `backup.json` and
 * the `settings/*` entries already extracted (Feature 06 keeps them after the
 * zip is gone). `read(name, maxBytes)` returns one entry's bytes.
 */
async function openBackupSource(from, { allowFolder = true } = {}) {
  if (typeof from !== "string" || !from) throw new LocalBackupError("invalid_request", { reason: "missing_from" });
  const location = path.resolve(from);
  let info = await lstatOrNull(location);
  if (!info) throw new LocalBackupError("invalid_request", { reason: "source_missing" });
  if (info.isSymbolicLink()) info = await stat(location).catch(() => null);
  if (info?.isFile()) {
    const zip = await openBackupZip(location);
    return {
      kind: "zip",
      location,
      zip,
      read: (name, maxBytes) => zip.readBuffer(name, { maxBytes }),
      close: () => zip.close(),
    };
  }
  if (info?.isDirectory() && allowFolder && !(await lstat(location)).isSymbolicLink()) {
    return {
      kind: "folder",
      location,
      zip: null,
      read: (name, maxBytes) => readFolderEntry(location, name, maxBytes),
      close: async () => {},
    };
  }
  throw new LocalBackupError("invalid_request", { reason: "source_invalid" });
}

async function readFolderEntry(directory, name, maxBytes) {
  let current = directory;
  const segments = name.split("/");
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const info = await lstatOrNull(current);
    if (!info) throw invalid([`missing entry: ${label(name)}`]);
    if (info.isSymbolicLink()) throw invalid([`entry is a symbolic link: ${label(name)}`]);
    if (index < segments.length - 1 ? !info.isDirectory() : !info.isFile()) throw invalid([`entry is not a regular file: ${label(name)}`]);
    if (index === segments.length - 1 && info.size > maxBytes) throw invalid([`entry is too large: ${label(name)}`]);
  }
  const handle = await open(current, "r");
  try {
    const bytes = await handle.readFile();
    if (bytes.length > maxBytes) throw invalid([`entry is too large: ${label(name)}`]);
    return bytes;
  } finally { await handle.close(); }
}

async function loadManifest(source) {
  return parseManifest(await source.read(MANIFEST_ENTRY, MAX_MANIFEST_BYTES));
}

/**
 * The zip must hold exactly the manifest's entries: every `data/<path>` with
 * the declared size, the declared settings halves, `backup.json`, nothing else.
 */
function verifyZipEntries(zip, manifest) {
  const expected = new Map([[MANIFEST_ENTRY, null]]);
  for (const file of manifest.archive.inventory.files) expected.set(`${DATA_PREFIX}${file.path}`, file.size);
  if (manifest.settings?.config) expected.set(CONFIG_ENTRY, manifest.settings.config.size);
  if (manifest.settings?.secrets) expected.set(SECRETS_ENTRY, manifest.settings.secrets.size);
  const errors = [];
  for (const [name, info] of zip.entries) {
    if (!expected.has(name)) { errors.push(`entry not listed in the manifest: ${label(name)}`); continue; }
    const size = expected.get(name);
    if (size !== null && info.size !== size) errors.push(`size does not match the manifest: ${label(name)}`);
  }
  for (const name of expected.keys()) if (!zip.entries.has(name)) errors.push(`missing entry: ${label(name)}`);
  if (errors.length) throw invalid(errors);
}

async function readVerified(source, half) {
  const bytes = await source.read(half.path, MAX_SETTINGS_BYTES);
  if (bytes.length !== half.size || sha256(bytes) !== half.sha256) throw invalid([`${half.path} does not match the manifest`]);
  return bytes;
}

function parseJson(bytes, name) {
  try { return JSON.parse(bytes.toString("utf8")); }
  catch { throw invalid([`${name} is not valid JSON`]); }
}

/** `settings/config.json` → `{ config (valid values, normalized), invalid: [{ key, reason }] }`. */
async function loadConfig(source, manifest) {
  const half = manifest.settings?.config;
  if (!half) return { config: {}, invalid: [] };
  const document = parseJson(await readVerified(source, half), CONFIG_ENTRY);
  if (!isObject(document) || document.format !== CONFIG_FORMAT) throw invalid([`${CONFIG_ENTRY} is not a settings document`]);
  if (document.version !== CONFIG_VERSION) throw new LocalBackupError("backup_unsupported", { errors: [`unsupported ${CONFIG_ENTRY} version`] });
  if (!hasExactKeys(document, ["format", "version", "values"]) || !isObject(document.values)) throw invalid([`${CONFIG_ENTRY} has an invalid shape`]);
  const keys = Object.keys(document.values).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (keys.length !== half.keys.length || keys.some((key, index) => key !== half.keys[index])) throw invalid([`${CONFIG_ENTRY} keys do not match the manifest`]);
  const problems = [];
  const valid = {};
  for (const key of keys) {
    const reason = portableValueError(key, document.values[key]);
    if (reason) problems.push({ key, reason });
    else valid[key] = document.values[key];
  }
  return { config: normalizePortableSettings({ config: valid }).config, invalid: problems };
}

/**
 * Decrypts `settings/secrets.json`. The envelope is checked before any key
 * derivation (so an envelope with other KDF parameters is
 * `backup_unsupported` even without a passphrase); no passphrase →
 * `passphrase_required`; wrong passphrase or tampered configuration (AAD) →
 * `passphrase_invalid`; decrypted names other than the manifest's →
 * `backup_invalid`.
 */
async function loadSecrets(source, manifest, passphrase) {
  const half = manifest.settings?.secrets;
  if (!half) return {};
  const envelope = parseJson(await readVerified(source, half), SECRETS_ENTRY);
  const aad = secretsAad({ backupId: manifest.backupId, configSha256: manifest.settings.config?.sha256 ?? null });
  const values = await decryptSecrets({ envelope, passphrase, aad });
  const names = Object.keys(values);
  if (names.length !== half.names.length || names.some((name, index) => name !== half.names[index])) {
    throw invalid([`${SECRETS_ENTRY} does not hold the secrets the manifest lists`]);
  }
  return normalizePortableSettings({ secrets: values }).secrets;
}

async function readAiMode(source, manifest) {
  const entry = manifest.archive.inventory.files.find((file) => file.path === "ai-mode.json");
  if (!entry) return null;
  if (entry.size > MAX_AI_MODE_BYTES) throw invalid(["data/ai-mode.json is too large"]);
  const bytes = await source.read(`${DATA_PREFIX}ai-mode.json`, MAX_AI_MODE_BYTES);
  if (bytes.length !== entry.size || sha256(bytes) !== entry.sha256) throw invalid(["checksum mismatch: data/ai-mode.json"]);
  const value = parseJson(bytes, "data/ai-mode.json");
  return value?.mode === "test" || value?.mode === "prod" ? value.mode : null;
}

function backupSummary(manifest) {
  return {
    backupId: manifest.backupId,
    createdAt: manifest.createdAt,
    appVersion: manifest.app.version,
    source: manifest.app.source,
  };
}

/**
 * The manifest, the inspection summary and, when `wantValues`, the decrypted
 * values (secrets required) of an open source. `aiSource` reads
 * `data/ai-mode.json` (the source itself for a zip).
 */
async function summarizeSource(source, { passphrase, wantValues, aiSource = source }) {
  const manifest = await loadManifest(source);
  if (source.zip) verifyZipEntries(source.zip, manifest);
  const aiMode = await readAiMode(aiSource, manifest);
  let settings = null;
  let values = { config: {}, secrets: {} };
  if (manifest.settings) {
    const { config, invalid: problems } = await loadConfig(source, manifest);
    let state = "not_needed";
    let secrets = {};
    if (manifest.settings.secrets) {
      try {
        secrets = await loadSecrets(source, manifest, passphrase);
        state = "valid";
      } catch (error) {
        if (!wantValues && isLocalBackupError(error, "passphrase_required")) state = "required";
        else throw error;
      }
    }
    settings = { config, secretNames: [...(manifest.settings.secrets?.names ?? [])], passphrase: state, invalid: problems };
    values = { config, secrets };
  }
  return {
    manifest,
    summary: {
      backup: backupSummary(manifest),
      archive: { files: manifest.archive.files, bytes: manifest.archive.bytes, archiveGeneration: manifest.archive.archiveGeneration, aiMode },
      settings,
    },
    values,
  };
}

/** Inspection of a backup zip plus, when `wantValues`, the decrypted values (secrets required). */
async function inspectSource({ from, passphrase, wantValues }) {
  const source = await openBackupSource(from, { allowFolder: false });
  try {
    return await summarizeSource(source, { passphrase, wantValues });
  } finally {
    await source.close();
  }
}

/**
 * Reads what a backup zip holds without reading its media:
 * `{ backup: { backupId, createdAt, appVersion, source },
 *    archive: { files, bytes, archiveGeneration, aiMode },
 *    settings: { config: { KEY: value }, secretNames, passphrase: "not_needed" | "required" | "valid", invalid: [{ key, reason }] } | null }`.
 * The manifest is validated and every entry it lists must be in the zip with
 * the declared size (nothing more); settings must match their manifest hash.
 * A wrong passphrase is `passphrase_invalid`; none at all only reports
 * `"required"`. `settings.config` holds only the valid values (normalized);
 * the others are named in `invalid`.
 */
export async function inspectBackup({ from, passphrase = null } = {}) {
  try {
    return (await inspectSource({ from, passphrase, wantValues: false })).summary;
  } catch (error) { throw toImportError(error); }
}

/**
 * The same summary as `inspectBackup`, plus the manifest, for a backup the
 * web import already extracted: `metaDir` holds `backup.json` and the
 * `settings/*` entries, `incomingDir` the archive (only `ai-mode.json` is
 * read from it). Every file read is checked against the manifest (size and
 * SHA-256); nothing is decrypted. Resolves `{ manifest, summary }`.
 */
export async function inspectStagedBackup({ metaDir, incomingDir } = {}) {
  let source = null;
  try {
    if (typeof incomingDir !== "string" || !incomingDir) throw new LocalBackupError("invalid_request", { reason: "missing_from" });
    source = await openBackupSource(metaDir);
    if (source.kind !== "folder") throw new LocalBackupError("invalid_request", { reason: "source_invalid" });
    const archiveRoot = path.resolve(incomingDir);
    const archive = {
      read: (name, maxBytes) => {
        if (!name.startsWith(DATA_PREFIX)) throw invalid([`missing entry: ${label(name)}`]);
        return readFolderEntry(archiveRoot, name.slice(DATA_PREFIX.length), maxBytes);
      },
    };
    const { manifest, summary } = await summarizeSource(source, { passphrase: null, wantValues: false, aiSource: archive });
    return { manifest, summary };
  } catch (error) {
    throw toImportError(error);
  } finally {
    await source?.close().catch(() => {});
  }
}

/**
 * The settings a backup carries, verified against its manifest:
 * `{ config, secrets, invalid: [{ key, reason }], manifest }` (`config` and
 * `secrets` normalized with `normalizePortableSettings`; `config` without the
 * invalid values). `from` is the zip or a folder holding `backup.json` and
 * the `settings/*` entries. `secrets` is `{}` without an envelope or when
 * `includeSecrets` is false; with an envelope and no passphrase →
 * `passphrase_required`.
 */
export async function readBackupSettings({ from, passphrase = null, includeSecrets = true } = {}) {
  let source = null;
  try {
    source = await openBackupSource(from);
    const manifest = await loadManifest(source);
    if (source.zip) verifyZipEntries(source.zip, manifest);
    const { config, invalid: problems } = await loadConfig(source, manifest);
    const secrets = includeSecrets ? await loadSecrets(source, manifest, passphrase) : {};
    return { config, secrets, invalid: problems, manifest };
  } catch (error) {
    throw toImportError(error);
  } finally {
    await source?.close().catch(() => {});
  }
}

function toImportError(error) {
  if (error instanceof LocalBackupError) return error;
  return toLocalBackupError(error);
}

// ---------------------------------------------------------------- extraction

const nameCollision = (relative) => invalid([`this file system shows two of the backup's paths under one name, so it cannot hold both (name_collision): ${label(relative)}`]);

/**
 * Prepares the destination of archive path `relative` inside `target`
 * (exported for tests). Precondition: `target` was just created
 * empty by the caller, which is its only writer, and `createdDirs` holds every
 * folder (relative POSIX path) created under it so far. Each missing ancestor
 * is created without `recursive` and recorded; then the destination must not
 * exist. Since every manifest path is unique, a folder that already exists
 * (`EEXIST`/`ENOTDIR`) or anything found at the destination can only be the
 * file system showing an earlier path of the same backup under this name
 * (case or normalization rules, NTFS 8.3 short names): `backup_invalid` with
 * `name_collision`. Any other file system error is rethrown as it is.
 */
export async function prepareExtractionPath(target, relative, createdDirs) {
  const segments = relative.split("/");
  for (let index = 1; index < segments.length; index += 1) {
    const folder = segments.slice(0, index).join("/");
    if (createdDirs.has(folder)) continue;
    try { await mkdir(path.join(target, ...segments.slice(0, index)), { mode: 0o700 }); }
    catch (error) {
      if (error?.code === "EEXIST" || error?.code === "ENOTDIR") throw nameCollision(relative);
      throw error;
    }
    createdDirs.add(folder);
  }
  const destination = path.join(target, ...segments);
  try { await lstat(destination); }
  catch (error) {
    if (error?.code === "ENOENT") return destination;
    if (error?.code === "ENOTDIR") throw nameCollision(relative);
    throw error;
  }
  throw nameCollision(relative);
}

/**
 * Extracts the archive of a backup zip into `targetDir` (which must not
 * exist; it is created `0700`). Only the manifest's `data/<path>` entries are
 * written, each verified for size and SHA-256 while it streams. Then the
 * extracted folder is enumerated (`buildArchiveInventory`, fed with the
 * digests just verified, so no media file is read again) and must be exactly
 * the manifest's archive, and its catalogs must be valid and cite only
 * present media (`validateArchiveSnapshot`). A backup without `library.json`
 * is refused. Two paths that the destination file system treats as one name
 * (`prepareExtractionPath`, or the exclusive create of the file) are
 * `backup_invalid` with `name_collision`.
 *
 * `onProgress({ phase: "extracting" | "verifying", files, doneFiles, bytes, doneBytes })`
 * per chunk and per file, without throttling. On any failure or abort
 * `targetDir` is removed. Resolves
 * `{ manifest, inventory, files, bytes, historicalMissing }` where
 * `inventory` is the local enumeration (same entries as the manifest).
 */
export async function extractBackup({ from, targetDir, signal, onProgress } = {}) {
  if (typeof targetDir !== "string" || !targetDir) throw new LocalBackupError("invalid_request", { reason: "missing_target" });
  const target = path.resolve(targetDir);
  if (await lstatOrNull(target)) throw new LocalBackupError("invalid_request", { reason: "target_exists" });
  let source = null;
  let created = false;
  try {
    source = await openBackupSource(from, { allowFolder: false });
    const manifest = await loadManifest(source);
    verifyZipEntries(source.zip, manifest);
    const files = manifest.archive.inventory.files;
    if (!files.some((file) => file.path === "library.json")) throw invalid(["No library.json: this is not a Wardrobe archive"]);
    const total = { files: files.length, bytes: manifest.archive.bytes };
    const report = (phase, doneFiles, doneBytes) => onProgress?.({ phase, files: total.files, doneFiles, bytes: total.bytes, doneBytes });

    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await mkdir(target, { mode: 0o700 });
    created = true;

    const digests = new Map();
    const createdDirs = new Set();
    let doneFiles = 0;
    let doneBytes = 0;
    report("extracting", 0, 0);
    for (const file of files) {
      if (signal?.aborted) throw new LocalBackupError("cancelled");
      const base = doneBytes;
      const destination = await prepareExtractionPath(target, file.path, createdDirs);
      let digest;
      try {
        digest = await source.zip.extractTo(`${DATA_PREFIX}${file.path}`, destination, {
          size: file.size,
          sha256: file.sha256,
          signal,
          onProgress: (bytes) => report("extracting", doneFiles, base + bytes),
        });
      } catch (error) {
        if (error?.code === "EEXIST") throw nameCollision(file.path);
        throw error;
      }
      digests.set(file.path, digest);
      doneFiles += 1;
      doneBytes += file.size;
      report("extracting", doneFiles, doneBytes);
    }
    await source.close();
    source = null;

    // The folder must now be exactly the manifest's archive. The hash cache
    // answers with the digests verified above; anything it does not know
    // (which cannot exist in a fresh folder) would be hashed and then
    // reported as extra.
    let verified = 0;
    report("verifying", 0, 0);
    let verifiedBytes = 0;
    const hashCache = {
      get(relative, info) {
        const digest = digests.get(relative);
        if (!digest || digest.size !== info.size) return null;
        verified += 1;
        verifiedBytes += digest.size;
        report("verifying", verified, verifiedBytes);
        return { size: digest.size, sha256: digest.sha256 };
      },
      set() {},
    };
    let inventory;
    try { inventory = await buildArchiveInventory(target, { hashCache }); }
    catch (error) {
      if (typeof error?.code === "string" && /^E[A-Z0-9]+$/.test(error.code)) throw error;
      throw invalid([label(error?.message || error)]);
    }
    const errors = [];
    const local = new Map(inventory.files.map((file) => [file.path, file]));
    for (const file of files) {
      const found = local.get(file.path);
      if (!found) errors.push(`not part of the archive once extracted: ${label(file.path)}`);
      else if (found.size !== file.size || found.sha256 !== file.sha256) errors.push(`checksum mismatch: ${label(file.path)}`);
    }
    const listed = new Set(files.map((file) => file.path));
    for (const file of inventory.files) if (!listed.has(file.path)) errors.push(`unexpected file: ${label(file.path)}`);
    if (errors.length) throw invalid(errors);
    if (signal?.aborted) throw new LocalBackupError("cancelled");

    const validation = await validateArchiveSnapshot({ catalogDir: target, inventory: { version: ARCHIVE_SCHEMA_VERSION, files: inventory.files } });
    if (!validation.valid) throw invalid(validation.errors);
    report("verifying", files.length, manifest.archive.bytes);
    return { manifest, inventory, files: inventory.files.length, bytes: manifest.archive.bytes, historicalMissing: validation.historicalMissing || [] };
  } catch (error) {
    await source?.close().catch(() => {});
    if (created) await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    throw toImportError(error);
  }
}

/** Free space kept on top of the archive size when extracting: 5 %, at least 64 MiB (as for an export). */
export function requiredImportSpace(bytes) {
  return bytes + Math.max(Math.ceil(bytes * SPACE_MARGIN_RATIO), MIN_SPACE_MARGIN_BYTES);
}

/**
 * Refuses with `insufficient_space` (`requiredBytes`, `availableBytes`) when
 * the volume of `directory` (or of its nearest existing ancestor) has less
 * than `requiredImportSpace(bytes)` free. A volume that cannot be measured is
 * not refused.
 */
export async function assertImportSpace({ directory, bytes, statfs = fsStatfs }) {
  let current = path.resolve(directory);
  while (!(await lstatOrNull(current))) {
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
  let info;
  try { info = await statfs(current); }
  catch { return; }
  const available = Number(info.bavail) * Number(info.bsize);
  if (!Number.isFinite(available)) return;
  const required = requiredImportSpace(bytes);
  if (available < required) throw new LocalBackupError("insufficient_space", { requiredBytes: required, availableBytes: available });
}

// ---------------------------------------------------------------- settings

/** `null` or the groups as a validated, de-duplicated list (in `SETTINGS_GROUPS` order). */
export function parseSettingsGroups(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value) && value.length === 0) return [];
  const list = Array.isArray(value) ? value : String(value).split(",");
  const wanted = new Set(list.map((entry) => String(entry).trim()).filter(Boolean));
  if (!wanted.size || [...wanted].some((group) => !SETTINGS_GROUPS.includes(group))) throw new LocalBackupError("invalid_request", { reason: "invalid_settings_groups" });
  return SETTINGS_GROUPS.filter((group) => wanted.has(group));
}

/** The groups a backup's manifest has any key for (configuration, invalid values included, or secrets). */
export function backupSettingsGroups(manifest) {
  const keys = [...(manifest?.settings?.config?.keys ?? []), ...(manifest?.settings?.secrets?.names ?? [])];
  const present = new Set(keys.map(groupOfKey).filter(Boolean));
  return SETTINGS_GROUPS.filter((group) => present.has(group));
}

/**
 * `false` for a value that a `.env` loader would not read back verbatim even
 * though `portableValueError` accepts it: `npm run dev` loads `.env` through
 * Vite's `loadEnv`, which expands `$NAME` and `${NAME}` (so a backup value
 * `${OPENAI_API_KEY}` would read another key into this one). No real
 * provider value contains `$`.
 */
function envFileSafe(value) {
  return typeof value === "string" && !value.includes("$");
}

/**
 * Writes the chosen settings groups into `<root>/.env`, each group whole or
 * not at all: a group with no key in `settings` is skipped (`empty`), one
 * with an invalid value (in `settings.invalid`, failing `portableValueError`,
 * or holding a `$` that Vite's `.env` loader would expand) is skipped
 * (`invalid`). One `updateEnvFile` write.
 *
 * `settings` is `{ config, secrets, invalid }` (as `readBackupSettings`
 * returns; `secrets` may be `{}` when they were not decrypted).
 * `shadowed` lists the keys written whose effective value is still another
 * one: set non-empty in `env` but not from `.env` (the criterion of the R2
 * settings API: the process value differs from what `.env` held).
 *
 * Resolves `{ applied, skipped: [{ group, reason }], shadowed, content, removed }`
 * (`content`/`removed` from `updateEnvFile`, for an in-place reload;
 * `content` is null when nothing was written). Refuses with
 * `managed_by_desktop` when `WARDROBE_MANAGED_CONFIG` is on in `env`.
 */
export async function applySettingsToEnvFile({ root, settings, groups, env = process.env } = {}) {
  if (isManagedConfigValue(env?.[MANAGED_CONFIG_ENV])) throw new LocalBackupError("managed_by_desktop");
  if (typeof root !== "string" || !root) throw new LocalBackupError("invalid_request", { reason: "missing_root" });
  const chosen = parseSettingsGroups(groups) ?? [];
  const config = settings?.config ?? {};
  const secrets = settings?.secrets ?? {};
  const invalidKeys = new Set((settings?.invalid ?? []).map((entry) => entry.key));
  const applied = [];
  const skipped = [];
  const set = {};
  for (const group of chosen) {
    const values = {};
    for (const [key, value] of [...Object.entries(config), ...Object.entries(secrets)]) if (groupOfKey(key) === group) values[key] = value;
    const groupInvalid = [...invalidKeys].some((key) => groupOfKey(key) === group)
      || Object.entries(values).some(([key, value]) => portableValueError(key, value) !== null || !envFileSafe(value));
    if (groupInvalid) { skipped.push({ group, reason: "invalid" }); continue; }
    if (!Object.keys(values).length) { skipped.push({ group, reason: "empty" }); continue; }
    Object.assign(set, values);
    applied.push(group);
  }
  if (!applied.length) return { applied, skipped, shadowed: [], content: null, removed: [] };
  const before = await readEnvFile(root);
  const { content, removed } = await updateEnvFile(root, { set });
  const shadowed = Object.keys(set).filter((key) => {
    const current = env?.[key];
    return typeof current === "string" && current !== "" && current !== before[key] && current !== set[key];
  }).sort();
  return { applied, skipped, shadowed, content, removed };
}

// ---------------------------------------------------------------- CLI

export const BACKUP_INSPECT_HELP = `Usage: node scripts/server.mjs backup-inspect --from <file.zip> [--passphrase-stdin] [--settings-out <file>]

Reads a local backup without importing it: who made it and when, how many
files and bytes it holds, its archive generation and AI mode, and the
settings it carries (non-secret values in clear, secret names only). Media
are not read.

  --from <file.zip>       The backup to inspect
  --passphrase-stdin      Read the secrets passphrase from the first line of
                          stdin and check it (without it the summary reports
                          "passphrase":"required")
  --settings-out <file>   Write {"config":{…},"secrets":{…}} to a new file
                          (owner-only). Only with WARDROBE_MANAGED_CONFIG=1:
                          the desktop app's channel to its keychain
  -h, --help              Show this help

Prints {"ok":true,"backup","archive","settings"} as JSON on stdout. Errors
are one {"error":{…}} JSON line on stderr. Secret values never reach stdout
or stderr. Exit codes: 0 ok, 1 failed, 2 usage error, invalid backup or
wrong passphrase, 3 the --settings-out file exists.
`;

function write(stream, text) {
  return new Promise((resolve) => {
    try { stream.write(text, () => resolve()); }
    catch { resolve(); }
  });
}

function errorLine(error) {
  return `${JSON.stringify({ error: localBackupErrorPayload(error) })}\n`;
}

async function writeSettingsFile(file, values) {
  let handle;
  try { handle = await open(file, "wx", 0o600); }
  catch (error) {
    if (error?.code === "EEXIST") throw new LocalBackupError("target_exists");
    if (error?.code === "ENOENT") throw new LocalBackupError("invalid_request", { reason: "settings_out_folder_missing" });
    throw error;
  }
  try {
    await handle.writeFile(`${JSON.stringify({ config: values.config, secrets: values.secrets })}\n`);
    await handle.sync().catch(() => {});
  } catch (error) {
    await handle.close().catch(() => {});
    handle = null;
    await rm(file, { force: true }).catch(() => {});
    throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * CLI entry for `server.mjs backup-inspect`. Resolves with the exit code.
 * `io`: `{ stdin, stdout, stderr, env, cwd }`.
 */
export async function runBackupInspectCli(argv, {
  stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env, cwd = process.cwd(),
} = {}) {
  let flags;
  try {
    ({ values: flags } = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        from: { type: "string" },
        "passphrase-stdin": { type: "boolean", default: false },
        "settings-out": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (error) {
    const failure = new LocalBackupError("invalid_request", { reason: parseReason(error), help: "node scripts/server.mjs backup-inspect --help" });
    await write(stderr, errorLine(failure));
    return failure.exitCode;
  }
  if (flags.help) { await write(stdout, BACKUP_INSPECT_HELP); return BACKUP_INSPECT_EXIT.ok; }
  try {
    if (!flags.from) throw new LocalBackupError("invalid_request", { reason: "missing_from", help: "node scripts/server.mjs backup-inspect --help" });
    let settingsOut = null;
    if (flags["settings-out"] !== undefined) {
      if (!isManagedConfigValue(env[MANAGED_CONFIG_ENV])) throw new LocalBackupError("invalid_request", { reason: "settings_out_requires_managed_config" });
      settingsOut = path.resolve(cwd, flags["settings-out"]);
      if (await lstatOrNull(settingsOut)) throw new LocalBackupError("target_exists");
    }
    const passphrase = flags["passphrase-stdin"] ? await readFirstLine(stdin) : null;
    let result;
    try {
      result = await inspectSource({ from: path.resolve(cwd, flags.from), passphrase, wantValues: Boolean(settingsOut) });
    } catch (error) { throw toImportError(error); }
    if (settingsOut) await writeSettingsFile(settingsOut, result.values);
    await write(stdout, `${JSON.stringify({ ok: true, ...result.summary })}\n`);
    return BACKUP_INSPECT_EXIT.ok;
  } catch (error) {
    const failure = toImportError(error);
    await write(stderr, errorLine(failure));
    return failure.exitCode;
  }
}
