import assert from "node:assert/strict";
import crypto, { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import { LocalBackupError, localBackupErrorPayload, localBackupSafeError } from "../scripts/local-backup-format.mjs";
import {
  decryptSecrets,
  encryptSecrets,
  passphraseError,
  SCRYPT_PARAMS,
  secretsAad,
} from "../scripts/local-backup-secrets.mjs";

const PASSPHRASE = "correct horse battery staple";
const SENTINEL_KEY = "sk-SENTINEL-7d1e0c55a9b84f2e";
const SENTINEL_PASSPHRASE = "SENTINEL-passphrase-4b9f2c71";
const VALUES = { OPENAI_API_KEY: SENTINEL_KEY, CLOUDFLARE_R2_ACCESS_KEY_ID: "0123456789abcdef0123456789abcdef", GEMINI_API_KEY_PROD: "AIza-test" };

function aadFor(backupId = randomUUID(), configSha256 = null) {
  return secretsAad({ backupId, configSha256 });
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof LocalBackupError, `expected LocalBackupError, got ${error?.stack || error}`);
    assert.equal(error.code, code);
    return true;
  });
}

function assertNoSecrets(error, ...secrets) {
  const texts = [error.message, String(error.stack), JSON.stringify(error), JSON.stringify(localBackupSafeError(error)), JSON.stringify(localBackupErrorPayload(error))];
  for (const secret of secrets) for (const text of texts) assert.ok(!text.includes(secret), "an error leaks a secret");
}

