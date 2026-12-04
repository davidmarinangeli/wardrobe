# Agent & Advanced Setup Guide

This page covers everything an agent (Codex, Claude Code, or otherwise) needs to set up or operate this repo hands-off, plus the full environment variable reference for manual/advanced configuration. For the human-facing overview and the in-browser quick start, see [README.md](README.md). Google Drive archive setup, portability, scope, and recovery are documented in [docs/google-drive-operations.md](docs/google-drive-operations.md).

## Import with Codex

This repo includes two Codex skills: one imports clothes and generates modeled item photos; the other styles complete outfits and generates a modeled lookbook.

```text
$import-clothes Import the clothes from ~/Pictures/outfits, create modeled photos, and add them to this wardrobe.
$generate-outfits Create modeled outfit ideas from my wardrobe.
```

Open the cloned repo in Codex and run either prompt. The import skill asks for a local model-reference PNG when needed, reviews every cutout and modeled photo, then writes to `data/library.json` and `data/imported/`. The outfit skill asks how many looks to create, then curates, generates, verifies, and saves the complete collection under `data/`.

## For agents

If you are setting up Wardrobe for a user, ask how they want to import their clothes:

- **Codex:** Ask for a folder or camera-roll location and a model-reference PNG, then extract, model, and import the individual pieces by following [the bundled import skill](.agents/skills/import-clothes/SKILL.md). Afterward, offer to create a requested number of modeled looks with [the outfit-generation skill](.agents/skills/generate-outfits/SKILL.md).
- **Web UI:** The gear icon opens **Settings** with three tabs: **AI** (provider, keys, Gemini TEST/PROD, reference photos), **Local backup** (download a `.zip` of the whole archive, optionally with the non-secret settings, never the keys; and restore one while the server runs, after a preview and an explicit confirmation) and **Cloud backup**, which picks between two providers at its top. **Google Drive** is configured only through the four `GOOGLE_DRIVE_*` values in `.env` (in the desktop app, in its control panel's Google Drive section instead); until they are set its panel explains what is missing. **Cloudflare R2** is configured right in that panel (it writes the `CLOUDFLARE_R2_*` values to `.env`; in the desktop app the panel is read-only and the control panel's Cloudflare R2 section owns them) and has a connection test. The first-run wizard is separate; its **Archive / Cloud backup** shortcut is available in every step and does not require an AI key.
- **Any other agent (no Codex available):** Run `scripts/bulk-import.mjs` (see below) — it imports every detected garment occurrence as an independent wardrobe record without depending on Codex's built-in `imagegen` tool.

### Desktop app

