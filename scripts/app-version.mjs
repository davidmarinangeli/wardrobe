import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Undefined once esbuild turns the server into CommonJS (desktop sidecar):
// the bundle defines WARDROBE_VERSION instead.
const moduleFile = typeof import.meta?.url === "string" ? fileURLToPath(import.meta.url) : null;
const scriptRoot = moduleFile ? path.resolve(path.dirname(moduleFile), "..") : null;

/**
 * The Wardrobe version: the bundle's `WARDROBE_VERSION`, else the `version`
 * of the repo's `package.json`, else the one in `root`, else "0.0.0".
 * Shared by the standalone server (`/api/health`, `export-data`) and the
 * local backup API (the manifest's `app.version`).
 */
export function readAppVersion(root) {
  // eslint-disable-next-line no-undef
  if (typeof WARDROBE_VERSION === "string" && WARDROBE_VERSION) return WARDROBE_VERSION;
  for (const dir of [scriptRoot, root]) {
    if (!dir) continue;
    try {
      const version = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")).version;
      if (typeof version === "string" && version) return version;
    } catch { /* try the next location */ }
  }
  return "0.0.0";
}
