import { useCallback, useEffect, useRef, useState } from "react";
import { ViewerPanel } from "./components/ViewerPanel.jsx";
import { CloudflareR2ActivityChip, CloudflareR2BackupSlot, CloudflareR2OfflineNotice, CloudflareR2Settings, R2Badge, useCloudflareR2Storage } from "./cloudflare-r2-storage.jsx";
import { readR2Resume } from "./cloudflare-r2-storage.js";
import { ArchiveSettings, GoogleDriveOfflineNotice, useGoogleDriveStorage } from "./google-drive-storage.jsx";
import { LocalBackupSettings } from "./local-backup.jsx";
import { AiSettings, useSetupProviders } from "./onboarding.jsx";
import "./settings-modal.css";

const TABS = [
  { id: "ai", label: "AI" },
  { id: "archive", label: "Cloud backup" },
  { id: "local", label: "Local backup" },
];

/** The Google Drive badge in the provider picker. */
function driveBadge(status) {
  if (!status) return { label: "…", tone: "off" };
  if (!status.configured) return { label: "Non configurato", tone: "off" };
  if (status.backupEnabled) return { label: "Backup attivo", tone: "ok" };
  if (status.connected) return { label: "Collegato", tone: "ok" };
  return { label: "Da collegare", tone: "warn" };
}

/** The provider shown when nobody picked one: the active, then a configured one, else R2. */
function defaultProvider(driveStatus, r2Status) {
  if (driveStatus?.backupEnabled) return "drive";
  if (r2Status?.backup?.enabled) return "r2";
  if (driveStatus?.configured) return "drive";
  return "r2";
}

/**
 * Settings behind the gear: one modal, an AI tab, a Cloud backup tab and a
 * Local backup tab (export to a zip file; mounted only while shown).
 * Always mounted, because it owns the Google Drive and Cloudflare R2
 * controllers, and those keep running while the modal is closed: Drive's
 * drives the offline notice and the archive-maintenance lock the rest of the
 * app waits on.
 *
 * The Cloud backup tab holds two providers, picked at its top: Google Drive
 * (configured only in .env or the desktop control panel; until its four
 * GOOGLE_DRIVE_* values are set its panel explains what is missing) and
 * Cloudflare R2 (configured right here, or read-only from the desktop app).
 * Both panels stay mounted while hidden.
 */
