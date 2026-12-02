/**
 * Cloudflare R2 configuration: names, normalization and validation.
 *
 * One definition shared by the server (`scripts/cloudflare-r2-*.mjs`) and the
 * web settings UI. The desktop control panel repeats the same rules in Rust
 * (`desktop/src-tauri/src/config.rs`) and in `desktop/src/validation.js`; all
 * three are checked against `shared/fixtures/cloudflare-r2-validation.json`.
 *
 * No Node imports: this module is also bundled into the browser.
 */

export const R2_ENV = Object.freeze({
  accountId: "CLOUDFLARE_R2_ACCOUNT_ID",
  jurisdiction: "CLOUDFLARE_R2_JURISDICTION",
  bucket: "CLOUDFLARE_R2_BUCKET",
  prefix: "CLOUDFLARE_R2_PREFIX",
  accessKeyId: "CLOUDFLARE_R2_ACCESS_KEY_ID",
  secretAccessKey: "CLOUDFLARE_R2_SECRET_ACCESS_KEY",
  endpoint: "CLOUDFLARE_R2_ENDPOINT",
});

/** Non-secret values the settings screens edit. */
export const R2_VALUE_FIELDS = Object.freeze(["accountId", "jurisdiction", "bucket", "prefix"]);
/** The credential pair of one R2 API token. Always written and removed together. */
export const R2_CREDENTIAL_FIELDS = Object.freeze(["accessKeyId", "secretAccessKey"]);
/** Fields without which nothing can be reached. */
export const R2_REQUIRED_FIELDS = Object.freeze(["accountId", "bucket", "accessKeyId", "secretAccessKey"]);
/** Every R2 environment key, including the advanced endpoint override. */
export const R2_ENV_KEYS = Object.freeze(Object.values(R2_ENV));
export const R2_SECRET_ENV_KEYS = Object.freeze([R2_ENV.accessKeyId, R2_ENV.secretAccessKey]);

export const R2_JURISDICTIONS = Object.freeze(["default", "eu"]);
export const R2_DEFAULT_JURISDICTION = "default";
/** SigV4 region for R2: always `auto`. */
export const R2_REGION = "auto";
/** Reserved key space under the prefix for the connection test's probe object. */
export const R2_PROBE_DIRECTORY = ".wardrobe-probe";

export const R2_FIELD_LABELS = Object.freeze({
  accountId: "Account ID",
  jurisdiction: "Giurisdizione",
  bucket: "Bucket",
  prefix: "Prefisso",
  accessKeyId: "Access Key ID",
  secretAccessKey: "Secret Access Key",
  endpoint: "Endpoint",
});

const MESSAGES = Object.freeze({
  accountId: "32 caratteri esadecimali (dashboard Cloudflare › R2 › Account details).",
  jurisdiction: "Scegli Standard oppure UE.",
  bucket: "3–63 caratteri: minuscole, cifre e trattini; inizia e finisce con lettera o cifra.",
  prefix: "Solo lettere, cifre, “.”, “_”, “-” e “/” tra le cartelle (al massimo 8 livelli e 256 caratteri).",
  accessKeyId: "Una sola riga senza spazi, da 16 a 128 caratteri.",
  secretAccessKey: "Una sola riga senza spazi, da 32 a 256 caratteri.",
  endpoint: "Usa https://host[:porta], oppure http:// solo su localhost, senza percorso.",
  required: "Campo obbligatorio.",
});

const WARNINGS = Object.freeze({
  accessKeyId: "Di solito sono 32 caratteri esadecimali: controlla di non aver incollato il token API.",
  secretAccessKey: "Di solito sono 64 caratteri esadecimali: controlla di non aver incollato il token API.",
});

const SINGLE_LINE_NO_SPACE = /^[^\s\0]+$/u;
const ENDPOINT_PASTE = /^(?:https?:\/\/)?([0-9a-f]{32})(?:\.(eu))?\.r2\.cloudflarestorage\.com(?::443)?(?:\/.*)?$/i;

