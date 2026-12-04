/**
 * Local backup format (v1): constants, error table, manifest and portable
 * path rules. No I/O.
 *
 * A backup is a zip with `data/…` (a portable archive that `import-data`
 * accepts as is), optional `settings/config.json` and
 * `settings/secrets.json`, and the manifest `backup.json` as the last entry.
 * See docs/local-backup-implementation.md.
 */

import { ARCHIVE_SCHEMA_VERSION, isAllowedArchivePath } from "./archive-store.mjs";
import { safeArchivePath } from "../shared/portable-assets.mjs";
import { classifySettingKey } from "../shared/portable-settings.mjs";

export const BACKUP_FORMAT = "wardrobe-backup";
export const BACKUP_VERSION = 1;
export const CONFIG_FORMAT = "wardrobe-backup-config";
export const CONFIG_VERSION = 1;
export const MANIFEST_ENTRY = "backup.json";
export const DATA_PREFIX = "data/";
export const CONFIG_ENTRY = "settings/config.json";
export const SECRETS_ENTRY = "settings/secrets.json";
export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
export const MAX_BACKUP_FILES = 50_000;
export const MAX_SETTINGS_BYTES = 256 * 1024;
/** Largest total archive size a manifest may declare (same bound as `validInventory`). */
export const MAX_BACKUP_BYTES = 2 ** 50;
export const BACKUP_SOURCES = Object.freeze(["web", "desktop", "cli"]);
/** Placeholder digest for sizing a manifest before the real hashes are known. */
export const PLACEHOLDER_SHA256 = "0".repeat(64);
/** Longest archive path (UTF-8 bytes) and path segment a backup may hold. */
export const MAX_PORTABLE_PATH_BYTES = 1024;
export const MAX_PORTABLE_SEGMENT_BYTES = 255;

const MAX_REPORTED_ERRORS = 100;

const entry = (message, status, exitCode, retryable = false) => Object.freeze({ message, status, exitCode, retryable });

/**
 * code → `{ message, status, exitCode, retryable }`. `status` is the HTTP
 * status (null: the code is never answered over HTTP), `exitCode` the CLI
 * exit code (null: HTTP only). Messages are Italian and never carry values.
 */
export const LOCAL_BACKUP_ERRORS = Object.freeze({
  invalid_request: entry("Richiesta non valida.", 400, 2),
  backup_invalid: entry("Il file non è un backup Wardrobe valido o è danneggiato.", 400, 2),
  backup_unsupported: entry("Questo backup è stato creato da una versione più recente di Wardrobe o usa un formato non supportato.", 400, 2),
  backup_too_large: entry("Il backup contiene troppi file (al massimo 50.000).", 400, 2),
  backup_unportable_path: entry("Alcuni file dell'archivio hanno nomi che non si possono copiare su tutti i sistemi: rinominali e riprova.", 409, 2),
  archive_invalid: entry("L'archivio locale non è valido: correggi i problemi elencati prima di esportarlo.", 409, 2),
  settings_invalid: entry("Alcune impostazioni del backup non sono valide.", 400, 2),
  passphrase_required: entry("Serve la passphrase dei segreti.", 400, 2),
  passphrase_invalid: entry("Passphrase errata.", 400, 2),
  passphrase_weak: entry("La passphrase deve avere da 12 a 1024 caratteri.", 400, 2),
  archive_changed: entry("L'archivio è cambiato durante l'operazione: riprova.", 503, 1, true),
  archive_maintenance: entry("L'archivio è in manutenzione (ripristino o sincronizzazione in corso): riprova tra poco.", 503, 1, true),
  insufficient_space: entry("Spazio su disco insufficiente.", 507, 1),
  target_exists: entry("La destinazione esiste già.", 409, 3),
  target_populated: entry("La cartella di destinazione contiene già un archivio.", 409, 3),
  target_busy: entry("La cartella di destinazione è in uso: chiudi i programmi che la tengono aperta (Wardrobe compreso) e riprova.", null, 1),
  target_invalid: entry("La cartella di destinazione non è valida.", null, 1),
  managed_by_desktop: entry("Nell'app desktop il backup locale si gestisce dal pannello di controllo › Storage.", 409, 2),
  export_running: entry("C'è già un export in corso.", 409, null),
  import_running: entry("C'è già un import in corso.", 409, null),
  import_jobs_pending: entry("Ci sono import di capi in revisione: completali o annullali prima di ripristinare un backup.", 409, null),
  sync_restore_pending: entry("Un ripristino dal cloud è in corso o in attesa: riprova quando è terminato.", 409, null),
  drive_sync_active: entry("La sincronizzazione con Google Drive è attiva: disattivala prima di importare un backup.", 409, null),
  drive_sync_unreadable: entry("Non riesco a leggere lo stato della sincronizzazione con Google Drive, quindi non posso escludere che sia attiva: riprova tra poco; se il problema resta, controlla Cloud backup › Google Drive.", 409, null, true),
  local_changed_after_preview: entry("I dati locali sono cambiati dopo l'anteprima: ricarica l'anteprima e conferma di nuovo.", 409, null),
  sync_conflict: entry("Questa anteprima non è più valida: ricaricala e riprova.", 409, null),
  recovery_required: entry("Un'operazione precedente sull'archivio non si è chiusa correttamente: riavvia Wardrobe per completare il ripristino.", 409, null),
  cross_origin_request: entry("Richiesta rifiutata: proviene da un altro sito.", 403, null),
  method_not_allowed: entry("Metodo non consentito.", 405, null),
  not_found: entry("Risorsa non trovata.", 404, null),
  cancelled: entry("Operazione annullata.", null, 1),
  internal_error: entry("Errore interno durante il backup locale.", 500, 1),
});

