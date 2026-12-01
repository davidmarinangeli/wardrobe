//! Wardrobe desktop shell: runs the Wardrobe server as a Node sidecar, shows
//! the web app in the `wardrobe` window, the control panel in the `control`
//! window, and lives in the tray or menu bar.

pub mod commands;
pub mod config;
pub mod secrets;
pub mod sidecar;
pub mod storage;
pub mod tailscale;
pub mod updates;
pub mod windows;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_shell::ShellExt;
use tauri_plugin_store::StoreExt;
use tauri_plugin_window_state::StateFlags;

use config::{AppDirs, DesktopConfig, OpenTarget};
use secrets::{KeyringSecretStore, MemorySecretStore, SecretStore};
use serde_json::Value;
use sidecar::{
    ImportOutcome, LaunchInputs, LaunchSpec, LogBuffer, ServerLayout, ServerState, SidecarManager,
    Timing,
};
use tailscale::{CliRunner, ProcessCli, RemoteStatus};
use updates::{InstallHost, Persisted, PluginBackend, UpdateCore, UpdateManager, UpdateStatus};

/// Passed by the autostart entry: start in the tray without opening a window.
pub const HIDDEN_ARG: &str = "--hidden";
/// Debug builds only: `bundled` runs the packaged sidecar from the resource
/// directory instead of `node` + the repo's `scripts/server.mjs`.
pub const SIDECAR_ENV: &str = "WARDROBE_DESKTOP_SIDECAR";
/// Debug builds only: the Node binary for the dev sidecar (default `node` from PATH).
pub const DEV_NODE_ENV: &str = "WARDROBE_DESKTOP_NODE";
/// `<log dir>/desktop.log`, the shell's own log (tauri-plugin-log adds `.log`).
pub const DESKTOP_LOG_NAME: &str = "desktop";
/// `desktop.log` is replaced (no previous file is kept) past this size.
pub const DESKTOP_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

/// The pieces of tauri-plugin-log: the plugin to register, then the level
/// and logger for [`tauri_plugin_log::attach_logger`].
pub type LogParts<R> = (
    tauri::plugin::TauriPlugin<R>,
    log::LevelFilter,
    Box<dyn log::Log>,
);

/// tauri-plugin-log writing to stdout and `<log_dir>/desktop.log`.
///
/// Opening `desktop.log` rotates it when it is over the limit, and the plugin
/// fails if it cannot (for example another program holds an oversized file
/// open without delete sharing on Windows). Instead of failing the app's
/// setup, the logger then falls back to stdout only and the returned warning
/// says why. A rotation that fails later, while the app runs, is not
/// recoverable here: the plugin keeps the unwritten lines in memory until the
/// file can be rotated (a known limit; the shell logs very little).
pub fn desktop_log<R: tauri::Runtime>(
    app: &AppHandle<R>,
    log_dir: &Path,
) -> (Option<LogParts<R>>, Option<String>) {
    let builder = |with_file: bool| {
        let mut targets = vec![tauri_plugin_log::Target::new(
            tauri_plugin_log::TargetKind::Stdout,
        )];
        if with_file {
            targets.push(tauri_plugin_log::Target::new(
                tauri_plugin_log::TargetKind::Folder {
                    path: log_dir.to_path_buf(),
                    file_name: Some(DESKTOP_LOG_NAME.into()),
                },
            ));
        }
        tauri_plugin_log::Builder::new()
            .targets(targets)
            .level(log::LevelFilter::Info)
            .max_file_size(u128::from(DESKTOP_LOG_MAX_BYTES))
    };
    match builder(true).split(app) {
        Ok(parts) => (Some(parts), None),
        Err(error) => {
            let warning = format!(
                "cannot open or rotate {}: {error}. Is another program holding it open? \
                 The shell's own log goes to stdout only until the next launch",
                log_dir.join(format!("{DESKTOP_LOG_NAME}.log")).display()
            );
            // Stdout only cannot fail (split errs only after skip_logger).
            (builder(false).split(app).ok(), Some(warning))
        }
    }
}