function text(value) {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

/** The value stored and compared for a field: trimmed, and lowercase for the account ID. */
export function normalizeR2Field(field, raw) {
  const value = text(raw).trim();
  switch (field) {
    case "accountId": return value.toLowerCase();
    case "jurisdiction": return value.toLowerCase();
    case "prefix": return value.replace(/^\/+/, "").replace(/\/+$/, "");
    case "endpoint": return value.replace(/\/+$/, "");
    default: return value;
  }
}

function validPrefix(prefix) {
  if (!prefix) return true;
  if (prefix.length > 256) return false;
  const segments = prefix.split("/");
  if (segments.length > 8) return false;
  return segments.every((segment) => /^[A-Za-z0-9._-]+$/.test(segment) && segment !== "." && segment !== "..");
}

/** `null` when valid, otherwise the error for an http(s) endpoint override. */
export function validateR2EndpointOverride(raw) {
  const value = normalizeR2Field("endpoint", raw);
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { return MESSAGES.endpoint; }
  const host = url.hostname.toLowerCase();
  const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return MESSAGES.endpoint;
  if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== "/")) return MESSAGES.endpoint;
  return null;
}

/**
 * Checks one normalized, non-empty value. Returns `{ error, warning }`, each a
 * message or null. Empty values are the caller's business (required or not).
 */
export function validateR2Field(field, normalized) {
  const value = text(normalized);
  const result = { error: null, warning: null };
  switch (field) {
    case "accountId":
      if (!/^[0-9a-f]{32}$/.test(value)) result.error = MESSAGES.accountId;
      break;
    case "jurisdiction":
      if (!R2_JURISDICTIONS.includes(value)) result.error = MESSAGES.jurisdiction;
      break;
    case "bucket":
      if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value)) result.error = MESSAGES.bucket;
      break;
    case "prefix":
      if (!validPrefix(value)) result.error = MESSAGES.prefix;
      break;
    case "accessKeyId":
      if (!SINGLE_LINE_NO_SPACE.test(value) || value.length < 16 || value.length > 128) result.error = MESSAGES.accessKeyId;
      else if (!/^[0-9a-f]{32}$/i.test(value)) result.warning = WARNINGS.accessKeyId;
      break;
    case "secretAccessKey":
      if (!SINGLE_LINE_NO_SPACE.test(value) || value.length < 32 || value.length > 256) result.error = MESSAGES.secretAccessKey;
      else if (!/^[0-9a-f]{64}$/i.test(value)) result.warning = WARNINGS.secretAccessKey;
      break;
    case "endpoint":
      result.error = validateR2EndpointOverride(value);
      break;
    default:
      result.error = "Campo sconosciuto.";
  }
  return result;
}

/**
 * Normalizes and validates a set of fields (any subset of the value and
 * credential fields). `required` lists fields that must be non-empty.
 * Returns `{ values, fields, warnings, valid }`: `fields`/`warnings` map a
 * field to its message.
 */
export function validateR2Values(input = {}, { required = [] } = {}) {
  const values = {};
  const fields = {};
  const warnings = {};
  for (const [field, raw] of Object.entries(input || {})) {
    if (![...R2_VALUE_FIELDS, ...R2_CREDENTIAL_FIELDS].includes(field)) {
      fields[field] = "Campo sconosciuto.";
      continue;
    }
    if (raw != null && typeof raw !== "string") { fields[field] = "Valore non valido."; continue; }
    const value = normalizeR2Field(field, raw);
    values[field] = value;
    if (!value) continue;
    const { error, warning } = validateR2Field(field, value);
    if (error) fields[field] = error;
    if (warning) warnings[field] = warning;
  }
  for (const field of required) {
    if (!values[field] && !fields[field]) fields[field] = MESSAGES.required;
  }
  return { values, fields, warnings, valid: Object.keys(fields).length === 0 };
}

