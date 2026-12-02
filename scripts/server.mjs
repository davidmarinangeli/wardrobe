#!/usr/bin/env node
/**
 * Standalone Wardrobe server: the built frontend from `dist/` plus every API
 * plugin from `scripts/api-plugins.mjs`, without Vite.
 *
 *   node scripts/server.mjs [--port 5173] [--host 127.0.0.1] [--root <dir>]
 *     [--data-dir <dir>] [--cache-dir <dir>] [--dist <dir>]
 *     [--allowed-hosts a.example,.ts.net] [--watch-stdin auto|on|off]
 *   node scripts/server.mjs import-data --from <dir> --to <dataDir> [--replace]
 *   node scripts/server.mjs import-data --from <file.zip> --to <dataDir> [--replace]
 *     [--settings apply|skip] [--settings-groups <list>] [--root <dir>] [--passphrase-stdin] [--progress]
 *   node scripts/server.mjs r2-export --to <dir>
 *   node scripts/server.mjs export-data --to <file.zip> [--data-dir <dir>] [--root <dir>]
 *     [--settings] [--secrets] [--passphrase-stdin] [--source cli|desktop] [--force] [--progress]
 *   node scripts/server.mjs backup-inspect --from <file.zip> [--passphrase-stdin] [--settings-out <file>]
 *
 * Prints `wardrobe-server listening on http://<host>:<port>` and then `READY`
 * on its own line once it accepts requests. SIGINT, SIGTERM, SIGHUP (and SIGBREAK on
 * Windows) or the end of stdin shut it down gracefully.
 */
import { fstatSync } from "node:fs";
import { access } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import connect from "connect";
import sirv from "sirv";
import { apiPlugins } from "./api-plugins.mjs";
import { readAppVersion } from "./app-version.mjs";
import { drainArchiveWriters } from "./archive-coordinator.mjs";
import { ALLOWED_HOSTS_ENV, createHostAllowlist, parseAllowedHosts } from "./host-allowlist.mjs";
import { runImportDataCli } from "./data-import.mjs";
import { CACHE_DIR_ENV, isManagedConfigValue, MANAGED_CONFIG_ENV } from "./runtime-config.mjs";
import { isCatalogBusy } from "./fs-durability.mjs";
import { parseEnvContent } from "./setup-api.mjs";

export const DEFAULT_PORT = 5173;
export const DEFAULT_HOST = "127.0.0.1";
export const READY_LINE = "READY";
export const SHUTDOWN_TIMEOUT_MS = 10_000;

// Settings the server fixes at startup (from flags or the parent process). A
// reload of .env never changes them while the server runs.
export const PINNED_ENV_KEYS = Object.freeze(["WARDROBE_DATA_DIR", CACHE_DIR_ENV, MANAGED_CONFIG_ENV, ALLOWED_HOSTS_ENV]);

// Undefined once esbuild turns this module into CommonJS (Feature 03): the
// bundle always receives --root, and defines WARDROBE_VERSION.
const moduleFile = typeof import.meta?.url === "string" ? fileURLToPath(import.meta.url) : null;
const scriptRoot = moduleFile ? path.resolve(path.dirname(moduleFile), "..") : null;

const readVersion = readAppVersion;

// Writes to stdout/stderr must never take the server down. When the parent
// that reads the pipes dies (the desktop app killed), Node does not throw:
// write() returns false and the stream emits "error" (EPIPE) on a later tick,
// which without a listener is an uncaught exception, exit 1 halfway through
// the shutdown drain. The listener stays on permanently because a stdio
// stream keeps failing on every later write. write() returning false is only
// back pressure, never a failure signal.
const guardedStreams = new WeakSet();
const brokenStreams = new WeakSet();

function guardStdioStream(stream) {
  if (!stream || typeof stream.on !== "function" || guardedStreams.has(stream)) return;
  guardedStreams.add(stream);
  stream.on("error", () => { brokenStreams.add(stream); });
}