pub struct AppState {
    pub sidecar: SidecarManager,
    pub dirs: AppDirs,
    pub layout: ServerLayout,
    pub secrets: Box<dyn SecretStore>,
    /// True for the OS keychain, false for the session-only memory store.
    pub secrets_persistent: bool,
    /// The port when none is configured: 5173 for the release, 5174 for any
    /// other bundle identifier (see `config::default_port`).
    pub default_port: u16,
    config: Mutex<DesktopConfig>,
    /// Serializes server lifecycle operations (start, restart, stop-run-start),
    /// so a restart requested meanwhile (a key, a setting, the Restart button)
    /// cannot start the server in the middle of an import or a cache clear.
    lifecycle: Mutex<()>,
    /// Serializes Tailscale enable, disable and the launch-time re-check.
    remote: Mutex<()>,
    /// Open the Wardrobe window the first time the server is ready (cleared once used).
    auto_open_wardrobe: AtomicBool,
}

impl AppState {
    pub fn config(&self) -> DesktopConfig {
        self.config
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    pub fn replace_config(&self, config: DesktopConfig) {
        *self.config.lock().unwrap_or_else(|p| p.into_inner()) = config;
    }

    /// The secret store holds a key for the configured provider (`openai` when
    /// none is set). Keys in the environment the app was started with do not
    /// count: they never reach the server (see `sidecar::is_stripped_env_key`).
    pub fn has_provider_key(&self) -> bool {
        let config = self.config();
        secrets::has_provider_key(
            &secrets::present(self.secrets.as_ref()),
            config.provider.as_deref(),
        )
    }

    pub fn launch_spec(&self) -> LaunchSpec {
        let config = self.config();
        let data_dir = config.effective_data_dir(&self.dirs);
        let cache_dir = config.effective_cache_dir(&self.dirs);
        sidecar::build_launch(LaunchInputs {
            layout: &self.layout,
            config: &config,
            data_dir: &data_dir,
            cache_dir: &cache_dir,
            cwd: &self.dirs.data,
            inherited_env: std::env::vars().collect(),
            secrets: secrets::present(self.secrets.as_ref()),
        })
    }
}

/// Writes every config field to the store and saves `config.json`.
pub fn save_config(app: &AppHandle, config: &DesktopConfig) -> Result<(), String> {
    let state = app.state::<AppState>();
    let store = app
        .store(state.dirs.store_file())
        .map_err(|e| e.to_string())?;
    for (key, value) in config.to_entries() {
        store.set(key, value);
    }
    store.save().map_err(|e| e.to_string())
}

fn prepare_start(state: &AppState) -> Result<LaunchSpec, String> {
    state.layout.check()?;
    let spec = state.launch_spec();
    let config = state.config();
    for dir in [
        config.effective_data_dir(&state.dirs),
        config.effective_cache_dir(&state.dirs),
    ] {
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    }
    Ok(spec)
}

/// Holds `AppState::lifecycle` for one start, restart or stop-run-start.
fn lifecycle_guard(state: &AppState) -> std::sync::MutexGuard<'_, ()> {
    state.lifecycle.lock().unwrap_or_else(|p| p.into_inner())
}

/// Starts the sidecar (blocking). Used at launch.
pub fn start_sidecar(app: &AppHandle) -> ServerState {
    let state = app.state::<AppState>();
    let _lifecycle = lifecycle_guard(&state);
    match prepare_start(&state) {
        Ok(spec) => state.sidecar.start(&spec),
        Err(reason) => state.sidecar.fail(state.config().port, reason),
    }
}

/// Restarts the sidecar with the current config and secrets (blocking). The
/// single entry point for every change that affects the server.
pub fn restart_sidecar(app: &AppHandle) -> ServerState {
    let state = app.state::<AppState>();
    // The first stop interrupts a start that is still waiting for health (so
    // the lock below is released quickly); the second, under the lock, covers
    // a server another operation started in between. Waits for an import or a
    // cache clear to finish instead of starting the server in its middle.
    state.sidecar.stop();
    let _lifecycle = lifecycle_guard(&state);
    state.sidecar.stop();
    match prepare_start(&state) {
        Ok(spec) => state.sidecar.start(&spec),
        Err(reason) => state.sidecar.fail(state.config().port, reason),
    }
}

