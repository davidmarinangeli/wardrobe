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

An invalid archive (a catalog that cites a missing image, a broken catalog) is never exported: the export fails with the list of problems. File names that cannot be created on every system (`:` or `?` in a name, `CON`, a trailing dot, two names that differ only in case, non-ASCII pairs included, such as `straße.png` and `STRASSE.png`, which macOS treats as one name…) fail the export too (`backup_unportable_path`): rename them first.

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

An import **replaces the whole archive** of the target installation with the backup's content; it never merges. Every import keeps what it replaced next to the data folder as `<data>.before-import-<timestamp>` (with `-1`, `-2`… when that name is taken); delete it yourself once you are happy. From the command line and the desktop app it is the whole previous data folder. The web import keeps the previous archive files only (`.env`, `.google-drive/`, `.cloudflare-r2/` and `jobs/` stay where they are); when the folder cannot be moved next to the data folder (another volume, no permission on the parent folder) it stays inside it as `<data>/.local-backup/<data>.before-import-<timestamp>`, and when that fails too the import still completes and its outcome says that no copy was kept. Over an empty archive the web import keeps nothing. An imported archive always gets a higher archive generation than the one it replaces, so tabs that were open reload it.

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
- A backup whose paths this file system cannot keep apart is refused with `backup_invalid` (`name_collision` in `errors`, exit `2`) before anything is placed, and the staging folder is removed. It happens only with a backup made on another system, for example one holding both `giacca blu.png` and `giacca~1.png`, restored onto a Windows volume that creates 8.3 short names: the backup itself may be sound, so restore it on a volume without 8.3 short names (or on macOS/Linux), rename one of the two files and make a new backup.
- A plain folder works too: `--from <dir>` with a data folder (a clone's `data/`, an `r2-export`, or the `data/` folder of an unzipped backup).
- The copy is staged in a hidden folder next to the target, `.<data>.import-<timestamp>`, with a small `owner.json` (the process id). If `import-data` is interrupted (killed, a power loss, the desktop app's timeout) that folder stays, as large as the archive; the next `import-data` into the same folder, before checking the free space, and the next server start remove it once the process that made it has ended. A folder without `owner.json` is removed once it is an hour old, one whose `owner.json` is more than seven days old even if its process id now belongs to another program, and one whose `owner.json` exists but cannot be read is left for a later run. A staging folder that holds the `--from` source is never removed, and `<data>.before-import-*` folders never are.

### Desktop app

Tray / menu bar icon › **Settings…** › **Storage** › **Import existing data** › **Import backup file…**. The panel shows what the backup holds and its non-secret settings key by key; tick the setting groups to apply (none is ticked by default) and, when the backup carries keys and you tick any group, enter its passphrase (the keys are read together; only the ticked groups are applied). The app stops its server, imports, applies the settings to its configuration and keychain, and starts again. Over an existing wardrobe it asks you to confirm **Replace**.

### From the web UI (server running)

**Settings** (gear) › **Local backup** › **Ripristina da un backup**: pick the `.zip`, **Carica il backup**. The browser uploads it (with its progress) to the server, which extracts and verifies every file into `<data>/.local-backup/import/<id>/` and then deletes the uploaded zip. The card then shows a preview: when and by which Wardrobe version the backup was made, the file counts of the backup and of this computer, the AI mode, the settings it carries (non-secret values in clear, secret names only) with one checkbox per group (none ticked by default) and a passphrase field when a chosen group has keys. Over an existing wardrobe the box **Sostituisci tutto l’archivio su questo computer** must be ticked. **Importa il backup** then replaces the archive while the server runs.

- **Preconditions**, checked when you confirm and again right before anything moves: no archive maintenance (a cloud restore or a sync swap); no Cloudflare R2 restore running or waiting to be resumed (`sync_restore_pending`); **no Google Drive sync on** (`drive_sync_active`: Drive has no way to resume a paused sync, so turn it off, or finish moving to Cloudflare R2, first). The server reads this from the Drive sync state saved in the data folder (`<data>/.google-drive/sync-state.json`), and only its "enabled" flag counts, so a paused Drive sync blocks the import too. When that state cannot be read (a file kept locked by another program, a permission error, a damaged file) the import is refused as if Drive were on, with `drive_sync_unreadable`: wait a moment and confirm again (the verified files are kept). If Drive cannot be turned off (Google Drive is no longer configured, or its saved state is damaged) or the state stays unreadable, import from the command line instead with the server stopped (`import-data --from <backup.zip> --to <data> --replace`), which moves the whole previous data folder, Drive state included, to `<data>.before-import-<timestamp>`; **no garment imports still in review** (`import_jobs_pending`: those reference originals the import would remove; finish or discard them first); not the desktop app (`managed_by_desktop`, use its control panel); enough free space for a rollback copy of the current archive.
- The confirmation is bound to the preview: it expires after 10 minutes and works once; if the archive on this computer changed after the preview (`local_changed_after_preview`) nothing is moved, the card shows a new preview and you confirm again (the verified files are reused).
- The swap is transactional (the same journal as the cloud restores): a verified rollback copy, one rename per file with a journal record, validation, then the commit. An error before the commit puts the previous archive back byte for byte. After the commit the rollback copy is renamed to the kept `<data>.before-import-<timestamp>` (its name is chosen before the swap and written to the journal, so a crash recovery keeps it under the same name), and the card says where it is. If Wardrobe is killed during the swap, the next start (or any command that writes the archive, such as `bulk-import`) finishes or rolls back the import before anything else; the card then shows the outcome with "L’import non si era chiuso correttamente" and the settings as not applied.
- **`recovery_required`**: the swap failed and putting the previous archive back could not be proven, typically because another program held a file of the data folder open (Windows) or the disk was full. Everything stays on disk as evidence, the journal `<data>/.local-backup/import/restore-journal.json` and the import's folder next to it: do not touch `.local-backup/import/`. Until the recovery succeeds every write to the archive is refused and the R2 sync stays paused. Close the programs that may hold files in the data folder (an antivirus scan, an image viewer, OneDrive or Dropbox syncing the folder), free some space, then press **Riprova il ripristino** on the card: it runs the same recovery as a restart and answers when it has finished. Restarting Wardrobe works too, and so does any command that writes the archive (`bulk-import`, the CLI), which retries it first; the card notices whoever resolved it. Once it succeeds the card shows the outcome (normally the previous archive, byte for byte), the R2 sync stays paused for **Rivedi e scegli**, and the backup's settings are never applied. The server log names the cause, codes only (`[local-backup] import recovery failed: EBUSY`). If it keeps failing, see [If the recovery keeps failing](#if-the-recovery-keeps-failing).
- An unreadable coordination state of the archive (a damaged maintenance record) found before anything moved fails the import with the same code, but nothing changed: the card says so, the staging is removed and the R2 sync goes back to its mode.
- **Cloudflare R2**: before the swap the sync is paused with the reason "local import" (persisted, so it survives a crash) and it stays paused after the import. **Cloud backup › Cloudflare R2** shows "In pausa dopo un import locale" with **Rivedi e scegli**, which opens the usual activation preview: keep this computer (publishes the imported archive) or the R2 copy (restores it). An import that fails before the swap puts the sync back as it was.
- **Settings** are read (and the passphrase verified: a wrong one changes nothing) before the swap, and written to `<root>/.env` only after the commit. A group whose sync is on is skipped: `cloudflare-r2` while the R2 sync is enabled, `google-drive` while Drive is connected or its sync state cannot be read. Under `npm run dev` the `.env` write restarts Vite; the outcome is kept in `<data>/.local-backup/import/last-result.json` (never values) and the card shows it again until you close it.
- Shutting the server down stops an upload or an extraction (the partial files are removed); a swap in progress is never interrupted, the shutdown waits for it.
- No resume of an interrupted upload: start again.
- **A verified preview survives a restart**: a Vite restart under `npm run dev` (a `.env` write, a change to the config or to a server script), a restart of `npm run start`, even after a crash. At the first request the server checks the kept files again ("Verifico l’archivio del backup…", then the preview) and issues a new confirmation: a tab that was already open gets "anteprima non più valida" once and shows the new preview, with the boxes to tick again. **Annulla** deletes the kept preview at once, also while it is being checked. A preview not confirmed within 24 hours is deleted at the next start. It lives in `<data>/.local-backup/import/<id>/` with a small `staging.json` (owner process, backup id and fingerprints; never a setting value, a key or the confirmation token); a command line `import-data --replace` moves it into `<data>.before-import-<timestamp>` together with the rest of the old data folder.

HTTP API (same origin only, `409 managed_by_desktop` in the desktop app):

| Route | Body | Answer |
| --- | --- | --- |
| `PUT /api/local-backup/import/upload` | the zip (`Content-Type: application/zip` or `application/octet-stream`, `Content-Length` required) | `202 { importId, stage }`; extraction continues in the background |
| `GET /api/local-backup/status` | | `import`: `null` or `{ stage, importId, transfer, preview, result, error }`, stages `uploading`, `extracting`, `verifying`, `ready`, `swapping`, `applying_settings`, `complete`, `failed`, `recovery_required`; after a commit `result.previousArchive` is `null` (an empty archive) or `{ kept, location: "beside_data" \| "inside_data" \| null, name, files, bytes, reason }` (a folder name, never a path; `reason` is `move_failed`, `name_unavailable`, `incomplete` or `missing` when nothing was kept) |
| `POST /api/local-backup/import/confirm` | `{ importId, actionToken, replaceConfirmed, settings: null \| { groups, passphrase } }` | `202 { status: "running", importId }` |
| `POST /api/local-backup/import/cancel` | `{ importId? }` | `{ status: "cancelled" \| "dismissed" \| "idle" }`: drops a staging up to the preview, or dismisses the last outcome |
| `POST /api/local-backup/import/recover` | `{}` | `{ status: "recovered" \| "idle" }` once the recovery a restart runs has finished; `409 recovery_required` while the journal stays, `503 archive_maintenance` while the archive is busy, `409 import_running` during an import |

### If the recovery keeps failing

When neither **Riprova il ripristino** nor a restart resolves the journal, replace the data folder by hand with the server stopped. `import-data` never runs the recovery, so the journal does not block it, and it moves the stuck folder aside intact.

1. Stop the server. Optionally copy the whole data folder somewhere else, as evidence.
2. Read `phase` in `<data>/.local-backup/import/restore-journal.json`:
   - `committed` or `rolled-back`: only the final cleanup failed, and the archive in use is the imported one (`committed`) or the previous one (`rolled-back`). The rollback copy may already be partly deleted, so do not use it: copy the data folder itself to a folder outside it. After a `committed` import the previous archive may already be kept as `<data>.before-import-<timestamp>` (or in `<data>/.local-backup/`); the recovery reports it in the card.
   - any other phase (`prepared`, `swapping`, `rolling-back`): the archive in use may be half replaced. The previous archive, copied and verified before anything moved, is the folder named by `rollbackDirectory` (`<data>/.local-backup/import/<id>/rollback/raw-<uuid>/`): copy it to a folder outside the data folder (`import-data` refuses a source inside the target).
3. `node scripts/server.mjs import-data --from <copy> --to <data> --replace`, or `--from <backup.zip>` to end up with the backup's archive instead. Only the portable archive is taken from the copy. The stuck folder, journal included, moves to `<data>.before-import-<timestamp>`. If `import-data` refuses the copy (exit `2`, an invalid archive), import a backup zip.
4. Start the server, then turn the cloud syncs back on as in [After an import](#5-after-an-import): their state stayed in `before-import`.
5. Delete `<data>.before-import-<timestamp>` once you are happy.

## 5. After an import

- **No cloud sync restarts on its own.** After a command line or desktop import the sync state stayed with the previous data in `<data>.before-import-…`, so: reconnect Google Drive if you use it, and in **Cloud backup › Cloudflare R2** turn on **Locale + Cloudflare R2** again; its preview lets you choose which copy (local or R2) to keep. After a web import the R2 sync is paused ("In pausa dopo un import locale") and **Rivedi e scegli** opens the same preview. This protects the only R2 snapshot from being overwritten by an older backup.
- **Going back** to the archive an import replaced: stop the server, then `node scripts/server.mjs import-data --from <data>.before-import-<timestamp> --to <data> --replace` (the current archive is then kept in turn). A copy kept inside the data folder (`<data>/.local-backup/<data>.before-import-…`) must first be copied to a folder outside it: `import-data` refuses a source inside the target, and moving it may be impossible when the data folder is on its own volume. A copy of an archive that was already invalid (the preview said so) is refused by `import-data` (exit `2`): import a backup zip instead.
- **Deleting the kept copies**: Wardrobe never deletes them. Each one is as large as the archive it holds, and a later import needs that much free space again for its own rollback copy, so delete them once you no longer need them. Under `npm run dev` they are neither served nor watched by Vite, and `.gitignore` keeps them out of git when the data folder is in the repository.
- The **AI mode** (TEST/PROD) comes from the backup (`ai-mode.json` is part of the archive); check it in Settings › AI.
- Under `npm run dev` a `.env` written by `--settings apply` is picked up at the next start; restart `npm run start` too. (The web import reloads the settings of `npm run start` in place, and Vite restarts on its own.)

## 6. Disk space

| Operation | Free space needed (S = archive size) |
| --- | --- |
| Export to a file | S plus a margin of 5% (at least 64 MiB) on the destination's volume. The hard links take no space. |
| Export from the web | About nothing on the server: the zip is streamed. |
| Import (command line, desktop) | S plus the margin on the target's volume. The previous data is renamed, not copied. |
| Import from the web | The upload (S) and its extraction (S) side by side until the zip is deleted, then a rollback copy of the current archive (L) during the swap: at most `max(2S, S + L)` plus the margin, on the data folder's volume. After the import L stays on disk as the kept previous archive until you delete it. |

The commands check the free space first and fail with `insufficient_space` (`requiredBytes`, `availableBytes`) before writing anything. `import-data` first removes the staging folder an interrupted run left next to the target (see [Import from the command line](#command-line-web-installation)), so the space it held counts.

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

The encrypted secrets can only be read by `import-data --settings apply`, `backup-inspect --passphrase-stdin`, the web import (Settings › Local backup, which writes them to `.env` and never sends them back) and the desktop app.
