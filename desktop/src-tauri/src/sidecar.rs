//! The Node sidecar: builds the server command line and environment, spawns
//! it, waits for readiness, keeps a log ring buffer plus a rotating
//! `server.log`, adopts an already running Wardrobe server on the port,
//! restarts and stops it.
//!
//! Nothing here depends on Tauri, so the whole lifecycle is covered by Rust
//! tests that run the real `scripts/server.mjs` with `node` from PATH.

use std::collections::{BTreeMap, VecDeque};
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::config::DesktopConfig;

pub const READY_LINE: &str = "READY";
pub const LOG_CAPACITY: usize = 500;
pub const LOG_ROTATE_BYTES: u64 = 5 * 1024 * 1024;
/// While `server.log` cannot be rotated, how often to try again.
pub const LOG_RETRY_INTERVAL: Duration = Duration::from_secs(30);
/// Lines attached to a `Failed` state.
pub const FAILED_TAIL_LINES: usize = 40;
pub const LOOPBACK_HOST: &str = "127.0.0.1";

/// Inherited variable prefixes the sidecar never sees: everything the server
/// reads as configuration (provider settings, keys, base URLs, Drive values,
/// Cloudflare R2 values, its own `WARDROBE_*` locations and references). In the desktop app the
/// server is configured only by the control panel and the keychain, so a
/// value from the user's environment (on Windows, also `HKCU\Environment`,
/// which Explorer hands to every app) can neither stand in for a key the panel
/// shows as "Not set" nor redirect a stored key to another host
/// (`OPENAI_API_BASE_URL`). Overrides from the panel are applied after this
/// filter, so every non-secret value can still be set there.
pub const STRIPPED_ENV_PREFIXES: [&str; 7] = [
    "OPENAI_",
    "OPENROUTER_",
    "GEMINI_",
    "MINIMAX_",
    "GOOGLE_DRIVE_",
    "CLOUDFLARE_R2_",
    "WARDROBE_",
];

/// Inherited variables stripped by exact name, besides `SHELL_OWNED_KEYS`,
/// the secret names and `DRIVE_ENV_KEYS` (mostly also covered by the
/// prefixes; listed for the names that are not). `NODE_ENV=development` would
/// expose error details in API responses; `NODE_PATH` changes module lookup.
pub const STRIPPED_ENV_NAMES: [&str; 3] = ["GEMINI_API_KEY", "NODE_ENV", "NODE_PATH"];

fn starts_with_key(key: &str, prefix: &str) -> bool {
    if cfg!(windows) {
        // Byte comparison: slicing `key` as a `&str` could panic on a non-ASCII name.
        key.as_bytes()
            .get(..prefix.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(prefix.as_bytes()))
    } else {
        key.starts_with(prefix)
    }
}

/// True when an inherited variable must not reach the sidecar (see
/// `STRIPPED_ENV_PREFIXES`). Names compare case-insensitively on Windows.
pub fn is_stripped_env_key(key: &str) -> bool {
    use crate::config::{DRIVE_ENV_KEYS, R2_ENV_KEYS, SHELL_OWNED_KEYS};
    SHELL_OWNED_KEYS
        .iter()
        .chain(crate::secrets::SECRET_NAMES.iter())
        .chain(DRIVE_ENV_KEYS.iter())
        .chain(R2_ENV_KEYS.iter())
        .chain(STRIPPED_ENV_NAMES.iter())
        .any(|name| same_key(name, key))
        || STRIPPED_ENV_PREFIXES
            .iter()
            .any(|prefix| starts_with_key(key, prefix))
}

#[derive(Debug, Clone, Copy)]
pub struct Timing {
    pub ready_timeout: Duration,
    pub stop_timeout: Duration,
    /// Readiness and exit polling interval (`/api/health` every 250 ms).
    pub poll: Duration,
    /// Health polling interval for an adopted server.
    pub adopted_poll: Duration,
    /// How long `start()` waits for a server that answers its health check
    /// with "shutting down" (the previous app instance's server, still
    /// draining after the app was killed) to release the port. A bit longer
    /// than the server's own 10 s shutdown timeout.
    pub previous_shutdown_wait: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            ready_timeout: Duration::from_secs(30),
            stop_timeout: Duration::from_secs(10),
            poll: Duration::from_millis(250),
            adopted_poll: Duration::from_secs(2),
            previous_shutdown_wait: Duration::from_secs(12),
        }
    }
}

/// What the control panel and the tray show. Serialized as
/// `{ "state": "running", "port": 5173, ... }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ServerState {
    Stopped,
    Starting {
        port: u16,
    },
    Running {
        port: u16,
        url: String,
        /// `None` for an adopted server we did not start.
        pid: Option<u32>,
        version: String,
        managed: bool,
        data_dir: String,
        cache_dir: String,
        /// True when another Wardrobe server of the same version already
        /// listened on the port and the app uses it instead of its own.
        adopted: bool,
    },
    Failed {
        port: u16,
        reason: String,
        last_lines: Vec<String>,
    },
}

impl ServerState {
    pub fn label(&self) -> String {
        match self {
            ServerState::Stopped => "Stopped".into(),
            ServerState::Starting { .. } => "Starting…".into(),
            ServerState::Running {
                port,
                adopted: false,
                ..
            } => format!("Running on port {port}"),
            ServerState::Running {
                port,
                adopted: true,
                ..
            } => format!("Running on port {port} (external server)"),
            ServerState::Failed { .. } => "Failed".into(),
        }
    }

    pub fn is_running(&self) -> bool {
        matches!(self, ServerState::Running { .. })
    }

    pub fn running_port(&self) -> Option<u16> {
        match self {
            ServerState::Running { port, .. } => Some(*port),
            _ => None,
        }
    }
}

/// `GET /api/health` (Feature 01, `managed` from Feature 02).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Health {
    pub ok: bool,
    pub version: String,
    pub data_dir: String,
    pub cache_dir: String,
    pub managed: bool,
    pub pid: Option<u32>,
    pub uptime: Option<u64>,
}

// ---------------------------------------------------------------------------
// Command line and environment
// ---------------------------------------------------------------------------

/// Where the server script, its root and the built web app live.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerLayout {
    /// Release builds: the packaged sidecar Node runs `<resources>/server/server.cjs`.
    Bundled { resource_dir: PathBuf },
    /// Debug builds (`tauri dev`): `node` from PATH runs the repo's `scripts/server.mjs`.
    Dev { repo_root: PathBuf },
}

impl ServerLayout {
    pub fn script(&self) -> PathBuf {
        match self {
            ServerLayout::Bundled { resource_dir } => {
                resource_dir.join("server").join("server.cjs")
            }
            ServerLayout::Dev { repo_root } => repo_root.join("scripts").join("server.mjs"),
        }
    }
    pub fn root(&self) -> PathBuf {
        match self {
            ServerLayout::Bundled { resource_dir } => resource_dir.join("server"),
            ServerLayout::Dev { repo_root } => repo_root.clone(),
        }
    }
    pub fn dist(&self) -> PathBuf {
        match self {
            ServerLayout::Bundled { resource_dir } => resource_dir.join("web"),
            ServerLayout::Dev { repo_root } => repo_root.join("dist"),
        }
    }
    pub fn mode(&self) -> &'static str {
        match self {
            ServerLayout::Bundled { .. } => "bundled",
            ServerLayout::Dev { .. } => "dev",
        }
    }
    /// A human-readable problem when the files the server needs are missing.
    pub fn check(&self) -> Result<(), String> {
        let script = self.script();
        if !script.is_file() {
            return Err(match self {
                ServerLayout::Bundled { .. } => format!(
                    "The server bundle is missing ({}). Reinstall Wardrobe.",
                    script.display()
                ),
                ServerLayout::Dev { .. } => format!("{} not found.", script.display()),
            });
        }
        let index = self.dist().join("index.html");
        if !index.is_file() {
            return Err(match self {
                ServerLayout::Bundled { .. } => format!(
                    "The web app is missing ({}). Reinstall Wardrobe.",
                    index.display()
                ),
                ServerLayout::Dev { .. } => format!(
                    "{} not found. Run `npm run build` at the repo root once.",
                    index.display()
                ),
            });
        }
        Ok(())
    }
}

/// Everything needed to start the server once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchSpec {
    pub port: u16,
    pub args: Vec<OsString>,
    /// The complete environment (the command is spawned with `env_clear`).
    pub env: BTreeMap<String, String>,
    pub cwd: PathBuf,
}

pub struct LaunchInputs<'a> {
    pub layout: &'a ServerLayout,
    pub config: &'a DesktopConfig,
    pub data_dir: &'a Path,
    pub cache_dir: &'a Path,
    pub cwd: &'a Path,
    pub inherited_env: Vec<(String, String)>,
    pub secrets: Vec<(String, String)>,
}

pub fn build_args(
    layout: &ServerLayout,
    port: u16,
    data_dir: &Path,
    cache_dir: &Path,
    allowed_hosts: &[String],
) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![
        layout.script().into_os_string(),
        "--port".into(),
        port.to_string().into(),
        "--host".into(),
        LOOPBACK_HOST.into(),
        "--root".into(),
        layout.root().into_os_string(),
        "--dist".into(),
        layout.dist().into_os_string(),
        "--data-dir".into(),
        data_dir.as_os_str().to_owned(),
        "--cache-dir".into(),
        cache_dir.as_os_str().to_owned(),
        // stdin is a pipe the shell closes to stop the server gracefully.
        "--watch-stdin".into(),
        "on".into(),
    ];
    if !allowed_hosts.is_empty() {
        args.push("--allowed-hosts".into());
        args.push(allowed_hosts.join(",").into());
    }
    args
}

fn same_key(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

/// Sets `key`, replacing any existing entry with the same name (case-insensitive on Windows).
fn put(env: &mut BTreeMap<String, String>, key: &str, value: &str) {
    env.retain(|existing, _| !same_key(existing, key));
    env.insert(key.to_string(), value.to_string());
}

/// The sidecar environment: the inherited environment without the variables
/// `is_stripped_env_key` rejects, then `WARDROBE_MANAGED_CONFIG=1`, the non-secret
/// overrides in order, the Google Drive values from the panel (when any Drive
/// value is configured), the Cloudflare R2 values (when any R2 value or the
/// R2 credential pair is stored), `AI_PROVIDER` when configured, and every
/// present secret.
pub fn build_env(
    inherited: Vec<(String, String)>,
    config: &DesktopConfig,
    secrets: &[(String, String)],
) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for (key, value) in inherited {
        if key.is_empty() || is_stripped_env_key(&key) {
            continue;
        }
        put(&mut env, &key, &value);
    }
    put(&mut env, "WARDROBE_MANAGED_CONFIG", "1");
    for entry in &config.overrides {
        put(&mut env, &entry.key, &entry.value);
    }
    let drive_secret = secrets
        .iter()
        .any(|(name, _)| name == "GOOGLE_DRIVE_CLIENT_SECRET");
    for (key, value) in config.drive_env(drive_secret) {
        put(&mut env, &key, &value);
    }
    let r2_credentials = secrets
        .iter()
        .any(|(name, _)| crate::secrets::R2_SECRET_NAMES.contains(&name.as_str()));
    for (key, value) in config.r2_env(r2_credentials) {
        put(&mut env, &key, &value);
    }
    if let Some(provider) = &config.provider {
        put(&mut env, "AI_PROVIDER", provider);
    }
    for (name, value) in secrets {
        put(&mut env, name, value);
    }
    env
}

pub fn build_launch(inputs: LaunchInputs<'_>) -> LaunchSpec {
    let config = inputs.config;
    LaunchSpec {
        port: config.port,
        args: build_args(
            inputs.layout,
            config.port,
            inputs.data_dir,
            inputs.cache_dir,
            // The configured hosts plus the tailnet name while remote access
            // is on (Feature 07).
            &config.effective_allowed_hosts(),
        ),
        env: build_env(inputs.inherited_env, config, &inputs.secrets),
        cwd: inputs.cwd.to_path_buf(),
    }
}

// ---------------------------------------------------------------------------
// One-shot subcommands (`import-data`, `export-data`, `backup-inspect`), run
// through the sidecar Node binary
// ---------------------------------------------------------------------------

/// A one-shot subcommand is killed when it prints nothing (no progress line,
/// no other output) for this long. With `--progress` the CLI prints a line at
/// least every 5 s while it works, so only a hung process gets here.
pub const IMPORT_IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// The ceiling for one subcommand however steadily it reports progress
/// (a very large wardrobe on a slow disk still finishes well within it).
pub const CLI_MAX_DURATION: Duration = Duration::from_secs(6 * 60 * 60);

/// One `{"progress":{…}}` line of `--progress` on stderr.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CliProgress {
    /// `scanning`, `writing`, `extracting`, `verifying` or `placing`.
    pub phase: String,
    pub files: u64,
    pub done_files: u64,
    pub bytes: u64,
    pub done_bytes: u64,
}

#[derive(Deserialize)]
struct ProgressLine {
    progress: CliProgress,
}

/// `Some` when `line` is a `{"progress":{…}}` line.
pub fn parse_progress_line(line: &str) -> Option<CliProgress> {
    let line = line.trim();
    if !line.starts_with('{') {
        return None;
    }
    serde_json::from_str::<ProgressLine>(line)
        .ok()
        .map(|line| line.progress)
}

/// Splits stderr into its progress lines and the rest (the error line, or
/// free text), so a progress line is never mistaken for an error.
pub fn split_progress(stderr: &str) -> (Vec<CliProgress>, String) {
    let mut progress = Vec::new();
    let mut rest = String::new();
    for line in stderr.lines() {
        match parse_progress_line(line) {
            Some(entry) => progress.push(entry),
            None => {
                rest.push_str(line);
                rest.push('\n');
            }
        }
    }
    (progress, rest)
}

/// How a subcommand is run by [`run_cli`].
pub struct CliOptions<'a> {
    /// Written to stdin followed by a newline, then stdin is closed (the
    /// passphrase for `--passphrase-stdin`). `None`: stdin is the null device.
    pub stdin_line: Option<&'a str>,
    pub cwd: Option<&'a Path>,
    /// Killed after this long without any output line.
    pub idle_timeout: Duration,
    /// Killed after this long in any case.
    pub max_duration: Duration,
    /// Called on the calling thread for every progress line.
    pub on_progress: Option<&'a dyn Fn(&CliProgress)>,
}

/// How a subcommand ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CliEnd {
    /// It exited by itself (`None`: killed by a signal).
    Exited(Option<i32>),
    /// Killed after `idle_timeout` without output.
    Idle,
    /// Killed after `max_duration`.
    TooLong,
}

/// The end and output of a subcommand. `stderr` holds every line except the
/// progress lines, which went to `on_progress`.
#[derive(Debug, Clone)]
pub struct CliRun {
    pub end: CliEnd,
    pub stdout: String,
    pub stderr: String,
}

/// At most this much of stdout and of the non-progress stderr is kept.
const CLI_OUTPUT_LIMIT: usize = 4 * 1024 * 1024;

