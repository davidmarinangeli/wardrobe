import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  backupFileName,
  CONFIG_ENTRY,
  createConfigDocument,
  createManifest,
  DATA_PREFIX,
  isLocalBackupError,
  LOCAL_BACKUP_ERRORS,
  LOCAL_BACKUP_MESSAGES,
  LocalBackupError,
  localBackupErrorPayload,
  localBackupSafeError,
  MANIFEST_ENTRY,
  manifestByteLength,
  MAX_BACKUP_FILES,
  MAX_MANIFEST_BYTES,
  MAX_SETTINGS_BYTES,
  parseManifest,
  PLACEHOLDER_SHA256,
  portablePathError,
  portableNameKey,
  portablePathsError,
  SECRETS_ENTRY,
  serializeManifest,
  validateManifest,
} from "../scripts/local-backup-format.mjs";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function inventory(paths) {
  return {
    version: 1,
    files: [...paths].sort((a, b) => a.localeCompare(b, "en")).map((path, index) => ({ path, size: index + 1, sha256: HASH_A })),
  };
}

function baseInput(overrides = {}) {
  return {
    backupId: randomUUID(),
    createdAt: new Date("2026-12-02T10:15:00.000Z"),
    appVersion: "0.2.0",
    source: "cli",
    archiveGeneration: 7,
    inventory: inventory(["library.json", "imported/a.png", "outfits.json", "model-reference.png"]),
    settings: null,
    ...overrides,
  };
}

function manifestWith(mutate) {
  const manifest = structuredClone(createManifest(baseInput()));
  mutate(manifest);
  return manifest;
}

function assertCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof LocalBackupError, `expected LocalBackupError, got ${error}`);
    assert.equal(error.code, code);
    return true;
  });
}

test("constants follow the plan", () => {
  assert.equal(BACKUP_FORMAT, "wardrobe-backup");
  assert.equal(BACKUP_VERSION, 1);
  assert.equal(MANIFEST_ENTRY, "backup.json");
  assert.equal(DATA_PREFIX, "data/");
  assert.equal(CONFIG_ENTRY, "settings/config.json");
  assert.equal(SECRETS_ENTRY, "settings/secrets.json");
  assert.equal(MAX_MANIFEST_BYTES, 16 * 1024 * 1024);
  assert.equal(MAX_BACKUP_FILES, 50_000);
  assert.equal(MAX_SETTINGS_BYTES, 256 * 1024);
});

test("the error table implements the plan's codes, HTTP statuses and exit codes", () => {
  const expected = {
    invalid_request: [400, 2], backup_invalid: [400, 2], backup_unsupported: [400, 2], backup_too_large: [400, 2],
    backup_unportable_path: [409, 2], archive_invalid: [409, 2], settings_invalid: [400, 2],
    passphrase_required: [400, 2], passphrase_invalid: [400, 2], passphrase_weak: [400, 2],
    archive_changed: [503, 1], archive_maintenance: [503, 1], insufficient_space: [507, 1],
    target_exists: [409, 3], target_populated: [409, 3], target_busy: [null, 1], target_invalid: [null, 1],
    managed_by_desktop: [409, 2], export_running: [409, null], import_running: [409, null], import_jobs_pending: [409, null],
    sync_restore_pending: [409, null], drive_sync_active: [409, null], drive_sync_unreadable: [409, null], local_changed_after_preview: [409, null], sync_conflict: [409, null],
    recovery_required: [409, null], cross_origin_request: [403, null], method_not_allowed: [405, null], not_found: [404, null],
    cancelled: [null, 1], internal_error: [500, 1],
  };
  assert.deepEqual(Object.keys(LOCAL_BACKUP_ERRORS).sort(), Object.keys(expected).sort());
  for (const [code, [status, exitCode]] of Object.entries(expected)) {
    assert.equal(LOCAL_BACKUP_ERRORS[code].status, status, code);
    assert.equal(LOCAL_BACKUP_ERRORS[code].exitCode, exitCode, code);
    assert.equal(LOCAL_BACKUP_ERRORS[code].retryable, ["archive_changed", "archive_maintenance", "drive_sync_unreadable"].includes(code), code);
    assert.equal(typeof LOCAL_BACKUP_MESSAGES[code], "string");
    assert.ok(LOCAL_BACKUP_MESSAGES[code].length > 5);
  }
});

