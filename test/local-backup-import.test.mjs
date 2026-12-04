import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, stat, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { buildArchiveInventory, validateArchive } from "../scripts/archive-store.mjs";
import {
  cleanStaleImportStagings, createImportStaging, IMPORT_DATA_EXIT, importDataFolder, releaseImportStaging, runImportDataCli, STAGING_OWNER_FILE,
} from "../scripts/data-import.mjs";
import { exportBackupToFile } from "../scripts/local-backup-export.mjs";
import { CONFIG_ENTRY, LocalBackupError, MANIFEST_ENTRY, SECRETS_ENTRY } from "../scripts/local-backup-format.mjs";
import {
  applySettingsToEnvFile, extractBackup, inspectBackup, prepareExtractionPath, readBackupSettings, runBackupInspectCli,
} from "../scripts/local-backup-import.mjs";
import { portableValueError } from "../shared/portable-settings.mjs";
import { DECOY_PATHS, readBackupEntries, seedBackupArchive, sentinelSettings, sha256, tempDir, textSink } from "./helpers/local-backup-fixture.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECRET_VALUES = Object.values(sentinelSettings().secrets);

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

async function exists(file) {
  try { await stat(file); return true; } catch { return false; }
}

/** Every file under `dir` as `relative path → sha256` (sorted), hidden folders included. */
async function treeOf(dir) {
  const out = {};
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath ?? entry.path, entry.name);
    out[path.relative(dir, full).split(path.sep).join("/")] = sha256(await readFile(full));
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

async function makeBackup(t, { generation = 3, settings = null, name = "backup.zip" } = {}) {
  const base = await tempDir(t, "wardrobe-lb-import-");
  const dataDir = path.join(base, "source-data");
  const seeded = await seedBackupArchive(dataDir, { generation });
  const zip = path.join(base, name);
  await exportBackupToFile({ dataDir, to: zip, settings });
  return { base, dataDir, zip, seeded };
}

/** A populated target: a valid archive of `generation` plus private state that must stay with it. */
async function makeTarget(base, { generation = 9 } = {}) {
  const target = path.join(base, "target", "data");
  await seedBackupArchive(target, { generation, decoys: true });
  return target;
}

async function runImport(argv, { env = {}, stdin = Readable.from([]), cwd, ...rest } = {}) {
  const stdout = textSink();
  const stderr = textSink();
  const code = await runImportDataCli(argv, { stdin, stdout, stderr, env, cwd, ...rest });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

async function runInspect(argv, { env = {}, stdin = Readable.from([]), cwd } = {}) {
  const stdout = textSink();
  const stderr = textSink();
  const code = await runBackupInspectCli(argv, { stdin, stdout, stderr, env, cwd });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

function errorOf(stderr) {
  const line = stderr.trim().split("\n").reverse().find((entry) => entry.startsWith("{\"error\""));
  assert.ok(line, `no error line in ${stderr}`);
  return JSON.parse(line).error;
}

/** Captures console.* while `task` runs. */
async function withConsoleCapture(task) {
  const lines = [];
  const saved = {};
  for (const method of ["log", "info", "warn", "error", "debug"]) {
    saved[method] = console[method];
    console[method] = (...args) => { lines.push(args.map(String).join(" ")); };
  }
  try { return { result: await task(), lines }; }
  finally { Object.assign(console, saved); }
}

function assertNoSecrets(text, label) {
  for (const value of SECRET_VALUES) assert.ok(!String(text).includes(value), `${label} leaks a secret value`);
  assert.ok(!String(text).includes(sentinelSettings().passphrase), `${label} leaks the passphrase`);
}

// ---------------------------------------------------------------- hand-made zips

/** Minimal zip writer (from test/local-backup-zip.test.mjs): every field under the test's control. */
function rawZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = entry.data ?? Buffer.alloc(0);
    const method = entry.method ?? 0;
    const stored = method === 8 ? deflateRawSync(data) : data;
    const flags = (entry.flags ?? 0) | 0x800;
    const crc = crc32(data);
    const compressedSize = entry.compressedSize ?? stored.length;
    const uncompressedSize = entry.uncompressedSize ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0x5821, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0x5821, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((entry.external ?? ((0o100644 << 16) >>> 0)) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, stored);
    centrals.push(central, name);
    offset += local.length + name.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * Rewrites a backup: `mutate({ entries, manifest })` changes the entry map
 * (`name → Buffer`) and/or the parsed manifest. With `resync` the manifest's
 * inventory, totals and settings hashes follow the changed entries first.
 */
async function forgeBackup(source, destination, mutate, { resync = false } = {}) {
  const entries = await readBackupEntries(source);
  const manifest = JSON.parse(entries.get(MANIFEST_ENTRY).toString("utf8"));
  entries.delete(MANIFEST_ENTRY);
  const extra = await mutate({ entries, manifest }) || {};
  if (resync) {
    for (const file of manifest.archive.inventory.files) {
      const bytes = entries.get(`data/${file.path}`);
      if (bytes) { file.size = bytes.length; file.sha256 = sha256(bytes); }
    }
    manifest.archive.files = manifest.archive.inventory.files.length;
    manifest.archive.bytes = manifest.archive.inventory.files.reduce((total, file) => total + file.size, 0);
    for (const [half, name] of [["config", CONFIG_ENTRY], ["secrets", SECRETS_ENTRY]]) {
      const bytes = entries.get(name);
      if (manifest.settings?.[half] && bytes) { manifest.settings[half].size = bytes.length; manifest.settings[half].sha256 = sha256(bytes); }
    }
  }
  const list = [...entries].map(([name, data]) => ({ name, data, ...(extra[name] || {}) }));
  list.push({ name: MANIFEST_ENTRY, data: Buffer.from(`${JSON.stringify(manifest)}\n`) });
  await writeFile(destination, rawZip(list));
  return destination;
}

// ---------------------------------------------------------------- roundtrip and generation

test("roundtrip: export-data → import-data --from <zip> into an empty folder is identical, with progress and no staging left", async (t) => {
  const { base, dataDir, zip } = await makeBackup(t);
  const target = path.join(base, "fresh", "data");
  const { code, stdout, stderr } = await runImport(["--from", zip, "--to", target, "--progress"], { cwd: base });
  assert.equal(code, IMPORT_DATA_EXIT.ok, stderr);
  const summary = JSON.parse(stdout);
  const original = await buildArchiveInventory(dataDir);
  const imported = await buildArchiveInventory(target);
  assert.deepEqual(imported, original);
  assert.equal(summary.files, original.files.length);
  assert.equal(summary.bytes, original.files.reduce((total, file) => total + file.size, 0));
  assert.equal(summary.to, target);
  assert.equal(summary.backup, null);
  assert.equal(summary.source.kind, "backup");
  assert.match(summary.source.backupId, /^[0-9a-f-]{36}$/);
  assert.equal(summary.source.appVersion, "0.0.0");
  assert.equal(summary.archiveGeneration, 3, "an empty target keeps the backup's generation, byte for byte");
  assert.equal(summary.settings, null);
  assert.deepEqual(summary.warnings, []);
  for (const decoy of DECOY_PATHS) assert.ok(!(await exists(path.join(target, ...decoy.split("/")))), `${decoy} did not travel`);
  assert.deepEqual(await readdir(path.dirname(target)), ["data"], "no staging folder next to the target");
  assert.ok((await validateArchive(target, imported)).valid);

  const phases = stderr.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).progress?.phase);
  assert.equal(phases[0], "verifying", "the first progress line comes before any work");
  for (const phase of ["extracting", "verifying", "placing"]) assert.ok(phases.includes(phase), `progress phase ${phase} in ${phases}`);
});

