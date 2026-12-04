import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { LocalBackupError } from "../scripts/local-backup-format.mjs";
import { backupZipSize, MAX_ZIP_ENTRIES, openBackupZip, writeBackupZip } from "../scripts/local-backup-zip.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wardrobe-local-backup-zip-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function bufferEntry(name, bytes, { chunk = 64 * 1024 } = {}) {
  return {
    name,
    size: bytes.length,
    open: () => {
      const parts = [];
      for (let offset = 0; offset < bytes.length; offset += chunk) parts.push(bytes.subarray(offset, offset + chunk));
      return Readable.from(parts);
    },
  };
}

function patterned(size, seed = 1) {
  const bytes = Buffer.alloc(size);
  let value = seed;
  for (let index = 0; index < size; index += 1) { value = (value * 1103515245 + 12345) & 0x7fffffff; bytes[index] = value >>> 16; }
  return bytes;
}

function collector() {
  const chunks = [];
  const stream = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
  return { stream, bytes: () => Buffer.concat(chunks) };
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof LocalBackupError, `expected LocalBackupError, got ${error?.stack || error}`);
    assert.equal(error.code, code);
    return true;
  });
}

const CENTRAL_DIRECTORY_SIGNATURE = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const ZIP64_END_SIGNATURE = Buffer.from([0x50, 0x4b, 0x06, 0x06]);

test("round trip: 0 byte, 1 byte and multi-MiB entries; the precomputed size is the written size", async (t) => {
  const dir = await tempDir(t);
  const big = patterned(3 * 1024 * 1024 + 17);
  const entries = [
    bufferEntry("data/library.json", Buffer.alloc(0)),
    bufferEntry("data/imported/one.png", Buffer.from("x")),
    bufferEntry("data/imported/città/big.png", big),
    bufferEntry("backup.json", Buffer.from("{}\n")),
  ];
  const expected = backupZipSize(entries);
  const file = path.join(dir, "backup.zip");
  const progress = [];
  const result = await writeBackupZip({ output: file, entries, onProgress: (value) => progress.push(value) });
  assert.equal(result.bytes, expected);
  assert.equal((await stat(file)).size, expected);
  assert.deepEqual(result.entries.map((entry) => entry.sha256), [sha256(Buffer.alloc(0)), sha256(Buffer.from("x")), sha256(big), sha256(Buffer.from("{}\n"))]);
  assert.deepEqual(progress.at(-1), { doneFiles: 4, doneBytes: 1 + big.length + 3 });
  assert.ok(progress.length > 4, "progress is reported while data flows");

  const zip = await openBackupZip(file);
  t.after(() => zip.close());
  assert.deepEqual([...zip.entries.keys()], entries.map((entry) => entry.name));
  assert.deepEqual(zip.entries.get("data/imported/città/big.png"), { size: big.length, compressedSize: big.length, method: 0, encrypted: false });
  assert.deepEqual(await zip.readBuffer("backup.json"), Buffer.from("{}\n"));
  const out = path.join(dir, "out");
  for (const [index, entry] of entries.entries()) {
    const destination = path.join(out, ...entry.name.split("/"));
    const digest = await zip.extractTo(entry.name, destination, { size: entry.size, sha256: result.entries[index].sha256 });
    assert.deepEqual(digest, { size: entry.size, sha256: result.entries[index].sha256 });
    assert.equal(sha256(await readFile(destination)), result.entries[index].sha256);
  }
  await zip.close();
});

test("the same entries always produce the same bytes", async () => {
  const entries = () => [bufferEntry("data/a.png", Buffer.from("alpha")), bufferEntry("data/b.png", patterned(5000))];
  const first = collector();
  const second = collector();
  await writeBackupZip({ output: first.stream, entries: entries() });
  await writeBackupZip({ output: second.stream, entries: entries() });
  assert.ok(first.bytes().equals(second.bytes()));
  assert.equal(first.bytes().length, backupZipSize(entries()));
});

