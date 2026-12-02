# Cloudflare R2: setup and connection test

Wardrobe can use a Cloudflare R2 bucket as its cloud destination: configure the bucket and the credentials, test the connection, then turn on **Locale + Cloudflare R2** to keep a copy of the archive in the bucket and restore it on another computer (sections 5–11). R2 replaces the Google Drive sync: an active Drive sync keeps running until the first complete R2 snapshot and then turns itself off; Google Drive stays available to restore existing data and migrate it.

All traffic to R2 goes from the Wardrobe backend, never from the browser, so the bucket stays private: no CORS rules, public domain or `r2.dev` URL are needed.

## 1. Create the bucket

In the Cloudflare dashboard, open **R2 Object Storage › Create bucket**.

- Pick a name: 3–63 characters, lowercase letters, digits and hyphens, starting and ending with a letter or digit.
- Pick the **jurisdiction** now: it cannot change later. A bucket created in the **EU** jurisdiction is reachable only at `https://<account>.eu.r2.cloudflarestorage.com`; the standard endpoint answers that it does not exist. Wardrobe asks for the jurisdiction explicitly for this reason.

Wardrobe never creates the bucket.

## 2. Create an R2 API token

Open **R2 Object Storage › Manage API tokens › Create API token** (an *Account API token* or a *User API token*).

- Permission: **Object Read & Write**.
- Scope: **Apply to specific buckets only** → the bucket from step 1.
- TTL: as you prefer. When it expires, the connection test reports invalid credentials.

On the last page Cloudflare shows the **Access Key ID** and the **Secret Access Key** (plus a "Token value" and the S3 endpoint). Copy the first two. The **Secret Access Key is shown only once**. Wardrobe does not need the "Token value": that is a bearer token for Cloudflare's REST API, not for the S3 API.

The **Account ID** is in the dashboard (R2 overview › Account details) and is also the first part of the S3 endpoint. You can paste the whole endpoint into the Account ID field: Wardrobe extracts the ID and the jurisdiction from it.

## 3. Configure Wardrobe

### Web app (`npm run dev`, `npm run start`)

Open **Settings** (gear) › **Cloud backup** › **Cloudflare R2**, fill in Account ID, jurisdiction, bucket, an optional prefix and the two credentials, then **Salva**. The values are written to the backend `.env` of this checkout:

```dotenv
CLOUDFLARE_R2_ACCOUNT_ID=0123456789abcdef0123456789abcdef
CLOUDFLARE_R2_JURISDICTION=eu          # omitted for the standard jurisdiction
CLOUDFLARE_R2_BUCKET=wardrobe-backup
CLOUDFLARE_R2_PREFIX=wardrobe          # omitted for the bucket root
CLOUDFLARE_R2_ACCESS_KEY_ID=…
CLOUDFLARE_R2_SECRET_ACCESS_KEY=…
```

You can also write these lines by hand. Notes:

- Under `npm run dev` the save makes Vite restart and the page reload; Settings reopens on the R2 panel and runs the connection test. Under `npm run start` the values apply immediately.
- The secret never comes back to the browser: the panel shows only the last four characters of each credential (none at all for very short values). **Sostituisci credenziali** replaces both together; **Rimuovi credenziali** deletes both lines from `.env`; **Rimuovi configurazione** deletes every `CLOUDFLARE_R2_*` line. None of them touches the bucket or revokes the token.
- A value set in the environment of the process that runs Wardrobe (a shell `export`, `setx` on Windows) wins over `.env`. The panel shows such a field as read-only; remove it from the environment to edit it there.
- The prefix is a folder inside the bucket. Leading and trailing slashes are removed; Wardrobe stores objects under `<prefix>/`.
- `CLOUDFLARE_R2_ENDPOINT` overrides the derived endpoint. It exists for tests against a local S3 emulator only (`http://` is accepted on localhost); leave it unset for R2.

### Desktop app

Open the tray / menu bar icon › **Settings…** › **Cloudflare R2**. Account ID, jurisdiction, bucket and prefix are stored in the app's `config.json`; the Access Key ID and the Secret Access Key go to the OS keychain, like the API keys, and reach the server only as environment variables. Environment variables and `.env` files are ignored by the app. In the app's own window the web **Cloud backup › Cloudflare R2** panel is read-only and points to the control panel; its connection test still works.

The testing build ("Wardrobe Dev") keeps its own keychain entries. Do not point it at the same bucket and prefix as the production app: one archive must have one writer.

## 4. Test the connection

**Test connessione** (web) or **Test connection** (desktop) uses the *saved* configuration. It:

