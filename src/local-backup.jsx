import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { DownloadSimple, SpinnerGap, UploadSimple } from "@phosphor-icons/react";
import {
  createLocalBackupController, formatArchiveSummary, formatBackupBytes, formatImportDate, importGroupLabel, importGroupReason, presentLocalBackupError,
} from "./local-backup.js";
import "./local-backup.css";

/**
 * Settings › Local backup. Mounted only while its tab is shown: the
 * controller starts with the panel and stops with it. The browser owns a
 * download once it starts; an import, once confirmed, runs on the server
 * and its outcome is shown again when the tab reopens.
 * `onArchiveChanged` reloads the app's data after an import;
 * `onMaintenanceChange(active, error)` lets the rest of the app wait.
 */
export function useLocalBackup({ onArchiveChanged, onMaintenanceChange } = {}) {
  const callbacks = useRef({ onArchiveChanged, onMaintenanceChange });
  callbacks.current = { onArchiveChanged, onMaintenanceChange };
  const controllerRef = useRef(null);
  if (!controllerRef.current) {
    controllerRef.current = createLocalBackupController({
      onArchiveChanged: () => callbacks.current.onArchiveChanged?.(),
      onMaintenanceChange: (active, error) => callbacks.current.onMaintenanceChange?.(active, error),
    });
  }
  const controller = controllerRef.current;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => {
    void controller.start();
    return () => {
      controller.stop();
      callbacks.current.onMaintenanceChange?.(false, null);
    };
  }, [controller]);
  return { controller, snapshot };
}

function ExportResult({ exported }) {
  if (!exported) return null;
  return (
    <p className="drive-success">
      Download avviato: {formatArchiveSummary(exported)} in un file di {formatBackupBytes(exported.zipBytes)}
      {exported.settings ? " con le impostazioni" : ""}. L’avanzamento è quello del browser; il backup si apre con
      «Ripristina da un backup».
    </p>
  );
}

function ExportError({ error }) {
  if (!error) return null;
  return (
    <div className="drive-alert local-backup-error">
      <p>{error.message}</p>
      {error.problems.length > 0 && (
        <ul className="local-backup-problems" aria-label="Problemi dell’archivio">
          {error.problems.map((problem) => <li key={problem}>{problem}</li>)}
        </ul>
      )}
      {error.moreProblems > 0 && <p className="local-backup-more">…e altri {error.moreProblems}.</p>}
    </div>
  );
}

function ExportCard({ controller, snapshot }) {
  const id = useId();
  const [settings, setSettings] = useState(false);
  const status = snapshot.status;
  const maintenance = status?.maintenance.active === true;
  const running = status?.export.running === true;
  const busy = snapshot.busy === "export";
  const disabled = busy || maintenance || running || !status;

  return (
    <section className="local-backup-card" aria-labelledby={`${id}-title`}>
      <div className="drive-section-heading">
        <h3 id={`${id}-title`}>Esporta un backup</h3>
      </div>
      <p>
        Un file <code>.zip</code> con tutto l’archivio: capi, outfit, ispirazioni, foto di riferimento e preferenze.
        Si ripristina su questo computer o su un’altra installazione di Wardrobe.
      </p>
      <p className="local-backup-summary">
        {status?.archive ? <>Archivio attuale: <strong>{formatArchiveSummary(status.archive)}</strong></> : status ? "Dimensione dell’archivio non disponibile." : "Leggo l’archivio…"}
      </p>
      <label className="local-backup-option">
        <input type="checkbox" checked={settings} disabled={busy} onChange={(event) => setSettings(event.target.checked)} />
        <span>Includi le impostazioni (provider, modelli, destinazioni cloud)</span>
      </label>
      <p className="drive-hint" id={`${id}-secrets`}>
        Le chiavi API e i token non vengono mai scaricati dal browser. Per includerli usa{" "}
        <code>npm run export-data -- --to &lt;file.zip&gt; --secrets</code> oppure l’app desktop.
      </p>
      {maintenance && (
        <p className="drive-working" id={`${id}-maintenance`}>
          L’archivio è in manutenzione (ripristino o sincronizzazione in corso): l’export si sblocca appena finisce.
        </p>
      )}
      {running && !busy && !maintenance && <p className="drive-working">C’è un export in corso: aspetta che il download finisca.</p>}
      <div className="drive-actions">
        <button
          type="button"
          className="primary-button"
          disabled={disabled}
          aria-busy={busy}
          aria-describedby={maintenance ? `${id}-maintenance` : `${id}-secrets`}
          onClick={() => void controller.exportBackup({ settings })}
        >
          {busy ? <SpinnerGap size={14} className="drive-spinner" aria-hidden="true" /> : <DownloadSimple size={14} aria-hidden="true" />}
          {busy ? "Preparo il backup…" : "Scarica backup"}
        </button>
      </div>
      <div className="local-backup-outcome" aria-live="polite" role="status">
        <ExportResult exported={snapshot.exported} />
        <ExportError error={snapshot.exportError} />
      </div>
    </section>
  );
}

