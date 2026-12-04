import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, link as fsLink, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { onArchiveWritten, withArchiveWriteLease } from "../scripts/archive-coordinator.mjs";
import { buildArchiveInventory, validateArchive } from "../scripts/archive-store.mjs";
import { hasGoogleDrivePrivatePathComponent, hasPrivateControlPathComponent } from "../scripts/google-drive-private-path.mjs";
import {
  captureExport, cleanStaleExports, collectPortableSettings, exportBackupToFile, runExportDataCli, streamExport,
} from "../scripts/local-backup-export.mjs";
import { CONFIG_ENTRY, LocalBackupError, MANIFEST_ENTRY, parseManifest, SECRETS_ENTRY } from "../scripts/local-backup-format.mjs";
import { decryptSecrets, secretsAad } from "../scripts/local-backup-secrets.mjs";
import {
  DECOY_PATHS, extractBackupData, readBackupEntries, seedBackupArchive, sentinelSettings, sha256, tempDir, textSink,
} from "./helpers/local-backup-fixture.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function rejectsWith(promise, code) {
  let caught = null;
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof LocalBackupError, `expected LocalBackupError, got ${error?.stack || error}`);
    assert.equal(error.code, code);
    caught = error;
    return true;
  });
  return caught;
}

async function exportFolderEntries(dataDir) {
  try { return await readdir(path.join(dataDir, ".local-backup", "export")); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

async function inventoryMap(dataDir) {
  const inventory = await buildArchiveInventory(dataDir);
  return new Map(inventory.files.map((file) => [file.path, { size: file.size, sha256: file.sha256 }]));
}

function manifestMap(manifest) {
  return new Map(manifest.archive.inventory.files.map((file) => [file.path, { size: file.size, sha256: file.sha256 }]));
}

async function runCli(argv, { env = {}, stdin = Readable.from([]), cwd, ...rest } = {}) {
  const stdout = textSink();
  const stderr = textSink();
  const code = await runExportDataCli(argv, { stdin, stdout, stderr, env, cwd, ...rest });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

function errorOf(stderr) {
  const lines = stderr.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return lines.find((line) => line.error)?.error;
}

/** Captures console.* while `task` runs. */
async function withConsoleCapture(task) {
  const lines = [];
  const original = {};
  for (const method of ["log", "info", "warn", "error", "debug"]) {
    original[method] = console[method];
    console[method] = (...args) => { lines.push(args.map(String).join(" ")); };
  }
  try { return { result: await task(), lines }; }
  finally { Object.assign(console, original); }
}

test("export to a file: only the inventory under data/ plus the manifest, byte for byte, and a valid extracted archive", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  const { media } = await seedBackupArchive(dataDir);
  const to = path.join(dir, "out", "backup.zip");
  await mkdir(path.dirname(to));

  const summary = await exportBackupToFile({ dataDir, to, appVersion: "1.2.3", now: () => new Date("2026-12-02T10:15:00.000Z") });
  const expected = await inventoryMap(dataDir);
  assert.equal(summary.ok, true);
  assert.equal(summary.to, to);
  assert.equal(summary.files, expected.size);
  assert.equal(summary.bytes, [...expected.values()].reduce((total, file) => total + file.size, 0));
  assert.equal(summary.settings, null);
  assert.deepEqual(summary.warnings, []);
  assert.equal(summary.zipBytes, (await stat(to)).size, "the predicted zip size is the real one");

  const entries = await readBackupEntries(to);
  const names = [...entries.keys()];
  assert.equal(names.at(-1), MANIFEST_ENTRY, "the manifest is the last entry");
  assert.deepEqual(new Set(names), new Set([...[...expected.keys()].map((name) => `data/${name}`), MANIFEST_ENTRY]));
  for (const decoy of DECOY_PATHS) assert.ok(!entries.has(`data/${decoy}`), `decoy ${decoy} must not be exported`);
  for (const [relative, bytes] of Object.entries(media)) assert.ok(entries.get(`data/${relative}`).equals(bytes), relative);
  for (const name of ["library.json", "archive-metadata.json"]) assert.ok(entries.get(`data/${name}`).equals(await readFile(path.join(dataDir, name))));

  const manifest = parseManifest(entries.get(MANIFEST_ENTRY));
  assert.equal(manifest.backupId, summary.backupId);
  assert.equal(manifest.createdAt, "2026-12-02T10:15:00.000Z");
  assert.deepEqual(manifest.app, { version: "1.2.3", source: "cli" });
  assert.equal(manifest.archive.archiveGeneration, 3);
  assert.equal(manifest.settings, null);
  assert.deepEqual(manifestMap(manifest), expected, "manifest hashes are the real ones");

  const extracted = path.join(dir, "extracted");
  await extractBackupData(to, extracted);
  const inventory = await buildArchiveInventory(extracted);
  const validation = await validateArchive(extracted, inventory);
  assert.deepEqual(validation.errors, []);
  assert.equal(validation.valid, true);
  assert.deepEqual(await inventoryMap(extracted), expected);

  assert.deepEqual(await exportFolderEntries(dataDir), [], "no export folder is left behind");
  assert.deepEqual(await readdir(path.dirname(to)), ["backup.zip"], "no .part file is left behind");
});

test("zipBytes is exact with settings and secrets; the envelope decrypts and no secret leaves it", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir);
  const sentinel = sentinelSettings();
  const to = path.join(dir, "backup.zip");
  const { result: summary, lines } = await withConsoleCapture(() => exportBackupToFile({ dataDir, to, settings: sentinel }));
  assert.deepEqual(lines, [], "nothing is logged");
  assert.equal(summary.zipBytes, (await stat(to)).size);
  assert.deepEqual(summary.settings, { config: Object.keys(sentinel.config).sort(), secrets: Object.keys(sentinel.secrets).sort() });

  const entries = await readBackupEntries(to);
  assert.deepEqual([...entries.keys()].slice(-3), [CONFIG_ENTRY, SECRETS_ENTRY, MANIFEST_ENTRY]);
  const manifest = parseManifest(entries.get(MANIFEST_ENTRY));
  const configBytes = entries.get(CONFIG_ENTRY);
  assert.equal(manifest.settings.config.sha256, sha256(configBytes));
  assert.equal(manifest.settings.secrets.sha256, sha256(entries.get(SECRETS_ENTRY)));
  assert.deepEqual(manifest.settings.secrets.names, Object.keys(sentinel.secrets).sort());
  const config = JSON.parse(configBytes.toString("utf8"));
  assert.deepEqual(config, { format: "wardrobe-backup-config", version: 1, values: Object.fromEntries(Object.entries(sentinel.config).sort()) });
  const values = await decryptSecrets({
    envelope: JSON.parse(entries.get(SECRETS_ENTRY).toString("utf8")),
    passphrase: sentinel.passphrase,
    aad: secretsAad({ backupId: manifest.backupId, configSha256: manifest.settings.config.sha256 }),
  });
  assert.deepEqual(values, Object.fromEntries(Object.entries(sentinel.secrets).sort()));

  const zip = await readFile(to);
  for (const value of [...Object.values(sentinel.secrets), sentinel.passphrase]) {
    assert.equal(zip.includes(Buffer.from(value)), false, "a secret or the passphrase is in clear in the zip");
    assert.equal(JSON.stringify(summary).includes(value), false);
  }
});

