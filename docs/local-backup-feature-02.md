# Feature 02 Backup locale — Export core e CLI `export-data`

Parte del piano [`local-backup-implementation.md`](local-backup-implementation.md). Presuppone la [Feature 01](local-backup-feature-01.md): leggere la sua sezione "Interfacce consegnate" prima di iniziare. Consegna la libreria di export e il sottocomando `export-data`. Nessuna rotta HTTP.

## File

### nuovo `scripts/local-backup-export.mjs`

**`captureExport({ dataDir, settings = null, source = "cli", appVersion, now, dryRun = false })`** → cattura `{ exportId, backupId, manifestDraft, entries, files, bytes, zipBytes, settings: { config: [chiavi], secrets: [nomi] } | null, mode: "hardlink" | "live" | "dry-run", release() }`. `settings` in ingresso è `null` oppure `{ config, secrets, passphrase }` (già passati da `collectPortableSettings`); `backupId = exportId = randomUUID()`.

1. Se `archiveMaintenanceStatus(dataDir).active` → `archive_maintenance`. (`withArchiveWriteLease` esegue già `ensureArchiveRecovered` e lancia `archive_maintenance` se la manutenzione è attiva: non serve chiamarla a parte.)
2. `cleanStaleExports(dataDir)`: ogni `export/<id>/` contiene `owner.json` (`{ pid, createdAt }`), scritto **per primo**. Una cartella si elimina solo se il suo pid non è vivo (stesso criterio di `processAlive` in `archive-coordinator.mjs`) oppure se `owner.json` manca e la cartella ha più di un'ora. Mai eliminare l'export vivo di un altro processo (CLI del desktop e download HTTP possono coesistere).
3. Dentro **un** `withArchiveWriteLease(dataDir, task, { notify: false })` (nuova opzione del coordinatore: il rilascio non chiama i listener di `onArchiveWritten`; default invariato, nessun altro cambiamento). Il lease non esclude gli altri scrittori: impedisce solo che uno swap inizi a metà cattura. Per questo l'ordine conta:
   - (a) lettura in memoria dei cataloghi presenti (`ARCHIVE_CATALOGS`) con `readFileWithRetry`; dimensione e SHA-256 **dai byte letti**, non dallo `stat`;
   - (b) enumerazione dei media con `buildArchiveInventory(dataDir, { hashCache })`, dove `hashCache` è un oggetto finto `{ get: (path, info) => ({ size: info.size, sha256: "0".repeat(64) }), set() {} }`: si riusa l'allowlist esistente senza leggere i byte (riceve già il risultato di `lstat`). Le voci dei cataloghi dell'inventario vanno poi sostituite con dimensione e hash del punto (a). Non duplicare la logica di enumerazione; registrare per ogni media `{ size, mtimeMs, ino, ctimeMs }`;
   - (c) `portablePathsError` su tutti i percorsi → `backup_unportable_path`; più di `MAX_BACKUP_FILES` → `backup_too_large`;
   - (d) salvo `dryRun`: per ogni media `fs.link(live, <dataDir>/.local-backup/export/<exportId>/files/<path>)`. Se un link fallisce con un codice diverso da `ENOENT` (`EXDEV`, `EPERM`, `ENOTSUP`, `ENOSYS`, `EMLINK`, `EBUSY`, `UNKNOWN`…), **tutta** la cattura passa in modalità `live`: i link già creati si eliminano e si leggerà dai file live. Un `ENOENT` = l'archivio è cambiato: si riparte dal punto (a);
   - (e) rilettura dei cataloghi: se un hash è cambiato rispetto ad (a), si riparte;
   - (f) validazione strutturale con `validateArchiveSnapshot({ catalogDir, inventory })`, con i cataloghi di (a) scritti in `<…>/export/<exportId>/catalogs/` (in `dryRun`: una cartella temporanea eliminata subito) e l'inventario provvisorio (la funzione controlla dimensione e hash dei cataloghi e non legge i media). Non valido → si riparte; `archive_invalid` (con `errors`) solo se lo stesso insieme di errori si ripete in due tentativi consecutivi.
   - Al massimo 3 tentativi complessivi, poi `archive_changed`.
