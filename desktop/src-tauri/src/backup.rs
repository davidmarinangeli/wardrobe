//! Settings carried by a local backup file (docs/local-backup-feature-04.md).
//!
//! A backup names its settings by environment variable, in three groups
//! (`ai`, `google-drive`, `cloudflare-r2`), exactly as
//! `shared/portable-settings.mjs` does; the names here are checked against
//! `shared/fixtures/portable-settings.json`. On import the desktop app maps
//! them onto `config.json` and the keychain ("Mappatura sul desktop" in
//! docs/local-backup-implementation.md):
//!
//! - `AI_PROVIDER` → `provider`; the other `ai` configuration keys →
//!   `overrides` (merged per key); the AI keys → keychain.
//! - `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_FOLDER_ID` → `google_drive` (the
//!   redirect URI stays the local one); the client secret → keychain.
//! - `CLOUDFLARE_R2_*` destination → `cloudflare_r2`; the credential pair →
//!   keychain, together.
//!
//! [`plan_settings`] decides, before the server stops, what each chosen group
//! would change and refuses a group that does not fit this app;
//! [`apply_settings`] then applies the plan one group at a time, each whole or
//! not at all, on a config value and a secret store (no Tauri state), so it is
//! tested with `MemorySecretStore`.
//!
//! Secret values never appear in `Debug` output, errors or reports here: only
//! names and group ids.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::hash::{BuildHasher, Hasher};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::{
    normalize_r2_field, validate_overrides, validate_r2_field, CloudflareR2Patch, ConfigPatch,
    DesktopConfig, GoogleDrivePatch, OverrideEntry, PROVIDERS,
};
use crate::secrets::{self, SecretStore};
use crate::sidecar::{InspectedSettings, InvalidSetting};

pub const GROUP_AI: &str = "ai";
pub const GROUP_DRIVE: &str = "google-drive";
pub const GROUP_R2: &str = "cloudflare-r2";
/// The settings groups, in display order.
pub const SETTINGS_GROUPS: [&str; 3] = [GROUP_AI, GROUP_DRIVE, GROUP_R2];

/// Non-secret `ai` keys (`PORTABLE_CONFIG_KEYS.ai`).
pub const AI_CONFIG_KEYS: [&str; 37] = [
    "AI_PROVIDER",
    "OPENAI_VISION_MODEL",
    "OPENAI_IMAGE_MODEL",
    "OPENAI_IMAGE_QUALITY",
    "OPENAI_IMAGE_ROUTE",
    "OPENAI_RESPONSES_MODEL",
    "OPENAI_IMAGE_INPUT_FIDELITY",
    "OPENAI_GARMENT_MODEL",
    "OPENAI_MODELED_MODEL",
    "OPENAI_MODELED_PREMIUM_MODEL",
    "OPENAI_MODELED_QUALITY",
    "OPENAI_MODELED_PREMIUM_QUALITY",
    "OPENAI_JUDGE_MODEL",
    "OPENROUTER_VISION_MODEL",
    "OPENROUTER_IMAGE_MODEL",
    "OPENROUTER_IMAGE_QUALITY",
    "OPENROUTER_GARMENT_MODEL",
    "OPENROUTER_MODELED_MODEL",
    "OPENROUTER_MODELED_QUALITY",
    "OPENROUTER_MODELED_PREMIUM_MODEL",
    "OPENROUTER_MODELED_PREMIUM_QUALITY",
    "OPENROUTER_SUGGESTIONS_MODEL",
    "GEMINI_VISION_MODEL",
    "GEMINI_IMAGE_MODEL",
    "GEMINI_IMAGE_SIZE",
    "GEMINI_MODELED_MODEL",
    "GEMINI_MODELED_PREMIUM_MODEL",
    "GEMINI_SUGGESTIONS_MODEL",
    "GEMINI_JUDGE_MODEL",
    "MINIMAX_IMAGE_MODEL",
    "MINIMAX_GARMENT_MODEL",
    "MINIMAX_MODELED_MODEL",
    "MINIMAX_MODELED_PREMIUM_MODEL",
    "MINIMAX_IMAGE_RESPONSE_FORMAT",
    "MINIMAX_IMAGE_ASPECT_RATIO",
    "MINIMAX_PROMPT_OPTIMIZER",
    "MINIMAX_IMAGE_SEED",
];
pub const DRIVE_CONFIG_KEYS: [&str; 2] = ["GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_FOLDER_ID"];
pub const R2_CONFIG_KEYS: [&str; 4] = [
    "CLOUDFLARE_R2_ACCOUNT_ID",
    "CLOUDFLARE_R2_JURISDICTION",
    "CLOUDFLARE_R2_BUCKET",
    "CLOUDFLARE_R2_PREFIX",
];
/// Secret `ai` keys: the provider keys the keychain holds.
pub const AI_SECRET_KEYS: [&str; 5] = secrets::PROVIDER_KEY_NAMES;
pub const DRIVE_SECRET_KEYS: [&str; 1] = ["GOOGLE_DRIVE_CLIENT_SECRET"];
pub const R2_SECRET_KEYS: [&str; 2] = secrets::R2_SECRET_NAMES;
/// Names that never travel in a backup (`*` = any run of `A-Z`, `0-9`, `_`).
pub const NEVER_PORTABLE_PATTERNS: [&str; 6] = [
    "WARDROBE_*",
    "NODE_*",
    "*_API_BASE_URL",
    "CLOUDFLARE_R2_ENDPOINT",
    "GOOGLE_DRIVE_REDIRECT_URI",
    "GEMINI_API_KEY",
];
pub const MAX_CONFIG_VALUE_LENGTH: usize = 512;
pub const MAX_SECRET_VALUE_LENGTH: usize = 4096;
pub const MAX_DRIVE_CLIENT_SECRET_LENGTH: usize = 1024;

/// Panel label of a group.
pub fn group_label(group: &str) -> &'static str {
    match group {
        GROUP_AI => "AI",
        GROUP_DRIVE => "Google Drive",
        GROUP_R2 => "Cloudflare R2",
        _ => "Unknown",
    }
}

pub fn config_keys(group: &str) -> &'static [&'static str] {
    match group {
        GROUP_AI => &AI_CONFIG_KEYS,
        GROUP_DRIVE => &DRIVE_CONFIG_KEYS,
        GROUP_R2 => &R2_CONFIG_KEYS,
        _ => &[],
    }
}

pub fn secret_keys(group: &str) -> &'static [&'static str] {
    match group {
        GROUP_AI => &AI_SECRET_KEYS,
        GROUP_DRIVE => &DRIVE_SECRET_KEYS,
        GROUP_R2 => &R2_SECRET_KEYS,
        _ => &[],
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingKind {
    Config,
    Secret,
    Never,
    Unknown,
}

impl SettingKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SettingKind::Config => "config",
            SettingKind::Secret => "secret",
            SettingKind::Never => "never",
            SettingKind::Unknown => "unknown",
        }
    }
}

