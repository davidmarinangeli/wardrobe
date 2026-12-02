# Feature 03 Backup locale — Import core, `import-data` esteso, `backup-inspect`

Parte del piano [`local-backup-implementation.md`](local-backup-implementation.md). Presuppone le feature [01](local-backup-feature-01.md) e [02](local-backup-feature-02.md): leggere le loro sezioni "Interfacce consegnate". Consegna la libreria di import, l'estensione di `import-data` (a server fermo) e il sottocomando `backup-inspect`. Nessuna rotta HTTP.

## File

### nuovo `scripts/local-backup-import.mjs`

- **`inspectBackup({ from, passphrase })`** → `{ backup, archive, settings }` nella forma dello stdout di `backup-inspect` (piano principale). Apre lo zip, legge e valida `backup.json`, controlla che ogni voce del manifest esista nello zip con la dimensione dichiarata e che sotto `data/` non ci siano voci extra. Non legge i media. `archive.aiMode` viene da `data/ai-mode.json` se presente (un import può portare l'app da TEST a PROD: va mostrato). Impostazioni: legge `settings/config.json` (dimensione e hash del manifest, poi `portableValueError` per chiave → `settings.invalid`); con i segreti presenti `passphrase` vale `"required"` senza passphrase, `"valid"` se la busta si decifra; passphrase errata → `passphrase_invalid`.
- **`readBackupSettings({ from, passphrase })`** → `{ config, secrets }` già normalizzati (`normalizePortableSettings`). `from` è lo zip **oppure** una cartella che contiene `backup.json` e le voci `settings/config.json` / `settings/secrets.json` già estratte (la userà la Feature 06, che elimina lo zip dopo l'estrazione): stessi controlli di dimensione e hash contro il manifest nei due casi. `secrets` è `{}` se la busta manca; se c'è e la passphrase manca → `passphrase_required`. Dopo la decifratura i nomi dei segreti devono coincidere con `manifest.settings.secrets.names` (il manifest non è coperto dall'AAD) → altrimenti `backup_invalid`.
- **`extractBackup({ from, targetDir, signal, onProgress })`** → `{ manifest, inventory, files, bytes }`. `targetDir` non deve esistere: viene creata (`0700`). Estrae ogni voce `data/<path>` del manifest in `targetDir/<path>` con verifica dimensione + SHA-256 (`extractTo`), fasi `extracting` → `verifying`. **Senza rileggere i media**: a fine estrazione si chiama `buildArchiveInventory(targetDir, { hashCache })` con un `hashCache` riempito dai digest appena verificati da `extractTo` (serve a confermare che l'insieme dei file sul disco sia esattamente quello del manifest, confrontato come mappa `percorso → { size, sha256 }`), poi `validateArchiveSnapshot({ catalogDir: targetDir, inventory })` per le forme dei cataloghi e i riferimenti ai media (`backup_invalid` con gli errori). Su errore o abort elimina `targetDir`. Il progresso avanza per file anche in verifica (almeno una riga ogni 5 s).
- **`applySettingsToEnvFile({ root, settings, groups, env = process.env })`** → `{ applied, skipped, shadowed, content, removed }`. Per ogni gruppo richiesto: prende le chiavi del gruppo presenti nel backup (configurazione e, se decifrati, segreti); un gruppo senza chiavi → `skipped` (`reason: "empty"`); un valore non valido nel gruppo → gruppo saltato (`reason: "invalid"`). Scrittura unica con `updateEnvFile(root, { set })`. `shadowed`: chiavi scritte in `.env` ma oscurate da un valore diverso in `env` che non viene da `.env` (stesso criterio dell'API Settings R2: leggere come lo calcola `cloudflare-r2-settings-api.mjs` e riusarlo). Restituisce `content`/`removed` per `onEnvSaved` (lo userà la Feature 06). Rifiuta con `managed_by_desktop` se `WARDROBE_MANAGED_CONFIG` è attivo.
- **`runBackupInspectCli(argv, io)`**: contratto nel piano principale. `--settings-out <file>` solo con `WARDROBE_MANAGED_CONFIG=1` (altrimenti `invalid_request`, uscita 2), file creato con `wx`/`0600` (se esiste: `target_exists`, uscita 3), contenuto `{ "config": {…}, "secrets": {…} }`; se la passphrase manca o è errata il file non viene creato.

### `scripts/data-import.mjs` (esteso, compatibile)

`importDataFolder({ from, to, replace, now, settings, passphrase, root, onProgress })`:

- `from` cartella: comportamento attuale. `from` file `.zip`: backup.
- **Percorso backup, una sola copia**: lo staging accanto al target (`.<base>.import-<stamp>`) riceve direttamente l'estrazione (`extractBackup` in una sottocartella), al posto di `createArchiveSnapshot`. Il resto del flusso (target popolato → `target_populated` salvo `replace`; spostamento in `<to>.before-import-<stamp>`; rename; ripristino del target se il rename fallisce) resta identico. Rifattorizzare `importDataFolder` in "prepara lo staging" + "metti al posto" senza cambiare gli esiti del percorso cartella.
- **Controllo dello spazio** prima di estrarre (`insufficient_space`).
- **Generazione** (contratto 9): se il target esisteva e conteneva un archivio (`library.json` o `archive-metadata.json`), prima del rename si chiama `transformRestoredArchive(staged, target)` (da `archive-transaction.mjs`: legge il vecchio archivio solo con `catalogGeneration`, che restituisce 0 su qualunque errore, quindi un target parziale o non valido non la fa fallire). Dopo la trasformazione cambiano solo `archive-metadata.json` e `browser-state.json`: si ricalcolano dimensione e hash di quei due file nell'inventario, senza rileggere i media. Vale per entrambe le sorgenti (cartella e backup). Con target assente o vuoto la copia resta fedele byte per byte. Il riepilogo riporta `archiveGeneration` finale, e `files`/`bytes` sono quelli dell'inventario finale messo al suo posto.
- **Impostazioni** (`--settings apply`, default `skip`): la passphrase viene verificata e le impostazioni lette **prima** di toccare il target (passphrase errata = nulla cambia); `applySettingsToEnvFile` gira **dopo** che i dati sono al loro posto. `--settings-groups` limita i gruppi (default: tutti quelli presenti). Con una cartella come sorgente `--settings apply` → errore d'uso. Se la scrittura di `.env` fallisce dopo l'import dei dati: uscita 0 con `settings.skipped` valorizzato (`reason: "write_failed"`) e un avviso in `warnings`; i dati non si annullano.
- **Riepilogo**: i campi attuali più `source`, `archiveGeneration`, `settings` (piano principale). I consumatori esistenti (`parse_import_output` in `sidecar.rs`, con `#[serde(default)]`) ignorano i campi nuovi.
- `--passphrase-stdin`, `--root`, `--progress` (fasi `extracting`, `verifying`, `placing`) come da contratto. `IMPORT_DATA_HELP` aggiornato.

### `scripts/server.mjs`

Dispatch di `backup-inspect`, righe d'uso.

## Note

- Dopo un import a server fermo con `--replace`, `.google-drive/`, `.cloudflare-r2/` e `jobs/` restano nella cartella `before-import`: nessuna sync riparte (contratto 7). Non cambiare questo comportamento.
- Il comando non può sapere con certezza se un server sta usando `<dataDir>`: l'help continua a dire di fermarlo. Su Windows un file aperto fa fallire il rename (`target_busy`, già gestito). Su macOS/Linux il rename riesce anche a server acceso: come difesa in più, prima di toccare il target il comando rifiuta con `archive_maintenance` se `<target>/.google-drive/archive-coordination/` contiene un file di manutenzione o un lease di un pid vivo (leggere come li valuta `archive-coordinator.mjs` e riusare le sue funzioni, esportando ciò che serve senza cambiarne il comportamento).
- Limite preesistente, da non peggiorare: `--replace` su un target con un journal di ripristino interrotto sposta da parte un archivio misto (resta recuperabile rimettendo la cartella al suo posto, perché i journal usano percorsi assoluti).
- Uno zip scompattato a mano non ha più il manifest accanto ai dati utili: si importa con `--from <cartella>/data` (percorso cartella). Se `--from` è una cartella che contiene `backup.json` e `data/`, il comando risponde con un errore d'uso che indica quel percorso.

## Criteri di accettazione

- Roundtrip con la fixture della Feature 02: `export-data` → `import-data --from <zip> --to <vuoto>` → `buildArchiveInventory` identico all'originale; nessuna cartella di staging residua.
- Target con archivio di generazione 9, backup con generazione 3, `--replace` → generazione finale ≥ 10, `browser-state.json` sigillato, archivio valido; i dati precedenti sono in `before-import-<stamp>` completi di `.google-drive/` e `jobs/`.
- Senza `--replace` su target popolato → uscita 3, target intatto, nessuno staging residuo.
- Zip ostili (riusare i costruttori dei test della Feature 01) più: voce `data/` non elencata nel manifest, file elencato ma mancante, hash errato, backup coerente con il proprio manifest ma con un catalogo che cita un media assente (archivio non valido) → uscita 2, target intatto.
- `--settings apply` con busta e passphrase corretta scrive in un `.env` temporaneo solo le chiavi dei gruppi richiesti; i valori sentinella non compaiono in stdout/stderr; passphrase errata → uscita 2 e target intatto; `WARDROBE_MANAGED_CONFIG=1` → `managed_by_desktop`.
- Backup il cui `settings/config.json` è stato modificato dopo l'export: hash diverso dal manifest → `backup_invalid`; manifest e configurazione entrambi alterati con segreti presenti → la decifratura fallisce (AAD).
- `backup-inspect`: riepilogo corretto senza passphrase (`"required"`), con passphrase corretta (`"valid"`), errata (uscita 2); `--settings-out` fuori dalla modalità managed → errore, file non creato; in modalità managed il file ha i valori attesi e stdout non contiene segreti.
- I test esistenti di `import-data` (`test/desktop-feature02.test.mjs` e simili) passano; se uno fissa la generazione dopo `--replace`, va aggiornato e il cambio motivato qui sotto.
- `npm test` e `npm run build` verdi.

## Test

`test/local-backup-import.test.mjs`, estensioni mirate ai test di `import-data`.

## Interfacce consegnate alle feature 04 e 06

_Da compilare a fine implementazione: firme effettive, forma del riepilogo, righe di progresso, eventuali test esistenti aggiornati e perché._