test("LocalBackupError carries code, status, exit code and details; unknown codes become internal_error", () => {
  const error = new LocalBackupError("insufficient_space", { requiredBytes: 10, availableBytes: 2 });
  assert.equal(error.code, "insufficient_space");
  assert.equal(error.status, 507);
  assert.equal(error.exitCode, 1);
  assert.equal(error.retryable, false);
  assert.equal(error.message, LOCAL_BACKUP_MESSAGES.insufficient_space);
  assert.deepEqual(localBackupSafeError(error), { code: "insufficient_space", message: LOCAL_BACKUP_MESSAGES.insufficient_space, retryable: false });
  assert.deepEqual(localBackupErrorPayload(error), { requiredBytes: 10, availableBytes: 2, code: "insufficient_space", message: LOCAL_BACKUP_MESSAGES.insufficient_space, retryable: false });
  assert.ok(isLocalBackupError(error, "insufficient_space"));
  assert.ok(!isLocalBackupError(new Error("x")));

  const http = new LocalBackupError("export_running");
  assert.equal(http.status, 409);
  assert.equal(http.exitCode, 1);
  const cli = new LocalBackupError("cancelled");
  assert.equal(cli.status, 500);
  assert.equal(cli.exitCode, 1);
  const unknown = new LocalBackupError("no_such_code");
  assert.equal(unknown.code, "internal_error");
  assert.equal(unknown.status, 500);
  assert.equal(new LocalBackupError("archive_changed").retryable, true);
});

test("safe envelopes never expose foreign error messages", () => {
  const sentinel = "SENTINEL-passphrase-a1b2c3d4e5";
  const foreign = new Error(`boom ${sentinel}`);
  assert.deepEqual(localBackupSafeError(foreign), { code: "internal_error", message: LOCAL_BACKUP_MESSAGES.internal_error, retryable: false });
  assert.ok(!JSON.stringify(localBackupErrorPayload(foreign)).includes(sentinel));
  const wrapped = new LocalBackupError("internal_error", {}, { cause: foreign });
  assert.equal(wrapped.cause, foreign);
  assert.ok(!JSON.stringify(wrapped).includes(sentinel));
  assert.ok(!JSON.stringify(localBackupErrorPayload(wrapped)).includes(sentinel));
  assert.ok(!String(wrapped.stack).includes(sentinel));
  for (const code of Object.keys(LOCAL_BACKUP_ERRORS)) assert.ok(!new LocalBackupError(code).message.includes(sentinel));
});

test("portablePathError applies the portable name rules", () => {
  for (const ok of ["library.json", "imported/a.png", "imported/sub dir/ok-name_1.png", "imported/console.png", "imported/com10.png", "imported/città.png"]) {
    assert.equal(portablePathError(ok), null, ok);
  }
  const cases = {
    "": "unsafe", "/abs.png": "unsafe", "C:/x.png": "unsafe", "imported/../x.png": "unsafe", "imported/./x.png": "unsafe",
    "imported//x.png": "unsafe", "imported\\x.png": "unsafe", "imported/x\0.png": "unsafe",
    "imported/a:b.png": "invalid_character", "imported/a<b.png": "invalid_character", "imported/a>b.png": "invalid_character",
    "imported/a\"b.png": "invalid_character", "imported/a|b.png": "invalid_character", "imported/a?b.png": "invalid_character",
    "imported/a*b.png": "invalid_character", "imported/a\u0001b.png": "invalid_character", "imported/a\u007fb.png": "invalid_character",
    "imported/a.png.": "trailing_dot_or_space", "imported/a.png ": "trailing_dot_or_space", "imported/dir /a.png": "trailing_dot_or_space",
    "imported/CON.png": "reserved_name", "imported/con": "reserved_name", "imported/Nul.tar.gz": "reserved_name",
    "imported/COM1.png": "reserved_name", "imported/lpt9.png": "reserved_name", "imported/COM¹.png": "reserved_name",
    "aux/x.png": "reserved_name", "imported/CON .png": "reserved_name",
    ["imported/cafe\u0301.png"]: "not_nfc",
    [`imported/${"a".repeat(252)}.png`]: "too_long",
    [`imported/${Array.from({ length: 120 }, () => "abcdefgh").join("/")}.png`]: "too_long",
  };
  for (const [value, reason] of Object.entries(cases)) assert.equal(portablePathError(value), reason, JSON.stringify(value));
  assert.equal(portablePathError(null), "unsafe");
});