1. lists the prefix (one key at most), which proves the credentials, the bucket and the read permission;
2. writes a small text object under `<prefix>/.wardrobe-probe/`, reads its size back, and deletes it, which proves write and delete permissions.

If a step fails after the write, Wardrobe still tries to delete the probe. An object left in `.wardrobe-probe/` is harmless and can be deleted by hand.

The result is stored in `<data>/.cloudflare-r2/verification.json` (private: never served, never archived, never copied by `import-data`) with two fingerprints, so after a restart the panel still shows "Connesso" until the destination or the credentials change. Changing the bucket, prefix, jurisdiction or Account ID marks the result as stale ("Da verificare").

| Message | Likely cause | What to do |
| --- | --- | --- |
| Cloudflare non riconosce l’Access Key ID. | Wrong, revoked or expired token; the "Token value" pasted instead of the Access Key ID | Create or copy the token again and replace the credentials |
| Il Secret Access Key non corrisponde all’Access Key ID. | Secret from another token, or truncated | Replace the credentials |
| Il bucket non esiste in questo account o in questa giurisdizione. | Typo in the name, wrong Account ID, or an EU bucket with the standard jurisdiction | Check name and jurisdiction |
| Il token non ha accesso a questo bucket. | Token scoped to other buckets | Edit the token's bucket scope |
| Il token può leggere ma non scrivere nel bucket. | Read-only token | Use **Object Read & Write** |
| Il token non può eliminare oggetti nel bucket. | Permission without delete | Use **Object Read & Write** |
| L’orologio di questo computer è sfasato rispetto a Cloudflare. | System clock more than 15 minutes off (request signatures expire) | Sync date and time, retry |
| Cloudflare R2 non è raggiungibile in questo momento. | No network, DNS, proxy or firewall | Retry |
| Cloudflare R2 ha risposto con un errore temporaneo. | R2 outage or rate limit | Retry later |
| Cloudflare R2 ha restituito una risposta inattesa. | Anything else | Retry; check endpoint and bucket |

Wardrobe never shows the raw R2 error text, which can contain identifiers.

## Rotating or revoking the token

Create a new token, then **Sostituisci credenziali** (web) or replace the two keys in the control panel, and test. Then delete the old token in the Cloudflare dashboard. Removing the credentials from Wardrobe does not revoke the token on Cloudflare's side.

## 5. What is backed up

Exactly the portable archive that Google Drive and `import-data` copy (`scripts/archive-store.mjs`): the catalogs (`library.json`, `outfits.json`, `inspo.json`, `wishlist.json`, `cheat-sheets.json`, `preferences.json`, `color-profile.json`, `browser-state.json`, `archive-metadata.json`, `ai-mode.json`), the images under `imported/`, `outfits-assets/`, `outfit-images/`, `inspo-assets/`, `wishlist-assets/`, `cheat-sheets-assets/`, `originals/`, and the reference photos `model-reference*.{png,jpg,jpeg,webp}`.

Never in the bucket: `.env`, `.google-drive/`, `.cloudflare-r2/`, `jobs/`, locks, caches, temporary and staging files, hidden files.

## 6. How the backup works

Turn it on in **Settings › Cloud backup › Cloudflare R2 › Backup e ripristino** with **Locale + Cloudflare R2**. Wardrobe first compares this computer with the bucket and shows a preview (**Carica e attiva**, **Attiva**, **Ripristina e attiva**, or the two choices **Usa questo computer** / **Usa Cloudflare R2** when both hold different data). Nothing is written before you choose.

- One direction only: this computer → R2. A change in the bucket never reaches the local archive outside an explicit restore.
- When: at server start, about 10 s after each change (at most 60 s during a long import), every 60 s (changes made by the CLI, agents or bulk import), and on **Sincronizza ora**. The pointer in the bucket is checked every 5 minutes.
- Progress: `Caricamento · 120/450 file · 85,3/312,0 MB · 2,4 MB/s · circa 2 min`, in Settings and, while Settings is closed, in a small "Backup 27%" chip.
- Offline: *"Le modifiche vengono salvate sul computer. Quando Cloudflare R2 sarà di nuovo raggiungibile, verranno caricate nel bucket."* The sync retries with a growing delay (1 s to 5 min); credential, permission and bucket errors stop it until the configuration changes or you press **Sincronizza ora**.
- **Disattiva** stops the sync; the copy in the bucket and the local archive both stay.

