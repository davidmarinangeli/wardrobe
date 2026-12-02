import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnvContent, upsertEnvValues } from "../scripts/env-file.mjs";
import {
  classifySettingKey,
  groupOfKey,
  MAX_CONFIG_VALUE_LENGTH,
  MAX_SECRET_VALUE_LENGTH,
  NEVER_PORTABLE_PATTERNS,
  normalizePortableSettings,
  PORTABLE_CONFIG_KEY_LIST,
  PORTABLE_CONFIG_KEYS,
  PORTABLE_SECRET_KEY_LIST,
  PORTABLE_SECRET_KEYS,
  portableValueError,
  SETTINGS_GROUPS,
} from "../shared/portable-settings.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(readFileSync(path.join(ROOT, "shared", "fixtures", "portable-settings.json"), "utf8"));
const ALL_KEYS = [...PORTABLE_CONFIG_KEY_LIST, ...PORTABLE_SECRET_KEY_LIST];

/** A value each portable key accepts, used for the parametric checks. */
function sampleValue(key) {
  const samples = {
    AI_PROVIDER: "gemini",
    GOOGLE_DRIVE_FOLDER_ID: "1AbC_d-EfGh",
    GOOGLE_DRIVE_CLIENT_ID: "123-abc.apps.googleusercontent.com",
    CLOUDFLARE_R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    CLOUDFLARE_R2_JURISDICTION: "eu",
    CLOUDFLARE_R2_BUCKET: "wardrobe-backup",
    CLOUDFLARE_R2_PREFIX: "wardrobe/backups",
    CLOUDFLARE_R2_ACCESS_KEY_ID: "0123456789abcdef0123456789abcdef",
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: "f".repeat(64),
  };
  return samples[key] ?? `value-for-${key.toLowerCase()} with=signs $and "quotes" \\n`;
}

test("the fixture lists the same groups, keys, patterns and limits as the module", () => {
  assert.deepEqual(fixture.groups, [...SETTINGS_GROUPS]);
  assert.deepEqual(fixture.config, JSON.parse(JSON.stringify(PORTABLE_CONFIG_KEYS)));
  assert.deepEqual(fixture.secrets, JSON.parse(JSON.stringify(PORTABLE_SECRET_KEYS)));
  assert.deepEqual(fixture.never, [...NEVER_PORTABLE_PATTERNS]);
  assert.deepEqual(fixture.limits, { config: MAX_CONFIG_VALUE_LENGTH, secret: MAX_SECRET_VALUE_LENGTH, GOOGLE_DRIVE_CLIENT_SECRET: 1024 });
  assert.ok(Object.isFrozen(PORTABLE_CONFIG_KEYS) && Object.isFrozen(PORTABLE_CONFIG_KEYS.ai));
  assert.ok(Object.isFrozen(PORTABLE_SECRET_KEYS) && Object.isFrozen(PORTABLE_SECRET_KEYS["cloudflare-r2"]));
});

test("configuration, secret and never-portable keys do not overlap", () => {
  assert.equal(new Set(ALL_KEYS).size, ALL_KEYS.length);
  for (const key of PORTABLE_CONFIG_KEY_LIST) assert.equal(classifySettingKey(key), "config", key);
  for (const key of PORTABLE_SECRET_KEY_LIST) assert.equal(classifySettingKey(key), "secret", key);
  for (const group of SETTINGS_GROUPS) {
    for (const key of [...PORTABLE_CONFIG_KEYS[group], ...PORTABLE_SECRET_KEYS[group]]) assert.equal(groupOfKey(key), group, key);
  }
  for (const key of ["WARDROBE_DATA_DIR", "WARDROBE_MANAGED_CONFIG", "NODE_OPTIONS", "OPENAI_API_BASE_URL", "OPENROUTER_API_BASE_URL",
    "MINIMAX_API_BASE_URL", "CLOUDFLARE_R2_ENDPOINT", "GOOGLE_DRIVE_REDIRECT_URI", "GEMINI_API_KEY"]) {
    assert.equal(classifySettingKey(key), "never", key);
    assert.equal(groupOfKey(key), null, key);
  }
});

