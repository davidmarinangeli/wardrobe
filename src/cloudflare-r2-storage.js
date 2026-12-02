/**
 * Cloudflare R2 settings controller: dependency-light and importable by Node
 * tests; `cloudflare-r2-storage.jsx` is a thin React view on top of it.
 *
 * It reads `/api/cloudflare-r2/config` (form values, credential hints) and
 * `/api/cloudflare-r2/status` (state, last connection test), and runs the
 * settings actions. Backup, sync and restore are not here: the R2
 * implementation plan extends this controller (see `requestClose`).
 *
 * Rules shared with the Google Drive controller:
 * - a failed status read keeps the last acknowledged snapshot and shows an
 *   error; it never makes R2 look unconfigured or disconnected;
 * - every action starts a new sequence, and a response from an older action
 *   or poll never overwrites newer state;
 * - no secret is ever held here: the server only returns `{ present, hint }`.
 */

/** Session-only flag: reopen Settings › Cloud backup › R2 after Vite restarts on a `.env` write. */
export const R2_SETTINGS_RESUME_KEY = "wardrobe:r2-settings-resume";

const POLL_INTERVAL_MS = 15_000;
/** Polling while a transfer, a restore or maintenance is running. */
const FAST_POLL_MS = 1_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const RESTART_REFRESH_MS = 5_000;

/** Messages and suggested actions per safe error code. */
export const R2_ERROR_COPY = Object.freeze({
  configuration_incomplete: { message: "Completa i campi di Cloudflare R2.", action: "Compila Account ID, bucket e credenziali." },
  configuration_invalid: { message: "La configurazione Cloudflare R2 non è valida.", action: "Correggi i campi evidenziati." },
  r2_credentials_invalid: { message: "Cloudflare non riconosce l’Access Key ID.", action: "Sostituisci le credenziali con quelle di un token R2 valido." },
  r2_signature_invalid: { message: "Il Secret Access Key non corrisponde all’Access Key ID.", action: "Sostituisci le credenziali: copia di nuovo il Secret dal token R2." },
  r2_bucket_not_found: { message: "Il bucket non esiste in questo account o in questa giurisdizione.", action: "Controlla il nome del bucket e la giurisdizione (i bucket UE richiedono “UE”)." },
  r2_access_denied: { message: "Il token non ha accesso a questo bucket.", action: "Usa un token “Object Read & Write” limitato a questo bucket." },
  r2_write_denied: { message: "Il token può leggere ma non scrivere nel bucket.", action: "Usa un token con permesso “Object Read & Write”." },
  r2_delete_denied: { message: "Il token non può eliminare oggetti nel bucket.", action: "Usa un token con permesso “Object Read & Write”." },
  r2_clock_skew: { message: "L’orologio di questo computer è sfasato rispetto a Cloudflare.", action: "Sincronizza data e ora del sistema, poi riprova." },
  r2_unreachable: { message: "Cloudflare R2 non è raggiungibile in questo momento.", action: "Controlla la connessione e riprova." },
  r2_unavailable: { message: "Cloudflare R2 ha risposto con un errore temporaneo.", action: "Riprova tra poco." },
  r2_unexpected_response: { message: "Cloudflare R2 ha restituito una risposta inattesa.", action: "Riprova; se succede ancora, controlla endpoint e bucket." },
  archive_maintenance: { message: "L’archivio è in manutenzione. Riprova tra poco.", action: null },
  managed_by_desktop: { message: "Le impostazioni di Cloudflare R2 sono gestite dall’app desktop.", action: null },
  env_locked: { message: "Alcuni valori arrivano dall’ambiente del processo e non dal file .env.", action: "Toglili dall’ambiente per modificarli qui." },
  r2_in_use: { message: "Il backup su Cloudflare R2 è attivo.", action: "Disattivalo prima di cambiare destinazione o rimuovere la configurazione." },
  validation_failed: { message: "Alcuni campi non sono validi.", action: null },
  nothing_to_save: { message: "Non c’è nulla da salvare.", action: null },
  cross_origin_request: { message: "La richiesta deve provenire da questa applicazione.", action: null },
  // Backup, sync and restore (docs/cloudflare-r2-feature-03.md, -04.md).
  sync_conflict: { message: "La scelta dell’archivio è scaduta o non corrisponde all’anteprima.", action: "Apri di nuovo l’anteprima." },
  snapshot_changed: { message: "Il backup su Cloudflare R2 è cambiato dopo l’anteprima.", action: "Rivedi la scelta con una nuova anteprima." },
  local_changed_after_preview: { message: "L’archivio su questo computer è cambiato dopo l’anteprima.", action: "Conferma di nuovo: i file già scaricati verranno riusati." },
  target_changed: { message: "Bucket o prefisso di Cloudflare R2 sono cambiati.", action: "Rivedi l’archivio prima di riprendere." },
  r2_layout_unsupported: { message: "Il backup su Cloudflare R2 usa un formato che questa versione non sa leggere.", action: "Aggiorna Wardrobe." },
  r2_layout_invalid: { message: "Il contenuto del bucket non è un backup Wardrobe valido.", action: "Controlla bucket e prefisso." },
  drive_disable_failed: { message: "Non è stato possibile disattivare la sincronizzazione con Google Drive.", action: "Riprovo da solo al prossimo controllo." },
  sync_state_invalid: { message: "Lo stato privato della sincronizzazione Cloudflare R2 non è leggibile.", action: "Non è stato modificato: non cancellare la cartella .cloudflare-r2." },
  archive_invalid: { message: "L’archivio non è completo o non è valido.", action: null },
  file_too_large: { message: "Un file supera i 2 GB e non può essere caricato.", action: null },
  restore_running: { message: "Un ripristino è già in corso.", action: null },
  restore_not_resumable: { message: "Non c’è un ripristino da riprendere.", action: null },
  recovery_required: { message: "Il ripristino non si è chiuso in modo verificabile.", action: "Non toccare la cartella .cloudflare-r2 e riapri Settings più tardi." },
});

