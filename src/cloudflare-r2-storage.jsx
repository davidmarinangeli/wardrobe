import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { ArrowClockwise, CheckCircle, CloudArrowDown, CloudArrowUp, Key, SpinnerGap, X, XCircle } from "@phosphor-icons/react";
import {
  deriveR2Endpoint,
  normalizeR2Field,
  parseR2EndpointPaste,
  r2KeyPrefix,
  validateR2Values,
} from "../shared/cloudflare-r2-config.mjs";
import { createCloudflareR2StorageController, formatCheckedAgo, formatR2Bytes, formatTransfer, r2StatusBadge } from "./cloudflare-r2-storage.js";
import { TransferProgress } from "./transfer-progress.jsx";
import "./cloudflare-r2-storage.css";

const EMPTY_VALUES = { accountId: "", jurisdiction: "default", bucket: "", prefix: "" };
const VALUE_FIELDS = ["accountId", "jurisdiction", "bucket", "prefix"];

/**
 * The R2 controller, kept running for as long as Settings is mounted (always),
 * like the Google Drive one.
 */
export function useCloudflareR2Storage({ onArchiveChanged } = {}) {
  const callbackRef = useRef(onArchiveChanged);
  callbackRef.current = onArchiveChanged;
  const controllerRef = useRef(null);
  if (!controllerRef.current) controllerRef.current = createCloudflareR2StorageController({ onArchiveChanged: (info) => callbackRef.current?.(info) });
  const controller = controllerRef.current;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => {
    void controller.start();
    return () => controller.stop();
  }, [controller]);
  return { controller, snapshot };
}

export function R2Badge({ status }) {
  const badge = r2StatusBadge(status);
  return <span className={`r2-badge is-${badge.tone}`}>{badge.label}</span>;
}

