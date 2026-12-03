//! The `#[tauri::command]` surface of the control panel. Only the `control`
//! window may call these (`capabilities/control.json`); the `wardrobe` window
//! is a plain webview with no IPC.
//!
//! No command ever returns a secret value: secrets come back as presence and
//! a four-character hint.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_dialog::DialogExt as _;
use tauri_plugin_opener::OpenerExt as _;

use crate::backup::{ExportOptions, ImportResponse, ImportSettingsChoice, InspectView};
use crate::config::{ConfigPatch, DesktopConfig};
use crate::secrets::{self, SecretStatus};
use crate::sidecar::{self, ExportOutcome, Health, LogLine, ServerState};
use crate::storage::{self, CacheStatus};
use crate::tailscale::{self, RemoteHealth, RemoteStatus};
use crate::updates::{UpdateManager, UpdateStatus};
use crate::{windows, AppState};

/// The repository the help links point at.
pub const REPO_URL: &str = "https://github.com/davidmarinangeli/wardrobe";

#[tauri::command]
pub fn server_state(state: State<'_, AppState>) -> ServerState {
    state.sidecar.state()
}

/// Restarts the server and resolves once it is running or failed.
#[tauri::command]
pub async fn server_restart(app: AppHandle) -> Result<ServerState, String> {
    restart_server(app).await
}

/// The most recent server log lines (at most 500, the ring buffer size).
#[tauri::command]
pub fn server_logs(state: State<'_, AppState>, limit: Option<usize>) -> Vec<LogLine> {
    state.sidecar.logs().lines(limit)
}

/// `section` (optional, from an allowlist): "cloud-backup" opens Settings ›
/// Cloud backup › Cloudflare R2 in the web UI.
#[tauri::command]
pub async fn open_wardrobe(app: AppHandle, section: Option<String>) -> Result<(), String> {
    run_on_main(&app, move |handle| windows::open_wardrobe_section(handle, section.as_deref())).await
}

#[tauri::command]
pub fn open_in_browser(app: AppHandle) -> Result<(), String> {
    windows::open_in_browser(&app)
}

#[derive(Debug, Clone, Serialize)]
pub struct ConfigView {
    /// The Google Drive redirect URI the server gets (stored, or the port default).
    pub drive_redirect_uri: String,
    /// `http://localhost:<port>/api/google-drive/oauth/callback` for the current port.
    pub default_drive_redirect_uri: String,
    /// The Cloudflare R2 S3 endpoint the server uses: the
    /// `CLOUDFLARE_R2_ENDPOINT` override, or the one derived from the account
    /// ID and jurisdiction; `None` without a valid account ID.
    pub r2_endpoint: Option<String>,
    /// What is stored in `config.json` (`None` paths mean the defaults).
    pub config: DesktopConfig,
    /// The data and cache directories the server uses with this config.
    pub data_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub default_data_dir: PathBuf,
    pub default_cache_dir: PathBuf,
    pub default_port: u16,
    pub config_file: PathBuf,
}

fn config_view(state: &AppState) -> ConfigView {
    let config = state.config();
    ConfigView {
        drive_redirect_uri: config.effective_drive_redirect_uri(),
        default_drive_redirect_uri: crate::config::default_drive_redirect_uri(config.port),
        r2_endpoint: config.effective_r2_endpoint(),
        data_dir: config.effective_data_dir(&state.dirs),
        cache_dir: config.effective_cache_dir(&state.dirs),
        default_data_dir: state.dirs.default_data_dir(),
        default_cache_dir: state.dirs.default_cache_dir(),
        default_port: crate::config::DEFAULT_PORT,
        config_file: state.dirs.store_file(),
        config,
    }
}

#[tauri::command]
pub fn get_config(state: State<'_, AppState>) -> ConfigView {
    config_view(&state)
}

/// Applies a partial update, saves it, and restarts the server when a
/// setting it reads changed (port, directories, allowed hosts, overrides,
/// provider). Resolves after the restart. With remote access on, a new port
/// also moves the `tailscale serve` rule.
#[tauri::command]
pub async fn set_config(app: AppHandle, patch: ConfigPatch) -> Result<ConfigView, String> {
    let (restart, port_moved) = {
        let state = app.state::<AppState>();
        let current = state.config();
        let (next, restart) = current.apply(patch)?;
        let port_moved = next.port != current.port && next.remote_access;
        crate::save_config(&app, &next)?;
        state.replace_config(next);
        (restart, port_moved)
    };
    if restart {
        restart_server(app.clone()).await?;
    }
    if port_moved {
        // Remote access is on: point `tailscale serve` at the new port.
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || crate::reapply_remote_serve(&handle))
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(config_view(&app.state::<AppState>()))
}

