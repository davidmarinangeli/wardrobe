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
- `portablePathError(path)` e `portablePathsError(paths)` (regole dei nomi portabili del piano principale, compresi i duplicati case-insensitive) e `portableNameKey(name)`, la chiave con cui si confrontano i nomi.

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

Consegnato il 2026-12-02 sul branch `feat/local-backup`.

### Dipendenze

- `yazl` **3.3.1** (pubblicata 2024-11-23; dipendenza `buffer-crc32` 1.0.0) e `yauzl` **3.4.0** (pubblicata 2026-06-07; dipendenza `pend` 1.2.0), versioni esatte in `package.json` e `package-lock.json`. Entrambe pure JS.
- API verificate sui README e sul sorgente installati: `addReadStreamLazy(name, { size, compress: false, mtime, mode, forceZip64Format }, getter)`, `end({ forceZip64Format }, calculatedTotalSizeCallback)` (con voci STORE e `size` noto la callback è **sincrona** dentro `end()`), `yauzl.open(file, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true, decodeStrings: true })`. Nota: yazl chiama subito il getter della **prima** voce appena aggiunta (le altre solo quando la precedente è finita); per questo `backupZipSize` usa getter che non rispondono mai.

### `shared/portable-settings.mjs`

- `SETTINGS_GROUPS`, `PORTABLE_CONFIG_KEYS` e `PORTABLE_SECRET_KEYS` sono oggetti congelati **per gruppo** (`{ ai: [...], "google-drive": [...], "cloudflare-r2": [...] }`); in più le liste piatte `PORTABLE_CONFIG_KEY_LIST`, `PORTABLE_SECRET_KEY_LIST`. Liste esattamente quelle del piano (riconfermate dal test di classificazione).
- `NEVER_PORTABLE_PATTERNS`: stringhe glob (`"WARDROBE_*"`, `"NODE_*"`, `"*_API_BASE_URL"`, `"CLOUDFLARE_R2_ENDPOINT"`, `"GOOGLE_DRIVE_REDIRECT_URI"`, `"GEMINI_API_KEY"`), `*` = qualunque sequenza di `[A-Z0-9_]` anche vuota.
- `classifySettingKey(key)` → `"config" | "secret" | "never" | "unknown"`; `groupOfKey(key)` → gruppo o `null` (anche per le chiavi `never`).
- `portableValueError(key, value)` → `null` oppure `unknown_key` (chiave non portabile), `not_a_string`, `empty`, `multiline` (`\r`/`\n`), `too_long`, `invalid_value`. Ordine dei controlli: chiave, tipo, vuoto, a capo, lunghezza, poi `invalid_value` per NUL, spazi iniziali/finali (qualunque whitespace), `#` ovunque, virgoletta iniziale, e le regole per chiave. Limiti: 512 per la configurazione, 4096 per i segreti, **1024 per `GOOGLE_DRIVE_CLIENT_SECRET`** (limite del server in `google-drive-auth.mjs`). Chiavi R2: `validateR2Field(field, normalizeR2Field(field, value))` di `shared/cloudflare-r2-config.mjs` (account ID maiuscolo e prefisso con `/` ai bordi sono accettati e normalizzati; un prefisso che si normalizza a vuoto è `invalid_value`). `GOOGLE_DRIVE_FOLDER_ID` `^[A-Za-z0-9_-]{5,200}$`, `GOOGLE_DRIVE_CLIENT_ID` senza whitespace.
- `normalizePortableSettings({ config, secrets })` → `{ config, secrets, dropped: [{ key, reason }] }`: chiavi ordinate (confronto per code unit), valori R2 nella forma normalizzata, legacy `GEMINI_API_KEY` (solo dalla metà `secrets`) → `GEMINI_API_KEY_PROD` se questa manca o è vuota, altrimenti `dropped` con `superseded`. Altri motivi: i codici di `portableValueError`, `never_portable`, `misplaced` (segreto nella metà config o viceversa: non viene mai spostato), `unknown_key`. `dropped` non contiene mai valori. Chi raccoglie dall'ambiente (Feature 02) dovrebbe saltare prima i valori vuoti, altrimenti finiscono in `dropped` come `empty`.
- Costanti extra: `LEGACY_GEMINI_KEY`, `MAX_CONFIG_VALUE_LENGTH`, `MAX_SECRET_VALUE_LENGTH`.
- Fixture `shared/fixtures/portable-settings.json`: `groups`, `config`, `secrets`, `never`, `limits`, `classify: [{ key, kind, group }]`, `values.valid: [{ key, value, stored? }]` (`stored` = forma salvata quando diversa), `values.invalid: [{ key, value, reason }]`, `values.tooLong`/`values.maxLength: [{ key, length }]`. Per la Feature 04 (Rust): stesse regole, stessi codici.