fn push_limited(text: &mut String, line: &str) {
    if text.len() + line.len() <= CLI_OUTPUT_LIMIT {
        text.push_str(line);
    }
}

/// Runs `command` (a base command for the Node binary) with `args` and the
/// complete environment `env`, and waits for it. Stdout is collected; stderr
/// is read line by line, progress lines go to `on_progress` and the rest is
/// collected. Any output line counts as activity for `idle_timeout`.
/// `Err` only when the process could not be started or waited for.
pub fn run_cli(
    mut command: Command,
    args: Vec<OsString>,
    env: &BTreeMap<String, String>,
    options: CliOptions<'_>,
) -> Result<CliRun, String> {
    command
        .args(args)
        .env_clear()
        .envs(env)
        .stdin(if options.stdin_line.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cwd) = options.cwd {
        command.current_dir(cwd);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    if let (Some(line), Some(mut stdin)) = (options.stdin_line, child.stdin.take()) {
        // A thread, so a child that never reads stdin cannot block us; the
        // pipe closes when `stdin` is dropped at the end of the thread.
        let mut bytes = Vec::with_capacity(line.len() + 1);
        bytes.extend_from_slice(line.as_bytes());
        bytes.push(b'\n');
        thread::spawn(move || {
            let _ = stdin.write_all(&bytes);
            bytes.fill(0);
        });
    }
    let started = Instant::now();
    let activity = Arc::new(AtomicU64::new(0));
    let touch = {
        let activity = activity.clone();
        move || {
            let now = started.elapsed().as_millis() as u64;
            activity.store(now, Ordering::SeqCst);
        }
    };
    let stdout_pipe = child.stdout.take();
    let stdout_touch = touch.clone();
    let stdout_reader = thread::spawn(move || {
        let mut text = String::new();
        if let Some(pipe) = stdout_pipe {
            let mut reader = BufReader::new(pipe);
            let mut line = Vec::new();
            while matches!(reader.read_until(b'\n', &mut line), Ok(n) if n > 0) {
                stdout_touch();
                push_limited(&mut text, &String::from_utf8_lossy(&line));
                line.clear();
            }
        }
        text
    });
    let (progress_tx, progress_rx) = mpsc::channel::<CliProgress>();
    let stderr_pipe = child.stderr.take();
    let stderr_reader = thread::spawn(move || {
        let mut text = String::new();
        if let Some(pipe) = stderr_pipe {
            let mut reader = BufReader::new(pipe);
            let mut line = Vec::new();
            while matches!(reader.read_until(b'\n', &mut line), Ok(n) if n > 0) {
                touch();
                let decoded = String::from_utf8_lossy(&line);
                match parse_progress_line(&decoded) {
                    Some(progress) => {
                        let _ = progress_tx.send(progress);
                    }
                    None => push_limited(&mut text, &decoded),
                }
                line.clear();
            }
        }
        text
    });
    let report = |progress: &CliProgress| {
        if let Some(on_progress) = options.on_progress {
            on_progress(progress);
        }
    };
    let end = loop {
        match progress_rx.recv_timeout(Duration::from_millis(100)) {
            Ok(progress) => report(&progress),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            // The stderr reader is done: wait without spinning.
            Err(mpsc::RecvTimeoutError::Disconnected) => thread::sleep(Duration::from_millis(50)),
        }
        match child.try_wait() {
            Ok(Some(status)) => break CliEnd::Exited(status.code()),
            Ok(None) => {}
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error.to_string());
            }
        }
        let elapsed = started.elapsed();
        let quiet = elapsed.saturating_sub(Duration::from_millis(activity.load(Ordering::SeqCst)));
        let timed_out = if elapsed >= options.max_duration {
            Some(CliEnd::TooLong)
        } else if quiet >= options.idle_timeout {
            Some(CliEnd::Idle)
        } else {
            None
        };
        if let Some(end) = timed_out {
            let _ = child.kill();
            let _ = child.wait();
            break end;
        }
    };
    let stdout = stdout_reader.join().unwrap_or_default();
    let stderr = stderr_reader.join().unwrap_or_default();
    for progress in progress_rx.try_iter() {
        report(&progress);
    }
    Ok(CliRun {
        end,
        stdout,
        stderr,
    })
}

fn minutes(duration: Duration) -> String {
    let minutes = duration.as_secs() / 60;
    match minutes {
        0 => format!("{} seconds", duration.as_secs()),
        1 => "1 minute".into(),
        m if m % 60 == 0 && m >= 120 => format!("{} hours", m / 60),
        m => format!("{m} minutes"),
    }
}

/// Why a run that did not exit by itself was stopped, for `what` ("The import").
fn stopped_message(what: &str, end: CliEnd, options_idle: Duration) -> String {
    match end {
        CliEnd::Idle => format!(
            "{what} reported no progress for {} and was stopped.",
            minutes(options_idle)
        ),
        CliEnd::TooLong => format!(
            "{what} did not finish within {} and was stopped.",
            minutes(CLI_MAX_DURATION)
        ),
        CliEnd::Exited(_) => format!("{what} stopped unexpectedly."),
    }
}

/// Human-readable size for messages built here (the panel formats its own).
pub fn format_size(bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    let units = ["KB", "MB", "GB", "TB"];
    let mut size = bytes as f64 / 1024.0;
    let mut unit = 0;
    while size >= 1024.0 && unit < units.len() - 1 {
        size /= 1024.0;
        unit += 1;
    }
    format!("{size:.1} {}", units[unit])
}

/// English text for the local backup error codes (the CLI's own messages
/// are Italian, like the web UI's). `None` for codes the caller keeps as is.
pub fn backup_error_message(code: &str) -> Option<&'static str> {
    Some(match code {
        "invalid_request" => "The request was not valid.",
        "backup_invalid" => "This file is not a valid Wardrobe backup, or it is damaged.",
        "backup_unsupported" => "This backup was made by a newer version of Wardrobe or uses a format this version does not support.",
        "backup_too_large" => "The backup holds too many files (at most 50,000).",
        "backup_unportable_path" => "Some files in the wardrobe have names that cannot be copied to every system. Rename them and export again.",
        "archive_invalid" => "The wardrobe in the data directory is not valid. Fix the problems listed below, then export again.",
        "settings_invalid" => "Some settings are not valid.",
        "passphrase_required" => "Enter the passphrase for the keys and tokens.",
        "passphrase_invalid" => "Wrong passphrase.",
        "passphrase_weak" => "The passphrase must be 12 to 1024 characters long.",
        "archive_changed" => "The wardrobe changed during the operation. Try again.",
        "archive_maintenance" => "The wardrobe is busy (a restore or a sync is running). Try again in a moment.",
        "insufficient_space" => "There is not enough free disk space.",
        "target_exists" => "The destination already exists.",
        "managed_by_desktop" => "This operation is not available in the desktop app.",
        "recovery_required" => "A previous operation on the wardrobe did not finish. Restart Wardrobe to complete the recovery.",
        "cancelled" => "The operation was cancelled.",
        "internal_error" => "Internal error during the local backup.",
        _ => return None,
    })
}

/// English text for the `reason` of an `invalid_request`.
fn invalid_request_message(reason: &str) -> Option<&'static str> {
    Some(match reason {
        "destination_not_zip" => "The backup file name must end in .zip.",
        "destination_folder_missing" => "The destination folder does not exist.",
        "destination_inside_data_dir" => "Choose a location outside the data directory.",
        "destination_not_a_file" => "The destination is a folder, not a file.",
        "source_missing" => "The backup file was not found.",
        "source_invalid" => "This is not a backup file.",
        "invalid_settings_groups" => "Unknown settings group.",
        _ => return None,
    })
}

/// The last `{"error":{…}}` line of a subcommand's stderr: its code, its
/// message (English when `translate` knows the code) and the details as
/// display lines (`errors`, `paths`, `invalid`, disk space). Lenient: a
/// field of an unexpected shape is skipped, never a reason to lose the error.
struct CliError {
    code: String,
    message: String,
    errors: Vec<String>,
}

fn parse_cli_error(stderr: &str, translate: &dyn Fn(&str) -> bool) -> Option<CliError> {
    let error = stderr.lines().rev().find_map(|line| {
        let value: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
        match value.get("error") {
            Some(error @ serde_json::Value::Object(_)) => Some(error.clone()),
            _ => None,
        }
    })?;
    let text = |key: &str| error.get(key).and_then(|v| v.as_str()).map(str::to_string);
    let code = text("code").unwrap_or_default();
    let mut message = text("message").unwrap_or_default();
    if translate(&code) {
        let specific = (code == "invalid_request")
            .then(|| text("reason"))
            .flatten()
            .and_then(|reason| invalid_request_message(&reason));
        if let Some(english) = specific.or_else(|| backup_error_message(&code)) {
            message = english.to_string();
        }
    }
    let mut errors: Vec<String> = Vec::new();
    if let Some(list) = error.get("errors").and_then(|v| v.as_array()) {
        errors.extend(list.iter().filter_map(|v| v.as_str()).map(str::to_string));
    }
    if let Some(list) = error.get("paths").and_then(|v| v.as_array()) {
        errors.extend(list.iter().filter_map(|entry| {
            let path = entry.get("path")?.as_str()?;
            Some(match entry.get("reason").and_then(|r| r.as_str()) {
                Some(reason) => format!("{path} ({reason})"),
                None => path.to_string(),
            })
        }));
    }
    if let Some(list) = error.get("invalid").and_then(|v| v.as_array()) {
        errors.extend(list.iter().filter_map(|entry| {
            let key = entry.get("key")?.as_str()?;
            Some(match entry.get("reason").and_then(|r| r.as_str()) {
                Some(reason) => format!("{key}: {reason}"),
                None => key.to_string(),
            })
        }));
    }
    if let (Some(required), Some(available)) = (
        error.get("requiredBytes").and_then(|v| v.as_u64()),
        error.get("availableBytes").and_then(|v| v.as_u64()),
    ) {
        errors.push(format!(
            "Needed {}, {} available.",
            format_size(required),
            format_size(available)
        ));
    }
    Some(CliError {
        code,
        message,
        errors,
    })
}

/// Free text from stderr when there is no JSON error line: the first line
/// as the message, up to 19 more as details.
fn stderr_text(stderr: &str) -> (Option<String>, Vec<String>) {
    let text: Vec<&str> = stderr
        .lines()
        .filter(|l| !l.trim().is_empty())
        .take(20)
        .collect();
    (
        text.first().map(|line| line.to_string()),
        text.iter().skip(1).map(|l| l.to_string()).collect(),
    )
}

/// Codes `import-data` reports through `DataImportError` with English
/// messages of its own; the other local backup codes are translated.
const DATA_IMPORT_CODES: [&str; 7] = [
    "usage",
    "source_missing",
    "source_invalid",
    "archive_invalid",
    "target_invalid",
    "target_populated",
    "target_busy",
];

/// The result of `import-data`, as the control panel shows it. Serialized as
/// `{ "status": "imported" | "targetPopulated" | "failed", ... }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ImportOutcome {
    /// Exit 0: the JSON summary from stdout.
    Imported {
        files: u64,
        bytes: u64,
        warnings: Vec<String>,
        to: String,
        /// Where a previous target was moved (`<to>.before-import-<time>`).
        backup: Option<String>,
    },
    /// Exit 3: the target already holds a wardrobe; the panel offers Replace.
    TargetPopulated { to: String, message: String },
    /// Any other exit: the error from stderr (`archive_invalid` carries `errors`).
    Failed {
        exit_code: Option<i32>,
        code: String,
        message: String,
        errors: Vec<String>,
    },
}

/// True when `path` names a `.zip` file (by extension, any case).
pub fn is_zip_path(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.to_string_lossy().eq_ignore_ascii_case("zip"))
}