#[tauri::command]
pub fn autostart_get(app: AppHandle) -> Result<bool, String> {
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

/// Turns launch at login on or off and records it in the config.
#[tauri::command]
pub fn autostart_set(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let launcher = app.autolaunch();
    if enabled {
        launcher.enable().map_err(|e| e.to_string())?;
        if let Err(error) = crate::autostart::quote_run_entry(&app.package_info().name) {
            log::warn!("launch at login: {error}");
        }
    } else {
        launcher.disable().map_err(|e| e.to_string())?;
    }
    let state = app.state::<AppState>();
    let (next, _) = state.config().apply(ConfigPatch {
        launch_at_login: Some(enabled),
        ..Default::default()
    })?;
    crate::save_config(&app, &next)?;
    state.replace_config(next);
    launcher.is_enabled().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn secret_status(state: State<'_, AppState>) -> BTreeMap<String, SecretStatus> {
    secrets::status(state.secrets.as_ref())
}

/// Stores a secret in the keychain (trimmed; empty or multi-line values and
/// unknown names are rejected) and restarts the server. Returns nothing: the
/// value never comes back.
#[tauri::command]
pub async fn secret_set(app: AppHandle, name: String, value: String) -> Result<(), String> {
    secrets::set(app.state::<AppState>().secrets.as_ref(), &name, &value)?;
    restart_server(app).await.map(|_| ())
}

/// Removes a secret from the keychain and restarts the server.
#[tauri::command]
pub async fn secret_delete(app: AppHandle, name: String) -> Result<(), String> {
    secrets::delete(app.state::<AppState>().secrets.as_ref(), &name)?;
    restart_server(app).await.map(|_| ())
}

// ---------------------------------------------------------------------------
// Cloudflare R2 (docs/cloudflare-r2-settings-ui-plan.md, R2-S5)
// ---------------------------------------------------------------------------

/// Stores the R2 credential pair (Access Key ID and Secret Access Key) in the
/// keychain and restarts the server once. Both are validated first; if the
/// second write fails the first is put back, so the pair is never mixed.
/// Returns nothing: the values never come back.
#[tauri::command]
pub async fn r2_set_credentials(
    app: AppHandle,
    access_key_id: String,
    secret_access_key: String,
) -> Result<(), String> {
    secrets::set_r2_credentials(
        app.state::<AppState>().secrets.as_ref(),
        &access_key_id,
        &secret_access_key,
    )?;
    restart_server(app).await.map(|_| ())
}

/// Removes both halves of the R2 credential pair and restarts the server.
#[tauri::command]
pub async fn r2_clear_credentials(app: AppHandle) -> Result<(), String> {
    secrets::clear_r2_credentials(app.state::<AppState>().secrets.as_ref())?;
    restart_server(app).await.map(|_| ())
}

const R2_STATUS_PATH: &str = "/api/cloudflare-r2/status";
const R2_VERIFY_PATH: &str = "/api/cloudflare-r2/verify";
/// The server gives the whole test 30 s; a little more for the answer.
const R2_VERIFY_TIMEOUT: Duration = Duration::from_secs(40);
const R2_STATUS_FIELDS: [&str; 12] = [
    "configured",
    "state",
    "missing",
    "invalid",
    "managed",
    "target",
    "verification",
    "backup",
    "restore",
    "maintenance",
    "archiveGeneration",
    "error",
];

/// Only the known fields of a JSON object, so nothing unexpected reaches the panel.
fn pick_fields(value: serde_json::Value, fields: &[&str]) -> Option<serde_json::Value> {
    let serde_json::Value::Object(map) = value else {
        return None;
    };
    Some(serde_json::Value::Object(
        map.into_iter()
            .filter(|(key, _)| fields.contains(&key.as_str()))
            .collect(),
    ))
}

/// `{ code, message, retryable }` of a server error body, nothing else.
fn safe_error(value: &serde_json::Value) -> Option<serde_json::Value> {
    pick_fields(
        value.get("error")?.clone(),
        &["code", "message", "retryable"],
    )
}

/// The status envelope from a `GET /api/cloudflare-r2/status` answer.
pub fn parse_r2_status(status: u16, body: &str) -> Option<serde_json::Value> {
    if status != 200 {
        return None;
    }
    pick_fields(serde_json::from_str(body.trim()).ok()?, &R2_STATUS_FIELDS)
}

/// `{ verification }` or `{ error: { code, message, retryable } }` from a
/// `POST /api/cloudflare-r2/verify` answer; `Err` when it is neither.
pub fn parse_r2_verify(status: u16, body: &str) -> Result<serde_json::Value, String> {
    let value: serde_json::Value = serde_json::from_str(body.trim())
        .map_err(|_| format!("The server answered the connection test with HTTP {status}."))?;
    if let Some(error) = safe_error(&value) {
        return Ok(serde_json::json!({ "error": error }));
    }
    match value.get("verification") {
        Some(verification) if status == 200 => {
            Ok(serde_json::json!({ "verification": verification }))
        }
        _ => Err(format!(
            "The server answered the connection test with HTTP {status}."
        )),
    }
}

/// The R2 status envelope of the running server (`GET
/// /api/cloudflare-r2/status`), or `None` when the server is not running or
/// does not answer.
#[tauri::command]
pub async fn r2_status(app: AppHandle) -> Option<serde_json::Value> {
    let port = app.state::<AppState>().sidecar.state().running_port()?;
    tauri::async_runtime::spawn_blocking(move || {
        let (status, body) =
            sidecar::local_json_request(port, R2_STATUS_PATH, None, Duration::from_secs(3))?;
        parse_r2_status(status, &body)
    })
    .await
    .ok()
    .flatten()
}

/// Runs the server's connection test on the saved configuration (`POST
/// /api/cloudflare-r2/verify`). The keychain values never leave the server:
/// the request has an empty body. `Ok` carries `{ verification }` or the
/// server's `{ error }`; `Err` is a transport problem.
#[tauri::command]
pub async fn r2_verify(app: AppHandle) -> Result<serde_json::Value, String> {
    let port = app
        .state::<AppState>()
        .sidecar
        .state()
        .running_port()
        .ok_or_else(|| "Start the server to test the connection.".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let (status, body) =
            sidecar::local_json_request(port, R2_VERIFY_PATH, Some("{}"), R2_VERIFY_TIMEOUT)
                .ok_or_else(|| "The server did not answer the connection test.".to_string())?;
        parse_r2_verify(status, &body)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Debug, Clone, Serialize)]
pub struct AppInfo {
    pub version: String,
    pub identifier: String,
    /// `bundled` (packaged Node sidecar) or `dev` (`node` from PATH, repo server).
    pub sidecar_mode: String,
    pub data_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub config_dir: PathBuf,
    pub log_dir: PathBuf,
    pub server_log: PathBuf,
    /// True when the secret store holds a key for the configured provider
    /// (`openai` when none is set). The environment never counts.
    pub has_provider_key: bool,
    /// True when secrets live in the OS keychain; false for the session-only
    /// store (`WARDROBE_DESKTOP_SECRETS=memory`).
    pub secrets_persistent: bool,
    /// `macos` or `windows` (help text differs, for example the Keychain prompt).
    pub platform: String,
}

#[tauri::command]
pub fn app_info(app: AppHandle) -> AppInfo {
    let state = app.state::<AppState>();
    AppInfo {
        version: app.package_info().version.to_string(),
        identifier: app.config().identifier.clone(),
        sidecar_mode: state.layout.mode().into(),
        data_dir: state.dirs.data.clone(),
        cache_dir: state.dirs.cache.clone(),
        config_dir: state.dirs.config.clone(),
        log_dir: state.dirs.log.clone(),
        server_log: state.dirs.server_log(),
        has_provider_key: state.has_provider_key(),
        secrets_persistent: state.secrets_persistent,
        platform: std::env::consts::OS.into(),
    }
}

/// `/api/health` of the running server (version, uptime), or `None` when it
/// does not answer.
#[tauri::command]
pub async fn server_health(app: AppHandle) -> Option<Health> {
    let port = app.state::<AppState>().sidecar.state().running_port()?;
    tauri::async_runtime::spawn_blocking(move || {
        sidecar::probe_health(port, Duration::from_millis(1500))
    })
    .await
    .ok()
    .flatten()
}

/// Imports a data folder or a backup file (`.zip`) into the data directory
/// (`import-data` through the sidecar binary). The server is stopped
/// meanwhile and started again afterwards. Exit 3 comes back as
/// `targetPopulated`; the panel then offers to call again with `replace:
/// true`. `settings` (backup files only): the settings groups to apply to
/// `config.json` and the keychain after the import, and the passphrase when
/// the backup carries keys; it is used for this call only and never stored.
/// Progress arrives as `backup-progress` events.
#[tauri::command]
pub async fn data_import(
    app: AppHandle,
    from: String,
    replace: bool,
    settings: Option<ImportSettingsChoice>,
) -> Result<ImportResponse, String> {
    let from = PathBuf::from(from.trim());
    tauri::async_runtime::spawn_blocking(move || {
        crate::import_data(&app, &from, replace, settings.as_ref())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Exports the wardrobe to a backup file (`export-data`), with the settings
/// and the keys (encrypted with `options.passphrase`) as chosen. The server
/// keeps running. Progress arrives as `backup-progress` events; the result
/// lists setting names, never values.
#[tauri::command]
pub async fn data_export(
    app: AppHandle,
    to: String,
    options: ExportOptions,
) -> Result<ExportOutcome, String> {
    let to = PathBuf::from(to.trim());
    tauri::async_runtime::spawn_blocking(move || crate::export_data(&app, &to, &options))
        .await
        .map_err(|e| e.to_string())?
}

/// What a backup file holds (`backup-inspect`, no passphrase): date, app
/// version, files and size, AI mode, the non-secret settings and the names
/// of its keys, grouped as the import card shows them.
#[tauri::command]
pub async fn backup_inspect(app: AppHandle, from: String) -> Result<InspectView, String> {
    let from = PathBuf::from(from.trim());
    tauri::async_runtime::spawn_blocking(move || crate::inspect_backup(&app, &from))
        .await
        .map_err(|e| e.to_string())?
}

/// A native file picker for a backup file (`.zip`), attached to the control
/// window. `None` when the user cancels.
#[tauri::command]
pub async fn pick_backup_file(app: AppHandle) -> Result<Option<String>, String> {
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Choose a Wardrobe backup file")
        .add_filter("Wardrobe backup", &["zip"]);
    if let Some(window) = app.get_webview_window(windows::CONTROL) {
        dialog = dialog.set_parent(&window);
    }
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|e| e.to_string())?;
    match picked {
        None => Ok(None),
        Some(path) => path
            .into_path()
            .map(|p| Some(p.display().to_string()))
            .map_err(|e| e.to_string()),
    }
}

/// A native Save dialog for a new backup file, proposing `file_name`
/// (`wardrobe-backup-<date>.zip`, made by the panel in local time). The
/// dialog asks before overwriting. `None` when the user cancels.
#[tauri::command]
pub async fn pick_backup_destination(
    app: AppHandle,
    file_name: Option<String>,
) -> Result<Option<String>, String> {
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Save the Wardrobe backup")
        .add_filter("Wardrobe backup", &["zip"]);
    if let Some(window) = app.get_webview_window(windows::CONTROL) {
        dialog = dialog.set_parent(&window);
    }
    if let Some(name) = file_name
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty() && !n.contains(['/', '\\']))
    {
        dialog = dialog.set_file_name(name);
    }
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
        .await
        .map_err(|e| e.to_string())?;
    match picked {
        None => Ok(None),
        Some(path) => path
            .into_path()
            .map(|p| Some(p.display().to_string()))
            .map_err(|e| e.to_string()),
    }
}

/// Sizes of `<cache>/transformers` and `<cache>/drapes`.
#[tauri::command]
pub async fn cache_status(app: AppHandle) -> Result<CacheStatus, String> {
    let cache = {
        let state = app.state::<AppState>();
        state.config().effective_cache_dir(&state.dirs)
    };
    tauri::async_runtime::spawn_blocking(move || storage::cache_status(&cache))
        .await
        .map_err(|e| e.to_string())
}

/// Deletes the background-removal model cache (`<cache>/transformers`), with
/// the server stopped meanwhile.
#[tauri::command]
pub async fn cache_clear_models(app: AppHandle) -> Result<CacheStatus, String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || crate::clear_model_cache(&handle))
        .await
        .map_err(|e| e.to_string())??;
    cache_status(app).await
}

/// A native folder picker, attached to the control window. `None` when the
/// user cancels. The frontend gets no dialog permission of its own.
#[tauri::command]
pub async fn pick_directory(
    app: AppHandle,
    title: Option<String>,
    start: Option<String>,
) -> Result<Option<String>, String> {
    let mut dialog = app.dialog().file();
    if let Some(window) = app.get_webview_window(windows::CONTROL) {
        dialog = dialog.set_parent(&window);
    }
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    if let Some(start) = start.map(PathBuf::from).filter(|p| p.is_dir()) {
        dialog = dialog.set_directory(start);
    }
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_folder())
        .await
        .map_err(|e| e.to_string())?;
    match picked {
        None => Ok(None),
        Some(path) => path
            .into_path()
            .map(|p| Some(p.display().to_string()))
            .map_err(|e| e.to_string()),
    }
}