/// `*` matches any run (also empty) of `A-Z`, `0-9` and `_`.
fn glob_matches(pattern: &str, key: &str) -> bool {
    fn allowed(c: u8) -> bool {
        c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_'
    }
    fn go(pattern: &[u8], key: &[u8]) -> bool {
        match pattern.split_first() {
            None => key.is_empty(),
            Some((b'*', rest)) => {
                (0..=key.len()).any(|i| key[..i].iter().all(|c| allowed(*c)) && go(rest, &key[i..]))
            }
            Some((c, rest)) => key.first() == Some(c) && go(rest, &key[1..]),
        }
    }
    go(pattern.as_bytes(), key.as_bytes())
}

/// Kind and group of a variable name, like `classifySettingKey`/`groupOfKey`.
pub fn classify_setting_key(key: &str) -> (SettingKind, Option<&'static str>) {
    for group in SETTINGS_GROUPS {
        if config_keys(group).contains(&key) {
            return (SettingKind::Config, Some(group));
        }
        if secret_keys(group).contains(&key) {
            return (SettingKind::Secret, Some(group));
        }
    }
    if NEVER_PORTABLE_PATTERNS
        .iter()
        .any(|pattern| glob_matches(pattern, key))
    {
        return (SettingKind::Never, None);
    }
    (SettingKind::Unknown, None)
}

/// The R2 field name of a `CLOUDFLARE_R2_*` key.
fn r2_field(key: &str) -> Option<&'static str> {
    Some(match key {
        "CLOUDFLARE_R2_ACCOUNT_ID" => "accountId",
        "CLOUDFLARE_R2_JURISDICTION" => "jurisdiction",
        "CLOUDFLARE_R2_BUCKET" => "bucket",
        "CLOUDFLARE_R2_PREFIX" => "prefix",
        "CLOUDFLARE_R2_ACCESS_KEY_ID" => "accessKeyId",
        "CLOUDFLARE_R2_SECRET_ACCESS_KEY" => "secretAccessKey",
        _ => return None,
    })
}

/// JavaScript's `String.prototype.trim` also strips the byte order mark.
fn is_js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

/// `None` when `value` is acceptable for `key`, otherwise the reason code of
/// `portableValueError` (`unknown_key`, `not_a_string`, `empty`, `multiline`,
/// `too_long`, `invalid_value`). Lengths count UTF-16 code units, as in JS.
pub fn portable_value_error(key: &str, value: &Value) -> Option<&'static str> {
    let kind = classify_setting_key(key).0;
    if kind != SettingKind::Config && kind != SettingKind::Secret {
        return Some("unknown_key");
    }
    let Some(value) = value.as_str() else {
        return Some("not_a_string");
    };
    if value.is_empty() {
        return Some("empty");
    }
    if value.contains(['\r', '\n']) {
        return Some("multiline");
    }
    let max = if key == "GOOGLE_DRIVE_CLIENT_SECRET" {
        MAX_DRIVE_CLIENT_SECRET_LENGTH
    } else if kind == SettingKind::Secret {
        MAX_SECRET_VALUE_LENGTH
    } else {
        MAX_CONFIG_VALUE_LENGTH
    };
    if value.encode_utf16().count() > max {
        return Some("too_long");
    }
    if value.contains('\0')
        || value.trim_matches(is_js_space) != value
        || value.contains('#')
        || value.starts_with(['"', '\'', '`'])
    {
        return Some("invalid_value");
    }
    let ok = if key == "AI_PROVIDER" {
        PROVIDERS.contains(&value)
    } else if let Some(field) = r2_field(key) {
        let normalized = normalize_r2_field(field, value);
        !normalized.is_empty() && validate_r2_field(field, &normalized).is_ok()
    } else if key == "GOOGLE_DRIVE_FOLDER_ID" {
        (5..=200).contains(&value.len())
            && value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    } else if key == "GOOGLE_DRIVE_CLIENT_ID" {
        !value.chars().any(is_js_space)
    } else {
        true
    };
    if ok {
        None
    } else {
        Some("invalid_value")
    }
}

// ---------------------------------------------------------------------------
// The settings of one backup
// ---------------------------------------------------------------------------

/// What `backup-inspect --settings-out` wrote: configuration values and
/// secrets by variable name, plus the configuration keys the CLI refused
/// (`invalid`, from its summary). `Debug` shows secret names only.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct PortableSettings {
    pub config: BTreeMap<String, String>,
    pub secrets: BTreeMap<String, String>,
    pub invalid: Vec<InvalidSetting>,
}

impl fmt::Debug for PortableSettings {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PortableSettings")
            .field("config", &self.config)
            .field("secrets", &self.secrets.keys().collect::<Vec<_>>())
            .field("invalid", &self.invalid)
            .finish()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SettingsFile {
    config: BTreeMap<String, Value>,
    secrets: BTreeMap<String, Value>,
}

impl PortableSettings {
    /// Parses the `--settings-out` file. Every key must be a portable
    /// configuration key in `config` and a secret in `secrets`, with a
    /// string value; the error names the key, never a value.
    pub fn parse(text: &str, invalid: Vec<InvalidSetting>) -> Result<Self, String> {
        let file: SettingsFile = serde_json::from_str(text).map_err(|_| {
            "The settings read from the backup have an unexpected shape.".to_string()
        })?;
        let mut settings = PortableSettings {
            invalid,
            ..Default::default()
        };
        for (half, values, expected) in [
            ("config", file.config, SettingKind::Config),
            ("secrets", file.secrets, SettingKind::Secret),
        ] {
            for (key, value) in values {
                if classify_setting_key(&key).0 != expected {
                    return Err(format!(
                        "The settings read from the backup list {key} under {half}."
                    ));
                }
                let Value::String(value) = value else {
                    return Err(format!("The backup setting {key} is not text."));
                };
                match expected {
                    SettingKind::Config => settings.config.insert(key, value),
                    _ => settings.secrets.insert(key, value),
                };
            }
        }
        Ok(settings)
    }

    /// The groups with at least one value or refused key in this backup.
    pub fn groups(&self) -> Vec<&'static str> {
        SETTINGS_GROUPS
            .into_iter()
            .filter(|group| {
                let keys = config_keys(group);
                let secret = secret_keys(group);
                self.config.keys().any(|k| keys.contains(&k.as_str()))
                    || self.secrets.keys().any(|k| secret.contains(&k.as_str()))
                    || self
                        .invalid
                        .iter()
                        .any(|i| keys.contains(&i.key.as_str()) || secret.contains(&i.key.as_str()))
            })
            .collect()
    }
}