The bucket is not meant to be browsed by hand. Under `<prefix>/` it holds `wardrobe-r2.json` (format marker), `head.json` (pointer to the current snapshot), `manifests/<snapshot>.json` (the file list) and `objects/sha256/<aa>/<sha256>` (each file's bytes, named by their SHA-256). Identical content is stored once. Only the latest snapshot is kept: objects that no snapshot references any more are deleted 24 hours after they were dropped, once a later backup has been published. There is no version history. To get a normal data folder out of the bucket:

```sh
node scripts/server.mjs r2-export --to <dir>
```

It reads `CLOUDFLARE_R2_*` from the environment or `.env`, downloads and verifies the current snapshot, and writes a folder that `import-data` accepts (exit codes: 0 ok, 1 failure, 2 usage or configuration, 3 destination not empty).

## 7. Restore on another computer

1. Install Wardrobe and configure the same bucket, prefix and credentials (web: Settings › Cloud backup › Cloudflare R2; desktop: control panel › Cloudflare R2, then **Open in Wardrobe** in the Status screen's Cloud backup row). No AI key is needed; on a new installation the welcome screen also offers **Ho già un backup su Cloudflare R2**.
2. **Ripristina da Cloudflare R2** (or **Locale + Cloudflare R2**, which proposes **Ripristina e attiva** on an empty computer). If this computer already has data, confirm the total replacement with the checkbox: whatever exists only here is lost.
3. The download runs in the background with its progress; Wardrobe stays usable. Every file is checked against its size and SHA-256.
4. Then the archive is swapped in one transaction (a few seconds of maintenance), every open view reloads, and the sync turns on by itself. The first backup after a restore uploads only `archive-metadata.json` and `browser-state.json` and makes this computer the one that writes the bucket.

If the computer or the app stops during the download, Settings shows **Ripristino interrotto** with **Riprendi** (files already verified are not downloaded again) and **Abbandona**. It never resumes on its own. A stop during the swap is resolved at the next start, before anything writes: the archive is either the previous one or the restored one, never a mix.

## 8. More than one computer

One installation writes a bucket/prefix. If another computer published a backup in the meantime (it restored the archive, or it was turned on with **Usa questo computer**), this one pauses: *"Un altro computer (…) ha aggiornato il backup il … La sincronizzazione è in pausa."* Nothing is uploaded or deleted while paused. **Rivedi e scegli** offers:

- **Usa Cloudflare R2**: replace this computer's archive with the bucket (a restore);
- **Usa questo computer**: overwrite the bucket with this computer (the other one pauses at its next check).

Give the testing build ("Wardrobe Dev") its own prefix, or the two apps keep pausing each other.

## 9. Migrating from Google Drive

- **Drive sync on, R2 configured**: the Drive panel says *"Questa sincronizzazione verrà sostituita da Cloudflare R2"*; **Migra a Cloudflare R2** opens the R2 panel. Turn on R2 from this computer's data. When the first R2 backup is complete, the Drive sync turns itself off (*"Migrazione completata: Google Drive non riceve più modifiche; la copia su Drive resta intatta."*). Both copies stay.
- **New computer, data only on Drive**: first **Ripristina da Google Drive** (it does not turn the Drive sync on), then turn on Cloudflare R2.
- A new Drive sync cannot be started any more (the server answers `drive_sync_retired`); restoring from Google Drive keeps working, and with R2 on, the restored content is then uploaded to R2.

## 10. Costs and limits

| Item | Value |
| --- | --- |
| Free tier (monthly) | 10 GB-month of storage, 1 million Class A operations (writes, lists), 10 million Class B (reads), free egress |
| Steady state | no list in normal operation; one pointer read every 5 minutes (about 8,600 Class B a month) |
| First backup, 3,000 files / 2 GB | about 3,100 Class A operations |
| Largest file | 2 GB (single PUT up to 64 MiB, multipart above it with 16 MiB parts) |
| Incomplete multipart uploads | resumed after a restart from the confirmed parts. Cloudflare's default lifecycle is documented to abort them after 7 days (an *Object Read & Write* token cannot read the bucket's lifecycle rules: check them in the dashboard under the bucket's **Settings › Object lifecycle rules**); an aborted one is simply uploaded again |

The Settings panel shows the space used (the current snapshot plus objects in their grace period) against the 10 GB free tier, as information.

## 11. Recovery

- Never delete or edit `<data>/.cloudflare-r2/` (sync state, multipart sessions, restore journal). A corrupt sync state is preserved and reported (*"Lo stato privato della sincronizzazione Cloudflare R2 non è leggibile"*); the sync waits.
- *"Il ripristino non si è chiuso in modo verificabile."* (`recovery_required`): a restore could not prove its rollback. The journal stays as evidence and the archive stays closed to writes. Restart Wardrobe and reopen Settings; do not touch `.cloudflare-r2/`.
- A wrong or foreign bucket is never treated as empty: read errors (network, 403, `NoSuchBucket`, malformed content) stop the operation instead.