/** Writes `text` and a newline to a stdio stream, skipping one whose reader is gone. */
export function writeLine(stream, text) {
  guardStdioStream(stream);
  if (!stream || brokenStreams.has(stream) || stream.destroyed) return;
  // A SyncWriteStream (stdio redirected to a file) throws instead of emitting.
  try { stream.write(`${text}\n`); }
  catch { brokenStreams.add(stream); }
}

function json(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(value));
}

function hookFunction(plugin, name) {
  const hook = plugin?.[name];
  if (typeof hook === "function") return hook;
  if (hook && typeof hook.handler === "function") return hook.handler;
  return null;
}

function appliesToServe(plugin, config) {
  if (!plugin || plugin.apply === "build") return false;
  if (typeof plugin.apply === "function") return Boolean(plugin.apply(config, { command: "serve", mode: config.mode, isPreview: true }));
  return true;
}

function listen(httpServer, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      httpServer.off("listening", onListening);
      if (error.code === "EADDRINUSE") reject(Object.assign(new Error(`Port ${port} is already in use on ${host}`), { code: "EADDRINUSE" }));
      else reject(error);
    };
    const onListening = () => { httpServer.off("error", onError); resolve(); };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    httpServer.listen(port, host);
  });
}

function formatUrl(host, port) {
  const display = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${display}:${port}`;
}

/**
 * Resolves every option to its final value. Flags (the `options` passed in)
 * win over environment variables, which win over defaults.
 */
export function resolveServerOptions(options = {}, env = process.env) {
  const root = path.resolve(options.root || scriptRoot || process.cwd());
  const dataDir = path.resolve(root, options.dataDir || env.WARDROBE_DATA_DIR || "data");
  const cacheDir = path.resolve(root, options.cacheDir || env.WARDROBE_CACHE_DIR || ".cache");
  const dist = path.resolve(root, options.dist || "dist");
  const port = options.port === undefined || options.port === null || options.port === "" ? DEFAULT_PORT : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid --port: ${options.port}`);
  const host = String(options.host || DEFAULT_HOST);
  const allowedHosts = parseAllowedHosts(options.allowedHosts || [], env[ALLOWED_HOSTS_ENV] || "");
  return { root, dataDir, cacheDir, dist, port, host, allowedHosts };
}

/**
 * Starts the server and resolves once it listens. The returned handle exposes
 * the bound `port`, the `url`, the shared plugin `env` (mutate it in place to
 * change settings at runtime), `close()` for a graceful shutdown and the
 * `shutdownSignal` that close() aborts first (plugins receive it too, on the
 * object passed to configurePreviewServer).
 */