test("hard-link capture: a media file deleted after the capture is still exported", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  const { media } = await seedBackupArchive(dataDir);
  const capture = await captureExport({ dataDir });
  try {
    assert.equal(capture.mode, "hardlink");
    const owners = await exportFolderEntries(dataDir);
    assert.deepEqual(owners, [capture.exportId]);
    await rm(path.join(dataDir, "imported", "sub", "b.jpg"));
    // Writers replace files with a temporary file and a rename (a new inode).
    await writeFile(path.join(dataDir, "imported", "a.png.next"), "replaced by another file");
    await rename(path.join(dataDir, "imported", "a.png.next"), path.join(dataDir, "imported", "a.png"));
    const to = path.join(dir, "after-delete.zip");
    const result = await streamExport(capture, to);
    assert.equal(result.bytes, capture.zipBytes);
    const entries = await readBackupEntries(to);
    assert.ok(entries.get("data/imported/sub/b.jpg").equals(media["imported/sub/b.jpg"]));
    assert.ok(entries.get("data/imported/a.png").equals(media["imported/a.png"]), "the replaced file keeps its captured bytes");
    assert.deepEqual(manifestMap(result.manifest).get("imported/sub/b.jpg"), { size: media["imported/sub/b.jpg"].length, sha256: sha256(media["imported/sub/b.jpg"]) });
  } finally {
    await capture.release();
    await capture.release();
  }
  assert.deepEqual(await exportFolderEntries(dataDir), []);
});