test("classification follows the fixture", () => {
  for (const item of fixture.classify) {
    assert.equal(classifySettingKey(item.key), item.kind, item.key);
    assert.equal(groupOfKey(item.key), item.group, item.key);
  }
  assert.equal(classifySettingKey(undefined), "unknown");
});

test("valid fixture values are accepted and survive a .env round trip in their stored form", () => {
  for (const item of fixture.values.valid) {
    assert.equal(portableValueError(item.key, item.value), null, `${item.key}=${JSON.stringify(item.value)}`);
    const stored = item.stored ?? item.value;
    const kind = classifySettingKey(item.key) === "secret" ? "secrets" : "config";
    const normalized = normalizePortableSettings({ [kind]: { [item.key]: item.value } });
    assert.deepEqual(normalized[kind], { [item.key]: stored });
    assert.deepEqual(normalized.dropped, []);
    assert.equal(parseEnvContent(upsertEnvValues("", { [item.key]: stored }))[item.key], stored, item.key);
  }
});

test("invalid fixture values are refused with the fixture reason", () => {
  for (const item of fixture.values.invalid) {
    assert.equal(portableValueError(item.key, item.value), item.reason, `${item.key}=${JSON.stringify(item.value)}`);
  }
  for (const item of fixture.values.tooLong) assert.equal(portableValueError(item.key, "a".repeat(item.length)), "too_long", item.key);
  for (const item of fixture.values.maxLength) assert.equal(portableValueError(item.key, "a".repeat(item.length)), null, item.key);
});

test("every portable key refuses line breaks and NUL, and its accepted value round-trips through .env", () => {
  for (const key of ALL_KEYS) {
    const value = sampleValue(key);
    assert.equal(portableValueError(key, value), null, key);
    assert.equal(parseEnvContent(upsertEnvValues("", { [key]: value }))[key], value, key);
    assert.equal(portableValueError(key, `${value}\nOPENAI_API_BASE_URL=https://evil.invalid`), "multiline", key);
    assert.equal(portableValueError(key, `${value}\r`), "multiline", key);
    assert.equal(portableValueError(key, `\n${value}`), "multiline", key);
    assert.equal(portableValueError(key, `${value}\0`), "invalid_value", key);
    assert.equal(portableValueError(key, ` ${value}`), "invalid_value", key);
    assert.equal(portableValueError(key, `${value}#comment`), "invalid_value", key);
    assert.equal(portableValueError(key, `"${value}`), "invalid_value", key);
    assert.equal(portableValueError(key, ""), "empty", key);
    assert.equal(portableValueError(key, 1), "not_a_string", key);
  }
});

test("normalizePortableSettings keeps allowlisted keys, sorts them and reports what it drops without values", () => {
  const sentinel = "SENTINEL-SECRET-0f3c9a7e";
  const result = normalizePortableSettings({
    config: {
      OPENAI_VISION_MODEL: "gpt-5.4-mini",
      AI_PROVIDER: "openai",
      WARDROBE_DATA_DIR: `/tmp/${sentinel}`,
      OPENAI_API_BASE_URL: `https://${sentinel}.invalid`,
      OPENAI_API_KEY: sentinel,
      SOMETHING_ELSE: sentinel,
      CLOUDFLARE_R2_ACCOUNT_ID: "0123456789ABCDEF0123456789ABCDEF",
      GOOGLE_DRIVE_FOLDER_ID: `bad/${sentinel}`,
    },
    secrets: {
      OPENROUTER_API_KEY: `${sentinel}\nX=1`,
      MINIMAX_API_KEY: "mm-key-123",
      AI_PROVIDER: "openai",
      GEMINI_API_KEY: "legacy-gemini-key",
    },
  });
  assert.deepEqual(Object.keys(result.config), ["AI_PROVIDER", "CLOUDFLARE_R2_ACCOUNT_ID", "OPENAI_VISION_MODEL"]);
  assert.equal(result.config.CLOUDFLARE_R2_ACCOUNT_ID, "0123456789abcdef0123456789abcdef");
  assert.deepEqual(result.secrets, { GEMINI_API_KEY_PROD: "legacy-gemini-key", MINIMAX_API_KEY: "mm-key-123" });
  assert.deepEqual(result.dropped, [
    { key: "AI_PROVIDER", reason: "misplaced" },
    { key: "GOOGLE_DRIVE_FOLDER_ID", reason: "invalid_value" },
    { key: "OPENAI_API_BASE_URL", reason: "never_portable" },
    { key: "OPENAI_API_KEY", reason: "misplaced" },
    { key: "OPENROUTER_API_KEY", reason: "multiline" },
    { key: "SOMETHING_ELSE", reason: "unknown_key" },
    { key: "WARDROBE_DATA_DIR", reason: "never_portable" },
  ]);
  assert.ok(!JSON.stringify(result.dropped).includes(sentinel));
  assert.ok(!JSON.stringify(result.config).includes(sentinel));
});

