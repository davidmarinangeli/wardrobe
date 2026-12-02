# Feature 03 R2 — Worker di backup (locale → R2)

Parte del piano [`cloudflare-r2-implementation.md`](cloudflare-r2-implementation.md). Aggiunge il worker persistente che tiene il bucket allineato all'archivio locale. Non aggiunge la scelta d'archivio né il ripristino (Feature 04) né la UI (Feature 05): in questa feature l'attivazione è un metodo interno usato dai test.

Prerequisiti: Feature 01 e 02; dal piano Settings R2-S2 (plugin `cloudflareR2SettingsApi`, `.cloudflare-r2/` protetta) e R2-S3 (`targetFingerprint`, verify).

## File

- **nuovo `scripts/cloudflare-r2-sync.mjs`**: `createR2SyncWorker({ dataDir, getConfig, clientFactory, now, intervals })` e `getR2SyncWorker(...)` (singleton per root, come `getGoogleDriveSyncWorker`).
  - Metodi: `start()`, `stop()`, `runOnce()`, `syncNow()`, `getSafeStatus()`, `isBackupActive()`, e i metodi interni per la Feature 04: `pauseAndDrain()`, `resume()`, `disable()`, `activate({ evidence, choice })`, `invalidateEpoch()`, `adoptRestoredSnapshot({ manifest, headEtag })`, `onFirstCompletedSnapshot(listener)`.
- **nuovo `scripts/cloudflare-r2-progress.mjs`**: `createTransferTracker({ now })` con `begin({ direction, files, bytes, skippedFiles })`, `fileStarted`, `bytes(n)`, `fileDone`, `phase(name)`, `snapshot()`. Calcola `bytesPerSecond` (EWMA su finestra di 5 s, `null` nei primi 3 s) ed `etaSeconds` (`null` se la velocità è nulla o instabile). Garantisce conteggi monotoni e totali immutabili all'interno di un ciclo. Lo usa anche il download della Feature 04.
- **nuovo `scripts/cloudflare-r2-archive-api.mjs`** (prima parte): plugin `cloudflareR2ArchiveApi({ env, drivePlugin })`, registrato in `scripts/api-plugins.mjs` subito dopo `cloudflareR2SettingsApi`. In questa feature: avvia e ferma il worker col server (avvolge `server.close` come `googleDriveApi`, così il worker si ferma prima del drain degli scrittori), espone `isR2BackupActive()` al plugin Settings, compone `backup` nella busta `GET /api/cloudflare-r2/status` e aggiunge `POST /api/cloudflare-r2/archive/sync-now` (same-origin o proxied, corpo JSON).
- `scripts/cloudflare-r2-settings-api.mjs`: riceve `isR2BackupActive` e la funzione che compone `backup` (agganci già previsti dal piano Settings).

## Stato persistente (`.cloudflare-r2/`)

- `sync-state.json` (atomico, 0600, validato a ogni lettura; se è corrotto viene **preservato** e riportato come `sync_state_invalid`, mai azzerato):
  `{ version: 1, enabled, paused, epoch, target: { targetFingerprint }, installationId, remote: { headEtag, snapshotId, manifestSha256, publishedAt } | null, phase, candidate: { snapshotId, inventoryFingerprint, catalogStage, files: { [path]: { sha256, size, uploaded: bool } } } | null, retry: { attempts, at }, lastCompleted: { snapshotId, completedAt, fileCount, totalBytes, fingerprint } | null, lastVerifiedAt, lastFullHashAt, gc: [{ key, unreferencedAt, afterSnapshotId }], conflict: { detectedAt, remoteWriterLabel, remotePublishedAt, remoteFileCount } | null, lastError }`.
- `remote-manifest.json`: copia dell'ultimo manifest pubblicato. Dà l'insieme dei blob noti senza fare LIST.
- `hash-cache.json`: cache della Feature 01.
- `uploads/<sha256>.json`: sessione multipart `{ key, uploadId, partSize, size, parts: [{ n, etag }] }`.
- `stage/<snapshotId>/`: copia dei cataloghi del candidato. Il prune avviene solo con lo stato valido e sotto `sync.lock`.

## Ciclo `runOnce`