test("scrypt parameters are fixed and Node accepts them only with the explicit maxmem", () => {
  assert.deepEqual({ ...SCRYPT_PARAMS }, { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  assert.throws(() => crypto.scryptSync("x", Buffer.alloc(16), 32, { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p }), /memory|ERR_CRYPTO_INVALID_SCRYPT_PARAMS/i);
});

test("passphraseError requires 12 NFC characters", () => {
  assert.equal(passphraseError(undefined), "passphrase_required");
  assert.equal(passphraseError(""), "passphrase_required");
  assert.equal(passphraseError("      "), "passphrase_required");
  assert.equal(passphraseError("12345678901"), "passphrase_weak");
  assert.equal(passphraseError("123456789012"), null);
  // Eleven characters in NFC even though NFD has twelve code units.
  assert.equal(passphraseError("café-123456"), "passphrase_weak");
  assert.equal(passphraseError("café-123456"), "passphrase_weak");
  assert.equal(passphraseError("🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑"), null);
  assert.equal(passphraseError("x".repeat(1025)), "passphrase_weak");
});

test("secretsAad binds the backup id and the configuration digest", () => {
  const id = randomUUID();
  assert.equal(secretsAad({ backupId: id }), `wardrobe-backup-secrets:v1:${id}:${"0".repeat(64)}`);
  assert.equal(secretsAad({ backupId: id, configSha256: "a".repeat(64) }), `wardrobe-backup-secrets:v1:${id}:${"a".repeat(64)}`);
  assert.throws(() => secretsAad({ backupId: "nope" }), TypeError);
  assert.throws(() => secretsAad({ backupId: id, configSha256: "xyz" }), TypeError);
});

test("encrypt and decrypt round-trip; the envelope holds no clear value", async () => {
  const aad = aadFor();
  const envelope = await encryptSecrets({ values: VALUES, passphrase: PASSPHRASE, aad });
  assert.deepEqual(Object.keys(envelope), ["format", "version", "kdf", "cipher", "ciphertext"]);
  assert.equal(envelope.format, "wardrobe-backup-secrets");
  assert.equal(envelope.version, 1);
  assert.deepEqual({ ...envelope.kdf, salt: undefined }, { name: "scrypt", N: 131072, r: 8, p: 1, salt: undefined });
  assert.equal(Buffer.from(envelope.kdf.salt, "base64").length, 16);
  assert.equal(envelope.cipher.name, "aes-256-gcm");
  assert.equal(Buffer.from(envelope.cipher.iv, "base64").length, 12);
  assert.equal(Buffer.from(envelope.cipher.tag, "base64").length, 16);
  const serialized = JSON.stringify(envelope);
  assert.ok(!serialized.includes(SENTINEL_KEY) && !serialized.includes(PASSPHRASE));
  const values = await decryptSecrets({ envelope, passphrase: PASSPHRASE, aad });
  assert.deepEqual(values, { CLOUDFLARE_R2_ACCESS_KEY_ID: VALUES.CLOUDFLARE_R2_ACCESS_KEY_ID, GEMINI_API_KEY_PROD: "AIza-test", OPENAI_API_KEY: SENTINEL_KEY });
  assert.deepEqual(Object.keys(values), ["CLOUDFLARE_R2_ACCESS_KEY_ID", "GEMINI_API_KEY_PROD", "OPENAI_API_KEY"]);
  const again = await encryptSecrets({ values: VALUES, passphrase: PASSPHRASE, aad });
  assert.notEqual(again.kdf.salt, envelope.kdf.salt);
  assert.notEqual(again.cipher.iv, envelope.cipher.iv);
});

test("a wrong passphrase or another AAD is passphrase_invalid and leaks nothing", async () => {
  const backupId = randomUUID();
  const envelope = await encryptSecrets({ values: VALUES, passphrase: PASSPHRASE, aad: aadFor(backupId) });
  const wrong = await decryptSecrets({ envelope, passphrase: SENTINEL_PASSPHRASE, aad: aadFor(backupId) }).catch((error) => error);
  assert.equal(wrong.code, "passphrase_invalid");
  assertNoSecrets(wrong, SENTINEL_PASSPHRASE, SENTINEL_KEY, PASSPHRASE);
  await rejectsWith(decryptSecrets({ envelope, passphrase: PASSPHRASE, aad: aadFor() }), "passphrase_invalid");
  await rejectsWith(decryptSecrets({ envelope, passphrase: PASSPHRASE, aad: aadFor(backupId, "b".repeat(64)) }), "passphrase_invalid");
  await rejectsWith(decryptSecrets({ envelope, passphrase: "", aad: aadFor(backupId) }), "passphrase_required");
  await rejectsWith(decryptSecrets({ envelope, passphrase: "short", aad: aadFor(backupId) }), "passphrase_invalid");
  const tampered = structuredClone(envelope);
  const bytes = Buffer.from(tampered.ciphertext, "base64");
  bytes[0] ^= 1;
  tampered.ciphertext = bytes.toString("base64");
  await rejectsWith(decryptSecrets({ envelope: tampered, passphrase: PASSPHRASE, aad: aadFor(backupId) }), "passphrase_invalid");
});

test("the same passphrase in NFD decrypts an envelope made in NFC", async () => {
  const aad = aadFor();
  const nfc = "Café-passphrase-ñ";
  const nfd = nfc.normalize("NFD");
  assert.notEqual(nfc, nfd);
  const envelope = await encryptSecrets({ values: { MINIMAX_API_KEY: "mm-123" }, passphrase: nfc, aad });
  assert.deepEqual(await decryptSecrets({ envelope, passphrase: nfd, aad }), { MINIMAX_API_KEY: "mm-123" });
});

test("other KDF parameters are backup_unsupported without running scrypt", async () => {
  const aad = aadFor();
  const envelope = await encryptSecrets({ values: VALUES, passphrase: PASSPHRASE, aad });
  const scrypt = mock.method(crypto, "scrypt");
  try {
    for (const change of [{ N: 2 ** 20 }, { N: 2 ** 14 }, { r: 16 }, { p: 2 }, { name: "pbkdf2" }]) {
      await rejectsWith(decryptSecrets({ envelope: { ...envelope, kdf: { ...envelope.kdf, ...change } }, passphrase: PASSPHRASE, aad }), "backup_unsupported");
    }
    await rejectsWith(decryptSecrets({ envelope: { ...envelope, cipher: { ...envelope.cipher, name: "aes-128-gcm" } }, passphrase: PASSPHRASE, aad }), "backup_unsupported");
    await rejectsWith(decryptSecrets({ envelope: { ...envelope, version: 2 }, passphrase: PASSPHRASE, aad }), "backup_unsupported");
    await rejectsWith(decryptSecrets({ envelope: { ...envelope, format: "other" }, passphrase: PASSPHRASE, aad }), "backup_invalid");
    await rejectsWith(decryptSecrets({ envelope: { ...envelope, extra: 1 }, passphrase: PASSPHRASE, aad }), "backup_invalid");
    await rejectsWith(decryptSecrets({ envelope: { ...envelope, kdf: { ...envelope.kdf, salt: "AAAA" } }, passphrase: PASSPHRASE, aad }), "backup_invalid");
    await rejectsWith(decryptSecrets({ envelope: { ...envelope, cipher: { ...envelope.cipher, iv: "not base64!" } }, passphrase: PASSPHRASE, aad }), "backup_invalid");
    await rejectsWith(decryptSecrets({ envelope: { ...envelope, ciphertext: "" }, passphrase: PASSPHRASE, aad }), "backup_invalid");
    await rejectsWith(decryptSecrets({ envelope: null, passphrase: PASSPHRASE, aad }), "backup_invalid");
    assert.equal(scrypt.mock.callCount(), 0);
    // Control: the spy does see the derivation of a valid envelope.
    await decryptSecrets({ envelope, passphrase: PASSPHRASE, aad });
    assert.equal(scrypt.mock.callCount(), 1);
  } finally {
    scrypt.mock.restore();
  }
});

test("decrypted content outside the allowlist is backup_invalid without values", async () => {
  // Build an envelope by hand with the real parameters and a forbidden key.
  const aad = aadFor();
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(PASSPHRASE, salt, 32, SCRYPT_PARAMS);
  const seal = (document) => {
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(aad));
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(document))), cipher.final()]);
    return {
      format: "wardrobe-backup-secrets", version: 1,
      kdf: { name: "scrypt", N: 131072, r: 8, p: 1, salt: salt.toString("base64") },
      cipher: { name: "aes-256-gcm", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") },
      ciphertext: ciphertext.toString("base64"),
    };
  };
  const forbidden = await decryptSecrets({ envelope: seal({ values: { OPENAI_API_BASE_URL: `https://${SENTINEL_KEY}.invalid` } }), passphrase: PASSPHRASE, aad }).catch((error) => error);
  assert.equal(forbidden.code, "backup_invalid");
  assert.deepEqual(forbidden.details.invalid, [{ key: "OPENAI_API_BASE_URL", reason: "not_a_secret_key" }]);
  assertNoSecrets(forbidden, SENTINEL_KEY);
  const injected = await decryptSecrets({ envelope: seal({ values: { OPENAI_API_KEY: `${SENTINEL_KEY}\nOPENAI_API_BASE_URL=x` } }), passphrase: PASSPHRASE, aad }).catch((error) => error);
  assert.equal(injected.code, "backup_invalid");
  assert.deepEqual(injected.details.invalid, [{ key: "OPENAI_API_KEY", reason: "multiline" }]);
  assertNoSecrets(injected, SENTINEL_KEY);
  await rejectsWith(decryptSecrets({ envelope: seal({ values: { AI_PROVIDER: "openai" } }), passphrase: PASSPHRASE, aad }), "backup_invalid");
  await rejectsWith(decryptSecrets({ envelope: seal({ other: {} }), passphrase: PASSPHRASE, aad }), "backup_invalid");
  await rejectsWith(decryptSecrets({ envelope: seal([1, 2]), passphrase: PASSPHRASE, aad }), "backup_invalid");
});

