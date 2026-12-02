/**
 * Helpers for the web import of a local backup (Feature 06): a backup zip
 * made from the shared fixture archive, a manager wired to a test data
 * folder, and small waits.
 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { buildArchiveInventory } from "../../scripts/archive-store.mjs";
import { exportBackupToFile } from "../../scripts/local-backup-export.mjs";
import { createLocalBackupImportManager } from "../../scripts/local-backup-restore.mjs";
import { seedBackupArchive, tempDir } from "./local-backup-fixture.mjs";

/** Catalogs the swap rewrites (generation bump): compared apart from the content. */
export const CONTROL_CATALOGS = new Set(["archive-metadata.json", "browser-state.json"]);

/** `path → { size, sha256 }` of an archive, without the two control catalogs. */
export async function contentMap(dataDir) {
  const inventory = await buildArchiveInventory(dataDir);
  return new Map(inventory.files.filter((file) => !CONTROL_CATALOGS.has(file.path)).map((file) => [file.path, { size: file.size, sha256: file.sha256 }]));
}

/** A backup zip of the fixture archive: `{ zip, size, sourceDir }`. */
export async function makeBackupZip(t, { settings = null, generation = 3 } = {}) {
  const base = await tempDir(t, "wardrobe-local-import-src-");
  const sourceDir = path.join(base, "data");
  await seedBackupArchive(sourceDir, { generation, decoys: true });
  const zip = path.join(base, "backup.zip");
  await exportBackupToFile({ dataDir: sourceDir, to: zip, settings });
  return { zip, size: (await stat(zip)).size, sourceDir };
}

export function makeManager(t, dataDir, options = {}) {
  const manager = createLocalBackupImportManager({ dataDir, root: path.dirname(dataDir), env: {}, log: () => {}, ...options });
  t.after(() => manager.stop());
  return manager;
}

export async function upload(manager, { zip, size }) {
  return manager.receiveUpload(createReadStream(zip), { contentLength: size });
}

/** Polls `manager.status()` until its stage is one of `stages`. */
export async function waitStage(manager, stages, { timeoutMs = 30_000 } = {}) {
  const started = Date.now();
  for (;;) {
    const status = await manager.status();
    if (status && stages.includes(status.stage)) return status;
    if (Date.now() - started > timeoutMs) throw new Error(`stage did not reach ${stages.join("/")}: ${JSON.stringify(status)}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** Uploads and waits for the preview (stage `ready`). */
export async function uploadReady(manager, backup) {
  await upload(manager, backup);
  return waitStage(manager, ["ready", "failed"]);
}

/** Entries of `.local-backup/import/` (empty when missing). */
export async function importFolder(dataDir) {
  try { return (await readdir(path.join(dataDir, ".local-backup", "import"))).sort(); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}
