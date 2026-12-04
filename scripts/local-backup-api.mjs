import path from "node:path";
import { archiveMaintenanceStatus, registerArchiveRecovery } from "./archive-coordinator.mjs";
import { buildArchiveInventory } from "./archive-store.mjs";
import { readAppVersion } from "./app-version.mjs";
import { cleanStaleImportStagings } from "./data-import.mjs";
import { createPrivateFileGuard } from "./google-drive-api.mjs";
import { captureExport, collectPortableSettings, LOCAL_BACKUP_DIR, streamExport, toLocalBackupError } from "./local-backup-export.mjs";
import { backupFileName, LocalBackupError, localBackupSafeError, PLACEHOLDER_SHA256 } from "./local-backup-format.mjs";
import { recoverLocalBackupImport } from "./local-backup-recovery.mjs";
import { createLocalBackupImportManager } from "./local-backup-restore.mjs";
import { isManagedConfig } from "./runtime-config.mjs";
import { isForwardedSameOriginRequest, isSameOriginRequest } from "./same-origin.mjs";

/**
 * Local backup over HTTP (docs/local-backup-implementation.md, features 05
 * and 06). Routes:
 *
 *   GET  /api/local-backup/status           { managed, archive, export, import, maintenance }
 *   POST /api/local-backup/export/check     dry-run capture: sizes, settings keys, or the error
 *   GET  /api/local-backup/export/download  the zip itself (?settings=0|1)
 *   PUT  /api/local-backup/import/upload    raw zip body -> 202 { importId, stage }
 *   POST /api/local-backup/import/confirm   { importId, actionToken, replaceConfirmed, settings } -> 202
 *   POST /api/local-backup/import/cancel    { importId? } -> { status }
 *   POST /api/local-backup/import/recover   {} -> { status: "recovered" | "idle" }
 *
 * The web import (Feature 06) is `createLocalBackupImportManager`
 * (`local-backup-restore.mjs`): it replaces the archive while the server
 * runs, under `withArchiveMaintenance`, with the swap journal of
 * `archive-transaction.mjs`. Its recovery is also the coordinator's default
 * "local-backup" recovery, so an interrupted swap is resolved before any
 * writer even when this plugin never starts; the plugin registers the same
 * function. `import/recover` runs that recovery on demand (the card's
 * "Riprova il ripristino" after `recovery_required`), exactly as a restart
 * would, and answers once it has finished.
 *
 * Rules:
 * - No response ever carries a secret, encrypted or not: the settings are
 *   collected with `includeSecrets: false`, and a request that asks for
 *   secrets is refused (`400 invalid_request`). Secrets are exported only from
 *   local channels (the `export-data` CLI and the desktop control panel).
 * - Every route is exempt from archive admission (`isAdmissionExempt`): the
 *   capture takes its own short writer lease, so a download that streams for
 *   an hour never holds one, and Drive/R2 restores are never kept waiting.
 * - One export at a time per process (`409 export_running`).
 * - `WARDROBE_MANAGED_CONFIG` (desktop app): only `status` answers (with
 *   `managed: true`); the other routes answer `409 managed_by_desktop`, the
 *   control panel › Storage owns local backups there.
 * - Shutdown: the standalone server's `shutdownSignal` (or, under Vite, the
 *   wrapped `server.close`) aborts a running download, upload or extraction;
 *   the close waits until the export's hard-link folder is removed and until
 *   a running import swap has finished (a swap is never aborted).
 *
 * Options: `env` (the settings object read before `process.env`);
 * `onEnvSaved` (the standalone server's `.env` reload, after an import applied
 * settings); `sync` (`{ r2Worker, r2Manager, driveService }` accessors the
 * import reads its preconditions from; the Drive sync state is read from the
 * data folder). For tests:
 * `appVersion`, `statusCacheMs`, `link` (passed to the capture), `swapHooks`,
 * `importHooks`, `statfs`, `processEnv` (the environment that may shadow `.env`).
 */

const ROUTE_PREFIX = "/api/local-backup/";
const STATUS_CACHE_MS = 10_000;
const MAX_BODY_BYTES = 4096;
/** The confirmation carries a passphrase (at most 1024 code points, up to 4 bytes each). */
const MAX_CONFIRM_BYTES = 16 * 1024;
/** Upload bodies the import accepts. */
const UPLOAD_TYPES = new Set(["application/zip", "application/octet-stream", "application/x-zip-compressed"]);
/** Error details that may reach the browser: paths, key names, reason codes, numbers. Never `reason` (internal codes). */
const SAFE_DETAILS = Object.freeze(["errors", "paths", "invalid", "requiredBytes", "availableBytes"]);
/** `Sec-Fetch-Site` values a download is accepted with (absent is accepted too: old browsers, curl). */
const DOWNLOAD_FETCH_SITES = new Set(["same-origin", "none"]);