test("import over an archive of higher generation lifts the generation, seals browser state and keeps private state aside", async (t) => {
  const { base, zip } = await makeBackup(t, { generation: 3 });
  const target = await makeTarget(base, { generation: 9 });
  const before = await treeOf(target);

  const refused = await runImport(["--from", zip, "--to", target], { cwd: base });
  assert.equal(refused.code, IMPORT_DATA_EXIT.targetPopulated);
  assert.equal(errorOf(refused.stderr).code, "target_populated");
  assert.deepEqual(await treeOf(target), before, "target untouched");
  assert.deepEqual(await readdir(path.dirname(target)), ["data"], "no staging left");

  const now = () => new Date("2026-12-02T10:15:00.000Z");
  const { code, stdout, stderr } = await runImport(["--from", zip, "--to", target, "--replace"], { cwd: base, now });
  assert.equal(code, IMPORT_DATA_EXIT.ok, stderr);
  const summary = JSON.parse(stdout);
  assert.ok(summary.archiveGeneration >= 10, `generation ${summary.archiveGeneration}`);
  const metadata = JSON.parse(await readFile(path.join(target, "archive-metadata.json"), "utf8"));
  const browser = JSON.parse(await readFile(path.join(target, "browser-state.json"), "utf8"));
  assert.equal(metadata.archiveGeneration, summary.archiveGeneration);
  assert.equal(browser.archiveGeneration, summary.archiveGeneration);
  assert.equal(browser.migrationSealed, true);
  const inventory = await buildArchiveInventory(target);
  assert.ok((await validateArchive(target, inventory)).valid);
  assert.equal(summary.files, inventory.files.length);
  assert.equal(summary.bytes, inventory.files.reduce((total, file) => total + file.size, 0));

  assert.equal(summary.backup, `${target}.before-import-20261202T101500Z`);
  const aside = await treeOf(summary.backup);
  assert.deepEqual(aside, before, "the previous folder is kept whole, private state included");
  assert.ok(aside[".google-drive/token.json"] && aside["jobs/x/job.json"]);
  assert.ok(!(await exists(path.join(target, ".google-drive"))) && !(await exists(path.join(target, "jobs"))));
  assert.deepEqual((await readdir(path.dirname(target))).sort(), ["data", "data.before-import-20261202T101500Z"]);
});

test("a folder source over an existing archive is lifted too; into an empty target it stays byte for byte", async (t) => {
  const base = await tempDir(t, "wardrobe-lb-folder-");
  const source = path.join(base, "clone-data");
  await seedBackupArchive(source, { generation: 3, decoys: false });
  const target = await makeTarget(base, { generation: 9 });
  const summary = await importDataFolder({ from: source, to: target, replace: true });
  assert.equal(summary.archiveGeneration, 10);
  assert.deepEqual(summary.source, { kind: "folder", backupId: null, createdAt: null, appVersion: null });
  assert.equal(summary.settings, null);
  assert.ok((await validateArchive(target, await buildArchiveInventory(target))).valid);

  const empty = path.join(base, "empty");
  const plain = await importDataFolder({ from: source, to: empty });
  assert.equal(plain.archiveGeneration, 3);
  assert.deepEqual(await buildArchiveInventory(empty), await buildArchiveInventory(source));
});

// ---------------------------------------------------------------- hostile and broken backups

test("hostile or inconsistent backups exit 2 and leave the target and its folder untouched", async (t) => {
  const { base, zip } = await makeBackup(t, { settings: sentinelSettings() });
  const target = await makeTarget(base);
  const before = await treeOf(target);
  const forged = path.join(base, "forged");
  await mkdir(forged);
  const png = Buffer.from("hostile png bytes");

  const cases = {
    "data entry not in the manifest": ({ entries }) => { entries.set("data/imported/extra.png", png); },
    "listed file missing": ({ entries }) => { entries.delete("data/imported/a.png"); },
    "wrong hash, same size": ({ entries }) => {
      const bytes = Buffer.from(entries.get("data/imported/sub/b.jpg"));
      bytes[10] ^= 0xff;
      entries.set("data/imported/sub/b.jpg", bytes);
    },
    "size differs from the manifest": ({ entries }) => { entries.set("data/imported/a.png", Buffer.concat([entries.get("data/imported/a.png"), Buffer.from("x")])); },
    "unknown top-level entry": ({ entries }) => { entries.set("notes/readme.png", png); },
    "path traversal": ({ entries }) => { entries.set("data/../../evil.png", png); },
    "symlink entry": ({ entries }) => { entries.set("data/imported/link.png", Buffer.from("../../../etc/passwd")); return { "data/imported/link.png": { external: (0o120777 << 16) >>> 0 } }; },
    "deflated entry": ({ entries }) => { entries.set("data/imported/a.png", entries.get("data/imported/a.png")); return { "data/imported/a.png": { method: 8 } }; },
    "encrypted entry": () => ({ "data/imported/a.png": { flags: 0x1 } }),
    "case-insensitive duplicate": ({ entries }) => { entries.set("data/imported/A.png", entries.get("data/imported/a.png")); },
    "settings/config.json changed after export": ({ entries }) => {
      const text = entries.get(CONFIG_ENTRY).toString("utf8").replace("gpt-image-sentinel-model", "gpt-image-sentinel-mode2");
      entries.set(CONFIG_ENTRY, Buffer.from(text));
    },
  };
  const resynced = {
    "catalog cites a media file that is not in the backup": ({ entries, manifest }) => {
      const library = JSON.parse(entries.get("data/library.json").toString("utf8"));
      library.push({ id: "ghost", name: "Ghost", image: "imported/ghost.png" });
      entries.set("data/library.json", Buffer.from(`${JSON.stringify(library, null, 2)}\n`));
      assert.ok(manifest.archive.inventory.files.some((file) => file.path === "library.json"));
    },
    "names that only some file systems fold together": ({ entries, manifest }) => {
      entries.set("data/imported/straße.png", Buffer.from("eszett"));
      entries.set("data/imported/STRASSE.png", Buffer.from("double s"));
      manifest.archive.inventory.files.push({ path: "imported/straße.png", size: 0, sha256: "0".repeat(64) }, { path: "imported/STRASSE.png", size: 0, sha256: "0".repeat(64) });
      manifest.archive.inventory.files.sort((a, b) => a.path.localeCompare(b.path, "en"));
    },
    "Windows reserved name": ({ entries, manifest }) => {
      entries.set("data/imported/CON.png", png);
      manifest.archive.inventory.files.push({ path: "imported/CON.png", size: 0, sha256: "0".repeat(64) });
      manifest.archive.inventory.files.sort((a, b) => a.path.localeCompare(b.path, "en"));
    },
    "manifest from a future version": ({ manifest }) => { manifest.version = 2; },
    "encrypted archive": ({ manifest }) => { manifest.encryption = { name: "future" }; },
    "secrets envelope with other KDF parameters": ({ entries }) => {
      const envelope = JSON.parse(entries.get(SECRETS_ENTRY).toString("utf8"));
      envelope.kdf.N = 2 ** 20;
      entries.set(SECRETS_ENTRY, Buffer.from(`${JSON.stringify(envelope, null, 2)}\n`));
    },
  };

  const expectedCodes = {
    "manifest from a future version": "backup_unsupported",
    "encrypted archive": "backup_unsupported",
    "secrets envelope with other KDF parameters": "backup_unsupported",
  };
  const expectedReasons = {
    "data entry not in the manifest": /not listed in the manifest: data\/imported\/extra\.png/,
    "listed file missing": /missing entry: data\/imported\/a\.png/,
    "wrong hash, same size": /checksum mismatch: data\/imported\/sub\/b\.jpg/,
    "size differs from the manifest": /size does not match the manifest/,
    "unknown top-level entry": /not listed in the manifest: notes\/readme\.png/,
    "path traversal": /invalid relative path|unsafe entry name/,
    "symlink entry": /not a regular file/,
    "deflated entry": /compressed entry/,
    "encrypted entry": /encrypted|size mismatch/,
    "case-insensitive duplicate": /duplicate entry/,
    "settings/config.json changed after export": /settings\/config\.json does not match the manifest/,
    "catalog cites a media file that is not in the backup": /Referenced media is absent from inventory: imported\/ghost\.png/,
    "names that only some file systems fold together": /duplicate entry: data\/imported\/STRASSE\.png|case_collision/,
    "Windows reserved name": /reserved_name/,
    "manifest from a future version": /unsupported backup version/,
    "encrypted archive": /encrypted backups are not supported/,
    "secrets envelope with other KDF parameters": /key derivation/,
  };
  const all = [...Object.entries(cases).map(([label, mutate]) => [label, mutate, false]), ...Object.entries(resynced).map(([label, mutate]) => [label, mutate, true])];
  for (const [label, mutate, resync] of all) {
    const file = await forgeBackup(zip, path.join(forged, `${label.replace(/[^a-z]+/gi, "-")}.zip`), mutate, { resync });
    const settingsArgs = label.includes("KDF") ? ["--settings", "apply", "--passphrase-stdin"] : [];
    const { code, stdout, stderr } = await runImport(["--from", file, "--to", target, "--replace", "--root", base, ...settingsArgs], {
      cwd: base,
      stdin: Readable.from([Buffer.from(`${sentinelSettings().passphrase}\n`)]),
    });
    assert.equal(code, IMPORT_DATA_EXIT.invalid, `${label}: ${stderr}`);
    assert.equal(stdout, "", label);
    const error = errorOf(stderr);
    assert.equal(error.code, expectedCodes[label] || "backup_invalid", `${label}: ${stderr}`);
    assert.deepEqual(await treeOf(target), before, `${label}: target untouched`);
    assert.deepEqual(await readdir(path.dirname(target)), ["data"], `${label}: no staging or before-import folder`);
    assertNoSecrets(stderr, label);
    assert.match(String(error.errors), expectedReasons[label], `${label}: ${JSON.stringify(error.errors)}`);
  }
  assert.ok(!(await exists(path.join(base, ".env"))), "no settings were written");
  assert.ok(!(await exists(path.join(base, "evil.png"))) && !(await exists(path.join(path.dirname(base), "evil.png"))));
});

