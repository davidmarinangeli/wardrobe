# Cloudflare R2 — piano di implementazione di backup, sincronizzazione e ripristino

Piano scritto il 2026-12-02 sul branch `cloudflare-integration` (da `feat/desktop-app`, HEAD `6298b13`). È un piano, non un'implementazione: niente codice è stato scritto per questo documento. Nel working tree ci sono modifiche non committate del canale `dev-channel` in `desktop/` e il lavoro iniziale della chat dei Settings R2 (`docs/cloudflare-r2-settings-ui-plan.md`, `shared/cloudflare-r2-config.mjs`, `scripts/cloudflare-r2-client.mjs`, `scripts/env-file.mjs`): questo piano li presuppone e non li riscrive, salvo dove indicato in [Allineamento](#allineamento-con-gli-altri-piani-r2).

Documenti di riferimento studiati: `docs/google-drive-implementation.md`, `docs/google-drive-operations.md`, `docs/google-drive-feature-01…06.md`, `docs/desktop-app-plan.md`, `desktop/README.md`, `docs/cloudflare-r2-settings-ui-plan.md`; codice `scripts/archive-store.mjs`, `archive-coordinator.mjs`, `archive-restore.mjs`, `google-drive-sync.mjs`, `google-drive-api.mjs`, `data-import.mjs`, `server.mjs`, `api-plugins.mjs`, `desktop/src-tauri/src/{config,secrets,lib}.rs`.

## Contratto di prodotto

1. **Il disco locale resta la fonte di verità** durante la sincronizzazione normale. R2 contiene una copia completa dell'ultimo snapshot pubblicato, senza storico delle versioni visibile all'utente. La sincronizzazione va in una sola direzione (locale → R2): non c'è merge a due vie.
2. **R2 diventa fonte di verità solo durante un ripristino esplicito** (installazione nuova, riparazione, conflitto risolto a favore di R2). Al termine del ripristino la sincronizzazione R2 si attiva da sola e questa installazione diventa quella che scrive sul bucket.
3. **Una sola installazione scrive su un bucket/prefisso.** Il puntatore remoto si aggiorna solo con PUT condizionale. Se un'altra installazione lo ha cambiato, la sincronizzazione va in pausa e chiede all'utente di scegliere: ripristinare da R2 oppure sovrascrivere R2 con questo PC.
4. **R2 sostituisce la sincronizzazione Google Drive.** Nessun codice Drive viene rimosso. Una sync Drive già attiva continua finché R2 non ha completato il primo backup, poi si spegne da sola; le due copie restano intatte. Non si possono attivare nuove sync Drive. Restano disponibili la connessione Drive, la verifica e il **ripristino da Google Drive**, usato come percorso di migrazione.
5. **Stesso confine dell'archivio** di Drive e di `import-data`: l'allowlist di `scripts/archive-store.mjs` (`ARCHIVE_CATALOGS`, `ARCHIVE_MEDIA_ROOTS`, reference canoniche). Non entrano mai nell'archivio `.env`, `.google-drive/`, `.cloudflare-r2/`, `jobs/`, lock, cache, file temporanei e di staging.
6. **Progresso visibile** in upload e download: file e MB, totali e rimanenti, più velocità ed ETA. Lo stesso componente serve la web UI e la finestra principale dell'app desktop, che mostra la stessa web UI.
7. **Nessun segreto esce dal backend.** Valgono le regole del piano Settings: credenziali in `.env` (web) o nel keychain (desktop), mai nelle risposte HTTP, nei log o nello stato.

Avviso di disconnessione R2, mostrato fuori dai Settings quando la sync è attiva ma R2 non è raggiungibile:

> Le modifiche vengono salvate sul computer. Quando Cloudflare R2 sarà di nuovo raggiungibile, verranno caricate nel bucket.

## Decisioni prese con l'owner (2026-12-02)