test("portablePathsError reports duplicates and case-insensitive collisions", () => {
  assert.equal(portablePathsError(["imported/a.png", "imported/b.png", "library.json"]), null);
  assert.deepEqual(portablePathsError(["imported/a.png", "imported/A.png"]), [{ path: "imported/A.png", reason: "case_collision" }]);
  assert.deepEqual(portablePathsError(["imported/x/a.png", "imported/X/b.png"]), [{ path: "imported/X/b.png", reason: "case_collision" }]);
  assert.deepEqual(portablePathsError(["imported/a.png", "imported/a.png"]), [{ path: "imported/a.png", reason: "duplicate" }]);
  assert.deepEqual(portablePathsError(["imported/a.png/b.png", "imported/a.png"]), [{ path: "imported/a.png", reason: "case_collision" }]);
  assert.deepEqual(portablePathsError(["imported/CON.png", "ok.png"]), [{ path: "imported/CON.png", reason: "reserved_name" }]);
});

test("portableNameKey merges every pair NTFS, APFS or ext4 casefold treats as one name", () => {
  const same = [
    ["straße", "STRASSE"], // full folding (APFS, ext4 casefold)
    ["ẞ", "ss"],
    ["ς", "σ"],
    ["ſ", "s"],
    ["ﬁ", "fi"],
    ["\u00b5", "\u03bc"], // micro sign and mu: full case folding (APFS, ext4 casefold) merges them, NTFS and toLowerCase() do not
    ["\u03b9", "\u0345"], // iota and ypogegrammeni: full case folding (APFS, ext4 casefold) merges them, NTFS keeps them apart
    ["\ua64b", "\u1c88"], // Cyrillic monograph uk: full case folding (APFS, ext4 casefold) merges them, NTFS keeps them apart
    ["\u212a", "k"], // Kelvin sign
    ["Café", "CAFÉ"],
  ];
  for (const [a, b] of same) assert.equal(portableNameKey(a), portableNameKey(b), `${a} / ${b}`);
  for (const [a, b] of [["é", "e"], ["a", "b"], ["İ", "i"], ["ae", "æ"], ["giacca blu", "giacca~1"]]) {
    assert.notEqual(portableNameKey(a), portableNameKey(b), `${a} / ${b}`);
  }
});