const STAGE_LABELS = {
  uploading: "Il server riceve il file…",
  extracting: "Estraggo e verifico i file del backup…",
  verifying: "Verifico l’archivio del backup…",
  swapping: "Sostituisco l’archivio…",
  applying_settings: "Applico le impostazioni…",
};

const DECISION_COPY = {
  to_empty: "Su questo computer non ci sono dati: l’archivio del backup prenderà il loro posto.",
  equivalent: "Il backup contiene gli stessi capi, outfit e foto di questo computer.",
  different: "Il backup e questo computer contengono archivi diversi.",
  local_invalid: "L’archivio su questo computer è danneggiato o incompleto: il backup lo sostituirà.",
};

const BLOCKER_COPY = {
  drive_sync_active: "La sincronizzazione con Google Drive è attiva e Drive non ha un modo per riprenderla dopo una pausa: disattivala (o completa il passaggio a Cloudflare R2) da Cloud backup › Google Drive, poi torna qui.",
  drive_sync_unreadable: "Non riesco a leggere lo stato della sincronizzazione con Google Drive, quindi non posso escludere che sia attiva e l’import resta bloccato finché non si legge: riprova tra poco. Se il problema resta, controlla Cloud backup › Google Drive, oppure importa da riga di comando (import-data) con Wardrobe chiuso.",
  import_jobs_pending: "Ci sono import di capi in revisione: completali o annullali prima di ripristinare il backup.",
  sync_restore_pending: "Un ripristino da Cloudflare R2 è in corso o in attesa: concludilo o abbandonalo da Cloud backup.",
  archive_maintenance: "L’archivio è in manutenzione: riprova tra poco.",
  recovery_required: "Un’operazione precedente sull’archivio non si è chiusa correttamente: riavvia Wardrobe.",
};

const AI_MODE_LABELS = { prod: "PROD", test: "TEST" };

function Progress({ label, loaded = null, total = null }) {
  const known = Number.isFinite(loaded) && Number.isFinite(total) && total > 0;
  return (
    <div className="r2-transfer">
      {known
        ? <progress aria-label={label} max={total} value={Math.min(loaded, total)} aria-valuetext={`${formatBackupBytes(loaded)} di ${formatBackupBytes(total)}`} />
        : <progress aria-label={label} />}
      <p className="r2-transfer__line">{label}{known ? ` · ${formatBackupBytes(loaded)} di ${formatBackupBytes(total)}` : ""}</p>
    </div>
  );
}

/** An error from the controller (already presented) or from the import status (as the server sent it). */
function ImportError({ error }) {
  if (!error) return null;
  return <ExportError error={Array.isArray(error.problems) ? error : presentLocalBackupError(error)} />;
}

