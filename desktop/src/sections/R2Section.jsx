// Cloudflare R2: the archive destination (config.json), the credential pair
// (keychain, via r2_set_credentials / r2_clear_credentials) and the server's
// connection test. Backup mode, sync and restore live in the web app's
// Settings › Cloud backup. Secrets come back only as { present, hint }.
import { useCallback, useEffect, useState } from "react";
import * as api from "../api.js";
import { ErrorText, Section } from "../components.jsx";
import { useAction } from "../hooks.js";
import {
  deriveR2Endpoint,
  formatAgo,
  normalizeR2Field,
  parseR2EndpointPaste,
  r2CredentialWarning,
  r2ErrorText,
  r2StateLabel,
  r2Status,
  R2_JURISDICTIONS,
  R2_SECRET_NAMES,
  secretLabel,
  validateR2Field,
} from "../validation.js";

const [ACCESS_KEY_ID, SECRET_ACCESS_KEY] = R2_SECRET_NAMES;

/** The validation error of a field as typed (empty is not an error here). */
function fieldError(field, raw) {
  const value = normalizeR2Field(field, raw);
  return value ? validateR2Field(field, value) : null;
}

export function R2Section({ config, secrets, info, server, onConfigChanged, onSecretsChanged }) {
  const testing = Boolean(info?.identifier?.endsWith(".dev"));
  return (
    <Section id="r2" title="Cloudflare R2">
      <p className="muted">
        A Cloudflare R2 bucket for archive snapshots, next to Google Drive. Backup mode, sync and restore stay in
        Wardrobe › Settings › Cloud backup.{" "}
        <button type="button" className="link" onClick={() => api.openHelp("cloudflare-r2").catch(() => {})}>Setup guide on GitHub</button>
      </p>
      {testing && (
        <p className="warning" data-testid="r2-dev-channel">
          This is the testing build. Use another bucket or prefix than the production app (for example <code>wardrobe-dev</code>),
          so the two never write the same archive.
        </p>
      )}
      <Destination config={config} testing={testing} onConfigChanged={onConfigChanged} />
      <Credentials secrets={secrets} onSecretsChanged={onSecretsChanged} />
      <ConnectionTest config={config} secrets={secrets} server={server} />
    </Section>
  );
}

