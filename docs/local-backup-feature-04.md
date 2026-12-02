# Feature 04 Backup locale — App desktop

Parte del piano [`local-backup-implementation.md`](local-backup-implementation.md). Presuppone le feature [01](local-backup-feature-01.md)–[03](local-backup-feature-03.md): leggere le loro sezioni "Interfacce consegnate". Consegna export e import dal control panel dell'app desktop (Settings › Storage). Non tocca il server né la web UI.

Leggere prima: `desktop/README.md`, `desktop/src-tauri/src/lib.rs` (`import_data`, `with_server_stopped`), `sidecar.rs` (`build_env`, `run_import_data`, `parse_import_output`, `IMPORT_TIMEOUT`), `commands.rs` (`data_import`, `pick_directory`), `secrets.rs`, `config.rs` (`ConfigPatch`, `apply`, `validate_overrides`), `desktop/src/sections/StorageSection.jsx`, `desktop/src/api.js`, i test in `desktop/test-ui/` e `desktop/src-tauri/tests/import_data.rs`.

## Comportamento

### Export (il server resta acceso)

1. Card **Export backup** in Storage: caselle "Include settings" e "Include API keys and tokens" (la seconda abilita due campi passphrase, minimo 12 caratteri, con conferma), pulsante "Export backup…".
2. Dialogo nativo "Salva" (`pick_backup_destination`, nome proposto `wardrobe-backup-<data>.zip`).
3. Rust esegue `export-data --to <file> --data-dir <dataDir> --source desktop --force --progress [--settings] [--secrets --passphrase-stdin]` con il binario Node del sidecar e l'ambiente `sidecar::build_env(inherited, &config, &secrets)` (config e segreti reali: è così che la CLI vede le impostazioni con i nomi delle variabili). `--force` perché il dialogo ha già chiesto conferma della sovrascrittura. La passphrase passa su stdin (pipe), mai in argv o nell'ambiente.
4. Esito nella card: file, numero di file, dimensione, impostazioni incluse (nomi delle chiavi, mai valori), oppure l'errore con l'elenco (`archive_invalid`).

### Import (a server fermo, flusso esistente esteso)