test("live fallback: no links on the volume, a valid export, and archive_changed when a file changes while streaming", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  const { media } = await seedBackupArchive(dataDir);
  let linkCalls = 0;
  const noLinks = async () => { linkCalls += 1; throw Object.assign(new Error("cross-device link"), { code: "EXDEV" }); };

  const capture = await captureExport({ dataDir, link: noLinks });
  try {
    assert.equal(capture.mode, "live");
    assert.equal(linkCalls, 1, "the first failing link switches the whole capture to live mode");
    const to = path.join(dir, "live.zip");
    const result = await streamExport(capture, to);
    assert.equal(result.bytes, capture.zipBytes);
    const entries = await readBackupEntries(to);
    for (const [relative, bytes] of Object.entries(media)) assert.ok(entries.get(`data/${relative}`).equals(bytes), relative);
  } finally { await capture.release(); }

  // A file changed after the capture: the live stream refuses it.
  const changed = await captureExport({ dataDir, link: noLinks });
  try {
    await appendFile(path.join(dataDir, "imported", "sub", "b.jpg"), "more bytes");
    await rejectsWith(streamExport(changed, path.join(dir, "changed.zip")), "archive_changed");
    await assert.rejects(stat(path.join(dir, "changed.zip")), { code: "ENOENT" });
  } finally { await changed.release(); }

  // The same through exportBackupToFile: every attempt sees a change while
  // writing, so the export fails after its retries and leaves nothing.
  const outDir = path.join(dir, "out");
  await mkdir(outDir);
  const to = path.join(outDir, "backup.zip");
  let attempts = 0;
  let touchedThisAttempt = false;
  await rejectsWith(exportBackupToFile({
    dataDir,
    to,
    link: noLinks,
    onProgress: (state) => {
      if (state.phase === "scanning") { attempts += 1; touchedThisAttempt = false; return; }
      if (state.phase === "writing" && !touchedThisAttempt) {
        touchedThisAttempt = true;
        const file = path.join(dataDir, "outfit-images", "look-1.png");
        const when = new Date(Date.now() + attempts * 60_000);
        void utimes(file, when, when);
      }
    },
  }), "archive_changed");
  assert.equal(attempts, 3, "the export runs again after archive_changed, three times in all");
  assert.deepEqual(await readdir(outDir), [], "no final file and no .part file");
  assert.deepEqual(await exportFolderEntries(dataDir), []);
});

test("an invalid archive (cited media missing) exits 2 with archive_invalid and writes nothing", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir);
  await rm(path.join(dataDir, "outfit-images", "look-1.png"));
  const to = path.join(dir, "invalid.zip");
  const { code, stdout, stderr } = await runCli(["--to", to, "--data-dir", dataDir], { cwd: dir });
  assert.equal(code, 2);
  assert.equal(stdout, "");
  const error = errorOf(stderr);
  assert.equal(error.code, "archive_invalid");
  assert.ok(error.errors.some((line) => line.includes("outfit-images/look-1.png")), JSON.stringify(error.errors));
  await assert.rejects(stat(to), { code: "ENOENT" });
  assert.deepEqual((await readdir(dir)).sort(), ["data"]);
  assert.deepEqual(await exportFolderEntries(dataDir), []);
});

