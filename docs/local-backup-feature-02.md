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

_Da compilare a fine implementazione: firme effettive, forma della cattura, helper di test, divergenze dal piano._