test("portablePathsError refuses non-ASCII names that some file system folds together", () => {
  const collisions = [
    ["imported/straße.png", "imported/STRASSE.png"],
    ["imported/ẞ.png", "imported/ss.png"],
    ["imported/ς.png", "imported/σ.png"],
    ["imported/ſ.png", "imported/s.png"],
    ["imported/ﬁ.png", "imported/fi.png"],
    ["imported/\u00b5.png", "imported/\u03bc.png"],
    ["imported/a\u03b9.png", "imported/a\u0345.png"],
    ["imported/\ua64b.png", "imported/\u1c88.png"],
  ];
  for (const [a, b] of collisions) {
    assert.equal(portablePathError(a), null, a);
    assert.equal(portablePathError(b), null, b);
    assert.deepEqual(portablePathsError([a, b]), [{ path: b, reason: "case_collision" }], `${a} / ${b}`);
  }
  assert.deepEqual(portablePathsError(["imported/ß/a.png", "imported/SS/b.png"]), [{ path: "imported/SS/b.png", reason: "case_collision" }]);
  assert.deepEqual(portablePathsError(["imported/straße", "imported/STRASSE/b.png"]), [{ path: "imported/STRASSE/b.png", reason: "case_collision" }]);
  assert.equal(portablePathsError(["imported/é.png", "imported/e.png", "imported/giacca-blù.png", "imported/giacca-blu.png", "imported/ß/a.png", "imported/ß/b.png"]), null);
});

test("createManifest builds a canonical v1 manifest that validates", () => {
  const input = baseInput({
    settings: {
      config: { size: 120, sha256: HASH_B, keys: ["AI_PROVIDER", "OPENAI_IMAGE_MODEL"] },
      secrets: { size: 400, sha256: HASH_A, names: ["OPENAI_API_KEY"] },
    },
  });
  const manifest = createManifest(input);
  assert.deepEqual(Object.keys(manifest), ["format", "version", "backupId", "createdAt", "app", "archive", "settings", "encryption"]);
  assert.equal(manifest.format, "wardrobe-backup");
  assert.equal(manifest.version, 1);
  assert.equal(manifest.backupId, input.backupId);
  assert.equal(manifest.createdAt, "2026-12-02T10:15:00.000Z");
  assert.deepEqual(manifest.app, { version: "0.2.0", source: "cli" });
  assert.equal(manifest.archive.schemaVersion, 1);
  assert.equal(manifest.archive.archiveGeneration, 7);
  assert.equal(manifest.archive.files, 4);
  assert.equal(manifest.archive.bytes, 1 + 2 + 3 + 4);
  assert.deepEqual(manifest.archive.inventory, input.inventory);
  assert.deepEqual(manifest.settings, {
    config: { path: CONFIG_ENTRY, size: 120, sha256: HASH_B, keys: ["AI_PROVIDER", "OPENAI_IMAGE_MODEL"] },
    secrets: { path: SECRETS_ENTRY, size: 400, sha256: HASH_A, names: ["OPENAI_API_KEY"] },
  });
  assert.equal(manifest.encryption, null);
  assert.deepEqual(validateManifest(structuredClone(manifest)), manifest);
  assert.deepEqual(parseManifest(serializeManifest(manifest)), manifest);
  assert.equal(createManifest(baseInput({ settings: { config: null, secrets: null } })).settings, null);
});

test("createManifest refuses unportable archive paths with backup_unportable_path", () => {
  assert.throws(() => createManifest(baseInput({ inventory: inventory(["library.json", "imported/a.png", "imported/A.png"]) })), (error) => {
    assert.equal(error.code, "backup_unportable_path");
    assert.equal(error.status, 409);
    assert.deepEqual(error.details.paths, [{ path: "imported/A.png", reason: "case_collision" }]);
    return true;
  });
});

test("manifestByteLength does not depend on the digest values", () => {
  const placeholder = baseInput({
    inventory: { version: 1, files: inventory(["library.json", "imported/a.png"]).files.map((file) => ({ ...file, sha256: PLACEHOLDER_SHA256 })) },
    settings: { config: { size: 10, sha256: PLACEHOLDER_SHA256, keys: ["AI_PROVIDER"] }, secrets: { size: 20, sha256: PLACEHOLDER_SHA256, names: ["OPENAI_API_KEY"] } },
  });
  const real = structuredClone(placeholder);
  real.createdAt = placeholder.createdAt;
  real.inventory.files = real.inventory.files.map((file, index) => ({ ...file, sha256: index ? HASH_A : HASH_B }));
  real.settings.config.sha256 = HASH_A;
  real.settings.secrets.sha256 = "0123456789abcdef".repeat(4);
  const a = createManifest(placeholder);
  const b = createManifest(real);
  assert.notDeepEqual(a, b);
  assert.equal(manifestByteLength(a), manifestByteLength(b));
  assert.equal(manifestByteLength(b), serializeManifest(b).length);
  assert.ok(serializeManifest(b).toString("utf8").endsWith("}\n"));
});

