# Cloudflare R2 — schermata di configurazione nei Settings

Piano scritto il 2026-12-02 sul branch `cloudflare-integration` (da `feat/desktop-app`, HEAD `6298b13`, con le modifiche non committate del canale di test `dev-channel` in `desktop/`, che questo piano presuppone e non tocca). È un piano, non un'implementazione: definisce dove vive la schermata R2, come si salvano e si mostrano le credenziali nei due contesti (web/`npm run start` e app desktop), il test di connessione, gli stati UI, gli endpoint backend e i punti di aggancio per sincronizzazione e ripristino.

La logica di backup, sincronizzazione, attivazione, ripristino e progress bar appartiene al piano di implementazione R2 (`docs/cloudflare-r2-implementation.md`, scritto in un'altra chat e non ancora presente in questo checkout). Qui ci sono solo gli agganci. Dove i due piani si sovrappongono (nomi delle variabili, client S3, cartella privata), vale la sezione [Allineamento con il piano di implementazione](#allineamento-con-il-piano-di-implementazione).

Google Drive resta com'è e continua a funzionare: nessuna rimozione, nessuna modifica al suo protocollo, ai suoi endpoint o al suo controller. Le uniche modifiche lato Drive sono di impaginazione nel modal Settings (feature R2-S4).

## Stato attuale rilevante

- **Settings web** (`src/settings-modal.jsx`): un `ViewerPanel` con due tab, `ai` ("AI") e `archive` ("Cloud backup"). Il modal è sempre montato perché possiede il controller Drive (`useGoogleDriveStorage`), che deve girare anche a modal chiuso per l'avviso offline e il blocco di manutenzione. Il tab Archive è **disabilitato** (`aria-disabled`) quando `status.configured === false`, e al suo posto compare il messaggio "Google Drive non è configurato" con le istruzioni `.env` o, in modalità gestita, il percorso nel control panel desktop. Chiusura ed Escape passano da `controller.requestClose` (Drive può rifiutare o cancellare prima un'anteprima).
- **Configurazione Drive nel web**: solo `.env`, mai modificabile dalla UI web. Le chiavi AI invece sì: `POST /api/setup/config` (`scripts/setup-api.mjs`) scrive `.env` con `upsertEnvValues`, accetta solo `WRITABLE_KEYS`, risponde `409 { managedBy: "desktop" }` con `WARDROBE_MANAGED_CONFIG`. Con Vite la scrittura di `.env` riavvia il dev server; con `npm run start` `onEnvSaved` → `reloadEnvFile` (`scripts/server.mjs`) ricarica i valori sul posto, **ma salta i valori vuoti**: oggi non è possibile *cancellare* una variabile senza riavvio.
- **Errori Drive**: busta `{ error: { code, message, retryable } }`, codici in allowlist, messaggi italiani curati (`safeError` in `scripts/google-drive-api.mjs`, `SAFE_ERRORS` in `src/google-drive-storage.js`). Stato di sola lettura su `GET /api/google-drive/status`.
- **Desktop** (`desktop/`): il control panel ha la rail `Status · General · AI provider | Storage · Google Drive | Remote access` (`desktop/src/App.jsx`). `DriveSection.jsx` modifica i valori non segreti in `config.json` (`GoogleDriveConfig` in `config.rs`, validati da `validate_drive` con le stesse regole del server) e il client secret nel keychain con `SecretField` (`secrets.rs`: `SECRET_NAMES`, `hint` con gli ultimi 4 caratteri, mai il valore). `sidecar::build_env` toglie dall'ambiente ereditato i prefissi `OPENAI_`, `GOOGLE_DRIVE_`, `WARDROBE_`, ecc., poi inietta `WARDROBE_MANAGED_CONFIG=1`, gli override, `drive_env(...)` e i segreti. Ogni modifica che tocca il server lo riavvia (`set_config`, `secret_set`, `secret_delete`). `windows::open_control_at(app, Some(id))` apre il panel su una sezione (`#id` o evento `show-section`). Con `dev-channel` keychain, porta e identificatore sono separati da quelli di produzione.

## Cosa serve davvero per R2

Verifica dei parametri richiesti per l'API S3-compatibile di R2:

| Parametro | Necessario | Note |
| --- | --- | --- |
| Account ID | Sì | 32 caratteri esadecimali. Determina l'endpoint. |
| Giurisdizione | Sì (default `default`) | `default` → `https://<accountId>.r2.cloudflarestorage.com`; `eu` → `https://<accountId>.eu.r2.cloudflarestorage.com`. Un bucket creato con giurisdizione EU **non è raggiungibile** dall'endpoint standard (risponde `NoSuchBucket`): serve un campo esplicito, non un endpoint libero. FedRAMP è solo enterprise: fuori ambito. |
| Endpoint S3 | Derivato | Calcolato da Account ID + giurisdizione e mostrato in sola lettura. Un override avanzato (`CLOUDFLARE_R2_ENDPOINT`) serve solo per test con un emulatore S3 locale; non compare nel form. |
| Region SigV4 | Fissa | Sempre `auto`. Non è un campo utente. |
| Bucket | Sì | 3–63 caratteri, minuscole, cifre e `-`, inizia e finisce con lettera o cifra. Il bucket deve esistere: l'app non lo crea (un token limitato a un bucket non potrebbe comunque crearlo). |
| Access Key ID | Sì | Generato da un *R2 API token* (dashboard › R2 › Manage API tokens). Tipicamente 32 caratteri esadecimali. |
| Secret Access Key | Sì | Mostrato da Cloudflare una sola volta. Tipicamente 64 caratteri esadecimali. |
| Prefisso | No | Cartella logica dentro il bucket (`wardrobe/`). Vuoto = radice del bucket. |
| Token API Cloudflare (bearer) | **No** | Il valore "Token value" mostrato insieme alla coppia S3 serve solo per l'API REST di Cloudflare. Il piano non lo chiede e la documentazione dice di non incollarlo. |
| Permessi del token | Requisito operativo | *Object Read & Write* limitato al bucket scelto. Un token limitato non può fare `ListBuckets`: il test non deve usarlo. |
| CORS, dominio pubblico, `r2.dev` | No | Tutto il traffico passa dal backend, mai dal browser. Il bucket resta privato. |
| Orologio di sistema | Requisito operativo | SigV4 rifiuta richieste con più di 15 minuti di scarto (`RequestTimeTooSkewed`): il test lo riporta come errore leggibile. |

### Nomi delle variabili

Seguono il pattern `GOOGLE_DRIVE_*` con un prefisso unico, così il sidecar può toglierle dall'ambiente ereditato con una sola regola:

| Variabile | Segreta | Default | Desktop |
| --- | --- | --- | --- |
| `CLOUDFLARE_R2_ACCOUNT_ID` | No | — | `config.json` |
| `CLOUDFLARE_R2_JURISDICTION` | No | `default` | `config.json` |
| `CLOUDFLARE_R2_BUCKET` | No | — | `config.json` |
| `CLOUDFLARE_R2_PREFIX` | No | vuoto | `config.json` |
| `CLOUDFLARE_R2_ACCESS_KEY_ID` | Sì (vedi sotto) | — | keychain |
| `CLOUDFLARE_R2_SECRET_ACCESS_KEY` | Sì | — | keychain |
| `CLOUDFLARE_R2_ENDPOINT` | No | derivato | solo override avanzato |

L'Access Key ID non è un segreto in senso stretto, ma è trattato come tale: viene sempre ruotato insieme al secret (una coppia = un token R2), da solo non serve a nulla, e tenerlo nel keychain fa sì che "Rimuovi credenziali" elimini entrambi in un colpo. Nel web non viene mai restituito per intero.

## Decisioni

