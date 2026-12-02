import { useCallback, useEffect, useState } from "react";
import * as api from "../api.js";
import { ErrorText, PathRow, Section } from "../components.jsx";
import { useAction } from "../hooks.js";
import {
  BACKUP_GROUPS,
  BACKUP_RETRY_CODES,
  MIN_BACKUP_PASSPHRASE,
  aiModeLabel,
  backupFileName,
  backupGroupLabel,
  defaultRedirectUri,
  formatBackupProgress,
  formatBytes,
  validateBackupPassphrase,
  validatePort,
} from "../validation.js";

export function StorageSection({ config, info, onConfigChanged }) {
  return (
    <Section id="storage" title="Storage">
      <DataDirectory config={config} platform={info?.platform} onConfigChanged={onConfigChanged} />
      <ExportBackup />
      <ImportData config={config} />
      <Cache config={config} platform={info?.platform} />
      <PortSetting config={config} onConfigChanged={onConfigChanged} />
    </Section>
  );
}

function DataDirectory({ config, platform, onConfigChanged }) {
  const [candidate, setCandidate] = useState(null);
  const { pending, error, run } = useAction();
  const custom = Boolean(config?.config?.data_dir);

  const choose = () => run("pick", async () => {
    const picked = await api.pickDirectory("Choose the Wardrobe data folder", config?.data_dir);
    if (picked) setCandidate(picked);
  });
  const apply = (value) => run("apply", async () => {
    await api.setConfig({ data_dir: value });
    setCandidate(null);
    await onConfigChanged();
  });

  return (
    <div className="card">
      <PathRow label="Data directory" path={config?.data_dir} location="data" platform={platform}>
        <button type="button" className="secondary" disabled={Boolean(pending)} onClick={choose}>Change…</button>
        {custom && <button type="button" className="secondary" disabled={Boolean(pending)} onClick={() => apply("")}>Use default</button>}
      </PathRow>
      <p className="muted">Changing it restarts the server, which then uses the new folder as it is: nothing is copied or moved. To bring an existing wardrobe along, use Import existing data below.</p>
      {candidate && (
        <div className="confirm">
          <span>Use <code>{candidate}</code> as the data directory? The server restarts.</span>
          <div className="actions">
            <button type="button" disabled={Boolean(pending)} onClick={() => apply(candidate)}>Use this folder</button>
            <button type="button" className="secondary" disabled={Boolean(pending)} onClick={() => setCandidate(null)}>Cancel</button>
          </div>
        </div>
      )}
      {pending === "apply" && <p className="muted">Restarting the server…</p>}
      <ErrorText>{error}</ErrorText>
    </div>
  );
}

/** The latest `backup-progress` event of `operation` while `active`. */
function useBackupProgress(operation, active) {
  const [progress, setProgress] = useState(null);
  useEffect(() => {
    setProgress(null);
    if (!active) return undefined;
    return api.onBackupProgress((next) => { if (next?.operation === operation) setProgress(next); });
  }, [operation, active]);
  return progress;
}

/** Pure view of a `backup-progress` event, exported for tests. */
export function BackupProgress({ progress, label }) {
  const fraction = progress?.bytes ? progress.doneBytes / progress.bytes : progress?.files ? progress.doneFiles / progress.files : null;
  return (
    <div className="backup-progress" aria-live="polite" data-testid="backup-progress">
      <p className="muted">{progress ? formatBackupProgress(progress) : label}</p>
      <progress max={1} value={fraction ?? undefined} aria-label={label} />
    </div>
  );
}

