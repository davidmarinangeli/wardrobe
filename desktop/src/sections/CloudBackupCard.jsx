import { useEffect, useState } from "react";
import * as api from "../api.js";
import { r2BackupSummary, r2TransferRunning } from "../validation.js";

const FAST_MS = 2_000;
const SLOW_MS = 15_000;

/**
 * The Cloudflare R2 status for the control panel (`r2_status`, filtered by
 * the Rust side): polled every 2 s while something transfers, every 15 s
 * otherwise, never while the panel is hidden. Returns the last envelope, or
 * null when the server does not answer.
 */
export function useR2BackupStatus(running) {
  const [status, setStatus] = useState(null);
  useEffect(() => {
    if (!running) { setStatus(null); return undefined; }
    let alive = true;
    let timer = null;
    let last = null;
    const schedule = () => {
      if (!alive) return;
      clearTimeout(timer);
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      timer = setTimeout(load, r2TransferRunning(last) ? FAST_MS : SLOW_MS);
    };
    const load = () => api.r2Status().then((next) => {
      if (!alive) return;
      last = next || null;
      setStatus(last);
    }, () => {}).finally(schedule);
    const onVisible = () => { if (document.visibilityState === "visible") { clearTimeout(timer); load(); } };
    load();
    document.addEventListener?.("visibilitychange", onVisible);
    return () => { alive = false; clearTimeout(timer); document.removeEventListener?.("visibilitychange", onVisible); };
  }, [running]);
  return status;
}

/** The "Cloud backup" row on the Status screen. Sync and restore actions live in the web UI. */
export function CloudBackupCard({ status, running }) {
  const summary = r2BackupSummary(running ? status : null);
  return (
    <section className="card" aria-labelledby="cloud-backup-title" data-testid="cloud-backup">
      <div className="row-between">
        <h3 id="cloud-backup-title">Cloud backup</h3>
        <button type="button" className="secondary" disabled={!running} onClick={() => api.openWardrobe("cloud-backup").catch(() => {})}>Open in Wardrobe</button>
      </div>
      <p className={`status-${summary.tone === "ok" ? "running" : summary.tone}`} aria-live="polite" data-testid="cloud-backup-summary">{summary.text}</p>
      <p className="muted">Cloudflare R2 backup, restore and conflicts are handled in Wardrobe › Settings › Cloud backup.</p>
    </section>
  );
}
