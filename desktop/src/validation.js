// Pure helpers for the control panel: validation that mirrors the Rust side
// (src-tauri/src/config.rs), so the user sees a message before saving, and
// formatting. Rust validates again; these never replace that check.

/** The secrets the panel manages (src-tauri/src/secrets.rs SECRET_NAMES). */
export const SECRET_NAMES = [
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY_TEST",
  "GEMINI_API_KEY_PROD",
  "MINIMAX_API_KEY",
  "GOOGLE_DRIVE_CLIENT_SECRET",
  "CLOUDFLARE_R2_ACCESS_KEY_ID",
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY",
];
/** The R2 credential pair (secrets.rs R2_SECRET_NAMES), always set and removed together. */
export const R2_SECRET_NAMES = ["CLOUDFLARE_R2_ACCESS_KEY_ID", "CLOUDFLARE_R2_SECRET_ACCESS_KEY"];
/** Never written by the app, also refused as an override. */
const LEGACY_SECRET_NAMES = ["GEMINI_API_KEY"];
/** Set by the shell from its own settings (config.rs SHELL_OWNED_KEYS). */
export const SHELL_OWNED_KEYS = [
  "WARDROBE_DATA_DIR",
  "WARDROBE_CACHE_DIR",
  "WARDROBE_MANAGED_CONFIG",
  "WARDROBE_ALLOWED_HOSTS",
  "AI_PROVIDER",
  "NODE_OPTIONS",
];
/** Owned by the Google Drive section (config.rs DRIVE_ENV_KEYS). */
export const DRIVE_ENV_KEYS = ["GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_REDIRECT_URI", "GOOGLE_DRIVE_FOLDER_ID"];
/** Owned by the Cloudflare R2 section (config.rs R2_ENV_KEYS). CLOUDFLARE_R2_ENDPOINT stays an override. */
export const R2_ENV_KEYS = ["CLOUDFLARE_R2_ACCOUNT_ID", "CLOUDFLARE_R2_JURISDICTION", "CLOUDFLARE_R2_BUCKET", "CLOUDFLARE_R2_PREFIX"];

export const DRIVE_CALLBACK_PATH = "/api/google-drive/oauth/callback";
export const DEFAULT_PORT = 5173;

export const PROVIDERS = [
  { id: "openai", label: "OpenAI", keys: ["OPENAI_API_KEY"] },
  { id: "openrouter", label: "OpenRouter", keys: ["OPENROUTER_API_KEY"] },
  { id: "gemini", label: "Gemini", keys: ["GEMINI_API_KEY_TEST", "GEMINI_API_KEY_PROD"] },
  { id: "minimax", label: "MiniMax", keys: ["MINIMAX_API_KEY"] },
];
/** The server's default when AI_PROVIDER is not set. */
export const DEFAULT_PROVIDER = "openai";

const KEY_LINE = /^[A-Z0-9_]+=/;

/**
 * Parses the Advanced textarea: one `KEY=value` per line. Blank lines and
 * lines starting with `#` are skipped (and not kept). Returns the ordered
 * entries and one message per rejected line.
 */
export function parseOverrides(text) {
  const entries = [];
  const errors = [];
  const seen = new Set();
  String(text ?? "").split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    const at = `Line ${index + 1}`;
    if (!line || line.startsWith("#")) return;
    if (!KEY_LINE.test(line)) {
      errors.push({ line: index + 1, message: `${at}: write KEY=value, with KEY in capital letters, digits and _` });
      return;
    }
    const split = line.indexOf("=");
    const key = line.slice(0, split);
    const value = line.slice(split + 1).trim();
    if (R2_ENV_KEYS.includes(key) || R2_SECRET_NAMES.includes(key)) {
      errors.push({ line: index + 1, message: `${at}: set ${key} in the Cloudflare R2 section` });
    } else if (SECRET_NAMES.includes(key) || LEGACY_SECRET_NAMES.includes(key)) {
      errors.push({ line: index + 1, message: `${at}: ${key} is a secret, use the key fields above` });
    } else if (key === "AI_PROVIDER") {
      errors.push({ line: index + 1, message: `${at}: choose the provider with the Provider select above` });
    } else if (SHELL_OWNED_KEYS.includes(key)) {
      errors.push({ line: index + 1, message: `${at}: ${key} is set by the desktop app itself (Storage section)` });
    } else if (DRIVE_ENV_KEYS.includes(key)) {
      errors.push({ line: index + 1, message: `${at}: set ${key} in the Google Drive section` });
    } else if (seen.has(key)) {
      errors.push({ line: index + 1, message: `${at}: ${key} appears twice` });
    } else {
      seen.add(key);
      entries.push({ key, value });
    }
  });
  return { entries, errors };
}