test("unportable archive names are refused with backup_unportable_path", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir, { decoys: false });
  const decomposed = "imported/café.png";
  await writeFile(path.join(dataDir, ...decomposed.split("/")), "nfd name");
  const error = await rejectsWith(captureExport({ dataDir, dryRun: true }), "backup_unportable_path");
  assert.deepEqual(error.details.paths, [{ path: decomposed, reason: "not_nfc" }]);
  assert.deepEqual(await exportFolderEntries(dataDir), []);
});

test("names that only some file systems fold together are refused with case_collision", { skip: process.platform === "darwin" && "APFS cannot hold both names" }, async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir, { decoys: false });
  await writeFile(path.join(dataDir, "imported", "straße.png"), "eszett");
  await writeFile(path.join(dataDir, "imported", "STRASSE.png"), "double s", { flag: "wx" });
  const error = await rejectsWith(captureExport({ dataDir, dryRun: true }), "backup_unportable_path");
  assert.deepEqual(error.details.paths, [{ path: "imported/straße.png", reason: "case_collision" }]);
  assert.deepEqual(await exportFolderEntries(dataDir), []);
});

test("an active maintenance refuses the capture with archive_maintenance (CLI exit 1)", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir);
  const controls = path.join(dataDir, ".google-drive", "archive-coordination");
  await mkdir(controls, { recursive: true });
  await writeFile(path.join(controls, "maintenance.json"), JSON.stringify({ kind: "maintenance", pid: process.pid, owner: randomUUID(), createdAt: Date.now(), recovery: false }));
  await rejectsWith(captureExport({ dataDir }), "archive_maintenance");
  const { code, stderr } = await runCli(["--to", path.join(dir, "m.zip"), "--data-dir", dataDir], { cwd: dir });
  assert.equal(code, 1);
  assert.equal(errorOf(stderr).code, "archive_maintenance");
  assert.equal(errorOf(stderr).retryable, true);
  assert.deepEqual(await readdir(dir), ["data"]);
});

test("coordination state that cannot be read is reported as recovery_required", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir, { decoys: false });
  const controls = path.join(dataDir, ".google-drive", "archive-coordination");
  await mkdir(controls, { recursive: true });
  await writeFile(path.join(controls, "maintenance.json"), "{ not json");
  const error = await rejectsWith(captureExport({ dataDir }), "archive_maintenance");
  assert.equal(error.retryable, true, "an unreadable maintenance record reads as maintenance (archiveMaintenanceStatus)");
  await rm(path.join(controls, "maintenance.json"));
  await writeFile(path.join(controls, "gate.lock"), "x".repeat(20 * 1024));
  await rejectsWith(captureExport({ dataDir }), "recovery_required");
  assert.deepEqual(await exportFolderEntries(dataDir), []);
});

