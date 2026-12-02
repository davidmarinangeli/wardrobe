# Feature 02 R2 — Client S3 (AWS SDK) e layout remoto

Parte del piano [`cloudflare-r2-implementation.md`](cloudflare-r2-implementation.md). Fornisce il trasporto verso R2 e la definizione del formato nel bucket. Non avvia nessun worker e non scrive archivi.

## Decisione sulla libreria

L'owner ha scelto **`@aws-sdk/client-s3`**. Dipendenza introdotta da questa feature: `@aws-sdk/client-s3` con versione esatta fissata in `package.json` e `package-lock.json`. Va verificato che il bundle esbuild del sidecar (`desktop/scripts/bundle-server.mjs`) la includa senza moduli nativi e va annotato l'aumento di dimensione del bundle.

- **`@aws-sdk/lib-storage` non viene aggiunta.** Il suo `Upload` gestisce bene progresso e parallelismo dentro un processo, ma non espone una ripresa del multipart dopo un riavvio. La ripresa è un requisito: l'app desktop riavvia il sidecar a ogni salvataggio della configurazione. Si usano `CreateMultipartUploadCommand`, `UploadPartCommand`, `ListPartsCommand`, `CompleteMultipartUploadCommand` e `AbortMultipartUploadCommand`, persistendo `UploadId` e parti.
- **Sostituisce `aws4fetch`.** `scripts/cloudflare-r2-client.mjs`, già scritto dalla chat Settings, usa `aws4fetch`. Questa feature lo riscrive sull'SDK mantenendo `createR2Client(...)`, `R2RequestError`, `s3ErrorCode` e i metodi usati dal verify (`listObjects`, `putObject`, `headObject`, `deleteObject`) con le stesse forme di ritorno, così i test del verify (R2-S3) passano senza toccare le asserzioni. `aws4fetch` esce da `package.json`. Se R2-S3 è già implementata, il suo fake transport va adattato al nuovo punto di iniezione (sotto).

## File

- **`scripts/cloudflare-r2-client.mjs`** (riscritto):
  - `createR2Client({ endpoint, bucket, accessKeyId, secretAccessKey, requestHandler?, timeoutMs, maxAttempts = 1 })` → `S3Client` con `region: "auto"`, `forcePathStyle: true`, retry dell'SDK disattivati (il backoff è della sync, persistente), `requestChecksumCalculation: "WHEN_REQUIRED"` e `responseChecksumValidation: "WHEN_REQUIRED"`. Le versioni dell'SDK uscite da inizio 2025 aggiungono di default checksum CRC32 che alcuni servizi S3-compatibili rifiutano: lo spike sotto conferma l'impostazione corretta per R2. `requestHandler` iniettabile (un `NodeHttpHandler` o un handler finto) sostituisce `fetchImpl`.
  - Metodi aggiunti per la sync: `getObjectStream(key, { range, signal })`, `getJson(key, { maxBytes })` → `{ value, etag }`, `headObject(key)` → `{ size, etag, metadata }` (o `null` su 404), `putObject(key, body, { contentLength, contentType, checksumSha256, ifMatch, ifNoneMatch, metadata, signal })` → `{ etag }`, `listKeys({ prefix, continuationToken, maxKeys })`, `deleteObject(key)`, e il multipart `createMultipart`, `uploadPart`, `listParts`, `completeMultipart({ ifNoneMatch })`, `abortMultipart`.
  - Errori: `R2RequestError` con `operation`, `status`, `s3Code`, `network`, più `retryable` derivato da una tabella condivisa con il verify. Mai il corpo XML grezzo, mai header o URL firmati, mai credenziali. `412 PreconditionFailed` diventa `code: "r2_precondition_failed"`, 404 su chiave diventa `null` nei metodi `head`/`getJson`, mai un "vuoto" implicito per un listing.
  - Ogni metodo accetta `signal` (`AbortController` per lo shutdown) e rispetta `timeoutMs` per singola richiesta.