export function formatOverrides(entries) {
  return (entries ?? []).map(({ key, value }) => `${key}=${value}`).join("\n");
}

/** `{ port }` for a valid port, `{ error }` otherwise. */
export function validatePort(text) {
  const trimmed = String(text ?? "").trim();
  if (!/^\d+$/.test(trimmed)) return { error: "Enter a port number between 1 and 65535." };
  const port = Number(trimmed);
  if (port < 1 || port > 65535) return { error: "Enter a port number between 1 and 65535." };
  return { port };
}

export function defaultRedirectUri(port) {
  return `http://localhost:${port}${DRIVE_CALLBACK_PATH}`;
}

/** Same rules as the server: https, or http on a loopback host, on the callback path. */
export function validateRedirectUri(text) {
  const value = String(text ?? "").trim();
  if (!value) return null;
  const message = `Use a URL like ${defaultRedirectUri(DEFAULT_PORT)} (https, or http on localhost).`;
  let url;
  try { url = new URL(value); } catch { return message; }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase());
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return message;
  if (url.username || url.password || url.search || url.hash || url.pathname !== DRIVE_CALLBACK_PATH) return message;
  if (/\s/.test(value)) return message;
  return null;
}

export function validateFolderId(text) {
  const value = String(text ?? "").trim();
  if (!value) return null;
  if (value.length < 5 || value.length > 200 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return "A folder ID is 5 to 200 letters, digits, _ or -: the last part of the folder's URL.";
  }
  return null;
}

export function validateClientId(text) {
  const value = String(text ?? "").trim();
  if (value.length > 512 || /\s/.test(value)) return "A client ID is one word of at most 512 characters.";
  return null;
}

/** A single-line, non-empty key. Mirrors secrets::normalize_value. */
export function validateSecretValue(text) {
  const value = String(text ?? "").trim();
  if (!value) return "Paste the key first.";
  if (/[\r\n\0]/.test(value)) return "The key must be a single line.";
  return null;
}