test("validateManifest refuses paths outside the allowlist, unportable names and bad order", () => {
  const rejects = [
    ".env", ".google-drive/token.json", "jobs/x/a.png", ".cloudflare-r2/state.json", ".local-backup/export/x.png",
    "imported/CON.png", "imported/a:b.png", "imported/dir /a.png", "../library.json", "imported/a.txt",
  ];
  for (const bad of rejects) {
    const manifest = manifestWith((value) => {
      value.archive.inventory.files.push({ path: bad, size: 1, sha256: HASH_A });
      value.archive.inventory.files.sort((a, b) => a.path.localeCompare(b.path, "en"));
      value.archive.files += 1;
      value.archive.bytes += 1;
    });
    assertCode(() => validateManifest(manifest), "backup_invalid");
  }
  const collision = manifestWith((value) => {
    value.archive.inventory = inventory(["library.json", "imported/a.png", "imported/A.png"]);
    value.archive.files = 3;
    value.archive.bytes = 6;
  });
  assert.throws(() => validateManifest(collision), (error) => error.code === "backup_invalid" && error.details.errors.some((line) => line.includes("case_collision")));
  const folded = manifestWith((value) => {
    value.archive.inventory = inventory(["library.json", "imported/straße.png", "imported/STRASSE.png"]);
    value.archive.files = 3;
    value.archive.bytes = 6;
  });
  assert.throws(() => validateManifest(folded), (error) => error.code === "backup_invalid" && error.details.errors.some((line) => line.includes("case_collision")));
  const duplicate = manifestWith((value) => {
    value.archive.inventory.files.push({ ...value.archive.inventory.files.at(-1) });
    value.archive.files += 1;
    value.archive.bytes += value.archive.inventory.files.at(-1).size;
  });
  assert.throws(() => validateManifest(duplicate), (error) => error.code === "backup_invalid" && error.details.errors.some((line) => line.startsWith("duplicate")));
  const unsorted = manifestWith((value) => value.archive.inventory.files.reverse());
  assert.throws(() => validateManifest(unsorted), (error) => error.code === "backup_invalid" && error.details.errors.some((line) => line.includes("not sorted")));
});

test("validateManifest refuses inconsistent totals, bad fields and settings", () => {
  const cases = [
    (value) => { value.archive.files += 1; },
    (value) => { value.archive.bytes -= 1; },
    (value) => { value.archive.inventory.files[0].size = -1; },
    (value) => { value.archive.inventory.files[0].sha256 = "A".repeat(64); },
    (value) => { value.archive.inventory.files[0].extra = true; },
    (value) => { value.archive.archiveGeneration = 1.5; },
    (value) => { value.archive.schemaVersion = 2; },
    (value) => { value.archive.inventory.version = 2; },
    (value) => { value.backupId = "not-a-uuid"; },
    (value) => { value.createdAt = "2026-12-02"; },
    (value) => { value.app.source = "phone"; },
    (value) => { value.app.version = "1.0\n"; },
    (value) => { value.extra = 1; },
    (value) => { delete value.settings; },
    (value) => { value.settings = { config: null, secrets: null }; },
    (value) => { value.settings = { config: { path: "settings/other.json", size: 1, sha256: HASH_A, keys: [] }, secrets: null }; },
    (value) => { value.settings = { config: { path: CONFIG_ENTRY, size: MAX_SETTINGS_BYTES + 1, sha256: HASH_A, keys: [] }, secrets: null }; },
    (value) => { value.settings = { config: { path: CONFIG_ENTRY, size: 1, sha256: HASH_A, keys: ["OPENAI_API_KEY"] }, secrets: null }; },
    (value) => { value.settings = { config: { path: CONFIG_ENTRY, size: 1, sha256: HASH_A, keys: ["WARDROBE_DATA_DIR"] }, secrets: null }; },
    (value) => { value.settings = { config: { path: CONFIG_ENTRY, size: 1, sha256: HASH_A, keys: ["OPENAI_IMAGE_MODEL", "AI_PROVIDER"] }, secrets: null }; },
    (value) => { value.settings = { config: null, secrets: { path: SECRETS_ENTRY, size: 1, sha256: HASH_A, names: ["AI_PROVIDER"] } }; },
    (value) => { value.settings = { config: null, secrets: { path: SECRETS_ENTRY, size: 1, sha256: HASH_A, keys: ["OPENAI_API_KEY"] } }; },
  ];
  for (const [index, mutate] of cases.entries()) {
    assert.throws(() => validateManifest(manifestWith(mutate)), (error) => error.code === "backup_invalid", `case ${index}`);
  }
  assertCode(() => validateManifest(null), "backup_invalid");
  assertCode(() => validateManifest({ format: "other", version: 1 }), "backup_invalid");
});