| Tema | Decisione |
| --- | --- |
| Collocazione web | Dentro il tab esistente **Cloud backup** (`archive`), con un selettore di provider in testa: **Google Drive** · **Cloudflare R2**. Niente terzo tab: il tab parla già di "Cloud backup" e il modal resta a due tab. Il pannello Drive (`ArchiveSettings`) resta identico, montato sotto la sua voce. |
| Tab non più disabilitato | Il tab Archive diventa sempre attivo: R2 si configura da lì. Il messaggio "Google Drive non è configurato" si sposta dentro la voce Google Drive. |
| Voce selezionata di default | Il provider con backup attivo (quando il piano di implementazione lo espone); altrimenti quello configurato; se nessuno lo è, Cloudflare R2. Stato solo in memoria (nessuna preferenza persistente: Feature 01 vieta stato browser-only duraturo, e questa è solo navigazione). |
| Collocazione desktop | Nuova voce **Cloudflare R2** nel gruppo Storage della rail, dopo Google Drive: `Storage · Google Drive · Cloudflare R2`. Sezione `R2Section.jsx` modellata su `DriveSection.jsx`. |
| Dove si modificano i valori | Web/`npm run start`: dal tab Cloud backup, che scrive `.env`. Desktop: solo dal control panel; il web mostra i valori in sola lettura con il puntatore al panel. |
| Segreti nel web | Scritti su `.env` dal backend; mai restituiti. Il client vede `{ present, hint }` (`…ab12`, nessun carattere sotto gli 8, stessa regola di `secrets::hint`). |
| Segreti nel desktop | Keychain, come le chiavi AI; arrivano al server solo come variabili d'ambiente del sidecar. Il panel vede solo `{ present, hint, error }`. |
| Test di connessione | Sempre sulla configurazione **effettiva salvata**, eseguito dal server (`POST /api/cloudflare-r2/verify`). Nessun test con valori non salvati: nel desktop il secret non deve mai viaggiare su HTTP, e un solo percorso è più semplice da garantire. Nel web il flusso è "Salva" → verifica automatica. |
| Lingua | Pannello web in italiano (come il pannello Drive, `lang="it"`); control panel desktop in inglese, come il resto del panel. |
| Sync, ripristino, progress | Placeholder con contratto definito qui (busta di stato, slot UI, `requestClose`), logica nel piano di implementazione. |
| Un solo backup attivo | Superata dal piano di implementazione: R2 **sostituisce** la sync Drive, che resta accesa fino al primo snapshot R2 completo e poi si spegne; Drive resta per ripristino e migrazione. La UI non chiede di disattivare Drive. |

## Architettura della configurazione

```text
 web / npm run dev / npm run start                         app desktop (Tauri)
 ───────────────────────────────────                       ─────────────────────────────────────────
 Settings › Cloud backup › Cloudflare R2                   Control panel › Cloudflare R2
   │ POST /api/cloudflare-r2/config (same-origin)            │ set_config { cloudflare_r2 }   → config.json
   ▼                                                         │ r2_set_credentials(id, secret) → keychain
 scripts/cloudflare-r2-settings-api.mjs                      │ r2_clear_credentials()          → keychain
   │ valida (shared/cloudflare-r2-config.mjs)                ▼
   │ scrive .env (serializzato, atomico)                   restart sidecar
   ▼                                                         │ build_env: toglie CLOUDFLARE_R2_* ereditate,
 Vite: riavvio dev server                                    │ inietta r2_env(...) + segreti dal keychain
 standalone: reloadEnvFile (anche rimozioni)                 ▼
   │                                                       node server.cjs  (WARDROBE_MANAGED_CONFIG=1)
   └──────────────►  readCloudflareR2Config(env)  ◄─────────┘
                     (letta a ogni richiesta: mai in cache oltre la richiesta)
                         │
                         ├─ GET  /api/cloudflare-r2/config   → valori non segreti + { present, hint }
                         ├─ GET  /api/cloudflare-r2/status   → stato + verifica (+ backup/restore riservati)
                         └─ POST /api/cloudflare-r2/verify   → test S3 (list + probe put/head/delete)
```

## Contratto API