const FALLBACK_ERROR = { message: "Non riesco a completare l’operazione su Cloudflare R2.", action: "Riprova tra poco." };
export const R2_STATUS_READ_ERROR = "Non riesco a leggere lo stato di Cloudflare R2. Mostro l’ultimo stato noto.";

/** `{ code, message, action, retryable, fields }` from a server error body (or anything thrown). */
export function presentR2Error(error) {
  const code = typeof error?.code === "string" ? error.code : "unknown";
  const copy = R2_ERROR_COPY[code] || FALLBACK_ERROR;
  const fields = error?.fields && typeof error.fields === "object" ? Object.fromEntries(Object.entries(error.fields).filter(([, value]) => typeof value === "string")) : null;
  return { code, message: copy.message, action: copy.action, retryable: Boolean(error?.retryable), fields };
}

/** The badge for an R2 status: `{ tone, label }`; tone is off | warn | error | busy | ok. */
export function r2StatusBadge(status) {
  if (!status) return { tone: "off", label: "…" };
  switch (status.state) {
    case "unconfigured": return { tone: "off", label: "Non configurato" };
    case "configuration_incomplete": return { tone: "warn", label: "Incompleto" };
    case "configuration_invalid": return { tone: "error", label: "Non valido" };
    case "configured": return { tone: "warn", label: "Da verificare" };
    case "verifying": return { tone: "busy", label: "Verifica in corso…" };
    case "connected": return { tone: "ok", label: "Connesso" };
    case "error": return { tone: "error", label: "Errore" };
    default: return { tone: "off", label: "Sconosciuto" };
  }
}

/** "verificato 2 min fa" style relative time for a verification timestamp. */
export function formatCheckedAgo(iso, nowMs = Date.now()) {
  const time = Date.parse(iso || "");
  if (!Number.isFinite(time)) return "";
  const seconds = Math.max(0, Math.round((nowMs - time) / 1000));
  if (seconds < 60) return "adesso";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min fa`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h fa`;
  return new Intl.DateTimeFormat("it-IT", { dateStyle: "medium", timeStyle: "short" }).format(new Date(time));
}

const NUMBER = new Intl.NumberFormat("it-IT", { useGrouping: "always" });
const DECIMAL = new Intl.NumberFormat("it-IT", { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: "always" });

/** Decimal bytes in Italian (10^6 = MB), as `formatArchiveBytes` of the Drive panel. */
export function formatR2Bytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value >= 1e9) return `${DECIMAL.format(value / 1e9)} GB`;
  if (value >= 1e6) return `${DECIMAL.format(value / 1e6)} MB`;
  if (value >= 1e3) return `${DECIMAL.format(value / 1e3)} kB`;
  return `${NUMBER.format(value)} B`;
}