/** code → Italian message. */
export const LOCAL_BACKUP_MESSAGES = Object.freeze(Object.fromEntries(Object.entries(LOCAL_BACKUP_ERRORS).map(([code, value]) => [code, value.message])));

/**
 * A local backup failure with a stable code. The message always comes from
 * `LOCAL_BACKUP_ERRORS`, so it can never carry a passphrase or a value;
 * `details` hold only paths, key names and reason codes (`errors`, `paths`,
 * `invalid`, `requiredBytes`, `availableBytes`). An unknown code becomes
 * `internal_error`. The optional `cause` is kept for logs of internal errors
 * only and never serialized.
 */
export class LocalBackupError extends Error {
  constructor(code, details = {}, { cause } = {}) {
    const known = Object.prototype.hasOwnProperty.call(LOCAL_BACKUP_ERRORS, code) ? code : "internal_error";
    const definition = LOCAL_BACKUP_ERRORS[known];
    super(definition.message);
    this.name = "LocalBackupError";
    this.code = known;
    this.status = definition.status ?? 500;
    this.exitCode = definition.exitCode ?? 1;
    this.retryable = definition.retryable;
    this.details = details && typeof details === "object" ? { ...details } : {};
    if (cause !== undefined) Object.defineProperty(this, "cause", { value: cause, enumerable: false, configurable: true, writable: true });
  }

  toJSON() {
    return { code: this.code, message: this.message, retryable: this.retryable, ...this.details };
  }
}

/** `true` for a `LocalBackupError` with this code (any code when omitted). */
export function isLocalBackupError(error, code) {
  return error instanceof LocalBackupError && (code === undefined || error.code === code);
}

/** HTTP envelope body `{ code, message, retryable }`; anything unknown is `internal_error`. */
export function localBackupSafeError(error) {
  const safe = error instanceof LocalBackupError ? error : new LocalBackupError("internal_error");
  return { code: safe.code, message: safe.message, retryable: safe.retryable };
}

/** CLI error payload `{ code, message, retryable, …details }` (details hold no values). */
export function localBackupErrorPayload(error) {
  const safe = error instanceof LocalBackupError ? error : new LocalBackupError("internal_error");
  return { ...safe.details, code: safe.code, message: safe.message, retryable: safe.retryable };
}

// ---------------------------------------------------------------- paths