/** "Not set", "Set, ends with …ab12", or "Set" for short values. */
export function secretLabel(status) {
  if (!status?.present) return "Not set";
  return status.hint && status.hint !== "…" ? `Set, ends with ${status.hint}` : "Set";
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size >= 100 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

export function formatUptime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days} d ${hours} h`;
  if (hours) return `${hours} h ${minutes} min`;
  if (minutes) return `${minutes} min`;
  return `${total} s`;
}

/**
 * The Google Drive setup: "complete" with client ID, folder ID and client
 * secret, "partial" with some of them, "empty" with none (the feature is
 * optional). The redirect URI has a default, so it does not count.
 */
export function driveStatus(config, secrets) {
  const drive = config?.config?.google_drive;
  const parts = [drive?.client_id, drive?.folder_id, secrets?.GOOGLE_DRIVE_CLIENT_SECRET?.present].map(Boolean);
  if (parts.every(Boolean)) return "complete";
  return parts.some(Boolean) ? "partial" : "empty";
}

/**
 * The badge next to a section in the rail, or null for none:
 * `{ kind: "ok" | "attention" | "error" | "info", label, text? }`.
 * A check ("ok") means everything the section needs is set; sections with
 * nothing required (Storage, General) never get one. Null while the data
 * is still loading, so nothing flashes at launch.
 */
export function sectionStatus(id, { config, secrets, server, updates } = {}) {
  switch (id) {
    case "status":
      // A failed server outranks an update: both live on the Status screen.
      if (server?.state === "failed") return { kind: "error", label: "Server failed" };
      return updates?.state === "available" && !updates.skipped ? { kind: "info", label: "update available", text: "1" } : null;
    case "ai": {
      if (!config || !secrets) return null;
      // Same rule as secrets::has_provider_key: only the selected provider's key counts.
      const provider = PROVIDERS.find((p) => p.id === (config.config?.provider ?? DEFAULT_PROVIDER));
      if (!provider) return { kind: "attention", label: "Choose a provider" };
      if (provider.keys.some((name) => secrets[name]?.error)) return { kind: "attention", label: "The keychain could not be read" };
      return provider.keys.some((name) => secrets[name]?.present)
        ? { kind: "ok", label: `${provider.label} key set` }
        : { kind: "attention", label: `${provider.label} key missing` };
    }
    case "drive": {
      if (!config || !secrets) return null;
      const drive = driveStatus(config, secrets);
      if (drive === "complete") return { kind: "ok", label: "Google Drive configured" };
      return drive === "partial" ? { kind: "attention", label: "Google Drive is partly configured" } : null;
    }
    case "r2": {
      if (!config || !secrets) return null;
      if (R2_SECRET_NAMES.some((name) => secrets[name]?.error)) return { kind: "attention", label: "The keychain could not be read" };
      const r2 = r2Status(config, secrets);
      if (r2 === "complete") return { kind: "ok", label: "Cloudflare R2 configured" };
      return r2 === "partial" ? { kind: "attention", label: "Cloudflare R2 is partly configured" } : null;
    }
    case "remote":
      return config?.config?.remote_access ? { kind: "ok", label: "Remote access on" } : null;
    default:
      return null;
  }
}

export function stateLabel(state) {
  switch (state?.state) {
    case "running": return state.adopted ? `Running on port ${state.port} (server started outside the app)` : `Running on port ${state.port}`;
    case "starting": return `Starting on port ${state.port}…`;
    case "failed": return "Failed";
    case "stopped": return "Stopped";
    default: return "…";
  }
}

/** "just now", "3 minutes ago", "2 hours ago", "4 days ago" for Unix seconds. */
export function formatAgo(unixSeconds, nowMs = Date.now()) {
  const seconds = Math.max(0, Math.floor(nowMs / 1000 - Number(unixSeconds)));
  const plural = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"} ago`;
  if (seconds < 60) return "just now";
  if (seconds < 3600) return plural(Math.floor(seconds / 60), "minute");
  if (seconds < 86400) return plural(Math.floor(seconds / 3600), "hour");
  return plural(Math.floor(seconds / 86400), "day");
}

/** The panel's last-check line for an updater status. */
export function lastCheckLabel(status, nowMs = Date.now()) {
  if (!status) return "";
  const failure = status.lastFailure;
  if (failure && (status.lastChecked == null || failure.at >= status.lastChecked)) {
    return `Last check failed ${formatAgo(failure.at, nowMs)}: ${failure.reason}`;
  }
  if (status.lastChecked != null) return `Checked ${formatAgo(status.lastChecked, nowMs)}`;
  return "Not checked yet";
}

// ---------------------------------------------------------------------------
// Cloudflare R2. Mirrors shared/cloudflare-r2-config.mjs (server) and
// config.rs (Rust) with English messages; all three are tested against
// shared/fixtures/cloudflare-r2-validation.json. Field names are the
// server's: accountId, jurisdiction, bucket, prefix, accessKeyId,
// secretAccessKey.
// ---------------------------------------------------------------------------

