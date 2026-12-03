#!/usr/bin/env node
/**
 * Installs the server's native packages for one target into
 * src-tauri/resources/server/node_modules, then removes what that target
 * never loads (other platforms' onnxruntime binaries, onnxruntime-web) and,
 * for Windows, copies the Visual C++ runtime next to the modules that import
 * it (msvc-runtime.mjs).
 *
 *   node scripts/install-native.mjs [--target aarch64-apple-darwin | x86_64-pc-windows-msvc]
 *
 * Install scripts are skipped (--ignore-scripts): sharp and onnxruntime-node
 * ship prebuilt binaries, and their scripts would act on the host platform,
 * not on the target, when cross-preparing.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  SERVER_RESOURCES_DIR, formatBytes, isMain, log, nativeDependencyVersions, pruneNativeModules,
  readAppVersion, run, serverPackageJson, targetFromArgv, treeSize,
} from "./common.mjs";
import { MSVC_REDIST_ENV, bundleMsvcRuntime, findMsvcRedist } from "./msvc-runtime.mjs";

export async function installNative({ target, dir = SERVER_RESOURCES_DIR } = {}) {
  await mkdir(dir, { recursive: true });
  const pkg = serverPackageJson({ appVersion: readAppVersion(), dependencies: nativeDependencyVersions() });
  await writeFile(path.join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  // A clean install every time: a previous run may have been for another target.
  await rm(path.join(dir, "node_modules"), { recursive: true, force: true });
  await rm(path.join(dir, "package-lock.json"), { force: true });
  await run("npm", [
    "install",
    "--omit=dev",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    "--package-lock=false",
    "--install-links=false",
    `--os=${target.os}`,
    `--cpu=${target.cpu}`,
  ], { cwd: dir, env: { ...process.env, npm_config_workspaces: "false" } });
  const nodeModules = path.join(dir, "node_modules");
  const removed = await pruneNativeModules(nodeModules, target.triple);
  const msvcRuntime = target.os === "win32" ? await addMsvcRuntime(nodeModules, target) : null;
  const bytes = await treeSize(nodeModules);
  return { dir, nodeModules, removed, msvcRuntime, bytes, dependencies: pkg.dependencies };
}

/**
 * The Visual C++ runtime comes from the build machine's Visual Studio, so a
 * Windows build needs one (the Rust toolchain does too). Preparing the
 * Windows target on another OS has nowhere to take it from: that is a
 * warning, and such a tree must not be shipped.
 */
async function addMsvcRuntime(nodeModules, target) {
  const redist = await findMsvcRedist({ cpu: target.cpu });
  if (!redist && process.platform !== "win32") {
    log(`WARNING: no Visual C++ runtime was added (this host has no Visual Studio; set ${MSVC_REDIST_ENV} to a folder with the ${target.cpu} DLLs). Do not ship this build.`);
    return null;
  }
  return bundleMsvcRuntime({ nodeModules, redist });
}

if (isMain(import.meta.url)) {
  const target = targetFromArgv();
  installNative({ target }).then(({ nodeModules, removed, msvcRuntime, bytes }) => {
    log(`native modules for ${target.triple} → ${nodeModules} (${formatBytes(bytes)}); pruned ${removed.join(", ") || "nothing"}`);
    if (msvcRuntime) log(`Visual C++ runtime ${msvcRuntime.version}: ${msvcRuntime.files.join(", ")}`);
  }, (error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
}
