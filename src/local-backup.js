/**
 * Local backup controller (Settings › Local backup): dependency-light and
 * importable by Node tests; `local-backup.jsx` is a thin React view on top.
 *
 * It reads `GET /api/local-backup/status` and runs the export: a check
 * (`POST /api/local-backup/export/check`) first, so an invalid archive shows
 * its problems instead of becoming a downloaded file, then a plain browser
 * download of `GET /api/local-backup/export/download` (the browser shows the
 * progress; `Content-Length` is exact).
 *
 * Secrets never pass through here: the server exports only the non-secret
 * settings over HTTP. The web import (docs/local-backup-feature-06.md)
 * extends this controller.
 */

export const STATUS_ROUTE = "/api/local-backup/status";
export const CHECK_ROUTE = "/api/local-backup/export/check";
export const DOWNLOAD_ROUTE = "/api/local-backup/export/download";

const POLL_INTERVAL_MS = 15_000;
/** Polling while maintenance or an export runs (the button waits on it). */
const FAST_POLL_MS = 2_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const MAX_LISTED_PROBLEMS = 20;

export const LOCAL_BACKUP_STATUS_ERROR = "Non riesco a leggere lo stato del backup locale. Riprova tra poco.";

/** Messages for the codes the export can answer (the server sends the same text; these are the fallback). */
export const LOCAL_BACKUP_ERROR_COPY = Object.freeze({
  invalid_request: "Richiesta non valida.",
  archive_invalid: "L’archivio locale non è valido: correggi i problemi elencati prima di esportarlo.",
  backup_unportable_path: "Alcuni file dell’archivio hanno nomi che non si possono copiare su tutti i sistemi: rinominali e riprova.",
  backup_too_large: "L’archivio contiene troppi file per un backup (al massimo 50.000).",
  settings_invalid: "Alcune impostazioni non sono valide.",
  archive_changed: "L’archivio è cambiato durante l’operazione: riprova.",
  archive_maintenance: "L’archivio è in manutenzione (ripristino o sincronizzazione in corso): riprova tra poco.",
  export_running: "C’è già un export in corso: aspetta che il download finisca.",
  managed_by_desktop: "Nell’app desktop il backup locale si gestisce dal pannello di controllo › Storage.",
  recovery_required: "Un’operazione precedente sull’archivio non si è chiusa correttamente: riavvia Wardrobe.",
  cross_origin_request: "Richiesta rifiutata: proviene da un altro sito.",
  internal_error: "Errore interno durante il backup locale.",
  server_unreachable: "Non riesco a raggiungere il server di Wardrobe.",
});

const FALLBACK_ERROR = "Non riesco a preparare il backup. Riprova tra poco.";

function isRecord(value) { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }

const strings = (value, limit = MAX_LISTED_PROBLEMS) => (Array.isArray(value) ? value.filter((item) => typeof item === "string").slice(0, limit) : []);

/**
 * `{ code, message, retryable, problems }` from a server error body (or
 * anything thrown). `problems` lists the archive problems (`errors`) or the
 * unportable paths (`paths`, "percorso (motivo)"), at most 20.
 */
export function presentLocalBackupError(error) {
  const code = typeof error?.code === "string" ? error.code : "unknown";
  const message = LOCAL_BACKUP_ERROR_COPY[code]
    ? (typeof error?.message === "string" && error.message ? error.message : LOCAL_BACKUP_ERROR_COPY[code])
    : FALLBACK_ERROR;
  const problems = [
    ...strings(error?.errors),
    ...(Array.isArray(error?.paths)
      ? error.paths.filter((item) => isRecord(item) && typeof item.path === "string").map((item) => (typeof item.reason === "string" ? `${item.path} (${item.reason})` : item.path))
      : []),
  ].slice(0, MAX_LISTED_PROBLEMS);
  const total = (Array.isArray(error?.errors) ? error.errors.length : 0) + (Array.isArray(error?.paths) ? error.paths.length : 0);
  return { code, message, retryable: error?.retryable === true, problems, moreProblems: Math.max(0, total - problems.length) };
}

const NUMBER = new Intl.NumberFormat("it-IT", { useGrouping: "always" });

/** Decimal bytes in Italian (10^6 = MB), like `formatArchiveBytes` of the Drive panel: "2,1 GB". */
export function formatBackupBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 byte";
  if (bytes < 1_000) return `${NUMBER.format(bytes)} byte`;
  const units = ["kB", "MB", "GB", "TB"];
  let size = bytes / 1_000;
  let unit = 0;
  while (size >= 1_000 && unit < units.length - 1) { size /= 1_000; unit += 1; }
  return `${new Intl.NumberFormat("it-IT", { maximumFractionDigits: size >= 100 ? 0 : 1, useGrouping: "always" }).format(size)} ${units[unit]}`;
}

/** "3.120 file · 2,1 GB". */
export function formatArchiveSummary(archive) {
  if (!isRecord(archive)) return "";
  const files = Math.max(0, Number(archive.files) || 0);
  return `${NUMBER.format(files)} file · ${formatBackupBytes(archive.bytes)}`;
}

/** The download URL; secrets are never requested (the server refuses them). */
export function localBackupDownloadUrl({ settings = false } = {}) {
  return `${DOWNLOAD_ROUTE}?settings=${settings ? 1 : 0}`;
}

