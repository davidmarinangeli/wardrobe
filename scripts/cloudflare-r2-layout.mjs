import { createHash, randomBytes } from "node:crypto";
import { ARCHIVE_SCHEMA_VERSION, isAllowedArchivePath } from "./archive-store.mjs";
import { safeArchivePath } from "../shared/portable-assets.mjs";

/**
 * The Cloudflare R2 bucket layout (no I/O). Under `<prefix>/`:
 *
 * - `wardrobe-r2.json`  format marker `{ format, version, createdAt }`
 * - `head.json`         pointer to the current snapshot (conditional PUT)
 * - `manifests/<id>.json` immutable inventory of one snapshot
 * - `objects/sha256/<aa>/<sha256>` exact file bytes, content-addressed
 *
 * `.wardrobe-probe/` belongs to the connection test and is never read here.
 * Version 1 stores plain bytes (`objectsFormat: "plain-v1"`, `encryption:
 * null`); any other encryption value is refused as `r2_layout_unsupported`,
 * so an older app never reads an encrypted archive as if it were plain.
 */

export const R2_FORMAT = "wardrobe-r2";
export const R2_LAYOUT_VERSION = 1;
export const OBJECTS_FORMAT = "plain-v1";
export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
export const MAX_HEAD_BYTES = 64 * 1024;
export const MAX_MARKER_BYTES = 4 * 1024;
export const MAX_MANIFEST_FILES = 50_000;
/** Control catalogs whose generation fields change on every restore. */
export const CONTROL_CATALOGS = Object.freeze(["archive-metadata.json", "browser-state.json"]);

const SHA256 = /^[a-f0-9]{64}$/;
const SNAPSHOT_ID = /^\d{8}T\d{6}\d{3}Z-[a-z0-9]{8}$/;

export class R2LayoutError extends Error {
  constructor(code = "r2_layout_invalid", detail = "") {
    super(`Cloudflare R2 layout is not valid${detail ? `: ${detail}` : ""}`);
    this.name = "R2LayoutError";
    this.code = code;
    this.retryable = false;
  }
}

function base(prefix) {
  return typeof prefix === "string" ? prefix : "";
}

export const markerKey = (prefix) => `${base(prefix)}wardrobe-r2.json`;
export const headKey = (prefix) => `${base(prefix)}head.json`;
export const manifestsPrefix = (prefix) => `${base(prefix)}manifests/`;
export const objectsPrefix = (prefix) => `${base(prefix)}objects/sha256/`;
export function manifestKey(prefix, snapshotId) {
  if (!SNAPSHOT_ID.test(snapshotId || "")) throw new R2LayoutError("r2_layout_invalid", "snapshot id");
  return `${manifestsPrefix(prefix)}${snapshotId}.json`;
}
export function objectKey(prefix, sha256) {
  if (!SHA256.test(sha256 || "")) throw new R2LayoutError("r2_layout_invalid", "object hash");
  return `${objectsPrefix(prefix)}${sha256.slice(0, 2)}/${sha256}`;
}

/** The sha256 of an object key under `prefix`, or null for any other key. */
export function hashFromObjectKey(prefix, key) {
  const start = objectsPrefix(prefix);
  if (typeof key !== "string" || !key.startsWith(start)) return null;
  const match = key.slice(start.length).match(/^([a-f0-9]{2})\/([a-f0-9]{64})$/);
  return match && match[2].startsWith(match[1]) ? match[2] : null;
}

/** The snapshot id of a manifest key under `prefix`, or null. */
export function snapshotIdFromManifestKey(prefix, key) {
  const start = manifestsPrefix(prefix);
  if (typeof key !== "string" || !key.startsWith(start) || !key.endsWith(".json")) return null;
  const id = key.slice(start.length, -".json".length);
  return SNAPSHOT_ID.test(id) ? id : null;
}

