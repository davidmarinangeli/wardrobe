/**
 * Portable settings: which environment variables a local backup may carry,
 * how they are grouped, and the per-key value rules.
 *
 * The common language of a backup is the environment variable name: the web
 * server and the CLI read and write `.env`, the desktop app maps the same
 * names onto `config.json` and the OS keychain. The lists and the value rules
 * are mirrored in `shared/fixtures/portable-settings.json`, which the Rust
 * side checks for parity.
 *
 * Pure: no Node imports, so the web settings UI can bundle it too.
 */

import { normalizeR2Field, validateR2Field } from "./cloudflare-r2-config.mjs";

export const SETTINGS_GROUPS = Object.freeze(["ai", "google-drive", "cloudflare-r2"]);

/** Non-secret configuration, stored in clear in `settings/config.json`. */
export const PORTABLE_CONFIG_KEYS = Object.freeze({
  ai: Object.freeze([
    "AI_PROVIDER",
    "OPENAI_VISION_MODEL",
    "OPENAI_IMAGE_MODEL",
    "OPENAI_IMAGE_QUALITY",
    "OPENAI_IMAGE_ROUTE",
    "OPENAI_RESPONSES_MODEL",
    "OPENAI_IMAGE_INPUT_FIDELITY",
    "OPENAI_GARMENT_MODEL",
    "OPENAI_MODELED_MODEL",
    "OPENAI_MODELED_PREMIUM_MODEL",
    "OPENAI_MODELED_QUALITY",
    "OPENAI_MODELED_PREMIUM_QUALITY",
    "OPENAI_JUDGE_MODEL",
    "OPENROUTER_VISION_MODEL",
    "OPENROUTER_IMAGE_MODEL",
    "OPENROUTER_IMAGE_QUALITY",
    "OPENROUTER_GARMENT_MODEL",
    "OPENROUTER_MODELED_MODEL",
    "OPENROUTER_MODELED_QUALITY",
    "OPENROUTER_MODELED_PREMIUM_MODEL",
    "OPENROUTER_MODELED_PREMIUM_QUALITY",
    "OPENROUTER_SUGGESTIONS_MODEL",
    "GEMINI_VISION_MODEL",
    "GEMINI_IMAGE_MODEL",
    "GEMINI_IMAGE_SIZE",
    "GEMINI_MODELED_MODEL",
    "GEMINI_MODELED_PREMIUM_MODEL",
    "GEMINI_SUGGESTIONS_MODEL",
    "GEMINI_JUDGE_MODEL",
    "MINIMAX_IMAGE_MODEL",
    "MINIMAX_GARMENT_MODEL",
    "MINIMAX_MODELED_MODEL",
    "MINIMAX_MODELED_PREMIUM_MODEL",
    "MINIMAX_IMAGE_RESPONSE_FORMAT",
    "MINIMAX_IMAGE_ASPECT_RATIO",
    "MINIMAX_PROMPT_OPTIMIZER",
    "MINIMAX_IMAGE_SEED",
  ]),
  "google-drive": Object.freeze(["GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_FOLDER_ID"]),
  "cloudflare-r2": Object.freeze([
    "CLOUDFLARE_R2_ACCOUNT_ID",
    "CLOUDFLARE_R2_JURISDICTION",
    "CLOUDFLARE_R2_BUCKET",
    "CLOUDFLARE_R2_PREFIX",
  ]),
});

/** Secrets: only ever stored inside the encrypted `settings/secrets.json`. */
export const PORTABLE_SECRET_KEYS = Object.freeze({
  ai: Object.freeze([
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY_TEST",
    "GEMINI_API_KEY_PROD",
    "MINIMAX_API_KEY",
  ]),
  "google-drive": Object.freeze(["GOOGLE_DRIVE_CLIENT_SECRET"]),
  "cloudflare-r2": Object.freeze(["CLOUDFLARE_R2_ACCESS_KEY_ID", "CLOUDFLARE_R2_SECRET_ACCESS_KEY"]),
});