1. Lettura dello stato. Se è disabilitato, in pausa, in conflitto o in attesa di un retry futuro, restituisce lo stato senza fare nulla.
2. Configurazione effettiva (`readCloudflareR2Config`). Se `targetFingerprint` è diverso da quello in `state.target`, va in pausa con `target_changed`: serve una nuova decisione dalla Feature 04. Una rotazione delle sole credenziali si applica e basta.
3. **Inventario locale** con cache degli hash. Se l'impronta coincide con `lastCompleted.fingerprint`, non c'è un controllo remoto in scadenza e non c'è un candidato aperto, il ciclo è `idle` senza traffico.
4. **Controllo del puntatore** (GET `head.json`, Classe B; anche ogni 5 min senza modifiche): se l'ETag è diverso da `state.remote.headEtag` (o il puntatore è sparito), va in `conflict` e in pausa. Non carica nulla e non cancella nulla.
5. **Candidato**: copia i cataloghi in `stage/`, poi `validateArchiveSnapshot`. Blob da caricare = SHA-256 del candidato non presenti in `remote-manifest.json` e non già marcati `uploaded`. Il candidato viene persistito prima di qualsiasi scrittura remota.
6. **Upload**: pool di 4. File ≤ 64 MiB con PUT singolo in streaming dal file live (catalogo: dallo stage), con `checksumSha256` del valore atteso e `x-amz-meta-sha256`. Se il file cambia durante la lettura, il checksum fallisce: il file resta da caricare e al ciclo successivo l'inventario si aggiorna. File > 64 MiB con multipart da 16 MiB, 3 parti in parallelo: `UploadId` e ogni ETag di parte vengono persistiti dopo la conferma, e alla ripresa si usa `listParts` per riconciliare. Una sessione scaduta o sconosciuta viene interrotta con `abortMultipart` e ricominciata. Ogni chunk aggiorna il tracker; un file è "fatto" solo dopo la conferma.
7. **Seconda enumerazione**: se l'inventario è cambiato rispetto al candidato, il candidato viene scartato ma i blob caricati restano validi (sono indirizzati per contenuto) e il ciclo ricomincia subito. Il debounce evita che riparta in loop durante un import.
8. **Pubblicazione**: PUT `manifests/<id>.json` (`If-None-Match: *`), poi PUT `head.json` con `If-Match: state.remote.headEtag` (o `If-None-Match: *` per il primo), poi rilettura e confronto di `head.json`. Un 412 porta a `conflict`. Un ack perso viene risolto rileggendo il puntatore: se punta al nostro `snapshotId` la pubblicazione è avvenuta. Solo a questo punto si aggiornano `remote`, `lastCompleted` e `remote-manifest.json` e si emette `onFirstCompletedSnapshot` (la prima volta per questa attivazione), usato dalla regola di coesistenza con Drive (Feature 04).
9. **Coda di GC**: chiavi presenti nel manifest precedente e assenti nel nuovo, più il manifest precedente, con `unreferencedAt`. Il GC elimina le voci con più di 24 h, purché dopo di loro sia riuscita almeno un'altra pubblicazione e il puntatore riletto non le referenzi. Una volta alla settimana, una pulizia con `listKeys` sotto `objects/` e `manifests/` elimina gli orfani non tracciati con più di 24 h (`LastModified`), mai `wardrobe-r2.json`, `head.json` o `.wardrobe-probe/`.
10. **Verifica periodica** (ogni 24 h): HEAD di un campione rotante di blob (tutto l'archivio in circa una settimana, Classe B). Un blob mancante o con dimensione errata viene tolto dall'insieme noto e torna in coda di upload. Un ricalcolo completo degli hash locali avviene una volta al giorno.

Errori: classificazione ritentabile/fatale della Feature 02. Backoff persistente da 1 s a 5 min con jitter. Gli errori fatali (`r2_credentials_invalid`, `r2_access_denied`, `r2_bucket_not_found`, `r2_layout_unsupported`, `sync_state_invalid`) fermano i retry automatici finché la configurazione non cambia o l'utente non preme **Sincronizza ora**. I controlli di epoca e destinazione dopo ogni `await` impediscono che un completamento vecchio scriva stato su una nuova attivazione (stessa disciplina di `google-drive-sync.mjs`).

Trigger: `onArchiveWritten` con debounce di 10 s (massimo 60 s), scansione ogni 60 s, controllo remoto ogni 5 min, avvio dopo `ensureArchiveRecovered`, `syncNow()`. Le richieste che arrivano durante un ciclo si accumulano in un solo ciclo successivo.

## Busta `backup` in `GET /api/cloudflare-r2/status`

```jsonc
"backup": {
  "enabled": true, "paused": false, "pending": true,
  "state": "syncing",            // disabled | idle | scanning | syncing | publishing | paused | conflict | error | retry_wait
  "transfer": { /* tracker: direction, phase, files, doneFiles, bytes, doneBytes, skippedFiles, bytesPerSecond, etaSeconds, startedAt */ },
  "lastCompletedAt": "…", "lastCompleted": { "completedAt": "…", "fileCount": 3120, "totalBytes": 2034000000 },
  "remote": { "fileCount": 3120, "totalBytes": 2034000000, "publishedAt": "…", "writerIsThisInstallation": true, "storageBytes": 2101000000 },
  "conflict": null,              // { detectedAt, remoteWriterLabel, remotePublishedAt, remoteFileCount }
  "retryAt": null,
  "error": null,                 // { code, message, retryable }
  "outageNotice": "Le modifiche vengono salvate sul computer. Quando Cloudflare R2 sarà di nuovo raggiungibile, verranno caricate nel bucket."
}
```

Nessun ETag, `UploadId`, chiave d'oggetto, percorso privato o `installationId` grezzo nella busta.

## Criteri di accettazione

- Su un fake S3 vuoto con attivazione interna: il primo ciclo carica tutti i blob, il manifest e il puntatore. Un secondo ciclo senza modifiche fa **zero** operazioni di Classe A e nessuna lettura dei media (contatori).
- Modifica di un catalogo + aggiunta di un'immagine: si caricano solo quei due blob, nuovo manifest e puntatore. La cancellazione di un'immagine produce un manifest senza il file e il blob in coda di GC, eliminato solo dopo 24 h (clock iniettato) e una pubblicazione successiva.
- Ogni ack perso iniettato (blob, parte, completamento del multipart, manifest, puntatore) viene recuperato senza duplicati e senza pubblicare due volte.
- Kill simulato durante un multipart da 200 MiB: al riavvio vengono caricate solo le parti mancanti (contatore di UploadPart). Una sessione abortita lato server fa ricominciare il file con un nuovo `UploadId`.
- Un file modificato durante l'upload viene rifiutato dal checksum e ricaricato con il nuovo contenuto. Un manifest non viene mai pubblicato con un catalogo che referenzia un media assente.
- Puntatore cambiato da un "altro writer" (fake): stato `conflict`, nessuna scrittura e nessuna cancellazione successiva, nemmeno dal GC. La busta mostra etichetta e data del writer remoto.
- 403, `NoSuchBucket` e un listing interrotto non producono mai cancellazioni e non trattano il bucket come vuoto.
- Il backoff sopravvive al riavvio (`retry.at` persistito). Un errore fatale non viene ritentato in loop.
- `stop()` durante un trasferimento termina entro 5 s, lo stato resta valido e il ciclo successivo riprende.
- Il tracker produce `doneFiles ≤ files`, `doneBytes ≤ bytes`, valori monotoni, ETA `null` nei primi 3 s.
- Le esclusioni dell'archivio valgono: nessun oggetto nel bucket per `.env`, `.google-drive/*`, `.cloudflare-r2/*`, `jobs/*`, temporanei (fixture "decoy" di Drive Feature 01).
- Le suite Drive passano invariate e un worker Drive attivo in parallelo continua a funzionare.

## Test

- nuovo `test/cloudflare-r2-sync.test.mjs` (fake S3 + data dir temporanea + clock iniettato).
- nuovo `test/cloudflare-r2-progress.test.mjs` (puro).
- nuovo `test/cloudflare-r2-sync-crash.test.mjs`: crash e ack persi ai confini di persistenza, ripresa del multipart.

## Interfacce consegnate alla Feature 04

### Moduli

- `scripts/cloudflare-r2-progress.mjs`: `createTransferTracker({ now, windowMs = 5000, warmupMs = 3000, alpha = 0.3 })` con `begin({ direction, files, bytes, skippedFiles, phase })`, `phase(name)`, `progress(id, sent)` (cumulativo per file, mai decrescente), `fileDone(id, size)`, `end()`, `snapshot()`, `active`. Deviazione: `fileStarted`/`bytes(n)` del piano sono diventati `progress(id, sent)`, che rende i conteggi monotoni anche quando un file viene ritentato.
- `scripts/cloudflare-r2-sync.mjs`: `createR2SyncWorker({ dataDir, getConfig, clientFactory, now, random, intervals, limits, log, sendChecksums = true, hostname })`, `getR2SyncWorker(options)` (singleton per cartella; un worker fermato viene sostituito), `readR2SyncState`, `writeR2SyncState`, `updateR2SyncState`, `defaultR2SyncState`, `readRemoteManifest`, `writeRemoteManifest`, `applyRestoredSnapshot`, `r2PrivatePaths`, `r2SyncSafeError`, `R2_SYNC_DEFAULTS`, `R2_SYNC_LIMITS`, `R2_OUTAGE_NOTICE`.
  Metodi del worker: `start()`, `stop()` (≤ `stopTimeoutMs` = 5 s), `runOnce()`, `syncNow()` (azzera l'attesa del retry e forza il controllo remoto), `getSafeStatus()`, `isBackupActive()` (sincrono, dall'ultima lettura dello stato), `refreshActive()`, `pauseAndDrain()` → `{ enabled, paused }` precedente, `resume()`, `disable()`, `activate({ choice, remote: { headEtag, head, manifest } | null, targetFingerprints, localFingerprint })`, `invalidateEpoch()`, `adoptRestoredSnapshot({ manifest, head, headEtag, targetFingerprints })`, `onFirstCompletedSnapshot(listener) → unsubscribe`, `stopped`.
- `scripts/cloudflare-r2-archive-api.mjs`: `cloudflareR2ArchiveApi({ env, drivePlugin, clientFactory?, now?, intervals?, limits?, hostname? })` con `isBackupActive()`, `archiveStatus()` → `{ backup, restore, archiveGeneration }`, `getWorker()`, `getManager()`. Registrato in `api-plugins.mjs` subito dopo `cloudflareR2SettingsApi`, che riceve `isBackupActive` e `archiveStatus` e lascia passare `/api/cloudflare-r2/archive/*`.

### Limiti effettivi

Debounce 10 s (massimo 60 s), scansione ogni 60 s, controllo di `head.json` ogni 5 min, verifica a campione ogni 24 h (circa 1/7 dei blob per giro), ricalcolo completo degli hash ogni 24 h, GC dopo 24 h e una pubblicazione successiva, pulizia completa con LIST ogni 7 giorni, backoff da 1 s a 5 min con jitter 50–100%. Pool di 4 upload, multipart oltre 64 MiB con parti da 16 MiB e 3 in parallelo, limite di 2 GiB per file. Tutto sovrascrivibile solo via opzioni (test), nessuna variabile d'ambiente nuova.

### Busta `backup`

```jsonc
{ "enabled": true, "paused": false, "pausedReason": null, "pending": false,
  "state": "idle",            // disabled | idle | scanning | syncing | publishing | paused | conflict | error | retry_wait
  "transfer": null,           // snapshot() del tracker
  "lastCompletedAt": "…", "lastCompleted": { "completedAt": "…", "fileCount": 12, "totalBytes": 576 },
  "remote": { "fileCount": 12, "totalBytes": 576, "publishedAt": "…", "writerIsThisInstallation": true, "storageBytes": 576 },
  "conflict": null,           // { detectedAt, remoteWriterLabel, remotePublishedAt, remoteFileCount }
  "retryAt": null, "error": null, "outageNotice": null, "driveRetiredAt": null }
```

`outageNotice` vale il testo del contratto solo con sync attiva ed errore `r2_unreachable`/`r2_unavailable`. Senza configurazione R2 e con sync mai attivata la busta resta `backup: null` (contratto dei test Settings).

### Divergenze

- Gli errori fatali (`r2_credentials_invalid`, `r2_signature_invalid`, `r2_access_denied`, `r2_write_denied`, `r2_delete_denied`, `r2_bucket_not_found`, `r2_layout_*`, `sync_state_invalid`, `configuration_*`, `file_too_large`) non vengono ritentati finché la coppia destinazione/credenziali non cambia o non si preme **Sincronizza ora**.
- Uno stato corrotto viene preservato e riportato come `sync_state_invalid`; la busta mostra l'errore.
- Un file che cambia dimensione durante lo streaming fa fallire la richiesta: il worker ricalcola l'hash del file e la tratta come modifica locale, non come errore di rete. Un oggetto caricato con byte diversi dall'hash atteso viene cancellato.
- La sync legge lo stato della manutenzione all'inizio del ciclo e prima della pubblicazione e non pubblica durante un ripristino (Drive o R2).
- **Bug trovato in F06 e corretto qui**: `getR2SyncWorker` restituiva il singleton anche se fermato; un server riavviato nello stesso processo (Vite su modifica di `.env`) riceveva un worker morto.

### Test

`test/cloudflare-r2-progress.test.mjs` (2), `test/cloudflare-r2-sync.test.mjs` (8), `test/cloudflare-r2-sync-crash.test.mjs` (5), `test/cloudflare-r2-archive-api.test.mjs` (2): tutti verdi. Coprono: primo ciclo e ciclo invariato a costo zero (Classe A = 0), upload solo dei blob cambiati, GC dopo 24 h + una pubblicazione, conflitto senza scritture né cancellazioni, ack persi su blob, parte, completamento, manifest e puntatore, 403/`NoSuchBucket` senza retry in loop, backoff persistente al riavvio, `target_changed`, stop entro il timeout, multipart ripreso dalle parti confermate, sessione abortita lato server, file modificato durante l'upload, catalogo che referenzia un media assente, confine dell'archivio (decoy).