Tutte le risposte: `Content-Type: application/json`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`. Tutti i POST: corpo JSON oggetto e controllo same-origin (`isSameOriginRequest`, come `setup-api`), altrimenti `403 cross_origin_request`. Errori sempre nella busta di Drive: `{ error: { code, message, retryable, fields? } }`, con codici in allowlist e messaggi italiani curati. Nessuna risposta, log, titolo o attributo contiene il secret, l'Access Key ID intero, l'header `Authorization` o il corpo XML grezzo di R2.

| Endpoint | Comportamento |
| --- | --- |
| `GET /api/cloudflare-r2/config` | `{ managed, editable, state, missing, invalid, values: { accountId, jurisdiction, bucket, prefix }, endpoint, endpointOverridden, credentials: { accessKeyId: { present, hint }, secretAccessKey: { present, hint } }, lockedFields: [] }`. `editable` è falso con `managed`. `lockedFields` elenca i campi R2 il cui valore arriva dall'ambiente del processo e non da `.env` (vedi R2-S2): la UI li mostra non modificabili. |
| `POST /api/cloudflare-r2/config` `{ values?, credentials? }` | Solo non-managed (altrimenti `409 { code: "managed_by_desktop" }`). `values` è un sottoinsieme di `{ accountId, jurisdiction, bucket, prefix }`; `credentials`, se presente, deve contenere **entrambi** `accessKeyId` e `secretAccessKey` (sostituzione della coppia). Valida tutto prima di scrivere: `400 { code: "validation_failed", fields: { bucket: "…" } }`. Rifiuta campi in `lockedFields` (`409 env_locked`), un salvataggio senza modifiche (`400 nothing_to_save`), modifiche durante la manutenzione (`503 archive_maintenance`, dal middleware di ammissione) e un cambio di destinazione mentre il backup R2 è attivo (`409 r2_in_use`, aggancio: finché il piano di implementazione non esiste, il backup non è mai attivo). Risposta: `{ saved: true, restarting, config }` con la stessa forma del GET. |
| `POST /api/cloudflare-r2/credentials/clear` `{}` | Rimuove Access Key ID e secret da `.env` (righe eliminate, non svuotate) e dall'ambiente in memoria. Stesse regole di rifiuto del POST config; `r2_in_use` se il backup R2 è attivo. |
| `POST /api/cloudflare-r2/config/clear` `{}` | Rimuove tutte le variabili R2 da `.env`. Stesse regole. Non tocca il bucket remoto. |
| `GET /api/cloudflare-r2/status` | Vedi [Busta di stato](#busta-di-stato). Disponibile senza chiave AI e anche se il catalogo è corrotto, come lo stato Drive. Lettura passiva: non contatta R2. |
| `POST /api/cloudflare-r2/verify` `{}` | Esegue il test sulla configurazione effettiva. Single-flight: una seconda richiesta durante un test in corso riceve lo stesso risultato. Timeout complessivo 30 s (15 s per richiesta, come Drive). Risposta `{ verification }`. Consentito anche in modalità gestita e dal browser remoto (non cambia configurazione). Rifiutato con `409 archive_maintenance` durante un ripristino. |

### Busta di stato

```jsonc
{
  "configured": true,                 // tutti i campi obbligatori presenti e validi
  "state": "connected",               // unconfigured | configuration_incomplete | configuration_invalid
                                      // | configured | verifying | connected | error
  "missing": [],                      // campi mancanti (configuration_incomplete)
  "invalid": [],                      // campi non validi (configuration_invalid, es. .env modificato a mano)
  "managed": false,
  "target": { "bucket": "wardrobe-backup", "prefix": "wardrobe/", "jurisdiction": "eu", "endpointHost": "<id>.eu.r2.cloudflarestorage.com" },
  "verification": {
    "ok": true,
    "checkedAt": "2026-12-02T10:15:00.000Z",
    "current": true,                  // false se la configurazione è cambiata dopo la verifica
    "capabilities": { "list": true, "write": true, "delete": true },
    "remote": { "kind": "unknown" },  // riservato: empty | wardrobe_archive | foreign_objects (piano di implementazione)
    "error": null                     // { code, message, retryable } quando ok=false
  },
  // Riservati al piano di implementazione; null finché non esiste.
  "backup": null,                     // { enabled, pending, transfer: { files, bytes, doneFiles, doneBytes }, lastCompletedAt, paused, error }
  "restore": null,                    // { operationId, stage, progress, startedAt, error }
  "maintenance": { "active": false, "error": null }
}
```

`state` deriva da configurazione e verifica: `configured` = completa ma mai verificata o verifica non più `current`; `connected` = ultima verifica `ok` e `current`; `error` = ultima verifica fallita e `current`. La verifica è legata a due impronte calcolate dal server: `targetFingerprint` (account, giurisdizione, endpoint, bucket, prefisso) e `credentialFingerprint` (Access Key ID + SHA-256 del secret). Cambiare uno dei due rende la verifica non `current`; solo un cambio di `targetFingerprint` è un "cambio di destinazione" ai fini del piano di implementazione (che, come per Drive, chiederà una nuova decisione sull'archivio; una rotazione delle credenziali sulla stessa destinazione no).

L'ultima verifica è persistita in `<dataDir>/.cloudflare-r2/verification.json` (impronte, esito, timestamp, codice; mai valori), così dopo un riavvio del server (che nel desktop segue ogni salvataggio) la UI mostra ancora "Connesso · verificato 3 min fa" se la configurazione non è cambiata. La cartella `.cloudflare-r2/` è stato di controllo privato come `.google-drive/`: fuori dall'archivio, negata al serving statico, mai copiata da `import-data`.

### Test di connessione

Sequenza eseguita da `POST /verify`, con client S3 iniettabile (`fetchImpl`) per i test:

1. **Configurazione**: `readCloudflareR2Config(env)`; se incompleta o non valida, nessuna richiesta di rete (`configuration_incomplete` / `configuration_invalid`).
2. **Autenticazione e lettura**: `ListObjectsV2` sul bucket con `prefix=<prefisso>` e `max-keys=1`. Non usa `ListBuckets` (vietato ai token limitati a un bucket).
3. **Scrittura**: `PUT <prefisso>.wardrobe-probe/<uuid>` (pochi byte, `Content-Type: text/plain`), poi `HEAD` dello stesso oggetto con confronto della dimensione.
4. **Cancellazione**: `DELETE` dell'oggetto di prova. La sincronizzazione cancella oggetti remoti, quindi un token senza delete è un errore, non un avviso.
5. **Pulizia**: se un passo fallisce dopo il `PUT`, il server tenta comunque il `DELETE`; un oggetto di prova rimasto è innocuo e la documentazione lo dice. Lo spazio `.wardrobe-probe/` è riservato: il piano di implementazione deve escluderlo dall'inventario remoto.
6. **Riservato**: classificare il contenuto del prefisso (vuoto / archivio Wardrobe / altri oggetti) in `verification.remote`. Il piano di implementazione decide se farlo qui o nell'anteprima di attivazione.

Mappatura degli errori (messaggi definitivi nella UI, in `SAFE_ERRORS` del controller):

| Codice | Origine | Messaggio | Azione suggerita | Retry |
| --- | --- | --- | --- | --- |
| `configuration_incomplete` | campi mancanti | "Completa i campi di Cloudflare R2." | evidenzia i campi | no |
| `configuration_invalid` | validazione | "La configurazione Cloudflare R2 non è valida." | errori per campo | no |
| `r2_credentials_invalid` | `InvalidAccessKeyId`, `InvalidArgument` sull'id | "Cloudflare non riconosce l'Access Key ID." | sostituisci le credenziali | no |
| `r2_signature_invalid` | `SignatureDoesNotMatch` | "Il Secret Access Key non corrisponde all'Access Key ID." | sostituisci le credenziali | no |
| `r2_bucket_not_found` | `NoSuchBucket` | "Il bucket non esiste in questo account o in questa giurisdizione." | controlla nome e giurisdizione (EU) | no |
| `r2_access_denied` | `AccessDenied` sul list | "Il token non ha accesso a questo bucket." | token *Object Read & Write* limitato al bucket | no |
| `r2_write_denied` | `AccessDenied` sul put | "Il token può leggere ma non scrivere nel bucket." | permesso Read & Write | no |
| `r2_delete_denied` | `AccessDenied` sul delete | "Il token non può eliminare oggetti nel bucket." | permesso Read & Write | no |
| `r2_clock_skew` | `RequestTimeTooSkewed` | "L'orologio di questo computer è sfasato rispetto a Cloudflare." | sincronizza l'ora di sistema | sì |
| `r2_unreachable` | DNS, TLS, connessione, timeout | "Cloudflare R2 non è raggiungibile in questo momento." | riprova | sì |
| `r2_unavailable` | 5xx, `SlowDown`, `ServiceUnavailable` | "Cloudflare R2 ha risposto con un errore temporaneo." | riprova | sì |
| `r2_unexpected_response` | XML non valido, `HEAD` incoerente | "Cloudflare R2 ha restituito una risposta inattesa." | riprova, poi segnala | sì |
| `archive_maintenance` | gate archivio | messaggio esistente di Drive | attendi | sì |

Un codice S3 non mappato diventa `r2_unexpected_response`: il testo grezzo di R2 non arriva mai al client (può citare identificativi).

## Stati UI e validazione

### Stati del pannello R2 (web e desktop)

| Stato | Badge | Contenuto | Azioni |
| --- | --- | --- | --- |
| `unconfigured` | "Non configurato" (neutro) | form vuoto, link alla guida di setup | Salva |
| `configuration_incomplete` | "Incompleto" (attenzione) | campi mancanti evidenziati | Salva |
| `configuration_invalid` | "Non valido" (errore) | errori per campo dal server (es. `.env` scritto a mano) | Salva |
| `configured` | "Da verificare" (attenzione) | riepilogo destinazione | **Test connessione**, Modifica, Rimuovi |
| `verifying` | "Verifica in corso…" | spinner, `aria-busy` | tutte disabilitate |
| `connected` | "Connesso" (ok) | endpoint, bucket, prefisso, "verificato N min fa", capacità ✓ lettura/scrittura/eliminazione | Test connessione, Modifica, Rimuovi |
| `error` | "Errore" (errore) | messaggio + azione suggerita dalla tabella; "Riprova" solo se `retryable` | Test connessione, Modifica, Rimuovi |
| modalità gestita | "Gestito dall'app desktop" | valori in sola lettura e hint | Test connessione |
| lettura stato fallita | invariato | avviso "Non riesco a leggere lo stato di Cloudflare R2" | Riprova |

Una lettura di stato fallita non fa mai sembrare R2 non configurato o disconnesso (stessa regola del controller Drive): resta l'ultimo stato confermato più l'avviso.

### Bozza del pannello web

```text
┌ Settings ─────────────────────────────────────────────────────── ✕ ┐
│  [ AI ]  [ Cloud backup ]                                          │
│                                                                    │
│  Provider   ( Google Drive )  (● Cloudflare R2 · Connesso )        │
│                                                                    │
│  ┌ Connessione ─────────────────────────────────────────────────┐  │
│  │ Account ID     [ 0123456789abcdef0123456789abcdef ]          │  │
│  │ Giurisdizione  ( Standard ) (● UE )                          │  │
│  │ Endpoint       https://0123….eu.r2.cloudflarestorage.com     │  │
│  │ Bucket         [ wardrobe-backup ]                           │  │
│  │ Prefisso       [ wardrobe ]   → oggetti in wardrobe/…        │  │
│  │ Credenziali    Access Key ID …9f3a · Secret …c71e            │  │
│  │                [ Sostituisci credenziali ] [ Rimuovi ]       │  │
│  │ [ Salva ]  [ Test connessione ]                              │  │
│  │ ✓ Connesso · verificato 2 min fa · lettura ✓ scrittura ✓ …   │  │
│  └──────────────────────────────────────────────────────────────┘  │
│  ┌ Backup e ripristino ── (slot: piano di implementazione) ─────┐  │
│  │ ( ) Solo locale  ( ) Locale + Cloudflare R2      [disabled]  │  │
│  │ [ Ripristina da Cloudflare R2 ]                  [disabled]  │  │
│  │ ▭▭▭▭▭▭▭▭▭▭ progress (role=status)                            │  │
│  └──────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────┘
```

### Regole di validazione dei campi

Un solo modulo condiviso, `shared/cloudflare-r2-config.mjs`, usato dal server e dal client web; le stesse regole sono replicate in Rust (`config.rs`) e nel panel (`desktop/src/validation.js`), verificate contro una fixture comune.

| Campo | Normalizzazione | Regola | Messaggio |
| --- | --- | --- | --- |
| Account ID | trim, minuscolo | `^[0-9a-f]{32}$` | "32 caratteri esadecimali (dashboard Cloudflare › R2 › Account details)." |
| Incolla endpoint | se il campo Account ID riceve `https://<id>[.eu].r2.cloudflarestorage.com[/…]`, estrae id e giurisdizione | — | conferma inline "Ho ricavato Account ID e giurisdizione dall'endpoint." |
| Giurisdizione | — | `default` \| `eu` | — |
| Bucket | trim | `^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$` | "3–63 caratteri: minuscole, cifre e trattini; inizia e finisce con lettera o cifra." |
| Prefisso | trim, toglie `/` iniziali e finali, la forma salvata non ha `/` finale (il server lo aggiunge) | vuoto, oppure segmenti `[A-Za-z0-9._-]+` separati da `/`, niente `.`/`..`, al massimo 8 segmenti e 256 caratteri | "Solo lettere, cifre, `.`, `_`, `-` e `/` tra le cartelle." |
| Access Key ID | trim | una riga, niente spazi, 16–128 caratteri; avviso **non bloccante** se non sono 32 esadecimali | "Di solito sono 32 caratteri esadecimali: controlla di non aver incollato il token API." |
| Secret Access Key | trim | una riga, niente spazi, 32–256 caratteri; avviso non bloccante se non sono 64 esadecimali | idem |
| Endpoint override | — | `https://host[:porta]`, oppure `http://` su loopback; niente path, query, user-info | solo errore di configurazione lato server |