test("prepareExtractionPath creates each missing folder once and refuses a name the file system already shows", async (t) => {
  const base = await tempDir(t, "wardrobe-lb-prepare-");
  const target = path.join(base, "data");
  await mkdir(target);
  const created = new Set();
  const deep = await prepareExtractionPath(target, "imported/sub/deep/a.png", created);
  assert.equal(deep, path.join(target, "imported", "sub", "deep", "a.png"));
  assert.deepEqual([...created], ["imported", "imported/sub", "imported/sub/deep"]);
  assert.ok((await stat(path.join(target, "imported", "sub", "deep"))).isDirectory());
  assert.ok(!(await exists(deep)));
  await writeFile(deep, "a");
  assert.equal(await prepareExtractionPath(target, "imported/sub/b.png", created), path.join(target, "imported", "sub", "b.png"), "a folder created earlier is reused");
  assert.deepEqual([...created], ["imported", "imported/sub", "imported/sub/deep"]);

  const collides = async (relative) => {
    const error = await rejectsWith(prepareExtractionPath(target, relative, created), "backup_invalid");
    assert.deepEqual(error.details.errors, [`this file system shows two of the backup's paths under one name, so it cannot hold both (name_collision): ${relative}`]);
  };
  await collides("imported/sub/deep/a.png"); // something is already at the destination
  await mkdir(path.join(target, "imported", "other"));
  await collides("imported/other/c.png"); // a folder this extraction did not create (EEXIST)
  await collides("imported/sub/deep/a.png/x.png"); // a file where a folder is needed (EEXIST)
  assert.ok(!(await exists(path.join(target, "imported", "other", "c.png"))));
  if (process.platform !== "win32") {
    created.add("imported/sub/deep/a.png");
    await collides("imported/sub/deep/a.png/y/z.png"); // mkdir under a file (ENOTDIR)
    await collides("imported/sub/deep/a.png/z.png"); // lstat under a file (ENOTDIR)
  }

  await assert.rejects(prepareExtractionPath(path.join(base, "missing"), "imported/a.png", new Set()), (error) => {
    assert.ok(!(error instanceof LocalBackupError), "other file system errors stay as they are");
    assert.equal(error.code, "ENOENT");
    return true;
  });
});

/** `true` when `dir`'s volume shows NTFS 8.3 short names for new files and folders. */
async function shortNamesAlias(dir) {
  await writeFile(path.join(dir, "giacca blu.png"), "probe");
  await mkdir(path.join(dir, "giacca blu"));
  try {
    return (await lstat(path.join(dir, "giacca~1.png"))).isFile() && (await lstat(path.join(dir, "giacca~1"))).isDirectory();
  } catch {
    return false;
  }
}

test("two paths that one name aliases on the destination (NTFS 8.3 short names) are backup_invalid name_collision", async (t) => {
  const { base, zip } = await makeBackup(t);
  const probe = path.join(base, "probe");
  await mkdir(probe);
  if (!(await shortNamesAlias(probe))) { t.skip("the temporary volume has no 8.3 short names"); return; }
  const forged = path.join(base, "forged");
  await mkdir(forged);
  const pairs = {
    file: ["imported/giacca blu.png", "imported/giacca~1.png"],
    folder: ["imported/giacca blu/a.png", "imported/giacca~1/b.png"],
  };
  for (const [kind, [first, second]] of Object.entries(pairs)) {
    const file = await forgeBackup(zip, path.join(forged, `${kind}.zip`), ({ entries, manifest }) => {
      entries.set(`data/${first}`, Buffer.from(`first ${kind}`));
      entries.set(`data/${second}`, Buffer.from(`second ${kind}`));
      manifest.archive.inventory.files.push({ path: first, size: 0, sha256: "0".repeat(64) }, { path: second, size: 0, sha256: "0".repeat(64) });
      manifest.archive.inventory.files.sort((a, b) => a.path.localeCompare(b.path, "en"));
      assert.ok(manifest.archive.inventory.files.findIndex((entry) => entry.path === first) < manifest.archive.inventory.files.findIndex((entry) => entry.path === second), "the long name is extracted first");
    }, { resync: true });
    const targetDir = path.join(base, `staging-${kind}`, "data");
    const error = await rejectsWith(extractBackup({ from: file, targetDir }), "backup_invalid");
    assert.deepEqual(error.details.errors, [`this file system shows two of the backup's paths under one name, so it cannot hold both (name_collision): ${second}`], kind);
    assert.ok(!(await exists(targetDir)), `${kind}: the extraction folder is removed`);

    const target = path.join(base, `fresh-${kind}`, "data");
    const { code, stdout, stderr } = await runImport(["--from", file, "--to", target], { cwd: base });
    assert.equal(code, IMPORT_DATA_EXIT.invalid, `${kind}: ${stderr}`);
    assert.equal(stdout, "");
    assert.equal(errorOf(stderr).code, "backup_invalid");
    assert.ok(!(await exists(target)), `${kind}: no target is created`);
  }
});