4. Impostazioni: `settings/config.json` serializzato; se ci sono segreti la busta viene cifrata **qui** (AAD con `backupId` e hash della configurazione), perché la sua dimensione entra in `zipBytes`.
5. Costruisce le voci nell'ordine: cataloghi (da memoria), media (ordinati per percorso), `settings/config.json`, `settings/secrets.json`, `backup.json`. Calcola `zipBytes` con `backupZipSize` usando `manifestByteLength`.
6. `release()` elimina la cartella dell'export (idempotente, restituisce una promise); va atteso in `finally` da chiunque abbia ottenuto la cattura. In `dryRun` non resta nulla su disco.

**`streamExport(capture, output, { signal, onProgress })`** → `{ manifest, bytes }`. Scrive lo zip con `writeBackupZip`. Ogni media passa in un `Transform` che calcola SHA-256 e conta i byte: a fine file i byte devono coincidere con la dimensione catturata, altrimenti errore `archive_changed` **dentro lo stream** (prima che `yazl` scriva la directory centrale). In modalità `live` in più: `stat` dopo la lettura e confronto con la chiave registrata; prima di scrivere il manifest, nuovo controllo che la manutenzione non sia attiva. L'ultima voce è il manifest con gli hash reali, la cui lunghezza coincide con quella prevista.

**`exportBackupToFile({ dataDir, to, settings, force = false, source, onProgress })`**: controlla che `to` finisca in `.zip`, che la sua cartella esista, che `to` non esista (`target_exists`, salvo `force`) e che non stia dentro `dataDir`; controllo dello spazio (`insufficient_space`); scrive `<to>.<uuid>.part` e rinomina a fine scrittura (`renameWithRetry`); su `archive_changed` ritenta fino a 3 volte; in caso di errore elimina il `.part`. Risolve con il riepilogo della CLI.

**`collectPortableSettings({ setting, includeSecrets })`** → `{ config, secrets, dropped }` tramite `normalizePortableSettings`: legge ogni chiave delle allowlist con `setting(name)`; i valori vuoti si saltano.

**Impostazioni nello zip**: `settings/config.json` con `{ format, version, values }`; se ci sono segreti, `settings/secrets.json` cifrato con AAD `secretsAad({ backupId, configSha256 })`. Se `--secrets` è richiesto ma nessun segreto è configurato: nessuna busta, e un avviso nel riepilogo (`warnings`).

**`runExportDataCli(argv, { stdin, stdout, stderr, env, now })`** → codice d'uscita. Vedi il contratto CLI nel piano principale. Dettagli:

- `--data-dir` (default `env.WARDROBE_DATA_DIR`, poi `<root>/data`), `--root` (default directory corrente), `--source cli|desktop` (default `cli`).
- Impostazioni: `setting = (name) => env[name] || fileEnv[name] || ""` con `fileEnv` da `<root>/.env` (`readEnvFile`); con `WARDROBE_MANAGED_CONFIG` attivo `fileEnv` è vuoto (non si legge alcun `.env`).
- Passphrase: `--passphrase-stdin` legge la prima riga di stdin (senza `\r\n` finali); senza il flag e con stdin TTY, prompt nascosto con conferma; altrimenti `passphrase_required` (uscita 2). Mai da argv, mai dall'ambiente, mai nei log.
- `--progress`: righe JSON su stderr (fasi `scanning`, `writing`), al massimo ogni 250 ms.
- `HELP` del comando, sul modello di `IMPORT_DATA_HELP`.

### `scripts/server.mjs`

Dispatch del sottocomando `export-data` (import dinamico come `r2-export`), riga d'uso nell'header e in `HELP`.

### `package.json`

Script `"export-data": "node --env-file-if-exists=.env scripts/server.mjs export-data"`.

### `scripts/archive-coordinator.mjs`

