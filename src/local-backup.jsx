import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { DownloadSimple, SpinnerGap } from "@phosphor-icons/react";
import { createLocalBackupController, formatArchiveSummary, formatBackupBytes } from "./local-backup.js";
import "./local-backup.css";

/**
 * Settings › Local backup. Mounted only while its tab is shown: the
 * controller starts with the panel and stops with it (nothing runs in the
 * background; the browser owns the download once it starts).
 */
export function useLocalBackup() {
  const controllerRef = useRef(null);
  if (!controllerRef.current) controllerRef.current = createLocalBackupController();
  const controller = controllerRef.current;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => {
    void controller.start();
    return () => controller.stop();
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

/**
 * "Ripristina da un backup": informative in this version (the command line
 * import). docs/local-backup-feature-06.md replaces it with the web import,
 * which is why it is a component of its own.
 */
export function LocalBackupRestoreInfo() {
  const id = useId();
  return (
    <section className="local-backup-card" aria-labelledby={`${id}-title`}>
      <div className="drive-section-heading">
        <h3 id={`${id}-title`}>Ripristina da un backup</h3>
      </div>
      <p>
        Il ripristino <strong>sostituisce tutto l’archivio</strong> di questa installazione con il contenuto del backup:
        non unisce i due archivi. I dati attuali restano in una cartella <code>data.before-import-…</code> accanto.
      </p>
      <ol className="local-backup-steps">
        <li>Ferma Wardrobe (<code>npm run start</code> o <code>npm run dev</code>).</li>
        <li>
          Dalla cartella del progetto esegui{" "}
          <code>node scripts/server.mjs import-data --from &lt;file.zip&gt; --to data --replace</code>
          {" "}(aggiungi <code>--settings apply</code> per applicare anche le impostazioni del backup).
        </li>
        <li>Riavvia Wardrobe. Le sincronizzazioni cloud non ripartono da sole: riattivale da Cloud backup.</li>
      </ol>
      <p className="drive-hint">Tutti i passaggi e le opzioni sono in <code>docs/local-backup-operations.md</code>.</p>
    </section>
  );
}

export function LocalBackupSettings() {
  const { controller, snapshot } = useLocalBackup();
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
          <LocalBackupRestoreInfo />
        </>
      )}
    </div>
  );
}