/// What applying the chosen groups would change. `Debug` shows secret names
/// only. Built by [`plan_settings`], applied by [`apply_settings`].
#[derive(Clone, Default, PartialEq, Eq)]
pub struct SettingsPlan {
    /// Every config change of the groups in `groups` (disjoint per group:
    /// `provider` and `overrides` for `ai`, `google_drive`, `cloudflare_r2`).
    pub patch: ConfigPatch,
    /// Keychain entries by name, except the R2 pair.
    pub secrets: Vec<(String, String)>,
    /// The R2 Access Key ID and Secret Access Key, written together.
    pub r2_credentials: Option<(String, String)>,
    /// The groups that will be applied, in `SETTINGS_GROUPS` order.
    pub groups: Vec<String>,
    /// Chosen groups that cannot be applied: `(group, reason)`.
    pub skipped: Vec<(String, String)>,
}

impl fmt::Debug for SettingsPlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SettingsPlan")
            .field("patch", &self.patch)
            .field(
                "secrets",
                &self
                    .secrets
                    .iter()
                    .map(|(name, _)| name)
                    .collect::<Vec<_>>(),
            )
            .field("r2_credentials", &self.r2_credentials.is_some())
            .field("groups", &self.groups)
            .field("skipped", &self.skipped)
            .finish()
    }
}

/// One group's part of a plan: the config patch and its secrets.
struct GroupPart {
    patch: ConfigPatch,
    secrets: Vec<(String, String)>,
    r2_credentials: Option<(String, String)>,
}

fn invalid_reason(key: &str, reason: &str) -> String {
    format!("{key} has a value this app cannot use ({reason})")
}

/// The overrides after merging `entries` into `current`: an existing key
/// keeps its place and takes the new value, a new key is appended.
fn merge_overrides(
    current: &[OverrideEntry],
    entries: &[(&String, &String)],
) -> Vec<OverrideEntry> {
    let mut merged = current.to_vec();
    for (key, value) in entries {
        match merged.iter_mut().find(|entry| &entry.key == *key) {
            Some(entry) => entry.value = (*value).clone(),
            None => merged.push(OverrideEntry {
                key: (*key).clone(),
                value: (*value).clone(),
            }),
        }
    }
    merged
}

/// The part of `group`, or the reason it cannot be applied to `config`.
fn plan_group(
    config: &DesktopConfig,
    settings: &PortableSettings,
    group: &str,
) -> Result<GroupPart, String> {
    let keys = config_keys(group);
    let secret_names = secret_keys(group);
    if let Some(invalid) = settings
        .invalid
        .iter()
        .find(|i| keys.contains(&i.key.as_str()) || secret_names.contains(&i.key.as_str()))
    {
        return Err(invalid_reason(&invalid.key, &invalid.reason));
    }
    let values: Vec<(&String, &String)> = settings
        .config
        .iter()
        .filter(|(key, _)| keys.contains(&key.as_str()))
        .collect();
    let group_secrets: Vec<(&String, &String)> = settings
        .secrets
        .iter()
        .filter(|(key, _)| secret_names.contains(&key.as_str()))
        .collect();
    if values.is_empty() && group_secrets.is_empty() {
        return Err(format!(
            "this backup has no {} settings",
            group_label(group)
        ));
    }
    for (key, value) in values.iter().chain(group_secrets.iter()) {
        if let Some(reason) = portable_value_error(key, &Value::String((*value).clone())) {
            return Err(invalid_reason(key, reason));
        }
    }
    let value = |key: &str| settings.config.get(key).cloned();
    let mut part = GroupPart {
        patch: ConfigPatch::default(),
        secrets: Vec::new(),
        r2_credentials: None,
    };
    match group {
        GROUP_AI => {
            if let Some(provider) = value("AI_PROVIDER") {
                if !PROVIDERS.contains(&provider.as_str()) {
                    return Err(format!(
                        "the provider {provider:?} is not one this app supports"
                    ));
                }
                part.patch.provider = Some(provider);
            }
            let overrides: Vec<(&String, &String)> = values
                .iter()
                .filter(|(key, _)| key.as_str() != "AI_PROVIDER")
                .copied()
                .collect();
            if !overrides.is_empty() {
                let merged = merge_overrides(&config.overrides, &overrides);
                validate_overrides(&merged)?;
                part.patch.overrides = Some(merged);
            }
            part.secrets = group_secrets
                .iter()
                .map(|(k, v)| ((*k).clone(), (*v).clone()))
                .collect();
        }
        GROUP_DRIVE => {
            let client_id = value("GOOGLE_DRIVE_CLIENT_ID");
            let folder_id = value("GOOGLE_DRIVE_FOLDER_ID");
            if client_id.is_some() || folder_id.is_some() {
                part.patch.google_drive = Some(GoogleDrivePatch {
                    client_id,
                    folder_id,
                    // The redirect URI is this computer's: never from a backup.
                    redirect_uri: None,
                });
            }
            part.secrets = group_secrets
                .iter()
                .map(|(k, v)| ((*k).clone(), (*v).clone()))
                .collect();
        }
        GROUP_R2 => {
            let fields = [
                value("CLOUDFLARE_R2_ACCOUNT_ID"),
                value("CLOUDFLARE_R2_JURISDICTION"),
                value("CLOUDFLARE_R2_BUCKET"),
                value("CLOUDFLARE_R2_PREFIX"),
            ];
            if fields.iter().any(Option::is_some) {
                let [account_id, jurisdiction, bucket, prefix] = fields;
                part.patch.cloudflare_r2 = Some(CloudflareR2Patch {
                    account_id,
                    jurisdiction,
                    bucket,
                    prefix,
                });
            }
            let id = settings.secrets.get(secrets::R2_ACCESS_KEY_ID);
            let secret = settings.secrets.get(secrets::R2_SECRET_ACCESS_KEY);
            match (id, secret) {
                (Some(id), Some(secret)) => {
                    for (field, raw) in [("accessKeyId", id), ("secretAccessKey", secret)] {
                        validate_r2_field(field, &normalize_r2_field(field, raw))?;
                    }
                    part.r2_credentials = Some((id.clone(), secret.clone()));
                }
                (None, None) => {}
                _ => return Err("the Cloudflare R2 credential pair is incomplete".into()),
            }
        }
        other => return Err(format!("unknown settings group {other:?}")),
    }
    // The config half must be valid on this app's current configuration.
    config.apply(part.patch.clone())?;
    Ok(part)
}

