#!/usr/bin/env node
/**
 * Smoke test of the packaged sidecar, run after prepare.mjs on the host target.
 *
 *   node scripts/smoke-sidecar.mjs [--port 0] [--keep] [--app <bundle>]
 *
 * --app runs the same checks against a built app instead of the prepared
 * resources: a macOS `Wardrobe.app` (Contents/MacOS/node, Contents/Resources/
 * server and web) or a Windows folder holding node.exe, server/ and web/ (such
 * as src-tauri/target/release). The release workflow uses it on the signed
 * bundle.
 *
 * 1. Loads the native modules with the packaged Node from resources/server
 *    (sharp, onnxruntime-node, @huggingface/transformers, ipx). For Windows
 *    it first checks that every Visual C++ runtime DLL they import sits next
 *    to them: the build machine has the redistributable, a user's PC may not.
 * 2. Starts binaries/node-<triple> resources/server/server.cjs exactly like the
 *    shell does (managed mode, temporary data and cache directories, piped
 *    stdin, inherited configuration stripped by the shell's rule, a working
 *    directory outside the repo).
 * 3. Waits for READY, then checks /api/health (ok, managed, paths, version)
 *    and that / serves the web app.
 * 4. Closes stdin and expects a clean exit (code 0) within 15 s.
 * 5. Starts it again and plays a vanished parent (the app killed): destroys
 *    its stdout and stderr pipes, then closes stdin, and still expects exit 0
 *    within 15 s. A broken stdio pipe must not turn the shutdown into a crash.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  SERVER_RESOURCES_DIR, WEB_RESOURCES_DIR, exists, isMain, log, nodeBinaryPath, readAppVersion, targetFromArgv,
} from "./common.mjs";
import { missingMsvcRuntime } from "./msvc-runtime.mjs";

const READY_TIMEOUT_MS = 30_000;
const EXIT_TIMEOUT_MS = 15_000;

// The same rule as `is_stripped_env_key` in src-tauri/src/sidecar.rs: no
// configuration reaches the sidecar from the environment (keys, provider,
// base URLs, Drive values, WARDROBE_* locations, NODE_OPTIONS/ENV/PATH).
// Case-insensitive everywhere here; the shell is case-sensitive off Windows,
// which only matters for names no real setup uses.
const STRIPPED_ENV_KEY = /^(?:(?:OPENAI|OPENROUTER|GEMINI|MINIMAX|GOOGLE_DRIVE|CLOUDFLARE_R2|WARDROBE)_.*|AI_PROVIDER|NODE_OPTIONS|NODE_ENV|NODE_PATH)$/i;

export function isStrippedEnvKey(key) {
  return STRIPPED_ENV_KEY.test(key);
}

/** The inherited environment without stripped keys, then `extra`. */
export function sidecarEnv(extra = {}, inherited = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (!isStrippedEnvKey(key)) env[key] = value;
  }
  return { ...env, ...extra };
}