/// Stops the server, runs `f`, then starts it again with the current config
/// and secrets (blocking). Used by operations that must not run while the
/// server holds its data or cache files open. Holds the lifecycle lock
/// throughout, so no restart can start the server while `f` runs.
pub fn with_server_stopped<T>(app: &AppHandle, f: impl FnOnce(&AppState) -> T) -> T {
    let state = app.state::<AppState>();
    state.sidecar.stop();
    let _lifecycle = lifecycle_guard(&state);
    state.sidecar.stop();
    let result = f(&state);
    match prepare_start(&state) {
        Ok(spec) => state.sidecar.start(&spec),
        Err(reason) => state.sidecar.fail(state.config().port, reason),
    };
    result
}

/// Imports an existing data folder into the configured data directory with
/// the Feature 02 `import-data` subcommand, run by the sidecar's Node binary
/// (not through the running server, which is stopped meanwhile and started
/// again afterwards). Blocking.
pub fn import_data(app: &AppHandle, from: &Path, replace: bool) -> Result<ImportOutcome, String> {
    if !from.is_absolute() {
        return Err("Choose an absolute folder to import".into());
    }
    if !from.is_dir() {
        return Err(format!("{} is not a folder", from.display()));
    }
    Ok(with_server_stopped(app, |state| {
        let to = state.config().effective_data_dir(&state.dirs);
        let logs = state.sidecar.logs();
        // The server's own first-start skeleton is not a wardrobe to protect:
        // import over it (it still goes to a `before-import` backup).
        let replace = replace || storage::is_empty_wardrobe(&to);
        logs.app(&format!(
            "import-data from {} to {}{}",
            from.display(),
            to.display(),
            if replace { " (replace)" } else { "" }
        ));
        if let Some(parent) = to.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let env = sidecar::build_env(std::env::vars().collect(), &DesktopConfig::default(), &[]);
        let outcome = sidecar::run_import_data(
            state.sidecar.command(),
            &state.layout,
            from,
            &to,
            replace,
            &env,
            sidecar::IMPORT_TIMEOUT,
        );
        logs.app(&match &outcome {
            ImportOutcome::Imported {
                files,
                bytes,
                backup,
                ..
            } => format!(
                "import-data done: {files} files, {bytes} bytes{}",
                backup
                    .as_ref()
                    .map(|b| format!(", previous data moved to {b}"))
                    .unwrap_or_default()
            ),
            ImportOutcome::TargetPopulated { .. } => {
                "import-data refused: the data directory already holds a wardrobe".into()
            }
            ImportOutcome::Failed { code, message, .. } => {
                format!("import-data failed ({code}): {message}")
            }
        });
        outcome
    }))
}

/// Deletes `<cache>/transformers` with the server stopped (the loaded model
/// files can be locked on Windows), then starts it again. Blocking.
pub fn clear_model_cache(app: &AppHandle) -> Result<(), String> {
    with_server_stopped(app, |state| {
        let cache = state.config().effective_cache_dir(&state.dirs);
        state
            .sidecar
            .logs()
            .app(&format!("clearing the model cache in {}", cache.display()));
        storage::clear_model_cache(&cache)
    })
}

// ---------------------------------------------------------------------------
// Remote access through Tailscale (Feature 07)
// ---------------------------------------------------------------------------

const TAILSCALE_NOT_FOUND: &str =
    "Tailscale is not installed on this computer. Install it from https://tailscale.com/download and log in, then try again.";

fn remote_guard(state: &AppState) -> std::sync::MutexGuard<'_, ()> {
    state.remote.lock().unwrap_or_else(|p| p.into_inner())
}

/// The Tailscale CLI, when installed.
fn tailscale_cli() -> Option<ProcessCli> {
    tailscale::locate_installed_cli().map(|path| ProcessCli { path })
}

/// Saves a config change made by the remote-access code and restarts the
/// server when the allowed hosts changed. Blocking.
fn apply_remote_config(app: &AppHandle, next: DesktopConfig) -> Result<(), String> {
    next.validate()?;
    let state = app.state::<AppState>();
    let restart = next.affects_server(&state.config());
    save_config(app, &next)?;
    state.replace_config(next);
    if restart {
        restart_sidecar(app);
    }
    Ok(())
}