export function SettingsModal({ open, tab, onTabChange, onClose, aiSetup, aiBadge, onAiSetupChange, onAiModeChange, onArchiveChanged, onMaintenanceChange, providerRequest = null, onOpenArchive }) {
  // Maintenance is active when either provider reports it (a Drive or an R2 restore).
  const [driveMaintenance, setDriveMaintenance] = useState({ active: false, error: null });
  const onDriveMaintenance = useCallback((active, error) => setDriveMaintenance({ active, error }), []);
  const { controller, snapshot } = useGoogleDriveStorage({ onArchiveChanged, onMaintenanceChange: onDriveMaintenance });
  const { controller: r2Controller, snapshot: r2Snapshot } = useCloudflareR2Storage({ onArchiveChanged });
  const r2Maintenance = r2Snapshot.status?.maintenance || { active: false, error: null };
  // Third contribution: the web import of a local backup (its tab reports while shown).
  const [localMaintenance, setLocalMaintenance] = useState({ active: false, error: null });
  const onLocalMaintenance = useCallback((active, error) => setLocalMaintenance({ active: Boolean(active), error: error || null }), []);
  useEffect(() => {
    onMaintenanceChange?.(
      driveMaintenance.active || r2Maintenance.active || localMaintenance.active,
      driveMaintenance.error || r2Maintenance.error || localMaintenance.error || null,
    );
  }, [driveMaintenance.active, driveMaintenance.error, r2Maintenance.active, r2Maintenance.error, localMaintenance.active, localMaintenance.error, onMaintenanceChange]);
  // Desktop app: the Drive values come from its control panel, not .env.
  const managed = useSetupProviders()?.managed === true;
  const status = snapshot.status;
  // Unknown until the first status poll answers; don't hide the Drive panel in the meantime.
  const driveUnconfigured = Boolean(status && !status.configured);
  // A save that restarted Vite comes back on the R2 panel (App reopens the tab).
  const [pickedProvider, setPickedProvider] = useState(() => (readR2Resume() ? "r2" : null));
  const provider = pickedProvider ?? defaultProvider(status, r2Snapshot.status);

  // A request from outside (desktop control panel link, activity chip,
  // onboarding shortcut): pick the provider and optionally open the R2 restore preview.
  const handledRequest = useRef(null);
  useEffect(() => {
    if (!providerRequest || handledRequest.current === providerRequest) return;
    if (providerRequest.action === "restore-preview" && !r2Snapshot.status) return; // wait for the first status
    handledRequest.current = providerRequest;
    if (providerRequest.provider === "r2" || providerRequest.provider === "drive") setPickedProvider(providerRequest.provider);
    if (providerRequest.action === "restore-preview" && r2Snapshot.status?.configured && !r2Snapshot.preview) void r2Controller.previewRestore();
  }, [providerRequest, r2Snapshot.status, r2Snapshot.preview, r2Controller]);
  const showArchive = tab === "archive";
  const closeButtonRef = useRef(null);
  const tabRefs = useRef({});
  const providerRefs = useRef({});

  // Drive first (it may refuse, or cancel its own preview), then R2.
  const requestClose = useCallback(async () => {
    if (!(await controller.requestClose())) return false;
    return r2Controller.requestClose();
  }, [controller, r2Controller]);

  useEffect(() => {
    if (!open) return undefined;
    const frame = requestAnimationFrame(() => closeButtonRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [open]);

  // Escape goes through the same gate as the close button: Drive may refuse
  // while an operation runs, or cancel an open preview first.
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      void requestClose().then((allowed) => { if (allowed) onClose(); });
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose, requestClose]);

  const onProviderKeyDown = (event) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const next = provider === "drive" ? "r2" : "drive";
    setPickedProvider(next);
    providerRefs.current[next]?.focus();
  };

  const onTabKeyDown = (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const index = TABS.findIndex((item) => item.id === tab);
    const next = TABS[(index + (event.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length].id;
    onTabChange(next);
    tabRefs.current[next]?.focus();
  };

  return (
    <>
      <GoogleDriveOfflineNotice status={status} />
      <CloudflareR2OfflineNotice status={r2Snapshot.status} />
      {!open && <CloudflareR2ActivityChip status={r2Snapshot.status} onOpen={() => onOpenArchive?.("r2")} />}
      {open && (
        <ViewerPanel
          title="Settings"
          onClose={onClose}
          onRequestClose={requestClose}
          closeRef={closeButtonRef}
          overlayClassName="onboarding-overlay settings-overlay"
          entryClassName="onboarding-entry settings-entry"
          panelClassName="onboarding settings-panel"
          // Closing never waits on a Drive action (it keeps running on the
          // server); only a preview cancellation that closing started does.
          closeDisabled={snapshot.busy === "cancel-preview"}
          swipeToClose={!snapshot.preview}
          focusTrap
        >
          <div className="settings-tabs" role="tablist" aria-label="Settings sections" onKeyDown={onTabKeyDown}>
            {TABS.map((item) => {
              const selected = tab === item.id;
              return (
                <button
                  key={item.id}
                  ref={(element) => { tabRefs.current[item.id] = element; }}
                  type="button"
                  role="tab"
                  id={`settings-tab-${item.id}`}
                  aria-controls={`settings-panel-${item.id}`}
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  className={`settings-tab${selected ? " is-active" : ""}`}
                  onClick={() => onTabChange(item.id)}
                >
                  {item.label}
                  {item.id === "ai" && aiBadge}
                </button>
              );
            })}
          </div>

          <div id="settings-panel-ai" role="tabpanel" aria-labelledby="settings-tab-ai" hidden={tab !== "ai"}>
            {/* Mounted only while shown: the key form inside should start empty every time. */}
            {tab === "ai" && <AiSettings setup={aiSetup} onSetupChange={onAiSetupChange} onModeChange={onAiModeChange} />}
          </div>

          {/* Kept mounted while hidden, so switching tabs mid-preview loses nothing. */}
          <div id="settings-panel-archive" role="tabpanel" aria-labelledby="settings-tab-archive" hidden={tab !== "archive"}>
            <div className="archive-providers" role="radiogroup" aria-label="Provider del backup" onKeyDown={onProviderKeyDown} lang="it">
              {[
                { id: "drive", label: "Google Drive" },
                { id: "r2", label: "Cloudflare R2" },
              ].map((item) => {
                const selected = provider === item.id;
                const badge = driveBadge(status);
                return (
                  <button
                    key={item.id}
                    ref={(element) => { providerRefs.current[item.id] = element; }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={selected ? 0 : -1}
                    className={`archive-provider${selected ? " is-selected" : ""}`}
                    onClick={() => setPickedProvider(item.id)}
                  >
                    <strong>{item.label}</strong>
                    {item.id === "r2"
                      ? <R2Badge status={r2Snapshot.busy === "verify" ? { state: "verifying" } : r2Snapshot.status} />
                      : <span className={`r2-badge is-${badge.tone}`}>{badge.label}</span>}
                  </button>
                );
              })}
            </div>

            <div hidden={provider !== "drive"}>
              {driveUnconfigured ? (
                <div className="settings-archive-off" lang="it">
                  <p className="onboarding-eyebrow">Google Drive</p>
                  <h3>Google Drive non è configurato</h3>
                  {managed ? (
                    <p>
                      L’archivio resta su questo computer. Per tenerne una copia su Google Drive, inserisci Client ID,
                      Client secret, Redirect URI e Folder ID nelle impostazioni dell’app desktop (icona di Wardrobe nella
                      barra dei menu o nell’area di notifica › Settings… › Google Drive). Il server si riavvia da solo.
                    </p>
                  ) : (
                    <p>
                      L’archivio resta su questo computer. Per tenerne una copia su Google Drive, imposta{" "}
                      <code>GOOGLE_DRIVE_CLIENT_ID</code>, <code>GOOGLE_DRIVE_CLIENT_SECRET</code>,{" "}
                      <code>GOOGLE_DRIVE_REDIRECT_URI</code> e <code>GOOGLE_DRIVE_FOLDER_ID</code> nel file <code>.env</code>,
                      poi riavvia l’app. I passaggi sono in <code>docs/google-drive-operations.md</code>.
                    </p>
                  )}
                </div>
              ) : (
                <ArchiveSettings
                  controller={controller}
                  snapshot={snapshot}
                  open={open && showArchive && provider === "drive"}
                  r2BackupEnabled={Boolean(r2Snapshot.status?.backup?.enabled)}
                  onMigrate={() => setPickedProvider("r2")}
                />
              )}
            </div>

            <div hidden={provider !== "r2"}>
              <CloudflareR2Settings controller={r2Controller} snapshot={r2Snapshot} open={open && showArchive && provider === "r2"} />
              <CloudflareR2BackupSlot
                controller={r2Controller}
                snapshot={r2Snapshot}
                driveBackupEnabled={Boolean(status?.backupEnabled)}
                driveConnected={Boolean(status?.connected)}
                onOpenDrive={() => setPickedProvider("drive")}
              />
            </div>
          </div>

          <div id="settings-panel-local" role="tabpanel" aria-labelledby="settings-tab-local" hidden={tab !== "local"} lang="it">
            {/* Mounted only while shown: it polls its status only while visible. */}
            {tab === "local" && <LocalBackupSettings onArchiveChanged={onArchiveChanged} onMaintenanceChange={onLocalMaintenance} />}
          </div>
        </ViewerPanel>
      )}
    </>
  );
}