/** Every portable configuration key, in group order. */
export const PORTABLE_CONFIG_KEY_LIST = Object.freeze(SETTINGS_GROUPS.flatMap((group) => PORTABLE_CONFIG_KEYS[group]));
/** Every portable secret key, in group order. */
export const PORTABLE_SECRET_KEY_LIST = Object.freeze(SETTINGS_GROUPS.flatMap((group) => PORTABLE_SECRET_KEYS[group]));

/**
 * Keys that never travel in a backup: machine-bound settings, endpoint
 * overrides (a backup must not redirect a key to another host) and the
 * legacy `GEMINI_API_KEY` (`normalizePortableSettings` maps it onto
 * `GEMINI_API_KEY_PROD`). `*` matches any run of `A-Z`, `0-9` and `_`.
 */
export const NEVER_PORTABLE_PATTERNS = Object.freeze([
  "WARDROBE_*",
  "NODE_*",
  "*_API_BASE_URL",
  "CLOUDFLARE_R2_ENDPOINT",
  "GOOGLE_DRIVE_REDIRECT_URI",
  "GEMINI_API_KEY",
]);

export const LEGACY_GEMINI_KEY = "GEMINI_API_KEY";
export const MAX_CONFIG_VALUE_LENGTH = 512;
export const MAX_SECRET_VALUE_LENGTH = 4096;

const AI_PROVIDERS = Object.freeze(["openai", "openrouter", "gemini", "minimax"]);
const R2_FIELDS_BY_KEY = Object.freeze({
  CLOUDFLARE_R2_ACCOUNT_ID: "accountId",
  CLOUDFLARE_R2_JURISDICTION: "jurisdiction",
  CLOUDFLARE_R2_BUCKET: "bucket",
  CLOUDFLARE_R2_PREFIX: "prefix",
  CLOUDFLARE_R2_ACCESS_KEY_ID: "accessKeyId",
  CLOUDFLARE_R2_SECRET_ACCESS_KEY: "secretAccessKey",
});
/** The server's limit for the Drive client secret (`scripts/google-drive-auth.mjs`). */
const MAX_DRIVE_CLIENT_SECRET_LENGTH = 1024;

const CONFIG_GROUP = new Map(SETTINGS_GROUPS.flatMap((group) => PORTABLE_CONFIG_KEYS[group].map((key) => [key, group])));
const SECRET_GROUP = new Map(SETTINGS_GROUPS.flatMap((group) => PORTABLE_SECRET_KEYS[group].map((key) => [key, group])));
const NEVER_MATCHERS = NEVER_PORTABLE_PATTERNS.map((pattern) => new RegExp(`^${pattern.replace(/\*/g, "[A-Z0-9_]*")}$`));

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** `"config" | "secret" | "never" | "unknown"`. */
export function classifySettingKey(key) {
  if (typeof key !== "string") return "unknown";
  if (CONFIG_GROUP.has(key)) return "config";
  if (SECRET_GROUP.has(key)) return "secret";
  if (NEVER_MATCHERS.some((matcher) => matcher.test(key))) return "never";
  return "unknown";
}

/** The settings group of a portable key (configuration or secret), or null. */
export function groupOfKey(key) {
  return CONFIG_GROUP.get(key) ?? SECRET_GROUP.get(key) ?? null;
}

/**
 * `null` when `value` may be stored for `key`, otherwise a reason code:
 * `unknown_key`, `not_a_string`, `empty`, `multiline`, `too_long` or
 * `invalid_value`. Values are written unquoted by `upsertEnvValues` and read
 * back by `parseEnv`, so everything that parser would reinterpret (surrounding
 * whitespace, `#`, a leading quote) is refused rather than escaped.
 * The value itself never appears in the result.
 */
