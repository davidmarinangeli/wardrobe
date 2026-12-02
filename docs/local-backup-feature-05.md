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

_Da compilare a fine implementazione: forma effettiva di `status`, punti di estensione del plugin e del controller per l'import, helper di test._