- **nuovo `scripts/cloudflare-r2-layout.mjs`** (senza I/O):
  - costanti `R2_FORMAT = "wardrobe-r2"`, `R2_LAYOUT_VERSION = 1`, `OBJECTS_FORMAT = "plain-v1"`, chiavi `markerKey(prefix)`, `headKey(prefix)`, `manifestKey(prefix, snapshotId)`, `objectKey(prefix, sha256)` (`objects/sha256/<aa>/<sha256>`);
  - `validateMarker`, `validateHead`, `validateManifest`: schema rigido, limiti (manifest ≤ 16 MiB, head ≤ 64 KiB, ≤ 50.000 file, percorsi `isAllowedArchivePath`, SHA-256 esadecimale, dimensioni intere sicure, ordinamento come `buildArchiveInventory`), `encryption` deve essere `null` in v1 (un valore diverso produce `r2_layout_unsupported`, così una versione vecchia dell'app non legge mai un archivio cifrato come se fosse in chiaro);
  - `manifestFromInventory(inventory)`, `contentFingerprint(manifest)` (stessa semantica di Drive: esclude i campi di controllo della generazione, così un ripristino seguito dal confronto risulta `equivalent`), `newSnapshotId()` (timestamp ordinabile + 8 caratteri casuali).
- **nuovo `test/helpers/fake-s3.mjs`**: server S3 in memoria su loopback (`http.createServer` su `127.0.0.1:0`), raggiunto dall'SDK tramite `CLOUDFLARE_R2_ENDPOINT`. Copre path-style, firma presente (non verificata), PutObject/GetObject con `Range`, HeadObject, DeleteObject, ListObjectsV2 con paginazione, multipart con regola "parti uguali tranne l'ultima", `If-Match`/`If-None-Match` atomici, checksum SHA-256 e MD5 rifiutati se non coincidono, ETag MD5 per gli oggetti singoli e `"<md5>-N"` per i multipart. Iniezione di guasti per chiave e operazione: latenza, 500, `SlowDown`, reset della connessione, risposta tagliata, ack perso (scrive e poi chiude la connessione), clock skew, `AccessDenied`. Contatori di operazioni per Classe A/B, usati dai test di costo.
- `package.json`: `+@aws-sdk/client-s3`, `-aws4fetch`.

## Spike di verifica su R2 reale (manuale, una volta)

Lo script `scripts/r2-spike.mjs` (non incluso nel bundle) viene eseguito dall'owner contro un bucket di prova dedicato, con credenziali in un `.env` temporaneo. Risultati annotati in fondo a questo documento:

1. `PutObject` con `If-None-Match: *` su una chiave esistente → 412; con `If-Match` su un ETag vecchio → 412.
2. `ChecksumSHA256` su PutObject e UploadPart: accettato? Un checksum errato viene rifiutato? Se no, si ripiega su `Content-MD5` (sempre supportato) e sulla verifica dell'hash in download.
3. Impostazioni di checksum dell'SDK (`WHEN_REQUIRED`) compatibili. Con il default dell'SDK si riproduce il problema?
4. Multipart con ultima parte più piccola e parti centrali da 16 MiB; ETag finale; `ListParts` dopo un riavvio simulato.
5. Lifecycle predefinito di abort dei multipart incompleti (atteso: 7 giorni) e suo effetto sulla ripresa.
6. `CompleteMultipartUpload` con `If-None-Match: *`.

Se un punto non è supportato, il piano della Feature 03 si adatta qui (per esempio: niente checksum lato server, verifica dei blob con HEAD + `x-amz-meta-sha256` e hash in fase di ripristino).

## Criteri di accettazione

- I test del verify (R2-S3), se presenti, passano con il nuovo client. `ListBuckets` non viene mai chiamato.
- Contro `fake-s3`: roundtrip put/get/head/delete; `Range` dal centro di un oggetto; listing di 2.500 chiavi su 3 pagine; un listing interrotto a metà produce un errore, mai un elenco parziale; multipart da 3 parti più l'ultima più piccola, poi `listParts` e completamento dopo aver ricreato il client; precondizioni 412 mappate.
- Nessun log, messaggio d'errore o `R2RequestError.message` contiene secret, Access Key ID intero, `Authorization`, query firmate o XML grezzo (test con valori sentinella e cattura di `console.*`).
- `validateHead`/`validateManifest` rifiutano percorsi `../`, `.env`, `.google-drive/…`, `.cloudflare-r2/…`, `jobs/…`, duplicati, ordinamento errato, `encryption` non nullo, oggetti troppo grandi.
- `npm run build` e il bundle del sidecar (`cd desktop && npm run bundle-server` o equivalente) riescono. La dimensione del bundle è annotata.

## Test

- nuovo `test/cloudflare-r2-client.test.mjs` (contro `fake-s3`, loopback; con l'escalation fake-only già usata dalle suite Drive se il sandbox blocca le porte).
- nuovo `test/cloudflare-r2-layout.test.mjs` (puro).
- facoltativo, saltato di default: `R2_EMULATOR_TEST=1` contro un emulatore S3 locale.

## Interfacce consegnate alla Feature 03

### Dipendenze

`@aws-sdk/client-s3` **3.1172.0** (versione esatta, pubblicata il 2026-11-18; la più recente, 3.1183.0, aveva un giorno). `aws4fetch` rimossa da `package.json`. `@aws-sdk/lib-storage` non aggiunta. Bundle del sidecar (`desktop/scripts/bundle-server.mjs`): 0,9 MB su `HEAD` (senza R2) → **2,4 MB** con l'SDK, external invariati (`@huggingface/transformers`, `ipx`, `sharp`), nessun modulo nativo.

### Client (`scripts/cloudflare-r2-client.mjs`)

`createR2Client({ endpoint, bucket, accessKeyId, secretAccessKey, requestHandler?, fetchImpl?, timeoutMs = 15000, maxAttempts = 1 })` con `region: "auto"`, `forcePathStyle`, `requestChecksumCalculation`/`responseChecksumValidation: "WHEN_REQUIRED"`, logger muto. Metodi: `listObjects({ prefix, maxKeys })` → `{ keyCount }`, `listKeys({ prefix, continuationToken, maxKeys })` → `{ keys: [{ key, size, lastModified, etag }], nextToken }`, `listAllKeys({ prefix })`, `putObject(key, body, contentType | { contentType, contentLength, checksumSha256, contentMd5, ifMatch, ifNoneMatch, metadata, signal })` → `{ etag }`, `getObject(key)` → `{ bytes }`, `getObjectStream(key, { range, signal })` → `{ body, size, etag, contentRange } | null`, `getJson(key, { maxBytes })` → `{ value, etag, bytes } | null`, `headObject(key)` → `{ size, etag, metadata } | null`, `deleteObject`, `createMultipart(key, { metadata, checksumAlgorithm })` → `{ uploadId }`, `uploadPart({ … })` → `{ etag }`, `listParts({ key, uploadId })` → `[{ partNumber, etag, size }] | null`, `completeMultipart({ key, uploadId, parts, ifNoneMatch, ifMatch })`, `abortMultipart`, `destroy()`.

Errori: `R2RequestError { operation, status, s3Code, network, aborted, retryable, code? }` con `code` = `r2_precondition_failed` (412), `r2_not_found` (`NoSuchKey`), `r2_upload_not_found` (`NoSuchUpload`). `retryable` = rete, 5xx, 429, `SlowDown`, `ServiceUnavailable`, `InternalError`, `RequestTimeout`, `RequestTimeTooSkewed`; uno stop (`aborted`) non è ritentabile. Mai corpo XML, header, URL firmati o credenziali nel messaggio. `isRetryableR2Failure`, `sha256Base64`, `createFetchRequestHandler(fetchImpl)` esportati.

### Divergenze e adattamenti

- **`fetchImpl` resta accettato** (avvolto in un `requestHandler` su `fetch`), così `cloudflare-r2-verify.mjs` e i suoi test passano senza modifiche alle asserzioni; `requestHandler` è il nuovo punto d'iniezione.
- **URL identici al client precedente**: un middleware SDK nella fase `build` (prima della firma) toglie la query `x-id=<Operation>` e riporta il listing su `/<bucket>` invece di `/<bucket>/` (il test Settings controlla il path esatto).
- **Timeout**: il `requestTimeout` passato all'SDK come oggetto non scattava con una risposta che non arriva mai (verificato). Il client applica una scadenza per richiesta (`timeoutMs` + 1 s ogni 256 KiB di corpo in upload), combinata con il `signal` di shutdown; una scadenza è un errore di rete ritentabile.
- `headObject` restituisce `null` su 404 (prima lanciava): il verify non lo usa più.
- `validateManifest` richiede un ordinamento strettamente crescente (duplicati rifiutati).

### Layout (`scripts/cloudflare-r2-layout.mjs`)

Costanti `R2_FORMAT`, `R2_LAYOUT_VERSION = 1`, `OBJECTS_FORMAT = "plain-v1"`, limiti (manifest 16 MiB, head 64 KiB, 50.000 file); chiavi `markerKey`, `headKey`, `manifestsPrefix`, `manifestKey`, `objectsPrefix`, `objectKey`, `hashFromObjectKey`, `snapshotIdFromManifestKey`; `validateMarker`, `validateHead(value, { prefix })`, `validateManifest`, `parseLayoutJson`; `createMarker`, `createHead`, `manifestFromInventory`, `inventoryFromManifest`, `contentFingerprint` (esclude `archive-metadata.json` e `browser-state.json`), `filesFingerprint` (uguale a `inventoryFingerprint`), `manifestHashes`, `newSnapshotId`, `layoutBytes`. `encryption` diverso da `null` → `r2_layout_unsupported`.

### Fake S3 e test

`test/helpers/fake-s3.mjs` (`startFakeS3({ bucket, minPartSize, listPageSize })`, `fail({ op, key, times, kind, ms })` con `500`, `slowdown`, `reset`, `truncate`, `lostAck`, `skew`, `denied`, `latency`, `hang`; contatori Classe A/B). `test/cloudflare-r2-client.test.mjs` (7) verde; `cloudflare-r2-verify` (7) e `cloudflare-r2-settings-api` (9) verdi senza modifiche. Il test facoltativo contro un emulatore (`R2_EMULATOR_TEST=1`) non è stato scritto.

### Spike su R2 reale

**Eseguito il 2026-12-02** contro il bucket `wardrobe` (giurisdizione EU, prefisso radice) con il token *Object Read & Write* dell'app desktop, sotto `spike-20261202T123453739Z/`; a fine esecuzione nessun oggetto residuo e multipart abortiti.

| # | Prova | Esito su R2 |
| --- | --- | --- |
| 1a | PUT `If-None-Match: *` su chiave nuova | ok |
| 1b | PUT `If-None-Match: *` su chiave esistente | **412** `PreconditionFailed` |
| 1c | PUT `If-Match` con l'ETag corrente | ok, nuovo ETag |
| 1d | PUT `If-Match` con ETag vecchio | **412** `PreconditionFailed` |
| 1e | contenuto dopo i due PUT rifiutati | invariato |
| 2a | PUT con `x-amz-checksum-sha256` corretto | accettato |
| 2b/2c | PUT con `x-amz-checksum-sha256` errato | **400** `BadDigest`, oggetto non scritto |
| 2d/2e | PUT con `Content-MD5` errato / corretto | **400** `BadDigest` / accettato |
| 2f–2h | `x-amz-meta-sha256`, `Content-Length` in HEAD, GET con `Range` | tutti corretti |
| 2i | UploadPart con `x-amz-checksum-sha256` (create senza algoritmo) | **501** `NotImplemented` |
| 2j | UploadPart con checksum errato (create con `ChecksumAlgorithm: SHA256`) | **501** `NotImplemented` |
| 3a | PUT con i default dell'SDK (CRC32) | accettato |
| 3b | PUT con `WHEN_REQUIRED` (nostro client) | accettato |
| 4a | `ListParts` da un client nuovo dopo la prima parte | 1 parte, stesso ETag |
| 4b | multipart 16 + 16 + 3 MiB, rilettura | byte e SHA-256 identici |
| 6a | Complete con `If-None-Match: *` su chiave nuova | ok, ETag `<hash>-N` |
| 6b | Complete con `If-None-Match: *` su chiave esistente | **412** `PreconditionFailed` |
| 5 | `GetBucketLifecycleConfiguration` | **403** `AccessDenied`: il token è limitato agli oggetti |

Conseguenze per la Feature 03:

- **Precondizioni atomiche confermate** su PUT e su Complete: `head.json` (`If-Match`), manifest e blob (`If-None-Match: *`) funzionano come previsto.
- **`ChecksumSHA256` sui PUT singoli è verificato da R2** (un checksum errato non lascia oggetti): `sendChecksums` resta attivo. La verifica dell'hash lato client rimane come difesa in profondità.
- **Le parti multipart non devono portare checksum**: R2 risponde 501. La sync già non li invia (`uploadPart` senza `checksumSha256`, file riletto e verificato prima del Complete); non va aggiunto in futuro.
- I default CRC32 dell'SDK funzionano su R2; `WHEN_REQUIRED` resta per compatibilità con gli emulatori e per non calcolare checksum inutili.
- **Lifecycle non verificato**: il token *Object Read & Write* non può leggere la configurazione del bucket. I 7 giorni restano il valore documentato da Cloudflare; per controllarli serve la dashboard (R2 › bucket › Settings › Object lifecycle rules) o un token *Admin Read*. La ripresa dei multipart non ne dipende: una sessione abortita viene ricaricata da capo.

Per rieseguirlo: `node scripts/r2-spike.mjs [--env <file>]`.