/// Plans applying `groups` of `settings` onto `config`: one config patch,
/// the keychain entries, and the groups refused with a reason (an unknown
/// group, a group the backup does not have, a refused or invalid value, a
/// provider this app does not know, an override it does not accept, an
/// incomplete R2 credential pair). Pure: nothing is written.
pub fn plan_settings(
    config: &DesktopConfig,
    settings: &PortableSettings,
    groups: &[String],
) -> SettingsPlan {
    let mut plan = SettingsPlan::default();
    let chosen: BTreeSet<&str> = groups.iter().map(String::as_str).collect();
    for group in &chosen {
        if !SETTINGS_GROUPS.contains(group) {
            plan.skipped
                .push(((*group).to_string(), "unknown settings group".into()));
        }
    }
    for group in SETTINGS_GROUPS {
        if !chosen.contains(group) {
            continue;
        }
        match plan_group(config, settings, group) {
            Ok(part) => {
                merge_patch(&mut plan.patch, part.patch);
                plan.secrets.extend(part.secrets);
                if part.r2_credentials.is_some() {
                    plan.r2_credentials = part.r2_credentials;
                }
                plan.groups.push(group.to_string());
            }
            Err(reason) => plan.skipped.push((group.to_string(), reason)),
        }
    }
    plan
}

/// Copies the fields `part` sets into `into` (the groups' fields are disjoint).
fn merge_patch(into: &mut ConfigPatch, part: ConfigPatch) {
    if part.provider.is_some() {
        into.provider = part.provider;
    }
    if part.overrides.is_some() {
        into.overrides = part.overrides;
    }
    if part.google_drive.is_some() {
        into.google_drive = part.google_drive;
    }
    if part.cloudflare_r2.is_some() {
        into.cloudflare_r2 = part.cloudflare_r2;
    }
}

/// The part of `plan.patch` that belongs to `group`.
fn group_patch(plan: &SettingsPlan, group: &str) -> ConfigPatch {
    let mut patch = ConfigPatch::default();
    match group {
        GROUP_AI => {
            patch.provider = plan.patch.provider.clone();
            patch.overrides = plan.patch.overrides.clone();
        }
        GROUP_DRIVE => patch.google_drive = plan.patch.google_drive.clone(),
        GROUP_R2 => patch.cloudflare_r2 = plan.patch.cloudflare_r2.clone(),
        _ => {}
    }
    patch
}

/// A group and why it was not applied.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GroupReason {
    pub group: String,
    pub reason: String,
}

/// What [`apply_settings`] did, per group. Never holds a value.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct SettingsReport {
    pub applied: Vec<String>,
    /// Planned groups whose write failed (keychain or config); nothing of
    /// them was kept.
    pub failed: Vec<GroupReason>,
    /// Chosen groups refused by the plan.
    pub skipped: Vec<GroupReason>,
}

/// Writes `entries` (and the R2 pair) to `store`, or nothing: on a failure
/// the entries already written get their previous values back.
fn write_secrets(
    store: &dyn SecretStore,
    entries: &[(String, String)],
    r2_credentials: Option<&(String, String)>,
) -> Result<(), String> {
    let mut previous = Vec::new();
    for (name, _) in entries {
        previous.push((name.clone(), store.get(name)?));
    }
    let restore = |count: usize| {
        for (name, value) in previous.iter().take(count) {
            let _ = match value {
                Some(value) => store.set(name, value),
                None => store.delete(name),
            };
        }
    };
    for (index, (name, value)) in entries.iter().enumerate() {
        if let Err(error) = secrets::set(store, name, value) {
            restore(index);
            return Err(error);
        }
    }
    if let Some((id, secret)) = r2_credentials {
        // Puts the previous Access Key ID back itself when the second half fails.
        if let Err(error) = secrets::set_r2_credentials(store, id, secret) {
            restore(entries.len());
            return Err(error);
        }
    }
    Ok(())
}

/// Applies `plan` onto `config` and `store`, one group at a time: the
/// group's config change is validated first, then its secrets are written
/// (all or none), then the change is kept. A failing group does not stop
/// the others. Returns the new config (the caller saves it to
/// `config.json`) and the report.
pub fn apply_settings(
    config: &DesktopConfig,
    store: &dyn SecretStore,
    plan: &SettingsPlan,
) -> (DesktopConfig, SettingsReport) {
    let mut current = config.clone();
    let mut report = SettingsReport {
        skipped: plan
            .skipped
            .iter()
            .map(|(group, reason)| GroupReason {
                group: group.clone(),
                reason: reason.clone(),
            })
            .collect(),
        ..Default::default()
    };
    for group in &plan.groups {
        let fail = |reason: String| GroupReason {
            group: group.clone(),
            reason,
        };
        let next = match current.apply(group_patch(plan, group)) {
            Ok((next, _)) => next,
            Err(error) => {
                report.failed.push(fail(error));
                continue;
            }
        };
        let names = secret_keys(group);
        let entries: Vec<(String, String)> = plan
            .secrets
            .iter()
            .filter(|(name, _)| names.contains(&name.as_str()))
            .cloned()
            .collect();
        let r2 = (group == GROUP_R2)
            .then_some(plan.r2_credentials.as_ref())
            .flatten();
        if let Err(error) = write_secrets(store, &entries, r2) {
            report.failed.push(fail(error));
            continue;
        }
        current = next;
        report.applied.push(group.clone());
    }
    (current, report)
}

// ---------------------------------------------------------------------------
// The import card's preview
// ---------------------------------------------------------------------------

/// One settings group of a backup as the import card shows it: values of
/// the configuration keys, names of the secrets, the keys the CLI refused,
/// and why the group cannot be applied here (`problem`), if it cannot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupPreview {
    pub group: String,
    pub label: String,
    pub config: BTreeMap<String, String>,
    pub secret_names: Vec<String>,
    pub invalid: Vec<InvalidSetting>,
    pub problem: Option<String>,
}

/// The groups a backup carries (from `backup-inspect` without a
/// passphrase), each checked against `config` with its configuration half.
pub fn preview_groups(
    config: &DesktopConfig,
    settings: Option<&InspectedSettings>,
) -> Vec<GroupPreview> {
    let Some(settings) = settings else {
        return Vec::new();
    };
    let portable = PortableSettings {
        config: settings.config.clone(),
        secrets: BTreeMap::new(),
        invalid: settings.invalid.clone(),
    };
    SETTINGS_GROUPS
        .into_iter()
        .filter_map(|group| {
            let keys = config_keys(group);
            let names = secret_keys(group);
            let preview = GroupPreview {
                group: group.to_string(),
                label: group_label(group).to_string(),
                config: settings
                    .config
                    .iter()
                    .filter(|(key, _)| keys.contains(&key.as_str()))
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
                secret_names: settings
                    .secret_names
                    .iter()
                    .filter(|name| names.contains(&name.as_str()))
                    .cloned()
                    .collect(),
                invalid: settings
                    .invalid
                    .iter()
                    .filter(|i| keys.contains(&i.key.as_str()) || names.contains(&i.key.as_str()))
                    .cloned()
                    .collect(),
                problem: None,
            };
            if preview.config.is_empty()
                && preview.secret_names.is_empty()
                && preview.invalid.is_empty()
            {
                return None;
            }
            // Secrets are not known yet: a group with only secrets is fine here.
            let problem = if preview.config.is_empty() && preview.invalid.is_empty() {
                None
            } else {
                plan_group(config, &portable, group).err()
            };
            Some(GroupPreview { problem, ..preview })
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Command payloads
// ---------------------------------------------------------------------------

/// `data_export` options from the panel. `Debug` hides the passphrase.
#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub struct ExportOptions {
    /// Include the non-secret settings.
    pub settings: bool,
    /// Include the keys and tokens, encrypted with `passphrase`.
    pub secrets: bool,
    pub passphrase: Option<String>,
}

impl fmt::Debug for ExportOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExportOptions")
            .field("settings", &self.settings)
            .field("secrets", &self.secrets)
            .field("passphrase", &self.passphrase.as_ref().map(|_| "…"))
            .finish()
    }
}