Le credenziali si inviano solo in coppia. Il form web non precompila mai i campi segreti (`type="password"`, `autocomplete="off"`, `spellcheck=false`, svuotati dopo l'invio, come `KeysStep`).

## Feature incrementali

Ordine: R2-S1 → R2-S2 → R2-S3 → (R2-S4 ∥ R2-S5) → R2-S6. Ogni feature chiude con la sezione **Implementation notes** in fondo a questo documento (file, funzioni, comandi Rust, deviazioni), come richiesto da `desktop-app-plan.md`. Regole comuni a tutte: test in directory temporanee, nessun `.env` reale, nessun bucket reale nei test automatici, nessun keychain reale (mock del crate `keyring`), `npm test`, `npm run build`, `cd desktop && npm test`, `cargo test` verdi. Nessun file sotto `desktop/` già modificato nel working tree va riscritto: le feature R2 si aggiungono sopra le modifiche `dev-channel`.

### R2-S1 — Modello di configurazione condiviso

**Obiettivo.** Una sola definizione di cosa è una configurazione R2 valida, usata da server, UI web e (per replica) desktop.

**File.**
- nuovo `shared/cloudflare-r2-config.mjs`: `R2_ENV_KEYS`, `R2_SECRET_KEYS`, `R2_JURISDICTIONS`, `normalizeR2Values(input)`, `validateR2Values(values) → { valid, fields }`, `readCloudflareR2Config(setting) → { state, configured, missing, invalid, values, endpoint, endpointOverridden, credentials: { accessKeyId, secretAccessKey } }` (il chiamante server riceve i segreti; il client non chiama mai questa funzione con segreti), `deriveR2Endpoint(accountId, jurisdiction)`, `parseR2EndpointPaste(text)`, `r2Hint(value)`, `credentialWarnings(...)`.
- nuova fixture `shared/fixtures/cloudflare-r2-validation.json`: casi `{ field, input, normalized, valid, warning }`, letta da Node, da Vitest (desktop) e da Rust (`include_str!`).
- nuovo `test/cloudflare-r2-config.test.mjs`.

**Criteri di accettazione.**
- Ogni caso della fixture passa; la fixture copre limiti di lunghezza, maiuscole nell'Account ID, bucket con trattino iniziale/finale, prefissi con `..`, `//`, spazi, endpoint incollati con e senza `.eu` e con path.
- `readCloudflareR2Config` restituisce `unconfigured` senza alcun valore, `configuration_incomplete` con valori parziali (una giurisdizione da sola non conta come "configurato a metà", essendo un default), `configuration_invalid` con valori presenti ma errati.
- `r2Hint` non rivela caratteri sotto gli 8 e restituisce gli ultimi 4 sopra.
- Il modulo non importa nulla di Node: è caricabile dal bundle Vite.

**Test.** Unit su fixture; un test che importa il modulo nel build Vite (`npm run build` lo copre).

### R2-S2 — API di configurazione e scrittura di `.env`

**Obiettivo.** Leggere e scrivere la configurazione R2 dal web senza mai restituire segreti, con cancellazione reale anche nel server standalone.

**File.**
- nuovo `scripts/env-file.mjs`: sposta `upsertEnvValues` e `parseEnvContent` da `setup-api.mjs` (che li re-esporta, nessun cambio di comportamento), aggiunge `removeEnvKeys(content, keys)` e `writeEnvFile(root, mutate)` con un mutex di processo condiviso (setup-api e R2 non si perdono aggiornamenti a vicenda), scrittura atomica (file temporaneo + rename) e, quando crea il file su POSIX, modo `0600`.
- `scripts/setup-api.mjs`: usa `writeEnvFile`; nient'altro cambia.
- `scripts/server.mjs`: `reloadEnvFile({ content, removed })` elimina da `env` (e da `process.env` quando `baseEnv === process.env`) le chiavi in `removed`; le chiavi in `PINNED_ENV_KEYS` restano intoccabili.
- nuovo `scripts/cloudflare-r2-settings-api.mjs`: plugin `cloudflareR2SettingsApi({ env, onEnvSaved })` con gli endpoint `GET/POST /api/cloudflare-r2/config`, `POST …/credentials/clear`, `POST …/config/clear`, `GET …/status` (senza `verification` per ora: `state` si ferma a `configured`). Avvolto da `createArchiveRequestHandler(dataDir, handler)` come gli altri plugin, così le scritture rispettano la manutenzione archivio.
- `scripts/api-plugins.mjs`: registra il plugin dopo `wardrobeSetupApi`, passando `onEnvSaved`.
- `vite.config.mjs`: aggiunge `**/.cloudflare-r2/**` a `server.fs.deny`.
- Guardia dei file privati: estendere `createPrivateFileGuard` (o montarne una seconda istanza) per `<dataDir>/.cloudflare-r2`, senza cambiare il comportamento per `.google-drive`.
- nuovo `test/cloudflare-r2-settings-api.test.mjs`.

**Dettagli.**
- **Origine dei valori.** Il plugin distingue i valori arrivati da `.env` da quelli dell'ambiente del processo (con Vite `loadEnv(mode, cwd, "")` fa prevalere `process.env`; nello standalone `env` parte dall'ambiente). Un campo R2 il cui valore nell'ambiente del processo è diverso da quello di `.env` (o assente da `.env`) va in `lockedFields`: scriverla da UI non avrebbe effetto, quindi `409 env_locked` con un messaggio che indica di toglierla dall'ambiente.
- **Riavvio.** Con Vite la scrittura di `.env` riavvia il dev server e la pagina si ricarica: la risposta dice `restarting: true` e il client salva in `sessionStorage` un flag di sessione "riapri Settings › Cloud backup › R2" (flag temporaneo, ammesso da Feature 01), poi lo consuma al mount. Con lo standalone `restarting: false` e l'effetto è immediato perché `readCloudflareR2Config` legge `env` a ogni richiesta.
- **Modalità gestita.** `POST` → `409 managed_by_desktop`; `GET` → `managed: true, editable: false` con valori non segreti e hint (i valori arrivano dal sidecar come env).
- **Hook `r2_in_use`.** Il plugin chiede a una funzione `isR2BackupActive()` (default `() => false`) se il backup R2 è attivo; il piano di implementazione la fornisce.

**Criteri di accettazione.**
- Nessuna risposta (GET, POST, errori) contiene il secret o l'Access Key ID intero: il test serializza ogni risposta e cerca i valori sentinella.
- Una scrittura preserva commenti, ordine e altre chiavi di `.env`; due scritture concorrenti (setup-api + R2) non si perdono.
- `credentials/clear` toglie le righe da `.env` e, nello standalone, lo stato successivo dice `present: false` senza riavvio.
- `managed` → 409 su tutte le scritture; `GET` resta disponibile.
- POST cross-origin → 403; corpo non JSON → 400; credenziali non in coppia → 400 `validation_failed`.
- Durante la manutenzione archivio le scritture rispondono `archive_maintenance`.
- `GET /api/cloudflare-r2/status` risponde anche senza chiave AI e con `library.json` corrotto.
- `.cloudflare-r2/` non è servita in statico, non entra in `buildArchiveInventory` né in `import-data` (test di esclusione accanto a quelli di Feature 01).

**Test.** Integrazione con `startServer` standalone su porta effimera e data dir temporanea (modello `test/standalone-server.test.mjs`), più un test del plugin in Vite con `envFile: false`; unit su `env-file.mjs`.

### R2-S3 — Test di connessione

**Obiettivo.** `POST /api/cloudflare-r2/verify` con esiti leggibili e persistiti.

