# Feature 04 R2 — Attivazione, ripristino e coesistenza con Google Drive

Parte del piano [`cloudflare-r2-implementation.md`](cloudflare-r2-implementation.md). Aggiunge le decisioni d'archivio esplicite, il ripristino completo e riprendibile da R2, l'attivazione automatica dopo il ripristino, la risoluzione dei conflitti tra installazioni e la regola "R2 sostituisce la sync Drive". La UI è della Feature 05.

## Rotte (tutte POST same-origin o proxied, corpo JSON oggetto; esenti dall'admission per la Feature 01)

| Rotta | Comportamento |
| --- | --- |
| `/api/cloudflare-r2/archive/activation/preview` | Mette in pausa e svuota il worker R2, legge `wardrobe-r2.json`, `head.json` e il manifest, calcola l'inventario locale e la sua emptiness semantica. Risponde `{ actionToken, operation: "activation", decision, choices, expiresInMs, local: { valid, populated, files, bytes }, remote: { valid, exists, populated, files, bytes, publishedAt, writerLabel, writerIsThisInstallation, error } }`. |
| `/api/cloudflare-r2/archive/activation/choice` `{ actionToken, choice }` | `use-local` / `initialize` / `equivalent` → attiva (completa subito, gli upload proseguono in background). `use-r2` → avvia il ripristino e poi attiva, risponde `202 { status: "running", operationId }`. `cancel` → riprende la modalità precedente. |
| `/api/cloudflare-r2/archive/restore/preview` | Ripristino manuale: `use-r2` / `cancel` solo con un archivio remoto valido e popolato. |
| `/api/cloudflare-r2/archive/restore/confirm` `{ actionToken, choice }` | Avvia il ripristino manuale. Alla fine la sync R2 viene **attivata** (requisito: "al termine del ripristino la sincronizzazione si attiva automaticamente"), a differenza di Drive, dove il ripristino manuale conserva la modalità. |
| `/api/cloudflare-r2/archive/restore/resume` · `/restore/abandon` | Riprende o abbandona un ripristino interrotto prima dello swap (vedi sotto). |
| `/api/cloudflare-r2/archive/disable` | Svuota e disattiva il worker, mantenendo entrambe le copie. |

Matrice delle decisioni: quella di `createGoogleDriveArchiveManager` (`archive-restore.mjs`), rinominando `drive_to_empty` in `r2_to_empty` e `use-drive` in `use-r2`. Un conflitto tra installazioni (stato `conflict` della Feature 03) non ha una rotta propria: la UI apre `activation/preview`, che restituisce `different` (o `equivalent`) con l'etichetta del writer remoto. `use-local` sovrascrive R2, `use-r2` ripristina. Il token è monouso, dura 10 minuti, ne esistono al massimo 24 ed è legato a `targetFingerprint`, all'ETag del puntatore, a `manifestSha256` e all'impronta locale: se uno di questi cambia, la richiesta riceve `409 sync_conflict` e serve una nuova anteprima.

Errori remoti (403, rete, layout non valido, `encryption` non nullo) → `decision: "unavailable"` con codice curato, mai `empty`.

## File

- **nuovo `scripts/cloudflare-r2-archive.mjs`**: `createR2ArchiveManager({ dataDir, worker, clientFactory, getConfig, drive, now })` con `preview(kind)`, `choose({ actionToken, choice, operation })`, `resume()`, `abandon()`, `status()`. Usa `runArchiveSwap` della Feature 01 con `controlDir = .cloudflare-r2/restore`.
- **`scripts/cloudflare-r2-archive-api.mjs`**: rotte sopra. `status()` compone `restore`, `maintenance` e `archiveGeneration` nella busta. Registra la recovery R2 con `registerArchiveRecovery(dataDir, "cloudflare-r2", …)` nel `configResolved`, **prima** di ogni scrittore, come fa il plugin Drive.
- **nuovo `scripts/cloudflare-r2-recovery.mjs`**: `recoverR2Restore({ dataDir, worker })`, l'implementazione reale dello stub della Feature 01.
- **`scripts/google-drive-api.mjs` / `scripts/archive-restore.mjs`** (unici cambiamenti lato Drive):
  - guardia di ritiro: `activation/preview` e `activation/choice` Drive rispondono `409 { code: "drive_sync_retired" }` se il worker Drive **non** è già abilitato. Una sync Drive abilitata continua e può ancora essere disattivata. `restore/preview` e `restore/confirm` Drive restano invariati;
  - nessun endpoint rimosso. `safeError` e `SAFE_ERRORS` del client Drive guadagnano il codice e il messaggio "La sincronizzazione con Google Drive è stata sostituita da Cloudflare R2. Puoi ancora ripristinare da Google Drive."