export function portableValueError(key, value) {
  const kind = classifySettingKey(key);
  if (kind !== "config" && kind !== "secret") return "unknown_key";
  if (typeof value !== "string") return "not_a_string";
  if (value === "") return "empty";
  if (/[\r\n]/.test(value)) return "multiline";
  const max = key === "GOOGLE_DRIVE_CLIENT_SECRET"
    ? MAX_DRIVE_CLIENT_SECRET_LENGTH
    : kind === "secret" ? MAX_SECRET_VALUE_LENGTH : MAX_CONFIG_VALUE_LENGTH;
  if (value.length > max) return "too_long";
  if (value.includes("\0") || value.trim() !== value || value.includes("#") || /^["'`]/.test(value)) return "invalid_value";
  if (key === "AI_PROVIDER") return AI_PROVIDERS.includes(value) ? null : "invalid_value";
  if (own(R2_FIELDS_BY_KEY, key)) {
    const field = R2_FIELDS_BY_KEY[key];
    const normalized = normalizeR2Field(field, value);
    if (!normalized) return "invalid_value";
    return validateR2Field(field, normalized).error ? "invalid_value" : null;
  }
  if (key === "GOOGLE_DRIVE_FOLDER_ID") return /^[A-Za-z0-9_-]{5,200}$/.test(value) ? null : "invalid_value";
  if (key === "GOOGLE_DRIVE_CLIENT_ID") return /\s/u.test(value) ? "invalid_value" : null;
  return null;
}

/** The stored form of an accepted value: R2 fields use their normalized form. */
function storedValue(key, value) {
  return own(R2_FIELDS_BY_KEY, key) ? normalizeR2Field(R2_FIELDS_BY_KEY[key], value) : value;
}

function sortedObject(entries) {
  return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * Keeps only allowlisted keys with valid values, in their own half
 * (configuration or secrets), sorted by key. The legacy `GEMINI_API_KEY`
 * becomes `GEMINI_API_KEY_PROD` when that is missing. Returns
 * `{ config, secrets, dropped: [{ key, reason }] }`; `dropped` never holds a
 * value. Reasons: the `portableValueError` codes, `never_portable`,
 * `misplaced` (a secret offered as configuration or the reverse) and
 * `superseded` (legacy Gemini key next to `GEMINI_API_KEY_PROD`).
 */
export function normalizePortableSettings({ config = {}, secrets = {} } = {}) {
  const dropped = [];
  const result = { config: [], secrets: [] };
  const input = {
    config: config && typeof config === "object" ? config : {},
    secrets: secrets && typeof secrets === "object" ? secrets : {},
  };
  const secretInput = { ...input.secrets };
  if (own(secretInput, LEGACY_GEMINI_KEY)) {
    const legacy = secretInput[LEGACY_GEMINI_KEY];
    delete secretInput[LEGACY_GEMINI_KEY];
    const prod = secretInput.GEMINI_API_KEY_PROD;
    if (prod === undefined || prod === null || prod === "") secretInput.GEMINI_API_KEY_PROD = legacy;
    else dropped.push({ key: LEGACY_GEMINI_KEY, reason: "superseded" });
  }
  for (const [half, values, expected] of [["config", input.config, "config"], ["secrets", secretInput, "secret"]]) {
    for (const key of Object.keys(values)) {
      const kind = classifySettingKey(key);
      if (kind === "never") { dropped.push({ key, reason: "never_portable" }); continue; }
      if (kind === "unknown") { dropped.push({ key, reason: "unknown_key" }); continue; }
      if (kind !== expected) { dropped.push({ key, reason: "misplaced" }); continue; }
      const reason = portableValueError(key, values[key]);
      if (reason) { dropped.push({ key, reason }); continue; }
      result[half].push([key, storedValue(key, values[key])]);
    }
  }
  dropped.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { config: sortedObject(result.config), secrets: sortedObject(result.secrets), dropped };
}