1. La card **Import existing data** offre due pulsanti: "Import backup file…" (`pick_backup_file`, filtro `.zip`) e "Import data folder…" (attuale).
2. Per uno zip, prima di fermare il server: `backup-inspect --from <zip>` → la card mostra data del backup, versione dell'app, file e dimensione, modalità AI contenuta (`aiMode`), e se ci sono impostazioni: i valori non segreti chiave per chiave, i nomi dei segreti, una casella per gruppo (AI, Google Drive, Cloudflare R2) e il campo passphrase se servono i segreti.
3. Alla conferma, se sono state scelte impostazioni: `backup-inspect --from <zip> --passphrase-stdin --settings-out <file temporaneo>` (file in una directory privata dell'app, letto e cancellato subito; passphrase errata = si resta nella card, nulla è cambiato). Rust valida la mappatura (sotto) **prima** di fermare il server: un gruppo non valido viene deselezionato con il motivo.
4. `with_server_stopped`: `import-data --from <zip> --to <dataDir> [--replace] --progress` (mai `--settings apply`: `.env` non esiste per l'app). Esiti come oggi (`imported`, `targetPopulated` → Replace, `failed`).
5. Solo dopo un import riuscito, **dentro la stessa chiusura di `with_server_stopped`** (che riavvia il server all'uscita: le impostazioni devono essere già scritte): applicazione delle impostazioni scelte a `config.json` e al keychain, un gruppo alla volta, tramite una funzione pura su configurazione e store (non il comando `set_config`, che riavvierebbe il server e prenderebbe il lock del ciclo di vita). Un errore del keychain su un gruppo non annulla gli altri e viene riportato ("Data imported. Cloudflare R2 settings were not applied: …"). Il server riparte poi con la nuova configurazione.
6. Testo dopo l'import: Google Drive va ricollegato e il backup Cloudflare R2 va riattivato da Wardrobe › Settings › Cloud backup (contratto 7).

## File

- **`desktop/src-tauri/src/sidecar.rs`**: `export_data_args`, `backup_inspect_args`, estensione di `import_data_args` (nessun flag nuovo per le cartelle); `ExportOutcome` (`Exported { to, files, bytes, zip_bytes, settings }` | `Failed { exit_code, code, message, errors }`), `InspectOutcome`; parser degli output sul modello di `parse_import_output` (campi nuovi di `import-data` con `#[serde(default)]`); un runner comune che scrive opzionalmente una riga su stdin e poi lo chiude, legge stdout, e legge stderr **riga per riga** separando le righe `{"progress":…}` (inoltrate a una callback) dal resto. **Timeout di inattività** al posto del totale: il processo viene ucciso se non arrivano righe di progresso per `IMPORT_IDLE_TIMEOUT` (5 minuti); resta un tetto totale largo (6 ore). La CLI garantisce almeno una riga ogni 5 s (piano principale). `run_import_data` **mantiene la firma attuale** come wrapper del runner nuovo (`tests/import_data.rs` la chiama direttamente e deve compilare invariato) e passa `--progress`.
- **`desktop/src-tauri/src/backup.rs`** (nuovo): `PortableSettings { config: BTreeMap, secrets: BTreeMap }` letto dal file di `--settings-out`; `plan_settings(&DesktopConfig, &PortableSettings, groups)` → `SettingsPlan { patch: ConfigPatch, secrets: Vec<(name, value)>, r2_credentials: Option<(id, secret)>, skipped: Vec<(group, reason)> }` secondo la tabella "Mappatura sul desktop" del piano principale; `apply_settings(app/state, plan)` → esito per gruppo. Regole: `AI_PROVIDER` fuori da `PROVIDERS` → gruppo `ai` saltato; chiavi di configurazione `ai` diverse da `AI_PROVIDER` → unite agli `overrides` esistenti (sostituzione per chiave) e validate con `validate_overrides`; gruppo `google-drive` → `client_id`, `folder_id` (+ secret), `redirect_uri` invariato, validato con `validate_drive`; gruppo `cloudflare-r2` → patch validata con `validate_r2`, credenziali solo in coppia. Costanti dei nomi verificate contro `shared/fixtures/portable-settings.json` in un test Rust (parità con JS, come la fixture R2).
- **`desktop/src-tauri/src/lib.rs`**: `export_data(app, to, options)` (server acceso), `inspect_backup(app, from, passphrase, with_settings)`, `import_data` esteso (`from` cartella **o** file `.zip`; oggi rifiuta ciò che non è una cartella) con applicazione delle impostazioni dopo l'import. Log dell'app: mai valori, solo nomi di gruppi.
- **`desktop/src-tauri/src/commands.rs`** + registrazione in `lib.rs` e, se serve, `capabilities/control.json`: `data_export`, `backup_inspect`, `data_import` (firma estesa con `settings: Option<{ groups, passphrase }>`), `pick_backup_file`, `pick_backup_destination` (dialoghi lato Rust come `pick_directory`, con `blocking_pick_file`/`blocking_save_file` di `tauri-plugin-dialog`: il frontend non ha permessi di dialogo). Progresso: evento `backup-progress` emesso con `app.emit`, come l'evento esistente dello stato del server (verificarne il nome e lo schema d'uso nel pannello).
- **`desktop/src/api.js`**, **`desktop/src/sections/StorageSection.jsx`** (+ `styles.css` se serve): le due card, in inglese, con gli stati: in corso con progresso (file e byte), riuscito, `targetPopulated` → Replace, fallito con elenco errori, passphrase errata. Le viste pure degli esiti vanno esportate per i test, come `ImportResult`.
- **`desktop/README.md`**: sezione breve "Backup file export and import".

## Note

- `is_empty_wardrobe` continua a decidere il `replace` implicito sullo scheletro del primo avvio.
- La passphrase vive solo nello stato del componente e nella chiamata; non va salvata in `config.json`, nei log o nello stato Rust oltre la durata del comando.
- Il file di `--settings-out`: nome casuale in una sottocartella privata della directory di configurazione dell'app (non nella temp di sistema), cancellato in ogni ramo d'uscita (anche di errore).
- Il canale `dev-channel` (porta 5183, keychain separato) non richiede nulla di specifico: la mappatura passa da `DesktopConfig`.

## Criteri di accettazione

- Test Rust (unità): `export_data_args`/`backup_inspect_args`/`import_data_args`; parser degli esiti (successo, uscita 2 con `errors`, uscita 3, output malformato); separazione delle righe di progresso; `plan_settings` per ogni gruppo, per valori non validi, per `GEMINI_API_KEY_PROD`, per override esistenti; parità con la fixture JSON; nessun valore segreto in `Debug`/log degli esiti (sentinella).
- Test Rust (integrazione, sul modello di `tests/import_data.rs`, saltato se il binario Node o il bundle non sono disponibili): export reale di una fixture, `backup-inspect`, import dello zip in una directory vuota e con `--replace`.
- Test dei due versi tra web e desktop (verifica decisiva del piano principale), in `test/` alla radice o nell'integrazione Rust: (a) backup creato con `export-data --settings --secrets` da un `.env` temporaneo → `backup-inspect --settings-out` in modalità managed → `plan_settings` produce patch e segreti attesi; (b) backup creato con un ambiente come quello di `build_env` (managed, nessun `.env`) → `import-data --settings apply` senza modalità managed scrive le chiavi attese in un `.env` temporaneo.
- Test UI (`desktop/test-ui/`, vitest): viste degli esiti di export e import, flusso passphrase, deselezione di un gruppo non valido.
- Con `MemorySecretStore`: dopo `apply_settings` il keychain di prova contiene le chiavi attese e `config.json` i valori attesi; un errore iniettato su un gruppo lascia applicati gli altri.
- `cd desktop && npm test` verde; `cargo test` in `desktop/src-tauri` verde (se `cargo` non è disponibile nell'ambiente, scriverlo qui sotto insieme a ciò che non è stato eseguito). `npm test` alla radice ancora verde.

## Interfacce consegnate

_Da compilare a fine implementazione: comandi Tauri effettivi e loro payload, meccanismo del progresso, test non eseguiti e perché._
