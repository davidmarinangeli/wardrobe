/**
 * The encrypted secrets envelope of a local backup (`settings/secrets.json`):
 * scrypt (fixed parameters) + AES-256-GCM, with additional authenticated
 * data that binds the envelope to its backup and to the clear configuration.
 *
 * Nothing here logs, and no error carries the passphrase or a value.
 */

import crypto from "node:crypto";
import { classifySettingKey, portableValueError } from "../shared/portable-settings.mjs";
import { LocalBackupError, MAX_SETTINGS_BYTES } from "./local-backup-format.mjs";

export const SECRETS_FORMAT = "wardrobe-backup-secrets";
export const SECRETS_VERSION = 1;
/** The only accepted KDF parameters. `maxmem` is needed: Node's default (32 MiB) refuses N = 2^17, r = 8. */
export const SCRYPT_PARAMS = Object.freeze({ N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
export const KEY_BYTES = 32;
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
export const TAG_BYTES = 16;
export const MIN_PASSPHRASE_LENGTH = 12;
/** A passphrase longer than this is refused as invalid, so no request can make scrypt hash megabytes. */
export const MAX_PASSPHRASE_LENGTH = 1024;

const ZERO_SHA256 = "0".repeat(64);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/;

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const hasExactKeys = (value, keys) => isObject(value)
  && Object.keys(value).length === keys.length
  && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));

function normalizedPassphrase(passphrase) {
  return typeof passphrase === "string" ? passphrase.normalize("NFC") : "";
}

/**
 * `null` for an acceptable passphrase, otherwise `"passphrase_required"`
 * (missing or blank) or `"passphrase_weak"` (fewer than 12 characters after
 * NFC normalization, or longer than `MAX_PASSPHRASE_LENGTH`).
 */
export function passphraseError(passphrase) {
  const value = normalizedPassphrase(passphrase);
  if (!value || !value.trim()) return "passphrase_required";
  const length = Array.from(value).length;
  if (length < MIN_PASSPHRASE_LENGTH || length > MAX_PASSPHRASE_LENGTH) return "passphrase_weak";
  return null;
}

/**
 * `wardrobe-backup-secrets:v1:<backupId>:<sha256 of settings/config.json, or 64 zeros>`.
 */
export function secretsAad({ backupId, configSha256 = null } = {}) {
  if (typeof backupId !== "string" || !UUID.test(backupId)) throw new TypeError("secretsAad needs the backup UUID");
  const digest = configSha256 ?? ZERO_SHA256;
  if (typeof digest !== "string" || !SHA256.test(digest)) throw new TypeError("secretsAad needs a SHA-256 hex digest or null");
  return `${SECRETS_FORMAT}:v${SECRETS_VERSION}:${backupId}:${digest}`;
}

