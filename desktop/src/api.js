// Thin wrappers over the Rust commands in src-tauri/src/commands.rs.
// Secrets never come back from Rust: only { present, hint }.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export const serverState = () => invoke("server_state");
export const serverRestart = () => invoke("server_restart");
export const serverLogs = (limit) => invoke("server_logs", { limit });
export const serverHealth = () => invoke("server_health");
/** `section`: optional, "cloud-backup" opens Settings › Cloud backup › Cloudflare R2 in the web UI. */
export const openWardrobe = (section) => invoke("open_wardrobe", section ? { section } : {});
export const openInBrowser = () => invoke("open_in_browser");
export const getConfig = () => invoke("get_config");
export const setConfig = (patch) => invoke("set_config", { patch });
export const autostartGet = () => invoke("autostart_get");
export const autostartSet = (enabled) => invoke("autostart_set", { enabled });
export const secretStatus = () => invoke("secret_status");
export const secretSet = (name, value) => invoke("secret_set", { name, value });
export const secretDelete = (name) => invoke("secret_delete", { name });
export const appInfo = () => invoke("app_info");
/**
 * Imports a data folder or a backup file (.zip). `settings` (backup files only): null, or
 * `{ groups: ["ai", "google-drive", "cloudflare-r2"], passphrase }`, used for this call only.
 */
export const dataImport = (from, replace, settings) => invoke("data_import", { from, replace, settings: settings ?? null });
/** Exports to `to` (.zip). `options`: `{ settings, secrets, passphrase }`; the result lists setting names only. */
export const dataExport = (to, options) => invoke("data_export", { to, options });
/** What a backup file holds (no passphrase): `{ status: "inspected" | "failed", backup, archive, settings, groups }`. */
export const backupInspect = (from) => invoke("backup_inspect", { from });
export const pickBackupFile = () => invoke("pick_backup_file");
/** A Save dialog proposing `fileName`; null when cancelled. */
export const pickBackupDestination = (fileName) => invoke("pick_backup_destination", { fileName: fileName ?? null });
export const cacheStatus = () => invoke("cache_status");
export const cacheClearModels = () => invoke("cache_clear_models");
export const pickDirectory = (title, start) => invoke("pick_directory", { title: title ?? null, start: start ?? null });
/** `location`: "data" | "cache" | "logs" | "config". */
export const revealLocation = (location) => invoke("reveal_location", { location });
/** Cloudflare R2: the credential pair goes to the keychain in one call (one restart). */
export const r2SetCredentials = (accessKeyId, secretAccessKey) => invoke("r2_set_credentials", { accessKeyId, secretAccessKey });
export const r2ClearCredentials = () => invoke("r2_clear_credentials");
/** The running server's R2 status envelope, or null when it does not answer. */
export const r2Status = () => invoke("r2_status");
/** `{ verification }` or `{ error: { code, message, retryable } }`; rejects on a transport problem. */
export const r2Verify = () => invoke("r2_verify");
/** `topic`: "google-drive" | "cloudflare-r2" | "releases" | "remote-access" | "tailscale-download" | "tailscale-dns". */
export const openHelp = (topic) => invoke("open_help", { topic });
export const updateState = () => invoke("update_state");
export const updateCheck = () => invoke("update_check");
export const updateInstall = () => invoke("update_install");
/** A version skips it; `null` stops skipping. */
export const updateSkip = (version) => invoke("update_skip", { version: version ?? null });
/** Remote access (Feature 07): Tailscale status, enable/disable, the URL, and a health poll through the tailnet. */
export const tailscaleStatus = () => invoke("tailscale_status");
export const tailscaleEnable = () => invoke("tailscale_enable");
export const tailscaleDisable = () => invoke("tailscale_disable");
export const tailscaleUrl = () => invoke("tailscale_url");
export const tailscaleHealth = (timeoutSecs) => invoke("tailscale_health", { timeoutSecs: timeoutSecs ?? null });

/** Calls `handler(state)` on every `server-state` event. Returns an unsubscribe function. */
export function onServerState(handler) {
  const unlisten = listen("server-state", (event) => handler(event.payload));
  return () => { unlisten.then((stop) => stop()).catch(() => {}); };
}

/** Calls `handler(status)` on every `update-state` event. Returns an unsubscribe function. */
export function onUpdateState(handler) {
  const unlisten = listen("update-state", (event) => handler(event.payload));
  return () => { unlisten.then((stop) => stop()).catch(() => {}); };
}

/** Calls `handler(progress)` on every `backup-progress` event (`{ operation: "export" | "import", phase, files, doneFiles, bytes, doneBytes }`). */
export function onBackupProgress(handler) {
  const unlisten = listen("backup-progress", (event) => handler(event.payload));
  return () => { unlisten.then((stop) => stop()).catch(() => {}); };
}

/** Calls `handler(sectionId)` when the shell asks to show a section (tray "Check for updates…"). */
export function onShowSection(handler) {
  const unlisten = listen("show-section", (event) => handler(event.payload));
  return () => { unlisten.then((stop) => stop()).catch(() => {}); };
}

export function errorText(error) {
  return typeof error === "string" ? error : error?.message || String(error);
}