test("CLI --secrets: passphrase required without stdin; with --passphrase-stdin the envelope decrypts and no output carries a secret", async (t) => {
  const dir = await tempDir(t);
  const root = path.join(dir, "root");
  const dataDir = path.join(dir, "data");
  await mkdir(root);
  await seedBackupArchive(dataDir);
  const sentinel = sentinelSettings();
  const legacyGemini = "AIza-SENTINEL-legacy-gemini";
  // Configuration partly from <root>/.env, secrets and endpoint overrides from the environment.
  await writeFile(path.join(root, ".env"), `CLOUDFLARE_R2_BUCKET=${sentinel.config.CLOUDFLARE_R2_BUCKET}\nOPENAI_IMAGE_MODEL=${sentinel.config.OPENAI_IMAGE_MODEL}\n`);
  const env = {
    AI_PROVIDER: sentinel.config.AI_PROVIDER,
    CLOUDFLARE_R2_ACCOUNT_ID: sentinel.config.CLOUDFLARE_R2_ACCOUNT_ID,
    GOOGLE_DRIVE_FOLDER_ID: sentinel.config.GOOGLE_DRIVE_FOLDER_ID,
    ...sentinel.secrets,
    GEMINI_API_KEY: legacyGemini,
    OPENAI_API_BASE_URL: "https://sentinel-redirect.example/v1",
    GOOGLE_DRIVE_REDIRECT_URI: "http://localhost:5173/sentinel-callback",
    WARDROBE_DATA_DIR: dataDir,
  };
  const allSecrets = [...Object.values(sentinel.secrets), legacyGemini, sentinel.passphrase];

  const missing = await runCli(["--to", path.join(dir, "no-pass.zip"), "--root", root, "--secrets"], { env, cwd: dir });
  assert.equal(missing.code, 2);
  assert.equal(errorOf(missing.stderr).code, "passphrase_required");
  await assert.rejects(stat(path.join(dir, "no-pass.zip")), { code: "ENOENT" });

  const weak = await runCli(["--to", path.join(dir, "weak.zip"), "--root", root, "--secrets", "--passphrase-stdin"], { env, cwd: dir, stdin: Readable.from([Buffer.from("short\n")]) });
  assert.equal(weak.code, 2);
  assert.equal(errorOf(weak.stderr).code, "passphrase_weak");

  const to = path.join(dir, "secrets.zip");
  const { result: run, lines } = await withConsoleCapture(() => runCli(
    ["--to", to, "--root", root, "--secrets", "--passphrase-stdin", "--progress"],
    { env, cwd: dir, stdin: Readable.from([Buffer.from(`${sentinel.passphrase}\r\nignored second line\n`)]) },
  ));
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(lines, []);
  for (const value of allSecrets) {
    assert.equal(run.stdout.includes(value), false, "stdout carries a secret");
    assert.equal(run.stderr.includes(value), false, "stderr carries a secret");
  }
  const summary = JSON.parse(run.stdout);
  assert.equal(summary.to, to);
  assert.deepEqual(summary.settings.secrets, [...Object.keys(sentinel.secrets), "GEMINI_API_KEY_PROD"].sort());
  assert.deepEqual(summary.settings.config, Object.keys(sentinel.config).sort());

  const entries = await readBackupEntries(to);
  const zip = await readFile(to);
  for (const value of allSecrets) assert.equal(zip.includes(Buffer.from(value)), false, "a secret is in clear in the zip");
  for (const value of ["sentinel-redirect.example", "sentinel-callback", "OPENAI_API_BASE_URL", "WARDROBE_DATA_DIR", "GOOGLE_DRIVE_REDIRECT_URI"]) {
    assert.equal(zip.includes(Buffer.from(value)), false, `${value} must never be exported`);
  }
  const manifest = parseManifest(entries.get(MANIFEST_ENTRY));
  assert.equal(manifest.app.source, "cli");
  const config = JSON.parse(entries.get(CONFIG_ENTRY).toString("utf8")).values;
  assert.deepEqual(config, Object.fromEntries(Object.entries(sentinel.config).sort()));
  const secrets = await decryptSecrets({
    envelope: JSON.parse(entries.get(SECRETS_ENTRY).toString("utf8")),
    passphrase: sentinel.passphrase,
    aad: secretsAad({ backupId: manifest.backupId, configSha256: sha256(entries.get(CONFIG_ENTRY)) }),
  });
  assert.equal(secrets.GEMINI_API_KEY_PROD, legacyGemini, "the legacy Gemini key travels as GEMINI_API_KEY_PROD");
  assert.equal(Object.hasOwn(secrets, "GEMINI_API_KEY"), false);
  for (const [key, value] of Object.entries(sentinel.secrets)) assert.equal(secrets[key], value);

  const progress = run.stderr.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).progress);
  assert.ok(progress.length >= 2);
  assert.ok(progress.every((state) => state && ["scanning", "writing"].includes(state.phase)));
  assert.deepEqual(new Set(progress.map((state) => state.phase)), new Set(["scanning", "writing"]));
});

