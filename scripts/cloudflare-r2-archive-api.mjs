import path from "node:path";
import { readFile } from "node:fs/promises";
import { readCloudflareR2Config } from "../shared/cloudflare-r2-config.mjs";
import { archiveMaintenanceStatus, ArchiveMaintenanceError, registerArchiveRecovery } from "./archive-coordinator.mjs";
import { createR2Client } from "./cloudflare-r2-client.mjs";
import { getR2SyncWorker, r2SyncSafeError } from "./cloudflare-r2-sync.mjs";
import { createR2ArchiveManager } from "./cloudflare-r2-archive.mjs";
import { isForwardedSameOriginRequest, isSameOriginRequest } from "./same-origin.mjs";

/**
 * Cloudflare R2 backup, sync and restore routes (docs/cloudflare-r2-*.md).
 * The settings (config, verify, status envelope) belong to
 * `cloudflareR2SettingsApi`; this plugin owns the sync worker and fills the
 * envelope's `backup`, `restore` and `archiveGeneration` through
 * `archiveStatus()`, which the settings plugin calls.
 *
 * Routes, all POST, same-origin (or through a same-origin reverse proxy),
 * JSON object body, exempt from archive admission (they take maintenance
 * themselves):
 *   /api/cloudflare-r2/archive/sync-now
 *   /api/cloudflare-r2/archive/disable
 *   /api/cloudflare-r2/archive/activation/preview | activation/choice
 *   /api/cloudflare-r2/archive/restore/preview | restore/confirm | restore/resume | restore/abandon
 *
 * Options: `env`, `drivePlugin` (the googleDriveApi instance: only
 * `getSyncWorker()` → `getSafeStatus()` / `disable()` are used), and for
 * tests `clientFactory`, `now`, `intervals`, `limits`, `hostname`.
 */

const ROUTE_PREFIX = "/api/cloudflare-r2/archive/";
const MESSAGES = Object.freeze({
  invalid_request: "La richiesta non è valida.",
  cross_origin_request: "La richiesta deve provenire da questa applicazione.",
  method_not_allowed: "Metodo non consentito.",
  not_found: "Risorsa non trovata.",
  internal_error: "Errore interno del server.",
});

function json(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.end(JSON.stringify(value));
}

async function readJsonBody(req, maxBytes = 4096) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error("too large"), { code: "invalid_request", status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw Object.assign(new Error("not json"), { code: "invalid_request", status: 400 }); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Object.assign(new Error("not an object"), { code: "invalid_request", status: 400 });
  return value;
}

export function defaultR2ClientFactory(config) {
  return createR2Client({ endpoint: config.endpoint, bucket: config.values.bucket, ...config.credentials });
}

const closeWrapped = new WeakSet();