const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])$/i;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARACTERS = /[<>:"|?*\u0000-\u001f\u007f]/u;

/**
 * `null` when `value` is a relative POSIX path whose every segment can be
 * created on Windows, macOS and Linux, otherwise a reason code: `unsafe`
 * (empty, absolute, `.`/`..`, backslash, NUL), `not_nfc`, `invalid_character`
 * (`<>:"|?*` or a control character), `trailing_dot_or_space`,
 * `reserved_name` (Windows device names, with or without extension) or
 * `too_long` (path over 1024 bytes or a segment over 255 bytes).
 */
export function portablePathError(value) {
  if (typeof value !== "string") return "unsafe";
  let safe;
  try { safe = safeArchivePath(value); } catch { return "unsafe"; }
  if (safe !== value) return "unsafe";
  if (value.normalize("NFC") !== value) return "not_nfc";
  if (Buffer.byteLength(value) > MAX_PORTABLE_PATH_BYTES) return "too_long";
  for (const segment of value.split("/")) {
    if (FORBIDDEN_CHARACTERS.test(segment)) return "invalid_character";
    if (/[. ]$/.test(segment)) return "trailing_dot_or_space";
    const base = segment.split(".")[0].replace(/ +$/, "");
    if (WINDOWS_RESERVED.test(base)) return "reserved_name";
    if (Buffer.byteLength(segment) > MAX_PORTABLE_SEGMENT_BYTES) return "too_long";
  }
  return null;
}

/**
 * The key two names share when some supported file system may treat them as
 * the same name: canonical decomposition, then the full Unicode case mappings
 * lower → upper → lower (locale-independent: `ß`, `ẞ` and `SS` all give
 * `ss`, `ς` gives `σ`, `µ` gives `μ`, `ﬁ` gives `fi`), then canonical
 * decomposition again. It is coarser than NTFS (simple upper case per UTF-16
 * unit through the volume's table), APFS and ext4 casefold (normalization plus
 * full case folding), so it never keeps apart two names one of them merges,
 * except for case pairs newer than this runtime's Unicode tables. It also
 * merges pairs that one of them keeps distinct (`ß`/`ss` on NTFS) or that
 * none of them merges (`ı`/`i`): such a pair is refused, never silently
 * accepted. A path's key is its segments' keys joined by `/`, since `/`
 * never takes part in a case mapping or a decomposition.
 * Extraction still checks the destination (`extractBackup`), which also
 * catches NTFS 8.3 short names.
 */
export function portableNameKey(value) {
  return String(value).normalize("NFD").toLowerCase().toUpperCase().toLowerCase().normalize("NFD");
}

/**
 * `null` when every path is portable and no two paths (or a path and the
 * directory of another) have the same `portableNameKey`, that is, no two
 * names that some supported file system may treat as one; otherwise
 * `[{ path, reason }]` with the `portablePathError` reasons plus `duplicate`
 * and `case_collision`.
 */
export function portablePathsError(paths) {
  const problems = [];
  const exact = new Set();
  const folded = new Map();
  const claim = (key, original, isFile) => {
    const previous = folded.get(key);
    if (previous === undefined) { folded.set(key, { original, isFile }); return true; }
    if (previous.original !== original || previous.isFile || isFile) return false;
    return true;
  };
  for (const value of paths || []) {
    const reason = portablePathError(value);
    if (reason) { problems.push({ path: String(value), reason }); continue; }
    if (exact.has(value)) { problems.push({ path: value, reason: "duplicate" }); continue; }
    exact.add(value);
    const segments = value.split("/");
    let collision = false;
    const keys = segments.map(portableNameKey);
    for (let index = 1; index <= segments.length; index += 1) {
      const prefix = segments.slice(0, index).join("/");
      if (!claim(keys.slice(0, index).join("/"), prefix, index === segments.length)) collision = true;
    }
    if (collision) problems.push({ path: value, reason: "case_collision" });
  }
  return problems.length ? problems : null;
}

// ---------------------------------------------------------------- manifest

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const APP_VERSION = /^[0-9A-Za-z.+_-]{1,64}$/;

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const hasExactKeys = (value, keys) => isObject(value)
  && Object.keys(value).length === keys.length
  && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));

function isoTimestamp(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("createdAt must be a valid date");
  return date.toISOString();
}

function canonicalSettingsHalf(path, listName, value) {
  if (value === null || value === undefined) return null;
  return {
    path,
    size: value.size,
    sha256: value.sha256,
    [listName]: Array.isArray(value[listName]) ? [...value[listName]] : value[listName],
  };
}

function canonicalManifest(value) {
  const inventory = value.archive.inventory;
  const settings = value.settings
    ? {
      config: canonicalSettingsHalf(CONFIG_ENTRY, "keys", value.settings.config),
      secrets: canonicalSettingsHalf(SECRETS_ENTRY, "names", value.settings.secrets),
    }
    : null;
  return {
    format: value.format,
    version: value.version,
    backupId: value.backupId,
    createdAt: value.createdAt,
    app: { version: value.app.version, source: value.app.source },
    archive: {
      schemaVersion: value.archive.schemaVersion,
      archiveGeneration: value.archive.archiveGeneration,
      files: value.archive.files,
      bytes: value.archive.bytes,
      inventory: {
        version: inventory.version,
        files: inventory.files.map((file) => ({ path: file.path, size: file.size, sha256: file.sha256 })),
      },
    },
    settings: settings && (settings.config || settings.secrets) ? settings : null,
    encryption: value.encryption,
  };
}

/**
 * Builds a v1 manifest. `inventory` has the shape and order of
 * `buildArchiveInventory`; `settings` is null or
 * `{ config: { size, sha256, keys } | null, secrets: { size, sha256, names } | null }`
 * (entry paths are filled in). Hashes may be `PLACEHOLDER_SHA256` while the
 * real ones are unknown: the serialized length does not depend on them.
 * Unportable archive paths throw `backup_unportable_path` with `paths`; any
 * other inconsistency throws as `validateManifest` would.
 */