/** The preview of an uploaded backup and the user's choice. */
function ImportPreview({ controller, snapshot, current }) {
  const id = useId();
  const preview = current.preview;
  const [replace, setReplace] = useState(false);
  const [groups, setGroups] = useState([]);
  const [passphrase, setPassphrase] = useState("");
  const busy = snapshot.importBusy;
  const backupGroups = preview.settings?.groups || [];
  const chosen = groups.filter((group) => backupGroups.some((item) => item.id === group && item.available));
  const needsPassphrase = backupGroups.some((item) => chosen.includes(item.id) && item.secretNames.length > 0);
  const driveBlocked = preview.blockers.includes("drive_sync_active") || preview.blockers.includes("drive_sync_unreadable");
  const blocked = Boolean(busy) || driveBlocked || (preview.local.populated && !replace) || (needsPassphrase && !passphrase);

  // A refused passphrase is typed again; a new preview (new token) resets nothing else.
  useEffect(() => { if (snapshot.importError?.code === "passphrase_invalid") setPassphrase(""); }, [snapshot.importError]);

  const toggle = (group, on) => setGroups((list) => (on ? [...new Set([...list, group])] : list.filter((item) => item !== group)));
  const submit = async () => {
    const sent = await controller.confirmImport({ replaceConfirmed: replace, groups: chosen, passphrase: needsPassphrase ? passphrase : null });
    if (sent) setPassphrase("");
  };

  return (
    <div className="drive-preview local-backup-preview" role="group" aria-labelledby={`${id}-title`}>
      <strong id={`${id}-title`}>Anteprima del backup</strong>
      <dl className="local-backup-facts">
        <div><dt>Creato</dt><dd>{formatImportDate(preview.backup.createdAt) || "—"} · Wardrobe {preview.backup.appVersion} ({preview.backup.source})</dd></div>
        <div><dt>Nel backup</dt><dd>{formatArchiveSummary(preview.backup)}{preview.backup.aiMode ? ` · modalità AI ${AI_MODE_LABELS[preview.backup.aiMode] || preview.backup.aiMode}` : ""}</dd></div>
        <div><dt>Su questo computer</dt><dd>{preview.local.populated ? formatArchiveSummary(preview.local) : "nessun dato"}</dd></div>
      </dl>
      <p>{DECISION_COPY[preview.decision] || DECISION_COPY.different}</p>

      {preview.blockers.map((code) => <p key={code} className="drive-alert" role="status">{BLOCKER_COPY[code] || code}</p>)}
      {preview.sync.r2Enabled && (
        <p className="drive-hint">
          La sincronizzazione con Cloudflare R2 verrà messa in pausa: dopo l’import sceglierai quale copia tenere
          (Cloud backup › Cloudflare R2).
        </p>
      )}

      {preview.settings && (
        <fieldset className="local-backup-settings" disabled={Boolean(busy)}>
          <legend>Impostazioni contenute nel backup</legend>
          <p className="drive-hint">Scegli quali applicare a questa installazione (vengono scritte nel file <code>.env</code> dopo l’import).</p>
          {backupGroups.map((group) => (
            <div key={group.id} className="local-backup-group">
              <label className="local-backup-option">
                <input type="checkbox" checked={chosen.includes(group.id)} disabled={!group.available} onChange={(event) => toggle(group.id, event.target.checked)} />
                <span>
                  {importGroupLabel(group.id)}
                  {group.blockedReason ? <em className="local-backup-blocked"> — non applicabile: {importGroupReason(group.blockedReason)}</em> : null}
                </span>
              </label>
              <ul className="local-backup-values">
                {Object.entries(group.config).map(([key, value]) => <li key={key}><code>{key}</code> = <code>{value}</code></li>)}
                {group.secretNames.map((name) => <li key={name}><code>{name}</code> (segreto, cifrato)</li>)}
              </ul>
            </div>
          ))}
          {needsPassphrase && (
            <label className="local-backup-passphrase" htmlFor={`${id}-passphrase`}>
              <span>Passphrase dei segreti</span>
              <input id={`${id}-passphrase`} type="password" autoComplete="off" spellCheck={false} value={passphrase} onChange={(event) => setPassphrase(event.target.value)} />
            </label>
          )}
        </fieldset>
      )}

      {preview.local.populated && (
        <label className="r2-confirm-check">
          <input type="checkbox" checked={replace} disabled={Boolean(busy)} onChange={(event) => setReplace(event.target.checked)} />
          Sostituisci tutto l’archivio su questo computer ({formatArchiveSummary(preview.local)}) con il backup. Wardrobe conserva una copia
          dell’archivio attuale accanto alla cartella dei dati (o al suo interno, se lì non può): l’esito dell’import dice dove, o se non è stato possibile.
        </label>
      )}

      <div className="drive-preview__choices">
        <button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={() => void controller.cancelImport()}>Annulla</button>
        <button type="button" className="primary-button" disabled={blocked} aria-busy={busy === "confirm"} onClick={() => void submit()}>
          {busy === "confirm" ? "Avvio l’import…" : "Importa il backup"}
        </button>
      </div>
    </div>
  );
}