function json(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(JSON.stringify(value));
}

/** `{ error: { code, message, retryable, …safe details } }`, never a value or an internal detail. */
export function localBackupErrorBody(error) {
  const safe = error instanceof LocalBackupError ? error : toLocalBackupError(error);
  const body = localBackupSafeError(safe);
  for (const key of SAFE_DETAILS) {
    if (safe.details?.[key] !== undefined) body[key] = safe.details[key];
  }
  return { error: body };
}

function sendError(res, error) {
  const safe = error instanceof LocalBackupError ? error : toLocalBackupError(error);
  if (safe.code === "internal_error") console.warn(`[local-backup] request failed: ${safe.cause?.code || safe.details?.reason || safe.cause?.name || "error"}`);
  if (res.headersSent) { res.destroy(); return; }
  json(res, safe.status || 500, localBackupErrorBody(safe));
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new LocalBackupError("invalid_request");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new LocalBackupError("invalid_request"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new LocalBackupError("invalid_request");
  return value;
}

/** `{ files, bytes }` of the archive from one enumeration with `stat` only (no hash, no lease). */
async function archiveSize(dataDir) {
  const hashCache = { get: (_relative, info) => ({ size: info.size, sha256: PLACEHOLDER_SHA256 }), set() {} };
  const inventory = await buildArchiveInventory(dataDir, { hashCache, hashFile: () => { throw new Error("unexpected read"); } });
  return { files: inventory.files.length, bytes: inventory.files.reduce((total, file) => total + file.size, 0) };
}

const closeWrapped = new WeakSet();

export function localBackupApi(options = {}) {
  let root;
  let dataDir;
  let guard;
  let appVersion = options.appVersion || null;
  const setting = (name) => options.env?.[name] || process.env[name] || "";
  const managed = () => isManagedConfig(setting);
  const statusCacheMs = Number.isFinite(options.statusCacheMs) ? options.statusCacheMs : STATUS_CACHE_MS;

  /** The web import (Feature 06), created in `configResolved`. */
  let importManager = null;

  /** The export in progress: `{ kind: "check" | "download", controller, done }`. */
  let running = null;
  let shuttingDown = false;
  let statusCache = null;

  function abortTransfers() {
    shuttingDown = true;
    running?.controller.abort();
    importManager?.abortTransfers();
  }

  /** Resolves once the running export (if any) has released its capture. */
  async function settled() {
    while (running) await running.done.catch(() => {});
  }

  function beginExport(kind) {
    if (running) throw new LocalBackupError("export_running");
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    const entry = { kind, controller: new AbortController(), done };
    if (shuttingDown) entry.controller.abort();
    running = entry;
    return {
      signal: entry.controller.signal,
      abort: () => entry.controller.abort(),
      end() {
        if (running === entry) running = null;
        statusCache = null;
        finish();
      },
    };
  }

  /** The portable settings for an HTTP export: configuration only, never a secret. */
  function exportSettings(includeSettings) {
    if (!includeSettings) return { settings: null, dropped: [] };
    const collected = collectPortableSettings({ setting, includeSecrets: false });
    return {
      settings: { config: collected.config, secrets: {}, passphrase: null },
      dropped: collected.dropped.map(({ key, reason }) => ({ key, reason })),
    };
  }

  async function statusPayload() {
    const now = Date.now();
    if (!statusCache || now - statusCache.at >= statusCacheMs) {
      let archive = null;
      try { archive = await archiveSize(dataDir); } catch { archive = null; }
      statusCache = { at: now, archive };
    }
    const maintenance = await archiveMaintenanceStatus(dataDir);
    return {
      managed: managed(),
      archive: statusCache.archive,
      export: { running: Boolean(running) },
      import: importManager ? await importManager.status().catch(() => null) : null,
      maintenance: { active: maintenance.active === true, error: typeof maintenance.error === "string" ? maintenance.error : null },
    };
  }

  async function check(req) {
    const body = await readJsonBody(req);
    const keys = Object.keys(body);
    // Secrets never travel over HTTP, not even encrypted.
    if (keys.some((key) => key !== "settings") || (body.settings !== undefined && typeof body.settings !== "boolean")) throw new LocalBackupError("invalid_request");
    const { settings, dropped } = exportSettings(body.settings === true);
    const operation = beginExport("check");
    try {
      const capture = await captureExport({ dataDir, settings, source: "web", appVersion, dryRun: true, ...(options.link ? { link: options.link } : {}) });
      return {
        ok: true,
        files: capture.files,
        bytes: capture.bytes,
        zipBytes: capture.zipBytes,
        settings: capture.settings ? { config: [...capture.settings.config], dropped } : (dropped.length ? { config: [], dropped } : null),
        warnings: [...capture.warnings],
      };
    } finally {
      operation.end();
    }
  }

  function downloadQuery(url) {
    for (const key of url.searchParams.keys()) {
      if (key !== "settings") throw new LocalBackupError("invalid_request");
    }
    const values = url.searchParams.getAll("settings");
    if (values.length > 1 || (values.length === 1 && !["0", "1"].includes(values[0]))) throw new LocalBackupError("invalid_request");
    return values[0] === "1";
  }

  async function download(req, res, url) {
    const includeSettings = downloadQuery(url);
    const { settings } = exportSettings(includeSettings);
    const operation = beginExport("download");
    const { signal } = operation;
    // The client went away (or the download was cancelled in the browser).
    const onClose = () => { if (!res.writableFinished) operation.abort(); };
    res.once("close", onClose);
    let capture = null;
    let streaming = false;
    try {
      capture = await captureExport({ dataDir, settings, source: "web", appVersion, ...(options.link ? { link: options.link } : {}) });
      if (signal.aborted || res.destroyed || res.closed) {
        res.destroy();
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${backupFileName(new Date(capture.createdAt))}"`);
      res.setHeader("Content-Length", String(capture.zipBytes));
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      streaming = true;
      await streamExport(capture, res, { signal });
    } catch (error) {
      // Before the stream: a JSON error. Once it started: a truncated
      // download, which the browser reports as failed (Content-Length is
      // exact); writeBackupZip has already destroyed the response.
      if (streaming || res.headersSent || signal.aborted) {
        const safe = toLocalBackupError(error);
        if (safe.code === "internal_error" && !signal.aborted && !res.destroyed) console.warn(`[local-backup] download failed: ${safe.cause?.code || safe.cause?.name || "error"}`);
        res.destroy();
      } else sendError(res, error);
    } finally {
      res.off("close", onClose);
      try { await capture?.release(); }
      finally { operation.end(); }
    }
  }

  function assertSameOrigin(req) {
    if (!isSameOriginRequest(req) && !isForwardedSameOriginRequest(req)) throw new LocalBackupError("cross_origin_request");
  }

  async function upload(req) {
    const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (!UPLOAD_TYPES.has(type)) throw new LocalBackupError("invalid_request");
    const header = req.headers["content-length"];
    const contentLength = typeof header === "string" && /^[0-9]{1,16}$/.test(header) ? Number(header) : NaN;
    if (!Number.isSafeInteger(contentLength) || contentLength < 1) throw new LocalBackupError("invalid_request");
    return importManager.receiveUpload(req, { contentLength });
  }

  const isText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;

  async function confirmImport(req) {
    const body = await readJsonBody(req, MAX_CONFIRM_BYTES);
    const allowed = new Set(["importId", "actionToken", "replaceConfirmed", "settings"]);
    if (Object.keys(body).some((key) => !allowed.has(key))) throw new LocalBackupError("invalid_request");
    if (!isText(body.importId, 64) || !isText(body.actionToken, 64)) throw new LocalBackupError("invalid_request");
    if (body.replaceConfirmed !== undefined && typeof body.replaceConfirmed !== "boolean") throw new LocalBackupError("invalid_request");
    let settings = null;
    if (body.settings !== undefined && body.settings !== null) {
      const value = body.settings;
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new LocalBackupError("invalid_request");
      if (Object.keys(value).some((key) => key !== "groups" && key !== "passphrase")) throw new LocalBackupError("invalid_request");
      if (!Array.isArray(value.groups) || value.groups.length > 3 || value.groups.some((group) => typeof group !== "string")) throw new LocalBackupError("invalid_request");
      if (value.passphrase !== undefined && value.passphrase !== null && typeof value.passphrase !== "string") throw new LocalBackupError("invalid_request");
      settings = { groups: value.groups, passphrase: value.passphrase ?? null };
    }
    return importManager.confirm({ importId: body.importId, actionToken: body.actionToken, replaceConfirmed: body.replaceConfirmed === true, settings });
  }

  async function cancelImport(req) {
    const body = await readJsonBody(req);
    if (Object.keys(body).some((key) => key !== "importId")) throw new LocalBackupError("invalid_request");
    if (body.importId !== undefined && !isText(body.importId, 64)) throw new LocalBackupError("invalid_request");
    return importManager.cancel({ importId: body.importId });
  }

  async function recoverImport(req) {
    const body = await readJsonBody(req);
    if (Object.keys(body).length) throw new LocalBackupError("invalid_request");
    return importManager.recover();
  }

  async function handler(req, res, next) {
    const url = new URL(req.url || "/", "http://localhost");
    if (!url.pathname.startsWith(ROUTE_PREFIX)) return next();
    const route = url.pathname.slice(ROUTE_PREFIX.length);
    const method = req.method || "GET";
    try {
      const routes = {
        status: "GET", "export/check": "POST", "export/download": "GET",
        "import/upload": "PUT", "import/confirm": "POST", "import/cancel": "POST", "import/recover": "POST",
      };
      if (!Object.prototype.hasOwnProperty.call(routes, route)) throw new LocalBackupError("not_found");
      if (method !== routes[route]) {
        res.setHeader("Allow", routes[route]);
        throw new LocalBackupError("method_not_allowed");
      }
      if (route === "status") return json(res, 200, await statusPayload());
      if (managed()) throw new LocalBackupError("managed_by_desktop");
      if (route === "export/check") {
        assertSameOrigin(req);
        return json(res, 200, await check(req));
      }
      if (route.startsWith("import/")) {
        assertSameOrigin(req);
        if (!importManager) throw new LocalBackupError("not_found");
        if (route === "import/upload") return json(res, 202, await upload(req));
        if (route === "import/confirm") return json(res, 202, await confirmImport(req));
        if (route === "import/recover") return json(res, 200, await recoverImport(req));
        return json(res, 200, await cancelImport(req));
      }
      // A plain GET (the page's <a download>): only a request the browser
      // marks as same-origin or user-initiated may start a multi-GB stream.
      const site = req.headers["sec-fetch-site"];
      if (site !== undefined && !DOWNLOAD_FETCH_SITES.has(String(site).toLowerCase())) throw new LocalBackupError("cross_origin_request");
      return await download(req, res, url);
    } catch (error) {
      // A refused or interrupted upload leaves body bytes unread: answer, then
      // close the connection instead of keeping a half-read request alive.
      if (!req.complete && !res.headersSent) {
        res.shouldKeepAlive = false;
        res.setHeader("Connection", "close");
        res.once("finish", () => req.socket?.destroy());
      }
      return sendError(res, error);
    }
  }

  function install(server) {
    server.middlewares.use(guard);
    server.middlewares.use(handler);
    const signal = server.shutdownSignal;
    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) abortTransfers();
      else signal.addEventListener("abort", abortTransfers, { once: true });
    }
    // Under Vite there is no shutdownSignal, and httpServer "close" fires only
    // once every connection has ended (never while a download streams): the
    // close wrapper aborts the download itself. In both cases it waits until
    // the export's hard-link folder is gone before the server goes on closing.
    if (typeof server.close === "function" && !closeWrapped.has(server)) {
      const closeServer = server.close;
      server.close = async function closeAfterLocalBackup(...args) {
        abortTransfers();
        await settled();
        // A running import swap is never aborted: the close waits for it.
        await importManager?.stop();
        return closeServer.apply(this, args);
      };
      closeWrapped.add(server);
    }
    server.httpServer?.once?.("close", abortTransfers);
  }

  return {
    name: "wardrobe-local-backup-api",
    apply: "serve",
    configResolved(config) {
      if (config.command === "build") return undefined;
      root = config.root;
      dataDir = path.resolve(root, setting("WARDROBE_DATA_DIR") || "data");
      appVersion ||= readAppVersion(root);
      guard = createPrivateFileGuard({
        root,
        privateDir: path.join(dataDir, LOCAL_BACKUP_DIR),
        publicDir: path.resolve(root, config.publicDir || "public"),
        buildDir: path.resolve(root, config.build?.outDir || "dist"),
      });
      importManager = createLocalBackupImportManager({
        dataDir,
        root,
        sync: options.sync || {},
        env: options.processEnv || process.env,
        onEnvSaved: typeof options.onEnvSaved === "function" ? options.onEnvSaved : null,
        managed,
        swapHooks: options.swapHooks || {},
        testHooks: options.importHooks || {},
        ...(options.statfs ? { statfs: options.statfs } : {}),
      });
      // The coordinator runs the same recovery by default; registering it
      // keeps it in this root's list like the Drive and R2 plugins.
      registerArchiveRecovery(dataDir, "local-backup", () => recoverLocalBackupImport({ dataDir }));
      // The staging folder an `import-data` left next to the data folder when
      // it was killed (the desktop app restarts this server right after its
      // import timeout). Not awaited: the start never waits for the removal.
      cleanStaleImportStagings(dataDir).catch(() => {});
      return importManager.init();
    },
    configureServer: install,
    configurePreviewServer: install,
    /** `true` while an export check or download runs. */
    isExportRunning: () => Boolean(running),
    /** The web import manager (null before `configResolved`). */
    getImportManager: () => importManager,
  };
}
