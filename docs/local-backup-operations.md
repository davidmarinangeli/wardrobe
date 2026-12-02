# Local backup: export and import

A local backup is a single `.zip` file with a complete copy of your wardrobe: every catalog (items, outfits, inspo, wishlist, cheat sheets, preferences, color profile, browser state, AI mode), every image and both reference photos. Optionally it also carries your settings and, encrypted with a passphrase, your API keys. You can keep it anywhere and restore it on the same computer or on another Wardrobe installation (web or desktop app).

Design and contracts: [local-backup-implementation.md](local-backup-implementation.md).

## 1. What a backup contains

| Part | Always | Notes |
| --- | --- | --- |
| `data/…` | yes | The portable archive: the same allowlist as Google Drive, Cloudflare R2 and `import-data` (catalogs, `imported/`, `outfit-images/`, `inspo-assets/`, `originals/`, `model-reference*`). |
| `settings/config.json` | optional | Non-secret settings: `AI_PROVIDER`, the models, qualities and options of each provider, `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_FOLDER_ID`, `CLOUDFLARE_R2_ACCOUNT_ID`, `_JURISDICTION`, `_BUCKET`, `_PREFIX`. |
| `settings/secrets.json` | optional | API keys (`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY_TEST`, `GEMINI_API_KEY_PROD`, `MINIMAX_API_KEY`), `GOOGLE_DRIVE_CLIENT_SECRET` and the R2 credential pair, **always** encrypted (scrypt + AES-256-GCM). There is no unencrypted export of secrets. |
| `backup.json` | yes | The manifest, last in the zip: backup id, date, app version, size and SHA-256 of every file. |

Never in a backup: `.env`, `.google-drive/` (OAuth tokens, Drive sync state), `.cloudflare-r2/` (R2 sync state, installation id), `.local-backup/`, `jobs/` (imports still in review), locks, caches, temporary files, and machine-bound settings (`WARDROBE_*`, paths, port, allowed hosts, `GOOGLE_DRIVE_REDIRECT_URI`, `CLOUDFLARE_R2_ENDPOINT`, any `*_API_BASE_URL`).

The zip uses no compression (images are already compressed), so its size is about the size of the archive. Inside, `data/` is exactly a data folder that `import-data` accepts: unzipping by hand gives you a portable folder without any Wardrobe tool.

An invalid archive (a catalog that cites a missing image, a broken catalog) is never exported: the export fails with the list of problems. File names that cannot be created on every system (`:` or `?` in a name, `CON`, a trailing dot, two names that differ only in case…) fail the export too (`backup_unportable_path`): rename them first.

## 2. Export

### Web app (`npm run dev`, `npm run start`)

Open **Settings** (gear) › **Local backup** › **Esporta un backup**. Tick **Includi le impostazioni** to add the non-secret settings, then **Scarica backup**. Wardrobe checks the archive first (an error shows the problems instead of downloading a broken file), then the browser downloads `wardrobe-backup-<YYYYMMDD-HHmmss>.zip` with its own progress.

- **API keys and tokens are never downloaded through the browser**, not even encrypted: the page may be open on another device (a phone through Tailscale) and anyone who can reach the server could pick the passphrase. To include them, use the command line (below) or the desktop app.
- The export takes a consistent snapshot in a moment (hard links in `<data>/.local-backup/export/`, no copy of the bytes) and then streams the zip, so you can keep using Wardrobe and even run a cloud restore while a long download runs. On a volume without hard links (FAT/exFAT) the files are read live and the export fails with "the archive changed" if one is modified meanwhile: just retry.
- One export at a time. While a cloud restore or sync holds the archive in maintenance the button waits.
- Cost worth knowing: a hard link updates the files' change time, so after an export the Cloudflare R2 sync re-hashes the archive once (nothing is uploaded again).

HTTP API (same origin only): `GET /api/local-backup/status`, `POST /api/local-backup/export/check` with `{ "settings": true|false }`, `GET /api/local-backup/export/download?settings=0|1`. A request that asks for secrets is refused with `400 invalid_request`; a download that the browser marks as coming from another site (`Sec-Fetch-Site: cross-site` or `same-site`) is refused with `403`.

### Command line

Safe to run while the server is running:

```bash
npm run export-data -- --to ~/Backups/wardrobe.zip                      # archive only
npm run export-data -- --to ~/Backups/wardrobe.zip --settings           # + non-secret settings
npm run export-data -- --to ~/Backups/wardrobe.zip --secrets            # + API keys, encrypted
node scripts/server.mjs export-data --to <file.zip> [--data-dir <dir>] [--root <dir>] [--settings] [--secrets] [--passphrase-stdin] [--force] [--progress]
```

- Settings are read from the process environment, then from `<root>/.env` (`--root` defaults to the current directory). `npm run export-data` loads `.env` itself.
- `--secrets` implies `--settings` and asks for a passphrase (twice) when stdin is a terminal; `--passphrase-stdin` reads it from the first line of stdin instead. The passphrase never goes on the command line.
- The destination's folder must exist and must not be inside the data folder; an existing file needs `--force`.
- Prints one JSON line on stdout: `{ "ok": true, "to", "backupId", "files", "bytes", "zipBytes", "settings", "warnings" }`.

### Desktop app

Tray / menu bar icon › **Settings…** › **Storage** › **Export backup**: choose whether to include settings and keys (with a passphrase), then **Export backup…** and pick where to save. The app passes its settings and keychain values to the same `export-data` command; nothing is written to a `.env`. In the app's own window the web **Local backup** tab points here.

