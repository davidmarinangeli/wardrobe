/**
 * Test fixtures for the local backup features: a small but complete archive
 * (every catalog, media in several roots, both reference photos, a captured
 * original) plus decoy files that must never enter a backup, sentinel
 * settings, and helpers to read a backup zip back.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { openBackupZip } from "../../scripts/local-backup-zip.mjs";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A temporary directory removed after the test. */
export async function tempDir(t, prefix = "wardrobe-local-backup-") {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return directory;
}

const MIGRATED = ["itemEdits", "deletedIds", "colorProfile", "declutterKeptIds", "dismissedNudges", "modelTier", "onboardingDismissed", "wornToday"];

function bytesFor(label, size = 64) {
  const seed = Buffer.from(`${label}:`);
  const out = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) out[index] = seed[index % seed.length] ^ (index & 0xff);
  return out;
}

/** Paths of the decoys `seedBackupArchive({ decoys: true })` writes (relative to the data folder). */
export const DECOY_PATHS = Object.freeze([
  ".env",
  ".google-drive/token.json",
  ".cloudflare-r2/sync-state.json",
  ".local-backup/import/decoy.png",
  "jobs/x/job.json",
  "jobs/x/photo.png",
  "imported/.tmp-file",
  "imported/upload.tmp",
  "imported/.hidden.png",
  "notes.txt",
]);

/**
 * Writes a valid archive into `dataDir` and returns
 * `{ media: { path: Buffer }, catalogs: { name: value }, originalPath }`.
 * Media live under `imported/` (also in a subfolder), `outfit-images/`,
 * `inspo-assets/`, `originals/` and as both canonical reference photos; one
 * extra image is not referenced by any catalog. With `decoys` (default) the
 * files of `DECOY_PATHS` are written too; `.env` holds `decoySecret`.
 */
export async function seedBackupArchive(dataDir, { generation = 3, decoys = true, decoySecret = "decoy-secret-value-0000" } = {}) {
  await mkdir(dataDir, { recursive: true });
  const original = bytesFor("original photo", 300);
  const originalPath = `originals/${sha256(original)}.png`;
  const media = {
    "imported/a.png": bytesFor("item a", 120),
    "imported/sub/b.jpg": bytesFor("item b", 2048),
    "imported/empty.png": Buffer.alloc(0),
    "imported/unreferenced.webp": bytesFor("unreferenced", 50),
    "outfit-images/look-1.png": bytesFor("look 1", 700),
    "inspo-assets/inspo-1.webp": bytesFor("inspo 1", 90),
    [originalPath]: original,
    "model-reference.png": bytesFor("model reference", 400),
    "model-reference-face.png": bytesFor("face reference", 200),
  };
  const catalogs = {
    "library.json": [
      { id: "item-a", name: "Shirt", image: "imported/a.png", sourceOriginal: { path: originalPath } },
      { id: "item-b", name: "Trousers", image: "imported/sub/b.jpg", thumbnail: "imported/empty.png" },
    ],
    "outfits.json": [{ id: "look-1", name: "Look", image: "outfit-images/look-1.png", itemIds: ["item-a", "item-b"] }],
    "inspo.json": [{ id: "inspo-1", image: "inspo-assets/inspo-1.webp" }],
    "wishlist.json": [],
    "cheat-sheets.json": [],
    "preferences.json": { version: 1, signals: [] },
    "color-profile.json": null,
    "browser-state.json": {
      version: 1, archiveGeneration: generation, revision: 1, migrationSealed: true, migratedFields: MIGRATED,
      declutterKeptIds: [], dismissedNudges: [], modelTier: "standard", onboardingDismissed: false, wornToday: { day: "", ids: [] },
    },
    "archive-metadata.json": { schemaVersion: 1, archiveGeneration: generation, referenceSources: {} },
    "ai-mode.json": { mode: "prod" },
  };
  for (const [name, value] of Object.entries(catalogs)) await writeFile(path.join(dataDir, name), `${JSON.stringify(value, null, 2)}\n`);
  for (const [relative, bytes] of Object.entries(media)) {
    const file = path.join(dataDir, ...relative.split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  if (decoys) {
    for (const relative of DECOY_PATHS) {
      const file = path.join(dataDir, ...relative.split("/"));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, relative === ".env" ? `OPENAI_API_KEY=${decoySecret}\n` : `decoy ${relative}`);
    }
  }
  return { media, catalogs, originalPath };
}

/**
 * Sentinel settings: every value is unique and searchable in outputs. The
 * `secrets` values must never appear outside the encrypted envelope.
 */
export function sentinelSettings() {
  return {
    config: {
      AI_PROVIDER: "openai",
      OPENAI_IMAGE_MODEL: "gpt-image-sentinel-model",
      CLOUDFLARE_R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      CLOUDFLARE_R2_BUCKET: "sentinel-bucket",
      GOOGLE_DRIVE_FOLDER_ID: "SentinelFolder_123",
    },
    secrets: {
      OPENAI_API_KEY: "sk-SENTINEL-openai-7f3a9c",
      CLOUDFLARE_R2_ACCESS_KEY_ID: "SENTINELaccesskey0001",
      CLOUDFLARE_R2_SECRET_ACCESS_KEY: "SENTINELsecretaccesskey0000000000000000000002",
      GOOGLE_DRIVE_CLIENT_SECRET: "GOCSPX-SENTINEL-drive-secret",
    },
    passphrase: "correct horse battery staple",
  };
}

/** Every entry of a backup zip as `name → Buffer` (in central directory order). */
export async function readBackupEntries(file) {
  const zip = await openBackupZip(file);
  try {
    const out = new Map();
    for (const [name, info] of zip.entries) out.set(name, await zip.readBuffer(name, { maxBytes: Math.max(info.size, 1) }));
    return out;
  } finally {
    await zip.close();
  }
}

/** Extracts the `data/` entries of a backup zip into `directory` (a portable data folder). */
export async function extractBackupData(file, directory) {
  const zip = await openBackupZip(file);
  try {
    for (const name of zip.entries.keys()) {
      if (!name.startsWith("data/")) continue;
      await zip.extractTo(name, path.join(directory, ...name.slice("data/".length).split("/")));
    }
  } finally {
    await zip.close();
  }
}

/** A writable stream that keeps everything written to it (`text()`). */
export function textSink() {
  const chunks = [];
  const stream = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  stream.text = () => Buffer.concat(chunks).toString("utf8");
  return stream;
}