test("entries are opened lazily, one at a time, after the previous digest is known", async (t) => {
  const dir = await tempDir(t);
  const count = 600;
  const files = [];
  for (let index = 0; index < count; index += 1) {
    const file = path.join(dir, `f${index}.png`);
    await writeFile(file, `content-${index}`);
    files.push({ file, size: Buffer.byteLength(`content-${index}`) });
  }
  let open = 0;
  let maxOpen = 0;
  const opened = [];
  const completed = [];
  const entries = files.map(({ file, size }, index) => ({
    name: `data/imported/f${index}.png`,
    size,
    open: () => {
      assert.equal(completed.length, index, "an entry opens only after the previous one is complete");
      opened.push(index);
      open += 1;
      maxOpen = Math.max(maxOpen, open);
      const stream = createReadStream(file);
      stream.once("close", () => { open -= 1; });
      return stream;
    },
  }));
  // A last entry built from the digests reported before it is opened, like the manifest.
  const digests = [];
  const manifestBody = () => Buffer.from(JSON.stringify(digests.map((digest) => digest.sha256)));
  const manifestSize = Buffer.byteLength(JSON.stringify(files.map(() => "0".repeat(64))));
  entries.push({ name: "backup.json", size: manifestSize, open: () => Readable.from([manifestBody()]) });

  const sized = backupZipSize(entries);
  assert.equal(opened.length, 0, "computing the size opens nothing");
  const sink = collector();
  const result = await writeBackupZip({
    output: sink.stream,
    entries,
    onEntry: (digest) => {
      if (digest.index < count) { completed.push(digest.index); digests.push(digest); }
    },
  });
  assert.equal(result.bytes, sized);
  assert.equal(maxOpen, 1);
  assert.equal(opened.length, count);

  const file = path.join(dir, "lazy.zip");
  await writeFile(file, sink.bytes());
  const zip = await openBackupZip(file);
  t.after(() => zip.close());
  const manifest = JSON.parse((await zip.readBuffer("backup.json")).toString("utf8"));
  assert.equal(manifest.length, count);
  assert.equal(manifest[5], sha256(Buffer.from("content-5")));
  await zip.close();
});

test("forced Zip64 records are sized exactly and read back", async (t) => {
  const dir = await tempDir(t);
  const entries = [bufferEntry("data/library.json", Buffer.from("[]")), bufferEntry("data/imported/a.png", patterned(70_000))];
  const plain = backupZipSize(entries);
  const forced = backupZipSize(entries, { forceZip64: true });
  assert.ok(forced > plain);
  const file = path.join(dir, "zip64.zip");
  const result = await writeBackupZip({ output: file, entries, forceZip64: true });
  assert.equal(result.bytes, forced);
  const bytes = await readFile(file);
  assert.equal(bytes.length, forced);
  assert.ok(bytes.includes(ZIP64_END_SIGNATURE), "the Zip64 end of central directory record is present");
  const zip = await openBackupZip(file);
  t.after(() => zip.close());
  assert.equal(zip.entries.get("data/imported/a.png").size, 70_000);
  const digest = await zip.extractTo("data/imported/a.png", path.join(dir, "a.png"), { size: 70_000, sha256: sha256(patterned(70_000)) });
  assert.equal(digest.size, 70_000);
  await zip.close();
});

test("a failing entry destroys the output before the central directory and removes the file", async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, "broken.zip");
  const failing = {
    name: "data/imported/b.png",
    size: 200_000,
    open: () => new Readable({
      read() {
        if (this.sent) { this.destroy(new Error("disk read failed")); return; }
        this.sent = true;
        this.push(Buffer.alloc(100_000, 1));
      },
    }),
  };
  await assert.rejects(writeBackupZip({ output: file, entries: [bufferEntry("data/a.png", Buffer.from("a")), failing] }), /disk read failed/);
  await assert.rejects(stat(file), { code: "ENOENT" });

  const sink = collector();
  let destroyed = false;
  sink.stream.once("close", () => { destroyed = true; });
  await assert.rejects(writeBackupZip({ output: sink.stream, entries: [bufferEntry("data/a.png", Buffer.from("a")), failing] }), /disk read failed/);
  assert.ok(destroyed, "a caller's stream is destroyed");
  assert.ok(!sink.bytes().includes(CENTRAL_DIRECTORY_SIGNATURE));
  assert.ok(!sink.bytes().includes(END_OF_CENTRAL_DIRECTORY_SIGNATURE));
});