function presentStatus(raw) {
  if (!isRecord(raw)) return null;
  const archive = isRecord(raw.archive) && Number.isFinite(Number(raw.archive.files)) && Number.isFinite(Number(raw.archive.bytes))
    ? { files: Number(raw.archive.files), bytes: Number(raw.archive.bytes) }
    : null;
  return {
    managed: raw.managed === true,
    archive,
    export: { running: raw.export?.running === true },
    // Reserved for docs/local-backup-feature-06.md: passed through untouched.
    import: isRecord(raw.import) ? raw.import : null,
    maintenance: { active: raw.maintenance?.active === true, error: typeof raw.maintenance?.error === "string" ? raw.maintenance.error : null },
  };
}

function presentCheck(raw) {
  if (!isRecord(raw) || raw.ok !== true) return null;
  return {
    files: Math.max(0, Number(raw.files) || 0),
    bytes: Math.max(0, Number(raw.bytes) || 0),
    zipBytes: Math.max(0, Number(raw.zipBytes) || 0),
    settings: isRecord(raw.settings) ? { config: strings(raw.settings.config, 200) } : null,
  };
}

async function defaultRequest(url, options = {}) {
  const method = options.method || "GET";
  const init = { method, cache: "no-store", credentials: "same-origin", ...options };
  if (method !== "GET" && method !== "HEAD") {
    init.headers = { "Content-Type": "application/json", ...options.headers };
    if (typeof init.body !== "string") init.body = JSON.stringify(init.body ?? {});
  }
  return fetch(url, init);
}

/** Starts a browser download with a temporary `<a href download>` (the progress is the browser's). */
function defaultStartDownload(url) {
  const doc = typeof document === "undefined" ? null : document;
  if (!doc?.body) throw new Error("No document to start the download from");
  const anchor = doc.createElement("a");
  anchor.href = url;
  anchor.setAttribute("download", "");
  anchor.rel = "noopener";
  anchor.style.display = "none";
  doc.body.appendChild(anchor);
  try { anchor.click(); }
  finally { anchor.remove(); }
}

export function createLocalBackupController({
  request = defaultRequest,
  startDownload = defaultStartDownload,
  setTimeoutFn = globalThis.setTimeout,
  clearTimeoutFn = globalThis.clearTimeout,
  pollIntervalMs = POLL_INTERVAL_MS,
  fastPollMs = FAST_POLL_MS,
} = {}) {
  let snapshot = {
    status: null,
    statusError: null,
    /** "export" while the check runs. */
    busy: null,
    /** The last export started: `{ files, bytes, zipBytes, settings }`. */
    exported: null,
    exportError: null,
  };
  const subscribers = new Set();
  let started = false;
  let stopped = false;
  let timer = null;
  let failures = 0;
  let sequence = 0;

  function publish(next) {
    snapshot = { ...snapshot, ...next };
    for (const listener of subscribers) listener();
  }

  async function send(path, options) {
    let response;
    try { response = await request(path, options); }
    catch { throw { code: "server_unreachable" }; }
    const body = await response.json().catch(() => null);
    if (!response.ok) throw body?.error || { code: "unknown" };
    return body;
  }

  function schedule(delay) {
    if (stopped) return;
    if (timer) clearTimeoutFn(timer);
    timer = setTimeoutFn(() => { timer = null; void refresh(); }, delay);
  }

  /** Reads the status; a failed read keeps the last one and shows an error. */
  async function refresh() {
    if (stopped) return null;
    const id = sequence;
    try {
      const status = presentStatus(await send(STATUS_ROUTE, { cache: "no-store" }));
      if (id !== sequence || stopped) return null;
      failures = 0;
      publish({ status, statusError: null });
      schedule(status?.maintenance.active || status?.export.running ? fastPollMs : pollIntervalMs);
      return status;
    } catch {
      if (id !== sequence || stopped) return null;
      failures += 1;
      publish({ statusError: LOCAL_BACKUP_STATUS_ERROR });
      schedule(Math.min(pollIntervalMs * 2 ** failures, MAX_BACKOFF_MS));
      return null;
    }
  }

  /** `POST export/check`: resolves the presented check, or null (the error is published). */
  async function checkExport({ settings = false } = {}) {
    const id = ++sequence;
    try {
      const result = presentCheck(await send(CHECK_ROUTE, { method: "POST", body: JSON.stringify({ settings: settings === true }) }));
      if (id !== sequence || stopped) return null;
      if (!result) throw { code: "unknown" };
      return result;
    } catch (error) {
      if (id !== sequence || stopped) return null;
      publish({ exportError: presentLocalBackupError(error) });
      return null;
    }
  }

  /**
   * The "Scarica backup" button: check, then start the browser download.
   * Resolves `true` when the download started.
   */
  async function exportBackup({ settings = false } = {}) {
    if (snapshot.busy || snapshot.status?.managed || snapshot.status?.maintenance.active) return false;
    publish({ busy: "export", exportError: null, exported: null });
    try {
      const check = await checkExport({ settings });
      if (!check || stopped) return false;
      try { startDownload(localBackupDownloadUrl({ settings })); }
      catch {
        publish({ exportError: presentLocalBackupError({ code: "unknown" }) });
        return false;
      }
      publish({ exported: check });
      return true;
    } finally {
      if (!stopped) {
        publish({ busy: null });
        void refresh();
      }
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener); },
    async start() {
      if (started && !stopped) return null;
      started = true;
      stopped = false;
      return refresh();
    },
    stop() {
      stopped = true;
      sequence += 1;
      if (timer) clearTimeoutFn(timer);
      timer = null;
    },
    refresh,
    checkExport,
    exportBackup,
    downloadUrl: localBackupDownloadUrl,
    clearMessages() { publish({ exportError: null, exported: null }); },
  };
}