function deriveKey(passphrase, salt) {
  const { N, r, p, maxmem } = SCRYPT_PARAMS;
  return new Promise((resolve, reject) => {
    crypto.scrypt(Buffer.from(normalizedPassphrase(passphrase), "utf8"), salt, KEY_BYTES, { N, r, p, maxmem }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function sortedValues(values) {
  return Object.fromEntries(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** `[{ key, reason }]` for every entry that is not an allowed secret with a valid value. */
function invalidSecretValues(values) {
  const invalid = [];
  for (const key of Object.keys(values)) {
    const label = key.slice(0, 100);
    if (classifySettingKey(key) !== "secret") invalid.push({ key: label, reason: "not_a_secret_key" });
    else {
      const reason = portableValueError(key, values[key]);
      if (reason) invalid.push({ key: label, reason });
    }
  }
  return invalid;
}

/**
 * Encrypts `values` (secret key → value) with `passphrase`. `aad` comes from
 * `secretsAad`. Resolves the envelope object. Throws `passphrase_required`,
 * `passphrase_weak` or `settings_invalid` (with `invalid: [{ key, reason }]`).
 */
export async function encryptSecrets({ values, passphrase, aad }) {
  const weakness = passphraseError(passphrase);
  if (weakness) throw new LocalBackupError(weakness);
  if (typeof aad !== "string" || !aad) throw new TypeError("encryptSecrets needs the additional authenticated data");
  if (!isObject(values)) throw new LocalBackupError("settings_invalid", { invalid: [] });
  const invalid = invalidSecretValues(values);
  if (invalid.length) throw new LocalBackupError("settings_invalid", { invalid });
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const key = await deriveKey(passphrase, salt);
  const plaintext = Buffer.from(JSON.stringify({ values: sortedValues(values) }), "utf8");
  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      format: SECRETS_FORMAT,
      version: SECRETS_VERSION,
      kdf: { name: "scrypt", N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p, salt: salt.toString("base64") },
      cipher: { name: "aes-256-gcm", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") },
      ciphertext: ciphertext.toString("base64"),
    };
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

function decodeBase64(value, { bytes, max } = {}) {
  if (typeof value !== "string" || !value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) return null;
  if (bytes !== undefined && decoded.length !== bytes) return null;
  if (max !== undefined && decoded.length > max) return null;
  return decoded;
}

/**
 * Checks the envelope shape and parameters without any key derivation.
 * Returns `{ salt, iv, tag, ciphertext }` buffers.
 */
function parseEnvelope(envelope) {
  if (!isObject(envelope) || envelope.format !== SECRETS_FORMAT) throw new LocalBackupError("backup_invalid", { errors: ["settings/secrets.json is not a secrets envelope"] });
  if (envelope.version !== SECRETS_VERSION) throw new LocalBackupError("backup_unsupported", { errors: ["unsupported secrets envelope version"] });
  if (!hasExactKeys(envelope, ["format", "version", "kdf", "cipher", "ciphertext"])) throw new LocalBackupError("backup_invalid", { errors: ["settings/secrets.json has an invalid shape"] });
  const { kdf, cipher } = envelope;
  if (!hasExactKeys(kdf, ["name", "N", "r", "p", "salt"]) || !hasExactKeys(cipher, ["name", "iv", "tag"])) throw new LocalBackupError("backup_invalid", { errors: ["settings/secrets.json has an invalid shape"] });
  if (kdf.name !== "scrypt" || kdf.N !== SCRYPT_PARAMS.N || kdf.r !== SCRYPT_PARAMS.r || kdf.p !== SCRYPT_PARAMS.p || cipher.name !== "aes-256-gcm") {
    throw new LocalBackupError("backup_unsupported", { errors: ["unsupported key derivation or cipher parameters"] });
  }
  const salt = decodeBase64(kdf.salt, { bytes: SALT_BYTES });
  const iv = decodeBase64(cipher.iv, { bytes: IV_BYTES });
  const tag = decodeBase64(cipher.tag, { bytes: TAG_BYTES });
  const ciphertext = decodeBase64(envelope.ciphertext, { max: MAX_SETTINGS_BYTES });
  if (!salt || !iv || !tag || !ciphertext) throw new LocalBackupError("backup_invalid", { errors: ["settings/secrets.json has invalid encoded fields"] });
  return { salt, iv, tag, ciphertext };
}

/**
 * Decrypts an envelope and returns the secret values (key → value, sorted).
 * The envelope is checked before any key derivation: other KDF or cipher
 * parameters → `backup_unsupported`, a malformed envelope → `backup_invalid`.
 * Missing passphrase → `passphrase_required`; a passphrase that could never
 * have been used, a wrong one or another `aad` → `passphrase_invalid`.
 * Decrypted content that is not an allowed secret with a valid value →
 * `backup_invalid` (with `invalid: [{ key, reason }]`, never values).
 */
export async function decryptSecrets({ envelope, passphrase, aad }) {
  const parts = parseEnvelope(envelope);
  const weakness = passphraseError(passphrase);
  if (weakness === "passphrase_required") throw new LocalBackupError("passphrase_required");
  if (weakness) throw new LocalBackupError("passphrase_invalid");
  if (typeof aad !== "string" || !aad) throw new TypeError("decryptSecrets needs the additional authenticated data");
  const key = await deriveKey(passphrase, parts.salt);
  let plaintext;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, parts.iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(parts.tag);
    plaintext = Buffer.concat([decipher.update(parts.ciphertext), decipher.final()]);
  } catch {
    throw new LocalBackupError("passphrase_invalid");
  } finally {
    key.fill(0);
  }
  let document;
  try { document = JSON.parse(plaintext.toString("utf8")); }
  catch { throw new LocalBackupError("backup_invalid", { errors: ["settings/secrets.json holds invalid content"] }); }
  finally { plaintext.fill(0); }
  if (!hasExactKeys(document, ["values"]) || !isObject(document.values)) throw new LocalBackupError("backup_invalid", { errors: ["settings/secrets.json holds invalid content"] });
  const invalid = invalidSecretValues(document.values);
  if (invalid.length) throw new LocalBackupError("backup_invalid", { errors: ["settings/secrets.json holds keys or values that are not allowed"], invalid });
  return sortedValues(document.values);
}
