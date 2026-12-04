/**
 * Safe zip writer and reader for local backups, on top of `yazl` and `yauzl`.
 *
 * Writing: every entry is STORE (no compression) with a known size, so the
 * final zip size is known before any byte is read (`backupZipSize`), entries
 * are opened lazily one at a time, and a failure or an abort destroys the
 * output before the central directory is written.
 *
 * Reading: only STORE, unencrypted, regular-file entries with strict names;
 * extraction verifies size and SHA-256 while streaming and never overwrites.
 */

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import yazl from "yazl";
import { safeArchivePath } from "../shared/portable-assets.mjs";
import { LocalBackupError, MAX_BACKUP_FILES, MAX_MANIFEST_BYTES, portableNameKey } from "./local-backup-format.mjs";

/** Fixed modification time of every entry, so equal inputs give equal bytes. */
export const ZIP_ENTRY_MTIME = new Date(Date.UTC(2000, 0, 1, 0, 0, 0));
export const ZIP_ENTRY_MODE = 0o100644;
/** Archive files plus `settings/config.json`, `settings/secrets.json` and `backup.json`. */
export const MAX_ZIP_ENTRIES = MAX_BACKUP_FILES + 3;

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const DOS_DIRECTORY = 0x10;
const MAX_REPORTED_NAME = 300;

const label = (name) => String(name).slice(0, MAX_REPORTED_NAME);
const invalid = (...errors) => new LocalBackupError("backup_invalid", { errors });

function isSystemError(error) {
  return Boolean(error) && (typeof error.syscall === "string" || (typeof error.code === "string" && /^E[A-Z0-9]+$/.test(error.code)));
}

function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

/** Reader errors: aborts → `cancelled`, file system errors as they are, anything from the zip parser → `backup_invalid`. */
function readError(error, signal) {
  if (error instanceof LocalBackupError) return error;
  if (signal?.aborted || isAbortError(error)) return new LocalBackupError("cancelled");
  if (isSystemError(error)) return error;
  return invalid(label(error?.message || "unreadable zip"));
}

function checkedEntries(entries, { needOpen }) {
  if (!Array.isArray(entries)) throw new TypeError("entries must be an array");
  if (entries.length > MAX_ZIP_ENTRIES) throw new LocalBackupError("backup_too_large", { files: entries.length });
  const names = new Set();
  return entries.map((entry) => {
    const name = entry?.name;
    let safe = null;
    try { safe = safeArchivePath(name); } catch { /* reported below */ }
    if (safe !== name || Buffer.byteLength(name) > 0xffff) throw new TypeError(`Invalid zip entry name: ${label(name)}`);
    if (names.has(name)) throw new TypeError(`Duplicate zip entry name: ${label(name)}`);
    names.add(name);
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new TypeError(`Invalid zip entry size: ${label(name)}`);
    if (needOpen && typeof entry.open !== "function") throw new TypeError(`Zip entry without open(): ${label(name)}`);
    return entry;
  });
}

/** Calls `next` once an ended source has closed (bounded wait for streams that never emit `close`). */
function whenClosed(source, next) {
  if (source.closed !== false || typeof source.once !== "function") { next(); return; }
  let called = false;
  const once = () => {
    if (called) return;
    called = true;
    clearTimeout(timer);
    next();
  };
  const timer = setTimeout(once, 2000);
  source.once("close", once);
  source.destroy();
}

function entryOptions(entry, forceZip64) {
  return { size: entry.size, compress: false, mtime: ZIP_ENTRY_MTIME, mode: ZIP_ENTRY_MODE, forceZip64Format: forceZip64 };
}

/**
 * The exact size in bytes of the zip `writeBackupZip` produces for these
 * entries (`[{ name, size }]`), computed by yazl from the names and sizes
 * alone: no entry is opened. `forceZip64` must match the write.
 */
export function backupZipSize(entries, { forceZip64 = false } = {}) {
  const list = checkedEntries(entries, { needOpen: false });
  const zip = new yazl.ZipFile();
  zip.on("error", () => {});
  // The getters never answer: yazl only needs names and sizes to size the zip.
  for (const entry of list) zip.addReadStreamLazy(entry.name, entryOptions(entry, forceZip64), () => {});
  let size = null;
  zip.end({ forceZip64Format: forceZip64 }, (value) => { size = value; });
  zip.outputStream.destroy();
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("The zip size could not be computed");
  return size;
}