Besides `npm run dev` (Vite) and `npm run start` (standalone server), Wardrobe runs as an installable desktop app for macOS Apple Silicon and Windows x64, downloaded from the GitHub Releases page (install steps for the unsigned builds are in [README.md](README.md#desktop-app)). The app keeps its own data outside any repo clone: `~/Library/Application Support/app.wardrobe.desktop/data` on macOS and `%APPDATA%\app.wardrobe.desktop\data` on Windows, with `config.json` one level up and the model cache in `~/Library/Caches/app.wardrobe.desktop` or `%LOCALAPPDATA%\app.wardrobe.desktop`. Its keys live in the OS keychain and are managed only in the app's Settings window, so do not write a `.env` for it; environment variables are ignored too (provider keys, `AI_PROVIDER`, `GOOGLE_DRIVE_*`, `WARDROBE_*` and the other server settings, including user variables set with `setx` on Windows), and the app does not adopt a server it did not start, such as `npm run start` on the same port; to bring in an existing clone's `data/`, use **Settings › Storage › Import existing data…**. Scripts such as `bulk-import` use `WARDROBE_DATA_DIR` (default: the clone's `data/`); quit the app before pointing one at the app's data directory. Building the app and the release pipeline are documented in [desktop/README.md](desktop/README.md). Remote access from a phone goes through Tailscale (**Settings › Remote access**, or `tailscale serve --bg 5173` plus `WARDROBE_ALLOWED_HOSTS=<machine>.<tailnet>.ts.net` for `npm run start`); see [docs/tailscale-remote-access.md](docs/tailscale-remote-access.md).

## Bulk import without Codex

`scripts/bulk-import.mjs` imports a whole folder of outfit photos in one run, using the same `AI_PROVIDER`/`OPENAI_*`/`GEMINI_*` settings as the web app. It detects every garment in every photo, keeps every detection as an independent candidate without comparing or grouping it with other detections, generates cutouts (and modeled photos, if `data/model-reference.png` exists), and writes v2 records to `data/library.json`. For a review-first workflow use `--prepare --manifest /tmp/wardrobe/manifest.json`, review the generated `items/` and `modeled/` folders, set records to `accepted`, then run `--apply --manifest ...`; each manifest record has an immutable `importId`, so applying the same manifest again updates the same record while candidates with identical image bytes remain separate.

```bash
npm run bulk-import -- --input ~/Pictures/old-wardrobe-photos --dry-run
npm run bulk-import -- --input ~/Pictures/old-wardrobe-photos
```

Run with `--dry-run` first to see what would be imported without writing anything. See `npm run bulk-import -- --help` for all options.

## Configuration

The setup wizard covers the essentials for AI import and image generation (`AI_PROVIDER` and the matching key, plus the reference photo). Storage can be configured independently and does not require an AI key. Everything below is available for hand-tuning in `.env`.

| Variable | Default |
| --- | --- |
| `AI_PROVIDER` | `openai` (or `openrouter`, `gemini`, `minimax`) |
| `OPENROUTER_API_KEY` | Required if `AI_PROVIDER=openrouter` |
| `OPENROUTER_API_BASE_URL` | `https://openrouter.ai/api/v1` |
| `OPENROUTER_VISION_MODEL` | `openai/gpt-5.4-mini` |
| `OPENROUTER_IMAGE_MODEL` | `openai/gpt-image-2` |
| `OPENROUTER_IMAGE_QUALITY` | `high` |
| `OPENROUTER_MODELED_QUALITY` | `medium` (standard tier) |
| `OPENROUTER_MODELED_PREMIUM_QUALITY` | `high` (premium tier) |
| `OPENROUTER_SUGGESTIONS_MODEL` | Falls back to `OPENROUTER_VISION_MODEL` |
| `OPENAI_API_KEY` | Required if `AI_PROVIDER=openai` |
| `OPENAI_VISION_MODEL` | `gpt-5.4-mini` |
| `OPENAI_IMAGE_MODEL` | `gpt-image-2` |
| `OPENAI_IMAGE_QUALITY` | `high` (`gpt-image-2.5` also accepts `xhigh` and `max`) |
| `OPENAI_IMAGE_ROUTE` | `images` (or `responses`) |
| `OPENAI_RESPONSES_MODEL` | `gpt-6-astra` — the mainline model for the `responses` route |
| `OPENAI_IMAGE_INPUT_FIDELITY` | Unset; `high` holds closer to the reference images |
| `OPENAI_MODELED_MODEL` | Falls back to `OPENAI_IMAGE_MODEL` |
| `OPENAI_MODELED_PREMIUM_MODEL` | Falls back to `OPENAI_MODELED_MODEL` |
| `OPENAI_MODELED_QUALITY` | `medium` (standard tier) |
| `OPENAI_MODELED_PREMIUM_QUALITY` | `high` (premium tier) |
| `GEMINI_API_KEY_TEST` | Required for TEST mode if `AI_PROVIDER=gemini` |
| `GEMINI_API_KEY_PROD` | Required for PROD mode if `AI_PROVIDER=gemini` (falls back to `GEMINI_API_KEY`) |
| `GEMINI_API_KEY` | Legacy alias for `GEMINI_API_KEY_PROD` |
| `GEMINI_VISION_MODEL` | `gemini-3.6-flash` |
| `GEMINI_IMAGE_MODEL` | `gemini-2.5-flash-image` |
| `GEMINI_IMAGE_SIZE` | `1K` |
| `MINIMAX_API_KEY` | Required if `AI_PROVIDER=minimax` |
| `MINIMAX_API_BASE_URL` | `https://api.minimax.io/v1` |
| `MINIMAX_IMAGE_MODEL` | `image-01` |
| `MINIMAX_IMAGE_RESPONSE_FORMAT` | `base64` |
| `MINIMAX_IMAGE_ASPECT_RATIO` | Optional; takes priority over the stage's width/height |
| `MINIMAX_PROMPT_OPTIMIZER` | `false` |
| `MINIMAX_IMAGE_SEED` | Optional integer seed |
| `WARDROBE_MODEL_REFERENCE` | `data/model-reference.png` |
| `WARDROBE_FACE_REFERENCE` | `data/model-reference-face.png` (optional) |
| `WARDROBE_DATA_DIR` | `data` |
| `WARDROBE_CACHE_DIR` | `.cache`; regenerable runtime files: the background-removal model (`transformers/`) and the drape portrait (`drapes/`, served at `/drapes/*`). `npm run start` also takes `--cache-dir` |
| `WARDROBE_MANAGED_CONFIG` | Off; `1`/`true` means the Wardrobe desktop app owns provider and keys: the web UI shows them read-only and `POST /api/setup/config` answers `409` |
| `WARDROBE_ALLOWED_HOSTS` | Empty; extra `Host` names `npm run start` accepts besides `localhost` and IP addresses (comma list, `.ts.net` allows every subdomain) |
| `GOOGLE_DRIVE_CLIENT_ID` | Empty; optional OAuth Web application client ID |
| `GOOGLE_DRIVE_CLIENT_SECRET` | Empty; optional backend-only OAuth client secret |
| `GOOGLE_DRIVE_REDIRECT_URI` | Empty; callback URL registered in Google Cloud Console |
| `GOOGLE_DRIVE_FOLDER_ID` | Empty; ID of the existing Drive folder used for archive snapshots |
| `CLOUDFLARE_R2_ACCOUNT_ID` | Empty; Cloudflare account ID (32 hex characters) |
| `CLOUDFLARE_R2_JURISDICTION` | `default` (or `eu` for a bucket created in the EU jurisdiction) |
| `CLOUDFLARE_R2_BUCKET` | Empty; name of an existing R2 bucket |
| `CLOUDFLARE_R2_PREFIX` | Empty (bucket root); folder inside the bucket, without slashes at the ends |
| `CLOUDFLARE_R2_ACCESS_KEY_ID` | Empty; Access Key ID of an R2 API token (*Object Read & Write* on the bucket) |
| `CLOUDFLARE_R2_SECRET_ACCESS_KEY` | Empty; its Secret Access Key, backend-only |
| `CLOUDFLARE_R2_ENDPOINT` | Derived (`https://<account>[.eu].r2.cloudflarestorage.com`); override only for a local S3 emulator in tests (`https://`, or `http://` on localhost) |

To copy an existing data folder into another data directory (what the desktop app does when it adopts a clone's `data/`), stop the server that uses the target and run `node scripts/server.mjs import-data --from <dir> --to <dataDir> [--replace]`. It copies only the portable archive (catalogs, images, reference photos; never `.env`, `.google-drive/` or `jobs/`), refuses an invalid source with exit code `2` and a target that already has a `library.json` with exit code `3` unless `--replace`, and prints a JSON summary. To copy the current Cloudflare R2 backup into a data folder that `import-data` accepts, run `node scripts/server.mjs r2-export --to <dir>` (reads `CLOUDFLARE_R2_*` from the environment or `.env`; exit `0` ok, `1` failure, `2` usage or configuration, `3` destination not empty).

Local backups are single `.zip` files ([Local backup: export and import](docs/local-backup-operations.md)). `node scripts/server.mjs export-data --to <file.zip> [--settings] [--secrets] [--passphrase-stdin] [--force] [--progress]` (or `npm run export-data -- --to <file.zip>`, which loads `.env`) writes one while the server runs; `--settings` adds the non-secret settings and `--secrets` the API keys and credentials, encrypted with a passphrase read from a hidden prompt or the first line of stdin (never argv). `import-data --from <file.zip> --to <dataDir> [--replace] [--settings apply|skip] [--settings-groups ai,google-drive,cloudflare-r2] [--passphrase-stdin]` restores one with the server stopped: it verifies every file, replaces the whole archive (the previous one moves to `<dataDir>.before-import-<timestamp>`; the web import keeps the previous archive files there too, or in `<dataDir>/.local-backup/` when they cannot be moved next to the data folder, never for an empty archive), raises the archive generation and, with `--settings apply`, writes the chosen groups to `<root>/.env`. The staging folder `.<name>.import-<timestamp>` that a killed run leaves next to `<dataDir>` is removed by the next `import-data` into it and at server start, once the process that made it has ended. `backup-inspect --from <file.zip> [--passphrase-stdin]` shows what a backup holds without importing it. Exit codes: `0` ok, `1` failure (retryable ones included), `2` usage, invalid archive or backup, wrong passphrase, `3` destination exists (`export-data` without `--force`, `import-data` without `--replace`). No cloud sync restarts by itself after an import. Over HTTP (`/api/local-backup/status`, `export/check`, `export/download`, and `import/upload`, `import/confirm`, `import/cancel`, `import/recover`) the web UI exports without secrets and imports with the server running: the upload is extracted and verified under `<dataDir>/.local-backup/import/`, the preview's single-use token is confirmed, and the archive is swapped under maintenance with a journal that the coordinator's default recovery finishes or rolls back before any writer (also for `bulk-import` and the CLI) if the process dies; when a swap cannot be closed verifiably the import shows `recovery_required` until that recovery succeeds, and `POST import/recover` (the card's **Riprova il ripristino**) runs it on demand. The web import refuses while a Google Drive sync is on (`drive_sync_active`; read from `<dataDir>/.google-drive/sync-state.json`, and a state it cannot read refuses too, with the retryable `drive_sync_unreadable`), while garment imports are in review (`import_jobs_pending`) or an R2 restore is pending (`sync_restore_pending`); it pauses the R2 sync (`pausedReason: "local_import"`) until the user chooses a copy in the R2 activation preview, and writes the chosen settings to `.env` only after the commit. In the desktop app those routes answer `409 managed_by_desktop` and **Settings › Storage** of the control panel exports and imports instead.

Configure all four Google Drive values together, then restart the backend. See [Google Drive archive setup and recovery](docs/google-drive-operations.md) for the callback example, scope implications, archive boundary, and restore procedure. OAuth consent connects an account only; the user must separately choose **Locale + Google Drive** in **Settings › Cloud backup** to activate synchronization.

Cloudflare R2 is configured from **Settings › Cloud backup › Cloudflare R2** (or by hand in `.env` with the values above). The panel never shows the secret back (only its last four characters), refuses writes in the desktop app (`409`) and for values that come from the process environment rather than `.env`, and its **Test connessione** lists the prefix, writes, reads and deletes a small probe object under `<prefix>/.wardrobe-probe/` with the saved credentials. The last result is kept in `<data>/.cloudflare-r2/` (private, never archived). The same panel turns on **Locale + Cloudflare R2** (backup local → R2, content-addressed, latest snapshot only) and restores from R2; R2 is the automatic sync and replaces Google Drive's, which keeps running until the first complete R2 snapshot and then turns itself off, while **restore from Google Drive** stays available for migration (a new Drive sync activation answers `409 drive_sync_retired`). One installation writes a bucket/prefix; another one that published meanwhile pauses the sync in `conflict`. Setup, backup, restore and recovery reference: [Cloudflare R2 setup](docs/cloudflare-r2-operations.md).

OpenAI is reachable two ways, chosen with `OPENAI_IMAGE_ROUTE`. The default `images` route posts to `/v1/images/edits`. The `responses` route posts to `/v1/responses` and drives the same image model as an `image_generation` tool call on `OPENAI_RESPONSES_MODEL` — the way ChatGPT itself generates images, and the route that carries a response id for multi-turn edits. Both accept the same model ids and qualities, so switching to `gpt-image-2.5-sunburst` (or the faster, cheaper `gpt-image-2.5-flare`) is `OPENAI_IMAGE_MODEL`, and its two new quality steps above `high` are `xhigh` and `max`. On the `responses` route the image tool is offered rather than forced, so a call that comes back as text instead of an image raises that text as the error. Neither route goes through OpenRouter, whose image endpoint takes `aspect_ratio`/`input_references` rather than the `size` shape these two share.

Every OpenAI image call logs an `[image]` line with the token counts the API reported and, for the models with known rates, the dollar cost of that call. OpenAI publishes token *rates* for the 2.5 snapshots but no per-image token counts, so this log is the only reliable way to know what a bulk run costs — generate one image and read the line before starting a large job.

Set `AI_PROVIDER=gemini` to run the import pipeline on Gemini instead of OpenAI. `gemini-2.5-flash-image` ("Nano Banana") has a free tier (up to 500 images/day via a [Google AI Studio](https://aistudio.google.com/apikey) key, no credit card). For higher-quality output at a small per-image cost, set `GEMINI_IMAGE_MODEL` to `gemini-3.1-flash-image` or `gemini-3-pro-image` ("Nano Banana 2" / "Nano Banana 2 Pro").

Set `AI_PROVIDER=openrouter` to use one OpenRouter key for vision analysis, outfit suggestions, garment cutouts, and modeled photos. Vision and structured text calls use OpenRouter's OpenAI-compatible Responses API; image generation uses its unified `/images` endpoint with reference images. The selected image model must support `input_references`.

Set `AI_PROVIDER=minimax` to run the garment and modeled-photo image generation through MiniMax's `/v1/image_generation` endpoint instead. Reference images (the garment, or the model photo plus garments) are mapped to `subject_reference`; both `url` and `base64` response formats are decoded into the same review pipeline. Use `https://api.minimaxi.com/v1` for the China endpoint, and set `MINIMAX_GARMENT_MODEL` / `MINIMAX_MODELED_MODEL` to override `MINIMAX_IMAGE_MODEL` per stage. Clothing detection and outfit-style analysis still use the OpenAI vision model regardless of `AI_PROVIDER`.

### Face consistency

Modeled photos are only as good as the identity signal the model gets. `data/model-reference.png` is usually a full-body shot, so the face ends up as a tiny fraction of the frame — often the real reason a generated face drifts between generations. If a PNG exists at `WARDROBE_FACE_REFERENCE` (default `data/model-reference-face.png`, a close crop of the head and shoulders), it's automatically sent as an extra reference image alongside the full-body photo, and the prompt is adjusted to treat it as the primary source for facial identity. It's optional and silently skipped if absent — the setup wizard's second dropzone is the easiest way to add one.

### TEST / PROD mode

When `AI_PROVIDER=gemini`, the app header shows a TEST/PROD toggle (persisted server-side, no restart needed). TEST mode calls Gemini with `GEMINI_API_KEY_TEST` and refuses to run the paid "premium" model photo tier — point that key at a Google Cloud project with **no billing account attached** so it's free-tier-only and physically can't be charged, even by mistake. PROD mode uses `GEMINI_API_KEY_PROD` (or the legacy `GEMINI_API_KEY`) and unlocks the premium tier. The mode defaults to PROD so existing single-key setups keep working; the setup wizard switches you to TEST automatically if that's the only key you give it.