**File.**
- nuovo `scripts/cloudflare-r2-client.mjs` (oppure quello del piano di implementazione, se già esiste: vedi [Allineamento](#allineamento-con-il-piano-di-implementazione)): interfaccia minima `{ listObjects({ prefix, maxKeys }), putObject(key, bytes, type), headObject(key), deleteObject(key) }` con `fetchImpl`, `now`, timeout per richiesta e firma SigV4 region `auto`. Proposta: dipendenza `aws4fetch` (firma SigV4 su `fetch`, senza dipendenze transitive, si inietta `fetchImpl` come per Drive, esbuild la include nel bundle del sidecar senza moduli nativi). Il parsing degli errori legge solo `<Code>` dall'XML.
- nuovo `scripts/cloudflare-r2-verify.mjs`: sequenza del test, mappatura errori, single-flight, persistenza in `.cloudflare-r2/verification.json` (scrittura atomica), calcolo delle due impronte.
- `scripts/cloudflare-r2-settings-api.mjs`: rotta `POST /verify`; `GET /status` aggiunge `verification` e gli stati `verifying` / `connected` / `error`.
- `package.json`: dipendenza nominata qui (regola "nessuna dipendenza non nominata da un documento di feature").
- nuovo `test/cloudflare-r2-verify.test.mjs`.

**Criteri di accettazione.**
- Con un fake S3 (risposte XML registrate) ogni riga della tabella errori produce il codice e il flag `retryable` attesi; un codice sconosciuto diventa `r2_unexpected_response`.
- `ListBuckets` non viene mai chiamato; il `PUT` di prova finisce sotto `<prefisso>.wardrobe-probe/`; dopo un errore su `HEAD` il `DELETE` viene comunque tentato.
- Due `verify` concorrenti producono una sola sequenza di richieste.
- Cambiare bucket, prefisso, giurisdizione o Account ID rende la verifica `current: false` e lo stato `configured`; ruotare solo le credenziali cambia `credentialFingerprint` ma non `targetFingerprint`.
- La verifica sopravvive al riavvio del server (letta dal file privato) solo se le impronte coincidono.
- Nessun log (`console.*` catturato nel test) contiene secret, Access Key ID intero o header `Authorization`.
- Timeout simulato → `r2_unreachable` entro il limite.

**Test.** Unit con fake transport; un test opzionale, **saltato di default**, contro un endpoint S3 locale (`CLOUDFLARE_R2_ENDPOINT=http://127.0.0.1:<porta>`, per esempio un emulatore) abilitato da una variabile esplicita, mai in CI.

### R2-S4 — UI web: provider nel tab Cloud backup

**Obiettivo.** La schermata R2 nel modal Settings, Google Drive invariato sotto la sua voce.

**File.**
- nuovo `src/cloudflare-r2-storage.js`: controller importabile da Node, sul modello di `createGoogleDriveStorageController`: `createCloudflareR2StorageController({ fetchImpl, setTimeoutImpl, onArchiveChanged, onMaintenanceChange })` con `start/stop`, `refresh`, `saveConfig(values)`, `saveCredentials(pair)`, `clearCredentials()`, `clearConfig()`, `verify()`, `requestClose()` (oggi risolve `true`; il piano di implementazione lo estende per annullare un'anteprima propria), `subscribe`. Polling passivo di `/status` con intervalli limitati, nessuna sovrapposizione, backoff sugli errori, refresh su focus/visibilità; ogni azione incrementa una sequenza e scarta risposte obsolete. `SAFE_ERRORS` con i messaggi della tabella.
- nuovo `src/cloudflare-r2-storage.jsx`: `useCloudflareR2Storage(...)`, `CloudflareR2Settings({ controller, snapshot, open })` (form, stati, credenziali mascherate, test, rimozione con conferma inline), `CloudflareR2BackupSlot({ controller, snapshot })` (placeholder, vedi [Agganci](#agganci-per-sincronizzazione-ripristino-e-progress)).
- nuovo `src/cloudflare-r2-storage.css`; nuova icona locale `public/cloudflare-r2.svg` (forma generica di nuvola/secchio, nessun logo di marca).
- `src/settings-modal.jsx`:
  - monta anche `useCloudflareR2Storage` (sempre montato, come Drive);
  - rimuove `archiveDisabled` dal tab; il tab è sempre selezionabile;
  - aggiunge in testa al pannello Archive un `radiogroup` "Provider" (Google Drive · Cloudflare R2) con badge di stato per ciascuno e "Attivo" sul provider con backup attivo;
  - sotto "Google Drive" rende `ArchiveSettings` come oggi, oppure il messaggio attuale "Google Drive non è configurato" (testo invariato, spostato qui);
  - sotto "Cloudflare R2" rende `CloudflareR2Settings` + `CloudflareR2BackupSlot`;
  - entrambi i pannelli restano montati quando nascosti (come oggi il pannello Archive), così cambiare voce durante un'anteprima Drive non perde nulla;
  - `onRequestClose` e Escape combinano `driveController.requestClose()` e `r2Controller.requestClose()` in sequenza (Drive prima, invariato).
- `src/settings-modal.css`: stili del selettore provider.
- `src/onboarding.jsx`: l'etichetta della scorciatoia "Archive / Google Drive" diventa "Archive / Cloud backup" (stesso comportamento).
- `src/App.jsx`: solo se serve per consumare il flag di sessione "riapri R2" dopo il riavvio Vite.
- nuovo `test/cloudflare-r2-settings-client.test.mjs`.

**Comportamenti.**
- Il form mostra i valori non segreti precompilati; "Salva" è attivo solo con modifiche valide; dopo il salvataggio parte una verifica automatica (solo se la configurazione risulta completa).
- Le credenziali presenti appaiono come "Access Key ID …9f3a · Secret …c71e" con **Sostituisci credenziali** (apre due campi password, entrambi obbligatori) e **Rimuovi** (conferma inline, nessun modal sovrapposto). Assenti: due campi password nel form principale.
- Il campo Account ID accetta l'endpoint incollato (vedi validazione).
- Errori per campo accanto al campo (`aria-invalid`, `aria-describedby`); esito della verifica in una regione `role="status"`; errori bloccanti in `role="alert"`.
- Con `managed: true`: tutti i campi in sola lettura, nessun pulsante di salvataggio/rimozione, testo "Le impostazioni di Cloudflare R2 sono gestite dall'app desktop: icona di Wardrobe nella barra dei menu o nell'area di notifica › Settings… › Cloudflare R2. Il server si riavvia da solo." Il test di connessione resta disponibile.
- Campi in `lockedFields`: sola lettura con nota "impostato dall'ambiente del processo".
- Mentre il backup R2 è attivo (busta `backup.enabled`, aggancio), modificare bucket/prefisso/giurisdizione/Account ID chiede conferma e il server risponde `r2_in_use`: il messaggio dice di disattivare prima il backup. La rotazione delle credenziali resta consentita.
- Escape, backdrop e ✕ si comportano come oggi; il focus iniziale e la trappola restano del modal.

**Criteri di accettazione.**
- Senza nessuna variabile Drive né R2, il tab Cloud backup si apre e mostra R2 selezionato con il form vuoto; Google Drive mostra il messaggio "non configurato" di sempre.
- Con Drive configurato e connesso, tutti i flussi Drive esistenti (attivazione, ripristino, avviso offline, blocco di manutenzione) restano identici: la suite `test/google-drive-feature05-client.test.mjs` passa senza modifiche.
- Il DOM non contiene mai i segreti né l'Access Key ID intero (né in `value`, né in attributi, né in `title`).
- Una risposta di `verify` arrivata dopo un nuovo salvataggio non sovrascrive lo stato più recente.
- Una lettura di stato fallita non trasforma "Connesso" in "Non configurato".
- In modalità gestita nessun controllo di scrittura è attivo e nessuna richiesta di scrittura parte.
- Layout utilizzabile a 390×844 (mobile) e 1280×720.

**Test.** Controller in Node con `fetchImpl` finto (stati, sequenze obsolete, polling, backoff, managed, `env_locked`, flag di sessione); smoke manuale nel browser con Vite `envFile: false`, data dir temporanea e un fake S3 su loopback tramite `CLOUDFLARE_R2_ENDPOINT`.

### R2-S5 — Control panel desktop

**Obiettivo.** Gestire R2 dal panel: valori in `config.json`, credenziali nel keychain, consegna al sidecar, test di connessione.

**File Rust (`desktop/src-tauri/src/`).**
- `config.rs`:
  - `CloudflareR2Config { account_id: String, jurisdiction: Option<String>, bucket: String, prefix: String }` e `CloudflareR2Patch` (stessa semantica di `GoogleDrivePatch`), campo `cloudflare_r2` in `DesktopConfig` e `ConfigPatch`;
  - `R2_ENV_KEYS = ["CLOUDFLARE_R2_ACCOUNT_ID", "CLOUDFLARE_R2_JURISDICTION", "CLOUDFLARE_R2_BUCKET", "CLOUDFLARE_R2_PREFIX"]`;
  - `validate_r2(&CloudflareR2Config)` con le regole della fixture condivisa (testata con `include_str!`);
  - `r2_env(credentials_present: bool) -> Vec<(String, String)>`: vuoto se nulla è configurato (come `drive_env`, così il server dice `unconfigured` e non `incomplete`);
  - `effective_r2_endpoint()` per la vista;
  - `validate_overrides`: le chiavi di `R2_ENV_KEYS` e i due nomi segreti sono rifiutati con "set it in the Cloudflare R2 section"; `CLOUDFLARE_R2_ENDPOINT` resta ammesso come override avanzato;
  - `affects_server` include `cloudflare_r2`.
- `secrets.rs`: `CLOUDFLARE_R2_ACCESS_KEY_ID` e `CLOUDFLARE_R2_SECRET_ACCESS_KEY` in `SECRET_NAMES` (non in `PROVIDER_KEY_NAMES`); test aggiornati. Con `dev-channel` finiscono nel servizio keychain `wardrobe-dev`, quindi la build di test ha credenziali proprie.
- `sidecar.rs`: `CLOUDFLARE_R2_` in `STRIPPED_ENV_PREFIXES`; `is_stripped_env_key` include `R2_ENV_KEYS`; `build_env` inietta `config.r2_env(...)` dopo i valori Drive e prima dei segreti. Aggiornare il commento di `build_env` e la sezione "How the app runs the server" del README.
- `commands.rs`:
  - `ConfigView` aggiunge `r2_endpoint: Option<String>`;
  - `r2_set_credentials(app, access_key_id: String, secret_access_key: String) -> Result<(), String>`: valida entrambi, scrive entrambi, **un solo** riavvio; se la seconda scrittura fallisce ripristina il valore precedente della prima (letto prima della scrittura) per non lasciare una coppia mista;
  - `r2_clear_credentials(app) -> Result<(), String>`: elimina entrambi, un riavvio;
  - `r2_status(app) -> Option<serde_json::Value>`: `GET /api/cloudflare-r2/status` sul sidecar (modello `server_health`), restituito filtrato ai campi della busta;
  - `r2_verify(app) -> Result<serde_json::Value, String>`: `POST /api/cloudflare-r2/verify` con `Origin: http://127.0.0.1:<porta>` e corpo `{}`; errore leggibile se il server non è in esecuzione;
  - `open_help("cloudflare-r2")` → `docs/cloudflare-r2-operations.md` sul repository.
- `lib.rs`: registra i nuovi comandi nell'`invoke_handler` (solo finestra `control`, come gli altri).
- `windows.rs`: nessuna modifica funzionale; `open_control_at(app, Some("r2"))` funziona già con un id di sezione nuovo. Facoltativo: voce di menu tray "Cloudflare R2…", fuori dal minimo.

**File frontend (`desktop/src/`).**
- nuovo `sections/R2Section.jsx`: card valori (Account ID con incolla-endpoint, select giurisdizione, bucket, prefisso, endpoint derivato in sola lettura, "Saving restarts the server."), card credenziali (due `SecretField`, oppure un componente `SecretPairField` che chiama `r2_set_credentials` per sostituire la coppia con un solo riavvio), card **Test connection** (pulsante, esito con codice → testo inglese, capacità, "checked N min ago"), nota "Backup mode, sync and restore stay in Wardrobe › Settings › Cloud backup". In `dev-channel` il prefisso suggerito è `wardrobe-dev` e un avviso ricorda di non puntare la build di test alla stessa destinazione di produzione (un solo writer per archivio).
- `App.jsx`: voce `{ id: "r2", label: "Cloudflare R2" }` nel gruppo Storage; `sectionStatus("r2", …)`.
- `validation.js`: `validateR2Field`, `r2Status(config, secrets)` (`complete` / `partial` / `none`, stesso schema di `driveStatus`), casi `r2` in `sectionStatus` e in `parseOverrides` (puntatore alla sezione).
- `api.js`: wrapper dei nuovi comandi.
- `icons.jsx`, `styles.css`: icona e tile `tile--r2`.
- `test-ui/panel.test.jsx`, `test-ui/validation.test.js`: nuovi casi; la validazione legge la fixture condivisa.

**Criteri di accettazione.**
- Il panel non riceve mai valori segreti: `secret_status` per i nomi R2 restituisce solo `{ present, hint, error }` (test che serializza e cerca i sentinella, come `set_status_delete`).
- `CLOUDFLARE_R2_*` ereditate dall'ambiente (anche `setx` su Windows, case-insensitive) non arrivano mai al sidecar; i valori del panel sì; nulla arriva se R2 non è configurato.
- Sostituire la coppia riavvia il server una volta; un errore keychain sul secondo nome non lascia una coppia mista.
- Override `CLOUDFLARE_R2_BUCKET=…` rifiutato con il puntatore alla sezione; `CLOUDFLARE_R2_ENDPOINT=…` accettato.
- Con il server fermo, **Test connection** dice "Start the server to test the connection" invece di fallire in modo generico.
- La web UI nell'app desktop mostra R2 in sola lettura con lo stato corretto, e il test di connessione dalla web UI usa le credenziali del keychain.
- La rail mostra il badge `attention` con configurazione parziale e `ok` con configurazione completa.

**Test.** `cargo test` (config, secrets con mock keyring, sidecar `build_env`, comandi con server reale come i test di lifecycle esistenti), `npm test` in `desktop/` (Vitest con IPC finto).

### R2-S6 — Documentazione

**File.**
- nuovo `docs/cloudflare-r2-operations.md`: creare il bucket (giurisdizione scelta alla creazione e non modificabile), creare un *R2 API token* "Object Read & Write" limitato al bucket, copiare Account ID, Access Key ID e Secret (il secret si vede una volta sola; non serve il "Token value"), scegliere un prefisso, configurare `.env` o il control panel, test di connessione e tabella degli errori con le azioni, oggetto di prova `.wardrobe-probe/`, rotazione e revoca del token, orologio di sistema. Le sezioni su backup e ripristino rimandano al piano di implementazione finché non esistono.
- `AGENTS.md`: righe `CLOUDFLARE_R2_*` nella tabella di configurazione; frase su Settings (tab Cloud backup con i due provider; R2 si configura anche dal web, Drive solo da `.env`); le env R2 ignorate dall'app desktop come le altre.
- `.env.example`: blocco commentato R2 dopo quello Google Drive.
- `README.md`: menzione breve accanto a Google Drive.
- `desktop/README.md`: control panel (nuova sezione), "Where things live" (credenziali R2 nel keychain), elenco delle variabili tolte dall'ambiente ereditato.
- `docs/google-drive-operations.md`: una riga che rimanda a R2 come alternativa; nessun'altra modifica.

**Criteri di accettazione.** Ogni variabile nuova compare in `AGENTS.md` e `.env.example`; i passaggi della guida corrispondono ai messaggi della UI; nessun valore reale negli esempi.

## Agganci per sincronizzazione, ripristino e progress

Questo piano consegna al piano di implementazione questi punti, senza logica:

| Aggancio | Forma | Chi lo riempie |
| --- | --- | --- |
| Busta di stato | campi `backup`, `restore`, `maintenance`, `verification.remote` in `GET /api/cloudflare-r2/status`, oggi `null`/default | piano di implementazione |
| Blocco delle modifiche | `isR2BackupActive()` passato al plugin settings → `409 r2_in_use` sui cambi di destinazione e sulle rimozioni | piano di implementazione |
| Cambio di destinazione | `targetFingerprint` esposto dal modulo di verifica; un valore diverso da quello dell'ultima decisione d'archivio invalida l'attivazione | piano di implementazione |
| Slot UI | `CloudflareR2BackupSlot({ controller, snapshot })`: oggi rende un placeholder con modalità (**Solo locale** / **Locale + Cloudflare R2**) disabilitata e la spiegazione "Disponibile quando la connessione è verificata" (o "in una prossima versione"), **Ripristina da Cloudflare R2** disabilitato, una regione `role="status" aria-live="polite"` con `data-slot="r2-progress"` per la barra di avanzamento e una riga "Ultimo backup completato" vuota | piano di implementazione sostituisce il corpo |
| Transizione da Drive | lo slot riceve `driveBackupEnabled` (dal controller Drive, letto dal modal) e spiega che il backup Drive resta attivo fino al primo backup R2 completo | piano di implementazione |
| Chiusura del modal | `r2Controller.requestClose()` già nella catena di chiusura | piano di implementazione la estende per annullare un'anteprima propria |
| Avviso offline | nessun componente in questo piano; il modal ha già il punto in cui `GoogleDriveOfflineNotice` è reso, accanto al quale andrà quello R2 | piano di implementazione |
| Generazione archivio | nessun lavoro R2: il controller Drive legge `/api/google-drive/archive/status` (disponibile anche senza Drive configurato) e chiama `onArchiveChanged` a ogni avanzamento della generazione, chiunque l'abbia causato | già attivo |
| Cartella privata | `<dataDir>/.cloudflare-r2/` già esclusa e protetta (R2-S2); il piano di implementazione ci mette coda e journal | piano di implementazione |
| Prefisso | gli oggetti dell'archivio stanno sotto `<prefisso>/`; `.wardrobe-probe/` sotto il prefisso è riservato al test | piano di implementazione lo esclude dall'inventario remoto |

## Allineamento con il piano di implementazione

`docs/cloudflare-r2-implementation.md` (con `cloudflare-r2-feature-01…06.md`) è stato scritto in parallelo, nello stesso checkout. Stato dell'allineamento dopo l'implementazione di questo piano:

| Punto | Stato |
| --- | --- |
| Nomi delle variabili | Allineati: `CLOUDFLARE_R2_*` come sopra, adottati dal piano di implementazione. |
| Client S3 e dipendenza | **Divergenza risolta a favore del piano di implementazione**: l'owner ha scelto `@aws-sdk/client-s3`. Oggi `scripts/cloudflare-r2-client.mjs` usa `aws4fetch@1.0.20`; la Feature 02 di quel piano lo riscrive sull'SDK mantenendo `createR2Client(...)` e i metodi usati dal verify (`listObjects`, `putObject`, `getObject`, `deleteObject`), sostituisce `fetchImpl` con un `requestHandler` iniettabile e toglie `aws4fetch` da `package.json`. `classifyR2Failure` legge `status`, `s3Code`, `operation` e `network` da `R2RequestError`: il nuovo client deve continuare a produrre quell'errore. |
| Cartella privata | Allineata: `.cloudflare-r2/`. |
| Prefisso | Allineato: salvato senza `/` finale, usato come `<prefisso>/`; `.wardrobe-probe/` è ignorato dalla sync. |
| Esclusività con Drive | Superata: R2 sostituisce Drive (vedi Decisioni). Lo slot mostra la transizione, non chiede di disattivare Drive. |
| Route di stato | Allineata: `GET /api/cloudflare-r2/status` unica; il piano di implementazione riempie `backup`, `restore`, aggiunge `archiveGeneration` (tolto qui, vedi R2-S2) e `verification.remote.kind` (GET di `head.json` dentro il verify). Le rotte d'azione stanno sotto `/api/cloudflare-r2/archive/*`. |
| `isR2BackupActive()` | Aggancio pronto: opzione `isBackupActive` di `cloudflareR2SettingsApi`, fornita dalla Feature 03 di quel piano. |
| Admission | Già fatto qui: `GET /status` e `GET /config` esenti; le scritture di configurazione prendono la lease. |
| Guida di setup | Il piano di implementazione cita `docs/cloudflare-r2-setup.md`; la guida scritta qui è `docs/cloudflare-r2-operations.md`. |
| Codici di errore | Quelli della tabella di verifica, riusabili dalla sync per gli stessi casi. |

## Rischi e casi limite

| Caso | Gestione |
| --- | --- |
| Con Vite, il salvataggio riavvia il server e ricarica la pagina mentre il modal è aperto | Flag di sessione per riaprire il punto giusto (R2-S2); la verifica automatica parte dopo il ricaricamento. |
| Variabile R2 impostata nella shell che lancia `npm run dev` | `lockedFields`, campo in sola lettura con spiegazione. |
| `.env` scritto a mano con valori non validi | Stato `configuration_invalid` con l'elenco dei campi; la UI permette di correggere. |
| Bucket EU con giurisdizione standard | `r2_bucket_not_found` con il suggerimento esplicito sulla giurisdizione. |
| Token API incollato al posto dell'Access Key ID | Avviso non bloccante sul formato; poi `r2_credentials_invalid` dal test. |
| Build desktop di test e produzione sulla stessa destinazione | Keychain separati; prefisso suggerito diverso e avviso nel panel. Il vincolo "un solo writer" resta documentato. |
| Browser remoto via Tailscale | Lettura dello stato e test consentiti. Con `npm run start` anche le scritture, coerentemente con le chiavi AI di `setup-api` (decisione 1); nell'app desktop no (gestito). |
| Oggetto di prova non cancellato | Innocuo, sotto `.wardrobe-probe/`, documentato; ignorato dall'inventario remoto. |
| Errore di rete durante una lettura di stato | Ultimo stato confermato più avviso, mai "non configurato". |

## Fuori ambito

- Backup, sincronizzazione, attivazione, anteprime, ripristino, progress, avviso offline R2 (piano di implementazione).
- Migrazione automatica da Google Drive a R2 (il piano di implementazione decide se e come; qui i due provider convivono e sono configurabili indipendentemente).
- Creazione del bucket o dei token dall'app, API REST di Cloudflare, token bearer.
- Giurisdizione FedRAMP, endpoint personalizzati nel form, domini pubblici, `r2.dev`, lifecycle rules, classi di storage, SSE-C.
- Modifica della configurazione Google Drive dalla UI web (resta solo `.env` o control panel).

## Decisioni sulle domande aperte (2026-12-02)

1. Scritture R2 da un browser remoto con `npm run start`: **consentite**, coerenti con le chiavi AI di `setup-api`. Nell'app desktop restano impossibili (modalità gestita).
2. Selettore di modalità: **per provider** (Drive com'è oggi, R2 nel suo slot); il server impone l'esclusività.
3. Nessuna verifica automatica all'avvio del server.

## Implementation notes

Implementato il 2026-12-02 sul branch `cloudflare-integration`, senza commit. Le decisioni sulle domande aperte sono quelle registrate sopra.

### R2-S1 — Modello condiviso

- `shared/cloudflare-r2-config.mjs`: `R2_ENV`, `R2_VALUE_FIELDS`, `R2_CREDENTIAL_FIELDS`, `R2_REQUIRED_FIELDS`, `R2_ENV_KEYS`, `R2_SECRET_ENV_KEYS`, `R2_JURISDICTIONS`, `R2_REGION` (`auto`), `R2_PROBE_DIRECTORY` (`.wardrobe-probe`), `normalizeR2Field`, `validateR2Field → { error, warning }`, `validateR2Values(input, { required }) → { values, fields, warnings, valid }`, `validateR2EndpointOverride`, `deriveR2Endpoint`, `parseR2EndpointPaste`, `r2Hint`, `r2KeyPrefix`, `readCloudflareR2Config(setting)`. Messaggi di validazione in italiano.
- `shared/fixtures/cloudflare-r2-validation.json`: sezioni `fields`, `endpointPaste`, `endpoints`, `hints`, usate da Node, Vitest (desktop) e Rust.
- Nessuna dipendenza da Node: il modulo è nel bundle Vite.

### R2-S2 — API di configurazione

- `scripts/env-file.mjs`: `upsertEnvValues` e `parseEnvContent` (spostati da `setup-api.mjs`, che li re-esporta), `removeEnvKeys`, `readEnvFile`, `updateEnvFile(root, { set, remove }) → { envPath, content, removed }` con coda di processo condivisa, scrittura atomica (temporaneo + rename) e modo `0600` per un file nuovo. `setup-api.mjs` ora scrive `.env` con `updateEnvFile` (stesso comportamento, più atomicità e serializzazione).
- `scripts/server.mjs`: `reloadEnvFile({ content, removed })` cancella da `env` (e da `process.env` sotto `npm run start`) le chiavi rimosse apposta, così "Rimuovi credenziali" vale senza riavvio.
- `scripts/cloudflare-r2-settings-api.mjs`: plugin `cloudflareR2SettingsApi({ env, onEnvSaved, isBackupActive, fetchImpl, now, timeoutMs })`, registrato in `scripts/api-plugins.mjs` subito dopo `wardrobeSetupApi` (16 plugin). Rotte: `GET/POST /api/cloudflare-r2/config`, `POST /api/cloudflare-r2/credentials/clear`, `POST /api/cloudflare-r2/config/clear` (rimuove anche `CLOUDFLARE_R2_ENDPOINT` e il risultato del test), `GET /api/cloudflare-r2/status`, `POST /api/cloudflare-r2/verify`. Codici: `invalid_request`, `cross_origin_request`, `method_not_allowed`, `not_found`, `managed_by_desktop`, `validation_failed` (con `fields`), `nothing_to_save`, `env_locked` (con `fields`), `r2_in_use`, `configuration_incomplete`/`configuration_invalid` (409 su verify), `archive_maintenance` (503), `internal_error`.
- La giurisdizione `default` e il prefisso vuoto si salvano togliendo la riga da `.env`.
- `scripts/archive-coordinator.mjs`: il middleware di ammissione lascia passare `GET /api/cloudflare-r2/status` e `GET /api/cloudflare-r2/config` anche durante la manutenzione; scritture e test prendono il lease e durante la manutenzione rispondono `503 archive_maintenance`.
- Cartella privata `<dataDir>/.cloudflare-r2/`: guardia `createPrivateFileGuard` montata dal plugin (il fallback fail-closed della guardia ora usa il nome della cartella protetta invece della costante `.google-drive`; per Drive non cambia nulla), `server.fs.deny` in `vite.config.mjs`, esclusa da inventario e `import-data` perché l'archivio è un'allowlist.

**Deviazioni.** `lockedKeys` è diventato `lockedFields` (nomi di campo, più comodi per la UI); `editable` dipende solo da `managed` (la manutenzione è già gestita dall'ammissione); la busta di stato non ha `archiveGeneration`, perché il controller Drive osserva già la generazione globale per qualunque provider.

### R2-S3 — Test di connessione

- Dipendenza `aws4fetch@1.0.20` (firma SigV4 su `fetch`, senza dipendenze transitive; finisce nel bundle esbuild del sidecar).
- `scripts/cloudflare-r2-client.mjs`: `createR2Client({ endpoint, bucket, accessKeyId, secretAccessKey, fetchImpl, timeoutMs })` con `listObjects`, `putObject`, `getObject`, `headObject`, `deleteObject`; URL path-style; timeout 15 s per richiesta; `R2RequestError` con solo `status`, `s3Code`, `operation`, `network`; `s3ErrorCode(xml)`.
- `scripts/cloudflare-r2-verify.mjs`: `createR2Verifier({ dataDir, fetchImpl, now, timeoutMs, log })` con `verify(config)` single-flight e `current(config)`; `classifyR2Failure`, `r2Fingerprints` (`targetFingerprint`, `credentialFingerprint`), `r2SafeError`, `R2_SAFE_ERRORS`, `clearR2Verification`, `R2_PRIVATE_DIRECTORY`. Risultato in `.cloudflare-r2/verification.json` (versione 1, impronte, esito, capacità, codice). I log contengono solo il codice.
- `verify` risponde `200 { verification }` anche quando il test fallisce (il test è stato eseguito); gli errori nella busta sono solo configurazione, manutenzione e richiesta.

### R2-S4 — UI web

- `src/cloudflare-r2-storage.js`: `createCloudflareR2StorageController({ request, getWindow, storage, setTimeoutFn, clearTimeoutFn, pollIntervalMs })` con `start`, `stop`, `refresh`, `poll`, `verify`, `saveConfig({ values, credentials })`, `clearCredentials`, `clearConfig`, `clearMessages`, `requestClose`; `R2_SETTINGS_RESUME_KEY`, `readR2Resume`, `presentR2Error`, `R2_ERROR_COPY` (messaggio + azione suggerita), `r2StatusBadge`, `formatCheckedAgo`. Polling ogni 30 s con backoff fino a 5 min, refresh su focus/visibilità, sequenza che scarta risposte obsolete, nessun campo sconosciuto nello snapshot.
- `src/cloudflare-r2-storage.jsx`: `useCloudflareR2Storage`, `R2Badge`, `CloudflareR2Settings`, `CloudflareR2BackupSlot` (placeholder: modalità disabilitata, ripristino disabilitato, regione `data-slot="r2-progress"`, ultimo backup). `src/cloudflare-r2-storage.css` con anche gli stili del selettore provider.
- `src/settings-modal.jsx`: tab Cloud backup sempre attivo, `radiogroup` Google Drive · Cloudflare R2 con badge, pannello Drive invariato (o il messaggio "non configurato" di prima, spostato dentro la voce), entrambi montati quando nascosti, chiusura che chiede prima a Drive e poi a R2. `src/settings-modal.css`: tolti gli stili del tab disabilitato.
- `src/App.jsx`: dopo un salvataggio che ha riavviato Vite riapre Settings › Cloud backup e cancella il flag; `src/onboarding.jsx`: scorciatoia "Archive / Cloud backup".
- Non è stata aggiunta l'icona `public/cloudflare-r2.svg` prevista dal piano: il selettore usa solo testo e badge.

### R2-S5 — Control panel desktop

- `config.rs`: `R2_ENV_KEYS` (ACCOUNT_ID, JURISDICTION, BUCKET, PREFIX), `R2_JURISDICTIONS`; `CloudflareR2Config { account_id, jurisdiction: Option<String> (None = default), bucket, prefix }` e `CloudflareR2Patch` nel campo `cloudflare_r2` di `DesktopConfig`/`ConfigPatch`, salvati normalizzati; `normalize_r2_field`, `validate_r2_field`, `validate_r2` (un valore non normalizzato in `config.json` viene ignorato con avviso), `derive_r2_endpoint`, `effective_r2_endpoint` (vince l'override), `r2_env(credentials_present)` (vuoto se non c'è nulla; la sola giurisdizione non conta, le sole credenziali sì); `affects_server` include `cloudflare_r2`; override delle chiavi R2 e dei due segreti rifiutati con "set it in the Cloudflare R2 section", `CLOUDFLARE_R2_ENDPOINT` ammesso.
- `secrets.rs`: `CLOUDFLARE_R2_ACCESS_KEY_ID` e `CLOUDFLARE_R2_SECRET_ACCESS_KEY` in `SECRET_NAMES` (8 nomi; non in `PROVIDER_KEY_NAMES`), `R2_SECRET_NAMES`, `set_r2_credentials` (valida la coppia, legge l'ID precedente e non scrive nulla se la lettura fallisce, ripristina o cancella l'ID se la scrittura del secret fallisce), `clear_r2_credentials`.
- `sidecar.rs`: `CLOUDFLARE_R2_` in `STRIPPED_ENV_PREFIXES`, `R2_ENV_KEYS` in `is_stripped_env_key`, `build_env` inietta `r2_env` dopo i valori Drive; `local_json_request(port, path, body, timeout)` (HTTP/1.0 su 127.0.0.1, POST con `Origin: http://127.0.0.1:<port>`).
- `commands.rs`: `r2_set_credentials(app, access_key_id, secret_access_key) -> Result<(), String>` e `r2_clear_credentials(app) -> Result<(), String>` (un solo riavvio), `r2_status(app) -> Option<Value>` (busta filtrata, timeout 3 s), `r2_verify(app) -> Result<Value, String>` (timeout 40 s); parser `parse_r2_status` / `parse_r2_verify`; `ConfigView.r2_endpoint`; `open_help("cloudflare-r2")` → `docs/cloudflare-r2-operations.md`. Comandi registrati in `lib.rs`, `build.rs` e `capabilities/control.json`.
- Frontend: `sections/R2Section.jsx` (Storage › Cloudflare R2) con le card Destination (incolla-endpoint, giurisdizione, endpoint derivato o override, bucket, prefisso), Credentials (coppia write-only, avviso di formato, rimozione con conferma) e Connection (stato dal server, Test connection solo con configurazione completa e server attivo, codici tradotti in inglese); avviso sul prefisso `wardrobe-dev` quando l'identifier finisce con `.dev`. `validation.js`: specchio delle regole, `r2Status`, `sectionStatus("r2")`, `R2_ERROR_TEXT`, `parseOverrides` con puntatore alla sezione. Icona e tile in `icons.jsx`/`styles.css`.
- `desktop/scripts/smoke-sidecar.mjs` toglie anche `CLOUDFLARE_R2_*` (specchio JS di `is_stripped_env_key`); `desktop/README.md` aggiornato (control panel, "Where things live", variabili tolte).
- **Deviazione.** `r2_verify` restituisce `Ok({ verification })` oppure `Ok({ error })` quando il server risponde con un errore (per esempio `archive_maintenance`), così il panel traduce anche quei codici; `Err` è riservato al trasporto ("Start the server to test the connection." se il server non è in esecuzione).
- `cargo fmt` ha toccato solo i file modificati per R2; le modifiche `dev-channel` preesistenti sono intatte (`windows.rs` non è stato riformattato).

### R2-S6 — Documentazione

- Nuovo `docs/cloudflare-r2-operations.md` (bucket, token, configurazione web e desktop, test, tabella errori, rotazione).
- `AGENTS.md` (Settings, tabella variabili, paragrafo R2), `README.md`, `.env.example` (blocco commentato), `docs/google-drive-operations.md` (rimando a R2 e percorso **Settings › Cloud backup › Google Drive**). `desktop/README.md` è aggiornato nella parte R2-S5.

### Verifica

Su Windows 11, Node 24.14.1, il 2026-12-02:

- Nuovi test R2: `test/cloudflare-r2-config.test.mjs` 5/5, `test/cloudflare-r2-settings-api.test.mjs` 9/9, `test/cloudflare-r2-verify.test.mjs` 5/5, `test/cloudflare-r2-settings-client.test.mjs` 7/7. Il test di connessione end-to-end usa un finto S3 su loopback tramite `CLOUDFLARE_R2_ENDPOINT` e controlla anche la firma `AWS4-HMAC-SHA256 … /auto/s3/aws4_request`.
- Suite mirata (R2, `standalone-server`, `desktop-feature02`, `setup-providers`, `catalog-busy`, `google-drive-feature05-client`, `google-drive-feature04`): 123 test, 109 passati, 1 saltato, 13 falliti. I 13 sono tutti in `google-drive-feature04` e falliscono identici su un worktree pulito di HEAD `6298b13` (38 test, 13 falliti): sono preesistenti su questa macchina.
- `npm test` completo non è arrivato in fondo entro 30 minuti. Nel tratto eseguito (216 test passati) sono falliti altri 6 test (`archive-store`: 2, `bulk-import-archive-acceptance`: 2, `google-drive-feature02`: 1 più la sua suite): tutti falliscono identici anche su HEAD pulito.
- `npm run build`: ok (resta l'avviso sulla dimensione del chunk principale). Rendering server-side dei componenti R2 in tre stati (errore con campo bloccato, gestito e connesso, non configurato con test in corso): nessun errore.
- Desktop: `cargo test` lib 86, desktop_log 3, import_data 1, sidecar_lifecycle 13, tutti passati; Vitest 58/58. In `desktop/`, `npm test` si ferma su `test/release.test.mjs` (la regex si aspetta LF, ma `release.yml` in questo checkout ha CRLF per `core.autocrlf`): indipendente da R2.
- Non eseguiti: test contro un bucket R2 reale, prova manuale della UI nel browser e della finestra desktop.

**Correzione dopo la prima prova reale (2026-12-02).** Con un bucket R2 UE reale (configurato dal control panel desktop) il test riusciva in elenco, scrittura e cancellazione, ma finiva con `r2_unexpected_response`: la rilettura con HEAD non restituiva la dimensione dell'oggetto di prova (dietro l'edge Cloudflare la `Content-Length` di una HEAD può mancare o valere 0). Ora l'oggetto si rilegge con GET e si confrontano i byte (`getObject` nel client, operazione `get` nella mappatura dei permessi). Il log aggiunge un dettaglio senza segreti, cioè il passo e lo stato HTTP o il codice S3 (per esempio `(list HTTP 403 AccessDenied)`), oppure le due dimensioni. Test R2: 28/28.

