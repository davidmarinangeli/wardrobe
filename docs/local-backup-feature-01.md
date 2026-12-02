# Feature 01 Backup locale — Formato, cifratura, impostazioni portabili

Parte del piano [`local-backup-implementation.md`](local-backup-implementation.md): leggere prima quel documento (contratto di prodotto, formato, contratti condivisi). Questa feature consegna solo **moduli puri** e la loro verifica: nessuna rotta, nessun sottocomando, nessuna lettura dell'archivio reale.

## Dipendenze nuove

`yazl` e `yauzl`, versione **esatta** in `package.json` e `package-lock.json` (al 2026-12-02: `yazl` 3.3.1, `yauzl` 3.4.0; controllare con `npm view <pkg> version time` e non scegliere una versione pubblicata da meno di due settimane). Prima di scrivere codice leggere i README delle versioni installate in `node_modules/`: l'API usata sotto (`addReadStreamLazy`, `end(options, calculatedTotalSizeCallback)`, `strictFileNames`, `lazyEntries`, `validateEntrySizes`) va confermata lì, non a memoria.

Verificare che il bundle del sidecar le includa senza moduli nativi: `cd desktop && npm run bundle-server` (annotare la dimensione prima/dopo in fondo a questo documento). Se `desktop/node_modules` non è installato, `npm ci` in `desktop/` prima; se non è possibile, annotarlo.

## File

### `shared/portable-settings.mjs` (puro, importabile anche dal frontend)

- `PORTABLE_CONFIG_KEYS` (congelato), per gruppo:
  - `ai`: `AI_PROVIDER`, `OPENAI_VISION_MODEL`, `OPENAI_IMAGE_MODEL`, `OPENAI_IMAGE_QUALITY`, `OPENAI_IMAGE_ROUTE`, `OPENAI_RESPONSES_MODEL`, `OPENAI_IMAGE_INPUT_FIDELITY`, `OPENAI_GARMENT_MODEL`, `OPENAI_MODELED_MODEL`, `OPENAI_MODELED_PREMIUM_MODEL`, `OPENAI_MODELED_QUALITY`, `OPENAI_MODELED_PREMIUM_QUALITY`, `OPENAI_JUDGE_MODEL`, `OPENROUTER_VISION_MODEL`, `OPENROUTER_IMAGE_MODEL`, `OPENROUTER_IMAGE_QUALITY`, `OPENROUTER_GARMENT_MODEL`, `OPENROUTER_MODELED_MODEL`, `OPENROUTER_MODELED_QUALITY`, `OPENROUTER_MODELED_PREMIUM_MODEL`, `OPENROUTER_MODELED_PREMIUM_QUALITY`, `OPENROUTER_SUGGESTIONS_MODEL`, `GEMINI_VISION_MODEL`, `GEMINI_IMAGE_MODEL`, `GEMINI_IMAGE_SIZE`, `GEMINI_MODELED_MODEL`, `GEMINI_MODELED_PREMIUM_MODEL`, `GEMINI_SUGGESTIONS_MODEL`, `GEMINI_JUDGE_MODEL`, `MINIMAX_IMAGE_MODEL`, `MINIMAX_GARMENT_MODEL`, `MINIMAX_MODELED_MODEL`, `MINIMAX_MODELED_PREMIUM_MODEL`, `MINIMAX_IMAGE_RESPONSE_FORMAT`, `MINIMAX_IMAGE_ASPECT_RATIO`, `MINIMAX_PROMPT_OPTIMIZER`, `MINIMAX_IMAGE_SEED`. L'elenco è il risultato di un grep del 2026-12-02: va riconfermato con il test di classificazione (sotto).
  - `google-drive`: `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_FOLDER_ID`.
  - `cloudflare-r2`: `CLOUDFLARE_R2_ACCOUNT_ID`, `CLOUDFLARE_R2_JURISDICTION`, `CLOUDFLARE_R2_BUCKET`, `CLOUDFLARE_R2_PREFIX`.