## 3. The passphrase

- 12 to 1024 characters (counted after Unicode normalization).
- **There is no recovery.** If you lose it, the archive and the non-secret settings still import; the keys must be entered again.
- It is checked only when you import the secrets. A wrong passphrase changes nothing.

## 4. Import

An import **replaces the whole archive** of the target installation with the backup's content; it never merges. The previous data folder is kept next to it as `<data>.before-import-<timestamp>` (delete it yourself once you are happy). An imported archive always gets a higher archive generation than the one it replaces, so tabs that were open reload it.

### Command line (web installation)

Stop the server that uses the data folder (`npm run start` / `npm run dev`) first, then:

```bash
node scripts/server.mjs backup-inspect --from ~/Backups/wardrobe.zip       # what is inside, without importing
node scripts/server.mjs import-data --from ~/Backups/wardrobe.zip --to data                 # into an empty data folder
node scripts/server.mjs import-data --from ~/Backups/wardrobe.zip --to data --replace       # over an existing wardrobe
node scripts/server.mjs import-data --from ~/Backups/wardrobe.zip --to data --replace --settings apply [--settings-groups ai,cloudflare-r2]
```

- Every file is verified (size and SHA-256 against the manifest) while it is extracted directly next to the target; nothing is placed until everything checked out.
- `--settings apply` writes the backup's settings to `<root>/.env` (default: the current directory) after the data is in place. Groups are `ai`, `google-drive` and `cloudflare-r2`; each is applied whole or not at all, and only the keys it carries are written (other lines of `.env` stay). If a chosen group has secrets, the passphrase is asked for on a terminal or read with `--passphrase-stdin`. A key also set in the process environment wins over `.env` and is reported in `settings.shadowed`.
- A plain folder works too: `--from <dir>` with a data folder (a clone's `data/`, an `r2-export`, or the `data/` folder of an unzipped backup).

### Desktop app

Tray / menu bar icon › **Settings…** › **Storage** › **Import existing data** › **Import backup file…**. The panel shows what the backup holds and its non-secret settings key by key; tick the setting groups to apply (none is ticked by default) and enter the passphrase if a chosen group has keys. The app stops its server, imports, applies the settings to its configuration and keychain, and starts again. Over an existing wardrobe it asks you to confirm **Replace**.

### From the web UI

Not available yet: Settings › Local backup explains the command line steps. The web import is planned in [local-backup-feature-06.md](local-backup-feature-06.md).

## 5. After an import

- **No cloud sync restarts on its own.** The sync state stayed with the previous data in `<data>.before-import-…`, so: reconnect Google Drive if you use it, and in **Cloud backup › Cloudflare R2** turn on **Locale + Cloudflare R2** again; its preview lets you choose which copy (local or R2) to keep. This protects the only R2 snapshot from being overwritten by an older backup.
- The **AI mode** (TEST/PROD) comes from the backup (`ai-mode.json` is part of the archive); check it in Settings › AI.
- Under `npm run dev` a `.env` written by `--settings apply` is picked up at the next start; restart `npm run start` too.

## 6. Disk space

| Operation | Free space needed (S = archive size) |
| --- | --- |
| Export to a file | S plus a margin of 5% (at least 64 MiB) on the destination's volume. The hard links take no space. |
| Export from the web | About nothing on the server: the zip is streamed. |
| Import (command line, desktop) | S plus the margin on the target's volume. The previous data is renamed, not copied. |

The commands check the free space first and fail with `insufficient_space` (`requiredBytes`, `availableBytes`) before writing anything.

## 7. Command line reference

| Command | Exit codes |
| --- | --- |
| `export-data` | `0` exported · `1` failed (also `archive_changed`, `archive_maintenance`, `insufficient_space`: retry) · `2` usage error, invalid archive, settings or passphrase · `3` the destination exists (use `--force`) |
| `import-data` | `0` imported · `1` failed (target in use, no space) · `2` usage error, invalid or unsupported backup, wrong passphrase · `3` the target already holds a wardrobe (use `--replace`) |
| `backup-inspect` | `0` ok · `1` failed · `2` usage error, invalid backup, wrong passphrase |

Errors are one JSON line on stderr: `{ "error": { "code", "message", "retryable", … } }` (`errors`, `paths` or `invalid` list the details; never a value). `--progress` adds `{ "progress": { "phase", "files", "doneFiles", "bytes", "doneBytes" } }` lines on stderr (phases `scanning`, `writing`, `extracting`, `verifying`, `placing`), at most every 250 ms and at least every 5 s. Run any command with `--help` for every option.

## 8. Zip structure and manual import

```text
wardrobe-backup-20261202-101500.zip
├── data/…                      the portable archive
├── settings/config.json        optional: { "format": "wardrobe-backup-config", "version": 1, "values": { "KEY": "value" } }
├── settings/secrets.json       optional: encrypted envelope (scrypt N=2^17 r=8 p=1, AES-256-GCM)
└── backup.json                 manifest (last entry)
```

To restore without the import command, unzip the file, stop Wardrobe, and use the `data/` folder as your data folder (or `node scripts/server.mjs import-data --from <unzipped>/data --to data`). Without the import command nothing verifies the hashes and the archive generation is not raised, so open tabs may need a reload.

The encrypted secrets can only be read by `import-data --settings apply`, `backup-inspect --passphrase-stdin` and the desktop app.