/**
 * Writes the zip of `entries` (`[{ name, size, open() }]`, in order) to
 * `output`: a file path (created with `wx`, `0600`, removed on failure; an
 * existing file fails with `target_exists` and is left alone) or a writable
 * stream (destroyed on failure). `open()` returns (or resolves) a
 * readable stream and is called only when the previous entry is complete.
 *
 * Callbacks: `onProgress({ doneFiles, doneBytes })` while data flows and
 * after each entry; `onEntry({ index, name, size, sha256 })` once an entry
 * has been read completely, before the next `open()` (so a last entry such
 * as the manifest can use the digests of the previous ones).
 *
 * An entry whose stream yields more or fewer bytes than `size` fails with
 * `archive_changed`; an aborted `signal` with `cancelled`. On any failure the
 * central directory is never written. Resolves
 * `{ bytes, entries: [{ name, size, sha256 }] }`; `bytes` always equals
 * `backupZipSize(entries)`.
 */
export async function writeBackupZip({ output, entries, signal, onProgress, onEntry, forceZip64 = false } = {}) {
  const list = checkedEntries(entries, { needOpen: true });
  if (signal?.aborted) throw new LocalBackupError("cancelled");
  const ownsFile = typeof output === "string";
  if (!ownsFile && (!output || typeof output.write !== "function")) throw new TypeError("output must be a file path or a writable stream");
  const target = ownsFile ? createWriteStream(output, { flags: "wx", mode: 0o600 }) : output;
  let created = !ownsFile;
  if (ownsFile) target.once("open", () => { created = true; });

  const zip = new yazl.ZipFile();
  const digests = [];
  const active = new Set();
  let written = 0;
  let doneFiles = 0;
  let doneBytes = 0;
  let failure = null;
  let rejectRun;
  const failed = new Promise((_, reject) => { rejectRun = reject; });
  failed.catch(() => {});

  const progress = () => {
    if (onProgress) onProgress({ doneFiles, doneBytes });
  };
  const fail = (error) => {
    if (failure) return;
    failure = error instanceof Error ? error : new Error(String(error));
    for (const stream of active) stream.destroy();
    active.clear();
    zip.outputStream.destroy();
    target.destroy();
    rejectRun(failure);
  };
  const onAbort = () => fail(new LocalBackupError("cancelled"));
  signal?.addEventListener("abort", onAbort, { once: true });
  zip.on("error", (error) => {
    fail(/unexpected number of bytes/.test(error?.message || "") ? new LocalBackupError("archive_changed") : error);
  });

  list.forEach((entry, index) => {
    zip.addReadStreamLazy(entry.name, entryOptions(entry, forceZip64), (callback) => {
      if (failure) return;
      Promise.resolve()
        .then(() => entry.open())
        .then((source) => {
          if (!source || typeof source.pipe !== "function") throw new TypeError(`open() did not return a stream: ${label(entry.name)}`);
          if (failure) { source.destroy?.(); return; }
          const hash = createHash("sha256");
          let count = 0;
          const meter = new Transform({
            transform(chunk, _encoding, done) {
              count += chunk.length;
              if (count > entry.size) { done(new LocalBackupError("archive_changed")); return; }
              hash.update(chunk);
              doneBytes += chunk.length;
              progress();
              done(null, chunk);
            },
            flush(done) {
              if (count !== entry.size) { done(new LocalBackupError("archive_changed")); return; }
              const digest = { name: entry.name, size: entry.size, sha256: hash.digest("hex") };
              digests.push(digest);
              doneFiles += 1;
              active.delete(source);
              active.delete(meter);
              // Let the source release its file before the next entry opens
              // one, so at most one input is ever open.
              whenClosed(source, () => {
                try {
                  if (onEntry) onEntry({ index, ...digest });
                  progress();
                  done();
                } catch (error) {
                  done(error);
                }
              });
            },
          });
          active.add(source);
          active.add(meter);
          source.on("error", fail);
          meter.on("error", fail);
          source.pipe(meter);
          callback(null, meter);
        })
        .catch(fail);
    });
  });

  let calculated = null;
  zip.end({ forceZip64Format: forceZip64 }, (size) => { calculated = size; });

  const counter = new Transform({
    transform(chunk, _encoding, done) {
      written += chunk.length;
      done(null, chunk);
    },
  });
  try {
    await Promise.race([pipeline(zip.outputStream, counter, target), failed]);
    if (failure) throw failure;
    if (calculated !== written) throw new Error(`Zip size mismatch: wrote ${written} bytes, expected ${calculated}`);
    return { bytes: written, entries: digests };
  } catch (error) {
    if (isAbortError(error)) fail(new LocalBackupError("cancelled"));
    else if (ownsFile && error?.code === "EEXIST" && !created) fail(new LocalBackupError("target_exists"));
    else fail(error);
    if (ownsFile) {
      if (!target.closed) await new Promise((resolve) => { target.once("close", resolve); setTimeout(resolve, 5000).unref?.(); });
      if (created) await rm(output, { force: true }).catch(() => {});
    }
    throw failure;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

function openZipFile(file) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true, decodeStrings: true }, (error, zipfile) => {
      if (error) reject(error);
      else resolve(zipfile);
    });
  });
}