export const R2_JURISDICTIONS = [
  { id: "default", label: "Default" },
  { id: "eu", label: "European Union (EU)" },
];

const R2_MESSAGES = {
  accountId: "An account ID is 32 hexadecimal characters (Cloudflare dashboard › R2 › Account details).",
  jurisdiction: "Choose Default or EU.",
  bucket: "A bucket name is 3 to 63 lowercase letters, digits or -, starting and ending with a letter or digit.",
  prefix: "Use letters, digits, ., _ and -, with / between folders (at most 8 levels and 256 characters).",
  accessKeyId: "One line without spaces, 16 to 128 characters.",
  secretAccessKey: "One line without spaces, 32 to 256 characters.",
};

const R2_WARNINGS = {
  accessKeyId: "Usually 32 hexadecimal characters: check that this is not the API token value.",
  secretAccessKey: "Usually 64 hexadecimal characters: check that this is not the API token value.",
};

const SINGLE_LINE_NO_SPACE = /^[^\s\0]+$/u;

/** The stored form: trimmed, lowercase account ID and jurisdiction, prefix without leading or trailing /. */
export function normalizeR2Field(field, raw) {
  const value = String(raw ?? "").trim();
  if (field === "accountId" || field === "jurisdiction") return value.toLowerCase();
  if (field === "prefix") return value.replace(/^\/+/, "").replace(/\/+$/, "");
  return value;
}

function validR2Prefix(prefix) {
  if (!prefix) return true;
  if (prefix.length > 256) return false;
  const segments = prefix.split("/");
  return segments.length <= 8 && segments.every((segment) => /^[A-Za-z0-9._-]+$/.test(segment) && segment !== "." && segment !== "..");
}

/** The error for a normalized, non-empty value, or null. */
export function validateR2Field(field, value) {
  const text = String(value ?? "");
  switch (field) {
    case "accountId": return /^[0-9a-f]{32}$/.test(text) ? null : R2_MESSAGES.accountId;
    case "jurisdiction": return R2_JURISDICTIONS.some((item) => item.id === text) ? null : R2_MESSAGES.jurisdiction;
    case "bucket": return /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(text) ? null : R2_MESSAGES.bucket;
    case "prefix": return validR2Prefix(text) ? null : R2_MESSAGES.prefix;
    case "accessKeyId":
      return SINGLE_LINE_NO_SPACE.test(text) && text.length >= 16 && text.length <= 128 ? null : R2_MESSAGES.accessKeyId;
    case "secretAccessKey":
      return SINGLE_LINE_NO_SPACE.test(text) && text.length >= 32 && text.length <= 256 ? null : R2_MESSAGES.secretAccessKey;
    default: return "Unknown field.";
  }
}

/** A non-blocking format hint for a valid credential, or null. */
export function r2CredentialWarning(field, value) {
  if (validateR2Field(field, value)) return null;
  if (field === "accessKeyId" && !/^[0-9a-f]{32}$/i.test(value)) return R2_WARNINGS.accessKeyId;
  if (field === "secretAccessKey" && !/^[0-9a-f]{64}$/i.test(value)) return R2_WARNINGS.secretAccessKey;
  return null;
}

const ENDPOINT_PASTE = /^(?:https?:\/\/)?([0-9a-f]{32})(?:\.(eu))?\.r2\.cloudflarestorage\.com(?::443)?(?:\/.*)?$/i;

/** An S3 endpoint pasted into the account ID field → { accountId, jurisdiction }, or null. */
export function parseR2EndpointPaste(raw) {
  const match = String(raw ?? "").trim().match(ENDPOINT_PASTE);
  return match ? { accountId: match[1].toLowerCase(), jurisdiction: match[2] ? "eu" : "default" } : null;
}

