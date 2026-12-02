# Feature 05 R2 — UI web: backup, ripristino, progresso, migrazione

Parte del piano [`cloudflare-r2-implementation.md`](cloudflare-r2-implementation.md). Sostituisce il corpo di `CloudflareR2BackupSlot` (placeholder del piano Settings, R2-S4) con i controlli di sincronizzazione e ripristino, la barra di avanzamento, i conflitti, l'avviso offline e la migrazione da Drive. Il form di configurazione R2 resta del piano Settings. Nessuna logica backend nuova: la UI usa le rotte delle Feature 03–04.

Siccome la finestra principale dell'app desktop mostra la stessa web UI, questa feature copre anche il desktop per tutto ciò che riguarda sync e ripristino. La Feature 06 aggiunge solo il riepilogo nel control panel.

## File

- `src/cloudflare-r2-storage.js` (controller del piano Settings, esteso; resta importabile da Node):
  - polling di `GET /api/cloudflare-r2/status` a 15 s, **1 s** quando `backup.transfer`/`restore.transfer` è attivo o la manutenzione è in corso, con backoff sugli errori e refresh su focus/visibilità. Mai sovrapposto. Una lettura fallita conserva l'ultimo snapshot confermato;
  - azioni serializzate con sequenza e scarto delle risposte obsolete (modello `createGoogleDriveStorageController`): `previewActivation()`, `previewRestore()`, `choose(choice)`, `confirmRestore()`, `resumeRestore()`, `abandonRestore()`, `disable()`, `syncNow()`;
  - `requestClose()`: annulla sul server un'anteprima posseduta prima di consentire la chiusura (stessa semantica del controller Drive);
  - `SAFE_ERRORS` estesi con i codici delle Feature 03–04 (`sync_conflict`, `snapshot_changed`, `local_changed_after_preview`, `target_changed`, `r2_layout_unsupported`, `drive_disable_failed`, `sync_state_invalid`, …);
  - `formatTransfer(transfer)` → `{ label, filesText, bytesText, rateText, etaText, ratio }`, funzione pura con `Intl.NumberFormat("it-IT")`, MB decimali come `formatArchiveBytes`: `120/450 file · 85,3/312,0 MB · 2,4 MB/s · circa 2 min`. Sotto 1 MB mostra kB. L'ETA viene arrotondata ("meno di un minuto", "circa N min", "circa N h") e omessa se `null`.
- nuovo `src/transfer-progress.jsx`: `<TransferProgress transfer={…} label="Caricamento su Cloudflare R2" />`, riusabile anche da Drive in futuro. `<progress max={bytes} value={doneBytes}>`, oppure indeterminato quando `bytes` è 0 o la fase è `scanning`/`swapping`/attesa del drain. Riga di testo da `formatTransfer`, `aria-valuetext` con la stessa frase, e regione `role="status" aria-live="polite"` che annuncia solo ogni 10% e i cambi di fase.
- `src/cloudflare-r2-storage.jsx`: nuovo corpo di `CloudflareR2BackupSlot` (sotto), più `CloudflareR2OfflineNotice` (stesso stile di `GoogleDriveOfflineNotice`) e `CloudflareR2ActivityChip` (un indicatore discreto accanto all'ingranaggio durante un trasferimento: "Backup 27%" e, al clic, apertura di Settings › Cloud backup › R2).
- `src/settings-modal.jsx`: rende `CloudflareR2OfflineNotice` accanto a `GoogleDriveOfflineNotice`; passa allo slot lo snapshot Drive (`backupEnabled`, connessione, ultimo backup) per la migrazione; combina `onMaintenanceChange` dei due controller (maintenance attiva se attiva per uno qualsiasi).
- `src/App.jsx`: monta `CloudflareR2ActivityChip`; durante `restore` con maintenance attiva i controlli di modifica restano disabilitati con il meccanismo già usato da Drive.
- `src/onboarding.jsx`: nel passo Welcome, se l'archivio è semanticamente vuoto e R2 è configurato (oppure non lo è ma l'utente lo sceglie), compare la scorciatoia **"Ho già un backup su Cloudflare R2"**, che apre Settings › Cloud backup › R2 sull'anteprima di ripristino. Non richiede la chiave AI.
- `src/google-drive-storage.jsx`: il selettore di modalità Drive non offre più **Locale + Google Drive** se la sync Drive non è già attiva. Al suo posto c'è la nota "La sincronizzazione automatica ora usa Cloudflare R2" con un link al provider R2. Con la sync Drive attiva compare il banner "Questa sincronizzazione verrà sostituita da Cloudflare R2" con **Migra a Cloudflare R2**. **Ripristina da Google Drive** resta com'è; la sua conferma aggiunge, se R2 è attivo, "Il contenuto ripristinato verrà poi caricato su Cloudflare R2."
- `src/cloudflare-r2-storage.css`: stili dello slot, della barra e del chip; layout verificato a 390×844 e 1280×720.

## Corpo dello slot

