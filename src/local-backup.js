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
 * Secrets never pass through here on the way out: the server exports only
 * the non-secret settings over HTTP.
 *
 * The web import (docs/local-backup-feature-06.md): the zip is sent with
 * `PUT /api/local-backup/import/upload` (XMLHttpRequest, for the upload
 * progress), the server extracts and verifies it and the status carries the
 * preview (`status.import`); `confirmImport` sends the user's choice (and the
 * secrets passphrase, which is never kept in the snapshot), `cancelImport`
 * drops the staging or dismisses the outcome, `recoverImport` retries the
 * recovery of an import left in `recovery_required`. While an import runs
 * the status is polled every second.
 */

export const STATUS_ROUTE = "/api/local-backup/status";
export const CHECK_ROUTE = "/api/local-backup/export/check";
export const DOWNLOAD_ROUTE = "/api/local-backup/export/download";
export const UPLOAD_ROUTE = "/api/local-backup/import/upload";
export const CONFIRM_ROUTE = "/api/local-backup/import/confirm";
export const CANCEL_ROUTE = "/api/local-backup/import/cancel";
export const RECOVER_ROUTE = "/api/local-backup/import/recover";

/** Import stages during which the server works (the status is polled fast). */
export const IMPORT_ACTIVE_STAGES = Object.freeze(["uploading", "extracting", "verifying", "swapping", "applying_settings"]);

const POLL_INTERVAL_MS = 15_000;
/** Polling while maintenance or an export runs (the button waits on it). */
const FAST_POLL_MS = 2_000;
/** Polling while an import runs on the server. */
const IMPORT_POLL_MS = 1_000;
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
  backup_invalid: "Il file non è un backup Wardrobe valido o è danneggiato.",
  backup_unsupported: "Questo backup è stato creato da una versione più recente di Wardrobe o usa un formato non supportato.",
  passphrase_required: "Serve la passphrase dei segreti per applicare le chiavi scelte.",
  passphrase_invalid: "Passphrase errata.",
  insufficient_space: "Spazio su disco insufficiente per importare questo backup.",
  import_running: "C’è già un import in corso.",
  import_jobs_pending: "Ci sono import di capi in revisione: completali o annullali prima di ripristinare un backup.",
  sync_restore_pending: "Un ripristino dal cloud è in corso o in attesa: riprova quando è terminato.",
  drive_sync_active: "La sincronizzazione con Google Drive è attiva: disattivala prima di importare un backup.",
  drive_sync_unreadable: "Non riesco a leggere lo stato della sincronizzazione con Google Drive, quindi non posso escludere che sia attiva: riprova tra poco; se il problema resta, controlla Cloud backup › Google Drive.",
  local_changed_after_preview: "I dati locali sono cambiati dopo l’anteprima: controlla la nuova anteprima e conferma di nuovo.",
  sync_conflict: "Questa anteprima non è più valida: controlla quella nuova e riprova.",
  cancelled: "Operazione annullata.",
  upload_failed: "Il caricamento del file non è riuscito. Riprova.",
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

/** The settings groups of a backup, in the labels of the import card. */
export const IMPORT_GROUP_LABELS = Object.freeze({
  ai: "AI (provider, modelli e chiavi)",
  "google-drive": "Google Drive",
  "cloudflare-r2": "Cloudflare R2",
});

/** Why a group cannot be applied (or was skipped). */
export const IMPORT_GROUP_REASONS = Object.freeze({
  invalid: "contiene valori non validi",
  empty: "non contiene valori",
  r2_sync_active: "la sincronizzazione con Cloudflare R2 è attiva",
  drive_linked: "Google Drive è collegato",
  interrupted: "l’import si è interrotto prima di applicarle",
  write_failed: "il file .env non si è potuto scrivere",
});

export function importGroupLabel(id) {
  return id === "*" ? "Tutte le impostazioni scelte" : IMPORT_GROUP_LABELS[id] || id;
}

export function importGroupReason(reason) {
  return IMPORT_GROUP_REASONS[reason] || reason;
}

