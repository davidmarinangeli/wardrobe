// The control panel: sections in a left rail, one column of settings.
// Every value it shows comes from Rust commands (src/api.js); secrets come
// back only as { present, hint }.
import { useCallback, useEffect, useState } from "react";
import * as api from "./api.js";
import appIcon from "../src-tauri/icons/128x128.png";
import { StatusBadge } from "./components.jsx";
import { useServerState, useUpdateStatus } from "./hooks.js";
import { Icon } from "./icons.jsx";
import { AiSection } from "./sections/AiSection.jsx";
import { DriveSection } from "./sections/DriveSection.jsx";
import { GeneralSection } from "./sections/GeneralSection.jsx";
import { RemoteSection } from "./sections/RemoteSection.jsx";
import { StatusSection } from "./sections/StatusSection.jsx";
import { StorageSection } from "./sections/StorageSection.jsx";
import { UpdatesSection } from "./sections/UpdatesSection.jsx";
import { sectionStatus, stateLabel } from "./validation.js";

export const SECTIONS = [
  { id: "status", label: "Status" },
  { id: "ai", label: "AI provider" },
  { id: "storage", label: "Storage" },
  { id: "drive", label: "Google Drive" },
  { id: "general", label: "General" },
  { id: "remote", label: "Remote access" },
  { id: "updates", label: "Updates" },
];

/** A section asked for in the URL fragment (`index.html#updates`, from the tray). */
function sectionFromHash() {
  const id = typeof window === "undefined" ? "" : window.location.hash.replace(/^#/, "");
  return SECTIONS.some((item) => item.id === id) ? id : null;
}

export function App() {
  const server = useServerState();
  const [updates, setUpdates] = useUpdateStatus();
  const [info, setInfo] = useState(null);
  const [config, setConfig] = useState(null);
  const [secrets, setSecrets] = useState(null);
  const [section, setSection] = useState(sectionFromHash);
  const [loadError, setLoadError] = useState("");

  const refreshConfig = useCallback(() => api.getConfig().then(setConfig), []);
  const refreshSecrets = useCallback(async () => {
    const [nextSecrets, nextInfo] = await Promise.all([api.secretStatus(), api.appInfo()]);
    setSecrets(nextSecrets);
    setInfo(nextInfo);
  }, []);

  useEffect(() => {
    Promise.all([api.appInfo(), api.getConfig(), api.secretStatus()])
      .then(([nextInfo, nextConfig, nextSecrets]) => {
        setInfo(nextInfo);
        setConfig(nextConfig);
        setSecrets(nextSecrets);
        // First launch: no key yet, so the AI screen comes first.
        setSection((current) => current ?? (nextInfo.has_provider_key ? "status" : "ai"));
      })
      .catch((error) => { setLoadError(api.errorText(error)); setSection((current) => current ?? "status"); });
  }, []);

  // The tray's "Check for updates…" on an open window.
  useEffect(() => api.onShowSection((id) => {
    if (SECTIONS.some((item) => item.id === id)) setSection(id);
  }), []);

  // Every change that affects the server ends in a restart, so a state change
  // is the moment to re-read what the panel shows (also covers changes made
  // from the tray or another control window).
  useEffect(() => {
    if (!server) return;
    Promise.all([api.appInfo(), api.getConfig(), api.secretStatus()])
      .then(([nextInfo, nextConfig, nextSecrets]) => { setInfo(nextInfo); setConfig(nextConfig); setSecrets(nextSecrets); })
      .catch(() => {});
  }, [server?.state, server?.port]);

  const firstLaunch = Boolean(info && !info.has_provider_key);
  const running = server?.state === "running";
  const props = {
    server, info, config, secrets,
    onConfigChanged: refreshConfig,
    onSecretsChanged: refreshSecrets,
  };

  return (
    <div className="layout">
      <nav className="rail" aria-label="Settings sections">
        <div className="rail__brand">
          <img className="rail__logo" src={appIcon} alt="" width="36" height="36" />
          <div className="rail__brand-text">
            <strong>Wardrobe</strong>
            <span className="rail__version">{info ? `Version ${info.version}` : " "}</span>
          </div>
        </div>
        <ul>
          {SECTIONS.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className={`rail__item${section === item.id ? " is-active" : ""}`}
                aria-current={section === item.id ? "page" : undefined}
                onClick={() => setSection(item.id)}
              >
                <span className={`rail__tile tile--${item.id}`}><Icon name={item.id} size={14} /></span>
                <span className="rail__label">{item.label}</span>
                <StatusBadge status={sectionStatus(item.id, { config, secrets, server, updates })} />
              </button>
            </li>
          ))}
        </ul>
        {/* The live region stays put while its content switches between a button and plain text. */}
        <div className="rail__footer" aria-live="polite">
          {running ? (
            <button type="button" className="rail__status status-running" title="Open Wardrobe" onClick={() => api.openWardrobe().catch(() => {})}>
              {stateLabel(server)}
            </button>
          ) : (
            <p className={`rail__status status-${server?.state || "unknown"}`}>{stateLabel(server)}</p>
          )}
        </div>
      </nav>
      <main className="content">
        {loadError && <p className="error" role="alert">{loadError}</p>}
        {section === "status" && <StatusSection {...props} />}
        {section === "ai" && <AiSection {...props} firstLaunch={firstLaunch} />}
        {section === "storage" && <StorageSection {...props} />}
        {section === "drive" && <DriveSection {...props} />}
        {section === "general" && <GeneralSection {...props} />}
        {section === "remote" && <RemoteSection {...props} />}
        {section === "updates" && <UpdatesSection updates={updates} onStatus={setUpdates} info={info} />}
      </main>
    </div>
  );
}