- **`scripts/api-plugins.mjs`**: crea l'istanza di `googleDriveApi` una volta sola e la passa a `cloudflareR2ArchiveApi({ env, drivePlugin })`, che usa solo `getSyncWorker()` e solo per `getSafeStatus()` e `disable()`.
- **`scripts/server.mjs` + nuovo `scripts/cloudflare-r2-export.mjs`**: sottocomando `node scripts/server.mjs r2-export --to <dir>`. Legge la configurazione da env/`.env`, scarica lo snapshot corrente in una cartella dati portabile verificata (stesso staging di `import-data`) e la stampa come JSON. Rifiuta una destinazione esistente e non vuota. Uscita: 0 ok, 1 errore, 2 uso/configurazione, 3 destinazione popolata. Serve a chi vuole una copia a mano del bucket (per esempio per importarla con `import-data`).

## Flusso di ripristino

1. **Autorizzazione.** Alla conferma, il manager scrive `restore/intent.json` `{ transactionId, targetFingerprint, headEtag, snapshotId, manifestSha256, localFingerprint, activateAfter: true, createdAt }`, il consenso durevole. Il worker è già in pausa dall'anteprima. Da qui l'epoca viene invalidata, così nessun ciclo vecchio può pubblicare.
2. **Download** (app utilizzabile, nessuna manutenzione): `incoming/` sotto `restore/<txId>/`, con un file per percorso del manifest. Quattro download paralleli, verifica di dimensione e SHA-256 in streaming, `.part` + `Range` per riprendere i file grandi. I file già presenti e verificati in `incoming/` vengono saltati (contati in `skippedFiles`). Il progresso usa il tracker della Feature 03 con `direction: "download"`.
3. **Ricontrollo remoto.** Il puntatore viene riletto: se l'ETag è diverso, il ripristino viene abbandonato con `snapshot_changed` e serve una nuova anteprima. Un altro writer ha pubblicato nel frattempo, e il consenso valeva per un altro snapshot.
4. **Swap** con `withArchiveMaintenance(root, …, { waitMs: 60_000 })`: se l'impronta locale è diversa da `intent.localFingerprint`, l'operazione si ferma con `local_changed_after_preview` (lo staging viene conservato e serve una nuova conferma, che riusa i download). Poi `runArchiveSwap` crea il rollback raw, la trasformazione della generazione (strettamente maggiore della locale e del valore remoto in `head.archiveGeneration`) e il sigillo di `browser-state.json`, scrive il journal e fa i rename per percorso, quindi valida.
5. **Commit e attivazione.** Dopo il marker `committed` del journal: `worker.adoptRestoredSnapshot({ manifest, headEtag })`, che imposta `remote` e `remote-manifest.json` così il diff vede solo i due cataloghi di controllo cambiati, poi abilita la sync con una nuova epoca. Seguono cleanup del journal e del rollback (solo rollback transazionale, per decisione dell'owner) ed eliminazione di `intent.json`. Il primo ciclo del worker è la **rivendicazione**: carica i due cataloghi e pubblica `head.json` con il proprio `installationId` e `If-Match: headEtag`. Se nel frattempo un altro writer ha pubblicato, la rivendicazione fallisce con 412 e lo stato diventa `conflict` (nessuna perdita: il locale è il ripristino appena fatto).
6. **Archivio aggiornato nei browser.** L'avanzamento di `archiveGeneration` fa ricaricare tutti i domini nei browser montati (meccanismo esistente di Drive Feature 04/05).

Interruzioni:

| Momento | Recovery all'avvio |
| --- | --- |
| Prima dello swap (download parziale) | Il locale è intatto. `intent.json` resta e lo stato `restore` è `{ stage: "interrupted", resumable: true, transfer }`. **Riprendi** riusa i file verificati; **Abbandona** cancella lo staging e riprende la modalità precedente al ripristino. Non riparte da solo: la decisione resta all'utente. |
| Durante lo swap | `recoverR2Restore` decide dal journal come Drive: rollback verificato delle fasi incomplete, oppure finalizzazione del `committed` (attivazione inclusa). Gira prima di ogni scrittore e della CLI. |
| Rollback non dimostrabile | Il journal viene preservato, `stage: "recovery_required"`, il gate di manutenzione resta chiuso. Il messaggio dice di non toccare `.cloudflare-r2/` e di riaprire Settings. |

## Coesistenza con Drive

- `worker.onFirstCompletedSnapshot` → se `drive.getSyncWorker()?.getSafeStatus()` ha `backupEnabled`, chiama `disable()` (svuota, mantiene entrambe le copie) e scrive in `sync-state.json` `driveRetiredAt` per il messaggio in UI. Un errore del `disable()` Drive viene riportato in `backup.error` come `drive_disable_failed` (ritentato al ciclo successivo) e non blocca R2.
- L'attivazione R2 è consentita anche con Drive attivo (transizione). Il ripristino da Drive con R2 attivo resta possibile: il ripristino Drive sostituisce il locale, e il worker R2 lo carica come normale modifica locale. La UI lo spiega nella conferma Drive (Feature 05).
- La migrazione guidata (Feature 05) usa solo rotte esistenti: `restore` Drive se il locale è vuoto, poi l'attivazione R2.

## Criteri di accettazione

- Matrice completa (vuoto/popolato/equivalente/diverso/invalido × R2 vuoto/valido/invalido/irraggiungibile/403/layout non supportato), cancel che riprende la modalità precedente, evidenza obsoleta (puntatore, locale, destinazione) → `409`.
- Ripristino su installazione vuota: tutti i cataloghi, i media, le reference e gli originali sono byte-identici a quelli del manifest. La sync risulta attiva a fine operazione. Il primo ciclo carica solo `archive-metadata.json` e `browser-state.json` e pubblica la rivendicazione con il nuovo writer.
- Ripristino su archivio popolato e diverso: sostituzione totale, che rimuove anche i file locali assenti in R2. La generazione è maggiore di entrambe e la migrazione legacy del browser resta sigillata.
- Crash iniettato in ogni fase del download e a ogni confine di journal e di rename: mai un archivio misto. Download ripreso senza riscaricare i file verificati (contatore GET). Rollback verificato byte per byte.
- Un puntatore cambiato durante il download → `snapshot_changed`, locale intatto. Una modifica locale durante il download → `local_changed_after_preview`, staging conservato e riusato dopo una nuova conferma.
- Due installazioni con fake S3 condiviso: A pubblica, B ripristina e rivendica, il ciclo successivo di A va in `conflict` senza scrivere. Da A, `use-local` sovrascrive (con nuovo `If-Match`) e B va in `conflict` al suo controllo successivo.
- Drive attivo + attivazione R2: dopo il primo snapshot R2 il worker Drive risulta `backupEnabled: false` e la copia Drive è intatta (fake Drive). L'attivazione Drive senza sync già abilitata → `409 drive_sync_retired`. Il ripristino da Drive funziona come prima.
- `r2-export` produce una cartella che `import-data` accetta. Una destinazione popolata → uscita 3.
- Busta di stato e risposte senza ETag, `UploadId`, chiavi, percorsi privati o segreti.

## Test

- nuovo `test/cloudflare-r2-archive.test.mjs` (matrice, ripristino, conflitti tra due installazioni, coesistenza con fake Drive).
- nuovo `test/cloudflare-r2-restore-crash.test.mjs` (crash e ripresa).
- nuovo `test/cloudflare-r2-export.test.mjs`.
- estensione di `test/google-drive-feature04*.test.mjs` **solo** con casi nuovi per `drive_sync_retired`. I casi esistenti non cambiano.

## Interfacce consegnate alla Feature 05

### Rotte (POST, same-origin o proxied, esenti dall'admission)

| Rotta | Risposta |
| --- | --- |
| `/api/cloudflare-r2/archive/activation/preview`, `/restore/preview` | `200 { actionToken, operation, decision, choices, expiresInMs, local: { valid, populated, files, bytes }, remote: { valid, exists, populated, files, bytes, publishedAt, writerLabel, writerIsThisInstallation, error } }` |
| `/activation/choice`, `/restore/confirm` `{ actionToken, choice }` | `202 { status: "complete", backupEnabled: true }` (`use-local`, `initialize`, `equivalent`), `202 { status: "running", operationId }` (`use-r2`), `202 { status: "cancelled" }` |
| `/restore/resume` · `/restore/abandon` | `202 { status: "running", operationId }` · `200 { status: "abandoned" }` |
| `/disable` · `/sync-now` | `200 { backup }` |

Decisioni: `local_to_empty`, `initialize`, `r2_to_empty`, `equivalent`, `different`, `local_invalid`, `unavailable` (scelte come da piano; in `restore` solo `use-r2`/`cancel`). Token monouso, 10 minuti, al massimo 24, legato a destinazione, ETag del puntatore e impronta locale: se cambiano → `409 sync_conflict`. Errori remoti → `unavailable` con codice curato, mai bucket vuoto.

Busta `restore` (o `null`): `{ stage, operationId, kind, resumable, transfer, startedAt, completedAt, error, maintenance }` con `stage` = `downloading` | `verifying` | `swapping` | `complete` | `failed` | `interrupted` | `recovery_required`. Dopo un riavvio, con `restore/intent.json` presente: `{ stage: "interrupted", resumable: true }`, mai ripreso da solo.

Codici nuovi: `snapshot_changed`, `local_changed_after_preview`, `restore_running`, `restore_not_resumable`, `recovery_required`, `drive_disable_failed`, `drive_sync_retired` (Drive).

### Moduli

- `scripts/cloudflare-r2-archive.mjs`: `createR2ArchiveManager({ dataDir, worker, getConfig, clientFactory, drive, now, onJournalSave, onRename })` con `init()`, `recover()`, `preview(kind)`, `choose({ actionToken, choice, operation })`, `resume()`, `abandon()`, `status()`, `disable()`, `stop()`, `safeError`; `finalizeRestore(dataDir, transactionId)`, `revertRestore(dataDir, transactionId, transactionDir)`, `r2ArchiveSafeError`.
- `scripts/cloudflare-r2-recovery.mjs`: `recoverR2Restore({ dataDir, … })` reale e **senza worker** (decide solo da journal e `sync-state.json`), quindi funziona anche nella CLI e prima che il plugin R2 parta; `readRestoreIntent`, `writeRestoreIntent`, `removeRestoreIntent`, `restorePaths`.
- `scripts/cloudflare-r2-download.mjs`: `downloadManifestFiles({ client, prefix, manifest, targetDir, tracker, signal, concurrency = 4 })`, con verifica in streaming, ripresa `.part` + `Range` e copia dei file con lo stesso hash.
- `scripts/cloudflare-r2-export.mjs` + `node scripts/server.mjs r2-export --to <dir> [--root <dir>]`: uscite 0/1/2/3, riepilogo JSON.

### Flusso effettivo e deviazioni

- Lo stato della sync adotta lo snapshot ripristinato **prima** del marker `committed` (`beforeCommit`, con `restoreTransactionId` come recinto: il worker non gira) e la copia precedente di `sync-state.json` e `remote-manifest.json` resta nella transazione per il rollback. Dopo il marker, `finalizeRestore` toglie il recinto e cancella l'intent. Così la recovery all'avvio non ha bisogno del worker.
- Un `local_changed_after_preview` conserva `incoming/` e l'intent; una nuova conferma dello stesso snapshot riusa lo stesso `transactionId` e quindi i file già verificati (vengono riscaricati solo i due cataloghi di controllo, già trasformati).
- Il "populated" remoto usa la stessa regola di Drive (`isSemanticallyEmpty`, ora esportata da `google-drive-sync.mjs`); con soli cataloghi, l'anteprima scarica i cataloghi in una cartella temporanea privata.
- Guardia Drive in `google-drive-api.mjs`: `activation/preview` e `activation/choice` → `409 drive_sync_retired` se il worker Drive non è già abilitato; `restore/*`, `disable` e `retry` invariati; codice e messaggio aggiunti a `safeError`.
- `api-plugins.mjs` crea un'unica istanza di `googleDriveApi` e la passa al plugin R2 (usa solo `getSyncWorker().getSafeStatus()` e `disable()`).
- Il ritiro di Drive al primo snapshot completo viene ritentato al ciclo successivo se fallisce (`drive_disable_failed` resta visibile fino al successo).
- `r2-export` legge `CLOUDFLARE_R2_*` dall'ambiente e poi da `<root>/.env` (`--root`, default la cartella corrente).
- Nessun caso nuovo aggiunto a `test/google-drive-feature04.test.mjs`: la guardia è testata in `test/cloudflare-r2-archive-api.test.mjs` con un worker Drive finto, così la suite Drive resta invariata.

### Test

`test/cloudflare-r2-archive.test.mjs` (7), `test/cloudflare-r2-restore-crash.test.mjs` (3, con un processo figlio che termina con `process.exit` a ogni confine dello swap), `test/cloudflare-r2-archive-api.test.mjs` (2): verdi. Coprono la matrice (vuoto/popolato/equivalente/diverso × vuoto/valido/403/500/reset/layout cifrato), evidenza obsoleta → 409, ripristino su installazione vuota byte-identico con rivendicazione che carica solo i due cataloghi di controllo, conflitto tra due installazioni e `use-local`, ripristino su archivio diverso (sostituzione totale), puntatore cambiato durante il download, modifica locale durante il download con riuso, coesistenza con Drive (anche col `disable()` che fallisce), `r2-export` accettato da `import-data` e destinazione popolata → 3, download interrotto e ripreso senza riscaricare, abbandono, crash durante lo swap (rollback o finalizzazione, mai misto).