/** "Riprova il ripristino": the recovery a restart would run, on demand. */
function RecoverButton({ controller, snapshot }) {
  const busy = snapshot.importBusy === "recover";
  return (
    <div className="drive-actions">
      <button type="button" className="primary-button" disabled={Boolean(snapshot.importBusy)} aria-busy={busy} onClick={() => void controller.recoverImport()}>
        {busy && <SpinnerGap size={14} className="drive-spinner" aria-hidden="true" />}
        {busy ? "Ripristino in corso…" : "Riprova il ripristino"}
      </button>
    </div>
  );
}

/** Where the archive replaced by a committed import was kept, or that it could not be. */
function PreviousArchiveNote({ previous }) {
  if (!previous) return null;
  if (!previous.kept) return <p>Non è stato possibile conservare una copia dell’archivio precedente.</p>;
  return previous.location === "inside_data"
    ? <p>L’archivio precedente è conservato nella cartella dei dati, in <code>.local-backup/{previous.name}</code>: elimina la cartella quando non ti serve più.</p>
    : <p>L’archivio precedente è conservato accanto alla cartella dei dati, in <code>{previous.name}</code>: elimina la cartella quando non ti serve più.</p>;
}

/** A failure before anything moved, or a swap rolled back in place, whose coordination state could not be read or closed. */
const COORDINATION_FAILED = "L’import non è riuscito e l’archivio su questo computer non è cambiato: lo stato di coordinamento dell’archivio non si è potuto leggere o chiudere correttamente. Se si ripete, riavvia Wardrobe.";