function bytesPair(done, total) {
  // Both sides in the unit of the total, so "85,3/312,0 MB" lines up.
  const value = Math.max(0, Number(total) || 0);
  const [divisor, unit] = value >= 1e9 ? [1e9, "GB"] : value >= 1e6 ? [1e6, "MB"] : value >= 1e3 ? [1e3, "kB"] : [1, "B"];
  const format = divisor === 1 ? NUMBER : DECIMAL;
  return `${format.format(Math.max(0, Number(done) || 0) / divisor)}/${format.format(value / divisor)} ${unit}`;
}

/** "meno di un minuto", "circa N min", "circa N h"; "" when unknown. */
export function formatEta(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds)) || seconds < 0) return "";
  if (seconds < 60) return "meno di un minuto";
  if (seconds < 3600) return `circa ${NUMBER.format(Math.round(seconds / 60))} min`;
  return `circa ${NUMBER.format(Math.round(seconds / 3600))} h`;
}

/**
 * The text of a transfer (`backup.transfer` / `restore.transfer`):
 * `{ label, filesText, bytesText, rateText, etaText, ratio, line }`, e.g.
 * "Caricamento · 120/450 file · 85,3/312,0 MB · 2,4 MB/s · circa 2 min".
 */
export function formatTransfer(transfer) {
  if (!isRecord(transfer)) return null;
  const phaseLabels = { scanning: "Controllo dei file", verifying: "Verifica", publishing: "Pubblicazione", swapping: "Sostituzione dell’archivio" };
  const label = phaseLabels[transfer.phase] || (transfer.direction === "download" ? "Scaricamento" : "Caricamento");
  const files = Math.max(0, Number(transfer.files) || 0);
  const bytes = Math.max(0, Number(transfer.bytes) || 0);
  const filesText = `${NUMBER.format(Math.min(files, Number(transfer.doneFiles) || 0))}/${NUMBER.format(files)} file`;
  const bytesText = bytes ? bytesPair(Math.min(bytes, Number(transfer.doneBytes) || 0), bytes) : "";
  const rateText = Number(transfer.bytesPerSecond) > 0 ? `${formatR2Bytes(transfer.bytesPerSecond)}/s` : "";
  const etaText = formatEta(transfer.etaSeconds);
  const ratio = bytes > 0 ? Math.min(1, (Number(transfer.doneBytes) || 0) / bytes) : null;
  const line = [label, files ? filesText : "", bytesText, rateText, etaText].filter(Boolean).join(" · ");
  return { label, filesText, bytesText, rateText, etaText, ratio, line };
}

/** True while something the user waits on runs (polling goes to 1 s). */
export function r2TransferActive(status) {
  if (!status) return false;
  if (status.maintenance?.active) return true;
  if (isRecord(status.backup?.transfer)) return true;
  if (["scanning", "syncing", "publishing"].includes(status.backup?.state)) return true;
  return ["downloading", "verifying", "swapping"].includes(status.restore?.stage);
}

function isRecord(value) { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }

/** Keeps only the fields the view needs; never anything resembling a secret value. */
function presentConfig(raw) {
  if (!isRecord(raw)) return null;
  const credential = (value) => ({ present: value?.present === true, hint: typeof value?.hint === "string" ? value.hint : null });
  const values = isRecord(raw.values) ? raw.values : {};
  return {
    managed: raw.managed === true,
    editable: raw.editable !== false,
    state: String(raw.state || "unconfigured"),
    missing: Array.isArray(raw.missing) ? raw.missing : [],
    invalid: Array.isArray(raw.invalid) ? raw.invalid : [],
    values: {
      accountId: String(values.accountId || ""),
      jurisdiction: values.jurisdiction === "eu" ? "eu" : "default",
      bucket: String(values.bucket || ""),
      prefix: String(values.prefix || ""),
    },
    endpoint: typeof raw.endpoint === "string" ? raw.endpoint : null,
    endpointOverridden: raw.endpointOverridden === true,
    credentials: {
      accessKeyId: credential(raw.credentials?.accessKeyId),
      secretAccessKey: credential(raw.credentials?.secretAccessKey),
    },
    lockedFields: Array.isArray(raw.lockedFields) ? raw.lockedFields.filter((field) => typeof field === "string") : [],
  };
}