/// `import-data --from <dir|zip> --to <dataDir> [--replace] --progress`, plus
/// `--settings skip` for a backup zip: the desktop app never writes `.env`;
/// it applies a backup's settings itself (`backup::apply_settings`).
pub fn import_data_args(
    layout: &ServerLayout,
    from: &Path,
    to: &Path,
    replace: bool,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![
        layout.script().into_os_string(),
        "import-data".into(),
        "--from".into(),
        from.as_os_str().to_owned(),
        "--to".into(),
        to.as_os_str().to_owned(),
    ];
    if replace {
        args.push("--replace".into());
    }
    if is_zip_path(from) {
        args.push("--settings".into());
        args.push("skip".into());
    }
    args.push("--progress".into());
    args
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ImportSummary {
    files: u64,
    bytes: u64,
    warnings: Vec<String>,
    to: String,
    backup: Option<String>,
}

/// Turns the exit code and output of `import-data` into an outcome. Progress
/// lines on stderr are ignored; the local backup error codes get English
/// messages (`backup_error_message`).
pub fn parse_import_output(
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
    to: &Path,
) -> ImportOutcome {
    let (_, stderr) = split_progress(stderr);
    let stderr = stderr.as_str();
    let error = parse_cli_error(stderr, &|code| !DATA_IMPORT_CODES.contains(&code));
    if exit_code == Some(0) {
        if let Some(summary) = stdout
            .lines()
            .rev()
            .find_map(|line| serde_json::from_str::<ImportSummary>(line.trim()).ok())
        {
            return ImportOutcome::Imported {
                files: summary.files,
                bytes: summary.bytes,
                warnings: summary.warnings,
                to: if summary.to.is_empty() {
                    to.display().to_string()
                } else {
                    summary.to
                },
                backup: summary.backup,
            };
        }
        return ImportOutcome::Failed {
            exit_code,
            code: "import_failed".into(),
            message: "The import finished but printed no summary.".into(),
            errors: Vec::new(),
        };
    }
    if exit_code == Some(3) {
        return ImportOutcome::TargetPopulated {
            to: to.display().to_string(),
            message: error
                .map(|e| e.message)
                .unwrap_or_else(|| "The data directory already holds a wardrobe.".into()),
        };
    }
    match error {
        Some(error) => ImportOutcome::Failed {
            exit_code,
            code: if error.code.is_empty() {
                "import_failed".into()
            } else {
                error.code
            },
            message: error.message,
            errors: error.errors,
        },
        None => {
            let text: Vec<&str> = stderr
                .lines()
                .filter(|l| !l.trim().is_empty())
                .take(20)
                .collect();
            ImportOutcome::Failed {
                exit_code,
                code: if exit_code == Some(2) {
                    "usage".into()
                } else {
                    "import_failed".into()
                },
                message: text
                    .first()
                    .map(|line| line.to_string())
                    .unwrap_or_else(|| "The import failed without a message.".into()),
                errors: text.iter().skip(1).map(|l| l.to_string()).collect(),
            }
        }
    }
}

/// Runs `import-data` with `command` (a base command for the Node binary) and
/// waits for it. `timeout` is the idle timeout: the process is killed when it
/// prints nothing for that long (it runs with `--progress`, which prints a
/// line at least every 5 s), and in any case after `CLI_MAX_DURATION`. The
/// server must be stopped first: the subcommand renames directories.
pub fn run_import_data(
    command: Command,
    layout: &ServerLayout,
    from: &Path,
    to: &Path,
    replace: bool,
    env: &BTreeMap<String, String>,
    timeout: Duration,
) -> ImportOutcome {
    run_import_data_with_progress(command, layout, from, to, replace, env, timeout, None)
}

/// [`run_import_data`] with a callback for the progress lines.
#[allow(clippy::too_many_arguments)]
pub fn run_import_data_with_progress(
    command: Command,
    layout: &ServerLayout,
    from: &Path,
    to: &Path,
    replace: bool,
    env: &BTreeMap<String, String>,
    idle_timeout: Duration,
    on_progress: Option<&dyn Fn(&CliProgress)>,
) -> ImportOutcome {
    let failed = |message: String| ImportOutcome::Failed {
        exit_code: None,
        code: "import_failed".into(),
        message,
        errors: Vec::new(),
    };
    let run = run_cli(
        command,
        import_data_args(layout, from, to, replace),
        env,
        CliOptions {
            stdin_line: None,
            cwd: to.parent(),
            idle_timeout,
            max_duration: CLI_MAX_DURATION,
            on_progress,
        },
    );
    match run {
        Err(error) => failed(format!("Could not run the import: {error}")),
        Ok(CliRun {
            end: CliEnd::Exited(code),
            stdout,
            stderr,
        }) => parse_import_output(code, &stdout, &stderr, to),
        Ok(run) => failed(stopped_message("The import", run.end, idle_timeout)),
    }
}

// ---------------------------------------------------------------------------
// `export-data` and `backup-inspect` (local backup, Features 02 and 03)
// ---------------------------------------------------------------------------

/// `export-data --to <file> --data-dir <dir> --source desktop --force
/// --progress [--settings] [--secrets --passphrase-stdin]`. `--force`: the
/// native Save dialog already confirmed overwriting. `--secrets` implies
/// `--settings`; the passphrase goes to stdin, never into the arguments.
pub fn export_data_args(
    layout: &ServerLayout,
    to: &Path,
    data_dir: &Path,
    settings: bool,
    secrets: bool,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![
        layout.script().into_os_string(),
        "export-data".into(),
        "--to".into(),
        to.as_os_str().to_owned(),
        "--data-dir".into(),
        data_dir.as_os_str().to_owned(),
        "--source".into(),
        "desktop".into(),
        "--force".into(),
        "--progress".into(),
    ];
    if settings || secrets {
        args.push("--settings".into());
    }
    if secrets {
        args.push("--secrets".into());
        args.push("--passphrase-stdin".into());
    }
    args
}

/// `backup-inspect --from <zip> [--passphrase-stdin] [--settings-out <file>]`.
/// `--settings-out` needs `WARDROBE_MANAGED_CONFIG=1` (set by `build_env`).
pub fn backup_inspect_args(
    layout: &ServerLayout,
    from: &Path,
    passphrase_stdin: bool,
    settings_out: Option<&Path>,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![
        layout.script().into_os_string(),
        "backup-inspect".into(),
        "--from".into(),
        from.as_os_str().to_owned(),
    ];
    if passphrase_stdin {
        args.push("--passphrase-stdin".into());
    }
    if let Some(file) = settings_out {
        args.push("--settings-out".into());
        args.push(file.as_os_str().to_owned());
    }
    args
}

/// The setting names an export included: never values.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ExportedSettings {
    pub config: Vec<String>,
    pub secrets: Vec<String>,
}

/// The result of `export-data`. Serialized as `{ "status": "exported" |
/// "failed", ... }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ExportOutcome {
    Exported {
        to: String,
        backup_id: String,
        /// Files and bytes of the wardrobe in the backup.
        files: u64,
        bytes: u64,
        /// Size of the zip file.
        zip_bytes: u64,
        settings: Option<ExportedSettings>,
        warnings: Vec<String>,
    },
    /// The error from stderr; `archive_invalid` and `backup_unportable_path`
    /// carry the list in `errors`.
    Failed {
        exit_code: Option<i32>,
        code: String,
        message: String,
        errors: Vec<String>,
    },
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct ExportSummary {
    ok: bool,
    to: String,
    backup_id: String,
    files: u64,
    bytes: u64,
    zip_bytes: u64,
    settings: Option<ExportedSettings>,
    warnings: Vec<String>,
}

/// Turns the exit code and output of `export-data` into an outcome.
pub fn parse_export_output(
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
    to: &Path,
) -> ExportOutcome {
    let (_, stderr) = split_progress(stderr);
    if exit_code == Some(0) {
        if let Some(summary) = stdout.lines().rev().find_map(|line| {
            serde_json::from_str::<ExportSummary>(line.trim())
                .ok()
                .filter(|summary| summary.ok)
        }) {
            return ExportOutcome::Exported {
                to: if summary.to.is_empty() {
                    to.display().to_string()
                } else {
                    summary.to
                },
                backup_id: summary.backup_id,
                files: summary.files,
                bytes: summary.bytes,
                zip_bytes: summary.zip_bytes,
                settings: summary.settings,
                warnings: summary.warnings,
            };
        }
        return ExportOutcome::Failed {
            exit_code,
            code: "export_failed".into(),
            message: "The export finished but printed no summary.".into(),
            errors: Vec::new(),
        };
    }
    match parse_cli_error(&stderr, &|_| true) {
        Some(error) => ExportOutcome::Failed {
            exit_code,
            code: if error.code.is_empty() {
                "export_failed".into()
            } else {
                error.code
            },
            message: error.message,
            errors: error.errors,
        },
        None => {
            let (message, errors) = stderr_text(&stderr);
            ExportOutcome::Failed {
                exit_code,
                code: "export_failed".into(),
                message: message.unwrap_or_else(|| "The export failed without a message.".into()),
                errors,
            }
        }
    }
}

/// Runs `export-data` (the server keeps running). `passphrase`: `Some`
/// exports the keys and tokens encrypted with it (`--secrets`), written to
/// stdin. `env` is `build_env` with the real config and secrets: the CLI reads
/// the settings from it by their variable names.
#[allow(clippy::too_many_arguments)]
pub fn run_export_data(
    command: Command,
    layout: &ServerLayout,
    to: &Path,
    data_dir: &Path,
    settings: bool,
    passphrase: Option<&str>,
    env: &BTreeMap<String, String>,
    idle_timeout: Duration,
    on_progress: Option<&dyn Fn(&CliProgress)>,
) -> ExportOutcome {
    let failed = |message: String| ExportOutcome::Failed {
        exit_code: None,
        code: "export_failed".into(),
        message,
        errors: Vec::new(),
    };
    let run = run_cli(
        command,
        export_data_args(layout, to, data_dir, settings, passphrase.is_some()),
        env,
        CliOptions {
            stdin_line: passphrase,
            cwd: to.parent(),
            idle_timeout,
            max_duration: CLI_MAX_DURATION,
            on_progress,
        },
    );
    match run {
        Err(error) => failed(format!("Could not run the export: {error}")),
        Ok(CliRun {
            end: CliEnd::Exited(code),
            stdout,
            stderr,
        }) => parse_export_output(code, &stdout, &stderr, to),
        Ok(run) => failed(stopped_message("The export", run.end, idle_timeout)),
    }
}

/// `backup` of a `backup-inspect` summary.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InspectedBackup {
    pub backup_id: String,
    pub created_at: String,
    pub app_version: String,
    /// `web`, `desktop` or `cli`.
    pub source: String,
}

/// `archive` of a `backup-inspect` summary.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InspectedArchive {
    pub files: u64,
    pub bytes: u64,
    pub archive_generation: u64,
    /// `test`, `prod`, or `None` without `ai-mode.json`.
    pub ai_mode: Option<String>,
}

/// A configuration value the CLI refused, by key and reason code.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct InvalidSetting {
    pub key: String,
    pub reason: String,
}

/// `settings` of a `backup-inspect` summary: non-secret values and secret
/// names only.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InspectedSettings {
    pub config: BTreeMap<String, String>,
    pub secret_names: Vec<String>,
    /// `not_needed`, `required` or `valid`.
    pub passphrase: String,
    pub invalid: Vec<InvalidSetting>,
}

/// The result of `backup-inspect`. Serialized as `{ "status": "inspected" |
/// "failed", ... }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum InspectOutcome {
    Inspected {
        backup: InspectedBackup,
        archive: InspectedArchive,
        settings: Option<InspectedSettings>,
    },
    Failed {
        exit_code: Option<i32>,
        code: String,
        message: String,
        errors: Vec<String>,
    },
}

#[derive(Deserialize)]
struct InspectSummary {
    ok: bool,
    backup: InspectedBackup,
    archive: InspectedArchive,
    #[serde(default)]
    settings: Option<InspectedSettings>,
}

/// Turns the exit code and output of `backup-inspect` into an outcome.
pub fn parse_inspect_output(exit_code: Option<i32>, stdout: &str, stderr: &str) -> InspectOutcome {
    if exit_code == Some(0) {
        if let Some(summary) = stdout.lines().rev().find_map(|line| {
            serde_json::from_str::<InspectSummary>(line.trim())
                .ok()
                .filter(|summary| summary.ok)
        }) {
            return InspectOutcome::Inspected {
                backup: summary.backup,
                archive: summary.archive,
                settings: summary.settings,
            };
        }
        return InspectOutcome::Failed {
            exit_code,
            code: "inspect_failed".into(),
            message: "Reading the backup finished but printed no summary.".into(),
            errors: Vec::new(),
        };
    }
    let (_, stderr) = split_progress(stderr);
    match parse_cli_error(&stderr, &|_| true) {
        Some(error) => InspectOutcome::Failed {
            exit_code,
            code: if error.code.is_empty() {
                "inspect_failed".into()
            } else {
                error.code
            },
            message: error.message,
            errors: error.errors,
        },
        None => {
            let (message, errors) = stderr_text(&stderr);
            InspectOutcome::Failed {
                exit_code,
                code: "inspect_failed".into(),
                message: message
                    .unwrap_or_else(|| "Reading the backup failed without a message.".into()),
                errors,
            }
        }
    }
}

/// Runs `backup-inspect`. With `settings_out` the passphrase line is always
/// written (empty when `passphrase` is `None`), and the CLI writes the
/// settings, secrets included, to that new file; the caller reads and deletes
/// it (`backup::take_settings_file`).
pub fn run_backup_inspect(
    command: Command,
    layout: &ServerLayout,
    from: &Path,
    passphrase: Option<&str>,
    settings_out: Option<&Path>,
    env: &BTreeMap<String, String>,
    idle_timeout: Duration,
) -> InspectOutcome {
    let stdin_line = match (passphrase, settings_out) {
        (Some(passphrase), _) => Some(passphrase),
        (None, Some(_)) => Some(""),
        (None, None) => None,
    };
    let run = run_cli(
        command,
        backup_inspect_args(layout, from, stdin_line.is_some(), settings_out),
        env,
        CliOptions {
            stdin_line,
            cwd: from.parent(),
            idle_timeout,
            max_duration: CLI_MAX_DURATION,
            on_progress: None,
        },
    );
    let failed = |message: String| InspectOutcome::Failed {
        exit_code: None,
        code: "inspect_failed".into(),
        message,
        errors: Vec::new(),
    };
    match run {
        Err(error) => failed(format!("Could not read the backup: {error}")),
        Ok(CliRun {
            end: CliEnd::Exited(code),
            stdout,
            stderr,
        }) => parse_inspect_output(code, &stdout, &stderr),
        Ok(run) => failed(stopped_message("Reading the backup", run.end, idle_timeout)),
    }
}

// ---------------------------------------------------------------------------
// Port and health probes
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PortStatus {
    Free,
    /// Something accepts connections on the port.
    InUse,
    /// The OS refuses to bind it (reserved range, permissions).
    Unavailable(String),
}

/// Tries to bind the loopback port and releases it at once. A listener on
/// `127.0.0.1` or `[::1]` (where `localhost` may resolve) counts as in use.
pub fn port_status(port: u16) -> PortStatus {
    let timeout = Duration::from_millis(300);
    for addr in [
        SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
        SocketAddr::from((Ipv6Addr::LOCALHOST, port)),
    ] {
        if TcpStream::connect_timeout(&addr, timeout).is_ok() {
            return PortStatus::InUse;
        }
    }
    match TcpListener::bind((Ipv4Addr::LOCALHOST, port)) {
        Ok(listener) => {
            drop(listener);
            PortStatus::Free
        }
        Err(error) if error.kind() == io::ErrorKind::AddrInUse => PortStatus::InUse,
        Err(error) => PortStatus::Unavailable(error.to_string()),
    }
}

/// The raw answer to `GET http://127.0.0.1:<port>/api/health`.
fn fetch_health(port: u16, timeout: Duration) -> Option<Vec<u8>> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout).ok()?;
    stream.set_read_timeout(Some(timeout)).ok()?;
    stream.set_write_timeout(Some(timeout)).ok()?;
    // HTTP/1.0: the server closes the connection and never uses chunked encoding.
    let request = format!("GET /api/health HTTP/1.0\r\nHost: {LOOPBACK_HOST}:{port}\r\nAccept: application/json\r\n\r\n");
    stream.write_all(request.as_bytes()).ok()?;
    let mut response = Vec::new();
    stream.take(1024 * 1024).read_to_end(&mut response).ok()?;
    Some(response)
}

/// A JSON request to the running server on `127.0.0.1:<port>`: the status
/// code and body, or `None` when nothing answers. A request with a body is a
/// `POST` and carries `Origin: http://127.0.0.1:<port>`, which the server's
/// same-origin check compares with the `Host` header.
pub fn local_json_request(
    port: u16,
    path: &str,
    body: Option<&str>,
    timeout: Duration,
) -> Option<(u16, String)> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout.min(Duration::from_secs(3))).ok()?;
    stream.set_read_timeout(Some(timeout)).ok()?;
    stream.set_write_timeout(Some(timeout)).ok()?;
    let host = format!("{LOOPBACK_HOST}:{port}");
    // HTTP/1.0: the server closes the connection and never uses chunked encoding.
    let request = match body {
        Some(body) => format!(
            "POST {path} HTTP/1.0\r\nHost: {host}\r\nOrigin: http://{host}\r\nAccept: application/json\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        ),
        None => format!(
            "GET {path} HTTP/1.0\r\nHost: {host}\r\nAccept: application/json\r\n\r\n"
        ),
    };
    stream.write_all(request.as_bytes()).ok()?;
    let mut response = Vec::new();
    stream.take(1024 * 1024).read_to_end(&mut response).ok()?;
    let (status, body) = split_response(&response)?;
    Some((status.parse().ok()?, body.to_string()))
}

/// `GET http://127.0.0.1:<port>/api/health`, `None` on any failure.
pub fn probe_health(port: u16, timeout: Duration) -> Option<Health> {
    parse_health_response(&fetch_health(port, timeout)?)
}