test("encryptSecrets refuses weak passphrases and invalid values without echoing them", async () => {
  const aad = aadFor();
  await rejectsWith(encryptSecrets({ values: VALUES, passphrase: "", aad }), "passphrase_required");
  await rejectsWith(encryptSecrets({ values: VALUES, passphrase: "12345678901", aad }), "passphrase_weak");
  const error = await encryptSecrets({ values: { OPENAI_API_KEY: `${SENTINEL_KEY}\n`, AI_PROVIDER: "openai" }, passphrase: SENTINEL_PASSPHRASE, aad }).catch((caught) => caught);
  assert.equal(error.code, "settings_invalid");
  assert.deepEqual(error.details.invalid, [{ key: "OPENAI_API_KEY", reason: "multiline" }, { key: "AI_PROVIDER", reason: "not_a_secret_key" }]);
  assertNoSecrets(error, SENTINEL_KEY, SENTINEL_PASSPHRASE);
});

test("nothing is printed through console while encrypting and decrypting", async () => {
  const lines = [];
  const methods = ["log", "info", "warn", "error", "debug"].map((name) => mock.method(console, name, (...args) => { lines.push(args.join(" ")); }));
  try {
    const aad = aadFor();
    const envelope = await encryptSecrets({ values: VALUES, passphrase: SENTINEL_PASSPHRASE, aad });
    await decryptSecrets({ envelope, passphrase: SENTINEL_PASSPHRASE, aad });
    await decryptSecrets({ envelope, passphrase: `${SENTINEL_PASSPHRASE}-wrong`, aad }).catch(() => {});
  } finally {
    for (const method of methods) method.mock.restore();
  }
  assert.deepEqual(lines, []);
});
