/**
 * Ships the Visual C++ runtime next to the Windows native modules that need
 * it (app-local deployment).
 *
 * onnxruntime-node's `onnxruntime.dll` and `onnxruntime_binding.node` import
 * `MSVCP140.dll`, `VCRUNTIME140.dll` and friends. Windows does not ship those:
 * they come with the Visual C++ Redistributable, which a clean PC may not
 * have, and then background removal fails with "The specified module could
 * not be found". The installer is per-user and cannot install the
 * redistributable without elevation, so the DLLs are copied from the build
 * machine's Visual Studio (`VC\Redist\MSVC\<version>\x64\Microsoft.VC*.CRT`,
 * the folder Microsoft provides for exactly this) into every folder of
 * node_modules that holds a module importing them. Node loads a `.node` file
 * with the module's own folder first in the DLL search path, so the copies
 * are found before anything in System32.
 *
 * Which DLLs are needed is read from the import tables, not listed by hand:
 * an onnxruntime upgrade that starts importing another runtime DLL is picked
 * up, or fails the build when the redistributable folder does not have it.
 */
import { execFile } from "node:child_process";
import { copyFile, readFile, readdir } from "node:fs/promises";
import path from "node:path";

/** Overrides the lookup: a folder that holds the x64 runtime DLLs. */
export const MSVC_REDIST_ENV = "WARDROBE_DESKTOP_MSVC_REDIST";

const RUNTIME_DLL = /^(?:msvcp|vcruntime|concrt|vccorlib)\d+\w*\.dll$/i;

/** True for a Visual C++ runtime DLL (not the UCRT, which Windows ships). */
export function isMsvcRuntimeDll(name) {
  return RUNTIME_DLL.test(name);
}

/**
 * The DLL names in the import table of a PE image (`.dll`, `.node`, `.exe`),
 * as written in the file. Delay-loaded imports are not included. Throws when
 * `buffer` is not a PE image.
 */
export function peImports(buffer) {
  const fail = (reason) => { throw new Error(`Not a PE image: ${reason}`); };
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== 0x5a4d) fail("no MZ header");
  const pe = buffer.readUInt32LE(0x3c);
  if (pe + 24 > buffer.length || buffer.readUInt32LE(pe) !== 0x00004550) fail("no PE signature");
  const sectionCount = buffer.readUInt16LE(pe + 6);
  const optionalSize = buffer.readUInt16LE(pe + 20);
  const optional = pe + 24;
  const magic = buffer.readUInt16LE(optional);
  // The data directories follow the fixed part: 96 bytes in PE32, 112 in PE32+.
  const directories = optional + (magic === 0x20b ? 112 : magic === 0x10b ? 96 : fail(`unknown optional header ${magic.toString(16)}`));
  const directoryCount = buffer.readUInt32LE(directories - 4);
  if (directoryCount < 2) return [];
  const importRva = buffer.readUInt32LE(directories + 8);
  if (!importRva) return [];

  const sections = [];
  const table = optional + optionalSize;
  for (let index = 0; index < sectionCount; index += 1) {
    const at = table + index * 40;
    if (at + 40 > buffer.length) fail("truncated section table");
    sections.push({
      virtualSize: buffer.readUInt32LE(at + 8),
      virtualAddress: buffer.readUInt32LE(at + 12),
      rawSize: buffer.readUInt32LE(at + 16),
      rawOffset: buffer.readUInt32LE(at + 20),
    });
  }
  const offsetOf = (rva) => {
    for (const section of sections) {
      const size = Math.max(section.virtualSize, section.rawSize);
      if (rva >= section.virtualAddress && rva < section.virtualAddress + size) return rva - section.virtualAddress + section.rawOffset;
    }
    return fail(`address ${rva.toString(16)} is in no section`);
  };

  const names = [];
  // One 20-byte descriptor per imported DLL, ended by an empty one.
  for (let at = offsetOf(importRva); at + 20 <= buffer.length; at += 20) {
    const nameRva = buffer.readUInt32LE(at + 12);
    if (!nameRva) break;
    const start = offsetOf(nameRva);
    const end = buffer.indexOf(0, start);
    if (end < 0 || end - start > 260) fail("unterminated import name");
    names.push(buffer.toString("latin1", start, end));
  }
  return names;
}

async function listFiles(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
}

/** Every folder under `root` that holds a `.node` or `.dll` file. */
async function nativeFolders(root) {
  const found = [];
  const walk = async (dir) => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (entries.some((entry) => entry.isFile() && /\.(?:node|dll)$/i.test(entry.name))) found.push(dir);
    for (const entry of entries) if (entry.isDirectory()) await walk(path.join(dir, entry.name));
  };
  await walk(root);
  return found;
}

/**
 * The runtime DLLs the native modules in `dir` import and that are not in
 * `dir`, lowercase and sorted. DLLs already present are followed too (the
 * runtime DLLs import one another).
 */
