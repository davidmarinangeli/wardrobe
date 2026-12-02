# Feature 06 R2 — App desktop e documentazione operativa

Parte del piano [`cloudflare-r2-implementation.md`](cloudflare-r2-implementation.md). La finestra principale dell'app desktop mostra già la web UI, quindi sync, ripristino e progress bar arrivano dalla Feature 05. Questa feature aggiunge solo ciò che serve al **control panel** e al ciclo di vita del sidecar, poi scrive la documentazione. Le credenziali e la sezione `R2Section.jsx` sono del piano Settings (R2-S5): qui non si toccano.

Vincolo: i file in `desktop/` già modificati nel working tree (canale `dev-channel`) non vanno riscritti; le modifiche si aggiungono sopra.

## Desktop

- **Riepilogo nel control panel** (`desktop/src/sections/StatusSection.jsx`, `R2Section.jsx`): una riga "Cloud backup" che usa il comando `r2_status` di R2-S5 (`GET /api/cloudflare-r2/status` sul sidecar, filtrato). Mostra `Up to date · last backup 10:15`, `Uploading · 120/450 files · 85.3/312.0 MB · 2.4 MB/s`, `Restoring…`, `Paused: another computer updated the backup`, `Offline: changes are kept on this computer`. Polling ogni 2 s mentre il panel è visibile e c'è un trasferimento, ogni 15 s altrimenti, fermo a finestra nascosta. Il pulsante **Open in Wardrobe** apre la finestra principale su Settings › Cloud backup tramite un parametro di route già gestito dalla web UI (`?settings=archive&provider=r2`, consumato e rimosso come il parametro `googleDrive`). Nessuna azione di sync o ripristino nel panel: restano nella web UI, così c'è una sola implementazione delle conferme.
- `desktop/src/validation.js` / formatter: `formatTransferEn(transfer)`, equivalente inglese di `formatTransfer` (punto decimale), testato su gli stessi casi limite.
- **Aggiornamenti durante un ripristino** (`desktop/src/sections/UpdatesCard.jsx`, `commands.rs`): **Install & restart** è disabilitato quando `r2_status` riporta `restore` in corso (download o swap) o la manutenzione attiva, con la nota "A restore is in progress. Install the update when it finishes." Un upload in corso **non** blocca l'aggiornamento: il multipart riprende dopo il riavvio. Anche il check automatico all'avvio non installa mai da solo (comportamento già esistente).
- **Shutdown del sidecar**: test di lifecycle (modello dei test esistenti in `sidecar.rs`) con un server reale e il fake S3. Un upload multipart in corso viene interrotto dallo stop entro il timeout di shutdown (10 s), il sidecar esce con codice 0 e al riavvio il multipart riprende dalle parti confermate. Un riavvio dovuto a un salvataggio di configurazione durante il download di un ripristino lascia `restore.stage = interrupted` (riprendibile), mai un archivio misto.
- **Progresso nella taskbar/Dock (facoltativo, solo se semplice)**: `Window::set_progress_bar` di Tauri 2 sulla finestra principale, normale durante upload/download con percentuale sui byte, indeterminato durante lo swap, rimosso a fine operazione. Pilotato da un poll leggero del processo Rust (riusa `r2_status`), solo mentre un trasferimento è attivo. Se richiede permessi o API non disponibili sul target Windows/macOS, si salta e lo si annota qui.
- **Tray** (facoltativo): tooltip "Wardrobe · backup 27%" durante un trasferimento.
- `desktop/README.md`: sezione "Cloud backup (Cloudflare R2)": dove sta lo stato privato (`<app data>/data/.cloudflare-r2/`, mai importato da **Import existing data…**), il fatto che il ripristino su un PC nuovo passa da credenziali nel panel → web UI › Settings › Cloud backup › R2 › Ripristina, e che il canale `dev-channel` deve usare un prefisso diverso da quello di produzione (un solo writer per destinazione; altrimenti le due build vanno in `conflict` a vicenda).

## Documentazione

- **`docs/cloudflare-r2-operations.md`** (creato da R2-S6 del piano Settings per setup e test di connessione; questa feature aggiunge le sezioni):
  - *Cosa viene salvato*: stesso elenco di `docs/google-drive-operations.md` (allowlist), esclusioni (`.env`, `.google-drive/`, `.cloudflare-r2/`, `jobs/`, cache, temporanei);
  - *Come funziona il backup*: solo locale → R2, trigger, layout nel bucket (`wardrobe-r2.json`, `head.json`, `manifests/`, `objects/sha256/`) e perché non è navigabile a occhio, `r2-export` per una copia a mano, GC dopo 24 h, nessuno storico;
  - *Ripristino su un altro computer*: passi per il web e per il desktop, conferma, download senza blocco, attivazione automatica, ripresa dopo un'interruzione;
  - *Più computer*: un solo writer, cosa significa "La sincronizzazione è in pausa: un altro computer ha aggiornato il backup", le due scelte;
  - *Migrazione da Google Drive*: i due percorsi, cosa succede a Drive, il ripristino da Drive che resta disponibile;
  - *Costi e limiti*: free tier, classi di operazioni, stima di esempio, limiti per file e multipart, multipart incompleti abortiti dopo 7 giorni (valore confermato dallo spike);
  - *Recovery*: non cancellare `.cloudflare-r2/`; riaprire Settings; `recovery_required`.