function entryProblem(entry) {
  const name = entry.fileName;
  if (typeof name !== "string" || name.endsWith("/")) return `directory entry: ${label(name)}`;
  let safe = null;
  try { safe = safeArchivePath(name); } catch { /* reported below */ }
  if (safe !== name) return `unsafe entry name: ${label(name)}`;
  if (entry.isEncrypted() || (entry.generalPurposeBitFlag & 0x40) !== 0) return `encrypted entry: ${label(name)}`;
  if (entry.compressionMethod !== 0) return `compressed entry: ${label(name)}`;
  const unixMode = (entry.externalFileAttributes >>> 16) & S_IFMT;
  if (unixMode !== 0 && unixMode !== S_IFREG) return `entry is not a regular file: ${label(name)}`;
  if ((entry.externalFileAttributes & DOS_DIRECTORY) !== 0) return `directory entry: ${label(name)}`;
  if (entry.compressedSize !== entry.uncompressedSize) return `size mismatch: ${label(name)}`;
  return null;
}

/**
 * Opens a backup zip and reads its central directory. Rejects with
 * `backup_invalid` (entries that are compressed, encrypted, not regular
 * files, directories, with unsafe or duplicate names, names with the same
 * `portableNameKey` included, stored sizes that disagree, entries that together
 * claim more bytes than the file holds, or anything yauzl refuses) and
 * `backup_too_large` (more than `MAX_ZIP_ENTRIES` entries). File system
 * errors (e.g. `ENOENT`) are rethrown as they are.
 *
 * Returns `{ file, fileSize, entries, readBuffer, extractTo, close }` where
 * `entries` is `Map<name, { size, compressedSize, method, encrypted }>` in
 * central directory order.
 */