| Tema | Decisione |
| --- | --- |
| Coesistenza Drive/R2 | **R2 sostituisce la sync Drive.** Drive resta per il ripristino dei dati esistenti e per la migrazione. |
| Utenti con sync Drive già attiva | **Drive continua finché R2 non è attivo**: al primo snapshot R2 completo il worker Drive viene disattivato (`disable()`, entrambe le copie restano). L'attivazione Drive non è più offerta né accettata dal server. |
| Migrazione Drive → R2 | **Passando dal locale**: archivio locale (eventualmente ripristinato prima da Drive), poi attivazione R2 con "usa locale". Procedura guidata nella UI, senza copia diretta da cloud a cloud. |
| Layout nel bucket | **Indirizzamento per contenuto (SHA-256), solo l'ultimo snapshot** visibile. Gli oggetti non più referenziati vengono eliminati dopo un periodo di grazia tecnico (vedi [Layout](#layout-nel-bucket)). |
| Libreria S3 | **`@aws-sdk/client-s3`** (SDK ufficiale v3, versione fissata). `@aws-sdk/lib-storage` **non** viene aggiunta: il suo `Upload` non riprende un multipart dopo un riavvio del processo. Il multipart si fa con i comandi di basso livello e il suo stato viene persistito (vedi [Feature 02](cloudflare-r2-feature-02.md)). |
| Copia di sicurezza prima del ripristino | **Solo rollback transazionale**, come Drive: la copia precedente vive nel journal privato durante il ripristino e viene eliminata dopo il commit. Nessuna copia persistente accanto ai dati. |
| Più installazioni sullo stesso bucket | **Una scrive, le altre si fermano**: `If-Match` sull'ETag del puntatore; chi ripristina rivendica il ruolo di writer; l'installazione superata va in pausa con scelta esplicita. |
| Cifratura lato client | **Non nella v1, layout predisposto**: campo `encryption: null` nel puntatore e nel manifest e formato oggetti `plain-v1`. Una feature futura potrà introdurre AES-256-GCM senza migrazioni forzate. |
| Trasporto del progresso | **Polling** di `GET /api/cloudflare-r2/status` (1 s durante un trasferimento, 15 s a riposo), non SSE. Motivo: lo shutdown dello standalone server aspetta che le richieste in corso finiscano (`requestsIdle` in `scripts/server.mjs`), quindi una connessione SSE aperta bloccherebbe lo spegnimento del sidecar. In più il polling è il modello già usato dal controller Drive e funziona dietro `tailscale serve`. |

## Architettura

```text
                        ┌──────────── backend (Vite dev/preview o scripts/server.mjs, anche nel sidecar desktop) ────────────┐
 web UI / finestra      │                                                                                                    │
 desktop                │  googleDriveApi (primo plugin: guardia file privati + admission archivio, invariato)                │
  Settings › Cloud      │      └─ getSyncWorker() ──────────────┐  disable() al primo snapshot R2 completo                  │
  backup › R2           │                                       ▼                                                            │
  ─ polling status ────▶│  cloudflareR2SettingsApi (piano Settings: config, verify)                                         │
  ─ preview/choice ────▶│  cloudflareR2ArchiveApi (questo piano)                                                            │
                        │      ├─ R2 sync worker   (scripts/cloudflare-r2-sync.mjs)     coda, diff, upload, publish, GC     │
                        │      ├─ R2 archive mgr   (scripts/cloudflare-r2-archive.mjs)  anteprime, attivazione, ripristino   │
                        │      └─ R2 client        (scripts/cloudflare-r2-client.mjs)   @aws-sdk/client-s3, path-style       │
                        │                                                                                                    │
                        │  condivisi: archive-store (inventario + cache hash), archive-coordinator (lease/manutenzione,      │
                        │  registro recovery), archive-transaction (journal swap/rollback estratto da archive-restore)       │
                        └────────────────────────────────────────────────────────────────────────────────────────────────────┘
                                         │ HTTPS SigV4 (region auto)
                                         ▼
                        bucket/<prefisso>/  wardrobe-r2.json · head.json · manifests/ · objects/sha256/
```