test("an entry that yields fewer or more bytes than declared fails with archive_changed", async (t) => {
  const dir = await tempDir(t);
  const shorter = { name: "data/a.png", size: 10, open: () => Readable.from([Buffer.from("12345")]) };
  const longer = { name: "data/a.png", size: 3, open: () => Readable.from([Buffer.from("12345")]) };
  for (const entry of [shorter, longer]) {
    const file = path.join(dir, "changed.zip");
    await rejectsWith(writeBackupZip({ output: file, entries: [entry, bufferEntry("backup.json", Buffer.from("{}"))] }), "archive_changed");
    await assert.rejects(stat(file), { code: "ENOENT" });
    const sink = collector();
    await rejectsWith(writeBackupZip({ output: sink.stream, entries: [entry] }), "archive_changed");
    assert.ok(!sink.bytes().includes(CENTRAL_DIRECTORY_SIGNATURE));
  }
  const missing = { name: "data/gone.png", size: 4, open: () => { throw Object.assign(new Error("ENOENT: gone"), { code: "ENOENT" }); } };
  await assert.rejects(writeBackupZip({ output: path.join(dir, "missing.zip"), entries: [missing] }), { code: "ENOENT" });
  await assert.rejects(stat(path.join(dir, "missing.zip")), { code: "ENOENT" });
});

test("an aborted signal cancels the write and removes the partial file", async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, "aborted.zip");
  const controller = new AbortController();
  const endless = {
    name: "data/imported/big.png",
    size: 50 * 1024 * 1024,
    open: () => new Readable({ read() { this.push(Buffer.alloc(64 * 1024)); } }),
  };
  let aborted = false;
  const write = writeBackupZip({
    output: file,
    entries: [endless],
    signal: controller.signal,
    onProgress: ({ doneBytes }) => { if (!aborted && doneBytes > 1024 * 1024) { aborted = true; controller.abort(); } },
  });
  await rejectsWith(write, "cancelled");
  await assert.rejects(stat(file), { code: "ENOENT" });
  const already = new AbortController();
  already.abort();
  await rejectsWith(writeBackupZip({ output: path.join(dir, "never.zip"), entries: [endless], signal: already.signal }), "cancelled");
  await assert.rejects(stat(path.join(dir, "never.zip")), { code: "ENOENT" });
});

test("an existing output file is target_exists and stays untouched", async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, "exists.zip");
  await writeFile(file, "keep me");
  await rejectsWith(writeBackupZip({ output: file, entries: [bufferEntry("data/a.png", Buffer.from("a"))] }), "target_exists");
  assert.equal(await readFile(file, "utf8"), "keep me");
});

test("invalid entry lists are refused before anything is written", async () => {
  const sink = collector();
  await assert.rejects(writeBackupZip({ output: sink.stream, entries: [bufferEntry("../a.png", Buffer.from("a"))] }), TypeError);
  await assert.rejects(writeBackupZip({ output: sink.stream, entries: [bufferEntry("data\\a.png", Buffer.from("a"))] }), TypeError);
  await assert.rejects(writeBackupZip({ output: sink.stream, entries: [bufferEntry("data/a.png", Buffer.from("a")), bufferEntry("data/a.png", Buffer.from("b"))] }), TypeError);
  await assert.rejects(writeBackupZip({ output: sink.stream, entries: [{ name: "data/a.png", size: -1, open: () => Readable.from([]) }] }), TypeError);
  assert.throws(() => backupZipSize([{ name: "data/a.png", size: 1.5 }]), TypeError);
  assert.throws(() => backupZipSize(Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, index) => ({ name: `data/${index}.png`, size: 0 }))), (error) => error.code === "backup_too_large");
  assert.equal(sink.bytes().length, 0);
});

// ------------------------------------------------------------ hostile zips

/**
 * A minimal zip writer for hostile fixtures: every field is under the test's
 * control. `entries`: `{ name, data, method, flags, external, compressedSize,
 * uncompressedSize, versionMadeBy }`.
 */
function rawZip(entries, { entryCountOverride } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, "utf8");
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
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5821, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.versionMadeBy ?? ((3 << 8) | 20), 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5821, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((entry.external ?? ((0o100644 << 16) >>> 0)) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, stored);
    centrals.push(central, name);
    offset += local.length + name.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entryCountOverride ?? entries.length, 8);
  end.writeUInt16LE(entryCountOverride ?? entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

async function treeOf(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) found.push(path.relative(dir, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join("/"));
  }
  return found.sort();
}

