import { randomUUID } from "node:crypto";
import { lstat, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { readCloudflareR2Config } from "../shared/cloudflare-r2-config.mjs";
import { buildArchiveInventory, validateArchive } from "./archive-store.mjs";
import { createR2Client } from "./cloudflare-r2-client.mjs";
import { downloadManifestFiles } from "./cloudflare-r2-download.mjs";
import { headKey, MAX_HEAD_BYTES, MAX_MANIFEST_BYTES, validateHead, validateManifest } from "./cloudflare-r2-layout.mjs";
import { r2SyncSafeError } from "./cloudflare-r2-sync.mjs";
import { parseEnvContent } from "./env-file.mjs";

/**
 * `node scripts/server.mjs r2-export --to <dir>`: downloads the current
 * Cloudflare R2 snapshot into a portable, verified data folder (the format
 * `import-data` accepts). Reads CLOUDFLARE_R2_* from the environment, then
 * from `<root>/.env`. Exit codes: 0 ok, 1 failure, 2 usage/configuration,
 * 3 destination exists and is not empty. Prints a JSON summary.
 */
export const R2_EXPORT_EXIT = Object.freeze({ ok: 0, failed: 1, invalid: 2, targetPopulated: 3 });

export const R2_EXPORT_HELP = `Usage: node scripts/server.mjs r2-export --to <dir> [--root <dir>]

Downloads the current Cloudflare R2 backup into <dir>, a data folder that
"import-data" accepts. <dir> must not exist or be empty. The R2 settings come
from the environment or <root>/.env (CLOUDFLARE_R2_*).
`;

class ExportError extends Error {
  constructor(code, exitCode, message) { super(message || code); this.code = code; this.exitCode = exitCode; }
}

async function settingsFor(root, env) {
  let file = {};
  try { file = parseEnvContent(await readFile(path.join(root, ".env"), "utf8")); } catch { file = {}; }
  return (name) => env[name] || file[name] || "";
}

export async function exportR2Snapshot({ to, root = process.cwd(), env = process.env, clientFactory } = {}) {
  if (!to) throw new ExportError("invalid_request", R2_EXPORT_EXIT.invalid, "--to is required");
  const target = path.resolve(to);
  const info = await lstat(target).catch(() => null);
  if (info && (!info.isDirectory() || (await readdir(target)).length)) throw new ExportError("target_populated", R2_EXPORT_EXIT.targetPopulated, `${target} exists and is not empty`);
  const config = readCloudflareR2Config(await settingsFor(path.resolve(root), env));
  if (!config.configured) throw new ExportError(config.state === "configuration_invalid" ? "configuration_invalid" : "configuration_incomplete", R2_EXPORT_EXIT.invalid, "Cloudflare R2 is not configured");
  const client = (clientFactory || ((cfg) => createR2Client({ endpoint: cfg.endpoint, bucket: cfg.values.bucket, ...cfg.credentials })))(config);
  const staging = `${target}.r2-export-${randomUUID()}`;
  try {
    const headObject = await client.getJson(headKey(config.keyPrefix), { maxBytes: MAX_HEAD_BYTES });
    if (!headObject) throw new ExportError("r2_empty", R2_EXPORT_EXIT.failed, "The bucket has no Wardrobe backup");
    const head = validateHead(headObject.value, { prefix: config.keyPrefix });
    const manifestObject = await client.getJson(head.manifestKey, { maxBytes: MAX_MANIFEST_BYTES });
    if (!manifestObject) throw new ExportError("r2_layout_invalid", R2_EXPORT_EXIT.failed, "The snapshot manifest is missing");
    const manifest = validateManifest(manifestObject.value);
    await downloadManifestFiles({ client, prefix: config.keyPrefix, manifest, targetDir: staging });
    const inventory = await buildArchiveInventory(staging);
    if (JSON.stringify(inventory.files) !== JSON.stringify(manifest.files) || !(await validateArchive(staging, inventory)).valid) {
      throw new ExportError("archive_invalid", R2_EXPORT_EXIT.failed, "The downloaded snapshot is not a valid archive");
    }
    if (info) await rm(target, { recursive: true, force: true });
    await rename(staging, target);
    return { ok: true, to: target, snapshotId: head.snapshotId, publishedAt: head.publishedAt, files: manifest.files.length, bytes: head.totalBytes };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    if (error instanceof ExportError) throw error;
    const safe = r2SyncSafeError(error);
    throw new ExportError(safe.code, R2_EXPORT_EXIT.failed, safe.message);
  } finally { client.destroy?.(); }
}

export async function runR2ExportCli(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, clientFactory } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, strict: true, allowPositionals: false, options: { to: { type: "string" }, root: { type: "string" }, help: { type: "boolean", short: "h" } } });
  } catch (error) {
    stderr.write(`${error.message}\n\n${R2_EXPORT_HELP}`);
    return R2_EXPORT_EXIT.invalid;
  }
  if (parsed.values.help) { stdout.write(R2_EXPORT_HELP); return R2_EXPORT_EXIT.ok; }
  try {
    const summary = await exportR2Snapshot({ to: parsed.values.to, root: parsed.values.root || process.cwd(), env, clientFactory });
    stdout.write(`${JSON.stringify(summary)}\n`);
    return R2_EXPORT_EXIT.ok;
  } catch (error) {
    const code = error instanceof ExportError ? error.code : "failed";
    stdout.write(`${JSON.stringify({ ok: false, error: { code, message: error.message } })}\n`);
    return error instanceof ExportError ? error.exitCode : R2_EXPORT_EXIT.failed;
  }
}
