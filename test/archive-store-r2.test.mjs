import assert from "node:assert/strict";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { buildArchiveInventory, createFileHashCache, hashArchiveFile, validateArchive, validateArchiveSnapshot } from "../scripts/archive-store.mjs";
import { importDataFolder } from "../scripts/data-import.mjs";
import { readInstallationId } from "../scripts/cloudflare-r2-installation.mjs";
import { seedArchive, seedPopulated, tempDir } from "./helpers/r2-archive-fixture.mjs";

function countingHash() {
  const reads = [];
  return { reads, hashFile: async (file) => { reads.push(path.basename(file)); return hashArchiveFile(file); } };
}

test("the hash cache skips every unchanged file and rehashes a same-size edit with a new mtime", async (t) => {
  const root = await tempDir(t);
  await seedPopulated(root, { count: 3, decoys: true });
  const cacheFile = path.join(root, ".cloudflare-r2", "hash-cache.json");
  const plain = await buildArchiveInventory(root);

  const first = countingHash();
  const cache = await createFileHashCache({ file: cacheFile }).load();
  const withCache = await buildArchiveInventory(root, { hashCache: cache, hashFile: first.hashFile });
  await cache.flush();
  assert.equal(JSON.stringify(withCache), JSON.stringify(plain), "identical inventory with and without the cache");
  assert.equal(first.reads.length, plain.files.length);

  const second = countingHash();
  const reloaded = await createFileHashCache({ file: cacheFile }).load();
  const again = await buildArchiveInventory(root, { hashCache: reloaded, hashFile: second.hashFile });
  assert.deepEqual(second.reads, [], "an unchanged archive opens no file");
  assert.equal(JSON.stringify(again), JSON.stringify(plain));

  // Same size, different bytes and mtime: recomputed.
  const target = path.join(root, "imported", "a-1.png");
  const original = await readFile(target);
  const edited = Buffer.from(original);
  edited[0] = edited[0] === 0x41 ? 0x42 : 0x41;
  await writeFile(target, edited);
  const later = new Date(Date.now() + 5_000);
  await utimes(target, later, later);
  const third = countingHash();
  const changed = await buildArchiveInventory(root, { hashCache: reloaded, hashFile: third.hashFile });
  assert.deepEqual(third.reads, ["a-1.png"]);
  assert.deepEqual(changed, await buildArchiveInventory(root));
});

test("a corrupt hash cache is ignored and rebuilt", async (t) => {
  const root = await tempDir(t);
  await seedPopulated(root, { count: 1 });
  const cacheFile = path.join(root, ".cloudflare-r2", "hash-cache.json");
  await mkdir(path.dirname(cacheFile), { recursive: true });
  await writeFile(cacheFile, "{ not json");
  const cache = await createFileHashCache({ file: cacheFile }).load();
  assert.equal(cache.size, 0);
  const inventory = await buildArchiveInventory(root, { hashCache: cache });
  await cache.flush();
  assert.equal(JSON.parse(await readFile(cacheFile, "utf8")).version, 1);
  assert.deepEqual(inventory, await buildArchiveInventory(root));
});

test("validateArchiveSnapshot checks staged catalogs against an inventory without reading media", async (t) => {
  const root = await tempDir(t);
  await seedPopulated(root, { count: 2 });
  const inventory = await buildArchiveInventory(root);
  assert.deepEqual((await validateArchiveSnapshot({ catalogDir: root, inventory })).valid, true);

  // A catalog that references a media absent from the inventory.
  const withoutImage = { ...inventory, files: inventory.files.filter((file) => file.path !== "imported/a-0.png") };
  const missing = await validateArchiveSnapshot({ catalogDir: root, inventory: withoutImage });
  assert.equal(missing.valid, false);
  assert.ok(missing.errors.some((error) => error.includes("imported/a-0.png")));

  // A staged catalog whose bytes differ from the inventory.
  const staged = await tempDir(t);
  await mkdir(staged, { recursive: true });
  for (const file of inventory.files.filter((entry) => !entry.path.includes("/"))) await writeFile(path.join(staged, file.path), await readFile(path.join(root, file.path)));
  await writeFile(path.join(staged, "outfits.json"), "[ ]\n");
  assert.equal((await validateArchiveSnapshot({ catalogDir: staged, inventory })).valid, false);

  // Disallowed and unsorted paths.
  const decoy = { ...inventory, files: [...inventory.files, { path: ".env", size: 1, sha256: "0".repeat(64) }] };
  assert.equal((await validateArchiveSnapshot({ catalogDir: root, inventory: decoy })).valid, false);
  const unsorted = { ...inventory, files: [...inventory.files].reverse() };
  assert.equal((await validateArchiveSnapshot({ catalogDir: root, inventory: unsorted })).valid, false);
});

test("validateArchiveSnapshot agrees with validateArchive on external and missing references", async (t) => {
  const cases = [
    [{ id: "external", original: "https://example.com/photo.jpg" }, true],
    [{ id: "original", sourceOriginal: { path: "originals/missing.png" } }, false],
    [{ id: "image", image: "imported/missing.png" }, false],
  ];
  for (const [item, expected] of cases) {
    const root = await tempDir(t);
    await seedArchive(root, { items: [item] });
    const inventory = await buildArchiveInventory(root);
    const full = await validateArchive(root, inventory);
    const snapshot = await validateArchiveSnapshot({ catalogDir: root, inventory });
    assert.equal(full.valid, expected, item.id);
    assert.equal(snapshot.valid, expected, item.id);
    assert.deepEqual(snapshot.historicalMissing, full.historicalMissing);
  }
});

test("installation.json is created once and never archived or imported", async (t) => {
  const root = await tempDir(t);
  await seedPopulated(root, { count: 1 });
  const [a, b] = await Promise.all([readInstallationId(root, { hostname: "Studio-PC.local" }), readInstallationId(root)]);
  assert.equal(a.installationId, b.installationId);
  assert.equal(a.label, "Studio-PC");
  const inventory = await buildArchiveInventory(root);
  assert.ok(inventory.files.every((file) => !file.path.includes("installation")));
  const target = path.join(await tempDir(t), "imported-copy");
  const summary = await importDataFolder({ from: root, to: target });
  assert.ok(summary);
  const copied = await buildArchiveInventory(target);
  assert.ok(copied.files.every((file) => !file.path.includes(".cloudflare-r2")));
  await assert.rejects(readFile(path.join(target, ".cloudflare-r2", "installation.json")), { code: "ENOENT" });
});