/** Pure view of an export outcome, exported for tests. Names of settings only, never values. */
export function ExportResult({ outcome }) {
  if (!outcome) return null;
  if (outcome.status === "exported") {
    return (
      <div className="result ok" data-testid="export-result">
        <p>Saved <code>{outcome.to}</code> ({formatBytes(outcome.zipBytes)}): {outcome.files} files, {formatBytes(outcome.bytes)} of wardrobe data.</p>
        {outcome.settings ? (
          <>
            {outcome.settings.config?.length > 0 && <p>Settings included: {outcome.settings.config.join(", ")}.</p>}
            {outcome.settings.secrets?.length > 0 && <p>Keys and tokens included, encrypted with your passphrase: {outcome.settings.secrets.join(", ")}.</p>}
          </>
        ) : <p className="muted">Settings were not included.</p>}
        {outcome.warnings?.length > 0 && (
          <ul className="plain">{outcome.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
        )}
      </div>
    );
  }
  return (
    <div className="result failed" data-testid="export-result">
      <p className="error">{outcome.message}</p>
      {outcome.errors?.length > 0 && (
        <ul className="errors">{outcome.errors.map((item) => <li key={item}>{item}</li>)}</ul>
      )}
    </div>
  );
}

/** Two password fields with a show toggle. The value lives only in the caller's state. */
function PassphraseFields({ id, passphrase, confirm, onPassphrase, onConfirm, error, disabled, label = "Passphrase" }) {
  const [shown, setShown] = useState(false);
  const type = shown ? "text" : "password";
  return (
    <div className="passphrase">
      <label className="field" htmlFor={`${id}-passphrase`}>
        <span className="field-label">{label}</span>
        <input id={`${id}-passphrase`} type={type} autoComplete="new-password" spellCheck={false} value={passphrase} disabled={disabled}
          onChange={(event) => onPassphrase(event.target.value)} aria-invalid={Boolean(error)} />
      </label>
      {onConfirm && (
        <label className="field" htmlFor={`${id}-confirm`}>
          <span className="field-label">Repeat the passphrase</span>
          <input id={`${id}-confirm`} type={type} autoComplete="new-password" spellCheck={false} value={confirm} disabled={disabled}
            onChange={(event) => onConfirm(event.target.value)} aria-invalid={Boolean(error)} />
        </label>
      )}
      <label className="check">
        <input type="checkbox" checked={shown} onChange={(event) => setShown(event.target.checked)} />
        Show
      </label>
      {error && <p className="error" data-testid={`${id}-passphrase-error`}>{error}</p>}
    </div>
  );
}

function ExportBackup() {
  const [settings, setSettings] = useState(false);
  const [secrets, setSecrets] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [outcome, setOutcome] = useState(null);
  const { pending, error, run } = useAction();
  const progress = useBackupProgress("export", pending === "export");
  const passphraseError = secrets ? validateBackupPassphrase(passphrase, confirm) : "";
  const typed = passphrase !== "" || confirm !== "";

  const start = () => run("export", async () => {
    const to = await api.pickBackupDestination(backupFileName(new Date()));
    if (!to) return;
    setOutcome(null);
    const result = await api.dataExport(to, { settings: settings || secrets, secrets, passphrase: secrets ? passphrase : null });
    setOutcome(result);
    if (result?.status === "exported") {
      setPassphrase("");
      setConfirm("");
    }
  });

  return (
    <div className="card" data-testid="export-backup">
      <div className="row-between">
        <h3>Export backup</h3>
        <button type="button" className="secondary" disabled={Boolean(pending) || Boolean(passphraseError)} onClick={start}>Export backup…</button>
      </div>
      <p className="muted">
        Saves the whole wardrobe (photos, catalogs, reference photos and preferences) in one <code>.zip</code> file you can import here or
        in another Wardrobe installation. The server keeps running.
      </p>
      <label className="check">
        <input type="checkbox" checked={settings || secrets} disabled={Boolean(pending)}
          onChange={(event) => { setSettings(event.target.checked); if (!event.target.checked) setSecrets(false); }} />
        Include settings (provider, models, Google Drive and Cloudflare R2 destinations)
      </label>
      <label className="check">
        <input type="checkbox" checked={secrets} disabled={Boolean(pending)}
          onChange={(event) => { setSecrets(event.target.checked); if (event.target.checked) setSettings(true); }} />
        Include API keys and tokens, encrypted with a passphrase
      </label>
      {secrets && (
        <>
          <PassphraseFields id="export" passphrase={passphrase} confirm={confirm} onPassphrase={setPassphrase} onConfirm={setConfirm}
            error={typed ? passphraseError : ""} disabled={Boolean(pending)} />
          <p className="muted">At least {MIN_BACKUP_PASSPHRASE} characters. Without it the keys cannot be read back: the photos and settings still import, and the keys are entered again.</p>
        </>
      )}
      {pending === "export" && <BackupProgress progress={progress} label="Exporting…" />}
      <ExportResult outcome={outcome} />
      <ErrorText>{error}</ErrorText>
    </div>
  );
}

/** Pure view of a backup file's summary and its settings groups, exported for tests. */
export function BackupPreview({ preview, from, selected, onToggle, passphrase, onPassphrase, passphraseError, busy, onImport, onCancel }) {
  const { backup, archive, settings, groups = [] } = preview;
  const needsPassphrase = selected.length > 0 && (settings?.secretNames?.length ?? 0) > 0;
  const created = backup?.createdAt ? new Date(backup.createdAt) : null;
  return (
    <div className="confirm backup-preview" data-testid="backup-preview">
      <span>Import <code>{from}</code>?</span>
      <dl className="facts">
        <dt>Created</dt><dd>{created && !Number.isNaN(created.getTime()) ? created.toLocaleString() : backup?.createdAt}</dd>
        <dt>Wardrobe version</dt><dd>{backup?.appVersion} ({backup?.source === "desktop" ? "desktop app" : backup?.source === "web" ? "web app" : "command line"})</dd>
        <dt>Contents</dt><dd>{archive?.files} files, {formatBytes(archive?.bytes)}</dd>
        <dt>AI mode</dt><dd>{aiModeLabel(archive?.aiMode)}</dd>
      </dl>
      {groups.length > 0 ? (
        <fieldset className="choice">
          <legend>Settings in this backup (they replace this app's ones)</legend>
          {groups.map((group) => (
            <div key={group.group} className="backup-group" data-testid={`backup-group-${group.group}`}>
              <label className="check">
                <input type="checkbox" checked={selected.includes(group.group)} disabled={busy || Boolean(group.problem)}
                  onChange={(event) => onToggle(group.group, event.target.checked)} />
                Apply the {group.label} settings
              </label>
              <ul className="plain backup-values">
                {Object.entries(group.config).map(([key, value]) => <li key={key}><code>{key}</code> = <code>{value}</code></li>)}
                {group.secretNames.map((name) => <li key={name}><code>{name}</code> (encrypted)</li>)}
                {group.invalid.map((item) => <li key={item.key} className="warning"><code>{item.key}</code>: not valid ({item.reason})</li>)}
              </ul>
              {group.problem && <p className="error">Cannot be applied: {group.problem}.</p>}
            </div>
          ))}
        </fieldset>
      ) : <p className="muted">This backup holds no settings.</p>}
      {needsPassphrase && (
        <PassphraseFields id="import" label="Passphrase of the keys and tokens" passphrase={passphrase} onPassphrase={onPassphrase}
          error={passphraseError} disabled={busy} />
      )}
      <p className="muted">The wardrobe in the data directory is replaced, not merged. The server stops during the import.</p>
      <div className="actions">
        <button type="button" disabled={busy || (needsPassphrase && !passphrase)} onClick={onImport}>Import</button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

/** Pure view of an import outcome, exported for tests. */
export function ImportResult({ outcome, onReplace, busy }) {
  if (!outcome) return null;
  if (outcome.status === "imported") {
    const report = outcome.settings;
    return (
      <div className="result ok" data-testid="import-result">
        <p>Imported {outcome.files} files ({formatBytes(outcome.bytes)}) into <code>{outcome.to}</code>.</p>
        {outcome.backup && <p>The previous data was moved to <code>{outcome.backup}</code>.</p>}
        {outcome.warnings?.length > 0 && (
          <ul className="plain">{outcome.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
        )}
        {report?.applied?.length > 0 && <p>Settings applied: {report.applied.map(backupGroupLabel).join(", ")}.</p>}
        {report?.failed?.map((item) => (
          <p key={item.group} className="error">Data imported. {backupGroupLabel(item.group)} settings were not applied: {item.reason}</p>
        ))}
        {report?.skipped?.map((item) => (
          <p key={item.group} className="warning">{backupGroupLabel(item.group)} settings were skipped: {item.reason}</p>
        ))}
        <p className="muted">
          Google Drive is not connected for the imported data, and the Cloudflare R2 backup is not active: connect or turn them on
          again in Wardrobe › Settings › Cloud backup if you use them.
        </p>
      </div>
    );
  }
  if (outcome.status === "targetPopulated") {
    return (
      <div className="result warn" data-testid="import-result">
        <p>The data directory <code>{outcome.to}</code> already holds a wardrobe.</p>
        <p>Replace moves it to a backup folder next to it (<code>…before-import-&lt;time&gt;</code>), then imports.</p>
        <div className="actions">
          <button type="button" className="danger" disabled={busy} onClick={onReplace}>Replace</button>
        </div>
      </div>
    );
  }
  return (
    <div className="result failed" data-testid="import-result">
      <p className="error">{outcome.message}</p>
      {outcome.errors?.length > 0 && (
        <ul className="errors">{outcome.errors.map((item) => <li key={item}>{item}</li>)}</ul>
      )}
    </div>
  );
}

function ImportData({ config }) {
  // { kind: "folder" | "backup", path }
  const [source, setSource] = useState(null);
  const [preview, setPreview] = useState(null);
  const [selected, setSelected] = useState([]);
  const [passphrase, setPassphrase] = useState("");
  const [passphraseError, setPassphraseError] = useState("");
  const [outcome, setOutcome] = useState(null);
  const { pending, error, run } = useAction();
  const importing = pending === "import" || pending === "replace";
  const progress = useBackupProgress("import", importing);

  const reset = () => {
    setPreview(null);
    setSelected([]);
    setPassphrase("");
    setPassphraseError("");
  };

  const start = (picked, replace) => run(replace ? "replace" : "import", async () => {
    setOutcome(null);
    setPassphraseError("");
    const settings = picked.kind === "backup" && selected.length > 0 ? { groups: selected, passphrase: passphrase || null } : null;
    const result = await api.dataImport(picked.path, replace, settings);
    if (result?.status === "failed" && BACKUP_RETRY_CODES.includes(result.code) && preview) {
      // Nothing changed: stay on the card.
      if (result.code === "settings_rejected") {
        const rejected = result.rejected ?? [];
        setSelected((current) => current.filter((group) => !rejected.some((item) => item.group === group)));
        setPreview((current) => ({
          ...current,
          groups: current.groups.map((group) => {
            const refused = rejected.find((item) => item.group === group.group);
            return refused ? { ...group, problem: refused.reason } : group;
          }),
        }));
        setOutcome(result);
      } else {
        setPassphraseError(result.message);
      }
      return;
    }
    setOutcome(result);
    if (result?.status !== "targetPopulated") reset();
  });

  const chooseFolder = async () => {
    const picked = await run("pick", () => api.pickDirectory("Choose the data folder to import"));
    if (!picked) return;
    reset();
    const next = { kind: "folder", path: picked };
    setSource(next);
    await start(next, false);
  };

  const chooseBackup = () => run("inspect", async () => {
    const picked = await api.pickBackupFile();
    if (!picked) return;
    reset();
    setOutcome(null);
    setSource({ kind: "backup", path: picked });
    const result = await api.backupInspect(picked);
    if (result?.status === "inspected") setPreview(result);
    else setOutcome(result);
  });

  const toggle = (group, checked) => setSelected((current) => {
    const next = current.filter((item) => item !== group);
    if (checked) next.push(group);
    return BACKUP_GROUPS.map((item) => item.id).filter((id) => next.includes(id));
  });

  return (
    <div className="card" data-testid="import-data">
      <div className="row-between">
        <h3>Import existing data</h3>
        <div className="actions">
          <button type="button" className="secondary" disabled={Boolean(pending)} onClick={chooseBackup}>Import backup file…</button>
          <button type="button" className="secondary" disabled={Boolean(pending)} onClick={chooseFolder}>Import data folder…</button>
        </div>
      </div>
      <p className="muted">
        Replaces the wardrobe in the data directory
        {config?.data_dir ? <> <code>{config.data_dir}</code></> : null} with a backup file made by Export backup (here or in the web app),
        or with a Wardrobe <code>data/</code> folder (for example from a clone of the repository). A folder never brings keys, the
        Google Drive connection or jobs. The server stops during the import.
      </p>
      {pending === "inspect" && <p className="muted" aria-live="polite">Reading the backup file…</p>}
      {preview && source?.kind === "backup" && !outcome?.status?.startsWith("target") && (
        <BackupPreview preview={preview} from={source.path} selected={selected} onToggle={toggle} passphrase={passphrase}
          onPassphrase={(value) => { setPassphrase(value); setPassphraseError(""); }} passphraseError={passphraseError}
          busy={Boolean(pending)} onImport={() => start(source, false)} onCancel={() => { reset(); setOutcome(null); }} />
      )}
      {importing && <BackupProgress progress={progress} label={`Importing from ${source?.path ?? "…"}… the server is stopped meanwhile.`} />}
      <ImportResult outcome={outcome} busy={Boolean(pending)} onReplace={() => start(source, true)} />
      <ErrorText>{error}</ErrorText>
    </div>
  );
}

function Cache({ config, platform }) {
  const [status, setStatus] = useState(null);
  const [confirm, setConfirm] = useState(false);
  const { pending, error, run } = useAction();
  const load = useCallback(() => api.cacheStatus().then(setStatus, () => {}), []);
  useEffect(() => { load(); }, [load, config?.cache_dir]);

  const clear = () => run("clear", async () => {
    setStatus(await api.cacheClearModels());
    setConfirm(false);
  });

  return (
    <div className="card">
      <PathRow label="Cache directory" path={config?.cache_dir} location="cache" platform={platform} />
      <dl className="facts">
        <dt>Background-removal model</dt><dd>{status ? (status.transformers.exists ? formatBytes(status.transformers.bytes) : "Not downloaded") : "…"}</dd>
        <dt>Drape portraits</dt><dd>{status ? formatBytes(status.drapes.bytes) : "…"}</dd>
      </dl>
      {!confirm ? (
        <div className="actions">
          <button type="button" className="secondary" disabled={Boolean(pending) || !status?.transformers.exists} onClick={() => setConfirm(true)}>Clear model cache</button>
        </div>
      ) : (
        <div className="confirm">
          <span>The next import downloads the background-removal model again (about 470 MB). The server restarts.</span>
          <div className="actions">
            <button type="button" className="danger" disabled={Boolean(pending)} onClick={clear}>{pending ? "Clearing…" : "Clear model cache"}</button>
            <button type="button" className="secondary" disabled={Boolean(pending)} onClick={() => setConfirm(false)}>Cancel</button>
          </div>
        </div>
      )}
      <ErrorText>{error}</ErrorText>
    </div>
  );
}

export function PortSetting({ config, onConfigChanged }) {
  const saved = config?.config?.port ?? config?.default_port ?? 5173;
  const [text, setText] = useState(String(saved));
  const { pending, error, run } = useAction();
  useEffect(() => { setText(String(saved)); }, [saved]);
  const { port, error: invalid } = validatePort(text);
  const changed = port !== undefined && port !== saved;

  const save = (event) => {
    event.preventDefault();
    if (invalid || !changed) return;
    run("save", async () => {
      await api.setConfig({ port });
      await onConfigChanged();
    });
  };

  return (
    <form className="card" onSubmit={save}>
      <label className="field" htmlFor="port">
        <span className="field-label">Port</span>
      </label>
      <div className="inline-form">
        <input id="port" inputMode="numeric" value={text} onChange={(event) => setText(event.target.value)} aria-invalid={Boolean(invalid)} className="narrow" />
        <button type="submit" disabled={Boolean(invalid) || !changed || Boolean(pending)}>{pending ? "Restarting…" : "Save"}</button>
        {saved !== (config?.default_port ?? 5173) && (
          <button type="button" className="secondary" disabled={Boolean(pending)} onClick={() => setText(String(config?.default_port ?? 5173))}>Default</button>
        )}
      </div>
      {invalid && <p className="error" data-testid="port-error">{invalid}</p>}
      <p className="muted">
        Default 5173. Wardrobe never picks another port on its own. The Google Drive redirect URI must match the port:
        with {port ?? saved} it is <code>{defaultRedirectUri(port ?? saved)}</code>, which you register in Google Cloud Console.
      </p>
      <ErrorText>{error}</ErrorText>
    </form>
  );
}