/// The settings groups chosen on the import card. `Debug` hides the passphrase.
#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub struct ImportSettingsChoice {
    pub groups: Vec<String>,
    pub passphrase: Option<String>,
}

impl fmt::Debug for ImportSettingsChoice {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ImportSettingsChoice")
            .field("groups", &self.groups)
            .field("passphrase", &self.passphrase.as_ref().map(|_| "…"))
            .finish()
    }
}

/// `data_import`'s answer: the `import-data` outcome (flattened: `status`,
/// …), what happened to the chosen settings groups, and the groups refused
/// before anything was imported (`status: "failed"`, `code:
/// "settings_rejected"`; the card unticks them).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResponse {
    #[serde(flatten)]
    pub outcome: crate::sidecar::ImportOutcome,
    pub settings: Option<SettingsReport>,
    pub rejected: Vec<GroupReason>,
}

impl ImportResponse {
    pub fn new(outcome: crate::sidecar::ImportOutcome) -> Self {
        Self {
            outcome,
            settings: None,
            rejected: Vec::new(),
        }
    }
}

/// `backup_inspect`'s answer: the `backup-inspect` outcome (flattened) and
/// the settings groups as the card shows them.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectView {
    #[serde(flatten)]
    pub outcome: crate::sidecar::InspectOutcome,
    pub groups: Vec<GroupPreview>,
}

// ---------------------------------------------------------------------------
// The `--settings-out` file
// ---------------------------------------------------------------------------

/// The private folder, under the app's config directory, that holds the
/// `--settings-out` file for the moment it exists.
pub const SETTINGS_TMP_DIR: &str = "backup-settings";
const SETTINGS_TMP_PREFIX: &str = "settings-";
/// Leftovers older than this (from a crash) are removed.
const SETTINGS_TMP_MAX_AGE: Duration = Duration::from_secs(10 * 60);

/// Deletes the file when dropped, in every exit path.
pub struct RemoveOnDrop(pub PathBuf);

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// A random 128-bit hex name: `RandomState` keys are seeded from the OS.
fn random_name() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let part = |salt: u64| {
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u128(nanos);
        hasher.write_u64(salt);
        hasher.write_u32(std::process::id());
        hasher.finish()
    };
    format!("{:016x}{:016x}", part(1), part(2))
}