test("extractBackup removes its folder on abort and refuses an existing folder", async (t) => {
  const { base, zip } = await makeBackup(t);
  const existing = path.join(base, "existing");
  await mkdir(existing);
  await rejectsWith(extractBackup({ from: zip, targetDir: existing }), "invalid_request");
  assert.ok(await exists(existing));

  const controller = new AbortController();
  const targetDir = path.join(base, "staging", "data");
  let seen = 0;
  await rejectsWith(extractBackup({
    from: zip,
    targetDir,
    signal: controller.signal,
    onProgress: (state) => { if (state.doneFiles >= 2) { seen += 1; controller.abort(); } },
  }), "cancelled");
  assert.ok(seen > 0);
  assert.ok(!(await exists(targetDir)));

  const done = await extractBackup({ from: zip, targetDir });
  assert.equal(done.files, done.inventory.files.length);
  assert.equal(done.bytes, done.manifest.archive.bytes);
  assert.deepEqual(done.historicalMissing, []);
});

test("import-data refuses a target in use by a live process, a full disk and an unpacked backup folder", async (t) => {
  const { base, zip } = await makeBackup(t);
  const target = await makeTarget(base);
  const leases = path.join(target, ".google-drive", "archive-coordination", "leases");
  await mkdir(leases, { recursive: true });
  const owner = randomUUID();
  await writeFile(path.join(leases, `${owner}.json`), JSON.stringify({ kind: "writer", pid: process.pid, owner, createdAt: Date.now(), generation: null }));
  const before = await treeOf(target);
  let run = await runImport(["--from", zip, "--to", target, "--replace"], { cwd: base });
  assert.equal(run.code, 1, run.stderr);
  assert.equal(errorOf(run.stderr).code, "archive_maintenance");
  assert.deepEqual(await treeOf(target), before);

  // A lease of a dead process does not block.
  await writeFile(path.join(leases, `${owner}.json`), JSON.stringify({ kind: "writer", pid: 2 ** 31 - 2, owner, createdAt: Date.now(), generation: null }));
  const maintenance = path.join(target, ".google-drive", "archive-coordination", "maintenance.json");
  await writeFile(maintenance, JSON.stringify({ kind: "maintenance", pid: process.pid, owner: randomUUID(), createdAt: Date.now(), recovery: false }));
  run = await runImport(["--from", zip, "--to", target, "--replace"], { cwd: base });
  assert.equal(errorOf(run.stderr).code, "archive_maintenance");

  const fresh = path.join(base, "fresh");
  run = await runImport(["--from", zip, "--to", fresh], { cwd: base, statfs: async () => ({ bavail: 1024, bsize: 4096 }) });
  assert.equal(run.code, 1);
  const space = errorOf(run.stderr);
  assert.equal(space.code, "insufficient_space");
  assert.ok(space.requiredBytes > space.availableBytes);
  assert.ok(!(await exists(fresh)));
  assert.deepEqual((await readdir(base)).filter((name) => name.startsWith(".fresh")), []);

  const unpacked = path.join(base, "unpacked");
  await mkdir(path.join(unpacked, "data"), { recursive: true });
  await writeFile(path.join(unpacked, "backup.json"), "{}");
  run = await runImport(["--from", unpacked, "--to", fresh], { cwd: base });
  assert.equal(run.code, IMPORT_DATA_EXIT.invalid);
  const usage = errorOf(run.stderr);
  assert.equal(usage.code, "usage");
  assert.equal(usage.from, path.join(unpacked, "data"));
  assert.ok(usage.message.includes(path.join(unpacked, "data")));
});

// ---------------------------------------------------------------- staging left by a killed import

const DEAD_PID = 2 ** 31 - 2;
const HOUR = 60 * 60 * 1000;

const ownerOf = (pid, { createdAt = Date.now(), token = randomUUID() } = {}) => ({ pid, token, createdAt });

/**
 * A staging folder as an import leaves it: `owner` is its record (an object,
 * raw text, or null for none), `payload` a folder with a file in it (null for
 * none), `ageMs` how old its mtime is.
 */
async function makeStaging(directory, { owner = null, ageMs = 0, payload = "staged" } = {}) {
  await mkdir(directory, { recursive: true });
  if (payload) {
    await mkdir(path.join(directory, payload));
    await writeFile(path.join(directory, payload, "library.json"), "{}");
  }
  if (owner !== null) await writeFile(path.join(directory, STAGING_OWNER_FILE), typeof owner === "string" ? owner : JSON.stringify(owner));
  if (ageMs) {
    const when = new Date(Date.now() - ageMs);
    await utimes(directory, when, when);
  }
  return directory;
}

/** A link to a folder (a junction on Windows), or null where it cannot be made. */
async function linkFolder(target, link) {
  try {
    await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
    return link;
  } catch {
    return null;
  }
}

test("cleanStaleImportStagings removes only the stagings of finished or dead imports into that target", async (t) => {
  const base = await tempDir(t, "wardrobe-lb-staging-");
  const parent = path.join(base, "parent");
  const target = path.join(parent, "data");
  const at = (name) => path.join(parent, name);
  const removed = [
    await makeStaging(at(".data.import-20260101T000000Z"), { owner: ownerOf(DEAD_PID) }),
    // This process, with a token it no longer uses (its removal failed).
    await makeStaging(at(".data.import-20260101T000001Z"), { owner: ownerOf(process.pid) }),
    // No record (killed before writing it, or an older version), and old.
    await makeStaging(at(".data.import-20260101T000002Z"), { ageMs: 2 * HOUR }),
    // A record cut short by the kill, and old.
    await makeStaging(at(".data.import-20260101T000003Z"), { owner: "", ageMs: 2 * HOUR }),
    // A live pid, but no import runs a week: the pid was reused.
    await makeStaging(at(".data.import-20260101T000004Z"), { owner: ownerOf(process.ppid, { createdAt: Date.now() - 8 * 24 * HOUR }) }),
    await makeStaging(at(".DATA.import-20260101T000005Z"), { owner: ownerOf(DEAD_PID) }),
  ];
  const kept = [
    // An import of another live process.
    await makeStaging(at(".data.import-20260101T000006Z-1"), { owner: ownerOf(process.ppid) }),
    // No record yet, but fresh: maybe an import between mkdir and the record.
    await makeStaging(at(".data.import-20260101T000007Z")),
    await makeStaging(at("data.before-import-20260101T000000Z"), { owner: ownerOf(DEAD_PID), ageMs: 2 * HOUR }),
    await makeStaging(at(".data.importX"), { ageMs: 2 * HOUR }),
    await makeStaging(at(".other.import-20260101T000000Z"), { owner: ownerOf(DEAD_PID) }),
    await makeStaging(at(".data.import-2026"), { ageMs: 2 * HOUR }),
    await makeStaging(at(".data.import-20260101T000008Z-100"), { owner: ownerOf(DEAD_PID) }),
  ];
  await writeFile(at(".data.import-20260101T000009Z"), "a file with a staging name");
  const elsewhere = await makeStaging(path.join(base, "elsewhere"), { owner: ownerOf(DEAD_PID), ageMs: 2 * HOUR });
  const link = await linkFolder(elsewhere, at(".data.import-20260101T000010Z"));
  // The source of the running import, inside a dead staging (an attempt to
  // recover a killed run's copy): named directly and through a link.
  const holder = await makeStaging(at(".data.import-20260101T000011Z"), { owner: ownerOf(DEAD_PID) });
  const linkedHolder = await makeStaging(at(".data.import-20260101T000012Z"), { owner: ownerOf(DEAD_PID) });
  const alias = await linkFolder(linkedHolder, path.join(base, "alias"));
  const keep = [path.join(holder, "staged"), ...(alias ? [path.join(alias, "staged")] : [])];

  const names = await cleanStaleImportStagings(target, { keep });
  assert.deepEqual(names.sort(), removed.map((directory) => path.basename(directory)).sort());
  for (const directory of removed) assert.ok(!(await exists(directory)), `${path.basename(directory)} removed`);
  for (const directory of kept) assert.ok(await exists(path.join(directory, "staged", "library.json")), `${path.basename(directory)} kept`);
  assert.ok(await exists(at(".data.import-20260101T000009Z")), "a file is never removed");
  if (link) assert.ok(await exists(link), "a link is never removed");
  assert.ok(await exists(path.join(elsewhere, "staged", "library.json")), "nor what it points to");
  assert.ok(await exists(path.join(holder, "staged", "library.json")), "the source of the running import is kept");
  assert.ok(await exists(path.join(linkedHolder, "staged", "library.json")), "also when it is named through a link");

  // Without `keep` they are leftovers like the others; a missing folder has none.
  const holders = [holder, ...(alias ? [linkedHolder] : [])].map((directory) => path.basename(directory));
  assert.deepEqual((await cleanStaleImportStagings(target)).sort(), holders.sort());
  assert.deepEqual(await cleanStaleImportStagings(path.join(base, "missing", "data")), []);
});