export function createManifest({ backupId, createdAt, appVersion, source, archiveGeneration, inventory, settings = null }) {
  const files = Array.isArray(inventory?.files) ? inventory.files : [];
  const unportable = portablePathsError(files.map((file) => file?.path));
  if (unportable) throw new LocalBackupError("backup_unportable_path", { paths: unportable.slice(0, MAX_REPORTED_ERRORS) });
  const manifest = canonicalManifest({
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    backupId,
    createdAt: isoTimestamp(createdAt),
    app: { version: appVersion, source },
    archive: {
      schemaVersion: ARCHIVE_SCHEMA_VERSION,
      archiveGeneration,
      files: files.length,
      bytes: files.reduce((total, file) => total + (Number.isSafeInteger(file?.size) ? file.size : 0), 0),
      inventory: { version: inventory?.version, files },
    },
    settings: settings ? { config: settings.config ?? null, secrets: settings.secrets ?? null } : null,
    encryption: null,
  });
  return validateManifest(manifest);
}

function validateSettingsHalf(value, { path, listName, kind }, errors) {
  if (value === null) return;
  if (!hasExactKeys(value, ["path", "size", "sha256", listName])) { errors.push(`settings.${listName === "keys" ? "config" : "secrets"} has an invalid shape`); return; }
  if (value.path !== path) errors.push(`settings entry path must be ${path}`);
  if (!isCount(value.size) || value.size > MAX_SETTINGS_BYTES) errors.push(`settings entry ${path} has an invalid size`);
  if (typeof value.sha256 !== "string" || !SHA256.test(value.sha256)) errors.push(`settings entry ${path} has an invalid sha256`);
  const list = value[listName];
  if (!Array.isArray(list) || list.length > 100) { errors.push(`settings entry ${path} has an invalid ${listName} list`); return; }
  list.forEach((key, index) => {
    if (typeof key !== "string" || classifySettingKey(key) !== kind) errors.push(`settings entry ${path} lists a key that is not allowed`);
    else if (index > 0 && !(list[index - 1] < key)) errors.push(`settings entry ${path} ${listName} are not sorted and unique`);
  });
}

/**
 * Validates a parsed `backup.json` and returns its canonical copy. Throws
 * `LocalBackupError`: `backup_unsupported` (other version, non-null
 * `encryption`), `backup_too_large` (more than `MAX_BACKUP_FILES` files),
 * `backup_invalid` with `errors` for everything else (shape, unsafe,
 * unlisted or unportable paths, duplicates, order, inconsistent totals).
 * The order check is the one of `validInventory` (`localeCompare(…, "en")`),
 * no stricter: a backup may come from a machine with another ICU version.
 */
