# Backup locale — piano di implementazione di export e import

Piano scritto il 2026-12-02 a partire dal branch `cloudflare-integration` (HEAD `1fa5516`), dopo una revisione avversariale (vedi [Esito della revisione](#esito-della-revisione-avversariale)). È un piano: nessun codice è stato scritto per questo documento. Il lavoro avviene sul branch `feat/local-backup`.

Codice studiato: `scripts/archive-store.mjs`, `archive-transaction.mjs`, `archive-coordinator.mjs`, `archive-restore.mjs`, `data-import.mjs`, `cloudflare-r2-archive.mjs`, `cloudflare-r2-archive-api.mjs`, `cloudflare-r2-export.mjs`, `cloudflare-r2-recovery.mjs`, `cloudflare-r2-sync.mjs`, `google-drive-sync.mjs`, `env-file.mjs`, `setup-api.mjs`, `server.mjs`, `api-plugins.mjs`, `same-origin.mjs`, `google-drive-private-path.mjs`, `shared/portable-assets.mjs`, `src/settings-modal.jsx`, `src/browser-state.js`, `desktop/src-tauri/src/{lib,sidecar,commands,secrets,config,storage}.rs`, `desktop/src/sections/StorageSection.jsx`, `vite.config.mjs`.

## Obiettivo

L'utente deve poter creare **una copia locale completa** del proprio guardaroba in un singolo file e ripristinarla sulla stessa o su un'altra installazione (web o desktop):

- **Export**: tutti i media e i cataloghi dell'archivio portabile; a scelta anche le impostazioni (provider, modelli, destinazioni cloud) e le chiavi/token, protetti da passphrase.
- **Import**: sostituzione totale dell'archivio locale con il contenuto di un backup, più l'applicazione facoltativa delle impostazioni contenute.

## Contratto di prodotto

1. **Un backup è un file `.zip`** (`wardrobe-backup-<YYYYMMDD-HHmmss>.zip`). Dentro, la cartella `data/` è esattamente una cartella dati che `import-data` accetta già oggi: chi scompatta lo zip a mano ha una cartella portabile, senza strumenti nostri.
2. **Stesso confine dell'archivio** di Drive, R2 e `import-data`: l'allowlist di `scripts/archive-store.mjs` (`ARCHIVE_CATALOGS`, `ARCHIVE_MEDIA_ROOTS`, reference canoniche). Non entrano mai nel backup `.env`, `.google-drive/`, `.cloudflare-r2/`, `.local-backup/`, `jobs/`, lock, cache, temporanei. Le preferenze dell'app (`preferences.json`, `color-profile.json`, `browser-state.json`, `ai-mode.json`) fanno già parte dell'archivio e viaggiano sempre.
3. **Impostazioni facoltative, in due livelli**: configurazione non segreta (provider, modelli, ID delle destinazioni cloud) e segreti (API key, client secret Drive, credenziali R2). I segreti sono **sempre cifrati con una passphrase** (scrypt + AES-256-GCM, `node:crypto`): non esiste un export di segreti in chiaro. Passphrase persa = media e configurazione restano importabili, le chiavi vanno reinserite.
4. **I segreti si esportano solo da canali locali**: la CLI e il control panel dell'app desktop. **Nessuna rotta HTTP restituisce mai una chiave**, nemmeno cifrata: oggi il server non lo fa e questa feature non cambia la regola (Vite ascolta su `0.0.0.0`, c'è `tailscale serve`, e chi fa la richiesta sceglierebbe la passphrase). L'import di segreti è invece una scrittura, come `POST /api/setup/config`, ed è ammesso anche dal web.
5. **Mai nel backup**: token OAuth e stato di sync di Drive, stato/installationId R2, i `jobs/` in revisione, le impostazioni legate alla macchina (percorsi, porta, host ammessi, autostart, accesso remoto, `GOOGLE_DRIVE_REDIRECT_URI`) e ogni `*_API_BASE_URL` (un backup non deve poter reindirizzare una chiave verso un altro host; l'app desktop li filtra già, `sidecar.rs` `STRIPPED_ENV_PREFIXES`).
6. **L'import è una sostituzione totale**, mai un merge. Con dati locali presenti serve una conferma esplicita; l'operazione è transazionale: a server fermo i dati precedenti finiscono in `<dataDir>.before-import-<timestamp>`, a caldo c'è il rollback verificato del journal e, dopo il commit, la copia di rollback resta come `<dataDir>.before-import-<timestamp>` (o in `<dataDir>/.local-backup/` se non si può spostare accanto).
7. **Dopo ogni import nessuna sync cloud riparte da sola.** R2 conserva solo l'ultimo snapshot: se una sync attiva pubblicasse un backup vecchio appena importato, distruggerebbe l'unica copia cloud più recente. A server fermo lo stato privato delle sync resta nella cartella `before-import` (comportamento attuale di `import-data`); a caldo la sync R2 viene messa in pausa e riparte solo con una scelta esplicita dell'utente (anteprima di attivazione R2 esistente), e l'import si rifiuta finché una sync Drive è attiva (Drive non ha né una rotta né un pulsante per riprendere una pausa).
8. **Un backup esportato è sempre un archivio valido e coerente**: stato di un istante, con SHA-256 per file verificato in import. Un archivio locale non valido non si esporta (errore con l'elenco dei problemi).
9. **Un import porta la generazione dell'archivio sopra quella locale precedente**, così schede e webview già aperte accettano lo stato importato invece di scartarlo come vecchio (`src/browser-state.js`, `compareStateVersion`).

## Decisioni di progetto

| Tema | Decisione | Motivo |
| --- | --- | --- |
| Formato | Zip, metodo **STORE** per tutte le voci, Zip64 quando serve, manifest come **ultima** voce | Le immagini sono già compresse. Con STORE e dimensioni note la dimensione finale è calcolabile in anticipo (`Content-Length`, progresso nativo del browser). Con il manifest in coda gli hash si calcolano durante l'unica lettura dei file. |
| Libreria | **`yazl`** (scrittura) + **`yauzl`** (lettura), versioni esatte fissate | Node non ha zip integrato. Entrambe pure JS, streaming, Zip64, senza moduli nativi (bundle esbuild del sidecar). Scartate: `archiver`/`unzipper` (dipendenze pesanti, parser streaming), `fflate` (in memoria), writer scritto a mano. |
| Coerenza dell'export | **Snapshot a hard link**: sotto un lease breve si enumerano i file (solo `stat`), si leggono i cataloghi in memoria e si crea un hard link di ogni media in `<dataDir>/.local-backup/export/<id>/`. Poi si rilascia il lease e si scrive lo zip dai link, calcolando gli hash in streaming. Se il volume non supporta i hard link (FAT/exFAT, `EXDEV`) si legge dai file live con controllo `stat` prima/dopo ogni file e un errore `archive_changed` se qualcosa cambia. | Nessuna copia dei byte, nessun doppio passaggio di lettura, e una cancellazione durante l'export (es. `pruneUnreferencedOriginals`) non lo interrompe. Il lease della cattura usa la nuova opzione `withArchiveWriteLease(dataDir, task, { notify: false })`: una lettura non deve far partire un ciclo di sync. Costo accettato e documentato: un hard link cambia il `ctime` dei file, quindi dopo un export il worker R2 ricalcola gli hash dell'archivio (la sua cache usa `ctimeMs`). `status` ed `export/check` usano una cattura `dryRun` senza link. |
| Consegna dell'export | **CLI** `export-data` (agent, script, control panel desktop con dialogo "Salva") e **HTTP** `GET /api/local-backup/export/download` (web UI, senza stato né token: contiene solo dati e configurazione non segreta, la stessa sensibilità delle rotte media già esistenti). | Il browser può essere remoto; il keychain è raggiungibile solo dal control panel. |
| Import a server fermo | `import-data` esteso: accetta uno zip, lo estrae **direttamente** nello staging accanto al target (una sola copia), verifica, alza la generazione, rinomina. È il percorso della CLI e del control panel desktop. | È il flusso già collaudato; niente seconda copia. |
| Import a caldo (web) | Ultima feature, isolata: upload, estrazione verificata, anteprima, conferma, `withArchiveMaintenance` + `runArchiveSwap` (`kind: "local-backup"`), recovery **predefinita** nel coordinatore. | Riusa la transazione di R2. È la parte più rischiosa: le feature 01–05 sono un prodotto completo anche senza. |
| Modalità managed (app desktop) | Le rotte HTTP di backup rispondono `409 managed_by_desktop` e la scheda web rimanda al control panel › Storage. | Un solo percorso per installazione: nella webview i download non sono affidabili e le impostazioni vivono in `config.json` + keychain. |
| Impostazioni | Lingua comune = **nomi delle variabili d'ambiente**, con allowlist, gruppi e validatore per chiave in `shared/portable-settings.mjs`. Web/CLI leggono e scrivono `.env`; il desktop le mappa su `config.json` + keychain. | Un backup fatto sul web si importa sul desktop e viceversa. |
| Shutdown | `scripts/server.mjs` espone ai plugin un `shutdownSignal`, abortito all'inizio di `close()`: chiude **solo i trasferimenti** (download, upload). Uno swap in corso non viene mai abortito: `close()` lo attende, e un kill forzato è coperto dalla recovery. | Oggi lo shutdown aspetta le richieste in corso fino al kill a 10 s. |
| Fuori scope v1 | Merge di archivi, export selettivo, cifratura dell'intero zip (campo `encryption: null` riservato), backup pianificati, export in formato cartella (esistono già `r2-export` e lo zip scompattato), ripresa di un upload interrotto, export/import dei `jobs/`. | |

## Formato del backup (v1)

```text
wardrobe-backup-20261202-101500.zip
├── data/…                      archivio portabile: cataloghi, radici media, model-reference*
├── settings/config.json        facoltativo: { "format": "wardrobe-backup-config", "version": 1, "values": { "KEY": "value" } }
├── settings/secrets.json       facoltativo: busta cifrata
└── backup.json                 manifest (ultima voce)
```

```jsonc
// backup.json
{
  "format": "wardrobe-backup", "version": 1,
  "backupId": "<uuid>", "createdAt": "2026-12-02T10:15:00.000Z",
  "app": { "version": "0.2.0", "source": "web" },          // web | desktop | cli
  "archive": {
    "schemaVersion": 1, "archiveGeneration": 7, "files": 3120, "bytes": 2147483648,
    "inventory": { "version": 1, "files": [{ "path": "library.json", "size": 1, "sha256": "…" }] }   // forma e ordinamento di buildArchiveInventory
  },
  "settings": {                                            // null se non incluse; ogni metà può essere null
    "config": { "path": "settings/config.json", "size": 1, "sha256": "…", "keys": ["AI_PROVIDER"] },
    "secrets": { "path": "settings/secrets.json", "size": 1, "sha256": "…", "names": ["OPENAI_API_KEY"] }   // nomi, mai valori
  },
  "encryption": null
}

// settings/secrets.json
{
  "format": "wardrobe-backup-secrets", "version": 1,
  "kdf": { "name": "scrypt", "N": 131072, "r": 8, "p": 1, "salt": "<base64, 16 byte>" },
  "cipher": { "name": "aes-256-gcm", "iv": "<base64, 12 byte>", "tag": "<base64, 16 byte>" },
  "ciphertext": "<base64>"       // JSON { "values": { "NAME": "value" } }
}
```

Regole:

- **KDF**: scrypt con `N = 2^17, r = 8, p = 1` e `maxmem` esplicito (256 MiB; con il default di Node questi parametri lanciano `ERR_CRYPTO_INVALID_SCRYPT_PARAMS`). In lettura si accettano **solo** questi valori esatti: un backup ostile non può imporre parametri più costosi. Passphrase normalizzata NFC, minimo 12 caratteri.
- **AAD** della busta: `wardrobe-backup-secrets:v1:<backupId>:<sha256 di settings/config.json, o 64 zeri se assente>`. La configuration non segreta che accompagna i segreti non si può sostituire senza la passphrase.
- **Lettura**: `version` sconosciuta o `encryption` non nullo → `backup_unsupported`. Limiti: manifest ≤ 16 MiB, ≤ 50.000 file. Ogni percorso passa `safeArchivePath`, `isAllowedArchivePath` e il controllo dei nomi portabili (sotto). In estrazione si scrive **solo** ciò che il manifest elenca, e solo voci con metodo STORE, non cifrate, con dimensione uguale a quella del manifest; voci extra sotto `data/`, hash diversi, duplicati → `backup_invalid`. `yauzl` si apre con `strictFileNames: true` e `lazyEntries: true`.
- **Nomi portabili** (`portablePathError`, applicato in export e in import): nessun segmento con `:`, `<>"|?*`, caratteri di controllo, punto o spazio finale, nome di dispositivo Windows (`CON`, `NUL`, `COM1`… con o senza estensione); percorso già in forma NFC; nessuna coppia di percorsi (o un file e la cartella di un altro) che un filesystem supportato possa considerare lo stesso nome (`case_collision`). Il confronto usa `portableNameKey`: decomposizione canonica (NFD), poi le mappature complete di Unicode minuscolo → maiuscolo → minuscolo, poi di nuovo NFD; è più largo di NTFS (maiuscolo semplice per unità UTF-16), APFS ed ext4 casefold (normalizzazione più case folding completo), quindi rifiuta anche `ß`/`SS`, `ς`/`σ`, `µ`/`μ`, `ﬁ`/`fi`, e qualche coppia che nessuno dei tre unisce (`ı`/`i`), ma non ne lascia passare una che uno di loro unisce, salvo coppie più recenti delle tabelle Unicode del runtime. La stessa chiave vale per i duplicati fra le voci dello zip. Un archivio che viola la regola non si esporta (`backup_unportable_path` con l'elenco).
- **Collisioni sul filesystem di destinazione** (`prepareExtractionPath` in `extractBackup`): ogni cartella dello staging è creata senza `recursive` e ogni file in modo esclusivo; una cartella che esiste già o un nome già presente può solo essere un altro percorso dello stesso backup visto dal filesystem sotto quel nome (nomi brevi 8.3 di NTFS, es. `giacca blu.png` e `giacca~1.png`, o una coppia di maiuscole/normalizzazione che la chiave non conosce). L'import si ferma con `backup_invalid` (`name_collision`, exit 2) prima di scrivere altro, e lo staging viene rimosso.
- Una cartella senza `backup.json` ma con `library.json` resta importabile come oggi (`import-data --from <dir>`): è il caso clone/`r2-export`/zip scompattato a mano (in quel caso si passa `--from <cartella>/data`).

## Impostazioni portabili

`shared/portable-settings.mjs` (puro; con la fixture `shared/fixtures/portable-settings.json` per la parità con Rust, come `shared/fixtures/cloudflare-r2-validation.json`):

| Gruppo | Chiavi di configurazione (`settings/config.json`) | Segreti (`settings/secrets.json`) |
| --- | --- | --- |
| `ai` | `AI_PROVIDER`; modelli, qualità, route e opzioni non segrete `OPENAI_*`, `OPENROUTER_*`, `GEMINI_*`, `MINIMAX_*` letti dal codice (elenco esplicito, vedi Feature 01) | `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY_TEST`, `GEMINI_API_KEY_PROD`, `MINIMAX_API_KEY` |
| `google-drive` | `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_FOLDER_ID` | `GOOGLE_DRIVE_CLIENT_SECRET` |
| `cloudflare-r2` | `CLOUDFLARE_R2_ACCOUNT_ID`, `CLOUDFLARE_R2_JURISDICTION`, `CLOUDFLARE_R2_BUCKET`, `CLOUDFLARE_R2_PREFIX` | `CLOUDFLARE_R2_ACCESS_KEY_ID`, `CLOUDFLARE_R2_SECRET_ACCESS_KEY` |

- **Mai portabili** (lista esplicita e testata): `WARDROBE_*`, `CLOUDFLARE_R2_ENDPOINT`, `GOOGLE_DRIVE_REDIRECT_URI`, ogni `*_API_BASE_URL`, `NODE_*`. Il legacy `GEMINI_API_KEY` non è una chiave del formato: in export viene scritto come `GEMINI_API_KEY_PROD` se quest'ultima manca.
- **Validatore per chiave** `portableValueError(key, value)`: una riga, niente NUL, lunghezza massima, e dove esiste un insieme chiuso o un pattern (provider, giurisdizione, account ID, bucket, prefisso) lo applica riusando `shared/cloudflare-r2-config.mjs`. Vale in export e in import: `upsertEnvValues` scrive `KEY=value` senza escape, quindi un valore con un a capo inietterebbe altre variabili.
- **Test di classificazione**: ogni chiave letta con `setting("X")`/`env.X` in `scripts/` deve essere classificata come configurazione, segreto o mai portabile; una chiave nuova non classificata fa fallire il test.
- **Applicazione in import**: per gruppi scelti dall'utente; ogni gruppo si applica intero o per niente. I valori non segreti sono mostrati prima di applicarli. Le chiavi oscurate dall'ambiente del processo (presenti in `process.env` ma non in `.env`) vengono riportate come non applicate, come fa l'API dei Settings R2.

## Contratti condivisi

Questi nomi sono vincolanti: una feature li usa anche se è un'altra a implementarli. Divergenze motivate vanno annotate in fondo al documento della feature.

### Moduli

| Modulo | Feature | Esporta |
| --- | --- | --- |
| `shared/portable-settings.mjs` | 01 | `PORTABLE_CONFIG_KEYS`, `PORTABLE_SECRET_KEYS`, `NEVER_PORTABLE_PATTERNS`, `SETTINGS_GROUPS`, `classifySettingKey(key)` → `"config" \| "secret" \| "never" \| "unknown"`, `groupOfKey(key)`, `portableValueError(key, value)`, `normalizePortableSettings({ config, secrets })` |
| `scripts/local-backup-format.mjs` | 01 | costanti (`BACKUP_FORMAT`, `BACKUP_VERSION`, `MANIFEST_ENTRY`, `DATA_PREFIX`, `CONFIG_ENTRY`, `SECRETS_ENTRY`, limiti), `LocalBackupError` (`code`, `status`, `exitCode`, `details`), `LOCAL_BACKUP_MESSAGES`, `createManifest`, `validateManifest`, `manifestByteLength`, `backupFileName(date)`, `portablePathError(path)`, `portablePathsError(paths)` |
| `scripts/local-backup-secrets.mjs` | 01 | `passphraseError(passphrase)`, `secretsAad({ backupId, configSha256 })`, `encryptSecrets({ values, passphrase, aad })`, `decryptSecrets({ envelope, passphrase, aad })` |
| `scripts/local-backup-zip.mjs` | 01 | `writeBackupZip({ output, entries, signal, onProgress })` → `{ bytes }`, `backupZipSize(entries)`, `openBackupZip(file)` → `{ entries, readBuffer(name, { maxBytes }), extractTo(name, file, { size, sha256, signal }), close() }` |
| `scripts/local-backup-export.mjs` | 02 | `captureExport({ dataDir, settings, source, appVersion, now, dryRun })` → cattura, con `settings: null \| { config, secrets, passphrase }`; `streamExport(capture, output, { signal, onProgress })`, `exportBackupToFile({ dataDir, to, settings, force, source, appVersion, onProgress })`, `collectPortableSettings({ setting, includeSecrets })` → `{ config, secrets, dropped }`, `cleanStaleExports(dataDir)`, `runExportDataCli(argv, io)` |
| `scripts/local-backup-import.mjs` | 03 | `inspectBackup({ from, passphrase })`, `extractBackup({ from, targetDir, signal, onProgress })` → `{ manifest, inventory, files, bytes }`, `readBackupSettings({ from, passphrase })` (dove `from` è lo zip **oppure** una cartella con `backup.json` e le voci `settings/*` già estratte), `applySettingsToEnvFile({ root, settings, groups, env })`, `runBackupInspectCli(argv, io)` |
| `scripts/data-import.mjs` | 03 | invariato + `--from <zip>`, `--settings`, generazione, progresso |
| `scripts/local-backup-api.mjs` | 05, 06 | plugin `localBackupApi({ env, onEnvSaved, sync })`, nome `wardrobe-local-backup-api` |
| `scripts/local-backup-recovery.mjs` | 06 | modulo leggero (non importa `yauzl`), sul modello di `cloudflare-r2-recovery.mjs`: `LOCAL_BACKUP_CONTROL_DIR`, `LOCAL_BACKUP_KIND`, `recoverLocalBackupImport({ dataDir })` |
| `scripts/local-backup-restore.mjs` | 06 | `createLocalBackupImportManager(…)`: manager dell'import a caldo |

`backupId` coincide con l'`exportId` della cattura (un `randomUUID()`). La busta dei segreti viene cifrata **dentro la cattura**, perché la sua dimensione serve a calcolare `Content-Length`; ogni nuovo tentativo dopo `archive_changed` rifà cattura e cifratura.

### Codici d'errore

Busta HTTP `{ error: { code, message, retryable } }` con messaggi italiani; la CLI stampa `{ "error": { code, message, …details } }` su stderr, come `import-data`. La Feature 01 implementa questa tabella in `local-backup-format.mjs` (codice → messaggio, status HTTP, codice d'uscita, ritentabile):

| Codice | HTTP | Uscita CLI | Note |
| --- | --- | --- | --- |
| `invalid_request` | 400 | 2 | uso errato, corpo o parametri non validi |
| `backup_invalid` | 400 | 2 | con `errors` |
| `backup_unsupported` | 400 | 2 | formato futuro, KDF fuori parametri |
| `backup_too_large` | 400 | 2 | più di 50.000 file |
| `backup_unportable_path` | 409 | 2 | con `paths` |
| `archive_invalid` | 409 | 2 | con `errors` |
| `settings_invalid` | 400 | 2 | con `invalid: [{ key, reason }]` |
| `passphrase_required`, `passphrase_invalid`, `passphrase_weak` | 400 | 2 | |
| `archive_changed` | 503 | 1 | ritentabile |
| `archive_maintenance` | 503 | 1 | ritentabile |
| `insufficient_space` | 507 | 1 | con `requiredBytes`, `availableBytes` |
| `target_exists`, `target_populated` | 409 | 3 | |
| `target_busy`, `target_invalid` | — | 1 | codici esistenti di `import-data` |
| `managed_by_desktop` | 409 | 2 | |
| `export_running`, `import_running`, `import_jobs_pending`, `sync_restore_pending`, `drive_sync_active`, `local_changed_after_preview`, `sync_conflict` (token scaduto o non valido) | 409 | — | solo HTTP |
| `drive_sync_unreadable` (stato della sync Drive non leggibile: l'import si rifiuta come con Drive attivo; ritentabile) | 409 | — | solo HTTP |
| `recovery_required` | 409 | — | swap non chiuso in modo verificabile (`archive_control_invalid` interno) |
| `cross_origin_request` | 403 | — | |
| `method_not_allowed`, `not_found` | 405, 404 | — | |
| `cancelled` | — | 1 | |
| qualunque altro errore | 500 `internal_error` | 1 | mai dettagli interni nella risposta |

### CLI

Sottocomandi di `scripts/server.mjs` (quindi presenti nel bundle del sidecar). Il riepilogo è una riga JSON su stdout; gli errori una riga JSON su stderr. La passphrase non passa mai da argv né dall'ambiente.

```bash
node scripts/server.mjs export-data --to <file.zip> [--data-dir <dir>] [--root <dir>] [--settings] [--secrets] [--passphrase-stdin] [--source cli|desktop] [--force] [--progress]
node scripts/server.mjs import-data --from <dir|file.zip> --to <dataDir> [--replace] [--settings apply|skip] [--settings-groups ai,google-drive,cloudflare-r2] [--root <dir>] [--passphrase-stdin] [--progress]
node scripts/server.mjs backup-inspect --from <file.zip> [--passphrase-stdin] [--settings-out <file>]
```

| Comando | stdout (successo) | Codici d'uscita |
| --- | --- | --- |
| `export-data` | `{ "ok": true, "to", "backupId", "files", "bytes", "zipBytes", "settings": { "config": ["KEY"], "secrets": ["NAME"] } \| null, "warnings": [] }` | 0 ok · 1 fallito · 2 uso, archivio non valido, passphrase · 3 la destinazione esiste (serve `--force`) |
| `import-data` | campi attuali (`files`, `bytes`, `warnings`, `to`, `backup`) + `"source": { "kind": "folder" \| "backup", "backupId", "createdAt", "appVersion" }`, `"archiveGeneration"`, `"settings": { "applied": ["ai"], "skipped": [{ "group", "reason" }], "shadowed": ["KEY"] } \| null` | invariati (0, 1, 2, 3) |
| `backup-inspect` | `{ "ok": true, "backup": { "backupId", "createdAt", "appVersion", "source" }, "archive": { "files", "bytes", "archiveGeneration", "aiMode" }, "settings": { "config": { "KEY": "value" }, "secretNames": ["NAME"], "passphrase": "not_needed" \| "required" \| "valid", "invalid": [{ "key", "reason" }] } \| null }` | 0 ok · 1 fallito · 2 uso, backup non valido, passphrase errata |

- `--secrets` implica `--settings` e richiede la passphrase: prima riga di stdin con `--passphrase-stdin`, altrimenti prompt nascosto se stdin è un TTY, altrimenti `passphrase_required`.
- Le impostazioni da esportare si leggono dall'ambiente del processo e poi da `<root>/.env` (come `settingsFor` di `cloudflare-r2-export.mjs`); `--root` vale la directory corrente se omesso. Con `WARDROBE_MANAGED_CONFIG` attivo `.env` **non** si legge: l'app desktop passa tutto nell'ambiente e la sua directory di lavoro è arbitraria.
- `--settings apply` scrive `<root>/.env` con `updateEnvFile` **dopo** che i dati sono al loro posto; è rifiutato con `WARDROBE_MANAGED_CONFIG` attivo (`managed_by_desktop`).
- `--progress` stampa su stderr righe `{ "progress": { "phase", "files", "doneFiles", "bytes", "doneBytes" } }`, al massimo una ogni 250 ms **e almeno una ogni 5 s** finché il comando lavora, comprese le fasi di verifica (il control panel desktop uccide il processo dopo 5 minuti senza righe). Fasi: `scanning`, `writing`, `extracting`, `verifying`, `placing`.
- `backup-inspect` non calcola hash dei media (è veloce): legge il manifest, valida le impostazioni, prova la passphrase. `--settings-out <file>` scrive `{ "config": {…}, "secrets": {…} }` in un file **nuovo** (`wx`, `0600`; se esiste → `target_exists`, uscita 3) ed è ammesso solo con `WARDROBE_MANAGED_CONFIG=1` (altrimenti `invalid_request`, uscita 2): è il canale verso il control panel desktop. Il vincolo è una protezione contro l'uso accidentale (un agent che lancia il comando in un clone), non un confine di sicurezza: chi controlla il processo ha già accesso a `.env`. I segreti in chiaro non finiscono mai su stdout o stderr.

### Rotte HTTP

Plugin `localBackupApi`. Metodi non GET solo same-origin (`isSameOriginRequest`/`isForwardedSameOriginRequest`). Con `WARDROBE_MANAGED_CONFIG` attivo tutte, tranne `status`, rispondono `409 managed_by_desktop`.

| Rotta | Feature | Scopo |
| --- | --- | --- |
| `GET /api/local-backup/status` | 05 | `{ managed, archive: { files, bytes } \| null, export: { running }, import: … \| null, maintenance }`. Non calcola hash. |
| `POST /api/local-backup/export/check` | 05 | Cattura `dryRun` (enumerazione, cataloghi, validazione, `zipBytes`; nessun hard link): `{ ok: true, files, bytes, zipBytes, settings: { config: ["KEY"] } }` oppure l'errore (`archive_invalid`, `backup_unportable_path`, …). La UI la chiama prima del download, così un errore non diventa un file scaricato. |
| `GET /api/local-backup/export/download?settings=0\|1` | 05 | Stream dello zip: `Content-Type: application/zip`, `Content-Disposition: attachment`, `Content-Length` esatto, `Cache-Control: no-store`. Mai segreti. Un export alla volta (`409 export_running`). Una richiesta con `Sec-Fetch-Site: cross-site` è rifiutata (`403 cross_origin_request`): un altro sito non deve poter avviare stream da decine di GB. |
| `PUT /api/local-backup/import/upload` | 06 | Corpo zip grezzo su disco privato, poi estrazione e verifica in background. |
| `POST /api/local-backup/import/confirm` | 06 | `{ importId, actionToken, replaceConfirmed, settings: { groups, passphrase } }` → 202. |
| `POST /api/local-backup/import/cancel` | 06 | Elimina lo staging. |
| `POST /api/local-backup/import/recover` | 06 | `{}` → `{ status: "recovered" \| "idle" }`: dopo `recovery_required` esegue la recovery di un riavvio (`ensureArchiveRecovered`) e libera l'import se il journal è risolto; `409 recovery_required` se il journal resta, `503 archive_maintenance` se l'archivio è occupato. |

**Admission.** Ogni `/api/*` gira dentro `withArchiveWriteLease` fino alla fine della risposta (`createArchiveAdmissionMiddleware`), e `withArchiveMaintenance` fallisce subito se eredita un lease. La Feature 05 sostituisce `isR2AdmissionExempt` con un generico `isAdmissionExempt(method, pathname)` (usato dal middleware e da `createArchiveRequestHandler`) che copre le esenzioni R2 esistenti più **tutte** le rotte `/api/local-backup/*`: sono loro a prendere un lease breve (cattura dell'export) o la manutenzione (swap). Un download da 20 GB non deve tenere un lease per tutta la durata, altrimenti ogni ripristino Drive/R2 resterebbe in attesa.

### Cartella privata

`<dataDir>/.local-backup/`: `export/<id>/` (hard link di un export in corso) e, dalla Feature 06, `import/` (staging, journal, ultimo esito). La **Feature 02**, che è la prima a crearla, la aggiunge a `PRIVATE_DIRECTORY_COMPONENTS` (`scripts/google-drive-private-path.mjs`), a `server.fs.deny` e `server.watch.ignored` di `vite.config.mjs` (Vite osserva `data/`: migliaia di link farebbero lavorare il watcher), a `.gitignore`. Non è mai contenuto d'archivio (inizia con un punto e non è nell'allowlist).

### Mappatura sul desktop

| Chiave del backup | Destinazione nell'app desktop |
| --- | --- |
| `AI_PROVIDER` | `ConfigPatch.provider` (valori di `config::PROVIDERS`) |
| `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_FOLDER_ID` | `ConfigPatch.google_drive` (il redirect URI resta quello locale) |
| `CLOUDFLARE_R2_ACCOUNT_ID`, `_JURISDICTION`, `_BUCKET`, `_PREFIX` | patch `cloudflare_r2` |
| altre chiavi di configurazione del gruppo `ai` | `overrides` (unione per chiave, poi `validate_overrides`) |
| chiavi AI e `GOOGLE_DRIVE_CLIENT_SECRET` | keychain (`secrets::set`) |
| coppia di credenziali R2 | keychain, insieme (`secrets::set_r2_credentials`) |

In export il desktop non mappa nulla a mano: `sidecar::build_env(inherited, &config, &secrets)` produce già l'ambiente con i nomi delle variabili, e la CLI raccoglie da lì le chiavi portabili.

## Spazio su disco

| Percorso | Spazio libero richiesto (S = byte dell'archivio nel backup) |
| --- | --- |
| Export su file | S + margine (zip STORE ≈ S). I hard link non occupano spazio. |
| Export HTTP | ≈ 0 sul server. |
| Import a server fermo | S sul volume del target (estrazione diretta nello staging; i dati precedenti vengono rinominati, non copiati). |
| Import a caldo | zip caricato (S) + estrazione (S) → lo zip viene eliminato appena estratto e verificato; poi copia di rollback dell'archivio locale (L, `createRawArchiveSnapshot`). Picco: `max(2S, S + L)` + margine. |

Controllo preventivo con `fs.statfs` e margine del 5% (minimo 64 MiB): errore `insufficient_space` con i due numeri, prima di scrivere.

## Feature incrementali

Ordine vincolante. Ogni feature è un commit (o pochi commit coerenti) e annota in fondo al proprio documento le interfacce effettive consegnate.

| Feature | Responsabilità | Documento |
| --- | --- | --- |
| 01 — Formato, cifratura, impostazioni portabili | Moduli puri: allowlist e validatore delle impostazioni con fixture di parità, manifest, busta dei segreti, writer/reader zip sicuri, dipendenze `yazl`/`yauzl`, verifica del bundle sidecar. | [`local-backup-feature-01.md`](local-backup-feature-01.md) |
| 02 — Export core e CLI | Cattura a hard link con fallback, raccolta impostazioni, scrittura dello zip, `export-data`. | [`local-backup-feature-02.md`](local-backup-feature-02.md) |
| 03 — Import core e CLI | Ispezione ed estrazione verificata, `import-data` esteso (zip, generazione, impostazioni, progresso), `backup-inspect`. | [`local-backup-feature-03.md`](local-backup-feature-03.md) |
| 04 — App desktop | Export e import dal control panel › Storage: dialoghi nativi, passphrase via stdin, timeout di inattività, impostazioni → `config.json` + keychain. Dipende solo da 01–03. | [`local-backup-feature-04.md`](local-backup-feature-04.md) |
| 05 — Export HTTP, scheda web, documentazione | `localBackupApi` (status, check, download), esenzioni dell'admission, `shutdownSignal`, scheda Settings › Local backup, `docs/local-backup-operations.md`, AGENTS, README. | [`local-backup-feature-05.md`](local-backup-feature-05.md) |
| 06 — Import a caldo dal web | Upload, anteprima, conferma, swap con journal, recovery predefinita, pausa delle sync, UI. Isolata: si può rimandare o annullare senza toccare 01–05. | [`local-backup-feature-06.md`](local-backup-feature-06.md) |

## Regole comuni

- Test in directory temporanee; mai `.env` reale, mai servizi esterni, mai il keychain reale (`MemorySecretStore`).
- `npm test`, `npm run build`, `git diff --check`; per `desktop/`: `npm test` e, se la toolchain Rust è disponibile, `cargo test` in `desktop/src-tauri` (altrimenti va annotato nel documento della feature che i test Rust non sono stati eseguiti).
- Le suite esistenti passano **senza modificare le asserzioni**. Eccezioni ammesse, da motivare nel documento della feature: (1) eventuali test che fissano la generazione dell'archivio dopo `import-data --replace` (contratto 9, Feature 03; alla data del piano nessun test lo fa); (2) il conteggio dei plugin in `test/standalone-server.test.mjs` (17 → 18, Feature 05), con in più l'asserzione che `wardrobe-local-backup-api` segua `wardrobe-cloudflare-r2-archive-api`.
- Gli inventari si confrontano come mappa `percorso → { size, sha256 }`, non come JSON ordinato, quando arrivano da un'altra macchina (l'ordinamento di `localeCompare` dipende dalla versione di ICU).
- Nessun segreto, passphrase o valore decifrato in log, risposte HTTP, messaggi d'errore, stdout/stderr o stato su disco: test con valori sentinella e cattura di `console.*`.
- Lingua: web UI in italiano dentro i pannelli (`lang="it"`), etichette delle schede in inglese come le attuali ("AI", "Cloud backup" → "Local backup"); control panel desktop in inglese; commenti e identificatori in inglese.
- Ogni dipendenza nuova è nominata, con versione esatta, nel documento della feature che la introduce. Nessun push.

## Verifiche decisive di accettazione

- Roundtrip: export → import su installazione vuota → inventario identico byte per byte.
- Import di un backup più vecchio sopra un archivio con generazione più alta → la generazione finale è maggiore della precedente locale.
- Backup creato dalla CLI web con impostazioni e segreti → importato nel desktop (keychain/config), e viceversa: backup creato con l'ambiente del desktop → `import-data --settings apply` su un `.env` (entrambi i versi sono test della Feature 04).
- Zip ostile (path traversal, percorso assoluto, backslash, symlink, voce compressa o cifrata, voce extra, dimensione/hash falsi, duplicati case-insensitive anche non ASCII (`straße`/`STRASSE`), nomi che il filesystem di destinazione unisce (nomi brevi 8.3), nomi riservati Windows, manifest futuro, KDF fuori parametri) → rifiutato senza scrivere fuori dallo staging.
- File cancellato o sostituito durante l'export → backup comunque coerente (hard link) oppure errore esplicito (fallback), mai un backup incoerente.
- Kill del processo durante lo swap di un import a caldo → rollback o finalizzazione al prossimo avvio **anche da CLI senza plugin** (`bulk-import`), mai un archivio misto.
- Import a caldo con sync R2 attiva → nessuna pubblicazione finché l'utente non sceglie; lo snapshot remoto resta intatto. Con sync Drive attiva → rifiutato.
- Nessuna risposta HTTP, riga di log o output della CLI contiene mai una chiave in chiaro.
- Archivio con file esca (`.env`, `.google-drive/`, `.cloudflare-r2/`, `.local-backup/`, `jobs/`) → nessuno entra nel backup.
- Shutdown del server durante un download lungo → chiusura nei tempi normali, nessun kill forzato.

## Esito della revisione avversariale

La prima bozza è stata attaccata da un secondo agente (Opus 5.5, effort high) che ha verificato le affermazioni sul codice. Cambiamenti che ne sono derivati:

| Rilievo | Esito |
| --- | --- |
| La recovery registrata da un plugin non gira per CLI e `bulk-import` (`DEFAULT_RECOVERIES` conosce solo Drive e R2) | Accolto: `local-backup` entra in `DEFAULT_RECOVERY_ORDER`/`DEFAULT_RECOVERIES` (Feature 06). |
| I parametri scrypt della bozza lanciano con il `maxmem` predefinito; il limite `N ≤ 2^20` permetteva 1 GiB per tentativo | Accolto: parametri fissi, `maxmem` esplicito, solo valori esatti in lettura, passphrase ≥ 12 caratteri in NFC. |
| L'admission terrebbe un lease per tutta la durata di download e upload, e farebbe fallire la conferma dell'import | Accolto: `isAdmissionExempt` generico e lista esplicita nel piano. |
| "Il locale vince" dopo un import distruggerebbe l'unica copia R2 più recente | Accolto: contratto 7, le sync non ripartono mai da sole. |
| I `jobs/` rimasti citano originali che lo swap elimina | Accolto: l'import a caldo si rifiuta finché `jobs/` non è vuota. |
| L'import a server fermo non alzava la generazione: schede aperte restavano sul vecchio stato | Accolto: contratto 9. |
| L'export ignorava il coordinatore (journal a metà, manutenzione) | Accolto: `ensureArchiveRecovered` e controllo di manutenzione prima della cattura. |
| `*_API_BASE_URL` e redirect URI importabili, iniezione di righe in `.env`, configurazione non autenticata | Accolto: chiavi rimosse, validatore per chiave, AAD che lega la configurazione. |
| Gate "loopback diretto" aggirabile da tunnel locali | Accolto: nessun export di segreti via HTTP. |
| `--settings emit` stampava chiavi su stdout (finirebbero nei transcript degli agent) | Accolto: `--settings-out <file>` solo in modalità managed. |
| Modello di spazio su disco sbagliato; doppia copia a server fermo | Accolto: formule esplicite, estrazione diretta nello staging. |
| Export fragile su archivi grandi (una cancellazione lo interrompeva) e doppia lettura | Accolto: snapshot a hard link, manifest in coda, lettura singola. |
| Desktop: `import_data` accetta solo cartelle, stdin nullo, timeout totale di 15 minuti, impostazioni applicate dopo lo swap | Accolto: ispezione prima di fermare il server, stdin, timeout di inattività, tabella di mappatura. |
| Download nella webview desktop dichiarati inaffidabili ma offerti | Accolto: in modalità managed la scheda web rimanda al control panel. |
| Suddivisione: Feature 04 troppo grande, contratti lasciati all'agente precedente | Accolto: contratti in questo documento, desktop anticipato, import a caldo isolato in coda. |
| Rimandare l'import a caldo alla v2 | **Non accolto**: resta come Feature 06, perché chi usa solo il web non avrebbe un import dalla UI. È isolato in commit propri e le feature 01–05 non ne dipendono. |
| Token monouso nell'URL di download | Superato: senza segreti il download è una GET senza stato. |

Un secondo round sullo stesso piano riscritto ha verificato le correzioni sul codice (cattura con `buildArchiveInventory` senza hash, `validateArchiveSnapshot` con segnaposto, `transformRestoredArchive` sul target esistente, terzo provider di recovery, compatibilità del parser Rust) e ha prodotto queste ulteriori modifiche:

| Rilievo | Esito |
| --- | --- |
| L'import a caldo eliminava lo zip prima di leggerne metadati e impostazioni | Accolto: le voci `backup.json` e `settings/*` vengono copiate in `meta/` prima di eliminare lo zip. |
| Ordine della cattura: un catalogo letto dopo l'enumerazione poteva citare media non enumerati (falso `archive_invalid`) | Accolto: cataloghi → enumerazione → link → rilettura dei cataloghi, con nuovi tentativi. |
| `cleanStaleExports` poteva eliminare l'export vivo di un altro processo | Accolto: `owner.json` con pid. |
| Costo dei hard link (cache hash di R2, ciclo di sync al rilascio del lease, cattura ripetuta per `check`) | Accolto: `notify: false`, cattura `dryRun`, costo documentato. |
| Timeout di inattività del desktop senza un ritmo minimo di progresso; l'import rileggeva l'archivio più volte | Accolto: almeno una riga ogni 5 s; inventario dai digest già verificati. |
| Dopo un crash R2 poteva restare in pausa senza via d'uscita | Accolto: `pausedReason: "local_import"` scritto prima dello swap. |
| Nessuna tabella codice → status HTTP → codice d'uscita | Accolto: tabella nei contratti. |
| Forma di `settings` in `captureExport` non definita | Accolto. |
| Il conteggio dei plugin in `standalone-server.test.mjs` cambia | Accolto come eccezione esplicita. |
| Precondizioni dell'import verificate solo alla conferma | Accolto: riverificate dentro la manutenzione. |
| Il "pulsante Riprendi" di Drive non esiste | Accolto: import a caldo rifiutato con sync Drive attiva. |