export async function startServer(options = {}) {
  const baseEnv = options.env || process.env;
  const resolved = resolveServerOptions(options, baseEnv);
  const { root, dataDir, cacheDir, dist, host, allowedHosts } = resolved;
  const log = options.log || ((line) => writeLine(process.stderr, line));

  try { await access(path.join(dist, "index.html")); }
  catch { throw new Error(`Built frontend not found at ${path.join(dist, "index.html")}. Run \`npm run build\` first or pass --dist.`); }

  // One settings object shared by every plugin, like Vite's loadEnv result.
  const env = { ...baseEnv, WARDROBE_DATA_DIR: dataDir, [CACHE_DIR_ENV]: cacheDir };
  const managed = isManagedConfigValue(env[MANAGED_CONFIG_ENV]);

  // There is no Vite here to restart after the setup API writes .env, so the
  // file is parsed again and applied to the shared settings in place (and to
  // process.env too when that is where the settings came from, as under
  // `npm run start`). Keys merely missing from the file keep their current values.
  // Empty values are skipped: every setting() reader treats "" as unset, and a
  // .env seeded from .env.example holds many blank keys (OPENAI_API_KEY=,
  // GOOGLE_DRIVE_*=) that must not wipe a value from the real environment.
  //
  // `removed` lists keys a settings API deleted from the file on purpose (the
  // Cloudflare R2 "remove credentials" action): those are dropped from the
  // settings too, so the removal applies without a restart.
  function reloadEnvFile({ content, removed = [] }) {
    const values = parseEnvContent(content);
    const applied = [];
    for (const key of removed) {
      if (PINNED_ENV_KEYS.includes(key) || Object.prototype.hasOwnProperty.call(values, key)) continue;
      delete env[key];
      if (baseEnv === process.env) delete process.env[key];
    }
    for (const [key, value] of Object.entries(values)) {
      if (PINNED_ENV_KEYS.includes(key) || value === "") continue;
      env[key] = value;
      if (baseEnv === process.env) process.env[key] = value;
      applied.push(key);
    }
    return applied;
  }
  const version = readVersion(root);
  const startedAt = Date.now();

  const app = connect();
  const httpServer = http.createServer(app);
  const plugins = (options.plugins || apiPlugins({ env, onEnvSaved: reloadEnvFile }));
  const config = {
    root,
    publicDir: path.join(root, "public"),
    build: { outDir: dist },
    command: "serve",
    mode: "production",
    isProduction: true,
    base: "/",
    env: {},
  };
  const active = plugins.filter((plugin) => appliesToServe(plugin, config));

  // The port is released only once this process has really finished with the
  // data folder: a new server (the desktop app relaunched right away) must not
  // start writing the same files while this one still does. The archive
  // writers drain even when the server never listened (a failed listen).
  async function closeHttpServer() {
    await drainArchiveWriters();
    if (!httpServer.listening) return;
    await new Promise((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeIdleConnections?.();
    });
  }

  // Aborted as soon as close() starts, before it waits for the requests in
  // flight: plugins end their long transfers with it (a local backup download
  // can stream for an hour, and a paused client would otherwise hold the
  // shutdown until the forced exit). It ends transfers only: an archive swap
  // in progress is never aborted, close() waits for it.
  const shutdownController = new AbortController();

  // The object plugins receive in configurePreviewServer. googleDriveApi wraps
  // close() so its sync worker drains before the HTTP server stops (and so
  // before the archive writers drain), and hooks httpServer "close" as a
  // second stop signal.
  const previewServer = {
    config,
    middlewares: app,
    httpServer,
    shutdownSignal: shutdownController.signal,
    resolvedUrls: null,
    async close() { await closeHttpServer(); },
    printUrls() {},
    bindCLIShortcuts() {},
  };

  // Requests in flight are counted so close() lets them finish before the
  // shutdown drains anything. Once closing, every request gets a 503 on a
  // connection that closes: the port stays bound until the drain is over, and
  // /api/health says so, so a client (the desktop app) can tell "still
  // shutting down" from "ready" and wait instead of adopting this server.
  let shuttingDown = false;
  let requestsInFlight = 0;
  let idleWaiters = [];
  function requestSettled() {
    requestsInFlight -= 1;
    if (requestsInFlight > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
  function requestsIdle() {
    if (requestsInFlight === 0) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.push(resolve));
  }

  app.use(createHostAllowlist({ allowedHosts }));
  app.use((req, res, next) => {
    if (shuttingDown) {
      res.setHeader("Connection", "close");
      const pathname = new URL(req.url || "/", "http://localhost").pathname;
      if (pathname === "/api/health" && (req.method === "GET" || req.method === "HEAD")) {
        return json(res, 503, { ok: false, shuttingDown: true, version, pid: process.pid });
      }
      return json(res, 503, { error: { code: "server_shutting_down", message: "The Wardrobe server is shutting down.", retryable: true } });
    }
    requestsInFlight += 1;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      requestSettled();
    };
    res.once("finish", settle);
    res.once("close", settle);
    return next();
  });
  app.use("/api/health", (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: { code: "method_not_allowed" } });
    return json(res, 200, {
      ok: true,
      version,
      dataDir,
      cacheDir,
      managed,
      pid: process.pid,
      uptime: Math.floor((Date.now() - startedAt) / 1000),
    });
  });

  for (const plugin of active) {
    const hook = hookFunction(plugin, "configResolved");
    if (hook) await hook.call(plugin, config);
  }
  const postHooks = [];
  for (const plugin of active) {
    const hook = hookFunction(plugin, "configurePreviewServer");
    if (!hook) continue;
    const post = await hook.call(plugin, previewServer);
    if (typeof post === "function") postHooks.push(post);
  }
  for (const post of postHooks) await post();

  app.use(sirv(dist, {
    single: true,
    etag: true,
    dev: false,
    // API and image routes never fall back to index.html.
    ignores: ["^/api(/|$)", "^/_ipx(/|$)"],
  }));
  app.use((req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    if (pathname.startsWith("/api/") || pathname === "/api") return json(res, 404, { error: { code: "not_found", message: "Not found" } });
    res.statusCode = 404;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Not found");
  });
  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    log(`wardrobe-server error on ${req.method} ${req.url}: ${error?.stack || error}`);
    if (res.headersSent) { res.destroy(); return; }
    // A catalog in use is worth telling the client: it only has to retry.
    if (isCatalogBusy(error)) return json(res, 503, { error: { code: "catalog_busy", message: error.message, retryable: true } });
    json(res, Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500, { error: { code: "internal_error", message: "Internal server error" } });
  });

  try {
    await listen(httpServer, resolved.port, host);
  } catch (error) {
    await previewServer.close().catch(() => {});
    throw error;
  }
  const port = httpServer.address().port;

  let closing = null;
  return {
    ...resolved,
    port,
    url: formatUrl(host, port),
    version,
    managed,
    env,
    app,
    httpServer,
    plugins: active,
    shutdownSignal: shutdownController.signal,
    close() {
      // Stop admitting requests, end the long transfers (shutdownSignal) and
      // let the other requests in flight finish, then close: the Drive
      // wrapper drains the sync worker, closeHttpServer drains the archive
      // writers and only then releases the port.
      closing ||= (async () => {
        shuttingDown = true;
        shutdownController.abort();
        await requestsIdle();
        await previewServer.close();
      })();
      return closing;
    },
  };
}