/// The Remote access screen's status (blocking: runs the CLI).
pub fn remote_status(app: &AppHandle) -> RemoteStatus {
    let config = app.state::<AppState>().config();
    let cli = tailscale_cli();
    tailscale::query_status(
        cli.as_ref().map(|c| c as &dyn CliRunner),
        config.port,
        config.remote_access,
        config.remote_host.as_deref(),
    )
}

/// Turns remote access on: `tailscale serve --bg --https=443
/// http://127.0.0.1:<port>`, then records the tailnet name and restarts the
/// server with it in `--allowed-hosts`. Blocking.
pub fn enable_remote(app: &AppHandle) -> Result<RemoteStatus, String> {
    let state = app.state::<AppState>();
    let _remote = remote_guard(&state);
    let cli = tailscale_cli().ok_or(TAILSCALE_NOT_FOUND)?;
    let port = state.config().port;
    let logs = state.sidecar.logs();
    let dns_name = tailscale::enable(&cli, port).inspect_err(|error| {
        logs.app(&format!("remote access: enabling failed: {error}"));
    })?;
    logs.app(&format!(
        "remote access on: https://{dns_name}/ -> {}",
        tailscale::local_target(port)
    ));
    let mut next = state.config();
    next.remote_access = true;
    next.remote_host = Some(dns_name);
    apply_remote_config(app, next)?;
    Ok(remote_status(app))
}

/// Turns remote access off: `tailscale serve --https=443 off` (only when the
/// rule is ours), then restarts the server without the tailnet name. Wardrobe
/// stops accepting the name even when Tailscale cannot be reached; the
/// problem is then reported in `message`. Blocking.
pub fn disable_remote(app: &AppHandle) -> Result<RemoteStatus, String> {
    let state = app.state::<AppState>();
    let _remote = remote_guard(&state);
    let config = state.config();
    let logs = state.sidecar.logs();
    let problem = match tailscale_cli() {
        Some(cli) => tailscale::disable(&cli, config.remote_host.as_deref(), config.port).err(),
        None => {
            Some("Tailscale was not found, so its serve rule could not be removed.".to_string())
        }
    };
    match &problem {
        Some(error) => logs.app(&format!(
            "remote access off in Wardrobe; Tailscale: {error}"
        )),
        None => logs.app("remote access off"),
    }
    let mut next = config;
    next.remote_access = false;
    next.remote_host = None;
    apply_remote_config(app, next)?;
    let mut status = remote_status(app);
    if let Some(error) = problem {
        status.message = Some(format!(
            "Wardrobe no longer accepts the tailnet name, but Tailscale could not stop serving: {error}"
        ));
    }
    Ok(status)
}

/// After a port change: points the serve rule at the new port (blocking).
pub fn reapply_remote_serve(app: &AppHandle) {
    let state = app.state::<AppState>();
    let _remote = remote_guard(&state);
    let config = state.config();
    if !config.remote_access {
        return;
    }
    let logs = state.sidecar.logs();
    let result = tailscale_cli()
        .ok_or_else(|| TAILSCALE_NOT_FOUND.to_string())
        .and_then(|cli| tailscale::serve(&cli, config.port));
    match result {
        Ok(()) => logs.app(&format!(
            "remote access: tailscale serve now points at {}",
            tailscale::local_target(config.port)
        )),
        Err(error) => logs.app(&format!(
            "remote access: could not move tailscale serve to port {}: {error}",
            config.port
        )),
    }
}

