import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** A temporary directory removed after the test. */
export async function tempDir(t, prefix = "wardrobe-r2-test-") {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return directory;
}

const MIGRATED = ["itemEdits", "deletedIds", "colorProfile", "declutterKeptIds", "dismissedNudges", "modelTier", "onboardingDismissed", "wornToday"];

/**
 * Writes a small valid archive: every catalog, `images` media files under
 * `imported/` referenced by library records, and optional decoys that must
 * never be archived. Returns the catalogs written.
 */
export async function seedArchive(directory, { items = [], generation = 1, images = {}, decoys = false } = {}) {
  await mkdir(directory, { recursive: true });
  const library = items.map((item) => (typeof item === "string" ? { id: item } : item));
  const catalogs = {
    "library.json": library,
    "outfits.json": [],
    "inspo.json": [],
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
  for (const [name, value] of Object.entries(catalogs)) await writeFile(path.join(directory, name), `${JSON.stringify(value)}\n`);
  for (const [relative, bytes] of Object.entries(images)) {
    const file = path.join(directory, ...relative.split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  if (decoys) {
    await writeFile(path.join(directory, ".env"), "CLOUDFLARE_R2_SECRET_ACCESS_KEY=decoy\n");
    for (const dir of [".google-drive", ".cloudflare-r2", "jobs"]) {
      await mkdir(path.join(directory, dir), { recursive: true });
      await writeFile(path.join(directory, dir, "decoy.png"), "decoy");
    }
    await mkdir(path.join(directory, "imported"), { recursive: true });
    await writeFile(path.join(directory, "imported", "upload.tmp"), "decoy");
    await writeFile(path.join(directory, "imported", ".hidden.png"), "decoy");
  }
  return catalogs;
}

/** A populated archive: `count` library items, each with its own image. */
export async function seedPopulated(directory, { count = 2, tag = "a", generation = 1, decoys = false } = {}) {
  const items = [];
  const images = {};
  for (let index = 0; index < count; index += 1) {
    const relative = `imported/${tag}-${index}.png`;
    items.push({ id: `${tag}-${index}`, image: relative });
    images[relative] = Buffer.from(`image ${tag} ${index} ${"x".repeat(index * 10)}`);
  }
  await seedArchive(directory, { items, images, generation, decoys });
  return { items, images };
}