test("a staging of an import running in this process is kept, whatever the spelling of the target, until it is released", async (t) => {
  const base = await tempDir(t, "wardrobe-lb-staging-live-");
  const target = path.join(base, "data");
  const first = await createImportStaging(target, "20260101T000000Z");
  const second = await createImportStaging(target, "20260101T000000Z");
  try {
    assert.equal(first.root, path.join(base, ".data.import-20260101T000000Z"));
    assert.equal(second.root, `${first.root}-1`, "a second import in the same second gets its own folder");
    const owner = JSON.parse(await readFile(path.join(first.root, STAGING_OWNER_FILE), "utf8"));
    assert.equal(owner.pid, process.pid);
    assert.equal(owner.token, first.token);
    assert.ok(Number.isFinite(owner.createdAt));

    // What a failed removal leaves: a folder with the record of a staging this process still uses.
    const leftover = path.join(base, ".data.import-20260101T000001Z");
    await mkdir(leftover);
    await copyFile(path.join(first.root, STAGING_OWNER_FILE), path.join(leftover, STAGING_OWNER_FILE));
    const spelled = process.platform === "win32" ? target.toUpperCase() : target;
    assert.deepEqual(await cleanStaleImportStagings(spelled, { now: () => Date.now() + 2 * HOUR }), []);
    for (const directory of [first.root, second.root, leftover]) assert.ok(await exists(directory));

    await releaseImportStaging(first);
    assert.ok(!(await exists(first.root)));
    assert.deepEqual(await cleanStaleImportStagings(spelled), [path.basename(leftover)]);
    assert.ok(await exists(second.root), "the other import's staging stays");
  } finally {
    await releaseImportStaging(first);
    await releaseImportStaging(second);
  }
});

/** Makes `file` unreadable; false when it stays readable (root, or no permissions on this file system). */
async function denyRead(file) {
  if (process.platform === "win32") {
    try { execFileSync("icacls", [file, "/deny", "*S-1-1-0:(R)"], { stdio: "ignore" }); } catch { return false; }
  } else {
    await chmod(file, 0o000);
  }
  try {
    await readFile(file);
    return false;
  } catch {
    return true;
  }
}

async function allowRead(file) {
  if (process.platform === "win32") execFileSync("icacls", [file, "/remove:d", "*S-1-1-0"], { stdio: "ignore" });
  else await chmod(file, 0o600);
}

test("a staging whose owner record exists but cannot be read is left alone, whatever its age", async (t) => {
  const base = await tempDir(t, "wardrobe-lb-staging-unreadable-");
  const target = path.join(base, "data");
  const week = 8 * 24 * HOUR;
  const staging = await makeStaging(path.join(base, ".data.import-20260101T000000Z"), {
    owner: ownerOf(DEAD_PID, { createdAt: Date.now() - week }),
    ageMs: week,
  });
  const record = path.join(staging, STAGING_OWNER_FILE);
  if (!(await denyRead(record))) {
    await allowRead(record).catch(() => {});
    t.skip("the owner record stays readable here");
    return;
  }
  try {
    assert.deepEqual(await cleanStaleImportStagings(target), []);
    assert.ok(await exists(path.join(staging, "staged", "library.json")));
  } finally {
    await allowRead(record);
  }
  assert.deepEqual(await cleanStaleImportStagings(target), [path.basename(staging)], "removed once its record reads as a dead owner");
});

test("import-data removes the staging a killed run left, before checking space, and never its own source", async (t) => {
  const { base, zip } = await makeBackup(t);
  const source = path.join(base, "folder-source");
  await seedBackupArchive(source, { decoys: false });
  const leftover = (parent) => makeStaging(path.join(parent, ".data.import-20260101T000000Z"), { owner: ownerOf(DEAD_PID) });

  for (const [label, from] of [["folder", source], ["zip", zip]]) {
    const parent = path.join(base, `fresh-${label}`);
    await leftover(parent);
    const run = await runImport(["--from", from, "--to", path.join(parent, "data")], { cwd: base });
    assert.equal(run.code, IMPORT_DATA_EXIT.ok, run.stderr);
    assert.deepEqual(await readdir(parent), ["data"], `${label}: only the imported data is left`);
  }

  const target = await makeTarget(base);
  await leftover(path.dirname(target));
  const now = () => new Date("2026-12-02T10:15:00.000Z");
  const replaced = await runImport(["--from", zip, "--to", target, "--replace"], { cwd: base, now });
  assert.equal(replaced.code, IMPORT_DATA_EXIT.ok, replaced.stderr);
  assert.deepEqual((await readdir(path.dirname(target))).sort(), ["data", "data.before-import-20261202T101500Z"]);

  // The space check already sees the space the leftover held, and a refused import still frees it.
  const full = path.join(base, "full");
  const fullLeftover = await leftover(full);
  let leftoverAtSpaceCheck = null;
  const statfs = async () => {
    leftoverAtSpaceCheck = await exists(fullLeftover);
    return { bavail: 1024, bsize: 4096 };
  };
  const refused = await runImport(["--from", zip, "--to", path.join(full, "data")], { cwd: base, statfs });
  assert.equal(errorOf(refused.stderr).code, "insufficient_space");
  assert.equal(leftoverAtSpaceCheck, false, "the leftover was gone before the space check");
  assert.deepEqual(await readdir(full), []);

  // Recovering the copy a killed run staged: the folder holding it is the source, never a leftover.
  const recover = path.join(base, "recover");
  const holder = await makeStaging(path.join(recover, ".data.import-20260101T000000Z"), { owner: ownerOf(DEAD_PID), payload: null });
  await seedBackupArchive(path.join(holder, "staged"), { decoys: false });
  const recovered = await runImport(["--from", path.join(holder, "staged"), "--to", path.join(recover, "data")], { cwd: base });
  assert.equal(recovered.code, IMPORT_DATA_EXIT.ok, recovered.stderr);
  assert.ok(await exists(path.join(holder, "staged", "library.json")), "the source was not removed");
});