/// At launch, with remote access on: refreshes the recorded tailnet name
/// (restarting the server when it changed) and checks that the serve rule
/// still points at this app. A missing rule is reported, not re-created: the
/// panel offers to turn remote access on again. Blocking.
fn reconcile_remote_access(app: &AppHandle) {
    let state = app.state::<AppState>();
    let _remote = remote_guard(&state);
    let config = state.config();
    if !config.remote_access {
        return;
    }
    let logs = state.sidecar.logs();
    let Some(cli) = tailscale_cli() else {
        logs.app("remote access is on, but Tailscale was not found");
        return;
    };
    let info = match tailscale::read_status(&cli) {
        Ok(info) if info.running() => info,
        Ok(info) => {
            logs.app(&format!(
                "remote access is on, but Tailscale is {}",
                info.backend_state
            ));
            return;
        }
        Err(error) => {
            logs.app(&format!("remote access is on, but {error}"));
            return;
        }
    };
    if let Some(dns_name) = info.dns_name.clone() {
        if config.remote_host.as_deref() != Some(dns_name.as_str()) {
            logs.app(&format!(
                "remote access: the tailnet name is now {dns_name} (was {})",
                config.remote_host.as_deref().unwrap_or("unset")
            ));
            let mut next = config.clone();
            next.remote_host = Some(dns_name);
            if let Err(error) = apply_remote_config(app, next) {
                logs.app(&format!("remote access: cannot save the new name: {error}"));
            }
        }
    }
    match tailscale::read_serve(&cli, info.dns_name.as_deref(), config.port) {
        Ok(serve) if serve.served => logs.app(&format!(
            "remote access: tailscale serve still points at {}",
            tailscale::local_target(config.port)
        )),
        Ok(_) => logs.app(&format!(
            "remote access is on, but tailscale serve no longer points at {}; turn it on again in Settings > Remote access",
            tailscale::local_target(config.port)
        )),
        Err(error) => logs.app(&format!("remote access: {error}")),
    }
}

/// The secret store: the OS keychain, or the session-only memory store when
/// `WARDROBE_DESKTOP_SECRETS=memory`. Keychain entries are scoped to the
/// bundle `identifier`.
fn secret_store(identifier: &str) -> (Box<dyn SecretStore>, bool) {
    let memory = std::env::var(secrets::SECRETS_BACKEND_ENV)
        .map(|v| v.eq_ignore_ascii_case("memory"))
        .unwrap_or(false);
    if memory {
        log::warn!(
            "secrets are kept in memory for this session only ({}=memory)",
            secrets::SECRETS_BACKEND_ENV
        );
        (Box::new(MemorySecretStore::default()), false)
    } else {
        (
            Box::new(KeyringSecretStore::new(secrets::keyring_service(
                identifier,
            ))),
            true,
        )
    }
}

/// The app around an update install: the server is stopped under the
/// lifecycle lock (no restart can start it while the installer runs) and
/// started again only when the install fails.
struct AppInstallHost(AppHandle);

impl InstallHost for AppInstallHost {
    fn install_with_server_stopped(
        &self,
        install: &mut dyn FnMut() -> Result<(), String>,
    ) -> Result<(), String> {
        let state = self.0.state::<AppState>();
        let logs = state.sidecar.logs();
        state.sidecar.stop();
        let _lifecycle = lifecycle_guard(&state);
        state.sidecar.stop();
        logs.app("installing an update: server stopped");
        let current = self.0.package_info().version.to_string();
        // Read at the next launch: open the windows even when the restart
        // carries --hidden (autostart) or start_hidden is on.
        set_store_value(
            &self.0,
            updates::STORE_INSTALLED_FROM,
            Some(Value::String(current)),
        );
        let result = install();
        if let Err(reason) = &result {
            set_store_value(&self.0, updates::STORE_INSTALLED_FROM, None);
            logs.app(&format!(
                "update install failed: {reason}; starting the server again"
            ));
            match prepare_start(&state) {
                Ok(spec) => state.sidecar.start(&spec),
                Err(reason) => state.sidecar.fail(state.config().port, reason),
            };
        }
        result
    }

    fn restart_app(&self) {
        self.0
            .state::<AppState>()
            .sidecar
            .logs()
            .app("update installed: restarting");
        self.0.request_restart();
    }
}

/// Sets (or with `None`, removes) one `config.json` key outside
/// `DesktopConfig`, and saves the file.
fn set_store_value(app: &AppHandle, key: &str, value: Option<Value>) {
    let state = app.state::<AppState>();
    let result = app.store(state.dirs.store_file()).and_then(|store| {
        match value {
            Some(value) => store.set(key, value),
            None => {
                store.delete(key);
            }
        }
        store.save()
    });
    if let Err(error) = result {
        log::warn!("cannot save {key} to config.json: {error}");
    }
}