Terzo parametro facoltativo di `withArchiveWriteLease(dataDir, task, { notify = true } = {})`. Con `notify: false` il rilascio del lease non notifica `onArchiveWritten`. Un test nel file del coordinatore esistente o in quello nuovo copre i due casi.

### Privacy della cartella `.local-backup/`

Questa feature è la prima a crearla: aggiungere `.local-backup` a `PRIVATE_DIRECTORY_COMPONENTS` in `scripts/google-drive-private-path.mjs` (non toccare `hasGoogleDrivePrivatePathComponent`, che è un'asserzione positiva del worker Drive), `**/.local-backup/**` a `server.fs.deny` e a `server.watch.ignored` in `vite.config.mjs`, `.local-backup/` a `.gitignore`. Verificare con un test (o estendendo quello esistente della guardia) che un percorso sotto `.local-backup/` sia trattato come privato.

## Note

- La cattura a hard link non protegge da una **riscrittura sul posto** dello stesso inode (es. `writeFile` diretto sul reference in `setup-api.mjs`): il controllo dei byte per file intercetta il cambio di dimensione; un cambio a parità di dimensione produce comunque un backup coerente con il proprio manifest (l'hash è quello dei byte scritti).
- Su Windows un hard link a un file aperto da un altro processo è ammesso; l'eliminazione della cartella dell'export usa `rm` con `maxRetries`.
- `export-data` può girare mentre il server è acceso (il lease è tra processi): è il caso del control panel desktop.

## Criteri di accettazione

- Fixture di archivio in una directory temporanea (cataloghi validi, media in più radici, reference, più i file esca `.env`, `.google-drive/token.json`, `.cloudflare-r2/sync-state.json`, `jobs/x/job.json`, `imported/.tmp-file`): lo zip contiene solo le voci dell'inventario sotto `data/` più il manifest; estratto con `openBackupZip`, ogni file coincide byte per byte e `validateArchive` sulla cartella estratta è valido.
- `zipBytes` previsto = dimensione reale del file, anche con impostazioni e segreti inclusi.
- Un media cancellato dopo la cattura e prima dello streaming: l'export riesce (modalità `hardlink`). Con il fallback forzato (`link` iniettato che lancia `EXDEV`): un file modificato durante lo streaming → `archive_changed`, nessun file finale, nessun `.part` residuo.
- Archivio non valido (media citato mancante) → uscita 2, `archive_invalid` con `errors`, nessun file scritto.
- Manutenzione attiva (file `maintenance.json` di un pid vivo) → `archive_maintenance`.
- `--secrets` senza passphrase → uscita 2; con passphrase: la busta si decifra con `decryptSecrets`, i valori coincidono, e né stdout né stderr né lo zip (fuori dalla busta) contengono i valori sentinella.
- Il legacy `GEMINI_API_KEY` esce come `GEMINI_API_KEY_PROD`; `OPENAI_API_BASE_URL`, `WARDROBE_DATA_DIR`, `GOOGLE_DRIVE_REDIRECT_URI` presenti nell'ambiente non compaiono nel backup.
- Destinazione esistente → uscita 3; con `--force` viene sostituita in modo atomico.
- Dopo ogni esito `<dataDir>/.local-backup/export/` è vuota. Una cartella `export/<id>/` con `owner.json` di un pid vivo non viene toccata da `cleanStaleExports`; con un pid morto sì.
- `captureExport({ dryRun: true })` restituisce gli stessi `files`, `bytes` e `zipBytes` della cattura reale e non crea link.
- Il lease della cattura non fa scattare i listener di `onArchiveWritten`.
- `node scripts/server.mjs export-data --help` stampa l'aiuto; il bundle del sidecar si costruisce ancora.
- `npm test` e `npm run build` verdi; suite esistenti invariate.

## Test

`test/local-backup-export.test.mjs` (libreria e CLI, con un helper `test/helpers/local-backup-fixture.mjs` che crea l'archivio di prova: lo riuseranno le feature successive).

## Interfacce consegnate alla Feature 03

Consegnato il 2026-12-02 sul branch `feat/local-backup`. Nessuna dipendenza nuova (solo `yazl`/`yauzl` della Feature 01).

### `scripts/local-backup-export.mjs`

Costanti esportate: `LOCAL_BACKUP_DIR = ".local-backup"`, `EXPORT_DIR = "export"`, `OWNER_FILE = "owner.json"`, `CAPTURE_ATTEMPTS = 3`, `EXPORT_ATTEMPTS = 3`, `STALE_EXPORT_MS` (1 h), `SPACE_MARGIN_RATIO = 0.05`, `MIN_SPACE_MARGIN_BYTES` (64 MiB), `EXPORT_DATA_EXIT = { ok: 0, failed: 1, invalid: 2, targetExists: 3 }`, `EXPORT_DATA_HELP`.

- **`await captureExport({ dataDir, settings = null, source = "cli", appVersion = "0.0.0", now = () => new Date(), dryRun = false, link = fs.link })`** → cattura:

  ```js
  {
    exportId, backupId,            // lo stesso randomUUID()
    createdAt,                     // ISO, quello del manifest
    manifestDraft,                 // manifest canonico con PLACEHOLDER_SHA256 per i media (hash reali per cataloghi e impostazioni)
    entries,                       // voci dello zip in ordine: [{ name, size, kind: "catalog" | "media" | "settings" | "manifest", … }]
    files, bytes,                  // file e byte dell'archivio (senza impostazioni né manifest)
    zipBytes,                      // dimensione esatta dello zip finale
    settings,                      // { config: ["KEY"], secrets: ["NAME"] } | null
    warnings,                      // stringhe (inglese): foto storiche non nell'archivio
    mode,                          // "hardlink" | "live" | "dry-run"
    dataDir,                       // percorso assoluto
    release,                       // async, idempotente; in dryRun è già stato chiamato
  }
  ```

  Ordine delle voci: cataloghi (dai byte in memoria, ordine dell'inventario), media (ordine dell'inventario), `settings/config.json`, `settings/secrets.json`, `backup.json`. Le voci `media` hanno `source` (il link in `<dataDir>/.local-backup/export/<id>/files/…`, o il file live) e `key` (`{ size, mtimeMs, ino, ctimeMs }` dello `lstat` dell'enumerazione). `settings` in ingresso: `null` oppure `{ config, secrets, passphrase }`; viene ripassato da `normalizePortableSettings` e qualunque voce scartata → `settings_invalid` con `invalid: [{ key, reason }]`; la passphrase è controllata (`passphrase_required`/`passphrase_weak`) **prima** di toccare l'archivio, e solo se ci sono segreti. `settings/config.json` e `settings/secrets.json` sono JSON indentato (2 spazi) + `\n`. `archiveGeneration` del manifest = il massimo tra `archive-metadata.json` e `browser-state.json` letti in (a) (0 se assenti). `appVersion` non conforme a `^[0-9A-Za-z.+_-]{1,64}$` diventa `"0.0.0"`.

  Passi come da piano: maintenance → `archive_maintenance`; `cleanStaleExports`; cartella `export/<id>/` con `owner.json` (`{ pid, createdAt }`, `wx`) scritto per primo; un solo `withArchiveWriteLease(…, { notify: false })` con (a)–(f), massimo 3 tentativi.

- **`await streamExport(capture, output, { signal, onProgress })`** → `{ manifest, bytes }`. `output` = percorso nuovo o stream scrivibile (come `writeBackupZip`). `onProgress({ files, doneFiles, bytes, doneBytes })` conta le **voci dello zip** (comprese impostazioni e manifest), senza throttling. Gli hash arrivano da `onEntry` di `writeBackupZip` (nessun Transform in più per l'hash); in modalità `live` ogni media passa da un `lstat` prima dell'apertura e dopo la chiusura, confrontato con `key`; prima del manifest, in `live`, si ricontrolla la manutenzione. Errori: `archive_changed` (anche `ENOENT` durante lo stream), `archive_maintenance`, `cancelled`, `target_exists`, `internal_error`.
- **`await exportBackupToFile({ dataDir, to, settings = null, force = false, source = "cli", appVersion, onProgress, now, signal, link, statfs, warnings = [] })`** → riepilogo della CLI `{ ok: true, to, backupId, files, bytes, zipBytes, settings, warnings }` (`warnings` = quelle passate + quelle della cattura). Controlli: `to` termina con `.zip`, la sua cartella esiste, non è dentro `dataDir` (anche per `realpath`), non esiste (`target_exists`) salvo `force` (e allora deve essere un file). Spazio: `statfs(dirname(to))`, richiesto `zipBytes + max(5 %, 64 MiB)` → `insufficient_space` con `requiredBytes`, `availableBytes`. Scrive `<to>.<uuid>.part`; senza `force` la sistemazione è `link(part, to)` + `unlink(part)` (no-clobber atomico; senza hard link sul volume: controllo e `renameWithRetry`), con `force` `renameWithRetry`. Su `archive_changed` (dalla cattura o dallo stream) ripete tutto fino a 3 volte; il `.part` viene sempre eliminato. `onProgress({ phase: "scanning" | "writing", files, doneFiles, bytes, doneBytes })`.
- **`collectPortableSettings({ setting, includeSecrets = false })`** → `{ config, secrets, dropped }` (via `normalizePortableSettings`; valori vuoti saltati; il legacy `GEMINI_API_KEY` si legge solo se `GEMINI_API_KEY_PROD` è vuota, quindi non produce mai `superseded`).
- **`await cleanStaleExports(dataDir, { now })`** → nomi delle cartelle eliminate. Stale = `owner.json` con pid non vivo; oppure pid di **questo** processo ma cattura non più attiva (registro in memoria); oppure `owner.json` mancante/illeggibile e cartella più vecchia di un'ora; una voce che non è una cartella viene eliminata.
- **`toLocalBackupError(error)`**: `ArchiveMaintenanceError` `archive_maintenance` → `archive_maintenance`, `archive_control_invalid` → `recovery_required`; `catalog_busy` → `archive_changed`; tutto il resto → `internal_error` con solo `details.reason` = codice di sistema (`EACCES`…) se presente. Tutte le funzioni pubbliche lanciano solo `LocalBackupError`.
- **`await runExportDataCli(argv, { stdin, stdout, stderr, env, cwd, now, appVersion, link, statfs })`** → codice d'uscita. `--root` risolto rispetto a `cwd` (default `cwd`); `--data-dir` e `WARDROBE_DATA_DIR` risolti rispetto a `root` (come `resolveServerOptions` del server), default `<root>/data`. Impostazioni: `env[name] || fileEnv[name]`, con `fileEnv = {}` se `WARDROBE_MANAGED_CONFIG` è attivo. La passphrase si chiede **solo se** ci sono segreti da esportare: `--passphrase-stdin` = prima riga di stdin (senza `\r`, al massimo 16 KiB; stdin non viene letto oltre); senza il flag e con stdin TTY, prompt nascosto su stderr con conferma (diversa → `invalid_request` con `reason: "passphrase_mismatch"`); altrimenti `passphrase_required`. Avvisi nel riepilogo: chiavi scartate (`Setting KEY was not exported (reason)`), `--secrets` senza segreti configurati, `--settings` senza impostazioni. `--progress`: righe `{"progress":{phase,files,doneFiles,bytes,doneBytes}}` su stderr, al massimo ogni 250 ms (subito a ogni cambio di fase) e l'ultimo stato ripetuto almeno ogni 5 s. Errori: una riga `{"error":{…details, code, message, retryable}}` su stderr (`localBackupErrorPayload`); gli errori d'uso sono `invalid_request` con `reason` (`unknown_option`, `unexpected_argument`, `invalid_option_value`, `invalid_arguments`, `missing_to`, `invalid_source`, `destination_not_zip`, `destination_folder_missing`, `destination_inside_data_dir`, `destination_not_a_file`) e `help`; il messaggio di `parseArgs` non viene mai stampato (potrebbe citare un valore digitato per errore in argv).

### Altri file

- `scripts/server.mjs`: `export-data` con import dinamico, `appVersion: readVersion()` (nel bundle è `WARDROBE_VERSION`); righe nell'header e in `HELP`.
- `package.json`: script `"export-data": "node --env-file-if-exists=.env scripts/server.mjs export-data"`.
- `scripts/archive-coordinator.mjs`: `withArchiveWriteLease(dataDir, task, { notify = true } = {})`; un lease ereditato esegue il task senza notificare (comportamento invariato).
- `.local-backup` in `PRIVATE_DIRECTORY_COMPONENTS` (`hasPrivateControlPathComponent`; `hasGoogleDrivePrivatePathComponent` invariata), `**/.local-backup/**` in `server.fs.deny` e `server.watch.ignored` di `vite.config.mjs`, `.local-backup/` in `.gitignore`.

### Helper di test: `test/helpers/local-backup-fixture.mjs`

- `tempDir(t, prefix?)`, `sha256(bytes)`, `textSink()` (Writable con `.text()`).
- `await seedBackupArchive(dataDir, { generation = 3, decoys = true, decoySecret })` → `{ media: { path: Buffer }, catalogs, originalPath }`: tutti i cataloghi validi; media in `imported/` (anche sottocartella e un file da 0 byte), `outfit-images/`, `inspo-assets/`, `originals/<sha>.png` (via `sourceOriginal.path`), le due reference canoniche, un'immagine non citata. `DECOY_PATHS`: `.env` (con `decoySecret`), `.google-drive/token.json`, `.cloudflare-r2/sync-state.json`, `.local-backup/import/decoy.png`, `jobs/x/job.json`, `jobs/x/photo.png`, `imported/.tmp-file`, `imported/upload.tmp`, `imported/.hidden.png`, `notes.txt`.
- `sentinelSettings()` → `{ config, secrets, passphrase }` con valori sentinella validi (le chiavi R2 rispettano i validatori).
- `await readBackupEntries(file)` → `Map<name, Buffer>` in ordine di directory centrale; `await extractBackupData(file, directory)` estrae solo `data/…` (cartella che `import-data` accetta).

### Test

`test/local-backup-export.test.mjs` (19 test): roundtrip con file esca e `validateArchive` sull'estratto; `zipBytes` esatto con impostazioni e segreti, decifratura, sentinelle assenti dallo zip; cancellazione e sostituzione dopo una cattura `hardlink`; fallback `live` (`EXDEV` iniettato) valido e `archive_changed` con modifica durante lo stream, anche via `exportBackupToFile` (3 tentativi, nessun file né `.part`); `archive_invalid` (uscita 2); `backup_unportable_path` (nome NFD); `archive_maintenance` (uscita 1); `recovery_required`; CLI `--secrets` (`passphrase_required`, `passphrase_weak`, `--passphrase-stdin`, `GEMINI_API_KEY` → `GEMINI_API_KEY_PROD`, `*_API_BASE_URL`/`WARDROBE_DATA_DIR`/`GOOGLE_DRIVE_REDIRECT_URI` assenti, nessuna sentinella su stdout/stderr/`console.*`, righe `--progress`); modalità managed senza `.env`; `target_exists` (uscita 3) e `--force`; errori d'uso senza eco di argv; `insufficient_space`; `cleanStaleExports`; `dryRun` uguale alla cattura reale senza link; `notify: false` (coordinatore e cattura); `collectPortableSettings`; guardia dei percorsi privati, Vite e `.gitignore`; dispatch da `server.mjs`.

### Divergenze dal piano

- **Archivio senza `library.json`** → `archive_invalid` (come `import-data`, che lo rifiuterebbe); una `dataDir` inesistente → `archive_invalid`. Il piano non lo diceva: senza, si esporterebbe un backup non importabile.
- **Fallback `live`**: dopo il primo link fallito la cattura ricomincia dal punto (a) in modalità `live` (senza consumare un tentativo), perché creare e rimuovere i link ha cambiato il `ctime` dei file già collegati e le chiavi `stat` registrate non sarebbero più valide.
- **Verifica del link**: dopo ogni `link` si confrontano `size` e `ino` del link con l'enumerazione; diversi → l'archivio è cambiato, si riparte.
- **Gli errori strutturali di `buildArchiveInventory`** (es. un file sparito tra `readdir` e `lstat`, che diventa "Unsupported archive entry") contano come problemi da ritentare, non come errori immediati; gli errori di sistema diversi da `ENOENT` escono subito come `internal_error`.
- **Catalogo in uso (`catalog_busy`)** → `archive_changed` (ritentabile); `archive_control_invalid` → `recovery_required`.
- **Cartella temporanea del `dryRun`**: la validazione scrive i cataloghi nella stessa `export/<id>/catalogs/` (con `owner.json`), eliminata prima che la funzione risolva, invece che in una cartella temporanea di sistema: i cataloghi restano nella cartella privata dei dati. Restano solo le cartelle vuote `.local-backup/export/`.
- **Hash in streaming**: si usa `onEntry` di `writeBackupZip` (che già conta byte e calcola SHA-256 per voce) invece di un secondo `Transform`; il controllo della dimensione "dentro lo stream" è quello di `writeBackupZip` (`archive_changed` prima della directory centrale).
- **Firme estese** (parametri in più, tutti facoltativi): `captureExport({ link })`, `exportBackupToFile({ now, signal, link, statfs, warnings })`, `runExportDataCli(argv, { cwd, appVersion, link, statfs })`, `cleanStaleExports(dataDir, { now })`; esportati in più `toLocalBackupError` e le costanti elencate sopra.
- **Uscita in caso di errore d'uso**: una riga JSON su stderr (contratto del piano) invece del testo libero + aiuto di `import-data`.

### Verifiche eseguite

- `node --test test/local-backup-export.test.mjs`: 19/19.
- `cd desktop && npm run bundle-server`: `server.cjs` da 2.539.676 a **2.702.884 byte**, external invariati (`@huggingface/transformers`, `ipx`, `sharp`); `node desktop/src-tauri/resources/server/server.cjs export-data --to … --data-dir … --progress` su una fixture: uscita 0, zip valido.
- `npm run build`: ok. `git diff --check`: ok.
- `npm test` alla radice (`node --test test/*.test.mjs`) **non termina** su questa macchina Windows: `test/google-drive-feature02.test.mjs` completa tutti i suoi test ma il processo non esce (handle rimasto aperto). È preesistente: un'esecuzione di `npm test` sul codice base, avviata dall'agente della Feature 01 alle 09:24, era ancora bloccata sullo stesso file 8 ore dopo. La suite è stata quindi eseguita con `node --test --test-force-exit test/*.test.mjs`: **672 test, 663 pass, 8 fail, 1 skip**. Gli 8 falliti sono preesistenti e legati a Windows: `archive-store.test.mjs` ×2 (`EBUSY` in `drape portrait…`, `agent source capture…`), `bulk-import-archive-acceptance.test.mjs` ×2 (`--import` con un percorso `C:\`), `google-drive-feature02.test.mjs` ×3 (permessi 438 ≠ 448 e `EPERM` sul rename di `connection.json`: i sottotest falliti cambiano tra un'esecuzione e l'altra), `google-drive-feature04.test.mjs` ×1 (`drains a separate CLI process lease…`: fallisce anche con `archive-coordinator.mjs` di HEAD, e l'asserzione che fallisce cambia da un'esecuzione all'altra, quindi dipende dai tempi). Tutti i test nuovi passano; nessuna asserzione esistente è stata modificata.
- `npm test` in `desktop/` e `cargo test`: non eseguiti, la feature non tocca `desktop/`.
