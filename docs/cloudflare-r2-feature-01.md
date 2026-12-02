# Feature 01 R2 — Fondamenta condivise

Parte del piano [`cloudflare-r2-implementation.md`](cloudflare-r2-implementation.md). Prepara i moduli condivisi di cui hanno bisogno la sync e il ripristino R2, **senza cambiare il comportamento di Google Drive**. Questa feature non contatta R2 e non aggiunge dipendenze.

## Perché serve

Il codice Drive ha cablato in sé tre cose che R2 deve riusare:

- La transazione di ripristino (snapshot di rollback, journal, rename per percorso, rollback, cleanup, trasformazione della generazione) vive dentro `createGoogleDriveArchiveManager` (`scripts/archive-restore.mjs`) e chiama direttamente il worker Drive (`authorizeRestore`, `invalidateAfterRestore`, `completeRestore`, …). Il journal è fisso in `.google-drive/restore/`.
- `setArchiveRecovery(dataDir, fn)` (`scripts/archive-coordinator.mjs`) tiene **una sola** funzione di recovery per root, impostata dal plugin Drive. Senza plugin (CLI) usa `recoverArchiveRestore` di Drive. Un journal R2 interrotto verrebbe ignorato.
- `createArchiveAdmissionMiddleware` esenta dalla lease solo `/api/google-drive/*`: lo stato R2 resterebbe bloccato durante la manutenzione.

In più `buildArchiveInventory` ricalcola l'hash di ogni file a ogni chiamata (Drive lo fa ogni 15 s), e `syncFile` in `archive-restore.mjs` fa `fsync` su un handle aperto in sola lettura, che su Windows fallisce con `EPERM` (problema aperto in `docs/desktop-app-feature-01.md`). L'app desktop è distribuita anche per Windows, quindi il ripristino R2 non può ereditarlo.

## File e modifiche

- **nuovo `scripts/archive-transaction.mjs`**: estrae da `archive-restore.mjs`, senza cambiarne la logica, le primitive `copyInventory`, `transform` (generazione maggiore della locale e della remota, sigillo `browser-state.json`), `journalSave`/`readJournal`, `renameWithHook`, `rollback`, `cleanup`, `verifyInventoryBytes`, `syncTree`. Esporta un'unica funzione `runArchiveSwap({ root, controlDir, transactionId, incomingDir, previousSnapshot, expectedLocalFingerprint, hooks })`. `hooks` contiene `beforeSwap`, `afterSwap`, `onCommit`, `verifyProof`, i punti in cui Drive chiama il proprio worker. Ritorna `{ archiveGeneration }`, oppure lancia un'eccezione dopo il rollback.
  - `controlDir` parametrizza il percorso del journal: `.google-drive/restore` per Drive, `.cloudflare-r2/restore` per R2.
  - `syncFile` apre in `"r+"` (scrittura) su Windows, così `FileHandle.sync()` non dà `EPERM`; sugli altri sistemi resta com'è. Il fix vale anche per Drive ed è coperto da un test con `platform` iniettato.
- **`scripts/archive-restore.mjs`**: `createGoogleDriveArchiveManager` e `recoverArchiveRestore` usano `archive-transaction.mjs`. API pubbliche, codici d'errore e formato del journal restano identici, perché i journal già scritti devono restare leggibili dopo l'aggiornamento.
- **`scripts/archive-coordinator.mjs`**:
  - `registerArchiveRecovery(dataDir, name, fn)` sostituisce la mappa a valore singolo con un registro ordinato per root. `setArchiveRecovery(dataDir, fn)` resta come alias di `registerArchiveRecovery(dataDir, "google-drive", fn)`. `ensureArchiveRecovered` esegue tutte le recovery registrate, in ordine e serializzate. Senza registrazioni (CLI) carica i default di entrambi i provider: `recoverArchiveRestore` di Drive e `recoverR2Restore` di R2 (stub in questa feature: se trova un journal R2 lancia `ArchiveMaintenanceError` e blocca le scritture CLI, che è il comportamento di Drive senza worker).
  - `createArchiveAdmissionMiddleware`: la chat Settings (R2-S2) esenta già `GET /api/cloudflare-r2/status` e `GET /api/cloudflare-r2/config`. Questa feature aggiunge `/api/cloudflare-r2/archive/*`: le anteprime e le scelte acquisiscono da sole la manutenzione, e prenderle dentro una lease di scrittura le farebbe aspettare se stesse. Le scritture di configurazione e il verify restano soggetti alla lease.
  - `onArchiveWritten(dataDir, listener) → unsubscribe`: evento in-process emesso al rilascio di ogni lease di scrittura, con debounce lasciato al consumatore. Nessun dato nel payload oltre a `{ root, at }`.