test("the hand-made zip writer produces zips the reader accepts (control case)", async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, "ok.zip");
  await writeFile(file, rawZip([{ name: "data/library.json", data: Buffer.from("[]") }, { name: "backup.json", data: Buffer.from("{}") }]));
  const zip = await openBackupZip(file);
  assert.deepEqual([...zip.entries.keys()], ["data/library.json", "backup.json"]);
  const destination = path.join(dir, "out", "data", "library.json");
  assert.deepEqual(await zip.extractTo("data/library.json", destination, { size: 2, sha256: sha256(Buffer.from("[]")) }), { size: 2, sha256: sha256(Buffer.from("[]")) });
  await zip.close();
});

test("hostile zips are refused with backup_invalid and nothing is written outside the extraction directory", async (t) => {
  const dir = await tempDir(t);
  const inputs = path.join(dir, "inputs");
  const extraction = path.join(dir, "extract");
  await mkdir(inputs);
  await mkdir(extraction);
  const png = Buffer.from("not really a png");
  const cases = {
    "path traversal": [{ name: "data/../../evil.png", data: png }],
    "absolute path": [{ name: "/tmp/evil.png", data: png }],
    "drive letter": [{ name: "C:/evil.png", data: png }],
    backslash: [{ name: "data\\..\\evil.png", data: png }],
    "empty segment": [{ name: "data//evil.png", data: png }],
    "dot segment": [{ name: "data/./evil.png", data: png }],
    "deflate entry": [{ name: "data/imported/a.png", data: Buffer.alloc(4096, 7), method: 8 }],
    "other compression method": [{ name: "data/imported/a.png", data: png, method: 12, compressedSize: png.length }],
    "encrypted entry": [{ name: "data/imported/a.png", data: Buffer.concat([Buffer.alloc(12), png]), flags: 0x1, uncompressedSize: png.length }],
    "strong encryption flag": [{ name: "data/imported/a.png", data: png, flags: 0x41 | 0x1, uncompressedSize: png.length - 12 }],
    symlink: [{ name: "data/imported/link.png", data: Buffer.from("../../../etc/passwd"), external: ((0o120777 << 16) >>> 0) }],
    "directory entry": [{ name: "data/imported/", data: Buffer.alloc(0), external: ((0o40755 << 16) >>> 0) | 0x10 }],
    "dos directory attribute": [{ name: "data/imported/dir", data: Buffer.alloc(0), external: 0x10, versionMadeBy: 20 }],
    duplicate: [{ name: "data/imported/a.png", data: png }, { name: "data/imported/a.png", data: png }],
    "case-insensitive duplicate": [{ name: "data/imported/a.png", data: png }, { name: "data/imported/A.png", data: png }],
    "non-ASCII case-folded duplicate": [{ name: "data/imported/straße.png", data: png }, { name: "data/imported/STRASSE.png", data: png }],
    "micro sign and mu": [{ name: "data/imported/\u00b5.png", data: png }, { name: "data/imported/\u03bc.png", data: png }],
    "stored size mismatch": [{ name: "data/imported/a.png", data: png, uncompressedSize: png.length + 5 }],
    "entries claim more than the file": [{ name: "data/imported/a.png", data: png, compressedSize: 900_000_000, uncompressedSize: 900_000_000 }],
  };
  for (const [label, entries] of Object.entries(cases)) {
    const file = path.join(inputs, `${label.replace(/[^a-z]+/gi, "-")}.zip`);
    await writeFile(file, rawZip(entries));
    await assert.rejects(openBackupZip(file), (error) => {
      assert.ok(error instanceof LocalBackupError, `${label}: expected LocalBackupError, got ${error?.stack || error}`);
      assert.equal(error.code, "backup_invalid", label);
      assert.ok(Array.isArray(error.details.errors) && error.details.errors.length, label);
      return true;
    });
  }
  const notZip = path.join(inputs, "not-a-zip.zip");
  await writeFile(notZip, "PK definitely not a zip");
  await rejectsWith(openBackupZip(notZip), "backup_invalid");
  const tooMany = path.join(inputs, "too-many.zip");
  await writeFile(tooMany, rawZip([{ name: "data/a.png", data: png }], { entryCountOverride: 0xffff }));
  await rejectsWith(openBackupZip(tooMany), "backup_too_large");
  await assert.rejects(openBackupZip(path.join(inputs, "missing.zip")), { code: "ENOENT" });

  assert.deepEqual(await treeOf(extraction), []);
  const top = (await readdir(dir)).sort();
  assert.deepEqual(top, ["extract", "inputs"]);
  assert.ok((await readdir(inputs)).every((name) => name.endsWith(".zip")));
});

