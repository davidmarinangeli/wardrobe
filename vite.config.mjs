import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { apiPlugins } from "./scripts/api-plugins.mjs";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  return {
    optimizeDeps: {
      include: ["react", "react-dom/client"],
    },
    server: {
      host: "0.0.0.0",
      allowedHosts: ["terminal.local", "localhost"],
      fs: {
        // Keep Vite's built-in sensitive-file patterns and also deny the
        // private OAuth control directory, including custom nested data roots.
        // The default data/ sits in the project root, so the previous archives
        // an import keeps next to it (<data>.before-import-*, personal photos)
        // land there too.
        deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/.google-drive/**", "**/.cloudflare-r2/**", "**/.local-backup/**", "**/*.before-import-*/**"],
      },
      // The runtime cache (WARDROBE_CACHE_DIR, default .cache/) holds the
      // ~470 MB background-removal model and the drape portrait: nothing in it
      // is source, so the watcher has no reason to follow it. desktop/ is the
      // Tauri shell (its own package, Rust target/ and sidecar resources).
      // .local-backup/ holds thousands of hard links while an export runs, and
      // a kept previous archive (<data>.before-import-*) thousands of photos.
      watch: {
        ignored: ["**/.cache/**", "**/desktop/**", "**/.local-backup/**", "**/*.before-import-*/**"],
      },
      warmup: {
        clientFiles: ["./src/main.jsx"],
      },
    },
    preview: {
      host: "0.0.0.0",
      port: 4173,
      allowedHosts: ["localhost"],
    },
    // The plugin list and its order live in scripts/api-plugins.mjs, shared
    // with the standalone server (scripts/server.mjs).
    plugins: apiPlugins({ env, react: react() }),
  };
});