export function cloudflareR2ArchiveApi(options = {}) {
  let dataDir;
  let worker = null;
  let manager = null;
  const setting = (name) => options.env?.[name] || process.env[name] || "";
  const getConfig = () => readCloudflareR2Config(setting);

  async function archiveGeneration() {
    try {
      const value = JSON.parse(await readFile(path.join(dataDir, "archive-metadata.json"), "utf8")).archiveGeneration;
      return Number.isSafeInteger(value) && value >= 1 ? value : null;
    } catch { return null; }
  }

  /** The R2 part of `GET /api/cloudflare-r2/status`. Never throws. */
  async function archiveStatus() {
    if (!worker) return { backup: null, restore: null, archiveGeneration: null };
    const [backup, restore, generation] = await Promise.all([
      worker.getSafeStatus().catch((error) => ({ enabled: false, state: "error", error: r2SyncSafeError(error) })),
      manager ? manager.status().catch(() => null) : null,
      archiveGeneration(),
    ]);
    // Unconfigured and never enabled: no backup envelope (the settings contract).
    const visibleBackup = !getConfig().configured && !backup?.enabled ? null : backup;
    return { backup: visibleBackup, restore, archiveGeneration: generation };
  }

  function errorResponse(res, error) {
    if (error instanceof ArchiveMaintenanceError || error?.code === "archive_maintenance") {
      return json(res, 503, { error: { code: "archive_maintenance", message: "L’archivio è in manutenzione. Riprova tra poco.", retryable: true } });
    }
    if (MESSAGES[error?.code]) return json(res, error.status || 400, { error: { code: error.code, message: MESSAGES[error.code], retryable: false } });
    const safe = manager?.safeError ? manager.safeError(error) : r2SyncSafeError(error);
    const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : (safe.code === "r2_unexpected_response" ? 500 : 409);
    if (status >= 500 && safe.code === "r2_unexpected_response") console.warn(`[cloudflare-r2] archive request failed: ${error?.code || error?.name || "error"}`);
    return json(res, status, { error: safe });
  }

  async function handler(req, res, next) {
    const url = new URL(req.url || "/", "http://localhost");
    if (!url.pathname.startsWith(ROUTE_PREFIX)) return next();
    const route = url.pathname.slice(ROUTE_PREFIX.length);
    try {
      const routes = new Set(["sync-now", "disable", "activation/preview", "activation/choice", "restore/preview", "restore/confirm", "restore/resume", "restore/abandon"]);
      if (!routes.has(route)) throw Object.assign(new Error("not found"), { code: "not_found", status: 404 });
      if (req.method !== "POST") throw Object.assign(new Error("method"), { code: "method_not_allowed", status: 405 });
      if (!isSameOriginRequest(req) && !isForwardedSameOriginRequest(req)) throw Object.assign(new Error("origin"), { code: "cross_origin_request", status: 403 });
      const body = await readJsonBody(req);
      if (route === "sync-now") return json(res, 200, { backup: await worker.syncNow() });
      if (!manager) throw Object.assign(new Error("not found"), { code: "not_found", status: 404 });
      if (route === "disable") return json(res, 200, { backup: await manager.disable() });
      if (route === "activation/preview") return json(res, 200, await manager.preview("activation"));
      if (route === "restore/preview") return json(res, 200, await manager.preview("restore"));
      if (route === "activation/choice") return json(res, 202, await manager.choose({ ...body, operation: "activation" }));
      if (route === "restore/confirm") return json(res, 202, await manager.choose({ ...body, operation: "restore" }));
      if (route === "restore/resume") return json(res, 202, await manager.resume());
      if (route === "restore/abandon") return json(res, 200, await manager.abandon());
    } catch (error) {
      return errorResponse(res, error);
    }
    return next();
  }

  function install(server) {
    server.middlewares.use(handler);
    worker?.start();
    if (typeof server.close === "function" && !closeWrapped.has(server)) {
      const closeServer = server.close;
      server.close = async function closeAfterR2Drain(...args) {
        await manager?.stop?.();
        await worker?.stop();
        return closeServer.apply(this, args);
      };
      closeWrapped.add(server);
    }
    server.httpServer?.once("close", () => { void worker?.stop(); });
  }

  return {
    name: "wardrobe-cloudflare-r2-archive-api",
    apply: "serve",
    async configResolved(config) {
      if (config.command === "build") return;
      dataDir = path.resolve(config.root, setting("WARDROBE_DATA_DIR") || "data");
      worker = getR2SyncWorker({
        dataDir, getConfig,
        clientFactory: options.clientFactory || defaultR2ClientFactory,
        now: options.now, intervals: options.intervals, limits: options.limits, hostname: options.hostname,
      });
      await worker.refreshActive();
      manager = createR2ArchiveManager({
        dataDir, worker, getConfig,
        clientFactory: options.clientFactory || defaultR2ClientFactory,
        drive: { getSyncWorker: () => options.drivePlugin?.getSyncWorker?.() || null },
        now: options.now,
      });
      // The R2 recovery runs before any writer, like Drive's (plugins can
      // start concurrently: the coordinator's worker-less default covers the gap).
      registerArchiveRecovery(dataDir, "cloudflare-r2", () => manager.recover());
      await manager.init();
    },
    configureServer: install,
    configurePreviewServer: install,
    isBackupActive: () => Boolean(worker?.isBackupActive()),
    archiveStatus,
    getWorker: () => worker,
    getManager: () => manager,
    maintenanceStatus: () => archiveMaintenanceStatus(dataDir),
  };
}