/// The status code and body of a raw HTTP response.
fn split_response(response: &[u8]) -> Option<(&str, &str)> {
    let text = std::str::from_utf8(response).ok()?;
    let (head, body) = text.split_once("\r\n\r\n")?;
    let status = head.lines().next()?;
    let mut parts = status.split_whitespace();
    if !parts.next()?.starts_with("HTTP/") {
        return None;
    }
    Some((parts.next()?, body))
}

pub fn parse_health_response(response: &[u8]) -> Option<Health> {
    let (status, body) = split_response(response)?;
    if status != "200" {
        return None;
    }
    let health: Health = serde_json::from_str(body.trim()).ok()?;
    health.ok.then_some(health)
}

/// What answers on a port in use, for `start()`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerProbe {
    /// A ready Wardrobe server.
    Ready(Health),
    /// A Wardrobe server draining before it releases the port: `503` with
    /// `{ ok: false, shuttingDown: true, version, pid }`.
    ShuttingDown { pid: Option<u32>, version: String },
    /// No answer, or not one from Wardrobe.
    None,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ShuttingDownBody {
    shutting_down: bool,
    version: String,
    pid: Option<u32>,
}

/// Like `probe_health`, but also recognizes a server that is shutting down.
pub fn probe_server(port: u16, timeout: Duration) -> ServerProbe {
    match fetch_health(port, timeout) {
        Some(response) => parse_server_response(&response),
        None => ServerProbe::None,
    }
}

pub fn parse_server_response(response: &[u8]) -> ServerProbe {
    if let Some(health) = parse_health_response(response) {
        return ServerProbe::Ready(health);
    }
    let Some(("503", body)) = split_response(response) else {
        return ServerProbe::None;
    };
    match serde_json::from_str::<ShuttingDownBody>(body.trim()) {
        Ok(body) if body.shutting_down => ServerProbe::ShuttingDown {
            pid: body.pid,
            version: body.version,
        },
        _ => ServerProbe::None,
    }
}

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LogLine {
    /// UTC, RFC 3339 with seconds.
    pub time: String,
    /// `out`, `err` (server stdout/stderr) or `app` (the shell's own notes).
    pub stream: String,
    pub text: String,
}

impl LogLine {
    pub fn display(&self) -> String {
        format!("{} {} | {}", self.time, self.stream, self.text)
    }
}

struct RotatingFile {
    path: PathBuf,
    max_bytes: u64,
    file: Option<File>,
    size: u64,
    /// When the last rotation (or opening the file) failed. While set, the
    /// next attempt waits [`LOG_RETRY_INTERVAL`]; a successful rotation clears it.
    rotation_blocked_since: Option<Instant>,
    /// One warning per episode: set by the first failure, cleared by the
    /// next successful rotation (or a reopened file under the limit).
    warned: bool,
}

impl RotatingFile {
    fn new(path: PathBuf, max_bytes: u64) -> Self {
        Self {
            path,
            max_bytes,
            file: None,
            size: 0,
            rotation_blocked_since: None,
            warned: false,
        }
    }

    /// Appends `line`; returns a warning for the in-memory log when the file
    /// cannot be rotated or opened (once per episode).
    ///
    /// Never recurses or loops: open, rotate at most once, then write or drop.
    /// While rotation is blocked the file keeps growing up to `2 × max_bytes`
    /// and later lines stay in memory only.
    fn write_line(&mut self, line: &str) -> Option<String> {
        let bytes = line.len() as u64 + 1;
        let mut warning = None;
        if self.file.is_none() {
            if !self.retry_due() {
                return None;
            }
            if let Err(error) = self.open() {
                return self.blocked(format!(
                    "cannot open {}: {error}. Server output is kept in memory only; retrying every {} s",
                    self.path.display(),
                    LOG_RETRY_INTERVAL.as_secs()
                ));
            }
            if !self.over_limit(bytes) {
                // A file that opens and has room is healthy again.
                self.rotation_blocked_since = None;
                self.warned = false;
            }
        }
        if self.over_limit(bytes) && self.retry_due() {
            self.refresh_size();
            if self.over_limit(bytes) {
                warning = self.rotate_or_fallback();
            }
        }
        if self.size + bytes > self.max_bytes.saturating_mul(2) {
            return warning; // rotation is blocked and the file is at its cap
        }
        if let Some(file) = self.file.as_mut() {
            if writeln!(file, "{line}").is_ok() {
                self.size += bytes;
            }
        }
        warning
    }

    fn over_limit(&self, bytes: u64) -> bool {
        self.size > 0 && self.size + bytes > self.max_bytes
    }

    fn retry_due(&self) -> bool {
        self.rotation_blocked_since
            .is_none_or(|since| since.elapsed() >= LOG_RETRY_INTERVAL)
    }

    fn open(&mut self) -> io::Result<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        self.size = file.metadata()?.len();
        self.file = Some(file);
        Ok(())
    }

    fn refresh_size(&mut self) {
        if let Some(Ok(metadata)) = self.file.as_ref().map(File::metadata) {
            self.size = metadata.len();
        }
    }

    /// Closes the file, removes `.1` and renames the file to `.1`.
    fn rotate(&mut self) -> io::Result<()> {
        self.file = None; // close before renaming (Windows)
        let rotated = rotated_path(&self.path);
        match fs::remove_file(&rotated) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
        fs::rename(&self.path, &rotated)
    }

    /// For a file another program holds open without delete sharing: copy it
    /// to `.1` through `.1.tmp`, then empty it in place.
    fn copy_and_truncate(&self) -> io::Result<()> {
        // `write` without `append`: on Windows an append handle lacks
        // FILE_WRITE_DATA, which `set_len` needs.
        let writer = OpenOptions::new().write(true).open(&self.path)?;
        let rotated = rotated_path(&self.path);
        let tmp = rotated_tmp_path(&self.path);
        let copied = (|| {
            let mut reader = File::open(&self.path)?;
            let mut out = File::create(&tmp)?;
            io::copy(&mut reader, &mut out)?;
            drop(out);
            fs::rename(&tmp, &rotated)
        })();
        if let Err(error) = copied {
            let _ = fs::remove_file(&tmp);
            return Err(error);
        }
        writer.set_len(0)
    }

    /// One rotation attempt; the file is reopened (appending) afterwards.
    fn rotate_or_fallback(&mut self) -> Option<String> {
        let rotated = match self.rotate() {
            Ok(()) => Ok(()),
            Err(rename) => self
                .copy_and_truncate()
                .map_err(|copy| format!("rename: {rename}; copy and truncate: {copy}")),
        };
        let reopened = self.open().map_err(|error| format!("reopen: {error}"));
        match rotated.and(reopened) {
            Ok(()) => {
                self.rotation_blocked_since = None;
                self.warned = false;
                None
            }
            Err(reason) => self.blocked(format!(
                "cannot rotate {} ({reason}). Is another program holding it open? \
                 The file may grow to {} MB, then server output is kept in memory only; \
                 retrying every {} s",
                self.path.display(),
                self.max_bytes.saturating_mul(2) / (1024 * 1024),
                LOG_RETRY_INTERVAL.as_secs()
            )),
        }
    }

    fn blocked(&mut self, message: String) -> Option<String> {
        self.rotation_blocked_since = Some(Instant::now());
        if self.warned {
            return None;
        }
        self.warned = true;
        Some(message)
    }
}

/// `server.log` → `server.log.1.tmp`, the copy-and-truncate staging file.
fn rotated_tmp_path(path: &Path) -> PathBuf {
    let mut name = rotated_path(path).into_os_string();
    name.push(".tmp");
    PathBuf::from(name)
}

/// `server.log` → `server.log.1`.
pub fn rotated_path(path: &Path) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();
    name.push(".1");
    path.with_file_name(name)
}

/// The last `capacity` lines in memory, everything appended to a file that
/// rotates once at `max_bytes` (one previous file is kept). When the file
/// cannot be renamed (another program holds it open), it is copied to `.1`
/// and emptied in place; if that fails too, rotation is suspended: the file
/// grows to `2 × max_bytes` at most, a single warning goes to the memory log
/// and to `log`, and rotation is retried every [`LOG_RETRY_INTERVAL`].
pub struct LogBuffer {
    capacity: usize,
    lines: Mutex<VecDeque<LogLine>>,
    file: Mutex<Option<RotatingFile>>,
}

impl LogBuffer {
    pub fn new(capacity: usize, file: Option<PathBuf>, max_bytes: u64) -> Self {
        Self {
            capacity,
            lines: Mutex::new(VecDeque::with_capacity(capacity)),
            file: Mutex::new(file.map(|path| RotatingFile::new(path, max_bytes))),
        }
    }

    pub fn push(&self, stream: &str, text: &str) {
        let line = LogLine {
            time: utc_timestamp(SystemTime::now()),
            stream: stream.to_string(),
            text: text.to_string(),
        };
        // The file lock is released at the end of this statement, so the
        // warning reaches `lines` (and `log`) without holding it.
        let warning = lock(&self.file)
            .as_mut()
            .and_then(|file| file.write_line(&line.display()));
        let mut lines = lock(&self.lines);
        if let Some(text) = warning {
            log::warn!("{text}");
            let warning = LogLine {
                time: line.time.clone(),
                stream: "app".to_string(),
                text,
            };
            self.push_capped(&mut lines, warning);
        }
        self.push_capped(&mut lines, line);
    }

    fn push_capped(&self, lines: &mut VecDeque<LogLine>, line: LogLine) {
        while lines.len() >= self.capacity.max(1) {
            lines.pop_front();
        }
        lines.push_back(line);
    }

    pub fn app(&self, text: &str) {
        self.push("app", text);
    }

    /// The most recent `limit` lines (all of them when `None`), oldest first.
    pub fn lines(&self, limit: Option<usize>) -> Vec<LogLine> {
        let lines = lock(&self.lines);
        let skip = limit.map(|n| lines.len().saturating_sub(n)).unwrap_or(0);
        lines.iter().skip(skip).cloned().collect()
    }

    pub fn tail(&self, limit: usize) -> Vec<String> {
        self.lines(Some(limit))
            .iter()
            .map(|l| format!("{}: {}", l.stream, l.text))
            .collect()
    }
}

/// `YYYY-MM-DDTHH:MM:SSZ` without a date crate.
pub fn utc_timestamp(time: SystemTime) -> String {
    let secs = time
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0) as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

/// Builds the base command for the Node binary (program only; the manager
/// adds arguments, environment and stdio).
pub type CommandFactory = Box<dyn Fn() -> Command + Send + Sync>;
pub type StateListener = Arc<dyn Fn(&ServerState) + Send + Sync>;

struct OwnedChild {
    child: Child,
    readers: Vec<JoinHandle<()>>,
}

impl OwnedChild {
    fn join_readers(&mut self) {
        for reader in self.readers.drain(..) {
            let _ = reader.join();
        }
    }
}

struct Inner {
    state: Mutex<ServerState>,
    child: Mutex<Option<OwnedChild>>,
    /// Bumped by every start and stop; background threads of an older run exit.
    generation: AtomicU64,
    /// Serializes start, stop and restart.
    op: Mutex<()>,
    logs: LogBuffer,
    listener: Mutex<Option<StateListener>>,
    factory: CommandFactory,
    expected_version: String,
    timing: Timing,
}

#[derive(Clone)]
pub struct SidecarManager {
    inner: Arc<Inner>,
}

