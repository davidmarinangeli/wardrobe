import path from "node:path";
import {
  R2_CREDENTIAL_FIELDS,
  R2_DEFAULT_JURISDICTION,
  R2_ENV,
  R2_ENV_KEYS,
  R2_VALUE_FIELDS,
  r2Hint,
  readCloudflareR2Config,
  validateR2Values,
} from "../shared/cloudflare-r2-config.mjs";
import { archiveMaintenanceStatus, createArchiveRequestHandler } from "./archive-coordinator.mjs";
import { readEnvFile, updateEnvFile } from "./env-file.mjs";
import { createPrivateFileGuard } from "./google-drive-api.mjs";
import { clearR2Verification, createR2Verifier, R2_PRIVATE_DIRECTORY, r2SafeError } from "./cloudflare-r2-verify.mjs";
import { isManagedConfig } from "./runtime-config.mjs";
import { isSameOriginRequest } from "./same-origin.mjs";

/**
 * Cloudflare R2 settings: read and write the R2 configuration, and test the
 * connection. Backup, sync and restore are not here (see
 * docs/cloudflare-r2-settings-ui-plan.md, "Agganci").
 *
 * Web / `npm run start`: values live in `.env` and are written by this API.
 * Desktop app (WARDROBE_MANAGED_CONFIG): the control panel owns them (config
 * and keychain) and passes them as environment; every write here answers 409.
 *
 * No response ever contains the Secret Access Key or the full Access Key ID.
 *
 * Options:
 * - `env`: the settings object read before `process.env` (as every plugin).
 * - `onEnvSaved({ envPath, content, removed })`: the standalone server's
 *   in-place reload. Without it (Vite) the `.env` write restarts the server.
 * - `archiveStatus()`: `{ backup, restore, archiveGeneration }` from
 *   cloudflareR2ArchiveApi, merged into the status envelope.
 * - `isBackupActive()`: whether R2 backup is on (the implementation plan
 *   provides it); destination changes and removals are refused while it is.
 * - `fetchImpl`, `now`: injected into the connection test.
 */

const ROUTE_PREFIX = "/api/cloudflare-r2/";
const FIELD_ENV = Object.freeze({ ...R2_ENV });
const TARGET_FIELDS = new Set(["accountId", "jurisdiction", "bucket", "prefix"]);

const MESSAGES = Object.freeze({
  invalid_request: "La richiesta non è valida.",
  cross_origin_request: "La richiesta deve provenire da questa applicazione.",
  method_not_allowed: "Metodo non consentito.",
  not_found: "Risorsa non trovata.",
  managed_by_desktop: "Le impostazioni di Cloudflare R2 sono gestite dall’app desktop.",
  validation_failed: "Alcuni campi non sono validi.",
  env_locked: "Alcuni valori arrivano dall’ambiente del processo e non dal file .env: toglili da lì per modificarli qui.",
  r2_in_use: "Il backup su Cloudflare R2 è attivo: disattivalo prima di cambiare destinazione o rimuovere la configurazione.",
  nothing_to_save: "Non c’è nulla da salvare.",
  internal_error: "Errore interno del server.",
});

class R2SettingsError extends Error {
  constructor(code, status, { fields, retryable = false } = {}) {
    super(MESSAGES[code] || r2SafeError(code).message);
    this.code = code;
    this.status = status;
    this.fields = fields;
    this.retryable = retryable;
  }
}

function json(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.end(JSON.stringify(value));
}

function errorBody(error) {
  const body = { code: error.code, message: error.message, retryable: Boolean(error.retryable) };
  if (error.fields) body.fields = error.fields;
  return { error: body };
}

async function readJsonBody(req, maxBytes = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new R2SettingsError("invalid_request", 413);
    chunks.push(chunk);
  }
  if (!chunks.length) throw new R2SettingsError("invalid_request", 400);
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new R2SettingsError("invalid_request", 400); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new R2SettingsError("invalid_request", 400);
  return value;
}