test("CLI: managed mode does not read .env; --settings without secrets needs no passphrase; --source desktop", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir);
  await writeFile(path.join(dir, ".env"), "AI_PROVIDER=gemini\nGEMINI_IMAGE_MODEL=from-dot-env\n");
  const to = path.join(dir, "managed.zip");
  const { code, stdout, stderr } = await runCli(["--to", to, "--settings", "--source", "desktop"], {
    cwd: dir,
    env: { WARDROBE_MANAGED_CONFIG: "1", WARDROBE_DATA_DIR: dataDir, AI_PROVIDER: "openrouter", OPENAI_API_KEY: "sk-SENTINEL-not-requested" },
  });
  assert.equal(code, 0, stderr);
  const summary = JSON.parse(stdout);
  assert.deepEqual(summary.settings, { config: ["AI_PROVIDER"], secrets: [] });
  const entries = await readBackupEntries(to);
  assert.deepEqual(JSON.parse(entries.get(CONFIG_ENTRY).toString("utf8")).values, { AI_PROVIDER: "openrouter" });
  assert.equal(entries.has(SECRETS_ENTRY), false);
  assert.equal(parseManifest(entries.get(MANIFEST_ENTRY)).app.source, "desktop");
  assert.equal((await readFile(to)).includes(Buffer.from("sk-SENTINEL-not-requested")), false);

  // Without the managed flag the same .env is read (environment first).
  const unmanaged = await runCli(["--to", path.join(dir, "unmanaged.zip"), "--settings"], { cwd: dir, env: { WARDROBE_DATA_DIR: dataDir } });
  assert.equal(unmanaged.code, 0, unmanaged.stderr);
  assert.deepEqual(JSON.parse(unmanaged.stdout).settings.config, ["AI_PROVIDER", "GEMINI_IMAGE_MODEL"]);

  // --secrets with nothing configured: no envelope, a warning, no passphrase asked.
  const none = await runCli(["--to", path.join(dir, "none.zip"), "--secrets"], { cwd: dir, env: { WARDROBE_MANAGED_CONFIG: "1", WARDROBE_DATA_DIR: dataDir } });
  assert.equal(none.code, 0, none.stderr);
  const noneSummary = JSON.parse(none.stdout);
  assert.equal(noneSummary.settings, null);
  assert.ok(noneSummary.warnings.some((line) => /No secrets are configured/.test(line)));
});

test("CLI: an existing destination exits 3; --force replaces it atomically", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir);
  const to = path.join(dir, "exists.zip");
  await writeFile(to, "previous content");
  const refused = await runCli(["--to", to, "--data-dir", dataDir], { cwd: dir });
  assert.equal(refused.code, 3);
  assert.equal(errorOf(refused.stderr).code, "target_exists");
  assert.equal(await readFile(to, "utf8"), "previous content");

  const forced = await runCli(["--to", to, "--data-dir", dataDir, "--force"], { cwd: dir });
  assert.equal(forced.code, 0, forced.stderr);
  const entries = await readBackupEntries(to);
  assert.ok(entries.has(MANIFEST_ENTRY));
  assert.equal(JSON.parse(forced.stdout).zipBytes, (await stat(to)).size);
  assert.deepEqual((await readdir(dir)).sort(), ["data", "exists.zip"]);
});

test("CLI usage errors, destination checks and insufficient space", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir);

  const help = await runCli(["--help"], { cwd: dir });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^Usage: node scripts\/server\.mjs export-data --to <file\.zip>/);

  const stray = await runCli(["--to", path.join(dir, "x.zip"), "--passphrase", "SENTINEL-typed-in-argv"], { cwd: dir });
  assert.equal(stray.code, 2);
  assert.equal(errorOf(stray.stderr).code, "invalid_request");
  assert.equal(stray.stderr.includes("SENTINEL-typed-in-argv"), false, "argv values are never echoed");

  for (const [argv, reason] of [
    [["--data-dir", dataDir], "missing_to"],
    [["--to", path.join(dir, "x.tar"), "--data-dir", dataDir], "destination_not_zip"],
    [["--to", path.join(dir, "missing", "x.zip"), "--data-dir", dataDir], "destination_folder_missing"],
    [["--to", path.join(dataDir, "inside.zip"), "--data-dir", dataDir], "destination_inside_data_dir"],
    [["--to", path.join(dir, "x.zip"), "--data-dir", dataDir, "--source", "web"], "invalid_source"],
  ]) {
    const run = await runCli(argv, { cwd: dir });
    assert.equal(run.code, 2, argv.join(" "));
    const error = errorOf(run.stderr);
    assert.equal(error.code, "invalid_request");
    assert.equal(error.reason, reason);
  }

  const to = path.join(dir, "space.zip");
  const error = await rejectsWith(exportBackupToFile({ dataDir, to, statfs: async () => ({ bavail: 10, bsize: 4096 }) }), "insufficient_space");
  assert.equal(error.details.availableBytes, 40960);
  assert.ok(error.details.requiredBytes >= 64 * 1024 * 1024);
  assert.deepEqual((await readdir(dir)).sort(), ["data"], "no .part file after a space refusal");
  assert.deepEqual(await exportFolderEntries(dataDir), []);
});

