# Backup locale — limiti noti

Limiti rimasti dopo l'implementazione del backup locale (branch `feat/local-backup`, stato al commit `e3e1d86`, 2026-12-03). Nessuno corrompe l'archivio locale; sono comportamenti da gestire in un secondo momento. Il piano è in [local-backup-implementation.md](local-backup-implementation.md), la guida d'uso in [local-backup-operations.md](local-backup-operations.md).

Quando un limite viene risolto, toglilo da questo file nello stesso commit.

| # | Limite | Dove | Effetto |
| --- | --- | --- | --- |
| 1 | Un `import-data` ucciso lascia la cartella di staging | CLI, desktop | Spazio su disco occupato |
| 2 | Dopo `recovery_required` l'import web resta bloccato fino al riavvio | Web | Serve riavviare il server; manca una procedura manuale se il recovery non riesce |
| 3 | L'import web non conserva i dati precedenti | Web | Nessun ritorno indietro dopo il commit |
| 4 | Un riavvio di Vite scarta l'anteprima di import aperta | Web, solo `npm run dev` | Il file va ricaricato |
| 5 | Il confronto dei nomi senza maiuscole è approssimato | Formato, zip | Casi limite con nomi non ASCII |
| 6 | Il controllo "sync Google Drive attiva" vale "spenta" se lo stato non si legge | Web | Un import può partire con Drive attivo |

## 1. Staging lasciato da un `import-data` ucciso

`import-data` prepara l'archivio in una cartella nascosta accanto alla destinazione, `.<nome-cartella-dati>.import-<timestamp>` (`replaceDataDir` in [scripts/data-import.mjs](../scripts/data-import.mjs)), e la rimuove in un `finally`. Se il processo viene ucciso (kill, spegnimento, timeout dell'app desktop) il `finally` non gira e la cartella resta: può essere grande quanto l'archivio e nessuno la rimuove. Il comportamento esisteva già per l'import da cartella; ora vale anche per l'import da zip.

- **Come accorgersene**: una cartella `.data.import-…` accanto a `data/` (o accanto alla cartella dati dell'app desktop).
- **Rimedio oggi**: cancellarla a mano, a server fermo.
- **Possibile gestione**: all'avvio di `import-data` rimuovere gli staging più vecchi di una soglia, come fa `cleanStaleExports` per gli export; serve un criterio che non tocchi un import ancora in corso.

## 2. `recovery_required` blocca l'import web fino al riavvio

Se lo swap dell'import web fallisce e il ritorno all'archivio precedente non può essere dimostrato, il manager passa allo stato `recovery_required` e lo conserva in memoria (`confirm` in [scripts/local-backup-restore.mjs](../scripts/local-backup-restore.mjs)). Da lì un nuovo caricamento e l'annullamento sono rifiutati, e la sync R2 resta in pausa. Nel processo in esecuzione niente azzera lo stato né ritenta il recovery.

- **Rimedio oggi**: riavviare il server. Il recovery predefinito del coordinatore ([scripts/local-backup-recovery.mjs](../scripts/local-backup-recovery.mjs)) ritenta prima di ogni scrittura: se riesce, l'import viene completato o annullato. Se anche lì il ritorno all'archivio precedente non è dimostrabile, l'archivio resta in manutenzione con il journal conservato come prova, e la guida d'uso non descrive ancora una procedura manuale per uscirne.
- **Possibile gestione**: un'azione "riprova il ripristino" che esegue il recovery nel processo e, se riesce, azzera lo stato; documentare la procedura manuale per il caso in cui il recovery non riesce.

## 3. Nessuna copia dei dati precedenti dopo un import web

Da riga di comando e dall'app desktop la cartella precedente resta come `<data>.before-import-<timestamp>`. L'import web usa invece una copia di rollback interna, che serve solo fino al commit e poi viene eliminata: dopo il commit l'archivio sostituito non è più recuperabile. La guida d'uso lo dichiara e consiglia di esportare un backup prima.

- **Possibile gestione**: conservare la copia di rollback come `before-import-<timestamp>` finché l'utente non la elimina (costa lo spazio dell'archivio precedente), oppure proporre nella scheda un export automatico prima della conferma.

## 4. Un riavvio di Vite scarta l'anteprima di import

Lo staging verificato e il token di conferma appartengono al manager del processo. Alla chiusura del server uno staging fermo all'anteprima viene eliminato (`stop()`), e un nuovo manager all'avvio rimuove gli staging senza journal (`init()`). Sotto `npm run dev`, Vite si riavvia quando cambiano `.env` o la configurazione: se succede con un'anteprima aperta, il backup va caricato di nuovo. Con `npm run start` succede solo riavviando il server a mano.

- **Possibile gestione**: scrivere su disco i dati dell'anteprima (manifest verificato e impronta dello staging) e riadottare lo staging all'avvio, emettendo un nuovo token.

## 5. Confronto dei nomi senza maiuscole approssimato

Per rifiutare un backup con due percorsi che un filesystem senza distinzione fra maiuscole e minuscole considererebbe uguali (`case_collision`), il codice confronta i nomi con `toLowerCase()` (`portablePathsError` in [scripts/local-backup-format.mjs](../scripts/local-backup-format.mjs), lettura dello zip in [scripts/local-backup-zip.mjs](../scripts/local-backup-zip.mjs)). NTFS e APFS usano regole proprie, che per alcuni caratteri non ASCII non coincidono con `toLowerCase()`: in quei casi il controllo può rifiutare due nomi che il filesystem terrebbe distinti, o accettarne due che farebbe coincidere. Nel secondo caso l'estrazione fallisce comunque, perché i file sono creati in modo esclusivo nello staging, e l'archivio non viene toccato.

- **Possibile gestione**: limitare i nomi ammessi nel formato a un insieme su cui le regole coincidono, oppure verificare la collisione sul filesystem di destinazione durante l'estrazione.

## 6. Controllo della sync Google Drive permissivo in caso di errore

L'import web rifiuta con `drive_sync_active` quando la sync Drive è accesa. Lo stato viene chiesto al worker Drive del processo (`syncState` in [scripts/local-backup-restore.mjs](../scripts/local-backup-restore.mjs)); se il worker non è disponibile o la lettura dello stato fallisce, l'errore viene assorbito e il controllo vale "spenta". In quel caso l'import procede, e una sync Drive in realtà attiva caricherebbe l'archivio importato senza che l'utente abbia scelto quale copia tenere.

- **Possibile gestione**: distinguere "spenta" da "stato non leggibile" e rifiutare nel secondo caso, oppure leggere lo stato persistito su disco invece di quello in memoria.
