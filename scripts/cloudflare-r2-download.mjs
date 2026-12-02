import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { R2RequestError } from "./cloudflare-r2-client.mjs";
import { objectKey } from "./cloudflare-r2-layout.mjs";

/**
 * Downloads every file of a manifest into `targetDir/<path>`, verified with
 * size and SHA-256 while streaming. Resumable:
 * - a final file already present with the right size and hash is skipped;
 * - a `<file>.part` is continued with an HTTP Range request (its bytes are
 *   hashed first), so an interruption never re-downloads verified bytes;
 * - files sharing a hash are downloaded once and copied.
 * A missing object, a wrong size or a wrong hash is an error (never an
 * empty file). `tracker` (cloudflare-r2-progress) gets `direction: "download"`.
 */
export async function downloadManifestFiles({ client, prefix, manifest, targetDir, tracker, signal, concurrency = 4, onFileVerified } = {}) {
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const pending = [];
  let skipped = 0;
  const verifiedByHash = new Map();
  for (const entry of manifest.files) {
    const file = path.join(targetDir, ...entry.path.split("/"));
    if (await verifiedFile(file, entry)) { skipped += 1; verifiedByHash.set(entry.sha256, file); continue; }
    pending.push({ entry, file });
  }
  tracker?.begin({ direction: "download", files: pending.length, bytes: pending.reduce((sum, item) => sum + item.entry.size, 0), skippedFiles: skipped });
  let index = 0;
  let failure = null;
  async function runner() {
    while (index < pending.length && !failure) {
      if (signal?.aborted) { failure ||= signal.reason || new Error("aborted"); return; }
      const item = pending[index++];
      try {
        const copy = verifiedByHash.get(item.entry.sha256);
        if (copy) {
          await mkdir(path.dirname(item.file), { recursive: true, mode: 0o700 });
          await copyFile(copy, item.file);
          if (!(await verifiedFile(item.file, item.entry))) throw Object.assign(new Error("copy mismatch"), { code: "archive_invalid" });
        } else {
          await downloadOne({ client, prefix, entry: item.entry, file: item.file, signal, onBytes: (sent) => tracker?.progress(item.entry.path, sent) });
          verifiedByHash.set(item.entry.sha256, item.file);
        }
        tracker?.fileDone(item.entry.path, item.entry.size);
        await onFileVerified?.(item.entry);
      } catch (error) { failure ||= error; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, pending.length)) }, runner));
  if (failure) throw failure;
  return { downloaded: pending.length, skipped };
}

async function verifiedFile(file, entry) {
  const info = await lstat(file).catch(() => null);
  if (!info?.isFile() || info.size !== entry.size) return false;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex") === entry.sha256;
}

async function downloadOne({ client, prefix, entry, file, signal, onBytes }) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const part = `${file}.part`;
  const hash = createHash("sha256");
  let offset = 0;
  const existing = await stat(part).catch(() => null);
  if (existing?.isFile() && existing.size > 0 && existing.size < entry.size) {
    for await (const chunk of createReadStream(part)) hash.update(chunk);
    offset = existing.size;
  } else if (existing) await rm(part, { force: true });
  onBytes?.(offset);
  const object = await client.getObjectStream(objectKey(prefix, entry.sha256), { range: offset ? { start: offset } : undefined, signal });
  if (!object) throw Object.assign(new Error("R2 object missing"), { code: "r2_layout_invalid" });
  if (offset && !object.contentRange) {
    // The server ignored the range: start over.
    object.body.destroy?.();
    await rm(part, { force: true });
    return downloadOne({ client, prefix, entry, file, signal, onBytes });
  }
  let received = offset;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      received += chunk.length;
      if (received > entry.size) return callback(Object.assign(new Error("R2 object larger than the manifest"), { code: "r2_layout_invalid" }));
      onBytes?.(received);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(object.body, counter, createWriteStream(part, { flags: offset ? "a" : "w", mode: 0o600 }), { signal });
  } catch (error) {
    if (error?.code === "r2_layout_invalid") { await rm(part, { force: true }); throw error; }
    if (signal?.aborted) throw error;
    throw error instanceof R2RequestError ? error : new R2RequestError({ operation: "get", network: true });
  }
  if (received !== entry.size || hash.digest("hex") !== entry.sha256) {
    await rm(part, { force: true });
    throw Object.assign(new Error("R2 object does not match the manifest"), { code: "r2_layout_invalid" });
  }
  await rename(part, file);
}