test("cleanStaleExports keeps a live owner's export and removes dead or orphaned ones", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir, { decoys: false });
  const root = path.join(dataDir, ".local-backup", "export");
  const deadPid = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", () => resolve(child.pid));
  });
  const make = async (name, owner) => {
    await mkdir(path.join(root, name, "files", "imported"), { recursive: true });
    await writeFile(path.join(root, name, "files", "imported", "x.png"), "link");
    if (owner) await writeFile(path.join(root, name, "owner.json"), JSON.stringify(owner));
  };
  await make("live-other", { pid: process.ppid, createdAt: new Date().toISOString() });
  await make("dead", { pid: deadPid, createdAt: new Date().toISOString() });
  await make("orphan-recent", null);
  await make("orphan-old", null);
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(path.join(root, "orphan-old"), old, old);
  await make("self-finished", { pid: process.pid, createdAt: new Date().toISOString() });

  const removed = await cleanStaleExports(dataDir);
  assert.deepEqual(removed.sort(), ["dead", "orphan-old", "self-finished"]);
  assert.deepEqual((await readdir(root)).sort(), ["live-other", "orphan-recent"]);

  // A capture in progress in this process is never removed.
  const capture = await captureExport({ dataDir });
  try {
    await cleanStaleExports(dataDir);
    assert.ok((await readdir(root)).includes(capture.exportId));
  } finally { await capture.release(); }
  assert.equal((await readdir(root)).includes(capture.exportId), false);
});

test("a dry run reports the same files, bytes and zipBytes, makes no link and leaves nothing on disk", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir);
  let links = 0;
  const countingLink = async (from, to) => { links += 1; return fsLink(from, to); };
  const dry = await captureExport({ dataDir, dryRun: true, link: countingLink });
  assert.equal(dry.mode, "dry-run");
  assert.equal(links, 0);
  assert.deepEqual(await exportFolderEntries(dataDir), [], "nothing on disk after a dry run");
  await dry.release();

  const real = await captureExport({ dataDir, link: countingLink });
  try {
    assert.equal(real.mode, "hardlink");
    assert.ok(links > 0);
    assert.equal(dry.files, real.files);
    assert.equal(dry.bytes, real.bytes);
    assert.equal(dry.zipBytes, real.zipBytes);
  } finally { await real.release(); }
});

test("withArchiveWriteLease notifies onArchiveWritten by default, never with notify: false or for a capture", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir, { decoys: false });
  const events = [];
  const unsubscribe = onArchiveWritten(dataDir, (event) => events.push(event));
  t.after(unsubscribe);

  await withArchiveWriteLease(dataDir, async () => {}, { notify: false });
  assert.equal(events.length, 0);
  const capture = await captureExport({ dataDir });
  await capture.release();
  await captureExport({ dataDir, dryRun: true });
  assert.equal(events.length, 0, "a capture lease must not start a sync cycle");
  await withArchiveWriteLease(dataDir, async () => {});
  assert.equal(events.length, 1, "the default still notifies");
});