function ImportOutcome({ controller, snapshot, current }) {
  const result = current.result;
  const settings = result?.settings;
  if (current.stage === "recovery_required") {
    return (
      <div className="drive-alert local-backup-error" role="status">
        <p>
          L’import si è interrotto e Wardrobe non è riuscito a dimostrare il ritorno all’archivio di prima. I file
          dell’import restano da parte come prova e le modifiche all’archivio sono bloccate finché il ripristino non si chiude.
        </p>
        <p>
          Chiudi i programmi che possono tenere aperti file nella cartella dei dati (antivirus, visualizzatori di immagini,
          OneDrive o Dropbox), controlla lo spazio libero su disco, poi riprova. Anche un riavvio di Wardrobe ritenta il ripristino.
        </p>
        <RecoverButton controller={controller} snapshot={snapshot} />
      </div>
    );
  }
  if (current.stage === "failed" && !result) {
    return (
      <div className="drive-alert local-backup-error" role="status">
        <p>{current.error?.code === "recovery_required" ? COORDINATION_FAILED : current.error?.message || "L’import non è riuscito. L’archivio su questo computer non è cambiato."}</p>
        {Array.isArray(current.error?.errors) && current.error.errors.length > 0 && (
          <ul className="local-backup-problems">{current.error.errors.slice(0, 20).map((line) => <li key={line}>{line}</li>)}</ul>
        )}
        <div className="drive-actions"><button type="button" className="secondary-button" disabled={Boolean(snapshot.importBusy)} onClick={() => void controller.cancelImport()}>Chiudi</button></div>
      </div>
    );
  }
  const committed = result?.outcome === "committed";
  return (
    <div className={committed ? "drive-success local-backup-result" : "drive-alert local-backup-result"} role="status">
      {committed
        ? <p>Backup importato{result.backup ? `: ${formatArchiveSummary(result.backup)}` : ""}{result.completedAt ? ` · ${formatImportDate(result.completedAt)}` : ""}.</p>
        : <p>L’import si è interrotto ed è stato annullato: l’archivio su questo computer è quello di prima.</p>}
      {result?.recoveredAfterCrash && <p>L’import non si era chiuso correttamente: Wardrobe l’ha concluso con il ripristino automatico.</p>}
      {committed && <PreviousArchiveNote previous={result.previousArchive} />}
      {settings && (
        <ul className="local-backup-values">
          {settings.applied.map((group) => <li key={`a-${group}`}>{importGroupLabel(group)}: applicate</li>)}
          {settings.skipped.map((item) => <li key={`s-${item.group}`}>{importGroupLabel(item.group)}: non applicate ({importGroupReason(item.reason)})</li>)}
          {settings.shadowed.length > 0 && <li>Restano in uso i valori dell’ambiente del processo per: {settings.shadowed.join(", ")}</li>}
        </ul>
      )}
      {(committed || result?.recoveredAfterCrash) && (
        <ul className="local-backup-steps">
          <li>Le sincronizzazioni cloud non ripartono da sole. Se usavi Cloudflare R2, apri Cloud backup › Cloudflare R2 e scegli quale copia tenere.</li>
          {committed && <li>Per Google Drive, ricollega l’account da Cloud backup › Google Drive se serve.</li>}
        </ul>
      )}
      <div className="drive-actions"><button type="button" className="secondary-button" disabled={Boolean(snapshot.importBusy)} onClick={() => void controller.cancelImport()}>Chiudi</button></div>
    </div>
  );
}

/**
 * "Ripristina da un backup": the web import (docs/local-backup-feature-06.md).
 * File → upload with progress → server-side extraction and verification →
 * preview → confirmation → swap → outcome. The command line import stays
 * documented for a stopped server.
 */