function presentStatus(raw) {
  if (!isRecord(raw)) return null;
  const verification = isRecord(raw.verification) ? {
    ok: raw.verification.ok === true,
    checkedAt: typeof raw.verification.checkedAt === "string" ? raw.verification.checkedAt : null,
    current: raw.verification.current === true,
    capabilities: {
      list: raw.verification.capabilities?.list === true,
      write: raw.verification.capabilities?.write === true,
      delete: raw.verification.capabilities?.delete === true,
    },
    error: raw.verification.error ? presentR2Error(raw.verification.error) : null,
  } : null;
  return {
    configured: raw.configured === true,
    state: String(raw.state || "unconfigured"),
    missing: Array.isArray(raw.missing) ? raw.missing : [],
    invalid: Array.isArray(raw.invalid) ? raw.invalid : [],
    managed: raw.managed === true,
    target: isRecord(raw.target) ? {
      bucket: String(raw.target.bucket || ""),
      prefix: String(raw.target.prefix || ""),
      jurisdiction: raw.target.jurisdiction === "eu" ? "eu" : "default",
      endpointHost: typeof raw.target.endpointHost === "string" ? raw.target.endpointHost : null,
    } : null,
    verification,
    // Reserved for the implementation plan: passed through untouched.
    backup: isRecord(raw.backup) ? raw.backup : null,
    restore: isRecord(raw.restore) ? raw.restore : null,
    maintenance: { active: raw.maintenance?.active === true, error: typeof raw.maintenance?.error === "string" ? raw.maintenance.error : null },
    archiveGeneration: Number.isSafeInteger(raw.archiveGeneration) ? raw.archiveGeneration : null,
  };
}

async function defaultRequest(url, options = {}) {
  const method = options.method || "GET";
  const init = { method, cache: "no-store", ...options };
  if (method !== "GET" && method !== "HEAD") {
    init.headers = { "Content-Type": "application/json", ...options.headers };
    if (typeof init.body !== "string") init.body = JSON.stringify(init.body ?? {});
  }
  return fetch(url, init);
}

function defaultStorage() {
  try { return typeof window === "undefined" ? null : window.sessionStorage; } catch { return null; }
}

/** Whether a resume flag was left by a save that restarted Vite. */
export function readR2Resume(storage = defaultStorage()) {
  try { return Boolean(storage?.getItem(R2_SETTINGS_RESUME_KEY)); } catch { return false; }
}