fn persist_updates(app: &AppHandle, persisted: &Persisted) {
    set_store_value(
        app,
        updates::STORE_LAST_CHECK,
        persisted.last_checked.map(Value::from),
    );
    set_store_value(
        app,
        updates::STORE_SKIPPED,
        persisted.skipped_version.clone().map(Value::String),
    );
}

/// Installs the available update (blocking): download, stop the server,
/// install, restart. See `UpdateManager::install`.
pub fn install_update(app: &AppHandle) -> Result<UpdateStatus, String> {
    app.state::<UpdateManager>()
        .install(&AppInstallHost(app.clone()))
}

/// Tray "Check for updates…" / "Update to vX.Y.Z…": opens the Updates
/// section, and starts a manual check unless an update is already offered.
/// Installing always needs the panel's button.
pub fn tray_updates_clicked(app: &AppHandle) {
    if let Err(error) = windows::open_control_at(app, Some(windows::SECTION_UPDATES)) {
        log::warn!("cannot open the control panel: {error}");
    }
    let offered = matches!(
        app.state::<UpdateManager>().status().state,
        updates::UpdateState::Available { skipped: false, .. }
            | updates::UpdateState::Downloading { .. }
            | updates::UpdateState::Ready { .. }
    );
    if !offered {
        let app = app.clone();
        std::thread::spawn(move || {
            let _ = app.state::<UpdateManager>().check(true);
        });
    }
}

/// One check 15 s after launch, then every 6 hours.
fn spawn_update_scheduler(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(updates::FIRST_CHECK_DELAY);
        loop {
            if let Err(error) = app.state::<UpdateManager>().check(false) {
                log::info!("automatic update check skipped: {error}");
            }
            std::thread::sleep(updates::CHECK_INTERVAL);
        }
    });
}

fn on_update_status(app: &AppHandle, status: &UpdateStatus) {
    windows::update_tray_updates(app, status);
    let _ = app.emit("update-state", status);
}

/// Tray "Quit": stop the server (graceful, then kill after 10 s), then exit.
pub fn quit(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        app.state::<AppState>().sidecar.stop();
        app.exit(0);
    });
}

fn repo_root() -> PathBuf {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..");
    dunce_canonicalize(root)
}

/// `canonicalize` without the `\\?\` prefix on Windows, which Node handles poorly.
fn dunce_canonicalize(path: PathBuf) -> PathBuf {
    match std::fs::canonicalize(&path) {
        Ok(canonical) => {
            let text = canonical.to_string_lossy();
            match text.strip_prefix(r"\\?\") {
                Some(stripped) if !stripped.starts_with("UNC\\") => PathBuf::from(stripped),
                _ => canonical,
            }
        }
        Err(_) => path,
    }
}

fn choose_layout(app: &AppHandle) -> tauri::Result<ServerLayout> {
    let wants_bundled = std::env::var(SIDECAR_ENV)
        .map(|v| v == "bundled")
        .unwrap_or(false);
    if cfg!(debug_assertions) && !wants_bundled {
        Ok(ServerLayout::Dev {
            repo_root: repo_root(),
        })
    } else {
        Ok(ServerLayout::Bundled {
            resource_dir: dunce_canonicalize(app.path().resource_dir()?),
        })
    }
}

fn command_factory(app: &AppHandle, layout: &ServerLayout) -> sidecar::CommandFactory {
    match layout {
        ServerLayout::Dev { .. } => {
            let node = std::env::var(DEV_NODE_ENV).unwrap_or_else(|_| "node".into());
            Box::new(move || Command::new(&node))
        }
        ServerLayout::Bundled { .. } => {
            let app = app.clone();
            // tauri-plugin-shell resolves the externalBin next to the app
            // executable (and sets CREATE_NO_WINDOW on Windows). It is turned
            // into a std Command so the manager owns stdin and can close it
            // for a graceful stop, then kill after the timeout.
            Box::new(move || match app.shell().sidecar("node") {
                Ok(command) => command.into(),
                Err(error) => {
                    log::error!("cannot resolve the node sidecar: {error}");
                    Command::new("wardrobe-node-sidecar-missing")
                }
            })
        }
    }
}