/** "2 dic 2026, 10:15" from an ISO date (empty when invalid). */
export function formatImportDate(iso) {
  const time = Date.parse(iso || "");
  if (!Number.isFinite(time)) return "";
  return new Intl.DateTimeFormat("it-IT", { dateStyle: "medium", timeStyle: "short" }).format(new Date(time));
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
    // The web import (docs/local-backup-feature-06.md), as the server sends it.
    import: isRecord(raw.import) && typeof raw.import.stage === "string" ? raw.import : null,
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

/**
 * `PUT` of the zip with upload progress (fetch has none). Resolves
 * `{ ok, status, body }`; rejects only when the server cannot be reached.
 */
function defaultUploadFile({ url, file, onProgress }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", "application/zip");
    xhr.upload.onprogress = (event) => onProgress?.({ loaded: event.loaded, total: event.lengthComputable ? event.total : file.size });
    xhr.onload = () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch { body = null; }
      resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, body });
    };
    xhr.onerror = () => reject(new Error("upload failed"));
    xhr.onabort = () => reject(new Error("upload aborted"));
    xhr.send(file);
  });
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
  uploadFile = defaultUploadFile,
  setTimeoutFn = globalThis.setTimeout,
  clearTimeoutFn = globalThis.clearTimeout,
  pollIntervalMs = POLL_INTERVAL_MS,
  fastPollMs = FAST_POLL_MS,
  importPollMs = IMPORT_POLL_MS,
  onArchiveChanged = null,
  onMaintenanceChange = null,
} = {}) {
  let snapshot = {
    status: null,
    statusError: null,
    /** "export" while the check runs. */
    busy: null,
    /** The last export started: `{ files, bytes, zipBytes, settings }`. */
    exported: null,
    exportError: null,
    /** "upload" | "confirm" | "cancel" | "recover" while that request runs. */
    importBusy: null,
    /** `{ loaded, total }` while the browser sends the zip. */
    uploadProgress: null,
    /** A refused import request (presented like `exportError`). */
    importError: null,
  };
  /** Imports confirmed or seen running in this session: their completion reloads the archive once. */
  const watchedImports = new Set();
  const notifiedImports = new Set();
  let lastMaintenance = null;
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

  /** Archive reload and maintenance lock for the rest of the app. */
  function notify(status) {
    const maintenance = Boolean(status?.maintenance.active);
    const error = status?.maintenance.error || null;
    const key = `${maintenance}:${error}`;
    if (key !== lastMaintenance) {
      lastMaintenance = key;
      try { onMaintenanceChange?.(maintenance, error); } catch { /* a listener never breaks polling */ }
    }
    const current = status?.import;
    if (!current?.importId) return;
    if (IMPORT_ACTIVE_STAGES.includes(current.stage)) watchedImports.add(current.importId);
    if (current.stage === "complete" && watchedImports.has(current.importId) && !notifiedImports.has(current.importId)) {
      notifiedImports.add(current.importId);
      try { onArchiveChanged?.(); } catch { /* a listener never breaks polling */ }
    }
  }

  function nextPoll(status) {
    if (IMPORT_ACTIVE_STAGES.includes(status?.import?.stage)) return importPollMs;
    return status?.maintenance.active || status?.export.running ? fastPollMs : pollIntervalMs;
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
      notify(status);
      schedule(nextPoll(status));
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

  function importBlocked() {
    const status = snapshot.status;
    return Boolean(snapshot.importBusy || snapshot.busy || !status || status.managed || status.maintenance.active
      || (status.import && (IMPORT_ACTIVE_STAGES.includes(status.import.stage) || status.import.stage === "ready")));
  }

  /**
   * Sends a backup zip. Resolves `true` once the server accepted it (it then
   * extracts and verifies it; the status shows the progress and the preview).
   */
  async function uploadBackup(file) {
    if (!file || importBlocked()) return false;
    publish({ importBusy: "upload", importError: null, uploadProgress: { loaded: 0, total: Number(file.size) || 0 } });
    try {
      let response;
      try {
        response = await uploadFile({
          url: UPLOAD_ROUTE,
          file,
          onProgress: ({ loaded, total }) => { if (!stopped) publish({ uploadProgress: { loaded: Number(loaded) || 0, total: Number(total) || 0 } }); },
        });
      } catch { throw { code: "upload_failed" }; }
      if (stopped) return false;
      if (!response?.ok) throw response?.body?.error || { code: "upload_failed" };
      if (typeof response.body?.importId === "string") watchedImports.add(response.body.importId);
      return true;
    } catch (error) {
      if (!stopped) publish({ importError: presentLocalBackupError(error) });
      return false;
    } finally {
      if (!stopped) {
        publish({ importBusy: null, uploadProgress: null });
        void refresh();
      }
    }
  }

  /**
   * The user's choice on the preview: `{ replaceConfirmed, groups, passphrase }`.
   * The passphrase goes straight into the request body and is not kept.
   */
  async function confirmImport({ replaceConfirmed = false, groups = [], passphrase = null } = {}) {
    const current = snapshot.status?.import;
    if (snapshot.importBusy || current?.stage !== "ready" || !current.preview?.actionToken) return false;
    publish({ importBusy: "confirm", importError: null });
    try {
      const chosen = Array.isArray(groups) ? groups.filter((group) => typeof group === "string") : [];
      const body = {
        importId: current.importId,
        actionToken: current.preview.actionToken,
        replaceConfirmed: replaceConfirmed === true,
        settings: chosen.length ? { groups: chosen, passphrase: typeof passphrase === "string" && passphrase ? passphrase : null } : null,
      };
      await send(CONFIRM_ROUTE, { method: "POST", body: JSON.stringify(body) });
      watchedImports.add(current.importId);
      return true;
    } catch (error) {
      if (!stopped) publish({ importError: presentLocalBackupError(error) });
      return false;
    } finally {
      if (!stopped) {
        publish({ importBusy: null });
        void refresh();
      }
    }
  }

  /** Drops the staging (up to the preview) or dismisses the last outcome. */
  async function cancelImport() {
    if (snapshot.importBusy) return false;
    const current = snapshot.status?.import;
    publish({ importBusy: "cancel", importError: null });
    try {
      await send(CANCEL_ROUTE, { method: "POST", body: JSON.stringify(current?.importId ? { importId: current.importId } : {}) });
      return true;
    } catch (error) {
      if (!stopped) publish({ importError: presentLocalBackupError(error) });
      return false;
    } finally {
      if (!stopped) {
        publish({ importBusy: null });
        void refresh();
      }
    }
  }

  /**
   * "Riprova il ripristino": the server runs the recovery a restart would run
   * and answers once it has finished. A connection lost meanwhile is not a
   * failure (the recovery goes on server-side): the status tells the outcome.
   */
  async function recoverImport() {
    if (snapshot.importBusy) return false;
    publish({ importBusy: "recover", importError: null });
    try {
      await send(RECOVER_ROUTE, { method: "POST", body: JSON.stringify({}) });
      return true;
    } catch (error) {
      if (!stopped && error?.code !== "server_unreachable") publish({ importError: presentLocalBackupError(error) });
      return false;
    } finally {
      if (!stopped) {
        publish({ importBusy: null });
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
    uploadBackup,
    confirmImport,
    cancelImport,
    recoverImport,
    downloadUrl: localBackupDownloadUrl,
    clearMessages() { publish({ exportError: null, exported: null, importError: null }); },
  };
}