/// Opens one of the app's own folders in Finder or Explorer: `data`, `cache`,
/// `logs` or `config`. Arbitrary paths are not accepted.
#[tauri::command]
pub fn reveal_location(app: AppHandle, location: String) -> Result<(), String> {
    let state = app.state::<AppState>();
    let config = state.config();
    let path = match location.as_str() {
        "data" => config.effective_data_dir(&state.dirs),
        "cache" => config.effective_cache_dir(&state.dirs),
        "logs" => state.dirs.log.clone(),
        "config" => state.dirs.config.clone(),
        other => return Err(format!("unknown location {other:?}")),
    };
    std::fs::create_dir_all(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    app.opener()
        .open_path(path.display().to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// Opens a fixed help page in the default browser: `google-drive`,
/// `cloudflare-r2`, `releases`, `remote-access`, `tailscale-download` or `tailscale-dns`
/// (the admin console page with MagicDNS and HTTPS Certificates).
#[tauri::command]
pub fn open_help(app: AppHandle, topic: String) -> Result<(), String> {
    let url = match topic.as_str() {
        "google-drive" => format!("{REPO_URL}/blob/main/docs/google-drive-operations.md"),
        "cloudflare-r2" => format!("{REPO_URL}/blob/main/docs/cloudflare-r2-operations.md"),
        "releases" => format!("{REPO_URL}/releases"),
        "remote-access" => format!("{REPO_URL}/blob/main/docs/tailscale-remote-access.md"),
        "tailscale-download" => tailscale::DOWNLOAD_URL.to_string(),
        "tailscale-dns" => tailscale::ADMIN_DNS_URL.to_string(),
        other => return Err(format!("unknown help topic {other:?}")),
    };
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

/// The updater state: `{ state: "idle" | "upToDate" | "available" |
/// "downloading" | "ready" | "failed", current, checking, lastChecked,
/// lastFailure, skippedVersion, autoCheck, updatedFrom, ... }`.
#[tauri::command]
pub fn update_state(updates: State<'_, UpdateManager>) -> UpdateStatus {
    updates.status()
}

/// A manual check ("Check for updates" in the panel): a failure becomes the
/// `failed` state. Resolves when the check finishes, or at once with
/// `checking: true` when one is already running.
#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<UpdateStatus, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<UpdateManager>().check(true))
        .await
        .map_err(|e| e.to_string())?
}

/// "Install and restart": downloads and verifies the available update with
/// the server running, stops the server, installs, and restarts the app. On
/// Windows the installer replaces the app and the process exits. A failed
/// download or install comes back as the `failed` state (the server is
/// running again); `Err` means there was nothing to install.
#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<UpdateStatus, String> {
    tauri::async_runtime::spawn_blocking(move || crate::install_update(&app))
        .await
        .map_err(|e| e.to_string())?
}

/// "Skip this version" with a version, "Stop skipping" with `null`.
#[tauri::command]
pub fn update_skip(
    updates: State<'_, UpdateManager>,
    version: Option<String>,
) -> Result<UpdateStatus, String> {
    updates.skip(version.as_deref())
}

/// The single restart path for commands: rebuilds the launch spec from the
/// current config and secrets, then restarts on a blocking thread.
pub async fn restart_server(app: AppHandle) -> Result<ServerState, String> {
    tauri::async_runtime::spawn_blocking(move || crate::restart_sidecar(&app))
        .await
        .map_err(|e| e.to_string())
}

async fn run_on_main<F>(app: &AppHandle, f: F) -> Result<(), String>
where
    F: FnOnce(&AppHandle) -> Result<(), String> + Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(f(&handle));
    })
    .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or_else(|e| Err(e.to_string())))
        .await
        .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Remote access through Tailscale (Feature 07)