export function cloudflareR2SettingsApi(options = {}) {
  let root;
  let dataDir;
  let verifier;
  let guard;
  const setting = (name) => options.env?.[name] || process.env[name] || "";
  const managed = () => isManagedConfig((name) => setting(name));
  const backupActive = () => Boolean(options.isBackupActive?.());

  /**
   * Fields whose value comes from the process environment rather than `.env`:
   * a write to `.env` would not change them (Vite's loadEnv and
   * `node --env-file` both let the environment win).
   */
  async function lockedFields() {
    if (managed()) return [];
    const file = await readEnvFile(root);
    return [...R2_VALUE_FIELDS, ...R2_CREDENTIAL_FIELDS].filter((field) => {
      const key = FIELD_ENV[field];
      const fromProcess = typeof process.env[key] === "string" && process.env[key] !== "";
      return fromProcess && file[key] !== process.env[key];
    });
  }

  async function configPayload() {
    const config = readCloudflareR2Config(setting);
    const credential = (value) => ({ present: Boolean(value), hint: r2Hint(value) });
    const isManaged = managed();
    return {
      managed: isManaged,
      editable: !isManaged,
      state: config.state,
      missing: config.missing,
      invalid: config.invalid,
      values: config.values,
      endpoint: config.endpoint,
      endpointOverridden: config.endpointOverridden,
      credentials: {
        accessKeyId: credential(config.credentials.accessKeyId),
        secretAccessKey: credential(config.credentials.secretAccessKey),
      },
      lockedFields: await lockedFields(),
    };
  }

  async function archiveExtras() {
    const empty = { backup: null, restore: null };
    if (typeof options.archiveStatus !== "function") return empty;
    try { return { ...empty, ...(await options.archiveStatus()) }; }
    catch { return empty; }
  }

  async function statusPayload() {
    const config = readCloudflareR2Config(setting);
    const verification = config.configured ? await verifier.current(config) : null;
    let state = config.state;
    if (config.configured) {
      if (verifier.running) state = "verifying";
      else if (verification?.current) state = verification.ok ? "connected" : "error";
      else state = "configured";
    }
    let endpointHost = null;
    try { endpointHost = config.endpoint ? new URL(config.endpoint).host : null; } catch { endpointHost = null; }
    return {
      configured: config.configured,
      state,
      missing: config.missing,
      invalid: config.invalid,
      managed: managed(),
      target: config.configured
        ? { bucket: config.values.bucket, prefix: config.keyPrefix, jurisdiction: config.values.jurisdiction, endpointHost }
        : null,
      verification,
      // Filled by cloudflareR2ArchiveApi (sync, restore) when it is installed.
      ...(await archiveExtras()),
      maintenance: await archiveMaintenanceStatus(dataDir),
    };
  }

  async function writeEnv(update) {
    const saved = await updateEnvFile(root, update);
    if (typeof options.onEnvSaved === "function") {
      await options.onEnvSaved(saved);
      return false;
    }
    // Vite watches .env and restarts itself (the page reloads).
    return true;
  }

  function assertWritable() {
    if (managed()) throw new R2SettingsError("managed_by_desktop", 409);
  }

  async function assertNotLocked(fields) {
    const locked = await lockedFields();
    const blocked = fields.filter((field) => locked.includes(field));
    if (blocked.length) {
      throw new R2SettingsError("env_locked", 409, { fields: Object.fromEntries(blocked.map((field) => [field, MESSAGES.env_locked])) });
    }
  }

  async function saveConfig(input) {
    assertWritable();
    const values = input.values ?? {};
    const credentials = input.credentials;
    if (typeof values !== "object" || Array.isArray(values) || (credentials != null && (typeof credentials !== "object" || Array.isArray(credentials)))) {
      throw new R2SettingsError("invalid_request", 400);
    }
    const unknown = Object.keys(values).filter((field) => !R2_VALUE_FIELDS.includes(field));
    if (unknown.length) throw new R2SettingsError("validation_failed", 400, { fields: Object.fromEntries(unknown.map((field) => [field, "Campo sconosciuto."])) });
    const candidate = { ...values };
    if (credentials != null) {
      const extra = Object.keys(credentials).filter((field) => !R2_CREDENTIAL_FIELDS.includes(field));
      if (extra.length) throw new R2SettingsError("validation_failed", 400, { fields: Object.fromEntries(extra.map((field) => [field, "Campo sconosciuto."])) });
      for (const field of R2_CREDENTIAL_FIELDS) candidate[field] = credentials[field];
    }
    const required = credentials != null ? [...R2_CREDENTIAL_FIELDS] : [];
    const result = validateR2Values(candidate, { required });
    if (!result.valid) throw new R2SettingsError("validation_failed", 400, { fields: result.fields });

    const current = readCloudflareR2Config(setting);
    const changed = Object.keys(result.values).filter((field) => {
      if (R2_CREDENTIAL_FIELDS.includes(field)) return true;
      const before = field === "jurisdiction" ? current.values.jurisdiction : current.values[field];
      const after = field === "jurisdiction" ? (result.values.jurisdiction || R2_DEFAULT_JURISDICTION) : result.values[field];
      return before !== after;
    });
    if (!changed.length) throw new R2SettingsError("nothing_to_save", 400);
    await assertNotLocked(changed);
    if (backupActive() && changed.some((field) => TARGET_FIELDS.has(field))) throw new R2SettingsError("r2_in_use", 409);

    const set = {};
    const remove = [];
    for (const field of changed) {
      const value = result.values[field];
      const key = FIELD_ENV[field];
      // The default jurisdiction and an empty prefix are the absence of the key.
      if (!value || (field === "jurisdiction" && value === R2_DEFAULT_JURISDICTION)) remove.push(key);
      else set[key] = value;
    }
    return writeEnv({ set, remove });
  }

  async function clearKeys(fields, { resetVerification = false } = {}) {
    assertWritable();
    if (backupActive()) throw new R2SettingsError("r2_in_use", 409);
    await assertNotLocked(fields);
    const keys = fields.map((field) => FIELD_ENV[field]);
    if (fields.length === R2_VALUE_FIELDS.length + R2_CREDENTIAL_FIELDS.length) keys.push(R2_ENV.endpoint);
    const restarting = await writeEnv({ remove: keys });
    if (resetVerification) await clearR2Verification(dataDir);
    return restarting;
  }

  async function verify() {
    const config = readCloudflareR2Config(setting);
    if (!config.configured) {
      const code = config.state === "configuration_invalid" ? "configuration_invalid" : "configuration_incomplete";
      throw new R2SettingsError(code, 409);
    }
    return verifier.verify(config);
  }

  async function handler(req, res, next) {
    const url = new URL(req.url || "/", "http://localhost");
    if (!url.pathname.startsWith(ROUTE_PREFIX)) return next();
    const route = url.pathname.slice(ROUTE_PREFIX.length);
    // Backup and restore routes belong to cloudflareR2ArchiveApi.
    if (route.startsWith("archive/")) return next();
    const method = req.method || "GET";
    try {
      const routes = {
        config: ["GET", "POST"],
        status: ["GET"],
        verify: ["POST"],
        "credentials/clear": ["POST"],
        "config/clear": ["POST"],
      };
      if (!routes[route]) throw new R2SettingsError("not_found", 404);
      if (!routes[route].includes(method)) throw new R2SettingsError("method_not_allowed", 405);
      if (method === "GET") {
        return json(res, 200, route === "config" ? await configPayload() : await statusPayload());
      }
      if (!isSameOriginRequest(req)) throw new R2SettingsError("cross_origin_request", 403);
      const input = await readJsonBody(req);
      if (route === "verify") return json(res, 200, { verification: await verify() });
      let restarting;
      if (route === "config") restarting = await saveConfig(input);
      else if (route === "credentials/clear") restarting = await clearKeys([...R2_CREDENTIAL_FIELDS]);
      else restarting = await clearKeys([...R2_VALUE_FIELDS, ...R2_CREDENTIAL_FIELDS], { resetVerification: true });
      return json(res, 200, { saved: true, restarting, config: await configPayload() });
    } catch (error) {
      if (error instanceof R2SettingsError) return json(res, error.status, errorBody(error));
      if (error?.code === "archive_maintenance") return json(res, 503, errorBody({ code: "archive_maintenance", message: "L’archivio è in manutenzione. Riprova tra poco.", retryable: true }));
      console.warn(`[cloudflare-r2] settings request failed: ${error?.code || error?.name || "error"}`);
      return json(res, 500, errorBody({ code: "internal_error", message: MESSAGES.internal_error, retryable: true }));
    }
  }

  function install(server) {
    server.middlewares.use(guard);
    server.middlewares.use(createArchiveRequestHandler(dataDir, handler));
  }

  return {
    name: "wardrobe-cloudflare-r2-settings-api",
    apply: "serve",
    configResolved(config) {
      root = config.root;
      dataDir = path.resolve(root, setting("WARDROBE_DATA_DIR") || "data");
      verifier = createR2Verifier({ dataDir, fetchImpl: options.fetchImpl, now: options.now, timeoutMs: options.timeoutMs });
      guard = createPrivateFileGuard({
        root,
        privateDir: path.join(dataDir, R2_PRIVATE_DIRECTORY),
        publicDir: path.resolve(root, config.publicDir || "public"),
        buildDir: path.resolve(root, config.build?.outDir || "dist"),
      });
    },
    configureServer: install,
    configurePreviewServer: install,
  };
}

/** Every R2 environment key, for tests and docs. */
export const CLOUDFLARE_R2_ENV_KEYS = R2_ENV_KEYS;