export function validateManifest(value) {
  if (!isObject(value) || value.format !== BACKUP_FORMAT) throw new LocalBackupError("backup_invalid", { errors: ["backup.json is not a Wardrobe backup manifest"] });
  if (value.version !== BACKUP_VERSION) throw new LocalBackupError("backup_unsupported", { errors: ["unsupported backup version"] });
  if (value.encryption !== null) throw new LocalBackupError("backup_unsupported", { errors: ["encrypted backups are not supported"] });
  const errors = [];
  const fail = () => new LocalBackupError("backup_invalid", { errors: errors.slice(0, MAX_REPORTED_ERRORS) });
  if (!hasExactKeys(value, ["format", "version", "backupId", "createdAt", "app", "archive", "settings", "encryption"])) errors.push("backup.json has unexpected or missing fields");
  if (typeof value.backupId !== "string" || !UUID.test(value.backupId)) errors.push("backupId must be a lowercase UUID");
  if (typeof value.createdAt !== "string" || Number.isNaN(Date.parse(value.createdAt)) || new Date(value.createdAt).toISOString() !== value.createdAt) errors.push("createdAt must be an ISO timestamp");
  if (!hasExactKeys(value.app, ["version", "source"]) || typeof value.app.version !== "string" || !APP_VERSION.test(value.app.version) || !BACKUP_SOURCES.includes(value.app.source)) errors.push("app must hold a version and a source (web, desktop, cli)");
  const archive = value.archive;
  if (!hasExactKeys(archive, ["schemaVersion", "archiveGeneration", "files", "bytes", "inventory"])) {
    errors.push("archive has unexpected or missing fields");
    throw fail();
  }
  if (archive.schemaVersion !== ARCHIVE_SCHEMA_VERSION) errors.push("archive.schemaVersion is not supported");
  if (!isCount(archive.archiveGeneration)) errors.push("archive.archiveGeneration must be a non-negative integer");
  const inventory = archive.inventory;
  if (!hasExactKeys(inventory, ["version", "files"]) || inventory.version !== ARCHIVE_SCHEMA_VERSION || !Array.isArray(inventory.files)) {
    errors.push("archive.inventory has an invalid shape");
    throw fail();
  }
  if (inventory.files.length > MAX_BACKUP_FILES) throw new LocalBackupError("backup_too_large", { files: inventory.files.length });
  let total = 0;
  let previous = null;
  const paths = [];
  for (const file of inventory.files) {
    if (!hasExactKeys(file, ["path", "size", "sha256"]) || typeof file.path !== "string") { errors.push("archive.inventory has an invalid entry"); previous = null; continue; }
    const label = file.path.slice(0, 300);
    let safe = null;
    try { safe = safeArchivePath(file.path); } catch { /* reported below */ }
    if (safe !== file.path) errors.push(`unsafe archive path: ${label}`);
    else if (!isAllowedArchivePath(file.path)) errors.push(`path outside the archive allowlist: ${label}`);
    else paths.push(file.path);
    if (!isCount(file.size)) errors.push(`invalid size: ${label}`);
    else total += file.size;
    if (typeof file.sha256 !== "string" || !SHA256.test(file.sha256)) errors.push(`invalid sha256: ${label}`);
    if (previous !== null && previous.localeCompare(file.path, "en") > 0) errors.push(`archive inventory is not sorted: ${label}`);
    previous = file.path;
  }
  for (const problem of portablePathsError(paths) || []) {
    errors.push(problem.reason === "duplicate" ? `duplicate archive path: ${problem.path.slice(0, 300)}` : `unportable archive path (${problem.reason}): ${problem.path.slice(0, 300)}`);
  }
  if (!Number.isSafeInteger(total) || total > MAX_BACKUP_BYTES) errors.push("archive is too large");
  if (archive.files !== inventory.files.length) errors.push("archive.files does not match the inventory");
  if (archive.bytes !== total) errors.push("archive.bytes does not match the inventory");
  const settings = value.settings;
  if (settings !== null) {
    if (!hasExactKeys(settings, ["config", "secrets"])) errors.push("settings has an invalid shape");
    else if (settings.config === null && settings.secrets === null) errors.push("settings without content must be null");
    else {
      validateSettingsHalf(settings.config, { path: CONFIG_ENTRY, listName: "keys", kind: "config" }, errors);
      validateSettingsHalf(settings.secrets, { path: SECRETS_ENTRY, listName: "names", kind: "secret" }, errors);
    }
  }
  if (errors.length) throw fail();
  return canonicalManifest(value);
}

/** The canonical bytes of `backup.json` (compact JSON plus a newline). */
export function serializeManifest(manifest) {
  return Buffer.from(`${JSON.stringify(canonicalManifest(manifest))}\n`, "utf8");
}

/**
 * Byte length of `serializeManifest(manifest)`. Every digest is 64 hex
 * characters, so the length is the same with placeholder hashes: it can size
 * the zip (`Content-Length`) before the media are hashed.
 */
export function manifestByteLength(manifest) {
  return serializeManifest(manifest).length;
}

/** Parses and validates `backup.json` bytes (bounded by `MAX_MANIFEST_BYTES`). */
export function parseManifest(bytes) {
  if (!bytes || bytes.length > MAX_MANIFEST_BYTES) throw new LocalBackupError("backup_invalid", { errors: ["backup.json is missing or too large"] });
  let value;
  try { value = JSON.parse(Buffer.isBuffer(bytes) ? bytes.toString("utf8") : String(bytes)); }
  catch { throw new LocalBackupError("backup_invalid", { errors: ["backup.json is not valid JSON"] }); }
  return validateManifest(value);
}

/** `{ format, version, values }` for `settings/config.json`, keys sorted. */
export function createConfigDocument(values) {
  const sorted = Object.fromEntries(Object.entries(values || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { format: CONFIG_FORMAT, version: CONFIG_VERSION, values: sorted };
}

const pad = (value, length = 2) => String(value).padStart(length, "0");

/** `wardrobe-backup-YYYYMMDD-HHmmss.zip` in local time. */
export function backupFileName(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) throw new TypeError("backupFileName needs a valid date");
  return `wardrobe-backup-${pad(value.getFullYear(), 4)}${pad(value.getMonth() + 1)}${pad(value.getDate())}-${pad(value.getHours())}${pad(value.getMinutes())}${pad(value.getSeconds())}.zip`;
}