// ---------------------------------------------------------------------------

/// Tailscale's state on this computer and whether `https://<name>/` points at
/// Wardrobe. Runs `tailscale status --json` and `tailscale serve status --json`.
#[tauri::command]
pub async fn tailscale_status(app: AppHandle) -> RemoteStatus {
    let handle = app.clone();
    match tauri::async_runtime::spawn_blocking(move || crate::remote_status(&handle)).await {
        Ok(status) => status,
        Err(error) => {
            let config = app.state::<AppState>().config();
            let mut status = RemoteStatus::new(
                tailscale::TailscaleState::Unavailable,
                config.port,
                config.remote_access,
                config.remote_host.as_deref(),
            );
            status.message = Some(error.to_string());
            status
        }
    }
}

/// Turns remote access on (`tailscale serve --bg --https=443
/// http://127.0.0.1:<port>`) and restarts the server with the tailnet name
/// in its allowed hosts. `Err` explains what to fix (not logged in, MagicDNS
/// or HTTPS off, …); nothing changed in that case.
#[tauri::command]
pub async fn tailscale_enable(app: AppHandle) -> Result<RemoteStatus, String> {
    tauri::async_runtime::spawn_blocking(move || crate::enable_remote(&app))
        .await
        .map_err(|e| e.to_string())?
}