/** `https://<accountId>[.eu].r2.cloudflarestorage.com`, or null without a valid account ID. */
export function deriveR2Endpoint(accountId, jurisdiction = R2_DEFAULT_JURISDICTION) {
  const id = normalizeR2Field("accountId", accountId);
  if (!/^[0-9a-f]{32}$/.test(id)) return null;
  const zone = normalizeR2Field("jurisdiction", jurisdiction) === "eu" ? ".eu" : "";
  return `https://${id}${zone}.r2.cloudflarestorage.com`;
}

/**
 * An S3 endpoint pasted into the Account ID field (as the Cloudflare
 * dashboard shows it) → `{ accountId, jurisdiction }`, or null.
 */
export function parseR2EndpointPaste(raw) {
  const match = text(raw).trim().match(ENDPOINT_PASTE);
  if (!match) return null;
  return { accountId: match[1].toLowerCase(), jurisdiction: match[2] ? "eu" : "default" };
}

/** `"…ab12"`: the last four characters, none for values shorter than 8. */
export function r2Hint(value) {
  const chars = Array.from(text(value));
  if (!chars.length) return null;
  if (chars.length < 8) return "…";
  return `…${chars.slice(-4).join("")}`;
}

/** `wardrobe/backups` → `wardrobe/backups/`; empty stays empty (bucket root). */
export function r2KeyPrefix(prefix) {
  const value = normalizeR2Field("prefix", prefix);
  return value ? `${value}/` : "";
}

/**
 * The effective configuration from a `setting(name)` reader (env object or
 * `process.env`). The result holds the credentials: server use only.
 *
 * `state`: `unconfigured` (nothing set), `configuration_invalid` (a present
 * value fails validation, `invalid` lists the fields), `configuration_incomplete`
 * (`missing` lists required fields), or `configured`.
 */
export function readCloudflareR2Config(setting) {
  const read = (name) => text(typeof setting === "function" ? setting(name) : setting?.[name]);
  const raw = {
    accountId: read(R2_ENV.accountId),
    jurisdiction: read(R2_ENV.jurisdiction),
    bucket: read(R2_ENV.bucket),
    prefix: read(R2_ENV.prefix),
    accessKeyId: read(R2_ENV.accessKeyId),
    secretAccessKey: read(R2_ENV.secretAccessKey),
  };
  const endpointOverride = normalizeR2Field("endpoint", read(R2_ENV.endpoint));
  const values = Object.fromEntries(Object.entries(raw).map(([field, value]) => [field, normalizeR2Field(field, value)]));
  const present = ["accountId", "bucket", "prefix", "accessKeyId", "secretAccessKey"].some((field) => values[field]);
  const invalid = [];
  for (const [field, value] of Object.entries(values)) {
    if (value && validateR2Field(field, value).error) invalid.push(field);
  }
  if (endpointOverride && validateR2EndpointOverride(endpointOverride)) invalid.push("endpoint");
  const missing = R2_REQUIRED_FIELDS.filter((field) => !values[field]);
  const jurisdiction = values.jurisdiction || R2_DEFAULT_JURISDICTION;
  let state;
  if (!present) state = "unconfigured";
  else if (invalid.length) state = "configuration_invalid";
  else if (missing.length) state = "configuration_incomplete";
  else state = "configured";
  const endpoint = endpointOverride && !invalid.includes("endpoint")
    ? endpointOverride
    : deriveR2Endpoint(values.accountId, jurisdiction);
  return {
    state,
    configured: state === "configured",
    missing: present ? missing : [],
    invalid,
    values: { accountId: values.accountId, jurisdiction, bucket: values.bucket, prefix: values.prefix },
    keyPrefix: r2KeyPrefix(values.prefix),
    endpoint,
    endpointOverridden: Boolean(endpointOverride),
    credentials: { accessKeyId: values.accessKeyId, secretAccessKey: values.secretAccessKey },
  };
}