const HELP = `Usage: node scripts/server.mjs [options]
       node scripts/server.mjs import-data --from <dir> --to <dataDir> [--replace]
       node scripts/server.mjs r2-export --to <dir>
       node scripts/server.mjs export-data --to <file.zip> [--settings] [--secrets] [--force]
       node scripts/server.mjs backup-inspect --from <file.zip> [--passphrase-stdin]

  --port <n>             Port to listen on (default ${DEFAULT_PORT}; 0 picks a free port)
  --host <addr>          Address to bind (default ${DEFAULT_HOST})
  --root <dir>           Project root plugins resolve paths against (default: repo root)
  --data-dir <dir>       Wardrobe data directory (default WARDROBE_DATA_DIR or <root>/data)
  --cache-dir <dir>      Cache directory (default WARDROBE_CACHE_DIR or <root>/.cache)
  --dist <dir>           Built frontend directory (default <root>/dist)
  --allowed-hosts <list> Extra Host names, comma separated; ".suffix" allows subdomains.
                         Merged with ${ALLOWED_HOSTS_ENV}.
  --watch-stdin <mode>   auto (default: when stdin is a pipe), on, off.
                         When on, the end of stdin shuts the server down.
  -h, --help             Show this help

Environment: ${MANAGED_CONFIG_ENV}=1 hands AI keys and the provider to the
Wardrobe desktop app, so the web UI stops writing .env.
Run "import-data --help" for the data folder and backup zip import command,
"r2-export --help" to copy the Cloudflare R2 backup into a data folder,
"export-data --help" to write a local backup zip and "backup-inspect --help"
to read one without importing it.
`;