fn on_server_state(app: &AppHandle, state: &ServerState) {
    windows::update_tray(app, state);
    let _ = app.emit("server-state", state);
    if let ServerState::Running { port, .. } = state {
        let _ = app.emit("server-ready", state);
        let port = *port;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let app_state = handle.state::<AppState>();
            if handle.get_webview_window(windows::WARDROBE).is_some() {
                windows::reload_wardrobe(&handle, port);
            } else if app_state.has_provider_key()
                && app_state.auto_open_wardrobe.swap(false, Ordering::SeqCst)
            {
                let opened = match app_state.config().open_wardrobe_in {
                    OpenTarget::Window => windows::open_wardrobe(&handle),
                    OpenTarget::Browser => windows::open_in_browser(&handle),
                };
                if let Err(error) = opened {
                    log::warn!("cannot open Wardrobe: {error}");
                }
            }
        });
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // Must be the first plugin: a second launch exits early and focuses this one.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            windows::focus_existing(app)
        }))
        // tauri-plugin-log is registered at the start of `setup` (see
        // `desktop_log`), so a desktop.log that cannot be rotated never
        // fails the app.
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Endpoints, public key and Windows install mode: tauri.conf.json
        // `plugins.updater`. Only Rust calls it (no updater permission is
        // granted to any window).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
                .with_denylist(&[windows::CONTROL])
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![HIDDEN_ARG]),
        ))
        .on_window_event(|window, event| {
            // Closing the Wardrobe window hides it: the server keeps running in the tray.
            if window.label() == windows::WARDROBE {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let paths = app.path();
            let dirs = AppDirs {
                data: dunce_canonicalize_create(paths.app_data_dir()?),
                cache: dunce_canonicalize_create(paths.app_cache_dir()?),
                config: dunce_canonicalize_create(paths.app_config_dir()?),
                log: dunce_canonicalize_create(paths.app_log_dir()?),
            };
            // The logger first: everything below may log.
            let (log_parts, log_warning) = desktop_log(&handle, &dirs.log);
            if let Some((plugin, level, logger)) = log_parts {
                if let Err(error) = tauri_plugin_log::attach_logger(level, logger) {
                    eprintln!("cannot install the logger: {error}");
                }
                if let Err(error) = handle.plugin(plugin) {
                    log::warn!("cannot register the log plugin: {error}");
                }
            }
            if let Some(warning) = &log_warning {
                log::warn!("{warning}");
            }
            let identifier = app.config().identifier.clone();
            let default_port = config::default_port(&identifier);
            let store = app.store(dirs.store_file())?;
            let entries = store.entries();
            let (config, warnings) =
                DesktopConfig::from_entries(entries.iter().map(|(k, v)| (k, v)), default_port);
            for warning in warnings {
                log::warn!("{warning}");
            }
            let layout = choose_layout(&handle)?;
            let stored = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, v)| v);
            let updated_from = stored(updates::STORE_INSTALLED_FROM)
                .and_then(Value::as_str)
                .map(str::to_string);
            let update_persisted = Persisted {
                last_checked: stored(updates::STORE_LAST_CHECK).and_then(Value::as_u64),
                skipped_version: stored(updates::STORE_SKIPPED)
                    .and_then(Value::as_str)
                    .map(str::to_string),
            };
            if let Some(from) = &updated_from {
                log::info!("updated from {from} to {}", app.package_info().version);
                store.delete(updates::STORE_INSTALLED_FROM);
                if let Err(error) = store.save() {
                    log::warn!("cannot save config.json: {error}");
                }
            }
            // The first launch after an update always shows the app, even
            // when the restart carried --hidden or start_hidden is on.
            let hidden = updated_from.is_none()
                && (std::env::args().any(|arg| arg == HIDDEN_ARG) || config.start_hidden);
            log::info!(
                "Wardrobe {} starting: sidecar {} ({}), data {}, config {}",
                app.package_info().version,
                layout.mode(),
                layout.script().display(),
                config.effective_data_dir(&dirs).display(),
                dirs.store_file().display()
            );

            let logs = LogBuffer::new(
                sidecar::LOG_CAPACITY,
                Some(dirs.server_log()),
                sidecar::LOG_ROTATE_BYTES,
            );
            if let Some(warning) = &log_warning {
                // Also in the control panel's log, where it gets noticed.
                logs.app(warning);
            }
            let manager = SidecarManager::new(
                command_factory(&handle, &layout),
                app.package_info().version.to_string(),
                logs,
                Timing::default(),
            );
            let (secret_store, secrets_persistent) = secret_store(&identifier);
            app.manage(AppState {
                sidecar: manager.clone(),
                dirs,
                layout,
                secrets: secret_store,
                secrets_persistent,
                default_port,
                config: Mutex::new(config),
                lifecycle: Mutex::new(()),
                remote: Mutex::new(()),
                auto_open_wardrobe: AtomicBool::new(!hidden),
            });
            let tray = windows::build_tray(&handle)?;
            app.manage(tray);

            // A build without update endpoints (the testing build) never
            // checks on its own: it must not update to the release.
            let auto_check = updates::auto_check_enabled(
                std::env::var(updates::AUTO_CHECK_ENV).ok().as_deref(),
                !cfg!(debug_assertions) && updates::endpoints_configured(app.config()),
            );
            let mut update_core = UpdateCore::new(
                app.package_info().version.to_string(),
                update_persisted,
                auto_check,
            );
            // A relaunch on the same version (the installer failed after the
            // app exited) still opens the windows, but is not "updated from".
            let running = app.package_info().version.to_string();
            update_core.set_updated_from(updated_from.filter(|from| *from != running));
            let persist_handle = handle.clone();
            let update_manager = UpdateManager::new(
                update_core,
                Box::new(PluginBackend::new(handle.clone())),
                Box::new(move |persisted: &Persisted| persist_updates(&persist_handle, persisted)),
            );
            let update_handle = handle.clone();
            update_manager.set_listener(Arc::new(move |status: &UpdateStatus| {
                on_update_status(&update_handle, status)
            }));
            app.manage(update_manager);
            let product = app.package_info().name.clone();
            std::thread::spawn(move || {
                for removed in updates::remove_stale_installers(&std::env::temp_dir(), &product) {
                    log::info!("removed the update installer folder {}", removed.display());
                }
            });
            if auto_check {
                spawn_update_scheduler(handle.clone());
            } else {
                log::info!(
                    "automatic update checks are off in this build ({}=on turns them on)",
                    updates::AUTO_CHECK_ENV
                );
            }
            let listener_handle = handle.clone();
            manager.set_listener(Arc::new(move |state: &ServerState| {
                on_server_state(&listener_handle, state)
            }));

            if !hidden && !app.state::<AppState>().has_provider_key() {
                // First launch: no key yet, so the control panel comes first.
                windows::open_control(&handle).map_err(Box::<dyn std::error::Error>::from)?;
            }
            std::thread::spawn(move || {
                start_sidecar(&handle);
                reconcile_remote_access(&handle);
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::server_state,
            commands::server_restart,
            commands::server_logs,
            commands::open_wardrobe,
            commands::open_in_browser,
            commands::get_config,
            commands::set_config,
            commands::autostart_get,
            commands::autostart_set,
            commands::secret_status,
            commands::secret_set,
            commands::secret_delete,
            commands::app_info,
            commands::server_health,
            commands::data_import,
            commands::cache_status,
            commands::cache_clear_models,
            commands::pick_directory,
            commands::reveal_location,
            commands::open_help,
            commands::update_state,
            commands::update_check,
            commands::update_install,
            commands::update_skip,
            commands::tailscale_status,
            commands::tailscale_enable,
            commands::tailscale_disable,
            commands::tailscale_url,
            commands::tailscale_health,
        ])
        .build(tauri::generate_context!())
        .expect("error while building the Wardrobe desktop app");

    app.run(|app, event| match event {
        // Closing the last window keeps the app (and the server) in the tray.
        RunEvent::ExitRequested {
            code: None, api, ..
        } => api.prevent_exit(),
        // Any real exit (tray Quit, Cmd+Q, logout): stop the server and wait for it.
        RunEvent::Exit => {
            if let Some(state) = app.try_state::<AppState>() {
                state.sidecar.stop();
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => windows::focus_existing(app),
        _ => {}
    });
}

fn dunce_canonicalize_create(path: PathBuf) -> PathBuf {
    let _ = std::fs::create_dir_all(&path);
    dunce_canonicalize(path)
}