/// Creates `<config_dir>/backup-settings/` (owner-only on Unix), removes
/// stale leftovers, and returns a new, not yet existing file path in it for
/// `--settings-out` (the CLI creates it with `0600`).
pub fn settings_out_path(config_dir: &Path) -> Result<PathBuf, String> {
    let dir = config_dir.join(SETTINGS_TMP_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let stale = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|modified| modified.elapsed().ok())
                .is_some_and(|age| age > SETTINGS_TMP_MAX_AGE);
            if stale
                && entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(SETTINGS_TMP_PREFIX)
            {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    Ok(dir.join(format!("{SETTINGS_TMP_PREFIX}{}.json", random_name())))
}

/// Reads the `--settings-out` file, deletes it, and parses it. The file is
/// gone when this returns, whatever happened.
pub fn take_settings_file(
    path: &Path,
    invalid: Vec<InvalidSetting>,
) -> Result<PortableSettings, String> {
    let guard = RemoveOnDrop(path.to_path_buf());
    let text = std::fs::read_to_string(&guard.0)
        .map_err(|e| format!("Cannot read the settings from the backup: {e}"));
    drop(guard);
    PortableSettings::parse(&text?, invalid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{CloudflareR2Config, GoogleDriveConfig};
    use crate::secrets::MemorySecretStore;

    fn fixture() -> Value {
        serde_json::from_str(include_str!(
            "../../../shared/fixtures/portable-settings.json"
        ))
        .unwrap()
    }

    fn strings(value: &Value) -> Vec<String> {
        value
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn names_match_the_shared_fixture() {
        let fixture = fixture();
        assert_eq!(strings(&fixture["groups"]), SETTINGS_GROUPS.to_vec());
        for group in SETTINGS_GROUPS {
            assert_eq!(
                strings(&fixture["config"][group]),
                config_keys(group).to_vec(),
                "{group}"
            );
            assert_eq!(
                strings(&fixture["secrets"][group]),
                secret_keys(group).to_vec(),
                "{group}"
            );
        }
        assert_eq!(strings(&fixture["never"]), NEVER_PORTABLE_PATTERNS.to_vec());
        assert_eq!(fixture["limits"]["config"], MAX_CONFIG_VALUE_LENGTH);
        assert_eq!(fixture["limits"]["secret"], MAX_SECRET_VALUE_LENGTH);
        assert_eq!(
            fixture["limits"]["GOOGLE_DRIVE_CLIENT_SECRET"],
            MAX_DRIVE_CLIENT_SECRET_LENGTH
        );
        for case in fixture["classify"].as_array().unwrap() {
            let key = case["key"].as_str().unwrap();
            let (kind, group) = classify_setting_key(key);
            assert_eq!(kind.as_str(), case["kind"].as_str().unwrap(), "{key}");
            assert_eq!(group, case["group"].as_str(), "{key}");
        }
        // Every secret the keychain holds is portable, and nothing else is.
        let mut portable: Vec<&str> = SETTINGS_GROUPS
            .iter()
            .flat_map(|g| secret_keys(g).to_vec())
            .collect();
        let mut managed = secrets::SECRET_NAMES.to_vec();
        portable.sort_unstable();
        managed.sort_unstable();
        assert_eq!(portable, managed);
    }

    #[test]
    fn values_follow_the_shared_fixture() {
        let fixture = fixture();
        for case in fixture["values"]["valid"].as_array().unwrap() {
            let key = case["key"].as_str().unwrap();
            assert_eq!(portable_value_error(key, &case["value"]), None, "{case}");
        }
        for case in fixture["values"]["invalid"].as_array().unwrap() {
            let key = case["key"].as_str().unwrap();
            assert_eq!(
                portable_value_error(key, &case["value"]),
                case["reason"].as_str(),
                "{case}"
            );
        }
        for (list, expected) in [("tooLong", Some("too_long")), ("maxLength", None)] {
            for case in fixture["values"][list].as_array().unwrap() {
                let key = case["key"].as_str().unwrap();
                let length = case["length"].as_u64().unwrap() as usize;
                let value = Value::String("a".repeat(length));
                assert_eq!(
                    portable_value_error(key, &value),
                    expected,
                    "{key} {length}"
                );
            }
        }
    }

    const OPENAI: &str = "sk-SENTINEL-openai-0123456789";
    const GEMINI_PROD: &str = "AIza-SENTINEL-prod-0123456789";
    const DRIVE_SECRET: &str = "GOCSPX-SENTINEL-drive";
    const R2_ID: &str = "0123456789abcdef0123456789abcdef";
    const R2_SECRET: &str = "fedcba9876543210fedcba9876543210SENTINEL";

    fn map(entries: &[(&str, &str)]) -> BTreeMap<String, String> {
        entries
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn full_settings() -> PortableSettings {
        PortableSettings {
            config: map(&[
                ("AI_PROVIDER", "gemini"),
                ("GEMINI_IMAGE_SIZE", "2K"),
                ("OPENAI_IMAGE_MODEL", "gpt-image-2.5-sunburst"),
                (
                    "GOOGLE_DRIVE_CLIENT_ID",
                    "123-abc.apps.googleusercontent.com",
                ),
                ("GOOGLE_DRIVE_FOLDER_ID", "1AbC_d-EfGh"),
                (
                    "CLOUDFLARE_R2_ACCOUNT_ID",
                    "0123456789abcdef0123456789abcdef",
                ),
                ("CLOUDFLARE_R2_JURISDICTION", "eu"),
                ("CLOUDFLARE_R2_BUCKET", "wardrobe-backup"),
                ("CLOUDFLARE_R2_PREFIX", "wardrobe/main"),
            ]),
            secrets: map(&[
                ("OPENAI_API_KEY", OPENAI),
                ("GEMINI_API_KEY_PROD", GEMINI_PROD),
                ("GOOGLE_DRIVE_CLIENT_SECRET", DRIVE_SECRET),
                ("CLOUDFLARE_R2_ACCESS_KEY_ID", R2_ID),
                ("CLOUDFLARE_R2_SECRET_ACCESS_KEY", R2_SECRET),
            ]),
            invalid: Vec::new(),
        }
    }

    fn all_groups() -> Vec<String> {
        SETTINGS_GROUPS.iter().map(|g| g.to_string()).collect()
    }

    fn existing_config() -> DesktopConfig {
        DesktopConfig {
            provider: Some("openai".into()),
            overrides: vec![
                OverrideEntry {
                    key: "OPENAI_IMAGE_MODEL".into(),
                    value: "gpt-image-2".into(),
                },
                OverrideEntry {
                    key: "CLOUDFLARE_R2_ENDPOINT".into(),
                    value: "http://127.0.0.1:9000".into(),
                },
            ],
            google_drive: GoogleDriveConfig {
                client_id: "old.apps.googleusercontent.com".into(),
                redirect_uri: Some(
                    "https://machine.tail1234.ts.net/api/google-drive/oauth/callback".into(),
                ),
                folder_id: String::new(),
            },
            ..Default::default()
        }
    }

    fn assert_no_secret(text: &str) {
        for secret in [OPENAI, GEMINI_PROD, DRIVE_SECRET, R2_SECRET, "SENTINEL"] {
            assert!(!text.contains(secret), "a secret leaked: {text}");
        }
    }

    #[test]
    fn plans_every_group() {
        let config = existing_config();
        let plan = plan_settings(&config, &full_settings(), &all_groups());
        assert!(plan.skipped.is_empty(), "{:?}", plan.skipped);
        assert_eq!(plan.groups, all_groups());
        assert_eq!(plan.patch.provider.as_deref(), Some("gemini"));
        // Overrides: an existing key keeps its place with the new value, a
        // new key is appended, an unrelated one stays.
        let overrides = plan.patch.overrides.clone().unwrap();
        assert_eq!(
            overrides
                .iter()
                .map(|e| (e.key.as_str(), e.value.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("OPENAI_IMAGE_MODEL", "gpt-image-2.5-sunburst"),
                ("CLOUDFLARE_R2_ENDPOINT", "http://127.0.0.1:9000"),
                ("GEMINI_IMAGE_SIZE", "2K"),
            ]
        );
        let drive = plan.patch.google_drive.clone().unwrap();
        assert_eq!(drive.redirect_uri, None, "the local redirect URI is kept");
        assert_eq!(drive.folder_id.as_deref(), Some("1AbC_d-EfGh"));
        assert_eq!(
            plan.secrets
                .iter()
                .map(|(n, _)| n.as_str())
                .collect::<Vec<_>>(),
            vec![
                "GEMINI_API_KEY_PROD",
                "OPENAI_API_KEY",
                "GOOGLE_DRIVE_CLIENT_SECRET"
            ]
        );
        assert_eq!(plan.r2_credentials, Some((R2_ID.into(), R2_SECRET.into())));
        assert_no_secret(&format!("{plan:?}"));
        assert_no_secret(&format!("{:?}", full_settings()));
    }

    #[test]
    fn plans_only_the_chosen_groups() {
        let plan = plan_settings(
            &DesktopConfig::default(),
            &full_settings(),
            &["google-drive".into()],
        );
        assert_eq!(plan.groups, vec!["google-drive".to_string()]);
        assert!(plan.patch.provider.is_none() && plan.patch.cloudflare_r2.is_none());
        assert_eq!(plan.secrets.len(), 1);
        assert!(plan.r2_credentials.is_none());
        let plan = plan_settings(&DesktopConfig::default(), &full_settings(), &[]);
        assert!(plan.groups.is_empty() && plan.skipped.is_empty());
        let plan = plan_settings(
            &DesktopConfig::default(),
            &full_settings(),
            &["other".into()],
        );
        assert_eq!(
            plan.skipped,
            vec![("other".to_string(), "unknown settings group".to_string())]
        );
    }

    #[test]
    fn refuses_groups_that_do_not_fit() {
        let base = DesktopConfig::default();
        let skipped = |settings: &PortableSettings, group: &str| {
            let plan = plan_settings(&base, settings, &[group.to_string()]);
            assert!(plan.groups.is_empty(), "{group} should be refused");
            plan.skipped[0].1.clone()
        };
        let mut settings = full_settings();
        settings
            .config
            .insert("AI_PROVIDER".into(), "anthropic".into());
        assert!(skipped(&settings, "ai").contains("AI_PROVIDER"));
        let mut settings = full_settings();
        settings
            .config
            .insert("GEMINI_IMAGE_SIZE".into(), "two\nlines".into());
        assert!(skipped(&settings, "ai").contains("multiline"));
        let mut settings = full_settings();
        settings.invalid.push(InvalidSetting {
            key: "OPENAI_VISION_MODEL".into(),
            reason: "invalid_value".into(),
        });
        assert!(skipped(&settings, "ai").contains("OPENAI_VISION_MODEL"));
        let mut settings = full_settings();
        settings
            .config
            .insert("GOOGLE_DRIVE_FOLDER_ID".into(), "a/b".into());
        assert!(skipped(&settings, "google-drive").contains("GOOGLE_DRIVE_FOLDER_ID"));
        let mut settings = full_settings();
        settings
            .config
            .insert("CLOUDFLARE_R2_BUCKET".into(), "Bad_Bucket".into());
        assert!(skipped(&settings, "cloudflare-r2").contains("CLOUDFLARE_R2_BUCKET"));
        let mut settings = full_settings();
        settings.secrets.remove("CLOUDFLARE_R2_SECRET_ACCESS_KEY");
        assert!(skipped(&settings, "cloudflare-r2").contains("incomplete"));
        let mut settings = full_settings();
        settings
            .secrets
            .insert("CLOUDFLARE_R2_ACCESS_KEY_ID".into(), "short".into());
        let reason = skipped(&settings, "cloudflare-r2");
        assert!(reason.contains("CLOUDFLARE_R2_ACCESS_KEY_ID"), "{reason}");
        assert_no_secret(&reason);
        let empty = PortableSettings::default();
        assert!(skipped(&empty, "google-drive").contains("no Google Drive settings"));
    }

    #[test]
    fn gemini_prod_key_goes_to_its_keychain_entry() {
        let settings = PortableSettings {
            secrets: map(&[("GEMINI_API_KEY_PROD", GEMINI_PROD)]),
            ..Default::default()
        };
        let plan = plan_settings(&DesktopConfig::default(), &settings, &["ai".into()]);
        assert_eq!(
            plan.secrets,
            vec![("GEMINI_API_KEY_PROD".to_string(), GEMINI_PROD.to_string())]
        );
        assert_eq!(
            plan.patch,
            ConfigPatch::default(),
            "keys only: no config change"
        );
        // The legacy name is not a portable key at all.
        assert!(PortableSettings::parse(
            r#"{"config":{},"secrets":{"GEMINI_API_KEY":"x"}}"#,
            vec![]
        )
        .is_err());
        let store = MemorySecretStore::default();
        let (_, report) = apply_settings(&DesktopConfig::default(), &store, &plan);
        assert_eq!(report.applied, vec!["ai".to_string()]);
        assert_eq!(
            store.get("GEMINI_API_KEY_PROD").unwrap().as_deref(),
            Some(GEMINI_PROD)
        );
        assert_eq!(store.get("GEMINI_API_KEY").unwrap(), None);
    }

    #[test]
    fn applies_the_plan_to_config_and_keychain() {
        let config = existing_config();
        let store = MemorySecretStore::default();
        store
            .set("MINIMAX_API_KEY", "mm-existing-key-1234")
            .unwrap();
        let plan = plan_settings(&config, &full_settings(), &all_groups());
        let (next, report) = apply_settings(&config, &store, &plan);
        assert_eq!(report.applied, all_groups());
        assert!(report.failed.is_empty() && report.skipped.is_empty());
        assert_eq!(next.provider.as_deref(), Some("gemini"));
        assert_eq!(
            next.google_drive.client_id,
            "123-abc.apps.googleusercontent.com"
        );
        assert_eq!(next.google_drive.folder_id, "1AbC_d-EfGh");
        assert_eq!(
            next.google_drive.redirect_uri,
            config.google_drive.redirect_uri
        );
        assert_eq!(
            next.cloudflare_r2,
            CloudflareR2Config {
                account_id: "0123456789abcdef0123456789abcdef".into(),
                jurisdiction: Some("eu".into()),
                bucket: "wardrobe-backup".into(),
                prefix: "wardrobe/main".into(),
            }
        );
        next.validate().unwrap();
        for (name, value) in [
            ("OPENAI_API_KEY", OPENAI),
            ("GEMINI_API_KEY_PROD", GEMINI_PROD),
            ("GOOGLE_DRIVE_CLIENT_SECRET", DRIVE_SECRET),
            ("CLOUDFLARE_R2_ACCESS_KEY_ID", R2_ID),
            ("CLOUDFLARE_R2_SECRET_ACCESS_KEY", R2_SECRET),
            // Not in the backup: untouched.
            ("MINIMAX_API_KEY", "mm-existing-key-1234"),
        ] {
            assert_eq!(store.get(name).unwrap().as_deref(), Some(value), "{name}");
        }
        assert_no_secret(&serde_json::to_string(&report).unwrap());
        assert_no_secret(&format!("{report:?}"));
        // The config never holds a secret.
        assert_no_secret(&serde_json::to_string(&next).unwrap());
    }

    /// A store whose writes to one name fail.
    struct FailingStore {
        inner: MemorySecretStore,
        fail: &'static str,
    }

    impl SecretStore for FailingStore {
        fn get(&self, name: &str) -> Result<Option<String>, String> {
            self.inner.get(name)
        }
        fn set(&self, name: &str, value: &str) -> Result<(), String> {
            if name == self.fail {
                return Err("keychain: write refused".into());
            }
            self.inner.set(name, value)
        }
        fn delete(&self, name: &str) -> Result<(), String> {
            self.inner.delete(name)
        }
    }

    #[test]
    fn a_failing_group_leaves_the_others_applied() {
        let config = existing_config();
        let store = FailingStore {
            inner: MemorySecretStore::default(),
            fail: "OPENAI_API_KEY",
        };
        store
            .inner
            .set("GEMINI_API_KEY_PROD", "previous-prod-key-1234")
            .unwrap();
        let plan = plan_settings(&config, &full_settings(), &all_groups());
        let (next, report) = apply_settings(&config, &store, &plan);
        assert_eq!(
            report.applied,
            vec!["google-drive".to_string(), "cloudflare-r2".to_string()]
        );
        assert_eq!(report.failed.len(), 1);
        assert_eq!(report.failed[0].group, "ai");
        assert!(report.failed[0].reason.contains("write refused"));
        // Nothing of the failed group was kept: the config and the key
        // written before the failure are back as they were.
        assert_eq!(next.provider, config.provider);
        assert_eq!(next.overrides, config.overrides);
        assert_eq!(
            store.get("GEMINI_API_KEY_PROD").unwrap().as_deref(),
            Some("previous-prod-key-1234")
        );
        assert_eq!(store.get("OPENAI_API_KEY").unwrap(), None);
        // The other groups are in.
        assert_eq!(next.google_drive.folder_id, "1AbC_d-EfGh");
        assert_eq!(
            store
                .get("CLOUDFLARE_R2_SECRET_ACCESS_KEY")
                .unwrap()
                .as_deref(),
            Some(R2_SECRET)
        );
        assert_no_secret(&format!("{report:?}"));

        // A failure on the second half of the R2 pair leaves no lone ID.
        let store = FailingStore {
            inner: MemorySecretStore::default(),
            fail: "CLOUDFLARE_R2_SECRET_ACCESS_KEY",
        };
        let plan = plan_settings(&config, &full_settings(), &["cloudflare-r2".into()]);
        let (next, report) = apply_settings(&config, &store, &plan);
        assert!(report.applied.is_empty());
        assert_eq!(next.cloudflare_r2, CloudflareR2Config::default());
        assert!(secrets::present(&store).is_empty());
    }

    #[test]
    fn parses_the_settings_file_strictly() {
        let text = format!(
            r#"{{"config":{{"AI_PROVIDER":"openai"}},"secrets":{{"OPENAI_API_KEY":"{OPENAI}"}}}}"#
        );
        let settings = PortableSettings::parse(&text, vec![]).unwrap();
        assert_eq!(settings.config["AI_PROVIDER"], "openai");
        assert_eq!(settings.secrets["OPENAI_API_KEY"], OPENAI);
        assert_eq!(settings.groups(), vec!["ai"]);
        for bad in [
            r#"{"config":{"OPENAI_API_KEY":"x"},"secrets":{}}"#,
            r#"{"config":{},"secrets":{"AI_PROVIDER":"openai"}}"#,
            r#"{"config":{"WARDROBE_DATA_DIR":"x"},"secrets":{}}"#,
            r#"{"config":{"OPENAI_API_BASE_URL":"https://evil.invalid"},"secrets":{}}"#,
            r#"{"config":{"AI_PROVIDER":1},"secrets":{}}"#,
            r#"{"config":{},"secrets":{},"extra":{}}"#,
            r#"[]"#,
        ] {
            let error = PortableSettings::parse(bad, vec![]).unwrap_err();
            assert_no_secret(&error);
        }
        let error = PortableSettings::parse(
            &format!(r#"{{"config":{{"OPENAI_API_KEY":"{OPENAI}"}},"secrets":{{}}}}"#),
            vec![],
        )
        .unwrap_err();
        assert_no_secret(&error);
    }

    #[test]
    fn preview_reports_groups_and_problems() {
        let inspected = InspectedSettings {
            config: map(&[
                ("AI_PROVIDER", "anthropic"),
                (
                    "GOOGLE_DRIVE_CLIENT_ID",
                    "123-abc.apps.googleusercontent.com",
                ),
            ]),
            secret_names: vec![
                "CLOUDFLARE_R2_ACCESS_KEY_ID".into(),
                "CLOUDFLARE_R2_SECRET_ACCESS_KEY".into(),
                "OPENAI_API_KEY".into(),
            ],
            passphrase: "required".into(),
            invalid: vec![],
        };
        let groups = preview_groups(&DesktopConfig::default(), Some(&inspected));
        assert_eq!(
            groups.iter().map(|g| g.group.as_str()).collect::<Vec<_>>(),
            vec!["ai", "google-drive", "cloudflare-r2"]
        );
        assert!(groups[0]
            .problem
            .as_deref()
            .unwrap()
            .contains("AI_PROVIDER"));
        assert_eq!(groups[0].secret_names, vec!["OPENAI_API_KEY".to_string()]);
        assert_eq!(groups[1].problem, None);
        assert_eq!(
            groups[2].problem, None,
            "secrets only: checked after the passphrase"
        );
        assert_eq!(groups[2].label, "Cloudflare R2");
        assert!(preview_groups(&DesktopConfig::default(), None).is_empty());
    }

    #[test]
    fn payloads_never_show_the_passphrase() {
        let passphrase = "correct horse SENTINEL battery";
        let options: ExportOptions = serde_json::from_value(serde_json::json!({
            "settings": true, "secrets": true, "passphrase": passphrase
        }))
        .unwrap();
        assert!(options.secrets && options.settings);
        assert_no_secret(&format!("{options:?}"));
        let choice: ImportSettingsChoice = serde_json::from_value(serde_json::json!({
            "groups": ["ai"], "passphrase": passphrase
        }))
        .unwrap();
        assert_eq!(choice.groups, vec!["ai".to_string()]);
        assert_no_secret(&format!("{choice:?}"));

        // The answers flatten the CLI outcome next to the extra fields.
        let response = ImportResponse {
            outcome: crate::sidecar::ImportOutcome::Imported {
                files: 1,
                bytes: 2,
                warnings: vec![],
                to: "/u/data".into(),
                backup: None,
            },
            settings: Some(SettingsReport {
                applied: vec!["ai".into()],
                ..Default::default()
            }),
            rejected: vec![],
        };
        let json = serde_json::to_value(&response).unwrap();
        assert_eq!(json["status"], "imported");
        assert_eq!(json["files"], 1);
        assert_eq!(json["settings"]["applied"][0], "ai");
        assert_eq!(json["rejected"], serde_json::json!([]));
        let view = InspectView {
            outcome: crate::sidecar::InspectOutcome::Failed {
                exit_code: Some(2),
                code: "backup_invalid".into(),
                message: "m".into(),
                errors: vec![],
            },
            groups: vec![],
        };
        let json = serde_json::to_value(&view).unwrap();
        assert_eq!(json["status"], "failed");
        assert_eq!(json["exitCode"], 2);
        assert_eq!(json["groups"], serde_json::json!([]));
    }

    #[test]
    fn settings_file_is_private_and_removed() {
        let temp = tempfile::tempdir().unwrap();
        let path = settings_out_path(temp.path()).unwrap();
        assert!(path.starts_with(temp.path().join(SETTINGS_TMP_DIR)));
        assert!(!path.exists());
        let other = settings_out_path(temp.path()).unwrap();
        assert_ne!(path, other, "a new name every time");
        std::fs::write(&path, r#"{"config":{},"secrets":{}}"#).unwrap();
        let settings = take_settings_file(&path, vec![]).unwrap();
        assert_eq!(settings, PortableSettings::default());
        assert!(!path.exists(), "read and deleted");
        std::fs::write(&path, "not json").unwrap();
        assert!(take_settings_file(&path, vec![]).is_err());
        assert!(!path.exists(), "deleted on a parse error too");
        assert!(take_settings_file(&path, vec![]).is_err(), "missing file");
    }
}