```text
┌ Backup e ripristino ─────────────────────────────────────────────┐
│ Modalità   (● Solo locale)  ( Locale + Cloudflare R2 )          │
│ Stato      ● Sincronizzato · ultimo backup 2 dic, 10:15          │
│            3.120 file · 2,03 GB · spazio usato 2,1/10 GB (free)  │
│ ▭▭▭▭▭▭▭▭▭▭▭▭░░░░░░░░  Caricamento · 120/450 file · 85,3/312,0 MB │
│                       2,4 MB/s · circa 2 min                     │
│ [ Sincronizza ora ]   [ Ripristina da Cloudflare R2 ]            │
└──────────────────────────────────────────────────────────────────┘
```

| Situazione (busta) | Contenuto | Azioni |
| --- | --- | --- |
| R2 non `connected` | "Verifica la connessione per attivare il backup." | nessuna |
| `backup.enabled = false` | Solo locale selezionato | scelta **Locale + Cloudflare R2** → `previewActivation()` |
| anteprima `local_to_empty` | "Carico 3.120 file (2,03 GB) nel bucket vuoto." | **Carica e attiva** · Annulla |
| anteprima `initialize` / `equivalent` | spiegazione breve | **Attiva** · Annulla |
| anteprima `r2_to_empty` | "Nel bucket c'è un backup del 2 dic (3.120 file, 2,03 GB). Questo computer non ha dati." | **Ripristina e attiva** · Annulla |
| anteprima `different` | i due riepiloghi a confronto (locale / R2, con data ed etichetta del writer) | **Usa questo computer** (sovrascrive R2, conferma) · **Usa Cloudflare R2** (sostituisce il locale, casella di conferma) · Annulla |
| anteprima `local_invalid` | archivio locale danneggiato | **Ripristina da Cloudflare R2** · Annulla |
| anteprima `unavailable` | errore curato (mai "bucket vuoto") | Riprova · Annulla |
| `idle` | ultimo backup, conteggi, spazio | Sincronizza ora · Ripristina · **Disattiva** |
| `syncing`/`publishing` | `<TransferProgress direction=upload>` | Sincronizza ora disabilitato |
| `retry_wait`/`error` | errore + "nuovo tentativo alle 10:42" se ritentabile | Riprova ora |
| `conflict` | "Un altro computer (*MacBook-di-…*) ha aggiornato il backup il 2 dic alle 11:03. La sincronizzazione è in pausa." | **Rivedi e scegli** → `previewActivation()` (decisione `different`) |
| `target_changed` | "Bucket o prefisso sono cambiati." | **Rivedi l'archivio** → anteprima |
| `restore` in download | `<TransferProgress direction=download>` + "Puoi continuare a usare Wardrobe durante il download." | nessuna (l'operazione resta sul server anche a modal chiuso) |
| `restore` in swap/maintenance | barra indeterminata "Sostituzione dell'archivio…" | nessuna |
| `restore.stage = interrupted` | "Ripristino interrotto: 1.204/3.120 file già scaricati." | **Riprendi** · **Abbandona** |
| `restore` completato | "Ripristino completato. La sincronizzazione con Cloudflare R2 è attiva." | — |
| `recovery_required` | messaggio di recovery, nessuna azione distruttiva | Riapri più tardi |
| Drive attivo (migrazione) | card **Migra da Google Drive**: "1. Il backup su Cloudflare R2 parte dai dati di questo computer. 2. Al primo backup completo Google Drive smette di ricevere modifiche; la copia su Drive resta." Se il locale è vuoto: "Prima ripristina da Google Drive." | **Attiva Cloudflare R2** / **Ripristina da Google Drive** |
| Drive appena ritirato | "Migrazione completata: Google Drive non riceve più modifiche." (una volta, finché non viene chiuso) | Ok |

Regole: la modalità selezionata segue `backup.enabled` confermato dal server, mai un click ottimistico. Le conferme distruttive restano nel modal (sezione inline, nessun modal sovrapposto), con focus iniziale e Tab intrappolato come nello storage Drive. Escape, backdrop e ✕ annullano prima un'anteprima posseduta. Nessun ID interno, ETag, token o percorso finisce nel DOM, nei titoli o negli attributi.

## Criteri di accettazione

- Ogni riga della tabella si raggiunge nel controller con `fetchImpl` finto. Una risposta di un'azione o di un polling obsoleto non resuscita anteprime, modalità o progresso.
- `formatTransfer` con valori limite (0 byte, totali sconosciuti, ETA `null`, 1 file, > 1 GB) produce testi in italiano corretti: virgola decimale, separatore delle migliaia, "file" invariato al plurale.
- Durante un trasferimento il polling è a 1 s e torna a 15 s a riposo. Con modal chiuso il chip mostra la percentuale e scompare a fine ciclo.
- L'avviso offline compare fuori dai Settings solo con backup attivo e R2 irraggiungibile, con il testo esatto del contratto, e l'editing locale resta usabile.
- Con Drive non attivo, **Locale + Google Drive** non è selezionabile. Con Drive attivo si vede la card di migrazione, e dopo il primo snapshot R2 completo Drive risulta disattivato nella sua sezione.
- Onboarding su installazione vuota con R2 configurato: la scorciatoia porta all'anteprima `r2_to_empty`. Il ripristino completo ricarica il catalogo e attiva la sync, senza chiave AI.
- `test/google-drive-feature05-client.test.mjs` passa (adattando solo le asserzioni sull'opzione di attivazione Drive ritirata, con un commento che rimanda a questa feature).
- Smoke manuale con Vite `envFile:false`, data dir temporanea, fake S3 su loopback (`CLOUDFLARE_R2_ENDPOINT`): attivazione, upload con progresso, conflitto tra due data dir, ripristino interrotto (kill) e ripreso, desktop 1280×720 e mobile 390×844.

## Test

- estensione di `test/cloudflare-r2-settings-client.test.mjs` (o nuovo `test/cloudflare-r2-backup-client.test.mjs`): decisioni, conflitti, ripristino interrotto, accelerazione del polling, operazioni obsolete.
- nuovo `test/transfer-format.test.mjs` per `formatTransfer`.

## Interfacce consegnate alla Feature 06

### Controller (`src/cloudflare-r2-storage.js`)

Polling di `GET /api/cloudflare-r2/status` a **15 s** (prima 30 s), **1 s** quando `r2TransferActive(status)` (transfer, restore in corso o manutenzione), backoff sugli errori, refresh su focus/visibilità, mai sovrapposto. Opzione `onArchiveChanged` chiamata a ogni cambio di `archiveGeneration`. Azioni serializzate con `busy` e sequenza: `previewActivation()`, `previewRestore()`, `choose(choice)`, `confirmRestore()`, `resumeRestore()`, `abandonRestore()`, `disable()`, `syncNow()`, `dismissArchiveNotice()`. Snapshot nuovi: `preview` (`{ token, operation, decision, choices, local, remote }`), `archiveNotice` (`activated`, `restore-started`, `disabled`). `requestClose()` annulla prima un'anteprima posseduta. Funzioni pure: `formatTransfer`, `formatR2Bytes`, `formatEta`, `r2TransferActive`. `R2_ERROR_COPY` esteso con i codici delle Feature 03–04.

`formatTransfer` usa `useGrouping: "always"`: con `it-IT` i numeri di 4 cifre non avrebbero il separatore ("3120" invece di "3.120").

### UI

- `src/transfer-progress.jsx`: `<TransferProgress transfer label indeterminate />`, annunci `role="status"` solo ogni 10% e ai cambi di fase.
- `src/cloudflare-r2-storage.jsx`: `CloudflareR2BackupSlot({ controller, snapshot, driveBackupEnabled, driveConnected, onOpenDrive })` (tutte le righe della tabella del piano), `CloudflareR2OfflineNotice({ status })`, `CloudflareR2ActivityChip({ status, onOpen })`; `useCloudflareR2Storage({ onArchiveChanged })`.
- `src/settings-modal.jsx`: avviso offline R2, chip (solo a modal chiuso), manutenzione combinata Drive + R2, prop `providerRequest` (`{ provider, action }`) e `onOpenArchive`.
- `src/App.jsx`: parametro `?settings=archive&provider=r2` consumato e rimosso come `googleDrive`; scorciatoia di onboarding.
- `src/onboarding.jsx`: **"Ho già un backup su Cloudflare R2"** nel passo Welcome (apre Settings › Cloud backup › R2 sull'anteprima di ripristino, senza chiave AI).
- `src/google-drive-storage.jsx`: senza sync attiva il pulsante **Attiva backup** è sostituito da "La sincronizzazione automatica ora usa Cloudflare R2." con link; con sync attiva compare "Questa sincronizzazione verrà sostituita da Cloudflare R2…" con **Migra a Cloudflare R2**; nota sul ripristino da Drive con R2 attivo.

### Deviazioni

- Il chip è un pulsante fisso in basso a destra renderizzato dalla modal Settings (sempre montata, possiede il controller), non accanto all'ingranaggio in `App.jsx`.
- La scorciatoia di onboarding compare sempre nel passo Welcome (che appare solo al primo avvio), non solo con archivio semanticamente vuoto.
- `test/google-drive-feature05-client.test.mjs` non ha richiesto adattamenti: testa il controller con `fetch` finto, e il ritiro è nel componente e nel server.

### Test

`test/cloudflare-r2-backup-client.test.mjs` (6: `formatTransfer` con casi limite, polling 1 s/15 s, anteprima e scelta distruttiva, risposta obsoleta, `requestClose`, azioni di ripristino, cambio di generazione, lettura fallita) e `test/cloudflare-r2-settings-client.test.mjs` (7, invariato): verdi. `npm run build` riuscito.

### Smoke manuale

**Non eseguito.** Lo smoke con Vite, fake S3 su loopback e due data dir, e le verifiche visive a 390×844 e 1280×720, richiedono una sessione interattiva con il browser e non sono stati fatti. Il comportamento di backend e controller è coperto dai test automatici, la resa visiva no.