Stato privato in `<dataDir>/.cloudflare-r2/` (cartella scelta dal piano Settings, già esclusa dall'archivio e protetta dal serving statico): `verification.json` (piano Settings), `installation.json`, `sync-state.json`, `remote-manifest.json`, `hash-cache.json`, `sync.lock`, `uploads/`, `restore/`. Il coordinatore dell'archivio resta in `<dataDir>/.google-drive/archive-coordination/`: è archive-wide nonostante il nome storico, e spostarlo romperebbe lo stato di un'installazione aggiornata a metà manutenzione.

## Layout nel bucket

Tutte le chiavi stanno sotto `<prefisso>/` (vuoto = radice del bucket). `.wardrobe-probe/` è riservato al test di connessione e non viene mai letto dalla sync.

| Chiave | Contenuto | Scrittura |
| --- | --- | --- |
| `wardrobe-r2.json` | marcatore di formato `{ format: "wardrobe-r2", version: 1, createdAt }` | `If-None-Match: *` alla prima attivazione |
| `head.json` | puntatore allo snapshot corrente: `{ version: 1, snapshotId, manifestKey, manifestSha256, fileCount, totalBytes, contentFingerprint, archiveGeneration, writer: { installationId, label }, publishedAt, encryption: null }` | `If-Match: <ETag letto>`, oppure `If-None-Match: *` se non esiste |
| `manifests/<snapshotId>.json` | inventario `{ version: 1, archiveSchemaVersion, files: [{ path, size, sha256 }], objectsFormat: "plain-v1", encryption: null }`, ordinato come `buildArchiveInventory` | `If-None-Match: *` (immutabile) |
| `objects/sha256/<aa>/<sha256>` | byte esatti del file; metadati `x-amz-meta-sha256`, `x-amz-meta-size` | PUT idempotente (stessa chiave = stesso contenuto), con checksum di integrità |

Proprietà del layout:

- **Pubblicazione atomica.** Uno snapshot esiste per i lettori solo quando `head.json` punta al suo manifest. Prima il puntatore viene scritto sopra blob e manifest già caricati e verificati, poi viene riletto. Un ripristino non legge mai uno stato misto.
- **Idempotenza e deduplicazione.** Ritentare un upload non crea duplicati, e lo stesso contenuto (ad esempio un originale condiviso) occupa un solo oggetto. Le occorrenze indipendenti dei capi restano record distinti nei cataloghi: la deduplicazione riguarda solo i byte.
- **"Solo l'ultimo".** Dopo una pubblicazione riuscita, i blob referenziati dal manifest precedente e non da quello nuovo, e il manifest precedente stesso, entrano in una coda di GC. Vengono eliminati quando sono passate **24 ore** e almeno **una pubblicazione successiva** è riuscita. Il periodo di grazia protegge un ripristino in corso su un altro PC e il recupero da un ack perso; all'utente non viene mai offerto come storico. Una pulizia completa con `ListObjectsV2` (operazione di Classe A) elimina gli orfani non tracciati al massimo una volta alla settimana.
- **Integrità.** La chiave contiene lo SHA-256: il ripristino ricalcola l'hash di ogni byte scaricato. Nell'upload il checksum viene inviato all'API (`ChecksumSHA256` dove R2 lo accetta, altrimenti `Content-MD5`: da decidere nello spike della Feature 02). L'ETag non viene mai usato come prova di contenuto, perché per i multipart non è un MD5.
- **Portabilità.** Il bucket non si copia a mano come una cartella dati: lo ricostruisce il ripristino, oppure un comando CLI `node scripts/server.mjs r2-export --to <dir>` (Feature 04) che scrive una cartella importabile con `import-data`.

## Sincronizzazione (locale → R2)

| Aspetto | Comportamento |
| --- | --- |
| Direzione | Solo locale → R2. Le modifiche remote non arrivano mai sul disco locale fuori da un ripristino esplicito. |
| Trigger | (1) avvio del backend, dopo la recovery dell'archivio; (2) notifica di modifica al rilascio di ogni lease di scrittura dell'archivio, con debounce di 10 s e attesa massima di 60 s; (3) scansione locale periodica ogni 60 s, che intercetta CLI, agent e bulk import in altri processi; (4) controllo remoto di `head.json` ogni 5 min (un GET di Classe B) e prima di ogni pubblicazione; (5) azione manuale **Sincronizza ora**. |
| Rilevamento differenze | Inventario locale con **cache degli hash** (`path, size, mtimeMs, ino → sha256`) in `hash-cache.json`, così la scansione periodica rifà solo `stat` e ricalcola l'hash dei file cambiati. Oggi Drive ricalcola l'hash di tutto l'archivio ogni 15 s. L'impronta dell'inventario viene confrontata con l'ultimo snapshot pubblicato (`remote-manifest.json`). Blob da caricare = hash del nuovo inventario non presenti nel manifest remoto conosciuto. Un ricalcolo completo degli hash, una volta al giorno, copre le modifiche con stessa dimensione e stesso mtime. |
| Snapshot coerente | Senza copiare tutto l'archivio in staging. I cataloghi (JSON piccoli) vengono letti in memoria e copiati in uno staging privato all'inizio del ciclo. I media vengono caricati in streaming dai file live con hash e checksum del valore atteso: se un file cambia durante l'upload, il PUT fallisce e il ciclo ricomincia. Prima della pubblicazione, una seconda enumerazione e la validazione strutturale (cataloghi in staging + inventario media, `validateArchiveSnapshot`) devono coincidere con il candidato. |
| Cancellazioni | Un file cancellato in locale scompare dal manifest nuovo; il blob va in coda di GC (sopra). Una cancellazione remota non tocca mai il locale. Un blob mancante in remoto, scoperto dalla verifica periodica, viene ricaricato. |
| Conflitti | Locale vince sempre sul contenuto. Un `head.json` cambiato da un'altra installazione, oppure un `412 PreconditionFailed` sul PUT condizionale, porta allo stato `conflict` (pausa) con informazioni sicure sullo snapshot remoto (data, numero di file, etichetta del writer). La risoluzione passa dal normale flusso di anteprima: **Ripristina da R2** (`use-r2`) oppure **Sovrascrivi R2 con questo computer** (`use-local`, con conferma). |
| Retry | Backoff esponenziale persistente: da 1 s fino a un massimo di 5 min, con jitter, conservato in `sync-state.json` e quindi valido anche dopo un riavvio. Errori ritentabili: rete, timeout, 5xx, `SlowDown`, 429, `RequestTimeTooSkewed` (con avviso). Errori che fermano la sync finché l'utente non interviene: credenziali, `AccessDenied`, `NoSuchBucket`, destinazione cambiata, layout remoto non valido. Un errore di lettura remota non viene mai interpretato come "bucket vuoto". |
| Concorrenza | Un worker per archivio, serializzato. Lock tra processi `sync.lock`, sul modello di Drive. Pool di 4 upload paralleli. Multipart oltre 64 MiB con parti da 16 MiB (tutte uguali tranne l'ultima, come richiede R2) e 3 parti in parallelo per file. Il multipart riprende dopo un riavvio: `UploadId` e parti confermate sono persistiti in `uploads/`. |
| Destinazione | Il `targetFingerprint` del piano Settings (account, giurisdizione, endpoint, bucket, prefisso) è legato allo stato. Se cambia, la sync va in pausa e serve una nuova decisione d'archivio. Una rotazione delle sole credenziali non richiede nulla. |
| Shutdown | `stop()` interrompe le richieste in corso con un `AbortController` entro 5 s (lo shutdown del server ne concede 10), persiste lo stato e lascia i multipart riprendibili. L'app desktop riavvia il sidecar a ogni salvataggio di configurazione: la ripresa deve essere ordinaria, non un caso eccezionale. |

## Ripristino (R2 → locale)

1. **Anteprima.** Si leggono `head.json` e il manifest e si confrontano con l'inventario locale e con la sua emptiness semantica. La matrice di decisione è quella di Drive (`local_to_empty`, `drive_to_empty` → `r2_to_empty`, `initialize`, `equivalent`, `different`, `local_invalid`, `unavailable`), con un token monouso valido 10 minuti e legato a destinazione, ETag del puntatore, impronta del manifest e impronta locale.
2. **Conferma.** Con dati locali presenti serve una conferma esplicita di sostituzione totale dell'archivio (casella dedicata, come per Drive), con i conteggi locali e remoti. Su un'installazione vuota basta la conferma del ripristino.
3. **Download in staging senza bloccare l'app.** I blob vengono scaricati in `.cloudflare-r2/restore/<txId>/incoming/` a partire dal manifest. Ogni file viene verificato con dimensione e SHA-256, e i file grandi usano `Range` per riprendere un download parziale. Durante il download l'app resta utilizzabile.
4. **Swap atomico sotto manutenzione.** Si acquisisce `withArchiveMaintenance`, si ricontrolla che l'archivio locale coincida ancora con l'anteprima (se è cambiato serve una nuova conferma), poi parte la transazione estratta da `archive-restore.mjs`: snapshot di rollback, journal persistente, rename per percorso, validazione, generazione d'archivio maggiore della locale e della remota, sigillo della migrazione browser.
5. **Attivazione automatica e rivendicazione.** Dopo il commit la sync R2 si attiva. La prima pubblicazione dell'installazione è una **rivendicazione**: carica i due cataloghi di controllo cambiati (`archive-metadata.json` e `browser-state.json` hanno la nuova generazione) e scrive `head.json` con il proprio `installationId` e `If-Match`. Se Drive era attivo, questo primo snapshot completo lo spegne (regola di coesistenza).
6. **Interruzione e ripresa.** Il consenso del ripristino viene persistito in `restore/intent.json`, legato a ETag, manifest e impronta locale. Un'interruzione durante il download lascia il locale intatto: al riavvio la UI mostra "Ripristino interrotto · Riprendi / Annulla" e i file già verificati non vengono riscaricati. Un'interruzione durante lo swap viene risolta dalla recovery all'avvio (rollback o finalizzazione dal journal), prima di ogni scrittore, come per Drive.
7. **Fallimento.** Il rollback ripristina e verifica i byte precedenti, il journal resta come evidenza se il rollback non è dimostrabile, e il gate di manutenzione resta chiuso finché la recovery non lo risolve.

## Progresso

Il worker e il manager espongono un unico tracker:

```jsonc
"transfer": {
  "direction": "upload",          // upload | download
  "phase": "transferring",        // scanning | transferring | verifying | publishing | swapping
  "files": 450, "doneFiles": 120, // file da trasferire in questo ciclo (completati = verificati)
  "bytes": 327155712, "doneBytes": 89443532, // includono i byte parziali dei file in corso
  "skippedFiles": 2810,           // già presenti in remoto (o in staging), esclusi dai totali
  "bytesPerSecond": 2516582,      // EWMA su finestra di 5 s; null nei primi 3 s
  "etaSeconds": 94,               // (bytes − doneBytes) / bytesPerSecond, null se instabile
  "startedAt": "2026-12-02T10:15:00.000Z"
}
```

La UI mostra `Caricamento · 120/450 file · 85,3/312,0 MB · 2,4 MB/s · circa 2 min`, con numeri formattati in `it-IT` (MB decimali = 10^6, come `formatArchiveBytes` di Drive), un `<progress>` sui byte e una barra indeterminata nelle fasi senza totali (scanning, attesa del drain). Il progresso viaggia nella busta `GET /api/cloudflare-r2/status` (`backup.transfer` e `restore.transfer`). Il controller accelera il polling a 1 s mentre un trasferimento è attivo. La regione `role="status"` annuncia solo ogni 10% e le transizioni di fase, per non inondare gli screen reader.

## Coesistenza e migrazione

| Situazione | Comportamento |
| --- | --- |
| Drive mai attivato | La UI propone solo R2. L'attivazione Drive non esiste più (preview Drive di attivazione → `409 drive_sync_retired`); il ripristino da Drive resta. |
| Drive attivo, R2 non configurato | Drive continua a funzionare come oggi. Il pannello R2 mostra la migrazione consigliata. |
| Drive attivo, R2 attivato | Due worker in uscita leggono lo stesso archivio locale (nessun conflitto: entrambi in sola lettura del locale). Al primo snapshot R2 completo, il plugin R2 chiama `googleDriveApi.getSyncWorker().disable()`. La UI dice "Migrazione completata: Google Drive non riceve più modifiche; la copia su Drive resta intatta". |
| PC nuovo con dati solo su Drive | Procedura guidata: (1) **Ripristina da Google Drive** (flusso esistente, non attiva Drive); (2) **Attiva Cloudflare R2** → anteprima `local_to_empty` → upload. |
| Ripristino da R2 con Drive attivo | Dopo il commit, la rivendicazione è uno snapshot R2 completo, quindi Drive si spegne. |

Il server impone la regola, la UI la spiega. Nessun endpoint Drive viene rimosso: l'unico cambiamento lato Drive è una guardia sull'attivazione e il collegamento `disable()` dal plugin R2.

## Limiti di R2 e costi

Fonti verificate il 2026-12-02: [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [limiti](https://developers.cloudflare.com/r2/platform/limits/), [upload/multipart](https://developers.cloudflare.com/r2/objects/upload-objects/), [operazioni condizionali](https://developers.cloudflare.com/r2/api/s3/conditional-operations/), [compatibilità S3](https://developers.cloudflare.com/r2/api/s3/api/).

| Voce | Valore | Conseguenza per il piano |
| --- | --- | --- |
| Free tier mensile | 10 GB-mese di storage Standard, 1 M operazioni di Classe A, 10 M di Classe B, egress gratuito | La UI mostra lo spazio usato (`head.totalBytes` più gli oggetti in grazia) rispetto ai 10 GB, solo come informazione. |
| Classe A | PUT, upload delle parti, Create/Complete multipart, **ListObjects** | Nessun LIST nel polling. Il LIST serve solo per la pulizia settimanale e per il test di connessione. |
| Classe B | GET, HEAD | Controllo di `head.json` ogni 5 min ≈ 8.640 al mese. |
| Gratuite | DeleteObject, AbortMultipartUpload | Il GC non costa operazioni. |
| PUT singolo | max 5 GiB | Multipart oltre 64 MiB. Limite applicativo di 2 GiB per file, come il limite di streaming di Drive. |
| Multipart | parti da 5 MiB a 5 GiB, tutte uguali tranne l'ultima, max 10.000 | Parti da 16 MiB. |
| Condizionali | `If-Match` / `If-None-Match` su PutObject e CompleteMultipartUpload, valutati in modo atomico | Base del puntatore e della regola "un solo writer". |

Stima di esempio: archivio da 3.000 file e 2 GB. Il primo backup costa circa 3.100 operazioni di Classe A; un mese di uso normale qualche migliaio di Classe A e circa 10.000 di Classe B. Tutto ampiamente dentro il free tier, spazio compreso.

## Feature incrementali

Ordine vincolante: ogni feature registra in fondo al proprio documento le interfacce effettive usate dalla successiva (come nei piani Drive e desktop).

| Feature | Responsabilità | Piano dettagliato |
| --- | --- | --- |
| 01 — Fondamenta condivise | Estrarre la transazione swap/rollback da `archive-restore.mjs` senza cambiare il comportamento di Drive; registro di recovery multi-provider; cache degli hash nell'inventario; notifiche di modifica dell'archivio; esenzione delle rotte R2 dall'admission; fix `fsync` su Windows; `installationId`. | [`cloudflare-r2-feature-01.md`](cloudflare-r2-feature-01.md) |
| 02 — Client S3 (SDK) e layout remoto | Passare `scripts/cloudflare-r2-client.mjs` a `@aws-sdk/client-s3` (stessa interfaccia per il verify più quella completa); schemi di `head`/manifest/marcatore; fake S3 per i test; spike sulle API R2. | [`cloudflare-r2-feature-02.md`](cloudflare-r2-feature-02.md) |
| 03 — Worker di backup | Stato persistente, trigger, diff, upload con multipart riprendibile, pubblicazione condizionale, GC, retry, conflitti, tracker del progresso, busta `backup`. | [`cloudflare-r2-feature-03.md`](cloudflare-r2-feature-03.md) |
| 04 — Attivazione, ripristino, coesistenza | Manager con anteprime e scelte, download riprendibile, swap con journal, recovery, attivazione automatica e rivendicazione, ritiro della sync Drive e disattivazione automatica, `r2-export`. | [`cloudflare-r2-feature-04.md`](cloudflare-r2-feature-04.md) |
| 05 — UI web | Slot backup/ripristino del piano Settings: modalità, decisioni, conferme, barra di avanzamento, conflitti, avviso offline, migrazione guidata, scorciatoia di onboarding "Ripristina da un backup". | [`cloudflare-r2-feature-05.md`](cloudflare-r2-feature-05.md) |
| 06 — App desktop e documentazione | Stato e progresso nel control panel, blocco dell'aggiornamento durante un ripristino, progresso nella taskbar/Dock (facoltativo), test di shutdown del sidecar; `docs/cloudflare-r2-operations.md` (sezioni backup/ripristino), AGENTS, README. | [`cloudflare-r2-feature-06.md`](cloudflare-r2-feature-06.md) |

Dipendenze con il piano Settings: la Feature 03 richiede R2-S2 (plugin settings, `.cloudflare-r2/`, guardia) e R2-S3 (verify, `targetFingerprint`). La Feature 05 si innesta su R2-S4 (slot `CloudflareR2BackupSlot`, controller). La Feature 06 si innesta su R2-S5 (comando `r2_status`).

## Regole comuni a tutte le feature

- Test in directory temporanee, con fake S3 (Feature 02) e fake Drive esistenti. Mai `.env` reale, mai un bucket reale nei test automatici, mai servizi AI a pagamento. Un test end-to-end contro un emulatore S3 locale (`CLOUDFLARE_R2_ENDPOINT=http://127.0.0.1:<porta>`) esiste ma è **saltato di default**.
- `npm test`, `npm run build`, `node --check` sui moduli toccati, `git diff --check`. Per le parti desktop anche `cd desktop && npm test` e `cargo test`. Le suite Drive (`test/google-drive-feature0*.test.mjs`) devono passare **senza modifiche** a ogni feature.
- Nessun file in `desktop/` già modificato nel working tree va riscritto: le modifiche si aggiungono sopra.
- Errori nella busta `{ error: { code, message, retryable } }` con codici in allowlist e messaggi italiani curati. Si riusano i codici del verify (`r2_unreachable`, `r2_access_denied`, …) per gli stessi casi.
- Ogni dipendenza nuova è nominata nel documento della feature che la introduce.

## Allineamento con gli altri piani R2

`docs/cloudflare-r2-setup.md` non è ancora presente in questo checkout: valgono i nomi di variabili del piano Settings, e se la guida di setup ne propone altri vince questa tabella, dopo un confronto con l'owner.

| Punto | Stato | Decisione di questo piano |
| --- | --- | --- |
| Variabili | adottate | `CLOUDFLARE_R2_ACCOUNT_ID`, `_JURISDICTION`, `_BUCKET`, `_PREFIX`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_ENDPOINT` (override per emulatori). Nessuna variabile nuova per la sync: intervalli e concorrenza sono costanti nel codice. |
| Cartella privata | adottata | `.cloudflare-r2/` |
| Rotta di stato | adottata ed estesa | `GET /api/cloudflare-r2/status` unica. Questo piano riempie `backup`, `restore`, `maintenance`, `archiveGeneration` e `verification.remote.kind`. Le rotte d'azione stanno sotto `/api/cloudflare-r2/archive/*`. |
| Busta `backup` | estesa in modo compatibile | Restano `{ enabled, pending, transfer: { files, bytes, doneFiles, doneBytes }, lastCompletedAt, paused, error }`; si aggiungono `state`, `retryAt`, `conflict`, `remote`, `lastCompleted` e i campi extra di `transfer` (vedi [Progresso](#progresso)). |
| `isR2BackupActive()` | fornita | Dalla Feature 03: vero se `enabled`, anche in pausa o in conflitto. |
| Client S3 | **divergenza** | Il piano Settings e il file `scripts/cloudflare-r2-client.mjs` già scritto usano `aws4fetch`; l'owner ha scelto `@aws-sdk/client-s3`. La Feature 02 riscrive il client sull'SDK mantenendo `createR2Client(...)` e i metodi del verify, con un `requestHandler` iniettabile al posto di `fetchImpl`, e rimuove `aws4fetch` da `package.json`. La tabella di allineamento del piano Settings va aggiornata da quella chat. |
| Esclusività | decisa | Il piano Settings presupponeva "un solo backup attivo"; la regola effettiva è più precisa: R2 sostituisce Drive, che resta acceso in transizione (vedi [Coesistenza](#coesistenza-e-migrazione)). Il messaggio dello slot "disattiva Drive prima di attivare R2" **non** va mostrato: va mostrata la migrazione. |
| Admission archivio | in parte fatto | Il lavoro di R2-S2 nel working tree esenta già `GET /api/cloudflare-r2/status` e `/config`, così il polling non resta bloccato durante la manutenzione. La Feature 01 aggiunge `/api/cloudflare-r2/archive/*`, che gestisce da sé la manutenzione. Le scritture di configurazione restano soggette alla lease, come prevede il piano Settings. |
| Probe | adottato | `.wardrobe-probe/` è ignorato dalla sync (il layout legge solo `head.json`, `manifests/`, `objects/`). |
| `verification.remote.kind` | deciso | Il verify fa anche un GET di `head.json`: `empty` (nessun oggetto), `wardrobe_archive` (marcatore e puntatore validi), `foreign_objects` (altro contenuto). In quest'ultimo caso l'attivazione è consentita solo se il prefisso non contiene un layout `wardrobe-r2` incompatibile. |

## Verifiche decisive di accettazione

- Ripristino completo da R2 su un'installazione vuota (desktop su un altro PC), con la sync che si attiva da sola e nessun upload oltre ai due cataloghi di controllo.
- Upload interrotto (kill del processo durante un multipart) che riprende dopo il riavvio senza ricaricare le parti confermate e senza duplicati.
- Ripristino interrotto durante il download, ripreso dopo il riavvio senza riscaricare i file verificati. Ripristino interrotto durante lo swap: rollback o finalizzazione all'avvio, mai un archivio misto.
- Seconda installazione che pubblica sullo stesso bucket: la prima va in `conflict` al controllo successivo e non sovrascrive nulla senza scelta esplicita.
- Errori di rete, 403, `NoSuchBucket` e risposte malformate non vengono mai interpretati come bucket vuoto e non causano cancellazioni.
- Archivio con file e segreti esca (`.env`, `.google-drive/`, `.cloudflare-r2/`, `jobs/`, temporanei): nessuno arriva nel bucket.
- Sync Drive attiva + attivazione R2: Drive si spegne dopo il primo snapshot R2 completo, con entrambe le copie intatte; il ripristino da Drive resta disponibile.
- Progresso coerente in upload e download (conteggi monotoni, totali stabili all'interno di un ciclo, ETA nulla quando instabile), visibile nella web UI e nella finestra desktop.
- Le suite Drive esistenti passano invariate.
