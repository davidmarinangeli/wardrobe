# Feature 05 Backup locale — Export HTTP, scheda web, documentazione

Parte del piano [`local-backup-implementation.md`](local-backup-implementation.md). Presuppone le feature [01](local-backup-feature-01.md)–[03](local-backup-feature-03.md) (non la 04): leggere le loro sezioni "Interfacce consegnate". Consegna il plugin HTTP con il solo **export**, la scheda Settings › Local backup e la documentazione utente. L'import dal web è la [Feature 06](local-backup-feature-06.md): qui la scheda spiega come importare con la CLI.

Leggere prima: `scripts/archive-coordinator.mjs` (admission, `isR2AdmissionExempt`, `createArchiveRequestHandler`), `scripts/cloudflare-r2-archive-api.mjs` e `cloudflare-r2-settings-api.mjs` (stile dei plugin e delle buste d'errore), `scripts/server.mjs` (`close()`, `requestsIdle`), `scripts/api-plugins.mjs`, `scripts/google-drive-api.mjs` (guardia dei file privati), `src/settings-modal.jsx`, `src/cloudflare-r2-storage.js(x)` (controller + viste), `test/standalone-server.test.mjs`, `test/cloudflare-r2-admission.test.mjs`, `test/cloudflare-r2-shutdown.test.mjs`.

## Backend

### Admission generica (`scripts/archive-coordinator.mjs`)

- Nuovo `isAdmissionExempt(method, pathname)`: vero per ciò che oggi è esente (`isR2AdmissionExempt`) **e** per ogni percorso `/api/local-backup/…`. `createArchiveAdmissionMiddleware` e `createArchiveRequestHandler` usano la funzione nuova. `isR2AdmissionExempt` e `isR2ArchiveRoute` restano esportate e invariate (le usano test e plugin esistenti).
- Motivo: le rotte di backup locale prendono da sé un lease breve (cattura) o, dalla Feature 06, la manutenzione; un lease lungo quanto un download bloccherebbe ogni ripristino (`withArchiveMaintenance` attende i lease con `waitMs` infinito per default).

### `shutdownSignal` (`scripts/server.mjs`)

- `startServer` crea un `AbortController`; `previewServer.shutdownSignal = controller.signal`; `close()` chiama `controller.abort()` subito dopo `shuttingDown = true`, **prima** di `await requestsIdle()`. Il campo è esposto anche nell'handle restituito.
- Sotto Vite (`configureServer`) il campo non esiste, e l'evento `"close"` di `httpServer` scatta solo quando tutte le connessioni sono finite (quindi mai durante un download): il plugin avvolge `server.close` (come fa `cloudflareR2ArchiveApi.install`, con un `WeakSet` per non avvolgerlo due volte) e abortisce da lì i propri trasferimenti.
- In entrambi i casi il wrapper di `close` del plugin **attende** il `release()` dell'export in corso prima di proseguire: la cartella dei link deve essere già eliminata quando `close()` si risolve.
- Il segnale chiude solo trasferimenti. Nessun altro plugin cambia comportamento.

### Privacy di `.local-backup/`

Già fatta dalla Feature 02 (guardia dei percorsi privati, `vite.config.mjs`, `.gitignore`). Qui si aggiunge solo il test end-to-end: una richiesta HTTP a un percorso sotto `.local-backup/` non restituisce mai un file.

### nuovo `scripts/local-backup-api.mjs`

`localBackupApi({ env, onEnvSaved, sync })` (`onEnvSaved` e `sync` servono alla Feature 06: accettarli e ignorarli). Stile di `cloudflareR2ArchiveApi`: `configResolved` risolve `dataDir`, `configureServer`/`configurePreviewServer` montano l'handler (non avvolto da `createArchiveRequestHandler`: le rotte sono esenti). Registrato in `api-plugins.mjs` dopo `r2Archive`.

| Rotta | Comportamento |
| --- | --- |
| `GET /api/local-backup/status` | `{ managed, archive: { files, bytes } \| null, export: { running }, import: null, maintenance: { active } }`. `archive` viene da un'enumerazione con soli `stat` (lo stesso `hashCache` finto della cattura, senza lease), in cache per 10 s; `null` se l'enumerazione fallisce. Risponde anche in manutenzione. |
| `POST /api/local-backup/export/check` | Corpo `{ settings: boolean }`. Esegue `captureExport({ dryRun: true })`: `{ ok: true, files, bytes, zipBytes, settings: { config: ["KEY"] } \| null }` oppure l'errore. |
| `GET /api/local-backup/export/download?settings=0\|1` | Se l'header `Sec-Fetch-Site` è presente e vale `cross-site` → `403 cross_origin_request`. Poi `captureExport` (errore → busta JSON con lo status della tabella dei codici, prima di qualunque header di download), poi header (`Content-Type: application/zip`, `Content-Disposition: attachment; filename="wardrobe-backup-….zip"`, `Content-Length: zipBytes`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`) e `streamExport` sulla risposta. Errore durante lo stream, `shutdownSignal` abortito o client che chiude → `res.destroy()` (download troncato = fallito per il browser) e `release()` in `finally`. `HEAD` → 405. |

- Impostazioni: `collectPortableSettings({ setting, includeSecrets: false })` — **mai** segreti via HTTP, nemmeno se il client li chiede (un parametro `secrets` nella richiesta → `400 invalid_request`). Un test con chiavi sentinella nell'ambiente legge l'intero zip scaricato e verifica che non compaiano.
- Un export alla volta per processo: un secondo `check` o `download` mentre uno è in corso → `409 export_running`.
- `WARDROBE_MANAGED_CONFIG` attivo: `status` risponde con `managed: true`; le altre rotte `409 managed_by_desktop`.
- `source: "web"` nel manifest; versione dell'app letta come fa `server.mjs` (`readVersion`): se serve, estrarla in un helper condiviso invece di duplicarla.
- Rotte di import della Feature 06 non ancora presenti: `404`.

## Web UI

- `src/settings-modal.jsx`: terza scheda `{ id: "local", label: "Local backup" }`; pannello `id="settings-panel-local"`, `lang="it"`, montato solo mentre è mostrato.
- nuovo `src/local-backup.js` (controller senza React, sul modello di `cloudflare-r2-storage.js`: stato, `refresh()`, `checkExport({ settings })`, `downloadUrl({ settings })`), nuovo `src/local-backup.jsx` (viste), `src/local-backup.css`.
- **Card "Esporta un backup"**: riepilogo ("3.120 file · 2,1 GB", numeri in `it-IT`, MB decimali come `formatArchiveBytes`), casella "Includi le impostazioni (provider, modelli, destinazioni cloud)", nota fissa: "Le chiavi API e i token non vengono mai scaricati dal browser. Per includerli usa `npm run export-data -- --to <file.zip> --secrets` oppure l'app desktop." Pulsante "Scarica backup": chiama `export/check`; se va bene avvia il download con un `<a href download>` creato al volo (il progresso è quello del browser); se fallisce mostra il messaggio e, per `archive_invalid`, l'elenco degli errori.
- **Card "Ripristina da un backup"** (in questa feature solo informativa): spiega che l'import sostituisce tutto l'archivio e mostra i comandi (`npm run start` fermo, poi `node scripts/server.mjs import-data --from <file.zip> --to data --replace`), con rimando a `docs/local-backup-operations.md`. La Feature 06 la sostituisce con il flusso interattivo: tenere il componente separato.
- **Modalità managed** (`status.managed`): al posto delle due card, un testo che rimanda all'app desktop (icona di Wardrobe › Settings… › Storage), come fa il pannello Drive.
- Durante la manutenzione dell'archivio il pulsante è disabilitato con la spiegazione.
- Accessibilità come le schede esistenti (`role="tabpanel"`, focus, `aria-live` per gli esiti).

## Documentazione

- nuovo `docs/local-backup-operations.md` (in inglese come gli altri `*-operations.md`; verificare la lingua di `docs/cloudflare-r2-operations.md` e seguirla): cosa contiene un backup e cosa no, export da web/CLI/desktop, passphrase (nessun recupero), import da CLI e desktop, cosa fare dopo un import (ricollegare Drive, riattivare R2, modalità AI contenuta nel backup), spazio su disco, codici d'uscita della CLI, struttura dello zip e import manuale della cartella `data/`.
- `AGENTS.md`: scheda Settings (ora tre schede), paragrafo sui sottocomandi `export-data`, `import-data --from <zip>`, `backup-inspect`, rimando al documento operativo.
- `README.md`: una voce breve nella sezione delle funzionalità/archivio.

## Criteri di accettazione

- Test del plugin su un server reale in una directory temporanea (`startServer` con `dist` finta, come `test/standalone-server.test.mjs`): `status`; `check`; download completo → lo zip ricevuto si importa con `importDataFolder` in una directory vuota e l'inventario coincide; `Content-Length` = byte ricevuti; richiesta cross-origin a `check` → 403; `secrets=1` → 400; managed → 409; archivio non valido → busta `archive_invalid` con status 409 e nessun header di download.
- Admission: durante un download rallentato (stream di risposta in pausa) `withArchiveMaintenance(dataDir, …, { waitMs: 2000 })` riesce → nessun lease trattenuto. Le suite `cloudflare-r2-admission` e Drive passano invariate.
- Shutdown: `server.close()` durante un download in pausa si risolve in meno di 2 s e, a promise risolta, la cartella `.local-backup/export/` è vuota.
- Un `GET /.local-backup/…` e un file sotto `.local-backup/` non sono mai serviti (stessa guardia di `.cloudflare-r2/`).
- `test/standalone-server.test.mjs`: il conteggio dei plugin passa da 17 a 18 (eccezione prevista dal piano principale) e si aggiunge l'asserzione che `wardrobe-local-backup-api` segua `wardrobe-cloudflare-r2-archive-api`.
- Download con `Sec-Fetch-Site: cross-site` → 403; senza l'header o con `same-origin`/`none` → 200.
- UI: test del controller (`test/local-backup-client.test.mjs`, fetch finto) per `check` riuscito/fallito, managed, manutenzione. `npm run build` verde.
- `npm test` verde; `cd desktop && npm run bundle-server` riesce.

## Interfacce consegnate alla Feature 06

Consegnato il 2026-12-02 sul branch `feat/local-backup`. Nessuna dipendenza nuova.

### `scripts/archive-coordinator.mjs`

- `isLocalBackupRoute(pathname)` → vero per `/api/local-backup` e `/api/local-backup/…` (qualunque metodo).
- `isAdmissionExempt(method, pathname)` = `isR2AdmissionExempt(method, pathname) || isLocalBackupRoute(pathname)`. Usata da `createArchiveAdmissionMiddleware` e da `createArchiveRequestHandler` (che continua a tracciare la richiesta se c'è già un lease attivo). `isR2AdmissionExempt` e `isR2ArchiveRoute` invariate ed esportate. La Feature 06 non deve toccare nulla qui: anche `import/*` è già esente.
- Nota: senza l'esenzione anche in `createArchiveRequestHandler`, i plugin montati prima (R2 settings, import, outfits…) aprivano un lease per ogni richiesta `/api/local-backup/*` e il resto della catena (cattura compresa) girava nel contesto `AsyncLocalStorage` di quel lease, già rilasciato: la cattura avrebbe "ereditato" un lease inesistente.

### `scripts/server.mjs`

- `startServer` crea un `AbortController`; `previewServer.shutdownSignal` e il campo `shutdownSignal` dell'handle restituito sono lo stesso `AbortSignal`. `close()` lo abortisce subito dopo `shuttingDown = true`, prima di `requestsIdle()`.
- `readVersion` è ora `readAppVersion` del nuovo `scripts/app-version.mjs` (`readAppVersion(root)`: `WARDROBE_VERSION` del bundle, poi `package.json` del repo, poi quello di `root`, poi `"0.0.0"`), condiviso con il plugin.

### `scripts/local-backup-api.mjs`

`localBackupApi({ env, onEnvSaved, sync, appVersion?, statusCacheMs?, link? })` → plugin `wardrobe-local-backup-api` (`apply: "serve"`), registrato in `api-plugins.mjs` subito dopo `r2Archive`. `onEnvSaved` e `sync` sono accettati e ignorati; `api-plugins.mjs` passa già `sync: { r2Worker: () => r2Archive.getWorker(), r2Manager: () => r2Archive.getManager(), driveWorker: () => drive.getSyncWorker?.() || null }` (la forma della Feature 06). Esporta anche `localBackupErrorBody(error)`.

- `configResolved`: `dataDir` = `WARDROBE_DATA_DIR` o `<root>/data`; versione; guardia `createPrivateFileGuard({ privateDir: <dataDir>/.local-backup, publicDir, buildDir })`.
- `install` (dev e preview): monta la guardia e l'handler **non** avvolto da `createArchiveRequestHandler`; se `server.shutdownSignal` esiste, il suo abort ferma i trasferimenti; avvolge `server.close` (un `WeakSet` per server) con: abort dei trasferimenti → attesa che l'export in corso abbia fatto `release()` → `close` originale; `httpServer "close"` come segnale in più.
- Stato interno: `running` = un solo export per processo (`check` o `download`), con `done`; `isExportRunning()` esposto sul plugin (per la Feature 06). Dopo un abort di shutdown un nuovo export nasce già abortito.

| Rotta | Risposta |
| --- | --- |
| `GET /api/local-backup/status` | `{ managed, archive: { files, bytes } \| null, export: { running }, import: null, maintenance: { active, error: string \| null } }`. `archive` da `buildArchiveInventory` con un `hashCache` finto (solo `lstat`, nessun lease), in cache 10 s (azzerata alla fine di ogni export); `null` se l'enumerazione fallisce. Risponde anche in manutenzione e in modalità managed. La Feature 06 riempie `import`. |
| `POST /api/local-backup/export/check` | Corpo JSON oggetto (vuoto ammesso, ≤ 4 KiB) con al più `settings: boolean`; qualunque altra chiave (es. `secrets`) → `400 invalid_request`. Same-origin (`isSameOriginRequest` o `isForwardedSameOriginRequest`) → altrimenti `403 cross_origin_request`. `captureExport({ dryRun: true, source: "web" })` → `{ ok: true, files, bytes, zipBytes, settings: { config: ["KEY"], dropped: [{ key, reason }] } \| null, warnings: [string] }`. |
| `GET /api/local-backup/export/download?settings=0\|1` | Parametri diversi da un solo `settings` con valore `0`/`1` (es. `secrets`) → `400`. `Sec-Fetch-Site` presente e diverso da `same-origin`/`none` → `403 cross_origin_request`. Cattura (errore → busta JSON, nessun header di download), poi `200` con `Content-Type: application/zip`, `Content-Disposition: attachment; filename="wardrobe-backup-YYYYMMDD-HHmmss.zip"` (ora locale del server, da `createdAt`), `Content-Length` = `zipBytes`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, e `streamExport` sulla risposta. Errore durante lo stream, client che chiude (`res "close"`) o shutdown → `res.destroy()`; `release()` sempre in `finally`. |
| `import/upload`, `import/confirm`, `import/cancel`, altro | `404 not_found` |

- Ordine dei controlli: rotta (404) → metodo (405, con `Allow`; `HEAD` del download compreso) → managed (`409 managed_by_desktop`, tranne `status`) → origine → corpo/parametri → `export_running` (409).
- Busta d'errore: `{ error: { code, message, retryable } }` + i soli dettagli `errors`, `paths`, `invalid`, `requiredBytes`, `availableBytes` (mai `reason`, mai `cause`). Gli errori interni sono loggati come `[local-backup] request failed: <codice di sistema o nome>`.
- Impostazioni: `collectPortableSettings({ setting, includeSecrets: false })` con `setting = env[name] || process.env[name]`; i valori scartati finiscono in `settings.dropped` del `check` (nomi e motivi, mai valori).
- Nota di temporizzazione: il client riceve la fine dello zip **prima** che il `finally` del server abbia rimosso la cartella dei link; per qualche millisecondo `status.export.running` resta `true` e un nuovo `check` risponde `409 export_running`. I test aspettano `running: false` (helper `waitIdle`).

### Web UI

- `src/settings-modal.jsx`: terza scheda `{ id: "local", label: "Local backup" }`, pannello `id="settings-panel-local"` con `role="tabpanel"`, `lang="it"`, montato solo mentre `tab === "local"`. `src/App.jsx`: solo il commento sui valori di `settingsTab`. Nessuna scorciatoia nuova verso la scheda.
- `src/local-backup.js` (controller): esporta `STATUS_ROUTE`, `CHECK_ROUTE`, `DOWNLOAD_ROUTE`, `LOCAL_BACKUP_ERROR_COPY`, `LOCAL_BACKUP_STATUS_ERROR`, `presentLocalBackupError(error)` → `{ code, message, retryable, problems (≤ 20, da errors e paths "percorso (motivo)"), moreProblems }`, `formatBackupBytes`, `formatArchiveSummary({ files, bytes })` ("3.120 file · 2,1 GB"), `localBackupDownloadUrl({ settings })`, `createLocalBackupController({ request, startDownload, setTimeoutFn, clearTimeoutFn, pollIntervalMs = 15 s, fastPollMs = 2 s })`. Snapshot `{ status, statusError, busy: null | "export", exported: { files, bytes, zipBytes, settings } | null, exportError }`; metodi `start`, `stop`, `refresh`, `checkExport({ settings })`, `exportBackup({ settings })` (check → `startDownload(url)`, di default un `<a href download>` creato al volo), `downloadUrl`, `clearMessages`, `getSnapshot`, `subscribe`. Polling veloce durante manutenzione o export in corso. `status.import` passa così com'è (punto di estensione della Feature 06).
- `src/local-backup.jsx`: `useLocalBackup()`, `LocalBackupSettings` (managed → solo il testo che rimanda a Settings… › Storage del control panel), card "Esporta un backup" (componente interno), `LocalBackupRestoreInfo` (card "Ripristina da un backup", **separata ed esportata**: la Feature 06 la sostituisce). `src/local-backup.css`; riusa le classi `drive-*`.

### Documentazione

`docs/local-backup-operations.md` (inglese, come `cloudflare-r2-operations.md`), `AGENTS.md` (Settings con tre schede, paragrafo sui sottocomandi), `README.md` (paragrafo dopo quello del Cloud backup). La sezione "From the web UI" del documento operativo dice che l'import web non c'è ancora: la Feature 06 la aggiorna, insieme alla card e ad AGENTS.

### Test

- `test/local-backup-api.test.mjs` (10): esenzioni dell'admission; status/check/download con roundtrip `importDataFolder` in una cartella vuota (inventario uguale come mappa), `Content-Length` = byte ricevuti = `zipBytes` del check, manifest `source: "web"` e versione del `package.json`; `settings=1` con sentinelle nell'ambiente (configurazione presente, `settings/secrets.json` assente, nessuna sentinella nello zip, nelle risposte e in `console.*`, nemmeno il `.env` esca della fixture); corpi e query con `secrets` → 400; cross-origin/no-origin → 403, proxy same-origin → 200; `Sec-Fetch-Site` `cross-site`/`same-site` → 403, assente/`same-origin`/`none` → 200; 405 e 404 (rotte di import); managed → 409; `archive_invalid` → 409 con `errors`, senza `reason` né `Content-Disposition`; download in pausa (file da 48 MiB) → `withArchiveMaintenance(…, { waitMs: 2000 })` riesce mentre `status.export.running` è vero, `export_running` per un secondo export, poi lo zip completo si importa; `close()` durante un download in pausa < 2 s con `.local-backup/export/` vuota e `shutdownSignal.aborted`; client che chiude → export rilasciato; `.local-backup/` mai servita (server reale con la cartella sotto `dist/`, e guardia del plugin con i dati sotto `public/`).
- `test/local-backup-client.test.mjs` (8): formattazione, check riuscito (download con `settings=1`, corpo `{ settings: true }`), check fallito (`archive_invalid` con 25 problemi → 20 + 5, `paths`, codice sconosciuto), server irraggiungibile, managed, manutenzione (polling veloce, poi sblocco), lettura dello stato fallita, risposta dopo `stop()` ignorata.
- `test/standalone-server.test.mjs`: conteggio dei plugin 17 → 18 e asserzione `wardrobe-local-backup-api` subito dopo `wardrobe-cloudflare-r2-archive-api` (eccezione prevista dal piano). Nessun'altra asserzione esistente modificata.
- Helper riusabili per la Feature 06 (dentro il file di test): `makeRoot(t, { big, decoys })`, `pausedDownload(server)`, `waitIdle(server)`, `exportFolderEntries(dataDir)`, `withConsoleCapture(task)`.

### Divergenze dal piano

- **`Sec-Fetch-Site: same-site` è rifiutato** come `cross-site`: una pagina su un'altra porta dello stesso host è same-site e potrebbe avviare stream da decine di GB. Restano ammessi assente, `same-origin` e `none` (i casi del criterio di accettazione).
- `check` restituisce in più `warnings` (le stringhe inglesi della cattura) e `settings.dropped`; `status.maintenance` ha anche `error` (come lo stato R2). Il download rifiuta qualunque parametro diverso da `settings`, non solo `secrets`.
- Helper condiviso `scripts/app-version.mjs` (il piano lo suggeriva "se serve").
- `isLocalBackupRoute` esportata in più.

### Verifiche eseguite

- `node --test --test-force-exit test/local-backup-api.test.mjs test/local-backup-client.test.mjs test/standalone-server.test.mjs test/cloudflare-r2-admission.test.mjs test/cloudflare-r2-shutdown.test.mjs`: tutti verdi (1 skip preesistente, SIGTERM su Windows).
- `npm test` (terminato da solo): **713 test, 705 pass, 7 fail, 1 skip**. Sei falliti sono quelli preesistenti e legati a Windows già annotati dalle feature 01–04 (`archive-store.test.mjs` ×2, `bulk-import-archive-acceptance.test.mjs` ×2, `google-drive-feature02.test.mjs` ×1, `google-drive-feature04.test.mjs` › `drains a separate CLI process lease…`). Il settimo, `google-drive-feature04.test.mjs` › `starts all archive writer plugins with malformed local data…` (`remote_unavailable`), non monta il plugin nuovo, passa 3 volte su 3 da solo e nell'esecuzione dell'intero file da solo (37/38, unico fallito quello preesistente): dipende dal carico.
- `npm run build`: ok. `git diff --check`: ok.
- `cd desktop && npm run bundle-server`: `server.cjs` da 2.750.389 a **2.763.633 byte**, external invariati; il bundle avviato su una fixture risponde a `status` e scarica uno zip con `Content-Length` esatto.
- Non eseguiti: `npm test` in `desktop/` e `cargo test` (la feature non tocca `desktop/`, solo il bundle rigenerato, che non è versionato); nessuna verifica visiva nel browser (render statico di `LocalBackupSettings` con `react-dom/server` riuscito).