- `PORTABLE_SECRET_KEYS`: `ai` → `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY_TEST`, `GEMINI_API_KEY_PROD`, `MINIMAX_API_KEY`; `google-drive` → `GOOGLE_DRIVE_CLIENT_SECRET`; `cloudflare-r2` → `CLOUDFLARE_R2_ACCESS_KEY_ID`, `CLOUDFLARE_R2_SECRET_ACCESS_KEY`.
- `NEVER_PORTABLE_PATTERNS`: `WARDROBE_*`, `NODE_*`, `*_API_BASE_URL`, `CLOUDFLARE_R2_ENDPOINT`, `GOOGLE_DRIVE_REDIRECT_URI`, `GEMINI_API_KEY` (legacy: gestita da `normalizePortableSettings`).
- `SETTINGS_GROUPS = ["ai", "google-drive", "cloudflare-r2"]`, `groupOfKey(key)`, `classifySettingKey(key)` → `"config" | "secret" | "never" | "unknown"`.
- `portableValueError(key, value)` → `null` oppure un codice (`not_a_string`, `empty`, `multiline`, `too_long`, `invalid_value`). Regole: stringa, non vuota, nessun `\r`, `\n`, `\0`, al massimo 512 caratteri (4096 per i segreti). `upsertEnvValues` scrive i valori senza virgolette e `parseEnv` li reinterpreta, quindi sono `invalid_value` anche: spazi iniziali o finali, il carattere `#`, una virgoletta (`"`, `'`, `` ` ``) iniziale. Un test verifica per ogni chiave che `parseEnvContent(upsertEnvValues("", { KEY: v }))[KEY] === v` per i valori accettati. `AI_PROVIDER` ∈ `openai|openrouter|gemini|minimax`; chiavi R2 con le regole di `shared/cloudflare-r2-config.mjs` (riusare le sue funzioni, non copiarle); `GOOGLE_DRIVE_FOLDER_ID` 5–200 caratteri di `[A-Za-z0-9_-]` e `GOOGLE_DRIVE_CLIENT_ID` senza spazi, al massimo 512 (le regole di `validate_drive` in `desktop/src-tauri/src/config.rs` e di `scripts/google-drive-auth.mjs`: leggerle e allinearsi).
- `normalizePortableSettings({ config, secrets })` → `{ config, secrets, dropped: [{ key, reason }] }`: tiene solo le chiavi dell'allowlist con valore valido, sposta il legacy `GEMINI_API_KEY` su `GEMINI_API_KEY_PROD` quando quest'ultima manca, ordina le chiavi.
- `shared/fixtures/portable-settings.json`: le tre liste e i gruppi, più casi `valid`/`invalid` del validatore. Un test JS verifica che la fixture coincida con il modulo (la Feature 04 la userà dal lato Rust).

### `scripts/local-backup-format.mjs` (nessun I/O)

- Costanti: `BACKUP_FORMAT = "wardrobe-backup"`, `BACKUP_VERSION = 1`, `MANIFEST_ENTRY = "backup.json"`, `DATA_PREFIX = "data/"`, `CONFIG_ENTRY = "settings/config.json"`, `SECRETS_ENTRY = "settings/secrets.json"`, `MAX_MANIFEST_BYTES = 16 MiB`, `MAX_BACKUP_FILES = 50_000`, `MAX_SETTINGS_BYTES = 256 KiB`.
- `LocalBackupError extends Error` con `code`, `status` (HTTP), `exitCode` (CLI), `retryable`, `details`; `LOCAL_BACKUP_ERRORS` (codice → `{ message, status, exitCode, retryable }`) che implementa **la tabella dei codici del piano principale**, con messaggi italiani curati; `localBackupSafeError(error)` → busta `{ code, message, retryable }` (un errore sconosciuto diventa `internal_error`, senza dettagli).
- `createManifest({ backupId, createdAt, appVersion, source, archiveGeneration, inventory, settings })` e `validateManifest(value)` (schema rigido: tipi, limiti (`backup_too_large` oltre `MAX_BACKUP_FILES`), ogni percorso `safeArchivePath` + `isAllowedArchivePath` + `portablePathError`, nessun duplicato (un `Set`), ordinamento verificato come fa `validInventory` in `archive-transaction.mjs` (confronto `localeCompare(…, "en") <= 0`: un backup arriva da un'altra macchina, dove ICU può ordinare in modo leggermente diverso — non pretendere un ordine più stretto di quello), somme `files`/`bytes` coerenti, `settings` con percorsi fissi; `version` diversa o `encryption` non nullo → `backup_unsupported`).
- `manifestByteLength(manifest)`: lunghezza in byte della serializzazione canonica (`serializeManifest`), che deve essere **indipendente dal valore degli hash** (64 caratteri esadecimali fissi): la Feature 02 calcola `Content-Length` prima di conoscere gli hash dei media.
- `backupFileName(date)` → `wardrobe-backup-YYYYMMDD-HHmmss.zip` (ora locale).
- `portablePathError(path)` e `portablePathsError(paths)` (regole dei nomi portabili del piano principale, compresi i duplicati case-insensitive).

### `scripts/local-backup-secrets.mjs`

- `SCRYPT_PARAMS = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }`, chiave 32 byte, salt 16 byte, IV 12 byte casuali.
- `passphraseError(passphrase)` → `null | "passphrase_required" | "passphrase_weak"` (NFC, minimo 12 caratteri).
- `secretsAad({ backupId, configSha256 })`.
- `encryptSecrets({ values, passphrase, aad })` → busta (asincrona: usare `crypto.scrypt`, non la variante sync, che bloccherebbe il server per centinaia di millisecondi).
- `decryptSecrets({ envelope, passphrase, aad })` → `values`. Valida la forma della busta e accetta **solo** `SCRYPT_PARAMS` esatti (altrimenti `backup_unsupported`); tag errato → `passphrase_invalid`. Il risultato passa da `portableValueError`: una chiave fuori allowlist o un valore non valido dentro la busta → `backup_invalid`.

### `scripts/local-backup-zip.mjs`

- `writeBackupZip({ output, entries, signal, onProgress })`: `entries` è una lista ordinata di `{ name, size, open() }` dove `open()` restituisce uno stream leggibile (lazy: mai più di un file aperto, niente `EMFILE` con 30.000 voci). Tutte le voci `compress: false`, `mtime` fisso (determinismo), Zip64 automatico. `onProgress({ doneFiles, doneBytes })`. Un errore di una voce o un `signal` abortito distrugge l'output **senza** scrivere la directory centrale. Risolve con `{ bytes }`.
- `backupZipSize(entries)` → dimensione finale esatta dello zip (da `yazl`), usata per `Content-Length` e per il controllo dello spazio.
- `openBackupZip(file)` → `{ entries: Map<name, { size, compressedSize, method, encrypted }>, readBuffer(name, { maxBytes }), extractTo(name, destination, { size, sha256, signal }), close() }`. Rifiuta all'apertura (`backup_invalid`): voci con metodo diverso da STORE, cifrate, con nomi non validi (`strictFileNames`), duplicate, directory, più di `MAX_BACKUP_FILES + 3` voci. `extractTo` scrive con flag `wx`, verifica dimensione e SHA-256 durante lo streaming ed elimina il file parziale in caso di errore.

## Criteri di accettazione

- Roundtrip zip in una directory temporanea: voci da 0 byte, da 1 byte e da alcuni MiB; `backupZipSize` uguale ai byte realmente scritti; lo zip prodotto si apre con `openBackupZip` e ogni voce estratta coincide.
- Un file sintetico oltre 4 GiB **non** va creato nei test: il percorso Zip64 si copre forzando `forceZip64Format` (se l'API lo consente) su un archivio piccolo.
- Zip ostili costruiti nel test (anche a mano, byte per byte): nome con `../`, percorso assoluto, backslash, voce compressa (deflate), voce cifrata, voce con attributi di symlink (`externalFileAttributes` con `S_IFLNK`), voce duplicata, dimensione dichiarata diversa → `backup_invalid`, nessun file scritto fuori dalla directory di estrazione.
- `validateManifest` rifiuta: percorsi fuori allowlist (`.env`, `.google-drive/x`, `jobs/x`), `a.png` + `A.png`, `imported/CON.png`, `imported/a:b.png`, segmento con spazio finale, ordinamento errato, somme incoerenti, `version: 2`, `encryption` non nullo.
- Segreti: roundtrip; passphrase errata → `passphrase_invalid`; AAD diverso → `passphrase_invalid`; busta con `N` diverso → `backup_unsupported` **senza** eseguire scrypt; passphrase di 11 caratteri → `passphrase_weak`; la stessa passphrase in forma NFD decifra una busta creata in NFC.
- Test di classificazione: uno script nel test estrae le chiavi `[A-Z][A-Z0-9_]+` lette tramite `setting("…")`, `env.…`, `env["…"]`, `process.env.…` nei file di `scripts/` e `shared/`; ognuna deve avere `classifySettingKey(key) !== "unknown"`. Per non perdere i nomi costruiti con template literal, il test raccoglie anche ogni stringa letterale che inizia con `OPENAI_`, `OPENROUTER_`, `GEMINI_`, `MINIMAX_`, `GOOGLE_DRIVE_`, `CLOUDFLARE_R2_`, `WARDROBE_`, `AI_`. Le costanti che non sono nomi di variabili (es. `ALLOWED_HOSTS_ENV`) vanno escluse con una lista esplicita nel test.
- `portableValueError` rifiuta valori con `\n` per ogni chiave portabile (test parametrico).
- Nessun messaggio di `LocalBackupError` contiene la passphrase o un valore segreto (test con sentinella).
- `npm test` e `npm run build` verdi; suite esistenti invariate.

## Test

`test/local-backup-format.test.mjs`, `test/local-backup-secrets.test.mjs`, `test/local-backup-zip.test.mjs`, `test/portable-settings.test.mjs`.

## Interfacce consegnate alla Feature 02

_Da compilare a fine implementazione: versioni esatte delle dipendenze, firme effettive, divergenze dal piano e loro motivo, dimensione del bundle._