/** https://<account>[.eu].r2.cloudflarestorage.com, or null without a valid account ID. */
export function deriveR2Endpoint(accountId, jurisdiction = "default") {
  const id = normalizeR2Field("accountId", accountId);
  if (!/^[0-9a-f]{32}$/.test(id)) return null;
  return `https://${id}${normalizeR2Field("jurisdiction", jurisdiction) === "eu" ? ".eu" : ""}.r2.cloudflarestorage.com`;
}

/** "…ab12": the last four characters, none for values shorter than 8 (secrets.rs `hint`). */
export function r2Hint(value) {
  const chars = Array.from(String(value ?? ""));
  if (!chars.length) return null;
  return chars.length < 8 ? "…" : `…${chars.slice(-4).join("")}`;
}

/**
 * The R2 setup: "complete" with account ID, bucket and both credentials,
 * "partial" with some of them (or a prefix), "empty" otherwise. The
 * jurisdiction has a default, so it does not count.
 */
export function r2Status(config, secrets) {
  const r2 = config?.config?.cloudflare_r2;
  const required = [r2?.account_id, r2?.bucket, ...R2_SECRET_NAMES.map((name) => secrets?.[name]?.present)].map(Boolean);
  if (required.every(Boolean)) return "complete";
  return required.some(Boolean) || Boolean(r2?.prefix) ? "partial" : "empty";
}

/** English text for the server's R2 error codes (the server's own messages are Italian). */
export const R2_ERROR_TEXT = {
  configuration_incomplete: "Fill in the account ID, the bucket and both credentials first.",
  configuration_invalid: "The Cloudflare R2 configuration is not valid.",
  r2_credentials_invalid: "Cloudflare does not recognize the Access Key ID. Replace the credentials.",
  r2_signature_invalid: "The Secret Access Key does not match the Access Key ID. Replace the credentials.",
  r2_bucket_not_found: "The bucket does not exist in this account or jurisdiction. Check the name and the jurisdiction (an EU bucket needs EU).",
  r2_access_denied: "The token has no access to this bucket. Use an Object Read & Write token scoped to it.",
  r2_write_denied: "The token can read the bucket but not write to it. It needs Object Read & Write.",
  r2_delete_denied: "The token cannot delete objects in the bucket. It needs Object Read & Write.",
  r2_clock_skew: "This computer's clock is off compared with Cloudflare. Synchronize the system time.",
  r2_unreachable: "Cloudflare R2 cannot be reached right now. Try again.",
  r2_unavailable: "Cloudflare R2 answered with a temporary error. Try again.",
  r2_unexpected_response: "Cloudflare R2 sent an unexpected answer. Try again.",
  archive_maintenance: "The archive is busy with another operation. Try again in a moment.",
  managed_by_desktop: "The configuration is managed by the desktop app.",
  cross_origin_request: "The server refused the request.",
};

/** The text for a `{ code, message }` error: the English one for known codes. */
export function r2ErrorText(error) {
  if (!error) return "";
  return R2_ERROR_TEXT[error.code] || error.message || "The connection test failed.";
}

/** The label of an R2 status envelope's `state`. */
export function r2StateLabel(state) {
  switch (state) {
    case "unconfigured": return "Not configured";
    case "configuration_incomplete": return "Incomplete";
    case "configuration_invalid": return "Not valid";
    case "configured": return "Not tested yet";
    case "verifying": return "Testing…";
    case "connected": return "Connected";
    case "error": return "Error";
    default: return "";
  }
}

// ---------------------------------------------------------------------------
// Cloud backup (Cloudflare R2) summary in the control panel
// (docs/cloudflare-r2-feature-06.md). The actions stay in the web UI.

const EN_NUMBER = new Intl.NumberFormat("en-US");
const EN_DECIMAL = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

function decimalBytes(value) {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes >= 1e9) return [bytes / 1e9, "GB"];
  if (bytes >= 1e6) return [bytes / 1e6, "MB"];
  if (bytes >= 1e3) return [bytes / 1e3, "kB"];
  return [bytes, "B"];
}