export function createCloudflareR2StorageController({
  request = defaultRequest,
  getWindow = () => (typeof window === "undefined" ? null : window),
  storage = defaultStorage(),
  setTimeoutFn = globalThis.setTimeout,
  clearTimeoutFn = globalThis.clearTimeout,
  pollIntervalMs = POLL_INTERVAL_MS,
  fastPollMs = FAST_POLL_MS,
  onArchiveChanged = () => {},
} = {}) {
  let lastGeneration = null;
  let snapshot = {
    preview: null,
    archiveNotice: null,
    config: null,
    status: null,
    statusError: null,
    actionError: null,
    fieldErrors: null,
    busy: null,
    notice: null,
    restarting: false,
    lastVerification: null,
  };
  const subscribers = new Set();
  let started = false;
  let stopped = false;
  let timer = null;
  let failures = 0;
  let sequence = 0;
  let resumeVerify = false;
  let windowTarget = null;
  let onFocus = null;

  try {
    const raw = storage?.getItem(R2_SETTINGS_RESUME_KEY);
    resumeVerify = Boolean(raw && JSON.parse(raw)?.verify);
  } catch { resumeVerify = false; }

  function publish(next) {
    snapshot = { ...snapshot, ...next };
    for (const listener of subscribers) listener();
  }

  async function send(path, options) {
    let response;
    try { response = await request(path, options); }
    catch { throw { code: "r2_unreachable_server" }; }
    const body = await response.json().catch(() => null);
    if (!response.ok) throw body?.error || { code: "unknown" };
    return body;
  }

  function schedule(delay) {
    if (stopped) return;
    if (timer) clearTimeoutFn(timer);
    timer = setTimeoutFn(() => { timer = null; void poll(); }, delay);
  }

  async function loadConfig(id) {
    const config = presentConfig(await send("/api/cloudflare-r2/config", { cache: "no-store" }));
    if (id === sequence && !stopped) publish({ config });
    return config;
  }

  /** Reads the status; publishes it only if no newer action started meanwhile. */
  async function poll() {
    if (stopped) return null;
    const id = sequence;
    try {
      const status = presentStatus(await send("/api/cloudflare-r2/status", { cache: "no-store" }));
      if (id !== sequence || stopped) return null;
      failures = 0;
      // A restored archive (new generation) makes every view reload.
      if (status.archiveGeneration !== null) {
        if (lastGeneration !== null && status.archiveGeneration !== lastGeneration) onArchiveChanged({ archiveGeneration: status.archiveGeneration });
        lastGeneration = status.archiveGeneration;
      }
      publish({ status, statusError: null });
      schedule(r2TransferActive(status) ? fastPollMs : pollIntervalMs);
      return status;
    } catch {
      if (id !== sequence || stopped) return null;
      failures += 1;
      publish({ statusError: R2_STATUS_READ_ERROR });
      schedule(Math.min(pollIntervalMs * 2 ** failures, MAX_BACKOFF_MS));
      return null;
    }
  }

  async function refresh() {
    const id = ++sequence;
    try { await loadConfig(id); }
    catch { if (id === sequence) publish({ statusError: R2_STATUS_READ_ERROR }); }
    // A config read must not invalidate the status read that follows it.
    return poll();
  }

  /**
   * Runs one settings action. Returns the response body, or null when the
   * action failed (the error is published) or was superseded.
   */
  async function action(name, path, body, { onSuccess } = {}) {
    if (snapshot.busy) return null;
    const id = ++sequence;
    publish({ busy: name, actionError: null, fieldErrors: null, notice: null });
    try {
      const result = await send(path, { method: "POST", body: JSON.stringify(body ?? {}) });
      if (id !== sequence || stopped) return null;
      await onSuccess?.(result, id);
      return result;
    } catch (error) {
      if (id !== sequence || stopped) return null;
      const presented = presentR2Error(error);
      publish({ actionError: presented, fieldErrors: presented.fields });
      return null;
    } finally {
      if (id === sequence && !stopped) publish({ busy: null });
    }
  }

  async function afterWrite(result, { verifyAfter = false } = {}) {
    // `verifyAfter` only shapes the resume flag here: the follow-up test runs
    // once the action has released `busy` (see saveConfig).
    if (result?.restarting) {
      // Vite restarts on the .env write and the page reloads; come back here.
      try { storage?.setItem(R2_SETTINGS_RESUME_KEY, JSON.stringify({ verify: verifyAfter })); } catch { /* best effort */ }
      publish({ restarting: true, notice: "Salvato. Il server si sta riavviando…" });
      setTimeoutFn(() => { if (!stopped) void refresh(); }, RESTART_REFRESH_MS);
      return;
    }
    publish({ config: presentConfig(result?.config) });
    await poll();
  }

  async function verify() {
    if (snapshot.busy) return null;
    const id = ++sequence;
    publish({ busy: "verify", actionError: null, notice: null, status: snapshot.status ? { ...snapshot.status, state: "verifying" } : snapshot.status });
    try {
      const result = await send("/api/cloudflare-r2/verify", { method: "POST", body: "{}" });
      if (id !== sequence || stopped) return null;
      const verification = presentStatus({ verification: result?.verification }).verification;
      publish({ lastVerification: verification });
      return verification;
    } catch (error) {
      if (id !== sequence || stopped) return null;
      publish({ actionError: presentR2Error(error) });
      return null;
    } finally {
      if (id === sequence && !stopped) {
        publish({ busy: null });
        void poll();
      }
    }
  }

  /**
   * One backup/restore action. Serialized with the settings actions (one
   * `busy` at a time); a response from a superseded action is dropped.
   */
  async function archiveAction(name, route, body, { onSuccess } = {}) {
    if (snapshot.busy) return null;
    const id = ++sequence;
    publish({ busy: name, actionError: null, notice: null, archiveNotice: null });
    try {
      const result = await send(`/api/cloudflare-r2/archive/${route}`, { method: "POST", body: JSON.stringify(body ?? {}) });
      if (id !== sequence || stopped) return null;
      await onSuccess?.(result);
      return result;
    } catch (error) {
      if (id !== sequence || stopped) return null;
      publish({ actionError: presentR2Error(error) });
      return null;
    } finally {
      if (id === sequence && !stopped) {
        publish({ busy: null });
        void poll();
      }
    }
  }

  function presentPreview(raw, kind) {
    if (!isRecord(raw) || typeof raw.actionToken !== "string") return null;
    const side = (value) => ({
      valid: value?.valid === true, exists: value?.exists === true, populated: value?.populated === true,
      files: Number(value?.files) || 0, bytes: Number(value?.bytes) || 0,
      publishedAt: typeof value?.publishedAt === "string" ? value.publishedAt : null,
      writerLabel: typeof value?.writerLabel === "string" ? value.writerLabel : null,
      writerIsThisInstallation: value?.writerIsThisInstallation === true,
      error: value?.error ? presentR2Error(value.error) : null,
    });
    return {
      token: raw.actionToken, operation: kind, decision: String(raw.decision || "unavailable"),
      choices: Array.isArray(raw.choices) ? raw.choices.filter((choice) => typeof choice === "string") : ["cancel"],
      local: side(raw.local), remote: side(raw.remote),
    };
  }

  function openPreview(kind) {
    return archiveAction(`${kind}-preview`, `${kind}/preview`, {}, {
      onSuccess: (result) => publish({ preview: presentPreview(result, kind) }),
    });
  }

  async function choose(choice) {
    const preview = snapshot.preview;
    if (!preview) return null;
    const route = preview.operation === "restore" ? "restore/confirm" : "activation/choice";
    const result = await archiveAction(choice === "cancel" ? "cancel-preview" : `choose-${choice}`, route, { actionToken: preview.token, choice }, {
      onSuccess: (response) => {
        const notice = choice === "cancel" ? null
          : response?.status === "running" ? "restore-started"
            : response?.status === "complete" ? "activated" : null;
        publish({ preview: null, archiveNotice: notice });
      },
    });
    // A failed choice (stale evidence) drops the preview: the server released it.
    if (!result && snapshot.actionError) publish({ preview: null });
    return result;
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener); },
    async start() {
      if (started && !stopped) return;
      started = true;
      stopped = false;
      windowTarget = getWindow();
      onFocus = () => {
        if (windowTarget?.document?.visibilityState === "hidden") return;
        if (!snapshot.busy) void poll();
      };
      windowTarget?.addEventListener?.("focus", onFocus);
      windowTarget?.document?.addEventListener?.("visibilitychange", onFocus);
      const status = await refresh();
      if (resumeVerify && status?.configured && !stopped) {
        resumeVerify = false;
        await verify();
      }
    },
    stop() {
      stopped = true;
      sequence += 1;
      if (timer) clearTimeoutFn(timer);
      timer = null;
      windowTarget?.removeEventListener?.("focus", onFocus);
      windowTarget?.document?.removeEventListener?.("visibilitychange", onFocus);
    },
    refresh,
    poll,
    verify,
    /** `values`: subset of { accountId, jurisdiction, bucket, prefix }; `credentials`: both or nothing. */
    async saveConfig({ values, credentials } = {}) {
      const body = {};
      if (values && Object.keys(values).length) body.values = values;
      if (credentials) body.credentials = credentials;
      const result = await action("save", "/api/cloudflare-r2/config", body, { onSuccess: (saved) => afterWrite(saved, { verifyAfter: true }) });
      // A complete configuration is tested right away (standalone server; Vite reloads first).
      if (result && !result.restarting && snapshot.status?.configured && !stopped) await verify();
      return result;
    },
    clearCredentials() {
      return action("clear-credentials", "/api/cloudflare-r2/credentials/clear", {}, { onSuccess: (result) => afterWrite(result) });
    },
    clearConfig() {
      return action("clear-config", "/api/cloudflare-r2/config/clear", {}, { onSuccess: (result) => { publish({ lastVerification: null }); return afterWrite(result); } });
    },
    clearMessages() { publish({ actionError: null, fieldErrors: null, notice: null, archiveNotice: null }); },
    previewActivation: () => openPreview("activation"),
    previewRestore: () => openPreview("restore"),
    choose,
    /** Manual restore confirmation (the preview of kind "restore"). */
    confirmRestore: () => choose("use-r2"),
    resumeRestore: () => archiveAction("resume", "restore/resume", {}, { onSuccess: () => publish({ archiveNotice: "restore-started" }) }),
    abandonRestore: () => archiveAction("abandon", "restore/abandon", {}),
    disable: () => archiveAction("disable", "disable", {}, { onSuccess: () => publish({ archiveNotice: "disabled" }) }),
    syncNow: () => archiveAction("sync-now", "sync-now", {}),
    dismissArchiveNotice() { publish({ archiveNotice: null }); },
    /**
     * Whether Settings may close now. An open preview of this controller is
     * cancelled on the server first (it paused the sync); a running restore
     * keeps going on the server and never blocks closing.
     */
    async requestClose() {
      if (!snapshot.preview) return true;
      if (snapshot.busy && snapshot.busy !== "cancel-preview") return false;
      await choose("cancel");
      publish({ preview: null });
      return true;
    },
  };
}