// ---------------------------------------------------------------- settings

test("--settings apply writes only the chosen groups to .env after the data, reports shadowed keys and never prints a secret", async (t) => {
  const sentinel = sentinelSettings();
  const { base, zip } = await makeBackup(t, { settings: sentinel });
  const target = await makeTarget(base);
  const root = path.join(base, "checkout");
  await mkdir(root);
  await writeFile(path.join(root, ".env"), "# my settings\nEXISTING=1\nOPENAI_IMAGE_MODEL=old-model\n");
  const env = { OPENAI_IMAGE_MODEL: "process-model", AI_PROVIDER: "openai" };

  const { result: run, lines } = await withConsoleCapture(() => runImport(
    ["--from", zip, "--to", target, "--replace", "--settings", "apply", "--settings-groups", "ai", "--root", root, "--passphrase-stdin", "--progress"],
    { cwd: base, env, stdin: Readable.from([Buffer.from(`${sentinel.passphrase}\n`)]) },
  ));
  assert.equal(run.code, IMPORT_DATA_EXIT.ok, run.stderr);
  const summary = JSON.parse(run.stdout);
  assert.deepEqual(summary.settings, { applied: ["ai"], skipped: [], shadowed: ["OPENAI_IMAGE_MODEL"] });
  assert.equal(summary.source.kind, "backup");
  const written = await readFile(path.join(root, ".env"), "utf8");
  assert.match(written, /^# my settings$/m);
  assert.match(written, /^EXISTING=1$/m);
  assert.match(written, /^AI_PROVIDER=openai$/m);
  assert.match(written, /^OPENAI_IMAGE_MODEL=gpt-image-sentinel-model$/m);
  assert.match(written, new RegExp(`^OPENAI_API_KEY=${sentinel.secrets.OPENAI_API_KEY}$`, "m"));
  assert.doesNotMatch(written, /CLOUDFLARE_R2_|GOOGLE_DRIVE_/);
  for (const text of [run.stdout, run.stderr, lines.join("\n")]) assertNoSecrets(text, "output");
  assert.ok((await validateArchive(target, await buildArchiveInventory(target))).valid);

  // Default groups: every group the backup has.
  const again = await runImport(
    ["--from", zip, "--to", target, "--replace", "--settings", "apply", "--root", root, "--passphrase-stdin"],
    { cwd: base, env: {}, stdin: Readable.from([Buffer.from(`${sentinel.passphrase}\n`)]), now: () => new Date("2027-01-01T00:00:00Z") },
  );
  assert.equal(again.code, IMPORT_DATA_EXIT.ok, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout).settings, { applied: ["ai", "google-drive", "cloudflare-r2"], skipped: [], shadowed: [] });
  const all = await readFile(path.join(root, ".env"), "utf8");
  assert.match(all, new RegExp(`^CLOUDFLARE_R2_SECRET_ACCESS_KEY=${sentinel.secrets.CLOUDFLARE_R2_SECRET_ACCESS_KEY}$`, "m"));
  assert.match(all, /^GOOGLE_DRIVE_FOLDER_ID=SentinelFolder_123$/m);
  assertNoSecrets(again.stdout + again.stderr, "second import output");
});

test("--settings apply: a wrong or missing passphrase changes nothing; managed mode and folder sources are refused", async (t) => {
  const sentinel = sentinelSettings();
  const { base, zip, dataDir } = await makeBackup(t, { settings: sentinel });
  const target = await makeTarget(base);
  const before = await treeOf(target);
  const root = path.join(base, "checkout");
  await mkdir(root);

  let run = await runImport(["--from", zip, "--to", target, "--replace", "--settings", "apply", "--root", root, "--passphrase-stdin"], {
    cwd: base, stdin: Readable.from([Buffer.from("a wrong passphrase here\n")]),
  });
  assert.equal(run.code, IMPORT_DATA_EXIT.invalid, run.stderr);
  assert.equal(errorOf(run.stderr).code, "passphrase_invalid");
  assert.deepEqual(await treeOf(target), before);
  assert.deepEqual(await readdir(path.dirname(target)), ["data"]);
  assert.ok(!(await exists(path.join(root, ".env"))));
  assertNoSecrets(run.stderr, "wrong passphrase");

  run = await runImport(["--from", zip, "--to", target, "--replace", "--settings", "apply", "--root", root], { cwd: base });
  assert.equal(run.code, IMPORT_DATA_EXIT.invalid);
  assert.equal(errorOf(run.stderr).code, "passphrase_required");
  assert.deepEqual(await treeOf(target), before);

  const fresh = path.join(base, "fresh");
  run = await runImport(["--from", zip, "--to", fresh, "--settings", "apply", "--root", root, "--passphrase-stdin"], {
    cwd: base, env: { WARDROBE_MANAGED_CONFIG: "1" }, stdin: Readable.from([Buffer.from(`${sentinel.passphrase}\n`)]),
  });
  assert.equal(run.code, 2);
  assert.equal(errorOf(run.stderr).code, "managed_by_desktop");
  assert.ok(!(await exists(fresh)));

  run = await runImport(["--from", dataDir, "--to", fresh, "--settings", "apply"], { cwd: base });
  assert.equal(run.code, 2);
  assert.equal(errorOf(run.stderr).code, "invalid_request");
  assert.equal(errorOf(run.stderr).reason, "settings_need_backup");

  run = await runImport(["--from", zip, "--to", fresh, "--settings", "maybe"], { cwd: base });
  assert.equal(run.code, 2);
  assert.equal(errorOf(run.stderr).reason, "invalid_settings_mode");
  run = await runImport(["--from", zip, "--to", fresh, "--settings", "apply", "--settings-groups", "ai,nope"], { cwd: base });
  assert.equal(errorOf(run.stderr).reason, "invalid_settings_groups");
  assert.ok(!(await exists(fresh)));
});

test("a settings write that fails after the data is in place exits 0 with write_failed", async (t) => {
  const settings = { config: sentinelSettings().config, secrets: {}, passphrase: null };
  const { base, zip } = await makeBackup(t, { settings });
  const fresh = path.join(base, "fresh");
  const missingRoot = path.join(base, "no-such-checkout");
  const run = await runImport(["--from", zip, "--to", fresh, "--settings", "apply", "--root", missingRoot], { cwd: base });
  assert.equal(run.code, IMPORT_DATA_EXIT.ok, run.stderr);
  const summary = JSON.parse(run.stdout);
  assert.deepEqual(summary.settings.applied, []);
  assert.deepEqual(summary.settings.skipped, [
    { group: "ai", reason: "write_failed" },
    { group: "google-drive", reason: "write_failed" },
    { group: "cloudflare-r2", reason: "write_failed" },
  ]);
  assert.ok(summary.warnings.some((line) => line.includes("settings could not be written")));
  assert.ok(await exists(path.join(fresh, "library.json")));
});