test("extraction checks the manifest size and digest, never overwrites, and removes partial files", async (t) => {
  const dir = await tempDir(t);
  const body = patterned(100_000, 3);
  const file = path.join(dir, "backup.zip");
  await writeBackupZip({ output: file, entries: [bufferEntry("data/imported/a.png", body), bufferEntry("backup.json", Buffer.from("{}"))] });
  const zip = await openBackupZip(file);
  t.after(() => zip.close());
  const target = path.join(dir, "staging", "imported", "a.png");

  await rejectsWith(zip.extractTo("data/imported/a.png", target, { size: body.length + 1, sha256: sha256(body) }), "backup_invalid");
  await assert.rejects(stat(target), { code: "ENOENT" });
  await rejectsWith(zip.extractTo("data/imported/a.png", target, { size: body.length, sha256: "0".repeat(64) }), "backup_invalid");
  await assert.rejects(stat(target), { code: "ENOENT" }, "a file with the wrong digest is removed");
  await rejectsWith(zip.extractTo("data/imported/missing.png", target, { size: 1 }), "backup_invalid");

  const controller = new AbortController();
  controller.abort();
  await rejectsWith(zip.extractTo("data/imported/a.png", target, { size: body.length, sha256: sha256(body), signal: controller.signal }), "cancelled");
  await assert.rejects(stat(target), { code: "ENOENT" });

  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, "existing");
  await assert.rejects(zip.extractTo("data/imported/a.png", target, { size: body.length, sha256: sha256(body) }), { code: "EEXIST" });
  assert.equal(await readFile(target, "utf8"), "existing", "an existing file is never overwritten or removed");
  await rm(target);

  let reported = 0;
  assert.deepEqual(await zip.extractTo("data/imported/a.png", target, { size: body.length, sha256: sha256(body), onProgress: (bytes) => { reported = bytes; } }), { size: body.length, sha256: sha256(body) });
  assert.equal(reported, body.length);
  assert.ok((await readFile(target)).equals(body));

  await rejectsWith(zip.readBuffer("data/imported/a.png", { maxBytes: 1000 }), "backup_invalid");
  await zip.close();
  await assert.rejects(zip.readBuffer("backup.json"), /closed/);
});

test("a STORE entry whose bytes do not match its declared length fails extraction", async (t) => {
  const dir = await tempDir(t);
  // The central directory claims 40 bytes for the first entry, which then runs into the next local header.
  const first = Buffer.from("0123456789");
  const bytes = rawZip([
    { name: "data/imported/a.png", data: first, compressedSize: 40, uncompressedSize: 40 },
    { name: "backup.json", data: Buffer.from("{}".padEnd(60, " ")) },
  ]);
  const file = path.join(dir, "lying.zip");
  await writeFile(file, bytes);
  const zip = await openBackupZip(file);
  t.after(() => zip.close());
  const target = path.join(dir, "out", "a.png");
  await rejectsWith(zip.extractTo("data/imported/a.png", target, { size: 40, sha256: sha256(Buffer.concat([first, Buffer.alloc(30)])) }), "backup_invalid");
  await assert.rejects(stat(target), { code: "ENOENT" });
  await zip.close();
});

test("a caller's writable stream receives exactly the precomputed number of bytes", async () => {
  const entries = [bufferEntry("data/library.json", Buffer.from("[]")), bufferEntry("data/imported/x.png", patterned(123_456))];
  const through = new PassThrough();
  const chunks = [];
  through.on("data", (chunk) => chunks.push(chunk));
  const result = await writeBackupZip({ output: through, entries });
  assert.equal(result.bytes, backupZipSize(entries));
  assert.equal(Buffer.concat(chunks).length, result.bytes);
});