- **`docs/google-drive-operations.md`**: in testa una nota "La sincronizzazione automatica è stata sostituita da Cloudflare R2" con il link; le sezioni esistenti restano valide per connessione, ripristino e sync già attive.
- **`AGENTS.md`**: le righe `CLOUDFLARE_R2_*` (R2-S6). Questa feature aggiunge al paragrafo Web UI che il tab **Cloud backup** ha due provider, la sync automatica è R2, Drive resta per ripristino e migrazione; e il sottocomando `r2-export` accanto a `import-data`.
- **`README.md`**: menzione breve del backup su Cloudflare R2 e del ripristino su un altro PC.
- **`.env.example`**: nessuna variabile nuova oltre a quelle di R2-S6.

## Criteri di accettazione

- `cargo test` e `cd desktop && npm test` verdi. I test del panel coprono la riga di stato (tutti gli stati della busta) e il blocco di Install & restart durante un ripristino.
- Il test di lifecycle con upload interrotto e ripreso passa, entro il timeout di shutdown.
- Ogni passo della guida corrisponde a un testo reale della UI (controllo manuale incrociato con la Feature 05). Nessun valore reale negli esempi.
- Smoke manuale sull'app desktop di test (`dev-channel`) su Windows e macOS, con un bucket di prova e un prefisso dedicato: backup iniziale con progresso visibile nella finestra principale e nel panel, ripristino su una seconda data dir (o una seconda macchina), conflitto tra le due, aggiornamento bloccato durante il ripristino. Lo smoke è dichiarato come eseguito solo se lo è davvero.

## Note di implementazione

### Desktop (aggiunte sopra il canale `dev-channel`, nessun file riscritto)

- `desktop/src/sections/CloudBackupCard.jsx` (nuovo): `useR2BackupStatus(running)` (polling di `r2_status` ogni 2 s durante un trasferimento, 15 s altrimenti, fermo a finestra nascosta) e la riga **Cloud backup** con **Open in Wardrobe**.
- `desktop/src/sections/StatusSection.jsx`: monta la card e passa `restoreBusy` a `UpdatesCard`.
- `desktop/src/sections/UpdatesCard.jsx`: **Install and restart** (e "Install anyway") disabilitati durante un ripristino o la manutenzione, con "A restore is in progress. Install the update when it finishes.". Un upload non blocca.
- `desktop/src/validation.js`: `formatTransferEn`, `formatR2BytesEn`, `r2BackupSummary`, `r2RestoreBusy`, `r2TransferRunning`.
- `desktop/src/api.js`: `openWardrobe(section?)`.
- `desktop/src-tauri/src/windows.rs`: `wardrobe_section_url(port, section)` (allowlist: solo `cloud-backup` → `?settings=archive&provider=r2`) e `open_wardrobe_section`; `open_wardrobe` invariato per gli altri chiamanti.
- `desktop/src-tauri/src/commands.rs`: `open_wardrobe(app, section: Option<String>)`. Deviazione: argomento opzionale sul comando esistente invece di un comando nuovo, così non servono permessi, `build.rs` o capability nuovi.
- `desktop/src/styles.css`: classi `status-warn|error|muted|busy`.
- `r2_status` già filtrava `backup`, `restore`, `maintenance`, `archiveGeneration`: nessuna modifica.

### Saltati

- **Progresso nella taskbar/Dock** e **tooltip del tray**: non fatti. Richiederebbero un poll lato Rust e test GUI su entrambe le piattaforme; facoltativi nel piano.
- **Test di lifecycle in `sidecar.rs`**: sostituito da `test/cloudflare-r2-shutdown.test.mjs`, che usa lo stesso `scripts/server.mjs` del sidecar con il fake S3: chiusura durante un multipart in meno di 10 s, riavvio, ripresa dalle parti confermate (stesso `UploadId`). Il caso "riavvio durante il download di un ripristino → `interrupted`" è in `test/cloudflare-r2-restore-crash.test.mjs`.

### Documentazione

`docs/cloudflare-r2-operations.md` (sezioni 5–11: cosa viene salvato, come funziona il backup, ripristino, più computer, migrazione da Drive, costi e limiti, recovery), `docs/google-drive-operations.md` (nota in testa), `AGENTS.md` (paragrafo R2 e `r2-export`), `README.md`, `desktop/README.md` (sezione "Cloud backup (Cloudflare R2)"). I testi della guida sono quelli della UI della Feature 05 (controllati sul codice, non su una UI in esecuzione).

### Test

`cd desktop && npx vitest run`: 5 file, 63 test verdi (nuovo `test-ui/cloud-backup.test.jsx`, 5 test: tutti gli stati della riga, formatter inglese, link, blocco dell'aggiornamento). `cd desktop && node --test test/*.test.mjs`: 18/19, l'unico fallimento (`release.yml builds both targets…`) è preesistente e si ripete su `HEAD` pulito (fine riga CRLF del workflow nel checkout Windows). `cargo test` (in `desktop/src-tauri`, con `CARGO_TARGET_DIR` separato perché `target/debug/wardrobe-desktop.exe` era bloccato dall'app desktop in esecuzione): lib 87, `desktop_log` 3, `import_data` 1, `sidecar_lifecycle` 13, tutti verdi (1 ignorato in `tailscale_cli`, come prima); nuovo test Rust `windows::tests::section_links_are_an_allowlist`.

### Smoke manuale

**Non eseguito** né su Windows né su macOS: richiede l'app desktop di test con GUI interattiva e un bucket reale (che non era configurato nel `.env`).