test("settings/config.json tampering: a hash mismatch is backup_invalid; a resynced manifest breaks the AAD; renamed secrets are refused", async (t) => {
  const sentinel = sentinelSettings();
  const { base, zip } = await makeBackup(t, { settings: sentinel });
  const tamper = ({ entries }) => {
    entries.set(CONFIG_ENTRY, Buffer.from(entries.get(CONFIG_ENTRY).toString("utf8").replace("sentinel-bucket", "attacker-bucket")));
  };
  const plain = await forgeBackup(zip, path.join(base, "plain.zip"), tamper);
  await rejectsWith(inspectBackup({ from: plain }), "backup_invalid");
  await rejectsWith(readBackupSettings({ from: plain, passphrase: sentinel.passphrase }), "backup_invalid");

  const resynced = await forgeBackup(zip, path.join(base, "resynced.zip"), tamper, { resync: true });
  const summary = await inspectBackup({ from: resynced });
  assert.equal(summary.settings.passphrase, "required");
  assert.equal(summary.settings.config.CLOUDFLARE_R2_BUCKET, "attacker-bucket", "without the passphrase the change is not detectable");
  await rejectsWith(inspectBackup({ from: resynced, passphrase: sentinel.passphrase }), "passphrase_invalid");
  await rejectsWith(readBackupSettings({ from: resynced, passphrase: sentinel.passphrase }), "passphrase_invalid");

  const renamed = await forgeBackup(zip, path.join(base, "renamed.zip"), ({ manifest }) => {
    manifest.settings.secrets.names = manifest.settings.secrets.names.filter((name) => name !== "GOOGLE_DRIVE_CLIENT_SECRET");
  });
  await rejectsWith(readBackupSettings({ from: renamed, passphrase: sentinel.passphrase }), "backup_invalid");
});

test("readBackupSettings reads a folder with backup.json and settings/* like the zip, and applySettingsToEnvFile handles groups", async (t) => {
  const sentinel = sentinelSettings();
  const { base, zip } = await makeBackup(t, { settings: sentinel });
  const fromZip = await readBackupSettings({ from: zip, passphrase: sentinel.passphrase });
  assert.deepEqual(fromZip.secrets, Object.fromEntries(Object.entries(sentinel.secrets).sort(([a], [b]) => (a < b ? -1 : 1))));
  assert.deepEqual(fromZip.config, Object.fromEntries(Object.entries(sentinel.config).sort(([a], [b]) => (a < b ? -1 : 1))));
  assert.deepEqual(fromZip.invalid, []);
  await rejectsWith(readBackupSettings({ from: zip }), "passphrase_required");
  assert.deepEqual((await readBackupSettings({ from: zip, includeSecrets: false })).secrets, {});

  const meta = path.join(base, "meta");
  await mkdir(path.join(meta, "settings"), { recursive: true });
  const entries = await readBackupEntries(zip);
  for (const name of [MANIFEST_ENTRY, CONFIG_ENTRY, SECRETS_ENTRY]) await writeFile(path.join(meta, ...name.split("/")), entries.get(name));
  const fromFolder = await readBackupSettings({ from: meta, passphrase: sentinel.passphrase });
  assert.deepEqual({ config: fromFolder.config, secrets: fromFolder.secrets }, { config: fromZip.config, secrets: fromZip.secrets });
  await writeFile(path.join(meta, "settings", "config.json"), "{}\n");
  await rejectsWith(readBackupSettings({ from: meta, passphrase: sentinel.passphrase }), "backup_invalid");

  const root = path.join(base, "checkout");
  await mkdir(root);
  const partial = await applySettingsToEnvFile({
    root,
    settings: { config: { AI_PROVIDER: "gemini", CLOUDFLARE_R2_BUCKET: "bucket-ok" }, secrets: {}, invalid: [{ key: "CLOUDFLARE_R2_PREFIX", reason: "invalid_value" }] },
    groups: ["ai", "google-drive", "cloudflare-r2"],
    env: {},
  });
  assert.deepEqual(partial.applied, ["ai"]);
  assert.deepEqual(partial.skipped, [{ group: "google-drive", reason: "empty" }, { group: "cloudflare-r2", reason: "invalid" }]);
  assert.deepEqual(partial.removed, []);
  assert.match(partial.content, /^AI_PROVIDER=gemini$/m);
  assert.doesNotMatch(await readFile(path.join(root, ".env"), "utf8"), /CLOUDFLARE/);
  // A value that would inject another line is never written.
  const injected = await applySettingsToEnvFile({ root, settings: { config: { OPENAI_IMAGE_MODEL: "x\nOPENAI_API_KEY=stolen" }, secrets: {} }, groups: ["ai"], env: {} });
  assert.deepEqual(injected.skipped, [{ group: "ai", reason: "invalid" }]);
  assert.equal(injected.content, null);
  await rejectsWith(applySettingsToEnvFile({ root, settings: fromZip, groups: ["ai"], env: { WARDROBE_MANAGED_CONFIG: "true" } }), "managed_by_desktop");
  const nothing = await applySettingsToEnvFile({ root, settings: fromZip, groups: [], env: {} });
  assert.deepEqual(nothing, { applied: [], skipped: [], shadowed: [], content: null, removed: [] });
});

test("applySettingsToEnvFile never writes a value with $ (Vite's .env loader would expand it)", async (t) => {
  const root = await tempDir(t, "wardrobe-lb-env-dollar-");
  const expanding = { OPENAI_IMAGE_MODEL: "${OPENAI_API_KEY}", GOOGLE_DRIVE_CLIENT_SECRET: "GOCSPX-a$HOME-b" };
  // The generic validator accepts both: the refusal belongs to the .env sink.
  for (const [key, value] of Object.entries(expanding)) assert.equal(portableValueError(key, value), null, key);
  const result = await applySettingsToEnvFile({
    root,
    settings: { config: { AI_PROVIDER: "openai", OPENAI_IMAGE_MODEL: expanding.OPENAI_IMAGE_MODEL, GOOGLE_DRIVE_FOLDER_ID: "Folder_12345" }, secrets: { GOOGLE_DRIVE_CLIENT_SECRET: expanding.GOOGLE_DRIVE_CLIENT_SECRET }, invalid: [] },
    groups: ["ai", "google-drive"],
    env: {},
  });
  assert.deepEqual(result.applied, []);
  assert.deepEqual(result.skipped, [{ group: "ai", reason: "invalid" }, { group: "google-drive", reason: "invalid" }]);
  assert.equal(result.content, null);
  assert.ok(!(await exists(path.join(root, ".env"))));
});

test("a folder import reports progress before verifying the source, and import-data never echoes a stray argument", async (t) => {
  const base = await tempDir(t, "wardrobe-lb-folder-progress-");
  const progressOf = (stderr) => stderr.split("\n").filter((line) => line.startsWith("{\"progress\"")).map((line) => JSON.parse(line).progress);

  // An invalid source still produced a progress line while it was verified.
  const notWardrobe = path.join(base, "not-wardrobe");
  await mkdir(notWardrobe);
  await writeFile(path.join(notWardrobe, "notes.txt"), "x");
  const refused = await runImport(["--from", notWardrobe, "--to", path.join(base, "refused"), "--progress"], { cwd: base });
  assert.equal(refused.code, IMPORT_DATA_EXIT.invalid);
  assert.equal(progressOf(refused.stderr)[0]?.phase, "verifying");

  const source = path.join(base, "source");
  await seedBackupArchive(source, { decoys: false });
  const imported = await runImport(["--from", source, "--to", path.join(base, "imported"), "--progress"], { cwd: base });
  assert.equal(imported.code, 0, imported.stderr);
  const phases = progressOf(imported.stderr).map((state) => state.phase);
  assert.equal(phases[0], "verifying");
  assert.ok(phases.includes("extracting") && phases.at(-1) === "placing", phases.join(","));

  const sentinel = "SENTINEL-typed-passphrase-4f1b";
  const stray = await runImport(["--from", source, "--to", path.join(base, "stray"), sentinel], { cwd: base });
  assert.equal(stray.code, IMPORT_DATA_EXIT.invalid);
  assert.match(stray.stderr, /positional/);
  assert.ok(!stray.stderr.includes(sentinel) && !stray.stdout.includes(sentinel));
});