export function LocalBackupRestoreCard({ controller, snapshot }) {
  const id = useId();
  const inputRef = useRef(null);
  const [file, setFile] = useState(null);
  const status = snapshot.status;
  const current = status?.import || null;
  const uploading = snapshot.importBusy === "upload";
  const maintenance = status?.maintenance.active === true;
  const working = current && ["uploading", "extracting", "verifying", "swapping", "applying_settings"].includes(current.stage);
  const canUpload = !current || !["uploading", "extracting", "verifying", "ready", "swapping", "applying_settings", "recovery_required"].includes(current.stage);
  // An upload refused because a journal is still on disk (a swap whose cleanup failed): the same retry.
  const uploadNeedsRecovery = snapshot.importError?.code === "recovery_required" && (!current || ["complete", "failed"].includes(current.stage));

  const send = async () => {
    if (!file) return;
    const accepted = await controller.uploadBackup(file);
    if (accepted) {
      setFile(null);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  return (
    <section className="local-backup-card" aria-labelledby={`${id}-title`}>
      <div className="drive-section-heading">
        <h3 id={`${id}-title`}>Ripristina da un backup</h3>
      </div>
      <p>
        Il ripristino <strong>sostituisce tutto l’archivio</strong> di questa installazione con il contenuto del backup:
        non unisce i due archivi. Prima vedi un’anteprima e confermi.
      </p>

      {canUpload && !uploading && (
        <div className="local-backup-file">
          <input
            ref={inputRef}
            id={`${id}-file`}
            type="file"
            accept=".zip,application/zip"
            disabled={maintenance || Boolean(snapshot.importBusy) || !status}
            onChange={(event) => setFile(event.target.files?.[0] || null)}
          />
          <div className="drive-actions">
            <button type="button" className="primary-button" disabled={!file || maintenance || Boolean(snapshot.importBusy) || !status} onClick={() => void send()}>
              <UploadSimple size={14} aria-hidden="true" />
              Carica il backup
            </button>
          </div>
        </div>
      )}
      {uploading && (
        <>
          <Progress label="Caricamento del backup" loaded={snapshot.uploadProgress?.loaded ?? null} total={snapshot.uploadProgress?.total ?? null} />
          <p className="drive-hint">Tieni aperta questa pagina finché il caricamento non finisce.</p>
        </>
      )}
      {working && !uploading && (
        <>
          <Progress
            label={STAGE_LABELS[current.stage] || "Import in corso…"}
            loaded={current.transfer?.bytes ? current.transfer.doneBytes : null}
            total={current.transfer?.bytes || null}
          />
          {["uploading", "extracting", "verifying"].includes(current.stage) && (
            <div className="drive-actions"><button type="button" className="secondary-button" disabled={Boolean(snapshot.importBusy)} onClick={() => void controller.cancelImport()}>Annulla</button></div>
          )}
          {["swapping", "applying_settings"].includes(current.stage) && <p className="drive-hint">Non chiudere Wardrobe: l’operazione dura pochi istanti.</p>}
        </>
      )}
      {current?.stage === "ready" && current.preview && <ImportPreview key={current.preview.actionToken} controller={controller} snapshot={snapshot} current={current} />}
      {current?.stage === "ready" && current.error && <ImportError error={current.error} />}
      {current && ["complete", "failed", "recovery_required"].includes(current.stage) && <ImportOutcome controller={controller} snapshot={snapshot} current={current} />}
      <div className="local-backup-outcome" aria-live="polite" role="status">
        <ImportError error={snapshot.importError} />
      </div>
      {uploadNeedsRecovery && <RecoverButton controller={controller} snapshot={snapshot} />}
      <p className="drive-hint">
        A server fermo puoi anche usare <code>node scripts/server.mjs import-data --from &lt;file.zip&gt; --to data --replace</code>:
        tutti i passaggi sono in <code>docs/local-backup-operations.md</code>.
      </p>
    </section>
  );
}

export function LocalBackupSettings({ onArchiveChanged, onMaintenanceChange } = {}) {
  const { controller, snapshot } = useLocalBackup({ onArchiveChanged, onMaintenanceChange });
  const status = snapshot.status;
  return (
    <div className="drive-settings local-backup" lang="it">
      <header className="drive-settings__intro">
        <h2>Backup locale</h2>
        <p>Una copia completa del guardaroba in un singolo file, da tenere dove vuoi.</p>
      </header>
      {snapshot.statusError && <p className="drive-alert" role="status">{snapshot.statusError}</p>}
      {status?.managed ? (
        <p className="drive-success local-backup-managed">
          Nell’app desktop il backup locale si fa dal pannello di controllo: icona di Wardrobe nella barra dei menu o
          nell’area di notifica › Settings… › Storage, con «Export backup…» e «Import backup file…». Da lì puoi includere
          anche le chiavi API, protette da una passphrase.
        </p>
      ) : (
        <>
          <ExportCard controller={controller} snapshot={snapshot} />
          <LocalBackupRestoreCard controller={controller} snapshot={snapshot} />
        </>
      )}
    </div>
  );
}