/** Decimal bytes (10^6 = MB), like the web UI's `formatR2Bytes`, with a decimal point. */
export function formatR2BytesEn(bytes) {
  const [value, unit] = decimalBytes(bytes);
  return `${unit === "B" ? EN_NUMBER.format(value) : EN_DECIMAL.format(value)} ${unit}`;
}

/** English twin of the web UI's `formatTransfer`: "Uploading · 120/450 files · 85.3/312.0 MB · 2.4 MB/s · about 2 min". */
export function formatTransferEn(transfer) {
  if (!transfer || typeof transfer !== "object") return null;
  const phases = { scanning: "Checking files", verifying: "Verifying", publishing: "Publishing", swapping: "Replacing the archive" };
  const label = phases[transfer.phase] || (transfer.direction === "download" ? "Downloading" : "Uploading");
  const files = Math.max(0, Number(transfer.files) || 0);
  const total = Math.max(0, Number(transfer.bytes) || 0);
  const done = Math.min(total, Math.max(0, Number(transfer.doneBytes) || 0));
  const filesText = `${EN_NUMBER.format(Math.min(files, Number(transfer.doneFiles) || 0))}/${EN_NUMBER.format(files)} ${files === 1 ? "file" : "files"}`;
  let bytesText = "";
  if (total) {
    const [, unit] = decimalBytes(total);
    const divisor = { GB: 1e9, MB: 1e6, kB: 1e3, B: 1 }[unit];
    const format = unit === "B" ? EN_NUMBER : EN_DECIMAL;
    bytesText = `${format.format(done / divisor)}/${format.format(total / divisor)} ${unit}`;
  }
  const rateText = Number(transfer.bytesPerSecond) > 0 ? `${formatR2BytesEn(transfer.bytesPerSecond)}/s` : "";
  const eta = Number(transfer.etaSeconds);
  const etaText = transfer.etaSeconds === null || transfer.etaSeconds === undefined || !Number.isFinite(eta) || eta < 0 ? ""
    : eta < 60 ? "less than a minute" : eta < 3600 ? `about ${Math.round(eta / 60)} min` : `about ${Math.round(eta / 3600)} h`;
  const ratio = total ? done / total : null;
  return { label, filesText, bytesText, rateText, etaText, ratio, line: [label, files ? filesText : "", bytesText, rateText, etaText].filter(Boolean).join(" · ") };
}

const RESTORE_RUNNING = new Set(["downloading", "verifying", "swapping"]);

/** True while an R2 restore (download or swap) or archive maintenance runs: updates wait. */
export function r2RestoreBusy(status) {
  return Boolean(status && (RESTORE_RUNNING.has(status.restore?.stage) || status.maintenance?.active));
}

/** True while something moves (fast polling). */
export function r2TransferRunning(status) {
  return r2RestoreBusy(status) || Boolean(status?.backup?.transfer) || ["scanning", "syncing", "publishing"].includes(status?.backup?.state);
}

