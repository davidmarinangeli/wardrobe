import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { R2_PROBE_DIRECTORY } from "../shared/cloudflare-r2-config.mjs";
import { createR2Client, R2RequestError } from "./cloudflare-r2-client.mjs";

/**
 * The Cloudflare R2 connection test and its persisted result.
 *
 * The test runs on the effective (saved) configuration only: list the prefix,
 * write a small probe object under `<prefix>/.wardrobe-probe/`, read it back
 * (GET, compared byte by byte: a HEAD through Cloudflare's edge can report no
 * or a zero Content-Length), delete it. Each failure becomes one safe code from `R2_SAFE_ERRORS`.
 *
 * The last result lives in `<dataDir>/.cloudflare-r2/verification.json`
 * (private control state, never part of the archive) together with two
 * fingerprints, so it stays valid across server restarts only while neither
 * the destination nor the credentials change.
 */

export const R2_PRIVATE_DIRECTORY = ".cloudflare-r2";
const VERIFICATION_FILE = "verification.json";
const VERIFICATION_VERSION = 1;

export const R2_SAFE_ERRORS = Object.freeze({
  configuration_incomplete: "Completa i campi di Cloudflare R2.",
  configuration_invalid: "La configurazione Cloudflare R2 non è valida.",
  r2_credentials_invalid: "Cloudflare non riconosce l’Access Key ID.",
  r2_signature_invalid: "Il Secret Access Key non corrisponde all’Access Key ID.",
  r2_bucket_not_found: "Il bucket non esiste in questo account o in questa giurisdizione.",
  r2_access_denied: "Il token non ha accesso a questo bucket.",
  r2_write_denied: "Il token può leggere ma non scrivere nel bucket.",
  r2_delete_denied: "Il token non può eliminare oggetti nel bucket.",
  r2_clock_skew: "L’orologio di questo computer è sfasato rispetto a Cloudflare.",
  r2_unreachable: "Cloudflare R2 non è raggiungibile in questo momento.",
  r2_unavailable: "Cloudflare R2 ha risposto con un errore temporaneo.",
  r2_unexpected_response: "Cloudflare R2 ha restituito una risposta inattesa.",
});

const RETRYABLE = new Set(["r2_clock_skew", "r2_unreachable", "r2_unavailable", "r2_unexpected_response"]);

export function r2SafeError(code) {
  const known = Object.prototype.hasOwnProperty.call(R2_SAFE_ERRORS, code) ? code : "r2_unexpected_response";
  return { code: known, message: R2_SAFE_ERRORS[known], retryable: RETRYABLE.has(known) };
}

const DENIED_BY_OPERATION = { list: "r2_access_denied", get: "r2_access_denied", head: "r2_access_denied", put: "r2_write_denied", delete: "r2_delete_denied" };