impl SidecarManager {
    pub fn new(
        factory: CommandFactory,
        expected_version: impl Into<String>,
        logs: LogBuffer,
        timing: Timing,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                state: Mutex::new(ServerState::Stopped),
                child: Mutex::new(None),
                generation: AtomicU64::new(0),
                op: Mutex::new(()),
                logs,
                listener: Mutex::new(None),
                factory,
                expected_version: expected_version.into(),
                timing,
            }),
        }
    }

    /// Called after every state change, from whichever thread made it.
    pub fn set_listener(&self, listener: StateListener) {
        *lock(&self.inner.listener) = Some(listener);
    }

    pub fn state(&self) -> ServerState {
        lock(&self.inner.state).clone()
    }

    pub fn logs(&self) -> &LogBuffer {
        &self.inner.logs
    }

    /// A new base command for the same Node binary the server runs with
    /// (used for one-shot subcommands such as `import-data`).
    pub fn command(&self) -> Command {
        (self.inner.factory)()
    }

    /// The pid of the child this manager owns, if any.
    pub fn child_pid(&self) -> Option<u32> {
        lock(&self.inner.child)
            .as_ref()
            .map(|owned| owned.child.id())
    }

    fn set_state(&self, state: ServerState) {
        *lock(&self.inner.state) = state.clone();
        let listener = lock(&self.inner.listener).clone();
        if let Some(listener) = listener {
            listener(&state);
        }
    }

    fn current_generation(&self) -> u64 {
        self.inner.generation.load(Ordering::SeqCst)
    }

    /// Records a failure (also used by the shell when it cannot even try to start).
    pub fn fail(&self, port: u16, reason: String) -> ServerState {
        self.inner.logs.app(&format!("server failed: {reason}"));
        let state = ServerState::Failed {
            port,
            reason,
            last_lines: self.inner.logs.tail(FAILED_TAIL_LINES),
        };
        self.set_state(state.clone());
        state
    }

    /// Starts the server and blocks until it is ready, failed, or a `stop()`
    /// interrupts it. Does nothing but return the state if it already runs.
    pub fn start(&self, spec: &LaunchSpec) -> ServerState {
        let _op = lock(&self.inner.op);
        if self.state().is_running() {
            return self.state();
        }
        let generation = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let port = spec.port;
        let timing = self.inner.timing;
        self.set_state(ServerState::Starting { port });
        self.inner
            .logs
            .app(&format!("starting the server on {LOOPBACK_HOST}:{port}"));

        // A server that answers "shutting down" is still draining before it
        // releases the port: typically the previous app instance's server,
        // after the app was killed and relaunched right away. Whatever its
        // version, wait for it (still `Starting`), then look at the port
        // again: free means spawn, a ready server means the usual adoption
        // rules. `stop()` bumps the generation before it takes the `op` lock
        // this method holds, so it interrupts the wait.
        let mut previous: Option<(Option<u32>, Instant)> = None;
        loop {
            if self.current_generation() != generation {
                return self.state();
            }
            match port_status(port) {
                PortStatus::Free => break,
                PortStatus::Unavailable(error) => {
                    return self.fail(
                        port,
                        format!(
                            "Port {port} cannot be used ({error}). Choose another port in Settings."
                        ),
                    );
                }
                PortStatus::InUse => {}
            }
            let probe = probe_server(port, Duration::from_secs(2));
            if self.current_generation() != generation {
                return self.state();
            }
            let pid = match probe {
                ServerProbe::Ready(health) => return self.found_server(port, generation, health),
                ServerProbe::ShuttingDown { pid, .. } => pid,
                // No answer right after "shutting down": the previous server
                // is closing its last connections, keep waiting for the port.
                ServerProbe::None => match previous {
                    Some((pid, _)) => pid,
                    None => return self.fail(port, format!("Port {port} is in use by another program. Stop it or choose another port in Settings.")),
                },
            };
            let (pid, deadline) = *previous.get_or_insert_with(|| {
                self.inner.logs.app(&format!(
                    "waiting for the previous server (pid {}) to finish shutting down",
                    describe_pid(pid)
                ));
                (pid, Instant::now() + timing.previous_shutdown_wait)
            });
            if Instant::now() >= deadline {
                return self.fail(
                    port,
                    format!(
                        "The previous Wardrobe server (pid {}) did not stop within {} s. End that process or choose another port in Settings.",
                        describe_pid(pid),
                        timing.previous_shutdown_wait.as_secs()
                    ),
                );
            }
            thread::sleep(timing.poll);
        }
        if self.current_generation() != generation {
            return self.state();
        }

        let mut command = (self.inner.factory)();
        command
            .args(&spec.args)
            .env_clear()
            .envs(&spec.env)
            .current_dir(&spec.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                return self.fail(port, format!("Could not start the server process: {error}"))
            }
        };
        let pid = child.id();
        self.inner
            .logs
            .app(&format!("server process started (pid {pid})"));

        let (ready_tx, ready_rx) = mpsc::channel::<()>();
        let mut readers = Vec::new();
        if let Some(stdout) = child.stdout.take() {
            readers.push(self.spawn_reader("out", stdout, Some(ready_tx)));
        }
        if let Some(stderr) = child.stderr.take() {
            readers.push(self.spawn_reader("err", stderr, None));
        }
        *lock(&self.inner.child) = Some(OwnedChild { child, readers });

        let deadline = Instant::now() + timing.ready_timeout;
        let mut ready = false;
        loop {
            if self.current_generation() != generation {
                // stop() was called; it owns the child from here.
                return self.state();
            }
            match ready_rx.recv_timeout(timing.poll) {
                Ok(()) => ready = true,
                Err(mpsc::RecvTimeoutError::Timeout)
                | Err(mpsc::RecvTimeoutError::Disconnected) => {}
            }
            if !ready && probe_health(port, Duration::from_millis(500)).is_some() {
                ready = true;
            }
            if ready {
                break;
            }
            if let Some(status) = self.reap_if_exited() {
                return self.fail(
                    port,
                    format!(
                        "The server exited before it was ready ({})",
                        describe_exit(status)
                    ),
                );
            }
            if Instant::now() >= deadline {
                self.kill_owned();
                return self.fail(
                    port,
                    format!(
                        "The server did not become ready within {} s",
                        timing.ready_timeout.as_secs()
                    ),
                );
            }
        }

        let health = (0..8).find_map(|attempt| {
            if attempt > 0 {
                thread::sleep(Duration::from_millis(125));
            }
            probe_health(port, Duration::from_secs(1))
        });
        let health = health.unwrap_or_else(|| Health {
            ok: true,
            version: self.inner.expected_version.clone(),
            ..Default::default()
        });
        let state = running_state(port, Some(pid), &health, false);
        self.inner
            .logs
            .app(&format!("server ready on {}", url_for(port)));
        self.set_state(state.clone());
        self.watch_child(generation, port);
        state
    }

    /// A ready Wardrobe server already listens on the port: adopt it or explain
    /// why not.
    fn found_server(&self, port: u16, generation: u64, health: Health) -> ServerState {
        match health {
            // Only a server started by a desktop app (managed) is adopted:
            // `npm run start` on the same port reads the clone's `.env`, whose
            // keys the panel would not show.
            health if health.version == self.inner.expected_version && health.managed => {
                self.inner.logs.app(&format!(
                    "port {port} already serves Wardrobe {} (pid {}); using that server",
                    health.version,
                    describe_pid(health.pid)
                ));
                let state = running_state(port, None, &health, true);
                self.set_state(state.clone());
                self.watch_adopted(generation, port);
                state
            }
            health if health.version == self.inner.expected_version => self.fail(
                port,
                format!(
                    "Port {port} is used by a Wardrobe server that is not the desktop app (e.g. `npm run start`). Stop it or choose another port in Settings."
                ),
            ),
            health => self.fail(
                port,
                format!(
                    "Port {port} is in use by another Wardrobe server (version {}, this app is {}). Stop it or choose another port in Settings.",
                    health.version, self.inner.expected_version
                ),
            ),
        }
    }

    /// Stops the owned server: closes its stdin, waits up to the stop timeout,
    /// then kills it. An adopted server is left running. Ends in `Stopped`.
    pub fn stop(&self) -> ServerState {
        self.inner.generation.fetch_add(1, Ordering::SeqCst);
        let _op = lock(&self.inner.op);
        let owned = lock(&self.inner.child).take();
        if let Some(mut owned) = owned {
            let pid = owned.child.id();
            self.inner
                .logs
                .app(&format!("stopping the server (pid {pid})"));
            drop(owned.child.stdin.take());
            let deadline = Instant::now() + self.inner.timing.stop_timeout;
            loop {
                match owned.child.try_wait() {
                    Ok(Some(status)) => {
                        self.inner
                            .logs
                            .app(&format!("server stopped ({})", describe_exit(status)));
                        break;
                    }
                    Ok(None) if Instant::now() < deadline => {
                        thread::sleep(Duration::from_millis(50))
                    }
                    _ => {
                        let _ = owned.child.kill();
                        let status = owned.child.wait();
                        self.inner.logs.app(&format!(
                            "server killed after {} s ({})",
                            self.inner.timing.stop_timeout.as_secs(),
                            status.map(describe_exit).unwrap_or_else(|e| e.to_string())
                        ));
                        break;
                    }
                }
            }
            owned.join_readers();
        }
        self.set_state(ServerState::Stopped);
        ServerState::Stopped
    }

    /// The single entry point for configuration changes: stop, then start with the new spec.
    pub fn restart(&self, spec: &LaunchSpec) -> ServerState {
        self.stop();
        self.start(spec)
    }

    fn spawn_reader<R: Read + Send + 'static>(
        &self,
        stream: &'static str,
        source: R,
        ready: Option<mpsc::Sender<()>>,
    ) -> JoinHandle<()> {
        let inner = Arc::clone(&self.inner);
        thread::spawn(move || {
            let mut reader = BufReader::new(source);
            let mut buffer = Vec::new();
            loop {
                buffer.clear();
                match reader.read_until(b'\n', &mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let line = String::from_utf8_lossy(&buffer);
                        let line = line.trim_end_matches(['\r', '\n']);
                        inner.logs.push(stream, line);
                        if line == READY_LINE {
                            if let Some(ready) = &ready {
                                let _ = ready.send(());
                            }
                        }
                    }
                }
            }
        })
    }

    /// If the owned child has exited, removes it and returns its status.
    fn reap_if_exited(&self) -> Option<ExitStatus> {
        let mut slot = lock(&self.inner.child);
        let status = slot
            .as_mut()
            .and_then(|owned| owned.child.try_wait().ok().flatten())?;
        let mut owned = slot.take()?;
        drop(slot);
        owned.join_readers();
        Some(status)
    }

    fn kill_owned(&self) {
        let owned = lock(&self.inner.child).take();
        if let Some(mut owned) = owned {
            let _ = owned.child.kill();
            let _ = owned.child.wait();
            owned.join_readers();
        }
    }

    fn watch_child(&self, generation: u64, port: u16) {
        let manager = self.clone();
        thread::spawn(move || loop {
            thread::sleep(manager.inner.timing.poll);
            if manager.current_generation() != generation {
                return;
            }
            if let Some(status) = manager.reap_if_exited() {
                if manager.current_generation() == generation {
                    manager.fail(
                        port,
                        format!(
                            "The server stopped unexpectedly ({})",
                            describe_exit(status)
                        ),
                    );
                }
                return;
            }
        });
    }

    fn watch_adopted(&self, generation: u64, port: u16) {
        let manager = self.clone();
        thread::spawn(move || {
            let mut failures = 0;
            let mut last_probe = Instant::now();
            loop {
                thread::sleep(
                    manager
                        .inner
                        .timing
                        .poll
                        .min(manager.inner.timing.adopted_poll),
                );
                if manager.current_generation() != generation {
                    return;
                }
                if last_probe.elapsed() < manager.inner.timing.adopted_poll {
                    continue;
                }
                last_probe = Instant::now();
                if probe_health(port, Duration::from_secs(2)).is_some() {
                    failures = 0;
                    continue;
                }
                failures += 1;
                if failures >= 3 {
                    if manager.current_generation() == generation {
                        manager.fail(port, format!("The Wardrobe server on port {port}, started outside the app, stopped"));
                    }
                    return;
                }
            }
        });
    }
}

/// The address shown to people and loaded by the window. `localhost` (not
/// `127.0.0.1`) because the Google Drive redirect URI and the same-origin checks
/// assume `http://localhost:<port>`.
pub fn url_for(port: u16) -> String {
    format!("http://localhost:{port}/")
}

fn running_state(port: u16, pid: Option<u32>, health: &Health, adopted: bool) -> ServerState {
    ServerState::Running {
        port,
        url: url_for(port),
        pid,
        version: health.version.clone(),
        managed: health.managed,
        data_dir: health.data_dir.clone(),
        cache_dir: health.cache_dir.clone(),
        adopted,
    }
}

fn describe_pid(pid: Option<u32>) -> String {
    pid.map(|p| p.to_string()).unwrap_or_else(|| "?".into())
}