function runCapture(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

const NATIVE_CHECK = `
const sharp = require("sharp");
const ort = require("onnxruntime-node");
(async () => {
  const transformers = await import("@huggingface/transformers");
  const ipx = await import("ipx");
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#808080" } }).png().toBuffer();
  const meta = await sharp(png).metadata();
  if (meta.width !== 4) throw new Error("sharp round trip failed");
  if (typeof ort.InferenceSession?.create !== "function") throw new Error("onnxruntime-node has no InferenceSession");
  if (!ort.listSupportedBackends?.().some((b) => b.name === "cpu")) throw new Error("onnxruntime-node has no cpu backend: " + JSON.stringify(ort.listSupportedBackends?.()));
  if (typeof transformers.pipeline !== "function" || !transformers.env) throw new Error("@huggingface/transformers did not load");
  if (typeof ipx.createIPX !== "function") throw new Error("ipx did not load");
  process.stdout.write(JSON.stringify({ sharp: sharp.versions.sharp, vips: sharp.versions.vips, ort: ort.env?.versions?.node ?? "loaded", backends: ort.listSupportedBackends().map((b) => b.name) }) + "\\n");
})().catch((error) => { process.stderr.write(String(error?.stack || error) + "\\n"); process.exit(1); });
`;

/**
 * Where the Node binary, the server bundle and the web app are: the prepared
 * resources by default, or inside a built app (`app`, see the header).
 */
export function sidecarLayout({ target, app } = {}) {
  if (!app) return { node: nodeBinaryPath(target.triple), serverDir: SERVER_RESOURCES_DIR, webDir: WEB_RESOURCES_DIR };
  const root = path.resolve(app);
  if (target.os === "darwin") {
    return {
      node: path.join(root, "Contents", "MacOS", "node"),
      serverDir: path.join(root, "Contents", "Resources", "server"),
      webDir: path.join(root, "Contents", "Resources", "web"),
    };
  }
  return { node: path.join(root, `node${target.exe}`), serverDir: path.join(root, "server"), webDir: path.join(root, "web") };
}

/** Spawns the sidecar; `ready` resolves on READY, `exited` on exit. */
function launchSidecar(node, args, options) {
  const child = spawn(node, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
  const lines = [];
  let url = null;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no READY line within ${READY_TIMEOUT_MS / 1000} s`)), READY_TIMEOUT_MS);
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        lines.push(`out: ${line}`);
        const match = /^wardrobe-server listening on (http:\/\/\S+)$/.exec(line);
        if (match) url = match[1];
        if (line === "READY") { clearTimeout(timer); resolve(url); }
      }
    });
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`server exited with ${code} before READY`)); });
  });
  child.stderr.on("data", (chunk) => { for (const line of String(chunk).split(/\r?\n/)) if (line) lines.push(`err: ${line}`); });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  return { child, ready, exited, lines };
}

/** Resolves with the exit, or null after EXIT_TIMEOUT_MS (the child is then killed). */
async function exitWithin(child, exited) {
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), EXIT_TIMEOUT_MS).unref());
  const exit = await Promise.race([exited, timeout]);
  if (!exit) child.kill();
  return exit;
}

async function checkNativeModules(node, serverDir) {
  const result = await runCapture(node, ["-e", NATIVE_CHECK], { cwd: serverDir, env: sidecarEnv() });
  if (result.code !== 0) throw new Error(`native module check failed (exit ${result.code}):\n${result.stderr}${result.stdout}`);
  log(`native modules load with the packaged node: ${result.stdout.trim()}`);
}

export async function smoke({ target, port = 0, keep = false, app } = {}) {
  const { node, serverDir, webDir } = sidecarLayout({ target, app });
  const serverScript = path.join(serverDir, "server.cjs");
  for (const required of [node, serverScript, path.join(serverDir, "node_modules"), path.join(webDir, "index.html")]) {
    if (!await exists(required)) throw new Error(`${required} is missing. ${app ? `Is ${app} a built Wardrobe app?` : "Run node scripts/prepare.mjs first."}`);
  }
  const version = (await runCapture(node, ["--version"], { env: sidecarEnv() })).stdout.trim();
  log(`packaged node ${version} at ${node}`);

  const work = await mkdtemp(path.join(os.tmpdir(), "wardrobe-smoke-"));
  const dataDir = path.join(work, "data");
  const cacheDir = path.join(work, "cache");
  try {
    if (target.os === "win32") {
      const missing = await missingMsvcRuntime(path.join(serverDir, "node_modules"));
      if (missing.length) {
        const list = missing.map(({ dir, dlls }) => `${dir}: ${dlls.join(", ")}`).join("; ");
        throw new Error(`the Visual C++ runtime is not next to the native modules that import it (${list}). Run node scripts/prepare.mjs on Windows.`);
      }
      log("the Visual C++ runtime the native modules import is app-local");
    }
    await checkNativeModules(node, serverDir);
    const args = [
      serverScript,
      "--port", String(port),
      "--host", "127.0.0.1",
      "--root", serverDir,
      "--dist", webDir,
      "--data-dir", dataDir,
      "--cache-dir", cacheDir,
      "--watch-stdin", "on",
    ];
    const options = { cwd: work, env: sidecarEnv({ WARDROBE_MANAGED_CONFIG: "1" }) };
    const { child, ready, exited, lines } = launchSidecar(node, args, options);
    try {
      const url = await ready;
      if (!url) throw new Error("no listening line before READY");
      const health = await (await fetch(`${url}/api/health`)).json();
      log(`health: ${JSON.stringify(health)}`);
      const expectedVersion = readAppVersion();
      const failures = [];
      if (health.ok !== true) failures.push("ok is not true");
      if (health.managed !== true) failures.push("managed is not true");
      if (path.resolve(health.dataDir) !== path.resolve(dataDir)) failures.push(`dataDir ${health.dataDir} != ${dataDir}`);
      if (path.resolve(health.cacheDir) !== path.resolve(cacheDir)) failures.push(`cacheDir ${health.cacheDir} != ${cacheDir}`);
      if (health.version !== expectedVersion) failures.push(`version ${health.version} != ${expectedVersion}`);
      const index = await fetch(`${url}/`);
      const html = await index.text();
      if (index.status !== 200 || !html.includes("<div id=\"root\"")) failures.push(`/ answered ${index.status} without the app root`);
      const expectedHtml = await readFile(path.join(webDir, "index.html"), "utf8");
      if (html !== expectedHtml) failures.push(`/ does not serve ${path.join(webDir, "index.html")}`);
      const providers = await (await fetch(`${url}/api/setup/providers`)).json();
      if (providers.managed !== true) failures.push("/api/setup/providers is not managed");
      if (failures.length) throw new Error(`health checks failed: ${failures.join("; ")}`);
    } catch (error) {
      child.kill();
      throw new Error(`${error.message}\n--- sidecar output ---\n${lines.join("\n")}`);
    }
    child.stdin.end();
    const exit = await exitWithin(child, exited);
    if (!exit) throw new Error(`server did not exit within ${EXIT_TIMEOUT_MS / 1000} s after stdin closed`);
    if (exit.code !== 0) throw new Error(`server exited with ${exit.code ?? exit.signal} after stdin closed\n${lines.join("\n")}`);
    log("sidecar stopped cleanly after stdin closed (exit 0)");

    // The app killed: nobody reads stdout/stderr any more, then stdin ends.
    const orphan = launchSidecar(node, args, options);
    try { await orphan.ready; }
    catch (error) {
      orphan.child.kill();
      throw new Error(`${error.message} (second start)\n--- sidecar output ---\n${orphan.lines.join("\n")}`);
    }
    orphan.child.stdout.destroy();
    orphan.child.stderr.destroy();
    orphan.child.stdin.end();
    const orphanExit = await exitWithin(orphan.child, orphan.exited);
    if (!orphanExit) throw new Error(`server with a vanished parent did not exit within ${EXIT_TIMEOUT_MS / 1000} s`);
    if (orphanExit.code !== 0) throw new Error(`server with a vanished parent exited with ${orphanExit.code ?? orphanExit.signal} instead of 0\n${orphan.lines.join("\n")}`);
    log(`sidecar with a vanished parent (stdout/stderr gone, then stdin closed) stopped cleanly (exit 0). Smoke test passed for ${target.triple}${app ? ` (${app})` : ""}.`);
    return { health: true };
  } finally {
    if (!keep) await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else log(`kept ${work}`);
  }
}

if (isMain(import.meta.url)) {
  const index = process.argv.indexOf("--port");
  const port = index > 0 ? Number(process.argv[index + 1]) : 0;
  const appIndex = process.argv.indexOf("--app");
  const app = appIndex > 0 ? process.argv[appIndex + 1] : undefined;
  if (appIndex > 0 && (!app || app.startsWith("--"))) throw new Error("--app needs a path");
  smoke({ target: targetFromArgv(), port, keep: process.argv.includes("--keep"), app }).catch((error) => {
    process.stderr.write(`smoke test failed: ${error?.stack || error}\n`);
    process.exit(1);
  });
}