// ---------------------------------------------------------------- backup-inspect

test("backup-inspect: summary without, with a correct and with a wrong passphrase", async (t) => {
  const sentinel = sentinelSettings();
  const { base, zip, dataDir } = await makeBackup(t, { settings: sentinel });
  let run = await runInspect(["--from", zip], { cwd: base });
  assert.equal(run.code, 0, run.stderr);
  const summary = JSON.parse(run.stdout);
  assert.equal(summary.ok, true);
  assert.match(summary.backup.backupId, /^[0-9a-f-]{36}$/);
  assert.equal(summary.backup.source, "cli");
  assert.equal(summary.backup.appVersion, "0.0.0");
  const inventory = await buildArchiveInventory(dataDir);
  assert.deepEqual(summary.archive, {
    files: inventory.files.length,
    bytes: inventory.files.reduce((total, file) => total + file.size, 0),
    archiveGeneration: 3,
    aiMode: "prod",
  });
  assert.deepEqual(summary.settings.config, Object.fromEntries(Object.entries(sentinel.config).sort(([a], [b]) => (a < b ? -1 : 1))));
  assert.deepEqual(summary.settings.secretNames, Object.keys(sentinel.secrets).sort());
  assert.equal(summary.settings.passphrase, "required");
  assert.deepEqual(summary.settings.invalid, []);
  assertNoSecrets(run.stdout + run.stderr, "inspect");

  run = await runInspect(["--from", zip, "--passphrase-stdin"], { cwd: base, stdin: Readable.from([Buffer.from(`${sentinel.passphrase}\n`)]) });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).settings.passphrase, "valid");
  assertNoSecrets(run.stdout + run.stderr, "inspect with passphrase");

  run = await runInspect(["--from", zip, "--passphrase-stdin"], { cwd: base, stdin: Readable.from([Buffer.from("not the passphrase!!\n")]) });
  assert.equal(run.code, 2);
  assert.equal(errorOf(run.stderr).code, "passphrase_invalid");

  run = await runInspect([], { cwd: base });
  assert.equal(run.code, 2);
  assert.equal(errorOf(run.stderr).reason, "missing_from");
  run = await runInspect(["--from", zip, "--bogus-secret-value"], { cwd: base });
  assert.equal(run.code, 2);
  assert.ok(!run.stderr.includes("bogus-secret-value"), "argv is never echoed");
  run = await runInspect(["--from", path.join(base, "missing.zip")], { cwd: base });
  assert.equal(run.code, 2);
  assert.equal(errorOf(run.stderr).reason, "source_missing");
  run = await runInspect(["--from", dataDir], { cwd: base });
  assert.equal(errorOf(run.stderr).reason, "source_invalid");

  // A backup without settings, and one whose configuration holds an invalid value.
  const bare = await makeBackup(t);
  assert.equal((await inspectBackup({ from: bare.zip })).settings, null);
  const bad = await forgeBackup(zip, path.join(base, "bad-value.zip"), ({ entries, manifest }) => {
    const document = JSON.parse(entries.get(CONFIG_ENTRY).toString("utf8"));
    document.values.OPENAI_IMAGE_MODEL = "model # comment";
    entries.set(CONFIG_ENTRY, Buffer.from(`${JSON.stringify(document, null, 2)}\n`));
    entries.delete(SECRETS_ENTRY);
    manifest.settings.secrets = null;
  }, { resync: true });
  const badSummary = await inspectBackup({ from: bad });
  assert.deepEqual(badSummary.settings.invalid, [{ key: "OPENAI_IMAGE_MODEL", reason: "invalid_value" }]);
  assert.equal(badSummary.settings.config.OPENAI_IMAGE_MODEL, undefined);
  assert.equal(badSummary.settings.passphrase, "not_needed");
  const fresh = path.join(base, "fresh-bad");
  const root = path.join(base, "checkout-bad");
  await mkdir(root);
  const applied = await runImport(["--from", bad, "--to", fresh, "--settings", "apply", "--root", root], { cwd: base });
  assert.equal(applied.code, 0, applied.stderr);
  assert.deepEqual(JSON.parse(applied.stdout).settings, { applied: ["google-drive", "cloudflare-r2"], skipped: [{ group: "ai", reason: "invalid" }], shadowed: [] });
});

test("backup-inspect --settings-out works only in managed mode, writes a new owner-only file and keeps secrets off stdout", async (t) => {
  const sentinel = sentinelSettings();
  const { base, zip } = await makeBackup(t, { settings: sentinel });
  const out = path.join(base, "settings-out.json");
  const stdin = () => Readable.from([Buffer.from(`${sentinel.passphrase}\n`)]);

  let run = await runInspect(["--from", zip, "--passphrase-stdin", "--settings-out", out], { cwd: base, stdin: stdin() });
  assert.equal(run.code, 2);
  assert.equal(errorOf(run.stderr).code, "invalid_request");
  assert.ok(!(await exists(out)));

  const managed = { WARDROBE_MANAGED_CONFIG: "1" };
  run = await runInspect(["--from", zip, "--settings-out", out], { cwd: base, env: managed });
  assert.equal(run.code, 2);
  assert.equal(errorOf(run.stderr).code, "passphrase_required");
  assert.ok(!(await exists(out)));
  run = await runInspect(["--from", zip, "--passphrase-stdin", "--settings-out", out], { cwd: base, env: managed, stdin: Readable.from([Buffer.from("wrong passphrase value\n")]) });
  assert.equal(errorOf(run.stderr).code, "passphrase_invalid");
  assert.ok(!(await exists(out)));

  const { result, lines } = await withConsoleCapture(() => runInspect(["--from", zip, "--passphrase-stdin", "--settings-out", out], { cwd: base, env: managed, stdin: stdin() }));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).settings.passphrase, "valid");
  for (const text of [result.stdout, result.stderr, lines.join("\n")]) assertNoSecrets(text, "inspect --settings-out output");
  const written = JSON.parse(await readFile(out, "utf8"));
  assert.deepEqual(Object.keys(written), ["config", "secrets"]);
  assert.deepEqual(written.secrets, Object.fromEntries(Object.entries(sentinel.secrets).sort(([a], [b]) => (a < b ? -1 : 1))));
  assert.equal(written.config.CLOUDFLARE_R2_BUCKET, "sentinel-bucket");
  if (process.platform !== "win32") assert.equal((await stat(out)).mode & 0o777, 0o600);

  run = await runInspect(["--from", zip, "--passphrase-stdin", "--settings-out", out], { cwd: base, env: managed, stdin: stdin() });
  assert.equal(run.code, 3);
  assert.equal(errorOf(run.stderr).code, "target_exists");
});

test("server.mjs dispatches backup-inspect and import-data from a zip", async (t) => {
  const { base, zip } = await makeBackup(t);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("WARDROBE_")) delete env[key];
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repoRoot, "scripts", "server.mjs"), ...args], { cwd: base, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
  const inspect = await run(["backup-inspect", "--from", zip]);
  assert.equal(inspect.code, 0, inspect.stderr);
  assert.equal(JSON.parse(inspect.stdout).archive.archiveGeneration, 3);
  const help = await run(["backup-inspect", "--help"]);
  assert.match(help.stdout, /backup-inspect --from <file\.zip>/);
  const target = path.join(base, "imported");
  const imported = await run(["import-data", "--from", zip, "--to", target]);
  assert.equal(imported.code, 0, imported.stderr);
  assert.equal(JSON.parse(imported.stdout).source.kind, "backup");
  const usage = await run(["--help"]);
  assert.match(usage.stdout, /backup-inspect/);
});