async function missingIn(dir) {
  const present = new Map((await listFiles(dir)).map((name) => [name.toLowerCase(), name]));
  const missing = new Set();
  const seen = new Set();
  const queue = [...present.keys()].filter((name) => /\.(?:node|dll)$/.test(name));
  while (queue.length) {
    const name = queue.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    let imports;
    try { imports = peImports(await readFile(path.join(dir, present.get(name)))); } catch { continue; }
    for (const imported of imports) {
      const lower = imported.toLowerCase();
      if (!isMsvcRuntimeDll(lower)) continue;
      if (present.has(lower)) queue.push(lower);
      else missing.add(lower);
    }
  }
  return [...missing].sort();
}

/**
 * `[{ dir, dlls }]` for every folder under `nodeModules` whose native modules
 * import Visual C++ runtime DLLs that are not next to them. Empty when the
 * app-local runtime is complete (or nothing needs one).
 */
export async function missingMsvcRuntime(nodeModules) {
  const out = [];
  for (const dir of await nativeFolders(nodeModules)) {
    const dlls = await missingIn(dir);
    if (dlls.length) out.push({ dir, dlls });
  }
  return out;
}

function capture(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { windowsHide: true }, (error, stdout) => resolve(error ? "" : String(stdout)));
  });
}

function compareVersions(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] || 0) - (right[index] || 0);
    if (diff) return diff;
  }
  return 0;
}

/** `<redist>\x64\Microsoft.VC*.CRT`, or null when `redist` has none. */
async function crtFolderIn(redist, cpu) {
  let entries;
  try { entries = await readdir(path.join(redist, cpu), { withFileTypes: true }); } catch { return null; }
  const crt = entries.find((entry) => entry.isDirectory() && /^Microsoft\.VC\d+\.CRT$/i.test(entry.name));
  return crt ? path.join(redist, cpu, crt.name) : null;
}

/**
 * The folder with the redistributable runtime DLLs for `cpu` on this
 * machine: the override, the toolset of a Visual Studio developer prompt
 * (`VCToolsRedistDir`), or the newest one of any installed Visual Studio or
 * Build Tools. Returns `{ dir, version }` or null.
 */
export async function findMsvcRedist({ cpu = "x64", env = process.env } = {}) {
  if (env[MSVC_REDIST_ENV]) return { dir: path.resolve(env[MSVC_REDIST_ENV]), version: "override" };
  if (env.VCToolsRedistDir) {
    const dir = await crtFolderIn(env.VCToolsRedistDir, cpu);
    if (dir) return { dir, version: path.basename(path.resolve(env.VCToolsRedistDir)) };
  }
  const programFiles = [env["ProgramFiles(x86)"], env.ProgramFiles].filter(Boolean);
  const installs = new Set();
  for (const base of programFiles) {
    const vswhere = path.join(base, "Microsoft Visual Studio", "Installer", "vswhere.exe");
    const listed = await capture(vswhere, ["-all", "-products", "*", "-property", "installationPath"]);
    for (const line of listed.split(/\r?\n/)) if (line.trim()) installs.add(line.trim());
    // Without vswhere: the default layout, <base>\Microsoft Visual Studio\<year>\<edition>.
    const root = path.join(base, "Microsoft Visual Studio");
    for (const year of await listDirs(root)) {
      for (const edition of await listDirs(path.join(root, year))) installs.add(path.join(root, year, edition));
    }
  }
  let best = null;
  for (const install of installs) {
    const redist = path.join(install, "VC", "Redist", "MSVC");
    for (const version of await listDirs(redist)) {
      if (!/^\d+(?:\.\d+)+$/.test(version)) continue;
      const dir = await crtFolderIn(path.join(redist, version), cpu);
      if (dir && (!best || compareVersions(version, best.version) > 0)) best = { dir, version };
    }
  }
  return best;
}

async function listDirs(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * Copies the runtime DLLs each native folder under `nodeModules` needs from
 * `redist.dir`, repeating until the copies' own imports are satisfied.
 * Returns `{ version, source, files }` (`files` relative to `nodeModules`),
 * or null when no module imports the runtime. Throws when the runtime is
 * needed and `redist` is missing or lacks a DLL.
 */
export async function bundleMsvcRuntime({ nodeModules, redist }) {
  const files = [];
  for (let round = 0; round < 8; round += 1) {
    const missing = await missingMsvcRuntime(nodeModules);
    if (!missing.length) {
      return files.length ? { version: redist.version, source: redist.dir, files: files.sort() } : null;
    }
    if (!redist) {
      const needed = [...new Set(missing.flatMap((entry) => entry.dlls))].join(", ");
      throw new Error(`The native modules need the Visual C++ runtime (${needed}), and no redistributable folder was found. `
        + "Install the Visual Studio Build Tools with the C++ workload, "
        + `or set ${MSVC_REDIST_ENV} to a folder that holds the x64 runtime DLLs.`);
    }
    const available = new Map((await listFiles(redist.dir)).map((name) => [name.toLowerCase(), name]));
    for (const { dir, dlls } of missing) {
      for (const dll of dlls) {
        if (!available.has(dll)) throw new Error(`${dll} is needed in ${dir} but ${redist.dir} does not have it.`);
        await copyFile(path.join(redist.dir, available.get(dll)), path.join(dir, dll));
        files.push(path.relative(nodeModules, path.join(dir, dll)).split(path.sep).join("/"));
      }
    }
  }
  throw new Error("The Visual C++ runtime imports did not settle.");
}
