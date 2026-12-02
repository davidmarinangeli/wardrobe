import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * The identity of this Wardrobe installation for Cloudflare R2: which
 * installation last wrote the bucket pointer (one writer per destination).
 *
 * `<dataDir>/.cloudflare-r2/installation.json` (mode 0600). The file is
 * private control state, never part of the archive, so a restore onto
 * another computer does not clone the identity. `label` is a shortened host
 * name shown to other computers on a conflict; it is not a secret.
 */
const FILE = "installation.json";

export function installationLabel(hostname = os.hostname()) {
  const short = String(hostname || "").split(".")[0].replace(/[^\p{L}\p{N} _-]/gu, "").trim().slice(0, 40);
  return short || "Wardrobe";
}

function valid(record) {
  return Boolean(record) && typeof record === "object" && !Array.isArray(record)
    && typeof record.installationId === "string" && /^[0-9a-f-]{36}$/i.test(record.installationId)
    && typeof record.label === "string" && record.label.length > 0 && record.label.length <= 64
    && typeof record.createdAt === "string";
}

async function readRecord(file) {
  const info = await lstat(file).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
  if (!info) return null;
  if (info.isSymbolicLink() || !info.isFile() || info.size > 4096) throw Object.assign(new Error("Invalid R2 installation record"), { code: "sync_state_invalid" });
  const record = JSON.parse(await readFile(file, "utf8"));
  if (!valid(record)) throw Object.assign(new Error("Invalid R2 installation record"), { code: "sync_state_invalid" });
  return record;
}

/** Reads (or creates once, race-free) `{ installationId, label, createdAt }`. */
export async function readInstallationId(dataDir, { hostname, now = Date.now } = {}) {
  const directory = path.join(path.resolve(dataDir), ".cloudflare-r2");
  const file = path.join(directory, FILE);
  const existing = await readRecord(file);
  if (existing) return existing;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const dirInfo = await lstat(directory);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw Object.assign(new Error("Invalid R2 private directory"), { code: "sync_state_invalid" });
  const record = { installationId: randomUUID(), label: installationLabel(hostname), createdAt: new Date(now()).toISOString() };
  let handle;
  try { handle = await open(file, "wx", 0o600); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    return readRecord(file);
  }
  try { await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`); await handle.sync(); }
  finally { await handle.close(); }
  return record;
}