test("validateManifest refuses future versions, encryption and too many files", () => {
  assertCode(() => validateManifest(manifestWith((value) => { value.version = 2; })), "backup_unsupported");
  assertCode(() => validateManifest({ format: BACKUP_FORMAT, version: 2, whatever: true }), "backup_unsupported");
  assertCode(() => validateManifest(manifestWith((value) => { value.encryption = { name: "aes-256-gcm" }; })), "backup_unsupported");
  assertCode(() => validateManifest(manifestWith((value) => { delete value.encryption; })), "backup_unsupported");
  const tooMany = manifestWith((value) => {
    value.archive.inventory.files = Array.from({ length: MAX_BACKUP_FILES + 1 }, (_, index) => ({ path: `imported/${String(index).padStart(6, "0")}.png`, size: 0, sha256: HASH_A }));
    value.archive.files = MAX_BACKUP_FILES + 1;
    value.archive.bytes = 0;
  });
  assertCode(() => validateManifest(tooMany), "backup_too_large");
});

test("the order check accepts what validInventory accepts (localeCompare en, not code points)", () => {
  // Code-point order would put "imported/B.png" before "imported/a.png"; ICU order does not.
  const manifest = createManifest(baseInput({ inventory: inventory(["imported/B.png", "imported/a.png", "library.json"]) }));
  assert.deepEqual(manifest.archive.inventory.files.map((file) => file.path), ["imported/a.png", "imported/B.png", "library.json"]);
});

test("parseManifest refuses oversized or malformed bytes", () => {
  assertCode(() => parseManifest(Buffer.from("{nope")), "backup_invalid");
  assertCode(() => parseManifest(Buffer.alloc(0)), "backup_invalid");
  assertCode(() => parseManifest(Buffer.alloc(MAX_MANIFEST_BYTES + 1, 0x20)), "backup_invalid");
});

test("createConfigDocument sorts keys and backupFileName uses local time", () => {
  assert.deepEqual(createConfigDocument({ OPENAI_IMAGE_MODEL: "x", AI_PROVIDER: "openai" }), {
    format: "wardrobe-backup-config", version: 1, values: { AI_PROVIDER: "openai", OPENAI_IMAGE_MODEL: "x" },
  });
  assert.deepEqual(Object.keys(createConfigDocument({ B: "1", A: "2" }).values), ["A", "B"]);
  assert.equal(backupFileName(new Date(2026, 11, 2, 9, 5, 7)), "wardrobe-backup-20261202-090507.zip");
  assert.match(backupFileName(), /^wardrobe-backup-\d{8}-\d{6}\.zip$/);
  assert.throws(() => backupFileName(new Date(Number.NaN)), TypeError);
});