### `scripts/local-backup-format.mjs`

- Costanti del piano più `CONFIG_FORMAT = "wardrobe-backup-config"`, `CONFIG_VERSION = 1`, `MAX_BACKUP_BYTES = 2 ** 50`, `BACKUP_SOURCES = ["web", "desktop", "cli"]`, `PLACEHOLDER_SHA256` (64 zeri), `MAX_PORTABLE_PATH_BYTES = 1024`, `MAX_PORTABLE_SEGMENT_BYTES = 255`.
- `LOCAL_BACKUP_ERRORS`: codice → `{ message, status, exitCode, retryable }` esattamente come la tabella del piano; dove il piano dice "—" il valore è `null`. `LOCAL_BACKUP_MESSAGES`: codice → messaggio.
- `new LocalBackupError(code, details = {}, { cause })`: `message` sempre dalla tabella (mai testo libero), `status` (`null` → 500), `exitCode` (`null` → 1), `retryable`, `details` (solo percorsi, nomi di chiave, codici motivo e numeri), `cause` non enumerabile e mai serializzata; codice sconosciuto → `internal_error`. `toJSON()` = `{ code, message, retryable, …details }`.
- `localBackupSafeError(error)` → `{ code, message, retryable }` (busta HTTP); `localBackupErrorPayload(error)` → `{ …details, code, message, retryable }` (riga d'errore della CLI); `isLocalBackupError(error, code?)`.
- `portablePathError(path)` → `null | "unsafe" | "not_nfc" | "invalid_character" | "trailing_dot_or_space" | "reserved_name" | "too_long"`. `portablePathsError(paths)` → `null | [{ path, reason }]` con in più `duplicate` e `case_collision` (anche tra un file e la cartella di un altro, es. `imported/x/a.png` + `imported/X/b.png`, e per le coppie non ASCII che APFS, ext4 casefold o NTFS uniscono, es. `ß`/`SS`, `ς`/`σ`, `µ`/`μ`). Due nomi collidono quando hanno la stessa `portableNameKey(name)` (NFD, poi minuscolo → maiuscolo → minuscolo con le mappature complete di Unicode, poi NFD), calcolata per segmento.
- `createManifest({ backupId, createdAt, appVersion, source, archiveGeneration, inventory, settings })`: `createdAt` Date/stringa/numero → ISO; `settings` `null` oppure `{ config: { size, sha256, keys } | null, secrets: { size, sha256, names } | null }` (i `path` li aggiunge lui; entrambe null → `settings: null`). Percorsi non portabili → `backup_unportable_path` con `details.paths: [{ path, reason }]`; poi passa da `validateManifest` e restituisce la copia canonica (ordine fisso delle chiavi).
- `validateManifest(value)` → copia canonica, oppure `backup_invalid` (`details.errors: string[]`, al massimo 100), `backup_unsupported` (`version` ≠ 1, `encryption` non `null` o assente), `backup_too_large` (`details.files`). Schema rigido: nessun campo extra a nessun livello, `backupId` UUID minuscolo, `createdAt` ISO canonico, `app.version` `^[0-9A-Za-z.+_-]{1,64}$`, `archiveGeneration` intero ≥ 0, `settings` `null` oppure con almeno una metà, `keys` di tipo config e `names` di tipo secret, ordinati e unici, al massimo 100. L'ordine dell'inventario è verificato con `localeCompare(…, "en") <= 0`, come `validInventory`.
- `serializeManifest(manifest)` → `Buffer` JSON **compatto** + `"\n"` (non indentato: con 50.000 voci l'indentazione rischiava i 16 MiB). `manifestByteLength(manifest)` = sua lunghezza; non dipende dai valori degli hash. `parseManifest(bytes)` = limite 16 MiB + `JSON.parse` + `validateManifest`.
- `createConfigDocument(values)` → `{ format: "wardrobe-backup-config", version: 1, values }` con chiavi ordinate (contenuto di `settings/config.json`; la serializzazione resta alla Feature 02).
- `backupFileName(date = new Date())` → `wardrobe-backup-YYYYMMDD-HHmmss.zip` in ora locale.
- Il modulo importa `isAllowedArchivePath`/`ARCHIVE_SCHEMA_VERSION` da `archive-store.mjs` (che a sua volta importa `sharp`): nessun I/O, ma non è un modulo leggero. Un modulo che deve restare leggero (es. `local-backup-recovery.mjs`, Feature 06) non lo importi.

### `scripts/local-backup-secrets.mjs`

- Costanti: `SECRETS_FORMAT`, `SECRETS_VERSION`, `SCRYPT_PARAMS` (`{ N: 131072, r: 8, p: 1, maxmem: 268435456 }`), `KEY_BYTES`, `SALT_BYTES`, `IV_BYTES`, `TAG_BYTES`, `MIN_PASSPHRASE_LENGTH = 12`, `MAX_PASSPHRASE_LENGTH = 1024`.
- `passphraseError(p)` → `null | "passphrase_required" | "passphrase_weak"` (conteggio in code point dopo NFC; vuota o solo spazi = `required`; più di 1024 caratteri = `weak`).
- `secretsAad({ backupId, configSha256 = null })` → stringa `wardrobe-backup-secrets:v1:<backupId>:<sha256|64 zeri>`; argomenti non validi → `TypeError`.
- `await encryptSecrets({ values, passphrase, aad })` → busta `{ format, version, kdf: { name, N, r, p, salt }, cipher: { name, iv, tag }, ciphertext }` (base64). Errori: `passphrase_required`, `passphrase_weak`, `settings_invalid` con `details.invalid: [{ key, reason }]` (`not_a_secret_key` o un codice di `portableValueError`). Usa `crypto.scrypt` asincrono, azzera chiave e plaintext dopo l'uso.
- `await decryptSecrets({ envelope, passphrase, aad })` → valori ordinati. Prima di qualunque scrypt: forma (`backup_invalid`), `version`/KDF/cifrario diversi (`backup_unsupported`), base64 canonico e lunghezze esatte di salt/iv/tag, ciphertext ≤ 256 KiB. Poi passphrase mancante → `passphrase_required`; passphrase che non potrebbe mai essere valida (< 12 o > 1024) → `passphrase_invalid` senza scrypt; tag/AAD errati → `passphrase_invalid`; contenuto decifrato con chiavi non segrete o valori non validi → `backup_invalid` con `details.invalid: [{ key, reason }]` (mai valori).

### `scripts/local-backup-zip.mjs`

- Costanti: `ZIP_ENTRY_MTIME` (2000-01-01T00:00:00Z, fisso), `ZIP_ENTRY_MODE = 0o100644`, `MAX_ZIP_ENTRIES = MAX_BACKUP_FILES + 3`.
- `backupZipSize(entries, { forceZip64 = false })` → numero, **sincrono**, calcolato da yazl dai soli `{ name, size }`: non apre nessuna voce.
- `await writeBackupZip({ output, entries, signal, onProgress, onEntry, forceZip64 = false })` → `{ bytes, entries: [{ name, size, sha256 }] }`.
  - `output`: percorso (creato con `wx`/`0600`; se esiste → `target_exists` e il file resta intatto; in caso di errore il parziale viene eliminato) oppure uno stream scrivibile (distrutto senza errore in caso di fallimento, quindi nessun evento `error` non gestito nel chiamante; la directory centrale non viene mai scritta).
  - `entries: [{ name, size, open() }]`: `open()` può restituire uno stream o una promise di stream; viene chiamato solo dopo che la voce precedente è completa **e il suo stream sorgente è chiuso** (al massimo un file aperto, verificato con 600 voci).
  - `onEntry({ index, name, size, sha256 })`: chiamato quando la voce è stata letta per intero, **prima** dell'`open()` della successiva: la Feature 02 lo usa per raccogliere gli hash e costruire `backup.json` come ultima voce (dimensione nota prima via `manifestByteLength` con `PLACEHOLDER_SHA256`).
  - `onProgress({ doneFiles, doneBytes })`: a ogni chunk e a fine voce, **senza throttling** (lo fa il chiamante: 250 ms / 5 s del piano).
  - Errori: byte in più o in meno rispetto a `size` → `archive_changed`; `signal` abortito → `cancelled`; errori della sorgente (es. `ENOENT`) rilanciati così come sono; nomi non sicuri, duplicati, `size` non intera → `TypeError` prima di scrivere; più di `MAX_ZIP_ENTRIES` → `backup_too_large`. Alla fine verifica che i byte scritti coincidano con la dimensione calcolata.
- `await openBackupZip(file)` → `{ file, fileSize, entries, readBuffer, extractTo, close }`.
  - `entries: Map<name, { size, compressedSize, method, encrypted }>` nell'ordine della directory centrale.
  - Rifiuta all'apertura con `backup_invalid` (`details.errors`): voci non STORE, cifrate (bit 0 o 6), non file regolari (modo Unix diverso da `S_IFREG`, attributo DOS directory, nomi che finiscono con `/`), nomi non sicuri (`strictFileNames` di yauzl + `safeArchivePath`), duplicati anche senza distinzione di maiuscole (stessa `portableNameKey`), `compressedSize ≠ uncompressedSize`, somma delle dimensioni dichiarate oltre la dimensione del file (difesa da voci sovrapposte), file non zip. Più di `MAX_ZIP_ENTRIES` voci → `backup_too_large` (deviazione, vedi sotto). Errori di file system (`ENOENT`, …) rilanciati così come sono.
  - `await readBuffer(name, { maxBytes = MAX_MANIFEST_BYTES })` → `Buffer`; voce assente, troppo grande o di lunghezza diversa → `backup_invalid`.
  - `await extractTo(name, destination, { size, sha256, signal, onProgress })` → `{ size, sha256 }`. Crea le cartelle madri (`0700`), scrive con `wx`/`0600`, verifica `size` prima di leggere e byte/SHA-256 durante lo streaming; `size` e `sha256` sono facoltativi (verificati se presenti). Un file esistente → errore `EEXIST` e il file **non** viene toccato; per ogni altro errore il file parziale viene eliminato. `onProgress(doneBytes)` per chunk. Abort → `cancelled`.
  - `await close()`; dopo la chiusura `readBuffer`/`extractTo` lanciano `Error("The backup zip is closed")`.

### Test

`test/portable-settings.test.mjs` (9), `test/local-backup-format.test.mjs` (15), `test/local-backup-secrets.test.mjs` (10), `test/local-backup-zip.test.mjs` (14). Il test zip contiene un piccolo writer zip "a mano" (`rawZip`) per le fixture ostili, riusabile dalla Feature 03 copiandolo. Il test di classificazione scandisce `scripts/` e `shared/` (esclusa `shared/fixtures/`), ignora i frammenti che finiscono con `_` (es. il pattern `"WARDROBE_*"` dentro questo stesso modulo) e ha una lista di esclusioni esplicita oggi vuota.

### Divergenze dal piano

- `openBackupZip` con più di `MAX_BACKUP_FILES + 3` voci risponde `backup_too_large` invece di `backup_invalid`: stesso status (400) e stessa uscita (2), messaggio più utile.
- `writeBackupZip` ha in più `onEntry` (necessario per scrivere il manifest come ultima voce con gli hash calcolati in streaming) e `forceZip64`; restituisce anche `entries` con i digest. `backupZipSize` accetta `{ forceZip64 }`. `extractTo` accetta `onProgress`.
- `portablePathError` aggiunge il motivo `too_long` (percorso > 1024 byte o segmento > 255 byte: limiti dei file system comuni) e tratta come riservati anche `COM0`/`LPT0` e `COM¹²³`/`LPT¹²³`.
- `passphraseError` rifiuta come `passphrase_weak` anche le passphrase oltre 1024 caratteri (il messaggio dice "da 12 a 1024 caratteri"), così nessuna richiesta fa hashare megabyte a scrypt.
- `LocalBackupError` prende `(code, details, { cause })` e non accetta un messaggio libero: è la garanzia che nessun messaggio contenga valori.
- Manifest serializzato compatto (vedi sopra).

### Bundle del sidecar

- `cd desktop && npm run bundle-server` (desktop/node_modules già presente): `server.cjs` **2.539.676 byte prima e dopo** (2.4 MB), external invariati (`@huggingface/transformers`, `ipx`, `sharp`): `scripts/server.mjs` non importa ancora i nuovi moduli.
- Verifica dell'inclusione: `bundleServer({ entry: "scripts/local-backup-zip.mjs", outDir: <scratch> })` → 277.213 byte, unico external `sharp` (già external nel sidecar): `yazl`/`yauzl` vengono inlined senza moduli nativi. Il bundle risultante, caricato con `require`, ha scritto e riletto uno zip correttamente.

### Non eseguito / note sull'ambiente

- `npm test` alla radice: 660 test, 653 pass, 6 fail, 1 skip. I 6 falliti sono preesistenti e legati a Windows, non a questa feature: `archive-store.test.mjs` (EBUSY in `drape portrait…`, `agent source capture…`), `bulk-import-archive-acceptance.test.mjs` (×2, `--import` con un percorso `C:\` non convertito in URL `file://`), `google-drive-feature02.test.mjs` (permessi file 438 ≠ 448), `google-drive-feature04.test.mjs` (lease CLI). Verificato rieseguendo questi file sul commit base senza le modifiche: falliscono allo stesso modo (e `google-drive-feature04` lì si è bloccato oltre 10 minuti ed è stato terminato). Tutti i 48 test nuovi passano.
- `npm run build`: ok. `git diff --check`: ok.
- `npm test` in `desktop/` e `cargo test`: non eseguiti, la feature non tocca `desktop/` (la parità Rust della fixture è compito della Feature 04).