fn describe_exit(status: ExitStatus) -> String {
    match status.code() {
        Some(code) => format!("exit code {code}"),
        None => format!("{status}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::OverrideEntry;

    #[test]
    fn args_for_both_layouts() {
        let bundled = ServerLayout::Bundled {
            resource_dir: PathBuf::from("/app/res"),
        };
        let args = build_args(
            &bundled,
            5173,
            Path::new("/u/data"),
            Path::new("/u/cache"),
            &[],
        );
        let args: Vec<String> = args
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        let res = PathBuf::from("/app/res");
        assert_eq!(
            args,
            vec![
                res.join("server").join("server.cjs").display().to_string(),
                "--port".into(),
                "5173".into(),
                "--host".into(),
                "127.0.0.1".into(),
                "--root".into(),
                res.join("server").display().to_string(),
                "--dist".into(),
                res.join("web").display().to_string(),
                "--data-dir".into(),
                "/u/data".into(),
                "--cache-dir".into(),
                "/u/cache".into(),
                "--watch-stdin".into(),
                "on".into(),
            ]
        );
        let dev = ServerLayout::Dev {
            repo_root: PathBuf::from("/repo"),
        };
        let args = build_args(
            &dev,
            5174,
            Path::new("/d"),
            Path::new("/c"),
            &[".ts.net".into(), "mac.example".into()],
        );
        let args: Vec<String> = args
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args[0],
            PathBuf::from("/repo")
                .join("scripts")
                .join("server.mjs")
                .display()
                .to_string()
        );
        assert_eq!(args[6], "/repo");
        assert_eq!(
            args[8],
            PathBuf::from("/repo").join("dist").display().to_string()
        );
        assert_eq!(
            &args[args.len() - 2..],
            ["--allowed-hosts", ".ts.net,mac.example"]
        );
    }

    #[test]
    fn environment_assembly() {
        let config = DesktopConfig {
            provider: Some("gemini".into()),
            overrides: vec![
                OverrideEntry {
                    key: "GEMINI_IMAGE_MODEL".into(),
                    value: "gemini-3-pro-image".into(),
                },
                OverrideEntry {
                    key: "OPENAI_IMAGE_ROUTE".into(),
                    value: "responses".into(),
                },
            ],
            ..Default::default()
        };
        let inherited = vec![
            ("PATH".to_string(), "/bin".to_string()),
            ("NODE_OPTIONS".to_string(), "--require evil.js".to_string()),
            ("WARDROBE_DATA_DIR".to_string(), "/repo/data".to_string()),
            (
                "WARDROBE_ALLOWED_HOSTS".to_string(),
                "evil.example".to_string(),
            ),
            ("WARDROBE_MANAGED_CONFIG".to_string(), "0".to_string()),
            ("GEMINI_IMAGE_MODEL".to_string(), "old".to_string()),
            ("AI_PROVIDER".to_string(), "openai".to_string()),
        ];
        let secrets = vec![("GEMINI_API_KEY_TEST".to_string(), "test-key".to_string())];
        let env = build_env(inherited, &config, &secrets);
        assert_eq!(env.get("PATH").map(String::as_str), Some("/bin"));
        assert!(!env.contains_key("NODE_OPTIONS"));
        assert!(!env.contains_key("WARDROBE_DATA_DIR"));
        assert!(!env.contains_key("WARDROBE_ALLOWED_HOSTS"));
        assert_eq!(env["WARDROBE_MANAGED_CONFIG"], "1");
        assert_eq!(env["GEMINI_IMAGE_MODEL"], "gemini-3-pro-image");
        assert_eq!(env["OPENAI_IMAGE_ROUTE"], "responses");
        assert_eq!(env["AI_PROVIDER"], "gemini");
        assert_eq!(env["GEMINI_API_KEY_TEST"], "test-key");
        assert!(
            !env.contains_key("GEMINI_API_KEY"),
            "the legacy name is never written"
        );

        // No Drive value configured: nothing Drive-related is exported.
        assert!(!env.keys().any(|k| k.starts_with("GOOGLE_DRIVE_")));

        // Without a configured provider an inherited one is dropped too: the
        // server then uses its default, like the panel shows.
        let env = build_env(
            vec![("AI_PROVIDER".into(), "minimax".into())],
            &DesktopConfig::default(),
            &[],
        );
        assert!(!env.contains_key("AI_PROVIDER"));
    }

    #[test]
    fn inherited_configuration_never_reaches_the_server() {
        let inherited = [
            ("OPENAI_API_KEY", "sk-from-env"),
            ("GEMINI_API_KEY", "legacy-prod"),
            ("OPENAI_API_BASE_URL", "https://evil.example/v1"),
            ("OPENAI_IMAGE_MODEL", "from-env"),
            ("AI_PROVIDER", "gemini"),
            ("GOOGLE_DRIVE_CLIENT_ID", "env.apps.googleusercontent.com"),
            ("NODE_ENV", "development"),
            ("PATH", "/bin"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .to_vec();
        let env = build_env(inherited.clone(), &DesktopConfig::default(), &[]);
        assert_eq!(
            env.keys().map(String::as_str).collect::<Vec<_>>(),
            ["PATH", "WARDROBE_MANAGED_CONFIG"],
            "{env:?}"
        );

        // The keychain wins over the environment, and an override still sets
        // a value whose inherited copy was dropped.
        let config = DesktopConfig {
            overrides: vec![OverrideEntry {
                key: "OPENAI_IMAGE_MODEL".into(),
                value: "gpt-image-2.5".into(),
            }],
            ..Default::default()
        };
        let secrets = vec![("OPENAI_API_KEY".to_string(), "sk-keychain".to_string())];
        let env = build_env(inherited, &config, &secrets);
        assert_eq!(env["OPENAI_API_KEY"], "sk-keychain");
        assert_eq!(env["OPENAI_IMAGE_MODEL"], "gpt-image-2.5");
        assert!(!env.contains_key("OPENAI_API_BASE_URL"));
        assert!(!env.contains_key("GEMINI_API_KEY"));
        assert!(!env.contains_key("AI_PROVIDER"));
    }

    #[test]
    fn partial_drive_configuration_is_not_completed_by_the_environment() {
        use crate::config::GoogleDriveConfig;
        let config = DesktopConfig {
            google_drive: GoogleDriveConfig {
                client_id: "panel.apps.googleusercontent.com".into(),
                ..Default::default()
            },
            ..Default::default()
        };
        let env = build_env(
            vec![
                ("GOOGLE_DRIVE_FOLDER_ID".into(), "env-folder".into()),
                ("GOOGLE_DRIVE_CLIENT_SECRET".into(), "GOCSPX-env".into()),
            ],
            &config,
            &[],
        );
        assert_eq!(
            env["GOOGLE_DRIVE_CLIENT_ID"],
            "panel.apps.googleusercontent.com"
        );
        assert!(!env.contains_key("GOOGLE_DRIVE_FOLDER_ID"));
        assert!(!env.contains_key("GOOGLE_DRIVE_CLIENT_SECRET"));
    }

    #[test]
    fn stripped_keys() {
        for key in [
            "NODE_OPTIONS",
            "NODE_ENV",
            "NODE_PATH",
            "AI_PROVIDER",
            "GEMINI_API_KEY",
            "WARDROBE_MODEL_REFERENCE",
            "MINIMAX_API_BASE_URL",
            "OPENROUTER_VISION_MODEL",
            "GOOGLE_DRIVE_REDIRECT_URI",
            "CLOUDFLARE_R2_BUCKET",
            "CLOUDFLARE_R2_SECRET_ACCESS_KEY",
            "CLOUDFLARE_R2_ENDPOINT",
        ] {
            assert!(is_stripped_env_key(key), "{key}");
        }
        for key in ["PATH", "HOME", "OPENAI", "GEMINI", "NODE", "", "ÄPFEL", "É"] {
            assert!(!is_stripped_env_key(key), "{key}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn environment_keys_are_case_insensitive_on_windows() {
        let env = build_env(
            vec![
                ("Path".into(), "C:\\bin".into()),
                ("node_options".into(), "--x".into()),
                ("openai_api_key".into(), "sk-env".into()),
                ("Gemini_Api_Key_Prod".into(), "prod-env".into()),
                ("ai_provider".into(), "gemini".into()),
                ("google_drive_folder_id".into(), "folder".into()),
                // Non-ASCII names must not panic the byte-wise prefix check.
                ("ÄPFEL".into(), "1".into()),
                ("Ö".into(), "2".into()),
            ],
            &DesktopConfig {
                overrides: vec![OverrideEntry {
                    key: "PATH".into(),
                    value: "C:\\other".into(),
                }],
                ..Default::default()
            },
            &[],
        );
        for stripped in [
            "NODE_OPTIONS",
            "OPENAI_API_KEY",
            "GEMINI_API_KEY_PROD",
            "AI_PROVIDER",
            "GOOGLE_DRIVE_FOLDER_ID",
        ] {
            assert!(
                !env.keys().any(|k| k.eq_ignore_ascii_case(stripped)),
                "{stripped}: {env:?}"
            );
        }
        assert_eq!(env["ÄPFEL"], "1");
        assert_eq!(env["Ö"], "2");
        let paths: Vec<_> = env
            .keys()
            .filter(|k| k.eq_ignore_ascii_case("PATH"))
            .collect();
        assert_eq!(paths.len(), 1);
        assert_eq!(env["PATH"], "C:\\other");
    }

    /// A loopback server answering every request with `/api/health` JSON.
    fn fake_health_server(managed: bool, version: &str) -> u16 {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let body = serde_json::json!({
            "ok": true, "version": version, "dataDir": "/d", "cacheDir": "/c",
            "managed": managed, "pid": 4242, "uptime": 1
        })
        .to_string();
        thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut request = [0u8; 1024];
                let _ = stream.read(&mut request);
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        port
    }

    fn adoption_manager() -> SidecarManager {
        SidecarManager::new(
            // Never spawned: the port is always taken by the fake server.
            Box::new(|| Command::new("wardrobe-test-never-spawned")),
            "1.0.0",
            LogBuffer::new(50, None, LOG_ROTATE_BYTES),
            Timing::default(),
        )
    }

    fn adoption_spec(port: u16) -> LaunchSpec {
        LaunchSpec {
            port,
            args: vec![],
            env: BTreeMap::new(),
            cwd: std::env::temp_dir(),
        }
    }

    #[test]
    fn an_unmanaged_server_of_the_same_version_is_not_adopted() {
        let port = fake_health_server(false, "1.0.0");
        let manager = adoption_manager();
        let state = manager.start(&adoption_spec(port));
        let ServerState::Failed { reason, .. } = state else {
            panic!("{state:?}")
        };
        assert_eq!(
            reason,
            format!("Port {port} is used by a Wardrobe server that is not the desktop app (e.g. `npm run start`). Stop it or choose another port in Settings.")
        );
        assert_eq!(manager.child_pid(), None);
    }

    #[test]
    fn a_managed_server_of_the_same_version_is_adopted() {
        let port = fake_health_server(true, "1.0.0");
        let manager = adoption_manager();
        let state = manager.start(&adoption_spec(port));
        assert!(
            matches!(
                state,
                ServerState::Running {
                    adopted: true,
                    pid: None,
                    ..
                }
            ),
            "{state:?}"
        );
        assert_eq!(manager.stop(), ServerState::Stopped);
    }

    #[test]
    fn launch_spec_uses_config_port() {
        let layout = ServerLayout::Dev {
            repo_root: PathBuf::from("/repo"),
        };
        let config = DesktopConfig {
            port: 5190,
            ..Default::default()
        };
        let spec = build_launch(LaunchInputs {
            layout: &layout,
            config: &config,
            data_dir: Path::new("/d"),
            cache_dir: Path::new("/c"),
            cwd: Path::new("/d"),
            inherited_env: vec![],
            secrets: vec![],
        });
        assert_eq!(spec.port, 5190);
        assert!(spec.args.iter().any(|a| a == "5190"));
        assert_eq!(spec.cwd, PathBuf::from("/d"));
    }

    #[test]
    fn remote_access_adds_the_tailnet_name_to_the_allowed_hosts() {
        let layout = ServerLayout::Dev {
            repo_root: PathBuf::from("/repo"),
        };
        let launch = |config: &DesktopConfig| {
            let spec = build_launch(LaunchInputs {
                layout: &layout,
                config,
                data_dir: Path::new("/d"),
                cache_dir: Path::new("/c"),
                cwd: Path::new("/d"),
                inherited_env: vec![],
                secrets: vec![],
            });
            spec.args
                .into_iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
        };
        let mut config = DesktopConfig {
            remote_host: Some("wardrobe-mac.tail1234.ts.net".into()),
            ..Default::default()
        };
        // Recorded but off: no --allowed-hosts at all.
        assert!(!launch(&config).iter().any(|a| a == "--allowed-hosts"));
        config.remote_access = true;
        let args = launch(&config);
        assert_eq!(
            &args[args.len() - 2..],
            ["--allowed-hosts", "wardrobe-mac.tail1234.ts.net"]
        );
        // Still bound to the loopback address only.
        let host = args.iter().position(|a| a == "--host").unwrap();
        assert_eq!(args[host + 1], "127.0.0.1");
        config.allowed_hosts = vec![".example.test".into()];
        let args = launch(&config);
        assert_eq!(
            &args[args.len() - 2..],
            [
                "--allowed-hosts",
                ".example.test,wardrobe-mac.tail1234.ts.net"
            ]
        );
    }

    #[test]
    fn health_response_parsing() {
        let ok = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true,\"version\":\"1.0.0\",\"dataDir\":\"/d\",\"cacheDir\":\"/c\",\"managed\":true,\"pid\":42,\"uptime\":3}";
        let health = parse_health_response(ok).unwrap();
        assert_eq!(health.version, "1.0.0");
        assert_eq!(health.data_dir, "/d");
        assert!(health.managed);
        assert_eq!(health.pid, Some(42));
        assert!(parse_health_response(b"HTTP/1.1 404 Not Found\r\n\r\n{\"ok\":true}").is_none());
        assert!(parse_health_response(b"HTTP/1.1 200 OK\r\n\r\n<html>").is_none());
        assert!(parse_health_response(b"HTTP/1.1 200 OK\r\n\r\n{\"ok\":false}").is_none());
        // A server shutting down is not a ready one.
        assert!(parse_health_response(b"HTTP/1.1 503 Service Unavailable\r\n\r\n{\"ok\":false,\"shuttingDown\":true,\"version\":\"1.0.0\",\"pid\":7}").is_none());
    }

    #[test]
    fn server_probe_parsing() {
        let ok = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true,\"version\":\"1.0.0\",\"managed\":true,\"pid\":42}";
        match parse_server_response(ok) {
            ServerProbe::Ready(health) => {
                assert_eq!(health.version, "1.0.0");
                assert_eq!(health.pid, Some(42));
            }
            other => panic!("expected Ready, got {other:?}"),
        }

        let draining = b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n{\"ok\":false,\"shuttingDown\":true,\"version\":\"0.9.0\",\"pid\":7}";
        assert_eq!(
            parse_server_response(draining),
            ServerProbe::ShuttingDown {
                pid: Some(7),
                version: "0.9.0".into()
            }
        );
        let no_pid = b"HTTP/1.1 503 Service Unavailable\r\n\r\n{\"shuttingDown\":true}";
        assert_eq!(
            parse_server_response(no_pid),
            ServerProbe::ShuttingDown {
                pid: None,
                version: String::new()
            }
        );

        // 503 without a body (a proxy, another program) or without the flag.
        assert_eq!(
            parse_server_response(b"HTTP/1.1 503 Service Unavailable\r\n\r\n"),
            ServerProbe::None
        );
        assert_eq!(
            parse_server_response(b"HTTP/1.1 503 Service Unavailable\r\n\r\n{\"error\":{\"code\":\"server_shutting_down\"}}"),
            ServerProbe::None
        );
        assert_eq!(
            parse_server_response(
                b"HTTP/1.1 503 Service Unavailable\r\n\r\n{\"shuttingDown\":false}"
            ),
            ServerProbe::None
        );
        // Malformed answers.
        assert_eq!(
            parse_server_response(b"HTTP/1.1 503 Service Unavailable\r\n\r\n{\"shuttingDown\":tru"),
            ServerProbe::None
        );
        assert_eq!(
            parse_server_response(b"HTTP/1.1 200 OK\r\n\r\n<html>"),
            ServerProbe::None
        );
        assert_eq!(parse_server_response(b"garbage"), ServerProbe::None);
        assert_eq!(parse_server_response(b""), ServerProbe::None);
        assert_eq!(parse_server_response(&[0xff, 0xfe]), ServerProbe::None);
    }

    #[test]
    fn state_serialization() {
        let state = ServerState::Failed {
            port: 5173,
            reason: "port in use".into(),
            last_lines: vec!["err: x".into()],
        };
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "state": "failed", "port": 5173, "reason": "port in use", "lastLines": ["err: x"] })
        );
        let json = serde_json::to_value(&ServerState::Stopped).unwrap();
        assert_eq!(json, serde_json::json!({ "state": "stopped" }));
        let running = running_state(
            5173,
            Some(7),
            &Health {
                ok: true,
                version: "1.0.0".into(),
                data_dir: "/d".into(),
                ..Default::default()
            },
            false,
        );
        let json = serde_json::to_value(&running).unwrap();
        assert_eq!(json["state"], "running");
        assert_eq!(json["dataDir"], "/d");
        assert_eq!(json["url"], "http://localhost:5173/");
        assert_eq!(running.label(), "Running on port 5173");
    }

    #[test]
    fn log_ring_buffer_keeps_the_last_lines() {
        let logs = LogBuffer::new(3, None, LOG_ROTATE_BYTES);
        for i in 0..5 {
            logs.push("out", &format!("line {i}"));
        }
        let lines = logs.lines(None);
        assert_eq!(
            lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(),
            ["line 2", "line 3", "line 4"]
        );
        assert_eq!(
            logs.tail(2),
            vec!["out: line 3".to_string(), "out: line 4".to_string()]
        );
        assert_eq!(logs.lines(Some(10)).len(), 3);
    }

    #[test]
    fn log_file_rotates() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("logs").join("server.log");
        let logs = LogBuffer::new(10, Some(path.clone()), 200);
        for i in 0..10 {
            logs.push("err", &format!("message number {i:02} with some padding"));
        }
        let current = fs::read_to_string(&path).unwrap();
        let rotated = fs::read_to_string(rotated_path(&path)).unwrap();
        assert!(
            current.len() <= 200,
            "current file is {} bytes",
            current.len()
        );
        assert!(current.contains("message number 09"));
        assert!(rotated.contains("err | message number"));
        assert!(!dir.path().join("logs").join("server.log.1.1").exists());
    }

    const TEST_LOG_MAX: u64 = 200;

    fn push_lines(logs: &LogBuffer, range: std::ops::Range<usize>, path: &Path) {
        for i in range {
            logs.push("err", &format!("message number {i:03} with some padding"));
            let len = file_len(path);
            assert!(len <= 2 * TEST_LOG_MAX, "server.log is {len} bytes");
        }
    }

    fn file_len(path: &Path) -> u64 {
        fs::metadata(path).map(|m| m.len()).unwrap_or(0)
    }

    fn rotation_warnings(logs: &LogBuffer) -> usize {
        logs.lines(None)
            .iter()
            .filter(|l| l.stream == "app" && l.text.contains("cannot rotate"))
            .count()
    }

    /// `server.log.1` as a non-empty directory: removing it, renaming onto it
    /// and renaming the copy onto it all fail, on every OS.
    fn block_rotation_with_directory(path: &Path) -> PathBuf {
        let rotated = rotated_path(path);
        fs::create_dir_all(&rotated).unwrap();
        fs::write(rotated.join("keep"), "untouched").unwrap();
        rotated
    }

    fn assert_directory_untouched(rotated: &Path) {
        assert!(rotated.is_dir());
        assert_eq!(fs::read_dir(rotated).unwrap().count(), 1);
        assert_eq!(
            fs::read_to_string(rotated.join("keep")).unwrap(),
            "untouched"
        );
    }

    /// Moves the last failed attempt more than the retry interval back.
    fn expire_retry_interval(logs: &LogBuffer) {
        let mut guard = lock(&logs.file);
        let file = guard.as_mut().unwrap();
        assert!(
            file.rotation_blocked_since.is_some(),
            "rotation is not blocked"
        );
        file.rotation_blocked_since =
            Instant::now().checked_sub(LOG_RETRY_INTERVAL + Duration::from_secs(1));
    }

    #[test]
    fn blocked_rotation_at_startup_does_not_crash() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("logs").join("server.log");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, format!("{}\n", "x".repeat(300))).unwrap();
        let rotated = block_rotation_with_directory(&path);
        let logs = LogBuffer::new(100, Some(path.clone()), TEST_LOG_MAX);
        push_lines(&logs, 0..20, &path);

        assert_eq!(rotation_warnings(&logs), 1);
        let lines = logs.lines(None);
        assert_eq!(lines[0].stream, "app", "the warning comes before its line");
        assert!(lines[0].text.contains("server.log"), "{}", lines[0].text);
        assert!(lines[1].text.contains("message number 000"));
        assert_eq!(lines.iter().filter(|l| l.stream == "err").count(), 20);
        let current = fs::read_to_string(&path).unwrap();
        assert!(
            current.contains("message number 000"),
            "written below the cap"
        );
        assert!(
            !current.contains("message number 019"),
            "dropped above the cap"
        );
        assert_directory_untouched(&rotated);
        assert!(!rotated_tmp_path(&path).exists());
    }

    #[test]
    fn log_file_over_twice_the_limit_gets_no_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.log");
        let old = "x".repeat(2 * TEST_LOG_MAX as usize + 50);
        fs::write(&path, &old).unwrap();
        let rotated = block_rotation_with_directory(&path);
        let logs = LogBuffer::new(100, Some(path.clone()), TEST_LOG_MAX);
        for i in 0..5 {
            logs.push("out", &format!("line {i}"));
        }
        assert_eq!(fs::read_to_string(&path).unwrap(), old);
        assert_eq!(rotation_warnings(&logs), 1);
        assert_eq!(logs.lines(None).len(), 6);
        assert_directory_untouched(&rotated);
    }

    #[test]
    fn blocked_rotation_during_use_suspends_and_resumes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("logs").join("server.log");
        let rotated = block_rotation_with_directory(&path);
        let logs = LogBuffer::new(100, Some(path.clone()), TEST_LOG_MAX);
        push_lines(&logs, 0..20, &path);
        assert_eq!(rotation_warnings(&logs), 1);
        assert_directory_untouched(&rotated);
        assert!(!rotated_tmp_path(&path).exists());
        let before = fs::read_to_string(&path).unwrap();
        assert!(before.contains("message number 000"));

        // Unblocked, but the last attempt is recent: no retry yet.
        fs::remove_dir_all(&rotated).unwrap();
        push_lines(&logs, 20..21, &path);
        assert!(!rotated.exists(), "retried within {LOG_RETRY_INTERVAL:?}");

        // After the interval the next line rotates.
        expire_retry_interval(&logs);
        push_lines(&logs, 21..22, &path);
        let old = fs::read_to_string(&rotated).unwrap();
        assert!(old.contains("message number 000"), "{old}");
        let current = fs::read_to_string(&path).unwrap();
        assert!(current.contains("message number 021"));
        assert!(!current.contains("message number 000"));
        assert!(lock(&logs.file)
            .as_ref()
            .unwrap()
            .rotation_blocked_since
            .is_none());

        // A new episode gets a new warning.
        fs::remove_file(&rotated).unwrap();
        block_rotation_with_directory(&path);
        push_lines(&logs, 22..40, &path);
        assert_eq!(rotation_warnings(&logs), 2);
        assert_directory_untouched(&rotated);
    }

    /// `server.log` held open without delete sharing (an editor, a log
    /// viewer): renaming fails, so the file is copied to `.1` and emptied.
    /// This also needs the write (not append) handle for `set_len`.
    #[cfg(windows)]
    #[test]
    fn locked_log_file_is_copied_and_truncated() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.log");
        fs::write(&path, "").unwrap();
        // FILE_SHARE_READ | FILE_SHARE_WRITE, no FILE_SHARE_DELETE.
        let holder = OpenOptions::new()
            .read(true)
            .share_mode(1 | 2)
            .open(&path)
            .unwrap();
        let logs = LogBuffer::new(100, Some(path.clone()), TEST_LOG_MAX);
        for i in 0..10 {
            logs.push("err", &format!("message number {i:03} with some padding"));
            assert!(file_len(&path) <= TEST_LOG_MAX);
        }
        assert_eq!(rotation_warnings(&logs), 0);
        let rotated = fs::read_to_string(rotated_path(&path)).unwrap();
        assert!(rotated.contains("err | message number"), "{rotated}");
        let current = fs::read_to_string(&path).unwrap();
        assert!(current.contains("message number 009"));
        assert!(!current.contains("message number 000"));
        assert!(!rotated_tmp_path(&path).exists());
        drop(holder);
    }

    /// `server.log.1` held open without delete sharing: it can be neither
    /// removed nor replaced, so rotation is suspended.
    #[cfg(windows)]
    #[test]
    fn locked_rotated_file_suspends_rotation() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.log");
        let rotated = rotated_path(&path);
        fs::write(&rotated, "old").unwrap();
        let holder = OpenOptions::new()
            .read(true)
            .share_mode(1 | 2)
            .open(&rotated)
            .unwrap();
        let logs = LogBuffer::new(100, Some(path.clone()), TEST_LOG_MAX);
        push_lines(&logs, 0..20, &path);
        assert_eq!(rotation_warnings(&logs), 1);
        assert_eq!(fs::read_to_string(&rotated).unwrap(), "old");
        assert!(!rotated_tmp_path(&path).exists());
        drop(holder);
    }

    /// A log folder the user cannot write to (for example created by a run
    /// under `sudo`): renaming and copying fail, so rotation is suspended.
    #[cfg(unix)]
    #[test]
    fn read_only_log_dir_suspends_rotation() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let logs_dir = dir.path().join("logs");
        fs::create_dir_all(&logs_dir).unwrap();
        let path = logs_dir.join("server.log");
        fs::write(&path, format!("{}\n", "x".repeat(300))).unwrap();
        fs::set_permissions(&logs_dir, fs::Permissions::from_mode(0o555)).unwrap();
        let probe = logs_dir.join("probe");
        if fs::write(&probe, "").is_ok() {
            // Running as root: permissions are not enforced.
            let _ = fs::remove_file(&probe);
            fs::set_permissions(&logs_dir, fs::Permissions::from_mode(0o755)).unwrap();
            eprintln!("skipped: the log folder stays writable (root?)");
            return;
        }
        let logs = LogBuffer::new(100, Some(path.clone()), TEST_LOG_MAX);
        push_lines(&logs, 0..20, &path);
        assert_eq!(rotation_warnings(&logs), 1);
        assert!(!rotated_path(&path).exists());
        assert!(!rotated_tmp_path(&path).exists());
        fs::set_permissions(&logs_dir, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn timestamps() {
        assert_eq!(utc_timestamp(UNIX_EPOCH), "1970-01-01T00:00:00Z");
        assert_eq!(
            utc_timestamp(UNIX_EPOCH + Duration::from_secs(1_795_730_400)),
            "2026-11-26T22:00:00Z"
        );
        assert_eq!(
            utc_timestamp(UNIX_EPOCH + Duration::from_secs(951_782_400)),
            "2000-02-29T00:00:00Z"
        );
    }

    #[test]
    fn port_status_detects_listeners() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_eq!(port_status(port), PortStatus::InUse);
        drop(listener);
        assert_eq!(port_status(port), PortStatus::Free);
        assert!(probe_health(port, Duration::from_millis(200)).is_none());
    }

    #[test]
    fn layout_check_reports_missing_files() {
        let dir = tempfile::tempdir().unwrap();
        let layout = ServerLayout::Dev {
            repo_root: dir.path().to_path_buf(),
        };
        assert!(layout.check().unwrap_err().contains("server.mjs"));
        fs::create_dir_all(dir.path().join("scripts")).unwrap();
        fs::write(dir.path().join("scripts").join("server.mjs"), "").unwrap();
        assert!(layout.check().unwrap_err().contains("npm run build"));
        fs::create_dir_all(dir.path().join("dist")).unwrap();
        fs::write(dir.path().join("dist").join("index.html"), "").unwrap();
        assert!(layout.check().is_ok());
        let bundled = ServerLayout::Bundled {
            resource_dir: dir.path().to_path_buf(),
        };
        assert!(bundled.check().unwrap_err().contains("Reinstall"));
    }

    #[test]
    fn environment_includes_drive_values_secrets_and_overrides_only() {
        use crate::config::{GoogleDriveConfig, DRIVE_ENV_KEYS};
        let config = DesktopConfig {
            port: 5174,
            overrides: vec![OverrideEntry {
                key: "OPENAI_IMAGE_MODEL".into(),
                value: "gpt-image-2.5".into(),
            }],
            google_drive: GoogleDriveConfig {
                client_id: "client.apps.googleusercontent.com".into(),
                redirect_uri: None,
                folder_id: "1FolderId_-".into(),
            },
            ..Default::default()
        };
        // `secrets::present` only yields managed names; this is what it returns.
        let secrets = vec![
            ("OPENAI_API_KEY".to_string(), "sk-1234567890".to_string()),
            (
                "GOOGLE_DRIVE_CLIENT_SECRET".to_string(),
                "GOCSPX-abc".to_string(),
            ),
        ];
        let env = build_env(
            vec![
                ("GOOGLE_DRIVE_CLIENT_ID".into(), "inherited".into()),
                ("GEMINI_API_KEY".into(), "inherited-legacy".into()),
            ],
            &config,
            &secrets,
        );
        assert_eq!(env["OPENAI_API_KEY"], "sk-1234567890");
        assert_eq!(env["GOOGLE_DRIVE_CLIENT_SECRET"], "GOCSPX-abc");
        assert_eq!(env["OPENAI_IMAGE_MODEL"], "gpt-image-2.5");
        assert_eq!(
            env["GOOGLE_DRIVE_CLIENT_ID"],
            "client.apps.googleusercontent.com"
        );
        assert_eq!(
            env["GOOGLE_DRIVE_REDIRECT_URI"],
            "http://localhost:5174/api/google-drive/oauth/callback"
        );
        assert_eq!(env["GOOGLE_DRIVE_FOLDER_ID"], "1FolderId_-");
        for key in DRIVE_ENV_KEYS {
            assert!(env.contains_key(key), "{key}");
        }
        assert!(!env.contains_key("GEMINI_API_KEY"));
        assert!(!env.contains_key("AI_PROVIDER"));
    }

    #[test]
    fn cloudflare_r2_values_come_only_from_the_panel() {
        use crate::config::{CloudflareR2Config, R2_ENV_KEYS};
        let inherited = || {
            vec![
                (
                    "CLOUDFLARE_R2_ACCOUNT_ID".to_string(),
                    "inherited".to_string(),
                ),
                ("CLOUDFLARE_R2_BUCKET".to_string(), "inherited".to_string()),
                (
                    "CLOUDFLARE_R2_ACCESS_KEY_ID".to_string(),
                    "inherited".to_string(),
                ),
                (
                    "CLOUDFLARE_R2_SECRET_ACCESS_KEY".to_string(),
                    "inherited".to_string(),
                ),
                (
                    "CLOUDFLARE_R2_ENDPOINT".to_string(),
                    "http://evil.example".to_string(),
                ),
            ]
        };
        // Nothing in the panel: nothing R2 reaches the server.
        let env = build_env(inherited(), &DesktopConfig::default(), &[]);
        assert!(
            !env.keys().any(|k| k.starts_with("CLOUDFLARE_R2_")),
            "{env:?}"
        );

        let config = DesktopConfig {
            cloudflare_r2: CloudflareR2Config {
                account_id: "0123456789abcdef0123456789abcdef".into(),
                jurisdiction: Some("eu".into()),
                bucket: "wardrobe-backup".into(),
                prefix: "wardrobe".into(),
            },
            overrides: vec![OverrideEntry {
                key: "CLOUDFLARE_R2_ENDPOINT".into(),
                value: "http://127.0.0.1:9000".into(),
            }],
            ..Default::default()
        };
        let secrets = vec![
            (
                "CLOUDFLARE_R2_ACCESS_KEY_ID".to_string(),
                "0123456789abcdef0123456789abcdef".to_string(),
            ),
            (
                "CLOUDFLARE_R2_SECRET_ACCESS_KEY".to_string(),
                "f".repeat(64),
            ),
        ];
        let env = build_env(inherited(), &config, &secrets);
        for key in R2_ENV_KEYS {
            assert!(env.contains_key(key), "{key}");
        }
        assert_eq!(
            env["CLOUDFLARE_R2_ACCOUNT_ID"],
            "0123456789abcdef0123456789abcdef"
        );
        assert_eq!(env["CLOUDFLARE_R2_JURISDICTION"], "eu");
        assert_eq!(
            env["CLOUDFLARE_R2_ACCESS_KEY_ID"],
            "0123456789abcdef0123456789abcdef"
        );
        assert_eq!(env["CLOUDFLARE_R2_SECRET_ACCESS_KEY"], "f".repeat(64));
        // The endpoint comes from the panel's override, never the environment.
        assert_eq!(env["CLOUDFLARE_R2_ENDPOINT"], "http://127.0.0.1:9000");

        // Credentials alone are exported (the server reports "incomplete").
        let env = build_env(vec![], &DesktopConfig::default(), &secrets);
        assert!(env.contains_key("CLOUDFLARE_R2_SECRET_ACCESS_KEY"));
        assert!(!env.contains_key("CLOUDFLARE_R2_ACCOUNT_ID"));
    }

    #[test]
    fn local_json_request_posts_with_a_same_origin_header() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buffer = [0u8; 1024];
            // Read until the two-byte body `{}` has arrived.
            while !request.ends_with(b"{}") {
                let read = stream.read(&mut buffer).unwrap();
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
            }
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"verification\":{\"ok\":true}}")
                .unwrap();
            String::from_utf8(request).unwrap()
        });
        let (status, body) = local_json_request(
            port,
            "/api/cloudflare-r2/verify",
            Some("{}"),
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(status, 200);
        assert_eq!(body, "{\"verification\":{\"ok\":true}}");
        let request = server.join().unwrap();
        assert!(
            request.starts_with("POST /api/cloudflare-r2/verify HTTP/1.0\r\n"),
            "{request}"
        );
        assert!(request.contains(&format!("\r\nHost: 127.0.0.1:{port}\r\n")));
        assert!(request.contains(&format!("\r\nOrigin: http://127.0.0.1:{port}\r\n")));
        assert!(request.contains("\r\nContent-Length: 2\r\n"));

        // Nothing listening: None, not a panic.
        let closed = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let free = closed.local_addr().unwrap().port();
        drop(closed);
        assert!(local_json_request(
            free,
            "/api/cloudflare-r2/status",
            None,
            Duration::from_secs(1)
        )
        .is_none());
    }

    #[test]
    fn import_outcomes_from_cli_output() {
        let to = Path::new("/u/data");
        let ok = parse_import_output(
            Some(0),
            "{\"files\":3,\"bytes\":1200,\"warnings\":[\"w\"],\"to\":\"/u/data\",\"backup\":null}\n",
            "",
            to,
        );
        assert_eq!(
            ok,
            ImportOutcome::Imported {
                files: 3,
                bytes: 1200,
                warnings: vec!["w".into()],
                to: "/u/data".into(),
                backup: None
            }
        );
        let json = serde_json::to_value(&ok).unwrap();
        assert_eq!(json["status"], "imported");
        let populated = parse_import_output(
            Some(3),
            "",
            "{\"error\":{\"code\":\"target_populated\",\"message\":\"already a wardrobe\"}}\n",
            to,
        );
        assert!(
            matches!(populated, ImportOutcome::TargetPopulated { ref message, .. } if message == "already a wardrobe")
        );
        assert_eq!(
            serde_json::to_value(&populated).unwrap()["status"],
            "targetPopulated"
        );
        let invalid = parse_import_output(
            Some(2),
            "",
            "{\"error\":{\"code\":\"archive_invalid\",\"message\":\"bad\",\"errors\":[\"missing a.png\"],\"historicalMissing\":[]}}\n",
            to,
        );
        assert_eq!(
            invalid,
            ImportOutcome::Failed {
                exit_code: Some(2),
                code: "archive_invalid".into(),
                message: "bad".into(),
                errors: vec!["missing a.png".into()]
            }
        );
        let usage = parse_import_output(Some(2), "", "Unknown option '--x'\n\nUsage: ...\n", to);
        assert!(
            matches!(usage, ImportOutcome::Failed { ref code, ref message, .. } if code == "usage" && message.starts_with("Unknown option"))
        );
        let crashed = parse_import_output(Some(0), "not json", "", to);
        assert!(matches!(crashed, ImportOutcome::Failed { .. }));
    }

    fn strings(args: &[OsString]) -> Vec<String> {
        args.iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn backup_subcommand_args() {
        let layout = ServerLayout::Bundled {
            resource_dir: PathBuf::from("/app/res"),
        };
        let script = layout.script().display().to_string();
        let to = Path::new("/u/backups/wardrobe-backup-20261202-101500.zip");
        let data = Path::new("/u/data");
        assert_eq!(
            strings(&export_data_args(&layout, to, data, false, false)),
            vec![
                script.as_str(),
                "export-data",
                "--to",
                "/u/backups/wardrobe-backup-20261202-101500.zip",
                "--data-dir",
                "/u/data",
                "--source",
                "desktop",
                "--force",
                "--progress",
            ]
        );
        let with_settings = strings(&export_data_args(&layout, to, data, true, false));
        assert_eq!(with_settings.last().unwrap(), "--settings");
        assert!(!with_settings.iter().any(|a| a.contains("passphrase")));
        // Secrets imply settings; the passphrase itself goes to stdin.
        let with_secrets = strings(&export_data_args(&layout, to, data, false, true));
        assert_eq!(
            &with_secrets[with_secrets.len() - 3..],
            ["--settings", "--secrets", "--passphrase-stdin"]
        );

        let from = Path::new("/u/Downloads/wardrobe-backup.ZIP");
        assert_eq!(
            strings(&backup_inspect_args(&layout, from, false, None)),
            vec![
                script.as_str(),
                "backup-inspect",
                "--from",
                "/u/Downloads/wardrobe-backup.ZIP"
            ]
        );
        let out = Path::new("/cfg/backup-settings/settings-x.json");
        assert_eq!(
            &strings(&backup_inspect_args(&layout, from, true, Some(out)))[4..],
            [
                "--passphrase-stdin",
                "--settings-out",
                "/cfg/backup-settings/settings-x.json"
            ]
        );

        // A folder: no new flag but --progress; a zip: --settings skip too.
        let folder = strings(&import_data_args(
            &layout,
            Path::new("/u/old-data"),
            data,
            false,
        ));
        assert_eq!(
            folder,
            vec![
                script.as_str(),
                "import-data",
                "--from",
                "/u/old-data",
                "--to",
                "/u/data",
                "--progress"
            ]
        );
        let zip = strings(&import_data_args(&layout, from, data, true));
        assert_eq!(&zip[6..], ["--replace", "--settings", "skip", "--progress"]);
        assert!(is_zip_path(from) && !is_zip_path(Path::new("/u/data.zip.d/x")));
    }

    #[test]
    fn progress_lines_are_split_from_errors() {
        let stderr = concat!(
            "{\"progress\":{\"phase\":\"extracting\",\"files\":10,\"doneFiles\":3,\"bytes\":1000,\"doneBytes\":300}}\n",
            "{\"progress\":{\"phase\":\"placing\",\"files\":10,\"doneFiles\":10,\"bytes\":1000,\"doneBytes\":1000}}\n",
            "{\"error\":{\"code\":\"target_busy\",\"message\":\"in use\"}}\n",
        );
        let (progress, rest) = split_progress(stderr);
        assert_eq!(progress.len(), 2);
        assert_eq!(
            progress[0],
            CliProgress {
                phase: "extracting".into(),
                files: 10,
                done_files: 3,
                bytes: 1000,
                done_bytes: 300
            }
        );
        assert_eq!(
            rest,
            "{\"error\":{\"code\":\"target_busy\",\"message\":\"in use\"}}\n"
        );
        assert_eq!(parse_progress_line("not json"), None);
        assert_eq!(parse_progress_line("{\"error\":{}}"), None);
        // A run of progress lines alone is never read as an error.
        let only_progress = parse_import_output(
            Some(1),
            "",
            &stderr[..stderr.rfind("{\"error").unwrap()],
            Path::new("/u/data"),
        );
        assert!(
            matches!(only_progress, ImportOutcome::Failed { ref code, ref message, .. } if code == "import_failed" && message.contains("without a message")),
            "{only_progress:?}"
        );
        let json = serde_json::to_value(&progress[1]).unwrap();
        assert_eq!(json["doneBytes"], 1000);
    }

    #[test]
    fn import_errors_of_a_backup_are_in_english() {
        let to = Path::new("/u/data");
        let invalid = parse_import_output(
            Some(2),
            "",
            "{\"progress\":{\"phase\":\"extracting\"}}\n{\"error\":{\"code\":\"backup_invalid\",\"message\":\"Il file non è un backup Wardrobe valido o è danneggiato.\",\"retryable\":false,\"errors\":[\"data/a.png: hash mismatch\"]}}\n",
            to,
        );
        assert_eq!(
            invalid,
            ImportOutcome::Failed {
                exit_code: Some(2),
                code: "backup_invalid".into(),
                message: "This file is not a valid Wardrobe backup, or it is damaged.".into(),
                errors: vec!["data/a.png: hash mismatch".into()],
            }
        );
        let space = parse_import_output(
            Some(1),
            "",
            "{\"error\":{\"code\":\"insufficient_space\",\"message\":\"Spazio\",\"requiredBytes\":2147483648,\"availableBytes\":1048576}}\n",
            to,
        );
        assert!(
            matches!(&space, ImportOutcome::Failed { message, errors, .. } if message == "There is not enough free disk space." && errors == &vec!["Needed 2.0 GB, 1.0 MB available.".to_string()]),
            "{space:?}"
        );
        // A summary with the new fields still parses.
        let ok = parse_import_output(
            Some(0),
            "{\"files\":2,\"bytes\":10,\"warnings\":[],\"to\":\"/u/data\",\"backup\":null,\"archiveGeneration\":10,\"source\":{\"kind\":\"backup\",\"backupId\":\"x\"},\"settings\":null}\n",
            "{\"progress\":{\"phase\":\"placing\"}}\n",
            to,
        );
        assert!(
            matches!(ok, ImportOutcome::Imported { files: 2, .. }),
            "{ok:?}"
        );
    }

    #[test]
    fn export_outcomes_from_cli_output() {
        let to = Path::new("/u/backups/b.zip");
        let ok = parse_export_output(
            Some(0),
            "{\"ok\":true,\"to\":\"/u/backups/b.zip\",\"backupId\":\"0b1c\",\"files\":3,\"bytes\":1200,\"zipBytes\":2000,\"settings\":{\"config\":[\"AI_PROVIDER\"],\"secrets\":[\"OPENAI_API_KEY\"]},\"warnings\":[\"w\"]}\n",
            "{\"progress\":{\"phase\":\"writing\",\"files\":5,\"doneFiles\":5,\"bytes\":2000,\"doneBytes\":2000}}\n",
            to,
        );
        assert_eq!(
            ok,
            ExportOutcome::Exported {
                to: "/u/backups/b.zip".into(),
                backup_id: "0b1c".into(),
                files: 3,
                bytes: 1200,
                zip_bytes: 2000,
                settings: Some(ExportedSettings {
                    config: vec!["AI_PROVIDER".into()],
                    secrets: vec!["OPENAI_API_KEY".into()],
                }),
                warnings: vec!["w".into()],
            }
        );
        let json = serde_json::to_value(&ok).unwrap();
        assert_eq!(json["status"], "exported");
        assert_eq!(json["zipBytes"], 2000);
        assert_eq!(json["settings"]["secrets"][0], "OPENAI_API_KEY");

        let invalid = parse_export_output(
            Some(2),
            "",
            "{\"error\":{\"errors\":[\"Missing image imported/a.png\"],\"code\":\"archive_invalid\",\"message\":\"L'archivio locale non è valido\",\"retryable\":false}}\n",
            to,
        );
        assert_eq!(
            invalid,
            ExportOutcome::Failed {
                exit_code: Some(2),
                code: "archive_invalid".into(),
                message: "The wardrobe in the data directory is not valid. Fix the problems listed below, then export again.".into(),
                errors: vec!["Missing image imported/a.png".into()],
            }
        );
        let unportable = parse_export_output(
            Some(2),
            "",
            "{\"error\":{\"paths\":[{\"path\":\"imported/CON.png\",\"reason\":\"reserved_name\"},{\"path\":5}],\"code\":\"backup_unportable_path\",\"message\":\"x\"}}\n",
            to,
        );
        assert!(
            matches!(&unportable, ExportOutcome::Failed { errors, .. } if errors == &vec!["imported/CON.png (reserved_name)".to_string()]),
            "{unportable:?}"
        );
        let inside = parse_export_output(
            Some(2),
            "",
            "{\"error\":{\"reason\":\"destination_inside_data_dir\",\"code\":\"invalid_request\",\"message\":\"Richiesta non valida.\"}}\n",
            to,
        );
        assert!(
            matches!(&inside, ExportOutcome::Failed { message, .. } if message == "Choose a location outside the data directory."),
            "{inside:?}"
        );
        let exists = parse_export_output(
            Some(3),
            "",
            "{\"error\":{\"code\":\"target_exists\",\"message\":\"La destinazione esiste già.\"}}\n",
            to,
        );
        assert!(
            matches!(&exists, ExportOutcome::Failed { exit_code: Some(3), code, message, .. } if code == "target_exists" && message == "The destination already exists."),
            "{exists:?}"
        );
        let malformed = parse_export_output(Some(0), "not json\n{\"ok\":false}\n", "", to);
        assert!(
            matches!(&malformed, ExportOutcome::Failed { code, .. } if code == "export_failed"),
            "{malformed:?}"
        );
        let crashed = parse_export_output(Some(1), "", "node:internal boom\n    at x\n", to);
        assert!(
            matches!(&crashed, ExportOutcome::Failed { message, errors, .. } if message == "node:internal boom" && errors.len() == 1),
            "{crashed:?}"
        );
    }

    #[test]
    fn inspect_outcomes_from_cli_output() {
        let ok = parse_inspect_output(
            Some(0),
            concat!(
                "{\"ok\":true,\"backup\":{\"backupId\":\"b1\",\"createdAt\":\"2026-12-02T10:15:00.000Z\",\"appVersion\":\"0.2.0\",\"source\":\"web\"},",
                "\"archive\":{\"files\":12,\"bytes\":4096,\"archiveGeneration\":7,\"aiMode\":\"test\"},",
                "\"settings\":{\"config\":{\"AI_PROVIDER\":\"gemini\"},\"secretNames\":[\"GEMINI_API_KEY_TEST\"],\"passphrase\":\"required\",\"invalid\":[{\"key\":\"OPENAI_VISION_MODEL\",\"reason\":\"invalid_value\"}]}}\n"
            ),
            "",
        );
        let InspectOutcome::Inspected {
            backup,
            archive,
            settings,
        } = &ok
        else {
            panic!("{ok:?}");
        };
        assert_eq!(backup.app_version, "0.2.0");
        assert_eq!(archive.ai_mode.as_deref(), Some("test"));
        assert_eq!(archive.archive_generation, 7);
        let settings = settings.as_ref().unwrap();
        assert_eq!(settings.config["AI_PROVIDER"], "gemini");
        assert_eq!(settings.passphrase, "required");
        assert_eq!(settings.invalid[0].key, "OPENAI_VISION_MODEL");
        let json = serde_json::to_value(&ok).unwrap();
        assert_eq!(json["status"], "inspected");
        assert_eq!(json["settings"]["secretNames"][0], "GEMINI_API_KEY_TEST");
        assert_eq!(json["archive"]["aiMode"], "test");

        let none = parse_inspect_output(
            Some(0),
            "{\"ok\":true,\"backup\":{\"backupId\":\"b1\",\"createdAt\":\"x\",\"appVersion\":\"0.2.0\",\"source\":\"cli\"},\"archive\":{\"files\":1,\"bytes\":3,\"archiveGeneration\":0,\"aiMode\":null},\"settings\":null}\n",
            "",
        );
        assert!(matches!(
            none,
            InspectOutcome::Inspected { settings: None, .. }
        ));

        let wrong = parse_inspect_output(
            Some(2),
            "",
            "{\"error\":{\"code\":\"passphrase_invalid\",\"message\":\"Passphrase errata.\",\"retryable\":false}}\n",
        );
        assert_eq!(
            wrong,
            InspectOutcome::Failed {
                exit_code: Some(2),
                code: "passphrase_invalid".into(),
                message: "Wrong passphrase.".into(),
                errors: vec![],
            }
        );
        let future = parse_inspect_output(
            Some(2),
            "",
            "{\"error\":{\"code\":\"backup_unsupported\",\"message\":\"x\"}}\n",
        );
        assert!(
            matches!(future, InspectOutcome::Failed { ref message, .. } if message.contains("newer version"))
        );
        let malformed = parse_inspect_output(Some(0), "{\"ok\":true}\n", "");
        assert!(
            matches!(malformed, InspectOutcome::Failed { ref code, .. } if code == "inspect_failed")
        );
    }

    #[test]
    fn sizes_and_durations_for_messages() {
        assert_eq!(format_size(512), "512 B");
        assert_eq!(format_size(1536), "1.5 KB");
        assert_eq!(format_size(5 * 1024 * 1024 * 1024), "5.0 GB");
        assert_eq!(minutes(IMPORT_IDLE_TIMEOUT), "5 minutes");
        assert_eq!(minutes(CLI_MAX_DURATION), "6 hours");
        assert!(
            stopped_message("The import", CliEnd::Idle, IMPORT_IDLE_TIMEOUT)
                .contains("no progress for 5 minutes")
        );
    }
}