- **`scripts/archive-store.mjs`**:
  - `buildArchiveInventory(dataDir, { hashCache } = {})`: `hashCache` è un oggetto con `get(path, stat)` e `set(path, stat, digest)`. La chiave `(size, mtimeMs, ino, ctimeMs)` riusa lo SHA-256 senza rileggere il file. Senza `hashCache` il comportamento resta quello di oggi, quindi Drive, `import-data` e la validazione non cambiano.
  - `createFileHashCache({ file })`: implementazione persistente con scrittura atomica e limite di dimensione. Un file corrotto viene ignorato e ricostruito: è una cache, non uno stato.
  - `validateArchiveSnapshot({ catalogDir, inventory })`: stessa validazione strutturale di `validateArchive`, ma con i cataloghi letti da `catalogDir` (staging) e l'esistenza dei media verificata solo sull'inventario. Serve alla Feature 03 per validare un candidato senza copiare i media.
- **Percorsi privati**: se la feature R2-S2 del piano Settings non lo ha già fatto, `scripts/google-drive-private-path.mjs` diventa `hasPrivateControlPathComponent`, che riserva `.google-drive` e `.cloudflare-r2`. Il vecchio nome resta come alias. Va verificato che `isControlName` escluda già `.cloudflare-r2` dai media root (inizia con `.`) e che `.gitignore` la copra.
- **nuovo `scripts/cloudflare-r2-installation.mjs`**: `readInstallationId(dataDir)` crea o legge `.cloudflare-r2/installation.json` `{ installationId: uuid, label, createdAt }` (modo 0600). `label` = hostname abbreviato, mostrato agli altri PC in caso di conflitto e mai considerato un segreto. Il file non entra nell'archivio, quindi un ripristino su un altro PC non clona l'identità.

## Criteri di accettazione

- `test/google-drive-feature03*.test.mjs`, `feature04` e `feature05-client` passano **senza modifiche**. Un journal Drive scritto dal codice precedente (fixture) viene recuperato dal codice nuovo.
- Con due recovery registrate, entrambe girano prima del primo scrittore. Un errore nella prima blocca le scritture e non salta la seconda in silenzio.
- Senza plugin (CLI `bulk-import`), un journal R2 presente blocca le scritture con `ArchiveMaintenanceError`.
- `GET /api/cloudflare-r2/status` risponde mentre `withArchiveMaintenance` è attivo. `POST /api/cloudflare-r2/config` riceve `archive_maintenance`.
- Con `hashCache`, una seconda scansione di un archivio invariato non apre nessun file media (contatore delle letture iniettato). Un file modificato con stessa dimensione ma mtime diverso viene ricalcolato. L'inventario prodotto con e senza cache è identico byte per byte.
- `validateArchiveSnapshot` rifiuta un catalogo che referenzia un media assente dall'inventario e accetta i riferimenti storici legacy, come `validateArchive`.
- Su Windows (o con `platform: "win32"` iniettato) `syncFile` non fallisce più su un file appena scritto. Il test Drive "keeps restore evidence pinned past the preview TTL…" non resta più appeso.
- `installation.json` non compare in `buildArchiveInventory`, `import-data` o nel serving statico.

## Test

- nuovo `test/archive-transaction.test.mjs`: swap riuscito, crash iniettato a ogni confine di journal e di rename (stessa tecnica di `onRename`/`onJournalSave` della Feature 04 Drive), rollback verificato, `controlDir` alternativo.
- nuovo `test/archive-recovery-registry.test.mjs`: ordine, serializzazione, default CLI, errore propagato.
- estensioni a `test/archive-store*.test.mjs`: cache degli hash, `validateArchiveSnapshot`.
- `test/catalog-busy.test.mjs` e le suite Drive, invariati.

## Interfacce consegnate alla Feature 02 e successive

Implementata il 2026-12-02. Confronto con il codice della chat Settings fatto prima di iniziare; divergenze sotto.

### Firme effettive

- `scripts/archive-transaction.mjs`
  - primitive estratte senza cambiare la logica: `ensurePrivateDir`, `syncFile(file, onDurability, { platform })`, `syncDirectory`, `syncDirectoryChain`, `syncTree`, `saveJson`, `safeRelativeArchivePath`, `validInventory`, `inventoryFingerprint`, `copyInventory`, `catalogGeneration`, `transformRestoredArchive(incoming, old, onDurability, { minimumGeneration })`, `entryAt`, `renameWithHook`, `journalSave(journalFile, j, hook, onDurability)`, `verifyInventoryBytes`, `rollbackOperations(root, j, { journalFile, onRename, onJournalSave, onDurability })`, `cleanupTransaction(controlDir, journalFile, transactionId, onDurability)`, `swapOperations`, `applySwapOperations(root, journal, { journalFile, transactionDir, onRename, onJournalSave, onDurability })`;
  - journal generico: `swapPaths(controlDir)`, `readSwapJournal(controlDir, { kind })`;
  - `runArchiveSwap({ root, controlDir, transactionId, incomingDir, expectedLocalFingerprint, minimumGeneration, kind, extra, hooks: { onRename, onJournalSave, onDurability, beforeCommit, afterCommit, afterRollback } }) → { archiveGeneration }` (da chiamare dentro `withArchiveMaintenance`);
  - `recoverArchiveSwap({ root, controlDir, kind, onCommitted, onRolledBack, … }) → { recovered, outcome, journal }`.