function Destination({ config, testing, onConfigChanged }) {
  const stored = config?.config?.cloudflare_r2 ?? { account_id: "", jurisdiction: null, bucket: "", prefix: "" };
  const storedJurisdiction = stored.jurisdiction ?? "default";
  const [accountId, setAccountId] = useState(stored.account_id);
  const [jurisdiction, setJurisdiction] = useState(storedJurisdiction);
  const [bucket, setBucket] = useState(stored.bucket);
  const [prefix, setPrefix] = useState(stored.prefix);
  const [pasted, setPasted] = useState(false);
  const { pending, error, run } = useAction();

  useEffect(() => {
    setAccountId(stored.account_id);
    setJurisdiction(storedJurisdiction);
    setBucket(stored.bucket);
    setPrefix(stored.prefix);
    setPasted(false);
  }, [stored.account_id, storedJurisdiction, stored.bucket, stored.prefix]);

  // The dashboard shows the S3 endpoint; pasting it fills the account ID and the jurisdiction.
  const onAccountChange = (value) => {
    const endpoint = parseR2EndpointPaste(value);
    if (endpoint) {
      setAccountId(endpoint.accountId);
      setJurisdiction(endpoint.jurisdiction);
      setPasted(true);
    } else {
      setAccountId(value);
      setPasted(false);
    }
  };

  const errors = {
    accountId: fieldError("accountId", accountId),
    bucket: fieldError("bucket", bucket),
    prefix: fieldError("prefix", prefix),
  };
  const invalid = Object.values(errors).some(Boolean);
  const next = {
    account_id: normalizeR2Field("accountId", accountId),
    jurisdiction,
    bucket: normalizeR2Field("bucket", bucket),
    prefix: normalizeR2Field("prefix", prefix),
  };
  const changed = next.account_id !== stored.account_id
    || next.jurisdiction !== storedJurisdiction
    || next.bucket !== stored.bucket
    || next.prefix !== stored.prefix;
  const overridden = (config?.config?.overrides ?? []).some((entry) => entry.key === "CLOUDFLARE_R2_ENDPOINT" && entry.value.trim());
  const endpoint = overridden ? config?.r2_endpoint : deriveR2Endpoint(next.account_id, jurisdiction);

  const save = (event) => {
    event.preventDefault();
    if (invalid || !changed) return;
    run("save", async () => {
      await api.setConfig({ cloudflare_r2: next });
      await onConfigChanged();
    });
  };

  return (
    <form className="card" onSubmit={save} aria-label="Cloudflare R2 destination">
      <label className="field">
        <span className="field-label">Account ID</span>
        <input
          value={accountId}
          spellCheck={false}
          placeholder="32 hexadecimal characters, or paste the S3 endpoint"
          onChange={(event) => onAccountChange(event.target.value)}
          aria-invalid={Boolean(errors.accountId)}
        />
        {errors.accountId
          ? <span className="error">{errors.accountId}</span>
          : pasted && <span className="muted" data-testid="r2-pasted">Account ID and jurisdiction taken from the endpoint.</span>}
      </label>
      <label className="field">
        <span className="field-label">Jurisdiction</span>
        <select value={jurisdiction} onChange={(event) => setJurisdiction(event.target.value)} aria-label="Jurisdiction">
          {R2_JURISDICTIONS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        <span className="muted">The one chosen when the bucket was created. An EU bucket is not reachable with Default.</span>
      </label>
      <div className="field">
        <span className="field-label">S3 endpoint</span>
        <code className="path" data-testid="r2-endpoint">{endpoint || "Derived from the account ID"}</code>
        {overridden && <span className="muted">Set by the CLOUDFLARE_R2_ENDPOINT override (AI provider › Advanced).</span>}
      </div>
      <label className="field">
        <span className="field-label">Bucket</span>
        <input value={bucket} spellCheck={false} placeholder="wardrobe-backup" onChange={(event) => setBucket(event.target.value)} aria-invalid={Boolean(errors.bucket)} />
        {errors.bucket && <span className="error">{errors.bucket}</span>}
      </label>
      <label className="field">
        <span className="field-label">Prefix (optional)</span>
        <input value={prefix} spellCheck={false} placeholder={testing ? "wardrobe-dev" : "wardrobe"} onChange={(event) => setPrefix(event.target.value)} aria-invalid={Boolean(errors.prefix)} />
        {errors.prefix
          ? <span className="error">{errors.prefix}</span>
          : <span className="muted">{next.prefix ? <>Objects go under <code>{next.prefix}/</code>.</> : "Empty: the archive goes to the root of the bucket."}</span>}
      </label>
      <div className="actions">
        <button type="submit" disabled={invalid || !changed || Boolean(pending)}>{pending ? "Saving…" : "Save"}</button>
        {changed && <span className="muted">Saving restarts the server.</span>}
      </div>
      <ErrorText>{error}</ErrorText>
    </form>
  );
}

/** Access Key ID and Secret Access Key, replaced and removed together. */
function Credentials({ secrets, onSecretsChanged }) {
  const idStatus = secrets?.[ACCESS_KEY_ID];
  const secretStatus = secrets?.[SECRET_ACCESS_KEY];
  const present = Boolean(idStatus?.present || secretStatus?.present);
  const [editing, setEditing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [accessKeyId, setAccessKeyId] = useState("");
  const [secret, setSecret] = useState("");
  const [pending, setPending] = useState(null);
  const [error, setError] = useState("");

  const idValue = normalizeR2Field("accessKeyId", accessKeyId);
  const secretValue = normalizeR2Field("secretAccessKey", secret);
  const errors = {
    accessKeyId: idValue ? validateR2Field("accessKeyId", idValue) : null,
    secretAccessKey: secretValue ? validateR2Field("secretAccessKey", secretValue) : null,
  };
  const warnings = {
    accessKeyId: idValue ? r2CredentialWarning("accessKeyId", idValue) : null,
    secretAccessKey: secretValue ? r2CredentialWarning("secretAccessKey", secretValue) : null,
  };
  const ready = idValue && secretValue && !errors.accessKeyId && !errors.secretAccessKey;

  const cancel = () => { setEditing(false); setAccessKeyId(""); setSecret(""); setError(""); };

  const save = async (event) => {
    event.preventDefault();
    if (!ready) return;
    // The typed values are sent once and dropped.
    const pair = [idValue, secretValue];
    setAccessKeyId("");
    setSecret("");
    setPending("Saving and restarting the server…");
    setError("");
    try {
      await api.r2SetCredentials(...pair);
      setEditing(false);
      await onSecretsChanged?.();
    } catch (failure) {
      setError(api.errorText(failure));
    } finally {
      setPending(null);
    }
  };

  const remove = async () => {
    setPending("Removing and restarting the server…");
    setError("");
    try {
      await api.r2ClearCredentials();
      setConfirmRemove(false);
      await onSecretsChanged?.();
    } catch (failure) {
      setError(api.errorText(failure));
    } finally {
      setPending(null);
    }
  };

  const keychainError = idStatus?.error || secretStatus?.error;

  return (
    <div className="card" data-testid="r2-credentials">
      <div className="secret-field__head">
        <div>
          <span className="field-label">Credentials</span>
          <span className="muted">From an R2 API token with Object Read &amp; Write on this bucket. Stored in the keychain.</span>
        </div>
        {!editing && !confirmRemove && (
          <div className="actions">
            <button type="button" className="secondary" disabled={Boolean(pending)} onClick={() => { setEditing(true); setError(""); }}>
              {present ? "Replace credentials" : "Add credentials"}
            </button>
            {present && <button type="button" className="secondary" disabled={Boolean(pending)} onClick={() => setConfirmRemove(true)}>Remove</button>}
          </div>
        )}
      </div>
      <dl className="r2-credentials">
        <dt>Access Key ID</dt>
        <dd className={`secret-state ${idStatus?.present ? "is-set" : "is-unset"}`} data-testid={`status-${ACCESS_KEY_ID}`}>{secretLabel(idStatus)}</dd>
        <dt>Secret Access Key</dt>
        <dd className={`secret-state ${secretStatus?.present ? "is-set" : "is-unset"}`} data-testid={`status-${SECRET_ACCESS_KEY}`}>{secretLabel(secretStatus)}</dd>
      </dl>
      {keychainError && <p className="error">The keychain could not be read: {keychainError}</p>}
      {editing && (
        <form className="r2-credentials__form" onSubmit={save} aria-label="Cloudflare R2 credentials">
          <label className="field">
            <span className="field-label">Access Key ID</span>
            <input type="password" autoComplete="off" spellCheck={false} autoFocus value={accessKeyId} onChange={(event) => setAccessKeyId(event.target.value)} aria-invalid={Boolean(errors.accessKeyId)} />
            {errors.accessKeyId && <span className="error">{errors.accessKeyId}</span>}
            {warnings.accessKeyId && <span className="warning">{warnings.accessKeyId}</span>}
          </label>
          <label className="field">
            <span className="field-label">Secret Access Key</span>
            <input type="password" autoComplete="off" spellCheck={false} value={secret} onChange={(event) => setSecret(event.target.value)} aria-invalid={Boolean(errors.secretAccessKey)} />
            {errors.secretAccessKey && <span className="error">{errors.secretAccessKey}</span>}
            {warnings.secretAccessKey && <span className="warning">{warnings.secretAccessKey}</span>}
          </label>
          <p className="muted">Cloudflare shows the secret only once. The token value shown next to them is not needed.</p>
          <div className="actions">
            <button type="submit" disabled={Boolean(pending) || !ready}>Save</button>
            <button type="button" className="secondary" disabled={Boolean(pending)} onClick={cancel}>Cancel</button>
          </div>
        </form>
      )}
      {confirmRemove && (
        <div className="confirm">
          <span>Remove both R2 credentials from the keychain? The server restarts without them; the bucket is not touched.</span>
          <div className="actions">
            <button type="button" className="danger" disabled={Boolean(pending)} onClick={remove}>Remove</button>
            <button type="button" className="secondary" disabled={Boolean(pending)} onClick={() => setConfirmRemove(false)}>Cancel</button>
          </div>
        </div>
      )}
      {pending && <p className="muted" aria-live="polite">{pending}</p>}
      <ErrorText>{error}</ErrorText>
    </div>
  );
}

/** The last test from the server's status, and a button to run a new one. */
function ConnectionTest({ config, secrets, server }) {
  const running = server?.state === "running";
  const complete = r2Status(config, secrets) === "complete";
  const [status, setStatus] = useState(null);
  const [result, setResult] = useState(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(() => api.r2Status().then(setStatus, () => setStatus(null)), []);

  // A restart (every change here ends in one) is the moment to re-read it.
  useEffect(() => {
    if (!running) { setStatus(null); return; }
    refresh();
  }, [running, server?.port, refresh, config, secrets]);

  const test = async () => {
    setTesting(true);
    setError("");
    setResult(null);
    try {
      setResult(await api.r2Verify());
      await refresh();
    } catch (failure) {
      setError(api.errorText(failure));
    } finally {
      setTesting(false);
    }
  };

  // The test that just ran wins over the status read before it.
  const verification = result?.verification ?? status?.verification ?? null;
  const requestError = result?.error ?? null;
  const state = testing ? "verifying" : status?.state;
  const checkedAt = verification?.checkedAt ? Date.parse(verification.checkedAt) / 1000 : null;
  const capabilities = verification?.capabilities;

  return (
    <div className="card" data-testid="r2-test">
      <div className="secret-field__head">
        <div>
          <span className="field-label">Connection</span>
          <span className="muted" data-testid="r2-state">{running ? r2StateLabel(state) || "…" : "The server is not running."}</span>
        </div>
        <div className="actions">
          <button type="button" disabled={testing || !running || !complete} onClick={test}>{testing ? "Testing…" : "Test connection"}</button>
        </div>
      </div>
      {!complete && <p className="muted">Fill in the account ID, the bucket and both credentials, then test the connection.</p>}
      {running && complete && <p className="muted">The test lists the bucket, then writes, reads and deletes a small probe object under the prefix.</p>}
      <div aria-live="polite" data-testid="r2-result">
        {requestError && <p className="error">{r2ErrorText(requestError)}</p>}
        {!requestError && verification && (verification.ok ? (
          <p className="status-running">
            Connected{checkedAt ? `, checked ${formatAgo(checkedAt)}` : ""}
            {capabilities && ` · list ${capabilities.list ? "✓" : "✗"} · write ${capabilities.write ? "✓" : "✗"} · delete ${capabilities.delete ? "✓" : "✗"}`}
            {verification.current === false && " (before the last change: test again)"}
          </p>
        ) : (
          <p className="error">
            {r2ErrorText(verification.error)}
            {verification.current === false && " (before the last change: test again)"}
          </p>
        ))}
      </div>
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