/// Turns remote access off (`tailscale serve --https=443 off`) and restarts
/// the server without the tailnet name. A Tailscale problem comes back in
/// `message`; Wardrobe stops accepting the name regardless.
#[tauri::command]
pub async fn tailscale_disable(app: AppHandle) -> Result<RemoteStatus, String> {
    tauri::async_runtime::spawn_blocking(move || crate::disable_remote(&app))
        .await
        .map_err(|e| e.to_string())?
}

/// `https://<machine>.<tailnet>.ts.net/` while remote access is on, else `None`.
#[tauri::command]
pub fn tailscale_url(state: State<'_, AppState>) -> Option<String> {
    state.config().remote_url()
}

/// Polls `https://<name>/api/health` through Tailscale until Wardrobe answers
/// or `timeout_secs` (default 60, at most 120) pass. The first request can
/// take a few seconds while Tailscale issues the certificate.
#[tauri::command]
pub async fn tailscale_health(
    app: AppHandle,
    timeout_secs: Option<u64>,
) -> Result<RemoteHealth, String> {
    let config = app.state::<AppState>().config();
    let url = config
        .remote_url()
        .ok_or("Remote access is off.".to_string())?;
    let timeout = timeout_secs
        .map(|s| Duration::from_secs(s.clamp(1, 120)))
        .unwrap_or(tailscale::HEALTH_TIMEOUT);
    Ok(
        tailscale::probe_remote_health(&url, config.port, timeout, tailscale::HEALTH_INTERVAL)
            .await,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn r2_status_keeps_only_the_envelope() {
        let body = r#"{"configured":true,"state":"connected","target":{"bucket":"b"},"verification":{"ok":true},"backup":null,"secret":"nope"}"#;
        let status = parse_r2_status(200, body).unwrap();
        assert_eq!(status["state"], "connected");
        assert!(status.get("secret").is_none());
        assert!(parse_r2_status(500, body).is_none());
        assert!(parse_r2_status(200, "not json").is_none());
        assert!(parse_r2_status(200, "[1]").is_none());
    }

    #[test]
    fn r2_verify_answers() {
        let ok = parse_r2_verify(
            200,
            r#"{"verification":{"ok":true,"capabilities":{"list":true}}}"#,
        )
        .unwrap();
        assert_eq!(ok["verification"]["ok"], true);
        let failed = parse_r2_verify(
            409,
            r#"{"error":{"code":"archive_maintenance","message":"m","retryable":true,"stack":"x"}}"#,
        )
        .unwrap();
        assert_eq!(failed["error"]["code"], "archive_maintenance");
        assert!(failed["error"].get("stack").is_none());
        assert!(parse_r2_verify(502, "<html>").is_err());
        assert!(parse_r2_verify(500, r#"{"verification":{"ok":true}}"#).is_err());
    }
}