test("collectPortableSettings reads the allowlist only, skips empty values and maps the legacy Gemini key", () => {
  const values = {
    AI_PROVIDER: "gemini",
    GEMINI_IMAGE_MODEL: "",
    GEMINI_API_KEY: "legacy-key",
    OPENAI_API_KEY: "sk-test",
    OPENAI_API_BASE_URL: "https://elsewhere.example",
    WARDROBE_DATA_DIR: "/tmp/data",
    CLOUDFLARE_R2_PREFIX: " bad prefix",
  };
  const setting = (name) => values[name];
  const withoutSecrets = collectPortableSettings({ setting });
  assert.deepEqual(withoutSecrets.config, { AI_PROVIDER: "gemini" });
  assert.deepEqual(withoutSecrets.secrets, {});
  assert.deepEqual(withoutSecrets.dropped, [{ key: "CLOUDFLARE_R2_PREFIX", reason: "invalid_value" }]);
  const withSecrets = collectPortableSettings({ setting, includeSecrets: true });
  assert.deepEqual(withSecrets.secrets, { GEMINI_API_KEY_PROD: "legacy-key", OPENAI_API_KEY: "sk-test" });
  assert.equal(JSON.stringify(withSecrets.dropped).includes("bad prefix"), false);
  const both = collectPortableSettings({ setting: (name) => ({ ...values, GEMINI_API_KEY_PROD: "prod-key" })[name], includeSecrets: true });
  assert.equal(both.secrets.GEMINI_API_KEY_PROD, "prod-key");
  assert.deepEqual(both.dropped.map((entry) => entry.key), ["CLOUDFLARE_R2_PREFIX"]);
});

test("captureExport refuses invalid settings and a missing passphrase before touching the archive", async (t) => {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "data");
  await seedBackupArchive(dataDir, { decoys: false });
  await rejectsWith(captureExport({ dataDir, settings: { config: { AI_PROVIDER: "openai" }, secrets: { OPENAI_API_KEY: "sk-x" } } }), "passphrase_required");
  await rejectsWith(captureExport({ dataDir, settings: { config: { AI_PROVIDER: "openai" }, secrets: { OPENAI_API_KEY: "sk-x" }, passphrase: "short" } }), "passphrase_weak");
  const invalid = await rejectsWith(captureExport({ dataDir, settings: { config: { AI_PROVIDER: "openai\nINJECTED=1" }, secrets: {} } }), "settings_invalid");
  assert.deepEqual(invalid.details.invalid, [{ key: "AI_PROVIDER", reason: "multiline" }]);
  await rejectsWith(captureExport({ dataDir, settings: { config: { WARDROBE_DATA_DIR: "/x" } } }), "settings_invalid");
  await rejectsWith(captureExport({ dataDir: path.join(dir, "missing") }), "archive_invalid");
  assert.deepEqual(await exportFolderEntries(dataDir), []);
});

test(".local-backup is private: path guard, Vite deny/watch and .gitignore", async () => {
  const sample = path.join(path.sep, "srv", "data", ".local-backup", "export", "id", "files", "imported", "a.png");
  assert.equal(hasPrivateControlPathComponent(sample), true);
  assert.equal(hasPrivateControlPathComponent(path.join(path.sep, "srv", "data", ".Local-Backup")), true);
  assert.equal(hasGoogleDrivePrivatePathComponent(sample), false, "the Drive positive assertion stays Drive-only");
  const vite = await readFile(path.join(repoRoot, "vite.config.mjs"), "utf8");
  assert.equal(vite.split('"**/.local-backup/**"').length - 1, 2, "denied to the dev server and ignored by the watcher");
  const gitignore = await readFile(path.join(repoRoot, ".gitignore"), "utf8");
  assert.match(gitignore, /^\.local-backup\/$/m);
});

test("the previous archives an import keeps next to the data folder are never served, watched or committed", async () => {
  const vite = await readFile(path.join(repoRoot, "vite.config.mjs"), "utf8");
  assert.equal(vite.split('"**/*.before-import-*/**"').length - 1, 2, "denied to the dev server and ignored by the watcher");
  const gitignore = await readFile(path.join(repoRoot, ".gitignore"), "utf8");
  assert.match(gitignore, /^\*\.before-import-\*\/$/m);
});

test("server.mjs dispatches export-data", async () => {
  const output = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repoRoot, "scripts", "server.mjs"), "export-data", "--help"], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout }));
  });
  assert.equal(output.code, 0);
  assert.match(output.stdout, /export-data --to <file\.zip>/);
});