export async function openBackupZip(file) {
  let zipfile;
  try { zipfile = await openZipFile(file); } catch (error) { throw readError(error); }
  zipfile.on("error", () => {});
  let closed = false;
  const closedEvent = new Promise((resolve) => zipfile.once("close", resolve));
  const close = async () => {
    if (closed) return;
    closed = true;
    if (zipfile.isOpen) {
      zipfile.close();
      await closedEvent;
    }
  };
  const records = new Map();
  const entries = new Map();
  try {
    const fileSize = (await stat(file)).size;
    if (zipfile.entryCount > MAX_ZIP_ENTRIES) throw new LocalBackupError("backup_too_large", { files: zipfile.entryCount });
    const folded = new Set();
    let claimed = 0;
    await new Promise((resolve, reject) => {
      const done = (callback) => (value) => {
        zipfile.removeAllListeners("entry");
        zipfile.removeAllListeners("end");
        callback(value);
      };
      const finish = done(resolve);
      const abort = done(reject);
      zipfile.on("error", (error) => abort(readError(error)));
      zipfile.on("end", () => finish());
      zipfile.on("entry", (entry) => {
        const problem = entryProblem(entry);
        if (problem) { abort(invalid(problem)); return; }
        const key = portableNameKey(entry.fileName);
        if (records.has(entry.fileName) || folded.has(key)) { abort(invalid(`duplicate entry: ${label(entry.fileName)}`)); return; }
        folded.add(key);
        claimed += entry.compressedSize;
        if (claimed > fileSize) { abort(invalid("entries claim more data than the file holds")); return; }
        records.set(entry.fileName, entry);
        entries.set(entry.fileName, { size: entry.uncompressedSize, compressedSize: entry.compressedSize, method: entry.compressionMethod, encrypted: entry.isEncrypted() });
        zipfile.readEntry();
      });
      zipfile.readEntry();
    });
    zipfile.removeAllListeners("error");
    zipfile.on("error", () => {});

    const openEntry = (record) => new Promise((resolve, reject) => {
      if (closed) { reject(new Error("The backup zip is closed")); return; }
      zipfile.openReadStream(record, (error, stream) => (error ? reject(error) : resolve(stream)));
    });
    const recordOf = (name) => {
      if (closed) throw new Error("The backup zip is closed");
      const record = records.get(name);
      if (!record) throw invalid(`missing entry: ${label(name)}`);
      return record;
    };

    /** The whole entry in memory, refused above `maxBytes` (default: the manifest limit). */
    const readBuffer = async (name, { maxBytes = MAX_MANIFEST_BYTES } = {}) => {
      const record = recordOf(name);
      if (record.uncompressedSize > maxBytes) throw invalid(`entry is too large: ${label(name)}`);
      let stream;
      try {
        stream = await openEntry(record);
        const chunks = [];
        let total = 0;
        for await (const chunk of stream) {
          total += chunk.length;
          if (total > record.uncompressedSize) throw invalid(`entry is longer than declared: ${label(name)}`);
          chunks.push(chunk);
        }
        if (total !== record.uncompressedSize) throw invalid(`entry is shorter than declared: ${label(name)}`);
        return Buffer.concat(chunks, total);
      } catch (error) {
        stream?.destroy();
        throw readError(error);
      }
    };

    /**
     * Streams one entry to `destination` (a new file: `wx`, `0600`; parent
     * directories are created). Checks the declared `size` before reading and
     * the byte count and `sha256` (when given) while streaming; a partial or
     * mismatching file is removed. `onProgress(doneBytes)` per chunk.
     * Resolves `{ size, sha256 }`.
     */
    const extractTo = async (name, destination, { size, sha256, signal, onProgress } = {}) => {
      const record = recordOf(name);
      if (size !== undefined && record.uncompressedSize !== size) throw invalid(`size does not match the manifest: ${label(name)}`);
      if (sha256 !== undefined && (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256))) throw new TypeError("sha256 must be a lowercase hex digest");
      if (signal?.aborted) throw new LocalBackupError("cancelled");
      let input = null;
      let output = null;
      let created = false;
      const hash = createHash("sha256");
      let count = 0;
      try {
        input = await openEntry(record);
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        output = createWriteStream(destination, { flags: "wx", mode: 0o600 });
        output.once("open", () => { created = true; });
        const meter = new Transform({
          transform(chunk, _encoding, done) {
            count += chunk.length;
            if (count > record.uncompressedSize) { done(invalid(`entry is longer than declared: ${label(name)}`)); return; }
            hash.update(chunk);
            if (onProgress) onProgress(count);
            done(null, chunk);
          },
        });
        await pipeline(input, meter, output, signal ? { signal } : {});
        const digest = hash.digest("hex");
        if (count !== record.uncompressedSize) throw invalid(`entry is shorter than declared: ${label(name)}`);
        if (sha256 !== undefined && digest !== sha256) throw invalid(`checksum mismatch: ${label(name)}`);
        return { size: count, sha256: digest };
      } catch (error) {
        input?.destroy();
        if (output) {
          output.destroy();
          if (!output.closed) await new Promise((resolve) => { output.once("close", resolve); setTimeout(resolve, 5000).unref?.(); });
          if (created) await rm(destination, { force: true }).catch(() => {});
        }
        throw readError(error, signal);
      }
    };

    return { file, fileSize, entries, readBuffer, extractTo, close };
  } catch (error) {
    await close();
    throw readError(error);
  }
}