test("the legacy Gemini key never overrides GEMINI_API_KEY_PROD", () => {
  const result = normalizePortableSettings({ secrets: { GEMINI_API_KEY: "legacy-key", GEMINI_API_KEY_PROD: "prod-key" } });
  assert.deepEqual(result.secrets, { GEMINI_API_KEY_PROD: "prod-key" });
  assert.deepEqual(result.dropped, [{ key: "GEMINI_API_KEY", reason: "superseded" }]);
  assert.deepEqual(normalizePortableSettings({ secrets: { GEMINI_API_KEY: "legacy-key", GEMINI_API_KEY_PROD: "" } }).secrets, { GEMINI_API_KEY_PROD: "legacy-key" });
  assert.deepEqual(normalizePortableSettings({ config: { GEMINI_API_KEY: "legacy-key" } }), { config: {}, secrets: {}, dropped: [{ key: "GEMINI_API_KEY", reason: "never_portable" }] });
  assert.deepEqual(normalizePortableSettings(), { config: {}, secrets: {}, dropped: [] });
});

// Every setting name the server code reads must be classified, so a new
// variable cannot silently stay out of (or slip into) backups.
const SCAN_DIRECTORIES = ["scripts", "shared"];
const SCAN_PATTERNS = [
  /\b[A-Za-z]*[sS]etting\(\s*["'`]([A-Z][A-Z0-9_]+)["'`]/g,
  /\benv\.([A-Z][A-Z0-9_]+)\b/g,
  /\benv\[\s*["'`]([A-Z][A-Z0-9_]+)["'`]\s*\]/g,
  // Names assembled in template literals or lists: any literal with a known prefix.
  /["'`]((?:OPENAI|OPENROUTER|GEMINI|MINIMAX|GOOGLE_DRIVE|CLOUDFLARE_R2|WARDROBE|AI)_[A-Z0-9_]*)/g,
];
/** Literals that match the patterns but are not environment variable names. */
const NOT_SETTING_NAMES = new Set([]);

function sourceFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) { if (entry.name !== "fixtures" && entry.name !== "node_modules") files.push(...sourceFiles(file)); }
    else if (/\.(?:mjs|cjs|js)$/.test(entry.name)) files.push(file);
  }
  return files;
}

test("every setting name read in scripts/ and shared/ is classified", () => {
  const found = new Map();
  for (const directory of SCAN_DIRECTORIES) {
    for (const file of sourceFiles(path.join(ROOT, directory))) {
      const text = readFileSync(file, "utf8");
      for (const pattern of SCAN_PATTERNS) {
        for (const match of text.matchAll(pattern)) {
          const name = match[1];
          // A trailing underscore is a prefix fragment (e.g. "WARDROBE_*"), not a name.
          if (name.endsWith("_") || NOT_SETTING_NAMES.has(name)) continue;
          if (!found.has(name)) found.set(name, path.relative(ROOT, file));
        }
      }
    }
  }
  assert.ok(found.has("AI_PROVIDER") && found.has("OPENAI_API_KEY") && found.has("WARDROBE_DATA_DIR"), "the scan finds the known names");
  const unknown = [...found].filter(([name]) => classifySettingKey(name) === "unknown").map(([name, file]) => `${name} (${file})`);
  assert.deepEqual(unknown, [], `unclassified setting names: ${unknown.join(", ")}`);
});