function shortTime(iso, now = Date.now()) {
  const time = Date.parse(iso || "");
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const sameDay = new Date(now).toDateString() === date.toDateString();
  return sameDay
    ? date.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** The one-line Cloud backup summary of an R2 status envelope: `{ tone, text }`. */
export function r2BackupSummary(status, now = Date.now()) {
  if (!status) return { tone: "muted", text: "Unknown: the server is not running." };
  const backup = status.backup;
  const restore = status.restore;
  if (RESTORE_RUNNING.has(restore?.stage)) {
    const transfer = formatTransferEn(restore.transfer);
    return { tone: "busy", text: restore.stage === "swapping" ? "Restoring… replacing the archive" : `Restoring…${transfer ? ` ${transfer.line}` : ""}` };
  }
  if (restore?.stage === "interrupted" && restore.resumable) return { tone: "warn", text: "Restore interrupted: resume it in Wardrobe." };
  if (!status.configured) return { tone: "muted", text: "Not configured." };
  if (!backup?.enabled) return { tone: "muted", text: "Off: the archive is only on this computer." };
  if (backup.state === "conflict") return { tone: "warn", text: "Paused: another computer updated the backup." };
  if (backup.state === "paused") return { tone: "warn", text: backup.pausedReason === "target_changed" ? "Paused: the bucket or prefix changed." : "Paused." };
  if (backup.outageNotice) return { tone: "warn", text: "Offline: changes are kept on this computer." };
  const transfer = formatTransferEn(backup.transfer);
  if (transfer) return { tone: "busy", text: transfer.line };
  if (backup.state === "error") return { tone: "error", text: `Stopped: ${backup.error?.message || "an error needs attention"}.` };
  if (backup.state === "retry_wait") return { tone: "warn", text: `Retrying at ${shortTime(backup.retryAt, now)}.` };
  if (backup.lastCompletedAt) return { tone: "ok", text: `Up to date · last backup ${shortTime(backup.lastCompletedAt, now)}` };
  return { tone: "ok", text: "On: the first backup starts shortly." };
}

// ---------------------------------------------------------------------------
// Local backup files (docs/local-backup-feature-04.md)
// ---------------------------------------------------------------------------

/** The settings groups of a backup, in display order (src-tauri/src/backup.rs). */
export const BACKUP_GROUPS = [
  { id: "ai", label: "AI" },
  { id: "google-drive", label: "Google Drive" },
  { id: "cloudflare-r2", label: "Cloudflare R2" },
];

export function backupGroupLabel(id) {
  return BACKUP_GROUPS.find((group) => group.id === id)?.label ?? id;
}

/** `wardrobe-backup-YYYYMMDD-HHmmss.zip` in local time, like the CLI's `backupFileName`. */
export function backupFileName(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `wardrobe-backup-${day}-${time}.zip`;
}

export const MIN_BACKUP_PASSPHRASE = 12;
export const MAX_BACKUP_PASSPHRASE = 1024;

/**
 * The passphrase for the keys and tokens of a backup: 12 to 1024 characters
 * (code points after NFC, as the CLI counts them). With `confirm` (export),
 * both fields must match. Returns an error message or "".
 */
export function validateBackupPassphrase(passphrase, confirm) {
  const value = String(passphrase ?? "");
  if (!value.trim()) return "Enter a passphrase.";
  const length = [...value.normalize("NFC")].length;
  if (length < MIN_BACKUP_PASSPHRASE) return `Use at least ${MIN_BACKUP_PASSPHRASE} characters.`;
  if (length > MAX_BACKUP_PASSPHRASE) return `Use at most ${MAX_BACKUP_PASSPHRASE} characters.`;
  if (confirm !== undefined && confirm !== value) return "The two passphrases differ.";
  return "";
}

const BACKUP_PHASES = {
  scanning: "Checking the wardrobe",
  writing: "Writing the backup file",
  extracting: "Extracting",
  verifying: "Verifying",
  placing: "Moving the data into place",
};

/** "Writing the backup file · 12/30 files · 1.2 MB of 3.4 MB" for a `backup-progress` event. */
export function formatBackupProgress(progress) {
  if (!progress) return "";
  const parts = [BACKUP_PHASES[progress.phase] ?? "Working"];
  if (progress.files) parts.push(`${(progress.doneFiles ?? 0).toLocaleString("en-US")}/${progress.files.toLocaleString("en-US")} files`);
  if (progress.bytes) parts.push(`${formatBytes(progress.doneBytes)} of ${formatBytes(progress.bytes)}`);
  return parts.join(" · ");
}

/** "TEST", "PROD" or "Not set" for a backup's `aiMode`. */
export function aiModeLabel(mode) {
  if (mode === "test") return "TEST";
  if (mode === "prod") return "PROD";
  return "Not set";
}

/** Error codes after which the import card stays open (nothing changed). */
export const BACKUP_RETRY_CODES = ["passphrase_invalid", "passphrase_required", "passphrase_weak", "settings_rejected"];