function stdinIsPipe() {
  try {
    const type = fstatSync(0).mode & 0o170000;
    return type === 0o010000 || type === 0o140000; // FIFO (pipes on every OS) or socket (Node child_process on POSIX)
  } catch { return false; }
}

export async function main(argv = process.argv.slice(2)) {
  // A subcommand, not a flag, so the server's own flags stay strict.
  if (argv[0] === "import-data") return runImportDataCli(argv.slice(1));
  if (argv[0] === "r2-export") return (await import("./cloudflare-r2-export.mjs")).runR2ExportCli(argv.slice(1));
  if (argv[0] === "export-data") return (await import("./local-backup-export.mjs")).runExportDataCli(argv.slice(1), { appVersion: readVersion() });
  if (argv[0] === "backup-inspect") return (await import("./local-backup-import.mjs")).runBackupInspectCli(argv.slice(1));
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        port: { type: "string" },
        host: { type: "string" },
        root: { type: "string" },
        "data-dir": { type: "string" },
        "cache-dir": { type: "string" },
        dist: { type: "string" },
        "allowed-hosts": { type: "string", multiple: true },
        "watch-stdin": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    writeLine(process.stderr, `${error.message}\n\n${HELP.trimEnd()}`);
    return 2;
  }
  const flags = parsed.values;
  if (flags.help) { writeLine(process.stdout, HELP.trimEnd()); return 0; }
  const watchStdin = flags["watch-stdin"] || "auto";
  if (!["auto", "on", "off"].includes(watchStdin)) {
    writeLine(process.stderr, `Invalid --watch-stdin: ${watchStdin} (expected auto, on or off)`);
    return 2;
  }

  let server;
  try {
    server = await startServer({
      port: flags.port,
      host: flags.host,
      root: flags.root,
      dataDir: flags["data-dir"],
      cacheDir: flags["cache-dir"],
      dist: flags.dist,
      allowedHosts: flags["allowed-hosts"] || [],
    });
  } catch (error) {
    writeLine(process.stderr, `wardrobe-server failed to start: ${error?.message || error}`);
    return 1;
  }

  writeLine(process.stdout, `wardrobe-server listening on ${server.url}\n${READY_LINE}`);

  return new Promise((resolve) => {
    let shuttingDown = false;
    const shutdown = (reason) => {
      if (shuttingDown) return;
      shuttingDown = true;
      writeLine(process.stderr, `wardrobe-server shutting down (${reason})`);
      const timer = setTimeout(() => {
        writeLine(process.stderr, `wardrobe-server forced exit after ${SHUTDOWN_TIMEOUT_MS / 1000} s`);
        resolve(1);
      }, SHUTDOWN_TIMEOUT_MS);
      timer.unref?.();
      server.close().then(
        () => { clearTimeout(timer); resolve(0); },
        (error) => { clearTimeout(timer); writeLine(process.stderr, `wardrobe-server shutdown error: ${error?.stack || error}`); resolve(1); },
      );
    };
    // SIGHUP also fires on Windows when the console window closes (Windows
    // kills the process about 10 s later), so it is handled everywhere.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", ...(process.platform === "win32" ? ["SIGBREAK"] : [])]) {
      process.once(signal, () => shutdown(signal));
    }
    if (watchStdin === "on" || (watchStdin === "auto" && stdinIsPipe())) {
      process.stdin.on("data", () => {});
      process.stdin.once("end", () => shutdown("stdin closed"));
      process.stdin.once("close", () => shutdown("stdin closed"));
      process.stdin.once("error", () => shutdown("stdin error"));
      process.stdin.resume();
    }
  });
}

function invokedDirectly() {
  if (!moduleFile) return true; // bundled entry point
  const entry = process.argv[1];
  if (!entry) return false;
  const same = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  try { return same(path.resolve(entry), moduleFile); }
  catch { return false; }
}

if (invokedDirectly()) {
  main().then((code) => process.exit(code), (error) => {
    writeLine(process.stderr, `wardrobe-server crashed: ${error?.stack || error}`);
    process.exit(1);
  });
}
