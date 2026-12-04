# Backup locale — limiti noti

Limiti rimasti dopo l'implementazione del backup locale (branch `feat/local-backup`, stato al commit `e3e1d86`, 2026-12-03). Nessuno corrompe l'archivio locale; sono comportamenti da gestire in un secondo momento. Il piano è in [local-backup-implementation.md](local-backup-implementation.md), la guida d'uso in [local-backup-operations.md](local-backup-operations.md).

Quando un limite viene risolto, toglilo da questo file nello stesso commit.

| # | Limite | Dove | Effetto |
| --- | --- | --- | --- |
| 6 | Il controllo "sync Google Drive attiva" vale "spenta" se lo stato non si legge | Web | Un import può partire con Drive attivo |

## 6. Controllo della sync Google Drive permissivo in caso di errore

L'import web rifiuta con `drive_sync_active` quando la sync Drive è accesa. Lo stato viene chiesto al worker Drive del processo (`syncState` in [scripts/local-backup-restore.mjs](../scripts/local-backup-restore.mjs)); se il worker non è disponibile o la lettura dello stato fallisce, l'errore viene assorbito e il controllo vale "spenta". In quel caso l'import procede, e una sync Drive in realtà attiva caricherebbe l'archivio importato senza che l'utente abbia scelto quale copia tenere.

- **Possibile gestione**: distinguere "spenta" da "stato non leggibile" e rifiutare nel secondo caso, oppure leggere lo stato persistito su disco invece di quello in memoria.