function Field({ id, label, hint, error, warning, children }) {
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`, warning && `${id}-warning`].filter(Boolean).join(" ") || undefined;
  return (
    <div className="r2-field">
      <label htmlFor={id}>{label}</label>
      {children({ "aria-describedby": describedBy, "aria-invalid": error ? true : undefined })}
      {error && <p className="r2-field__error" id={`${id}-error`}>{error}</p>}
      {!error && warning && <p className="r2-field__warning" id={`${id}-warning`}>{warning}</p>}
      {hint && <p className="drive-hint" id={`${id}-hint`}>{hint}</p>}
    </div>
  );
}

function Verification({ verification, busy, onRetry }) {
  if (busy) {
    return <p className="drive-working" role="status"><SpinnerGap size={14} className="drive-spinner" aria-hidden="true" /> Verifico la connessione con Cloudflare R2…</p>;
  }
  if (!verification) return null;
  if (verification.ok) {
    const caps = verification.capabilities;
    return (
      <div className="drive-success r2-verification" role="status">
        <p><CheckCircle size={15} weight="fill" aria-hidden="true" /> Connesso{verification.checkedAt ? ` · verificato ${formatCheckedAgo(verification.checkedAt)}` : ""}</p>
        <ul className="r2-capabilities" aria-label="Permessi verificati">
          <li className={caps.list ? "is-ok" : ""}>lettura {caps.list ? "✓" : "✗"}</li>
          <li className={caps.write ? "is-ok" : ""}>scrittura {caps.write ? "✓" : "✗"}</li>
          <li className={caps.delete ? "is-ok" : ""}>eliminazione {caps.delete ? "✓" : "✗"}</li>
        </ul>
      </div>
    );
  }
  const error = verification.error;
  return (
    <div className="drive-alert r2-verification" role="status">
      <p><XCircle size={15} weight="fill" aria-hidden="true" /> {error?.message || "La connessione non è riuscita."}{verification.checkedAt ? ` (${formatCheckedAgo(verification.checkedAt)})` : ""}</p>
      {error?.action && <p className="r2-verification__action">{error.action}</p>}
      {error?.retryable && <button type="button" className="secondary-button drive-retry" onClick={onRetry}><ArrowClockwise size={14} aria-hidden="true" /> Riprova</button>}
    </div>
  );
}

/**
 * Settings › Cloud backup › Cloudflare R2: destination, credentials and the
 * connection test. In the desktop app (managed) everything is read-only and
 * points at the control panel; the test still works.
 */
export function CloudflareR2Settings({ controller, snapshot, open }) {
  const config = snapshot.config;
  const status = snapshot.status;
  const busy = snapshot.busy;
  const managed = Boolean(config?.managed);
  const editable = Boolean(config?.editable) && !managed;
  const locked = new Set(config?.lockedFields || []);
  const idPrefix = useId().replace(/:/g, "");
  const id = (name) => `r2-${idPrefix}-${name}`;

  const [form, setForm] = useState(EMPTY_VALUES);
  const [dirty, setDirty] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [accessKeyId, setAccessKeyId] = useState("");
  const [secretAccessKey, setSecretAccessKey] = useState("");
  const [pasted, setPasted] = useState(false);
  const [confirm, setConfirm] = useState(null);

  // Follow the server while the form is untouched.
  useEffect(() => {
    if (!dirty && config) setForm(config.values);
  }, [config, dirty]);

  useEffect(() => {
    if (open) void controller.poll();
  }, [open, controller]);

  const credentialsPresent = Boolean(config?.credentials.accessKeyId.present && config?.credentials.secretAccessKey.present);
  const showCredentialInputs = editable && (!credentialsPresent || replacing);
  const credentialsEntered = Boolean(accessKeyId.trim() || secretAccessKey.trim());
  const candidate = { ...form, ...(credentialsEntered ? { accessKeyId, secretAccessKey } : {}) };
  const validation = validateR2Values(candidate, { required: credentialsEntered || replacing ? ["accessKeyId", "secretAccessKey"] : [] });
  const changedValues = config
    ? VALUE_FIELDS.filter((field) => normalizeR2Field(field, form[field]) !== config.values[field])
    : [];
  const canSave = editable && !busy && validation.valid && (changedValues.length > 0 || credentialsEntered);
  const errorFor = (field) => {
    if (snapshot.fieldErrors?.[field]) return snapshot.fieldErrors[field];
    const value = field in form ? form[field] : field === "accessKeyId" ? accessKeyId : secretAccessKey;
    // Required-field messages only once something was typed or a pair is half done.
    if (!String(value || "").trim() && !(credentialsEntered && (field === "accessKeyId" || field === "secretAccessKey"))) return null;
    return validation.fields[field] || null;
  };
  const endpoint = config?.endpointOverridden ? config.endpoint : deriveR2Endpoint(form.accountId, form.jurisdiction);
  const keyPrefix = r2KeyPrefix(form.prefix);
  const verification = status?.verification?.current ? status.verification : snapshot.lastVerification;
  const backupActive = Boolean(status?.backup?.enabled);

  const update = (field, value) => {
    setDirty(true);
    setPasted(false);
    if (field === "accountId") {
      const parsed = parseR2EndpointPaste(value);
      if (parsed) {
        setForm((current) => ({ ...current, accountId: parsed.accountId, jurisdiction: parsed.jurisdiction }));
        setPasted(true);
        return;
      }
    }
    setForm((current) => ({ ...current, [field]: value }));
  };

  const resetForm = () => {
    setDirty(false);
    setReplacing(false);
    setAccessKeyId("");
    setSecretAccessKey("");
    setPasted(false);
    if (config) setForm(config.values);
    controller.clearMessages();
  };

  const save = async (event) => {
    event.preventDefault();
    if (!canSave) return;
    const values = Object.fromEntries(changedValues.map((field) => [field, form[field]]));
    const credentials = credentialsEntered ? { accessKeyId, secretAccessKey } : undefined;
    // The secret leaves the inputs as soon as it is sent.
    setAccessKeyId("");
    setSecretAccessKey("");
    const result = await controller.saveConfig({ values, credentials });
    if (result) {
      setDirty(false);
      setReplacing(false);
    }
  };

  const runClear = async () => {
    const which = confirm;
    const done = which === "config" ? await controller.clearConfig() : await controller.clearCredentials();
    if (done) {
      setConfirm(null);
      setDirty(false);
      setReplacing(false);
    }
  };

  const readOnly = (field) => !editable || locked.has(field) || Boolean(busy);
  const lockedHint = (field) => (locked.has(field) ? "Impostato dall’ambiente del processo: non modificabile da qui." : null);

  return (
    <div className="drive-settings r2-settings" lang="it">
      <header className="drive-settings__intro">
        <div className="drive-section-heading">
          <h2>Cloudflare R2</h2>
          <R2Badge status={busy === "verify" ? { state: "verifying" } : status} />
        </div>
        <p>Un bucket R2 tuo, raggiunto con un token dedicato. Qui imposti la destinazione e le credenziali e verifichi che funzionino.</p>
        <p className="drive-hint">Serve un token R2 con permesso “Object Read &amp; Write” limitato al bucket. I passaggi sono in <code>docs/cloudflare-r2-operations.md</code>.</p>
      </header>

      {managed && (
        <p className="drive-success r2-managed">
          Le impostazioni di Cloudflare R2 sono gestite dall’app desktop: icona di Wardrobe nella barra dei menu o nell’area di notifica › Settings… › Cloudflare R2. Il server si riavvia da solo.
        </p>
      )}
      {snapshot.statusError && <p className="drive-alert" role="status">{snapshot.statusError}</p>}
      {snapshot.actionError && (
        <div className="drive-alert" role="alert">
          <p>{snapshot.actionError.message}</p>
          {snapshot.actionError.action && <p className="r2-verification__action">{snapshot.actionError.action}</p>}
        </div>
      )}
      {snapshot.notice && <p className="drive-working" role="status"><SpinnerGap size={14} className="drive-spinner" aria-hidden="true" /> {snapshot.notice}</p>}
      {status?.state === "configuration_invalid" && !dirty && (
        <p className="drive-alert" role="status">Alcuni valori salvati non sono validi: {status.invalid.join(", ")}. Correggili qui sotto.</p>
      )}
      {status?.maintenance.active && <p className="drive-working" role="status">L’archivio è in manutenzione: le modifiche riprendono appena finisce.</p>}

      <form className="r2-form" onSubmit={save} noValidate aria-busy={busy === "save" || undefined}>
        <section className="r2-card" aria-labelledby={id("destination")}>
          <h3 id={id("destination")}>Destinazione</h3>
          <Field id={id("account")} label="Account ID" error={errorFor("accountId")} hint={lockedHint("accountId") || (pasted ? "Ho ricavato Account ID e giurisdizione dall’endpoint." : "32 caratteri esadecimali. Puoi anche incollare l’endpoint S3 mostrato da Cloudflare.")}>
            {(aria) => (
              <input id={id("account")} {...aria} value={form.accountId} readOnly={readOnly("accountId")} autoComplete="off" spellCheck={false} placeholder="0123456789abcdef0123456789abcdef" onChange={(event) => update("accountId", event.target.value)} />
            )}
          </Field>

          <fieldset className="r2-jurisdiction" disabled={readOnly("jurisdiction")}>
            <legend>Giurisdizione</legend>
            {[["default", "Standard"], ["eu", "UE"]].map(([value, label]) => (
              <label key={value} className={form.jurisdiction === value ? "is-selected" : ""}>
                <input type="radio" name={id("jurisdiction")} value={value} checked={form.jurisdiction === value} onChange={() => update("jurisdiction", value)} />
                {label}
              </label>
            ))}
            <p className="drive-hint">{lockedHint("jurisdiction") || "Si sceglie quando si crea il bucket. Un bucket UE si raggiunge solo con “UE”."}</p>
          </fieldset>

          <div className="r2-endpoint">
            <span>Endpoint</span>
            <code>{endpoint || "—"}</code>
            {config?.endpointOverridden && <span className="drive-hint">personalizzato (CLOUDFLARE_R2_ENDPOINT)</span>}
          </div>

          <Field id={id("bucket")} label="Bucket" error={errorFor("bucket")} hint={lockedHint("bucket") || "Il bucket deve già esistere."}>
            {(aria) => (
              <input id={id("bucket")} {...aria} value={form.bucket} readOnly={readOnly("bucket")} autoComplete="off" spellCheck={false} placeholder="wardrobe-backup" onChange={(event) => update("bucket", event.target.value)} />
            )}
          </Field>

          <Field id={id("prefix")} label="Prefisso (facoltativo)" error={errorFor("prefix")} hint={lockedHint("prefix") || (keyPrefix ? `Gli oggetti finiscono in ${keyPrefix}…` : "Vuoto: gli oggetti finiscono nella radice del bucket.")}>
            {(aria) => (
              <input id={id("prefix")} {...aria} value={form.prefix} readOnly={readOnly("prefix")} autoComplete="off" spellCheck={false} placeholder="wardrobe" onChange={(event) => update("prefix", event.target.value)} />
            )}
          </Field>
          {backupActive && changedValues.length > 0 && (
            <p className="drive-alert" role="status">Il backup su Cloudflare R2 è attivo: per cambiare destinazione disattivalo prima.</p>
          )}
        </section>

        <section className="r2-card" aria-labelledby={id("credentials")}>
          <div className="drive-section-heading">
            <h3 id={id("credentials")}><Key size={15} aria-hidden="true" /> Credenziali</h3>
          </div>
          {credentialsPresent && !replacing && (
            <p className="r2-credentials">
              Access Key ID <code>{config.credentials.accessKeyId.hint}</code> · Secret <code>{config.credentials.secretAccessKey.hint}</code>
            </p>
          )}
          {!credentialsPresent && !showCredentialInputs && <p className="drive-hint">Nessuna credenziale salvata.</p>}
          {showCredentialInputs && (
            <>
              <Field id={id("access-key")} label="Access Key ID" error={errorFor("accessKeyId")} warning={validation.warnings.accessKeyId} hint={lockedHint("accessKeyId")}>
                {(aria) => (
                  <input id={id("access-key")} {...aria} type="password" value={accessKeyId} readOnly={readOnly("accessKeyId")} autoComplete="off" spellCheck={false} onChange={(event) => { setAccessKeyId(event.target.value); setDirty(true); }} />
                )}
              </Field>
              <Field id={id("secret")} label="Secret Access Key" error={errorFor("secretAccessKey")} warning={validation.warnings.secretAccessKey} hint={lockedHint("secretAccessKey") || "Cloudflare lo mostra una sola volta. Non serve il “Token value”."}>
                {(aria) => (
                  <input id={id("secret")} {...aria} type="password" value={secretAccessKey} readOnly={readOnly("secretAccessKey")} autoComplete="off" spellCheck={false} onChange={(event) => { setSecretAccessKey(event.target.value); setDirty(true); }} />
                )}
              </Field>
            </>
          )}
          {editable && credentialsPresent && (
            <div className="drive-actions">
              {!replacing
                ? <button type="button" className="secondary-button" disabled={Boolean(busy) || locked.has("accessKeyId") || locked.has("secretAccessKey")} onClick={() => setReplacing(true)}>Sostituisci credenziali</button>
                : <button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={() => { setReplacing(false); setAccessKeyId(""); setSecretAccessKey(""); }}>Annulla sostituzione</button>}
              <button type="button" className="secondary-button" disabled={Boolean(busy) || backupActive} onClick={() => setConfirm("credentials")}>Rimuovi credenziali</button>
            </div>
          )}
        </section>

        <div className="drive-actions r2-actions">
          {editable && (
            <button type="submit" className="primary-button" disabled={!canSave}>
              {busy === "save" ? <SpinnerGap size={14} className="drive-spinner" aria-hidden="true" /> : null} Salva
            </button>
          )}
          {editable && dirty && <button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={resetForm}>Annulla modifiche</button>}
          <button type="button" className="secondary-button" disabled={Boolean(busy) || !status?.configured || dirty} onClick={() => void controller.verify()}>
            Test connessione
          </button>
        </div>
      </form>

      <Verification verification={verification} busy={busy === "verify"} onRetry={() => void controller.verify()} />
      {status && !status.configured && status.state !== "unconfigured" && status.missing.length > 0 && (
        <p className="drive-hint">Mancano: {status.missing.map((field) => ({ accountId: "Account ID", bucket: "bucket", accessKeyId: "Access Key ID", secretAccessKey: "Secret Access Key" })[field] || field).join(", ")}.</p>
      )}

      {confirm && (
        <div className="drive-confirm" role="alertdialog" aria-labelledby={id("confirm")}>
          <p id={id("confirm")}>
            {confirm === "config"
              ? "Rimuovo tutta la configurazione Cloudflare R2 da questo computer. Il bucket e i suoi oggetti restano su Cloudflare."
              : "Rimuovo Access Key ID e Secret da questo computer. Il token resta valido su Cloudflare finché non lo revochi."}
          </p>
          <div className="drive-actions">
            <button type="button" className="primary-button is-danger" disabled={Boolean(busy)} onClick={() => void runClear()}>Rimuovi</button>
            <button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={() => setConfirm(null)}>Annulla</button>
          </div>
        </div>
      )}

      {editable && status && status.state !== "unconfigured" && !confirm && (
        <div className="drive-settings__footer">
          <span className="drive-hint">La configurazione è nel file <code>.env</code> di questa installazione.</span>
          <button type="button" className="delete-button" disabled={Boolean(busy) || backupActive} onClick={() => setConfirm("config")}>Rimuovi configurazione</button>
        </div>
      )}
    </div>
  );
}

const R2_OUTAGE_NOTICE = "Le modifiche vengono salvate sul computer. Quando Cloudflare R2 sarà di nuovo raggiungibile, verranno caricate nel bucket.";
const R2_FREE_TIER_BYTES = 10e9;
const DATE = new Intl.DateTimeFormat("it-IT", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const TIME = new Intl.DateTimeFormat("it-IT", { hour: "2-digit", minute: "2-digit" });
const COUNT = new Intl.NumberFormat("it-IT", { useGrouping: "always" });

function formatWhen(iso) {
  const time = Date.parse(iso || "");
  return Number.isFinite(time) ? DATE.format(new Date(time)) : "";
}

function sizeLine(side) {
  return `${COUNT.format(side.files)} file · ${formatR2Bytes(side.bytes)}`;
}

/** The state line of the backup: `{ tone, label }`. */
function backupState(backup, restore) {
  if (restore && ["downloading", "verifying", "swapping"].includes(restore.stage)) return { tone: "busy", label: "Ripristino in corso" };
  if (!backup?.enabled) return { tone: "off", label: "Disattivato: l’archivio è solo su questo computer." };
  switch (backup.state) {
    case "conflict": return { tone: "warn", label: "In pausa: un altro computer ha aggiornato il backup." };
    case "paused": return {
      tone: "warn",
      label: backup.pausedReason === "target_changed" ? "In pausa: bucket o prefisso sono cambiati."
        : backup.pausedReason === "local_import" ? "In pausa dopo un import locale: scegli quale copia tenere."
          : "In pausa.",
    };
    case "scanning": return { tone: "busy", label: "Controllo delle modifiche…" };
    case "syncing": return { tone: "busy", label: "Caricamento in corso" };
    case "publishing": return { tone: "busy", label: "Pubblicazione del backup…" };
    case "retry_wait": return { tone: "warn", label: `Nuovo tentativo alle ${backup.retryAt ? TIME.format(new Date(backup.retryAt)) : "—"}` };
    case "error": return { tone: "error", label: "Sincronizzazione ferma per un errore." };
    default: return { tone: "ok", label: backup.lastCompletedAt ? `Sincronizzato · ultimo backup ${formatWhen(backup.lastCompletedAt)}` : "Attivo: il primo backup partirà a breve." };
  }
}

const DECISION_COPY = {
  local_to_empty: (preview) => `Carico ${sizeLine(preview.local)} nel bucket vuoto.`,
  initialize: () => "Né questo computer né il bucket contengono dati: il backup parte dal primo capo che aggiungi.",
  equivalent: () => "Il bucket contiene già lo stesso archivio di questo computer: attivo la sincronizzazione senza ricaricarlo.",
  r2_to_empty: (preview) => `Nel bucket c’è un backup del ${formatWhen(preview.remote.publishedAt)} (${sizeLine(preview.remote)}). Questo computer non ha dati.`,
  local_invalid: () => "L’archivio su questo computer è danneggiato o incompleto. Puoi sostituirlo con il backup su Cloudflare R2.",
  unavailable: (preview) => preview.remote.error?.message || "Non riesco a leggere il bucket in modo affidabile: non lo considero vuoto.",
};

const CHOICE_LABELS = {
  "use-local": (preview) => (preview.decision === "local_to_empty" ? "Carica e attiva" : "Usa questo computer"),
  initialize: () => "Attiva",
  equivalent: () => "Attiva",
  "use-r2": (preview) => (preview.operation === "restore" ? "Ripristina da Cloudflare R2" : preview.decision === "r2_to_empty" ? "Ripristina e attiva" : "Usa Cloudflare R2"),
};

/** The open activation/restore preview, inline in the slot. */
function R2Preview({ preview, busy, onChoose, onRetry }) {
  const [confirmLocal, setConfirmLocal] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const firstRef = useRef(null);
  useEffect(() => { firstRef.current?.focus({ preventScroll: true }); }, [preview.token]);
  const replacesLocal = preview.local.populated;
  const working = Boolean(busy);
  const choices = preview.choices.filter((choice) => choice !== "cancel");
  return (
    <div className="drive-preview r2-preview" role="group" aria-labelledby="r2-preview-title" tabIndex={-1} ref={firstRef}>
      <strong id="r2-preview-title">{preview.operation === "restore" ? "Ripristino da Cloudflare R2" : "Attivazione di Cloudflare R2"}</strong>
      {preview.decision === "different" ? (
        <div className="r2-compare">
          <div><span>Questo computer</span><p>{sizeLine(preview.local)}</p></div>
          <div><span>Cloudflare R2</span><p>{sizeLine(preview.remote)}{preview.remote.publishedAt ? ` · ${formatWhen(preview.remote.publishedAt)}` : ""}{preview.remote.writerLabel && !preview.remote.writerIsThisInstallation ? ` · da ${preview.remote.writerLabel}` : ""}</p></div>
        </div>
      ) : (
        <p>{(DECISION_COPY[preview.decision] || DECISION_COPY.unavailable)(preview)}</p>
      )}
      {choices.includes("use-r2") && replacesLocal && (
        <label className="r2-confirm-check">
          <input type="checkbox" checked={confirmReplace} onChange={(event) => setConfirmReplace(event.target.checked)} />
          Sostituisci tutto l’archivio di questo computer ({sizeLine(preview.local)}) con il backup. Quello che c’è solo qui va perso.
        </label>
      )}
      {choices.includes("use-local") && preview.decision === "different" && (
        <label className="r2-confirm-check">
          <input type="checkbox" checked={confirmLocal} onChange={(event) => setConfirmLocal(event.target.checked)} />
          Sovrascrivi il backup su Cloudflare R2 con questo computer.
        </label>
      )}
      <div className="drive-preview__choices">
        <button type="button" className="secondary-button" disabled={working && busy !== "cancel-preview"} onClick={() => void onChoose("cancel")}>Annulla</button>
        {preview.decision === "unavailable" && <button type="button" className="secondary-button" disabled={working} onClick={() => void onRetry()}>Riprova</button>}
        {choices.map((choice) => {
          const blocked = (choice === "use-r2" && replacesLocal && !confirmReplace) || (choice === "use-local" && preview.decision === "different" && !confirmLocal);
          return (
            <button key={choice} type="button" className="primary-button" disabled={working || blocked} aria-busy={busy === `choose-${choice}`} onClick={() => void onChoose(choice)}>
              {(CHOICE_LABELS[choice] || (() => choice))(preview)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Settings › Cloud backup › Cloudflare R2 › Backup e ripristino: mode,
 * state, progress, conflicts, restore and the migration from Google Drive.
 * The selected mode follows `backup.enabled` from the server, never a click.
 */
export function CloudflareR2BackupSlot({ controller, snapshot, driveBackupEnabled = false, driveConnected = false, onOpenDrive }) {
  const status = snapshot.status;
  const backup = status?.backup || null;
  const restore = status?.restore || null;
  const preview = snapshot.preview;
  const busy = snapshot.busy;
  const name = useId();
  const connected = status?.state === "connected" || Boolean(backup?.enabled);
  const restoring = restore && ["downloading", "verifying", "swapping"].includes(restore.stage);
  const state = backupState(backup, restore);
  const blocked = Boolean(busy) || Boolean(preview) || restoring || status?.maintenance?.active;
  const showMigration = driveBackupEnabled && !backup?.enabled;
  const [driveRetiredSeen, setDriveRetiredSeen] = useState(false);

  return (
    <section className="drive-backup r2-backup-slot" aria-labelledby={`${name}-heading`} lang="it" data-slot="r2-backup">
      <h3 id={`${name}-heading`}>Backup e ripristino</h3>
      {!connected && <p className="drive-hint">Verifica la connessione per attivare il backup.</p>}

      {showMigration && (
        <div className="r2-migration" role="group" aria-labelledby={`${name}-migration`}>
          <strong id={`${name}-migration`}>Migra da Google Drive</strong>
          <ol>
            <li>Il backup su Cloudflare R2 parte dai dati di questo computer.</li>
            <li>Al primo backup completo Google Drive smette di ricevere modifiche; la copia su Drive resta.</li>
          </ol>
        </div>
      )}
      {backup?.driveRetiredAt && !driveRetiredSeen && (
        <div className="drive-success" role="status">
          <p>Migrazione completata: Google Drive non riceve più modifiche; la copia su Drive resta intatta.</p>
          <button type="button" className="secondary-button" onClick={() => setDriveRetiredSeen(true)}>Ok</button>
        </div>
      )}

      <fieldset className="r2-mode" disabled={!connected || blocked}>
        <legend className="sr-only">Modalità archivio</legend>
        <label>
          <input type="radio" name={`${name}-mode`} checked={!backup?.enabled} onChange={() => { if (backup?.enabled) controller.clearMessages(); }} />
          Solo locale
        </label>
        <label>
          <input type="radio" name={`${name}-mode`} checked={Boolean(backup?.enabled)} onChange={() => { if (!backup?.enabled) void controller.previewActivation(); }} />
          Locale + Cloudflare R2
        </label>
      </fieldset>

      <p className="drive-backup__state"><span className={`drive-dot is-${state.tone}`} aria-hidden="true" />{state.label}</p>

      {backup?.enabled && backup.remote && (
        <p className="drive-hint">
          {COUNT.format(backup.remote.fileCount || 0)} file · {formatR2Bytes(backup.remote.totalBytes)} · spazio usato {formatR2Bytes(backup.remote.storageBytes)}/{formatR2Bytes(R2_FREE_TIER_BYTES)} (free tier)
        </p>
      )}

      {backup?.transfer && !restoring && <TransferProgress transfer={backup.transfer} label="Caricamento su Cloudflare R2" />}

      {backup?.state === "conflict" && backup.conflict && (
        <div className="drive-alert" role="status">
          <p>
            Un altro computer{backup.conflict.remoteWriterLabel ? ` (${backup.conflict.remoteWriterLabel})` : ""} ha aggiornato il backup
            {backup.conflict.remotePublishedAt ? ` il ${formatWhen(backup.conflict.remotePublishedAt)}` : ""}. La sincronizzazione è in pausa.
          </p>
          <button type="button" className="secondary-button" disabled={blocked} onClick={() => void controller.previewActivation()}>Rivedi e scegli</button>
        </div>
      )}
      {backup?.state === "paused" && backup.pausedReason === "target_changed" && (
        <div className="drive-alert" role="status">
          <p>Bucket o prefisso sono cambiati.</p>
          <button type="button" className="secondary-button" disabled={blocked} onClick={() => void controller.previewActivation()}>Rivedi l’archivio</button>
        </div>
      )}
      {backup?.state === "paused" && backup.pausedReason === "local_import" && (
        <div className="drive-alert" role="status">
          <p>
            Sincronizzazione in pausa dopo un import locale: scegli quale copia tenere. «Usa questo computer» pubblica
            l’archivio appena importato su Cloudflare R2; «Usa Cloudflare R2» lo sostituisce con il backup nel bucket.
          </p>
          <button type="button" className="secondary-button" disabled={blocked} onClick={() => void controller.previewActivation()}>Rivedi e scegli</button>
        </div>
      )}
      {backup?.error && ["retry_wait", "error"].includes(backup.state) && (
        <div className="drive-alert" role="status">
          <p>{backup.error.message}{backup.retryAt ? ` Nuovo tentativo alle ${TIME.format(new Date(backup.retryAt))}.` : ""}</p>
        </div>
      )}

      {restoring && (
        <div className="r2-restore-progress">
          {restore.stage === "swapping"
            ? <TransferProgress transfer={null} label="Sostituzione dell’archivio…" indeterminate />
            : <TransferProgress transfer={restore.transfer} label="Scaricamento da Cloudflare R2" indeterminate={!restore.transfer} />}
          {restore.stage !== "swapping" && <p className="drive-hint">Puoi continuare a usare Wardrobe durante il download.</p>}
        </div>
      )}
      {restore?.stage === "interrupted" && restore.resumable && (
        <div className="drive-alert" role="group" aria-label="Ripristino interrotto">
          <p>Ripristino interrotto{restore.transfer ? `: ${COUNT.format(restore.transfer.doneFiles + restore.transfer.skippedFiles)}/${COUNT.format(restore.transfer.files + restore.transfer.skippedFiles)} file già scaricati` : ""}.</p>
          <div className="drive-preview__choices">
            <button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={() => void controller.abandonRestore()}>Abbandona</button>
            <button type="button" className="primary-button" disabled={Boolean(busy)} onClick={() => void controller.resumeRestore()}>Riprendi</button>
          </div>
        </div>
      )}
      {restore?.stage === "complete" && <p className="drive-success" role="status">Ripristino completato. La sincronizzazione con Cloudflare R2 è attiva.</p>}
      {restore?.stage === "failed" && restore.error && <p className="drive-alert" role="status">{restore.error.message}</p>}
      {restore?.stage === "recovery_required" && <p className="drive-alert" role="status">{restore.error?.message || "Il ripristino non si è chiuso in modo verificabile. Non toccare la cartella .cloudflare-r2 e riapri Settings più tardi."}</p>}

      {preview && <R2Preview preview={preview} busy={busy} onChoose={controller.choose} onRetry={() => (preview.operation === "restore" ? controller.previewRestore() : controller.previewActivation())} />}

      {snapshot.archiveNotice === "activated" && <p className="drive-success" role="status">Backup attivato. Il caricamento continua in background: puoi chiudere Settings.</p>}
      {snapshot.archiveNotice === "restore-started" && <p className="drive-success" role="status">Ripristino avviato. Continua anche se chiudi Settings.</p>}
      {snapshot.actionError && !snapshot.fieldErrors && <p className="drive-alert" role="status">{snapshot.actionError.message}{snapshot.actionError.action ? ` ${snapshot.actionError.action}` : ""}</p>}

      {!preview && (
        <div className="drive-actions">
          {backup?.enabled && (
            <button type="button" className="secondary-button" disabled={blocked || ["syncing", "publishing", "scanning"].includes(backup.state)} aria-busy={busy === "sync-now"} onClick={() => void controller.syncNow()}>
              {backup.error ? "Riprova ora" : "Sincronizza ora"}
            </button>
          )}
          {showMigration && (
            <button type="button" className="primary-button" disabled={!connected || blocked} onClick={() => void controller.previewActivation()}>Attiva Cloudflare R2</button>
          )}
          {showMigration && driveConnected && onOpenDrive && (
            <button type="button" className="secondary-button" onClick={onOpenDrive}>Ripristina da Google Drive</button>
          )}
          <button type="button" className="secondary-button" disabled={!connected || blocked} aria-busy={busy === "restore-preview"} onClick={() => void controller.previewRestore()}>Ripristina da Cloudflare R2</button>
          {backup?.enabled && (
            <button type="button" className="secondary-button" disabled={blocked} aria-busy={busy === "disable"} onClick={() => void controller.disable()}>Disattiva</button>
          )}
        </div>
      )}

      <p className="drive-last-backup">{backup?.lastCompleted?.completedAt
        ? <>Ultimo backup completato: <strong>{formatWhen(backup.lastCompleted.completedAt)}</strong> · {COUNT.format(backup.lastCompleted.fileCount)} file · {formatR2Bytes(backup.lastCompleted.totalBytes)}</>
        : "Nessun backup su Cloudflare R2 completato finora."}</p>
    </section>
  );
}

/** Outside Settings: backup on, R2 unreachable. Local editing stays available. */
export function CloudflareR2OfflineNotice({ status }) {
  const offline = Boolean(status?.backup?.enabled && status.backup.outageNotice);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => { if (!offline) setDismissed(false); }, [offline]);
  if (!offline || dismissed) return null;
  return (
    <div className="drive-offline-notice r2-offline-notice" role="status" lang="it">
      <p>{R2_OUTAGE_NOTICE}</p>
      <button type="button" aria-label="Chiudi avviso" onClick={() => setDismissed(true)}><X size={14} weight="bold" /></button>
    </div>
  );
}

/** A small indicator next to the gear during a transfer; a click opens Settings › Cloud backup › R2. */
export function CloudflareR2ActivityChip({ status, onOpen }) {
  const restoring = status?.restore && ["downloading", "verifying", "swapping"].includes(status.restore.stage);
  const transfer = restoring ? status.restore.transfer : status?.backup?.transfer;
  if (!restoring && !transfer) return null;
  const text = formatTransfer(transfer);
  const percent = text?.ratio !== null && text?.ratio !== undefined ? `${Math.round(text.ratio * 100)}%` : "…";
  const label = `${restoring ? "Ripristino" : "Backup"} ${percent}`;
  return (
    <button type="button" className="r2-activity-chip" lang="it" onClick={onOpen} title={text?.line || label} aria-label={`${label}: apri Cloud backup`}>
      {restoring ? <CloudArrowDown size={14} aria-hidden="true" /> : <CloudArrowUp size={14} aria-hidden="true" />}
      <span>{label}</span>
    </button>
  );
}