/** A sortable, unique snapshot id: `20261202T101500123Z-k3j9x0ab`. */
export function newSnapshotId(now = Date.now(), random = randomBytes) {
  const stamp = new Date(now).toISOString().replace(/[-:.]/g, "").replace(/(\d{8}T\d{6})(\d{3})Z/, "$1$2Z");
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = random(8);
  let suffix = "";
  for (const byte of bytes) suffix += alphabet[byte % alphabet.length];
  return `${stamp}-${suffix}`;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** Canonical JSON bytes of a layout document (stable key order as written). */
export function layoutBytes(value) {
  return Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertKeys(value, allowed, label) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new R2LayoutError("r2_layout_invalid", `${label} has an unknown field`);
}

function assertEncryption(value) {
  if (value !== null) throw new R2LayoutError("r2_layout_unsupported", "encrypted archives are not supported by this version");
}

function isoDate(value) {
  return typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
}

export function createMarker(now = Date.now()) {
  return { format: R2_FORMAT, version: R2_LAYOUT_VERSION, createdAt: new Date(now).toISOString() };
}

export function validateMarker(value) {
  if (!isPlainObject(value) || value.format !== R2_FORMAT) throw new R2LayoutError("r2_layout_invalid", "marker");
  if (value.version !== R2_LAYOUT_VERSION) throw new R2LayoutError("r2_layout_unsupported", "marker version");
  if (!isoDate(value.createdAt)) throw new R2LayoutError("r2_layout_invalid", "marker date");
  return value;
}

/** Validates a parsed manifest. Returns it; throws `R2LayoutError` otherwise. */
export function validateManifest(value) {
  if (!isPlainObject(value)) throw new R2LayoutError("r2_layout_invalid", "manifest");
  if (value.version !== R2_LAYOUT_VERSION) throw new R2LayoutError("r2_layout_unsupported", "manifest version");
  assertKeys(value, ["version", "archiveSchemaVersion", "files", "objectsFormat", "encryption"], "manifest");
  assertEncryption(value.encryption);
  if (value.objectsFormat !== OBJECTS_FORMAT) throw new R2LayoutError("r2_layout_unsupported", "objects format");
  if (value.archiveSchemaVersion !== ARCHIVE_SCHEMA_VERSION) throw new R2LayoutError("r2_layout_unsupported", "archive schema");
  if (!Array.isArray(value.files) || value.files.length > MAX_MANIFEST_FILES) throw new R2LayoutError("r2_layout_invalid", "manifest files");
  let previous = null;
  let total = 0;
  for (const entry of value.files) {
    if (!isPlainObject(entry)) throw new R2LayoutError("r2_layout_invalid", "manifest entry");
    assertKeys(entry, ["path", "size", "sha256"], "manifest entry");
    let relative;
    try { relative = safeArchivePath(entry.path); } catch { throw new R2LayoutError("r2_layout_invalid", "manifest path"); }
    if (relative !== entry.path || entry.path.includes("\\") || !isAllowedArchivePath(relative)) throw new R2LayoutError("r2_layout_invalid", "manifest path");
    if (previous !== null && previous.localeCompare(relative, "en") >= 0) throw new R2LayoutError("r2_layout_invalid", "manifest order");
    previous = relative;
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new R2LayoutError("r2_layout_invalid", "manifest size");
    if (!SHA256.test(entry.sha256 || "")) throw new R2LayoutError("r2_layout_invalid", "manifest hash");
    total += entry.size;
    if (!Number.isSafeInteger(total)) throw new R2LayoutError("r2_layout_invalid", "manifest total");
  }
  return value;
}

/** Validates a parsed head pointer. Returns it; throws `R2LayoutError` otherwise. */
export function validateHead(value, { prefix } = {}) {
  if (!isPlainObject(value)) throw new R2LayoutError("r2_layout_invalid", "head");
  if (value.version !== R2_LAYOUT_VERSION) throw new R2LayoutError("r2_layout_unsupported", "head version");
  assertKeys(value, ["version", "snapshotId", "manifestKey", "manifestSha256", "fileCount", "totalBytes", "contentFingerprint", "archiveGeneration", "writer", "publishedAt", "encryption"], "head");
  assertEncryption(value.encryption);
  if (!SNAPSHOT_ID.test(value.snapshotId || "")) throw new R2LayoutError("r2_layout_invalid", "head snapshot");
  if (prefix !== undefined && value.manifestKey !== manifestKey(prefix, value.snapshotId)) throw new R2LayoutError("r2_layout_invalid", "head manifest key");
  if (!SHA256.test(value.manifestSha256 || "") || !SHA256.test(value.contentFingerprint || "")) throw new R2LayoutError("r2_layout_invalid", "head hash");
  if (!Number.isSafeInteger(value.fileCount) || value.fileCount < 0 || value.fileCount > MAX_MANIFEST_FILES) throw new R2LayoutError("r2_layout_invalid", "head count");
  if (!Number.isSafeInteger(value.totalBytes) || value.totalBytes < 0) throw new R2LayoutError("r2_layout_invalid", "head bytes");
  if (!Number.isSafeInteger(value.archiveGeneration) || value.archiveGeneration < 0) throw new R2LayoutError("r2_layout_invalid", "head generation");
  if (!isPlainObject(value.writer) || !/^[0-9a-f-]{36}$/i.test(value.writer.installationId || "") || typeof value.writer.label !== "string" || !value.writer.label || value.writer.label.length > 64) {
    throw new R2LayoutError("r2_layout_invalid", "head writer");
  }
  assertKeys(value.writer, ["installationId", "label"], "head writer");
  if (!isoDate(value.publishedAt)) throw new R2LayoutError("r2_layout_invalid", "head date");
  return value;
}

/** Parses JSON bytes with a size cap, then validates with `validator`. */
export function parseLayoutJson(bytes, { maxBytes, validator, ...options }) {
  if (!bytes || bytes.length > maxBytes) throw new R2LayoutError("r2_layout_invalid", "document size");
  let value;
  try { value = JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { throw new R2LayoutError("r2_layout_invalid", "document json"); }
  return validator(value, options);
}

/** The manifest for an archive inventory (already sorted by `buildArchiveInventory`). */
export function manifestFromInventory(inventory) {
  return validateManifest({
    version: R2_LAYOUT_VERSION,
    archiveSchemaVersion: ARCHIVE_SCHEMA_VERSION,
    files: inventory.files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
    objectsFormat: OBJECTS_FORMAT,
    encryption: null,
  });
}

/** The archive inventory shape of a manifest. */
export function inventoryFromManifest(manifest) {
  return { version: manifest.archiveSchemaVersion, files: manifest.files.map(({ path, size, sha256 }) => ({ path, size, sha256 })) };
}

/**
 * The content identity of an archive: every file except the generation
 * control catalogs, which a restore rewrites. Same semantics as Drive's
 * `contentFingerprint`, so "restore then compare" is `equivalent`.
 */
export function contentFingerprint(manifestOrInventory) {
  const files = manifestOrInventory.files
    .filter((file) => !CONTROL_CATALOGS.includes(file.path))
    .map(({ path, size, sha256 }) => ({ path, size, sha256 }));
  return sha256Hex(JSON.stringify(files));
}

/** The byte fingerprint of a whole inventory/manifest file list (same as `inventoryFingerprint`). */
export function filesFingerprint(manifestOrInventory) {
  return sha256Hex(JSON.stringify({ version: ARCHIVE_SCHEMA_VERSION, files: manifestOrInventory.files.map(({ path, size, sha256 }) => ({ path, size, sha256 })) }));
}

export function createHead({ prefix, snapshotId, manifestBytes, manifest, archiveGeneration, writer, now = Date.now() }) {
  return validateHead({
    version: R2_LAYOUT_VERSION,
    snapshotId,
    manifestKey: manifestKey(prefix, snapshotId),
    manifestSha256: sha256Hex(manifestBytes),
    fileCount: manifest.files.length,
    totalBytes: manifest.files.reduce((sum, file) => sum + file.size, 0),
    contentFingerprint: contentFingerprint(manifest),
    archiveGeneration: Number.isSafeInteger(archiveGeneration) && archiveGeneration >= 0 ? archiveGeneration : 0,
    writer: { installationId: writer.installationId, label: String(writer.label || "Wardrobe").slice(0, 64) },
    publishedAt: new Date(now).toISOString(),
    encryption: null,
  }, { prefix });
}

/** The set of distinct object hashes a manifest references. */
export function manifestHashes(manifest) {
  return new Set(manifest.files.map((file) => file.sha256));
}