- `scripts/archive-coordinator.mjs`: `registerArchiveRecovery(dataDir, name, fn)`, `setArchiveRecovery(dataDir, fn)` (alias di `"google-drive"`), `ensureArchiveRecovered(dataDir)`, `onArchiveWritten(dataDir, listener) → unsubscribe` (payload `{ root, at }`), `isR2ArchiveRoute(pathname)`, `isR2AdmissionExempt(method, pathname)`.
- `scripts/archive-store.mjs`: `buildArchiveInventory(dataDir, { hashCache, hashFile })`, `createFileHashCache({ file, maxEntries })` con `load()`, `get(path, stat)`, `set(path, stat, digest)`, `clear()`, `flush()`, `size`; `validateArchiveSnapshot({ catalogDir, inventory }) → { valid, errors, historicalMissing }`.
- `scripts/cloudflare-r2-installation.mjs`: `readInstallationId(dataDir, { hostname, now }) → { installationId, label, createdAt }`, `installationLabel(hostname)`.
- `scripts/google-drive-private-path.mjs`: `hasPrivateControlPathComponent(path)` (riserva `.google-drive` e `.cloudflare-r2`) e `hasGoogleDrivePrivatePathComponent(path)` (solo `.google-drive`).
- `scripts/cloudflare-r2-recovery.mjs`: lo stub di questa feature è stato sostituito dalla recovery reale della Feature 04.

### Divergenze trovate e come sono state risolte

1. **`GET /api/cloudflare-r2/status` non rispondeva durante la manutenzione** (il lavoro R2-S2 la esentava solo dall'admission). Gli altri plugin avvolgono ogni `/api/*` in `createArchiveRequestHandler`, che prende una lease: durante la manutenzione la lease fallisce e la richiesta restava appesa senza risposta. Risolto nel coordinatore: `isR2AdmissionExempt` vale sia per l'admission sia per `createArchiveRequestHandler` (GET `status`/`config` e `/api/cloudflare-r2/archive/*`). Coperto da `test/cloudflare-r2-admission.test.mjs`.
2. **Alias del controllo dei percorsi privati.** Il worker Drive usa `hasGoogleDrivePrivatePathComponent` come asserzione positiva ("questa cartella è lo stato privato di Drive"): allargarlo a `.cloudflare-r2` avrebbe indebolito Drive. Il vecchio nome resta solo-Drive; i guard (`google-drive-api.mjs`, `google-drive-auth.mjs`) usano `hasPrivateControlPathComponent`. `.cloudflare-r2/` aggiunta a `.gitignore`.
3. **`runArchiveSwap` e Drive.** Drive non passa da `runArchiveSwap`: usa le primitive estratte (incluso `applySwapOperations`), con journal, validazione, codici d'errore e chiamate al worker invariati, perché i journal Drive già scritti devono restare leggibili. `runArchiveSwap` crea da sé la copia di rollback (niente parametro `previousSnapshot`), riceve `kind`/`extra`/`minimumGeneration` e gli hook `beforeCommit`/`afterCommit`/`afterRollback` al posto di `beforeSwap`/`afterSwap`/`onCommit`/`verifyProof`. Un fallimento prima del journal elimina solo la copia di rollback e conserva `incoming/` (riuso dei download, Feature 04).
4. **Default di recovery anche per i provider non registrati.** `server.mjs` esegue i `configResolved` in sequenza e il plugin Drive chiama `ensureArchiveRecovered` prima che il plugin R2 si registri. Per non saltare un journal R2, ogni provider senza registrazione esegue il proprio default (Drive senza worker, R2 reale e senza worker). Gli errori non saltano i provider successivi; il primo errore viene rilanciato.
5. `ensureArchiveRecovered` restituisce ancora il risultato Drive (compatibilità).

### Test

`test/archive-transaction.test.mjs` (7), `test/archive-recovery-registry.test.mjs` (4), `test/archive-store-r2.test.mjs` (5), `test/cloudflare-r2-admission.test.mjs` (2): tutti verdi. Suite Drive `google-drive-feature03*`, `feature04`, `feature05-client`, `catalog-busy` senza modifiche: verdi tranne `drains a separate CLI process lease…` (Feature 04), che fallisce identico su `HEAD` pulito perché `mkfifo` su Windows non blocca la lettura. Il test Drive "keeps restore evidence pinned past the preview TTL…" non resta più appeso.