/** Maps a failed request to a safe code. Unknown S3 codes are unexpected responses. */
export function classifyR2Failure(error) {
  if (!(error instanceof R2RequestError)) return "r2_unexpected_response";
  if (error.network) return "r2_unreachable";
  const code = error.s3Code;
  if (code === "InvalidAccessKeyId" || code === "Unauthorized" || (code === "InvalidArgument" && error.operation === "list")) return "r2_credentials_invalid";
  if (code === "SignatureDoesNotMatch") return "r2_signature_invalid";
  if (code === "NoSuchBucket") return "r2_bucket_not_found";
  if (code === "RequestTimeTooSkewed") return "r2_clock_skew";
  if (code === "AccessDenied" || (!code && error.status === 403)) return DENIED_BY_OPERATION[error.operation] || "r2_access_denied";
  if (!code && error.status === 401) return "r2_credentials_invalid";
  if (["SlowDown", "ServiceUnavailable", "InternalError"].includes(code) || error.status >= 500 || error.status === 429) return "r2_unavailable";
  return "r2_unexpected_response";
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** Fingerprints of a configured `readCloudflareR2Config` result. */
export function r2Fingerprints(config) {
  return {
    targetFingerprint: sha256(JSON.stringify({ endpoint: config.endpoint, bucket: config.values.bucket, prefix: config.keyPrefix })),
    credentialFingerprint: sha256(JSON.stringify({ accessKeyId: config.credentials.accessKeyId, secret: sha256(config.credentials.secretAccessKey) })),
  };
}

function privatePaths(dataDir) {
  const directory = path.join(path.resolve(dataDir), R2_PRIVATE_DIRECTORY);
  return { directory, file: path.join(directory, VERIFICATION_FILE) };
}

async function readRecord(dataDir) {
  try {
    const value = JSON.parse(await readFile(privatePaths(dataDir).file, "utf8"));
    if (value?.version !== VERIFICATION_VERSION || typeof value.targetFingerprint !== "string" || typeof value.credentialFingerprint !== "string") return null;
    return value;
  } catch {
    // Missing or unreadable: there is simply no previous verification.
    return null;
  }
}

async function writeRecord(dataDir, record) {
  const { directory, file } = privatePaths(dataDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Cloudflare R2 private directory is not a directory");
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** Removes the persisted result (configuration cleared). */
export async function clearR2Verification(dataDir) {
  await rm(privatePaths(dataDir).file, { force: true });
}

/** The public shape of a stored record for the current configuration. */
function presentRecord(record, fingerprints) {
  if (!record) return null;
  return {
    ok: record.ok === true,
    checkedAt: typeof record.checkedAt === "string" ? record.checkedAt : null,
    current: Boolean(fingerprints) && record.targetFingerprint === fingerprints.targetFingerprint && record.credentialFingerprint === fingerprints.credentialFingerprint,
    capabilities: {
      list: record.capabilities?.list === true,
      write: record.capabilities?.write === true,
      delete: record.capabilities?.delete === true,
    },
    remote: { kind: "unknown" },
    error: record.ok === true ? null : r2SafeError(record.error?.code),
  };
}

/**
 * The verifier for one data directory. `verify(config)` is single-flight: a
 * call while a test runs returns that test's result.
 */
export function createR2Verifier({ dataDir, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs, log = (line) => console.warn(line) } = {}) {
  let inflight = null;

  async function run(config) {
    const fingerprints = r2Fingerprints(config);
    const client = createR2Client({ endpoint: config.endpoint, bucket: config.values.bucket, ...config.credentials, fetchImpl, timeoutMs });
    const capabilities = { list: false, write: false, delete: false };
    const probeKey = `${config.keyPrefix}${R2_PROBE_DIRECTORY}/${randomUUID()}.txt`;
    let code = null;
    let detail = "";
    let written = false;
    try {
      await client.listObjects({ prefix: config.keyPrefix, maxKeys: 1 });
      capabilities.list = true;
      const bytes = new TextEncoder().encode(`Wardrobe connection test ${new Date(now()).toISOString()}\n`);
      await client.putObject(probeKey, bytes, "text/plain; charset=utf-8");
      written = true;
      capabilities.write = true;
      const { bytes: readBack } = await client.getObject(probeKey);
      if (readBack.byteLength !== bytes.byteLength || readBack.some((byte, index) => byte !== bytes[index])) {
        code = "r2_unexpected_response";
        detail = ` (read back ${readBack.byteLength} bytes, wrote ${bytes.byteLength})`;
      }
      await client.deleteObject(probeKey);
      written = false;
      capabilities.delete = true;
    } catch (error) {
      code = classifyR2Failure(error);
      // Non-secret diagnostics: the step and the HTTP status / S3 code.
      if (error instanceof R2RequestError) detail = ` (${error.operation}${error.status ? ` HTTP ${error.status}` : ""}${error.s3Code ? ` ${error.s3Code}` : ""}${error.network ? " network" : ""})`;
    } finally {
      if (written) {
        // A probe left behind is harmless, but try once more to remove it.
        await client.deleteObject(probeKey).catch(() => {});
      }
    }
    const record = {
      version: VERIFICATION_VERSION,
      ...fingerprints,
      ok: code === null,
      checkedAt: new Date(now()).toISOString(),
      capabilities,
      error: code ? { code } : null,
    };
    if (code) log(`[cloudflare-r2] connection test failed: ${code}${detail}`);
    try { await writeRecord(dataDir, record); }
    catch (error) { log(`[cloudflare-r2] could not save the connection test result: ${error.code || error.name}`); }
    return presentRecord(record, fingerprints);
  }

  return {
    get running() { return Boolean(inflight); },
    verify(config) {
      if (!config?.configured) throw new TypeError("Cloudflare R2 is not configured");
      if (!inflight) inflight = run(config).finally(() => { inflight = null; });
      return inflight;
    },
    /** The stored result, `current` against `config` (null fingerprints when not configured). */
    async current(config) {
      return presentRecord(await readRecord(dataDir), config?.configured ? r2Fingerprints(config) : null);
    },
  };
}
