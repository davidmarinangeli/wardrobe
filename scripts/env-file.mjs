import { randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";

/**
 * The `.env` file of a checkout: parsing and serialized, atomic edits.
 *
 * Shared by the setup API (AI keys) and the Cloudflare R2 settings API, so two
 * saves from different screens never lose each other's lines. The desktop app
 * never writes here (WARDROBE_MANAGED_CONFIG refuses both APIs first).
 */

const ENV_LINE = /^([A-Z0-9_]+)=/;

/**
 * Rewrites matching KEY=... lines in place (preserving every other line,
 * including comments) and appends any keys that weren't already present, so a
 * hand-edited .env keeps its shape.
 */
export function upsertEnvValues(content, values) {
  const lines = (content ?? "").split("\n");
  const seen = new Set();
  const updated = lines.map((line) => {
    const match = line.match(ENV_LINE);
    if (match && Object.prototype.hasOwnProperty.call(values, match[1])) {
      seen.add(match[1]);
      return `${match[1]}=${values[match[1]]}`;
    }
    return line;
  });
  const additions = Object.entries(values).filter(([key]) => !seen.has(key));
  if (additions.length) {
    if (updated.length && updated[updated.length - 1].trim() !== "") updated.push("");
    for (const [key, value] of additions) updated.push(`${key}=${value}`);
  }
  while (updated.length > 1 && updated[updated.length - 1] === "" && updated[updated.length - 2] === "") updated.pop();
  return `${updated.join("\n").replace(/\n+$/, "")}\n`;
}

/**
 * Removes every `KEY=...` (or `export KEY=...`) line for the given keys. The
 * lines are dropped, not emptied: an empty value would still shadow nothing,
 * but a removed key reads the same as one never set.
 */
export function removeEnvKeys(content, keys) {
  const remove = new Set(keys);
  const lines = (content ?? "").split("\n").filter((line) => {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=/);
    return !(match && remove.has(match[1]));
  });
  while (lines.length > 1 && lines[lines.length - 1] === "" && lines[lines.length - 2] === "") lines.pop();
  const joined = lines.join("\n").replace(/\n+$/, "");
  return joined ? `${joined}\n` : "";
}

/**
 * Parses .env text the way `node --env-file` does (`KEY=value`, quotes,
 * `export`, comments), so a reload sees exactly what a restart would.
 */
export function parseEnvContent(content) {
  return parseEnv(String(content ?? ""));
}

async function readTextFile(file) {
  try { return await readFile(file, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

/** The parsed `<root>/.env`, or `{}` when there is none. */
export async function readEnvFile(root) {
  return parseEnvContent((await readTextFile(path.join(root, ".env"))) ?? "");
}

let queue = Promise.resolve();

/**
 * Applies `set` (key → value) and `remove` (keys) to `<root>/.env`, one edit
 * at a time per process. A missing `.env` starts from `.env.example` (as the
 * setup wizard always did). The file is replaced atomically; a new file is
 * created owner-only (0600) where the platform supports it.
 *
 * Resolves `{ envPath, content, removed }`: `removed` lists the keys that
 * were in the file and are gone now.
 */
export function updateEnvFile(root, { set = {}, remove = [] } = {}) {
  const run = queue.then(async () => {
    const envPath = path.join(root, ".env");
    const current = await readTextFile(envPath);
    const base = current ?? (await readTextFile(path.join(root, ".env.example"))) ?? "";
    const before = parseEnvContent(base);
    let content = remove.length ? removeEnvKeys(base, remove) : base;
    if (Object.keys(set).length) content = upsertEnvValues(content, set);
    const removed = remove.filter((key) => Object.prototype.hasOwnProperty.call(before, key) && !Object.prototype.hasOwnProperty.call(set, key));
    let mode = 0o600;
    if (current !== null) {
      try { mode = (await stat(envPath)).mode & 0o777; } catch { /* keep the default */ }
    }
    const temporary = path.join(root, `.env.${process.pid}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, content, { mode });
      await rename(temporary, envPath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    return { envPath, content, removed };
  });
  queue = run.catch(() => {});
  return run;
}
