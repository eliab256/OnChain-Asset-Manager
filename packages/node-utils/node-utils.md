# `@oam/node-utils`

Codice Node condiviso dai servizi off-chain: indexer, API e, dalla Fase 7, keeper. Nato il 2026-12-06 (passo 1 di `localHelpers/api-roadmap.md`) spostando qui logger e segreti dell'indexer, per non averne tre copie.

| File | Cosa contiene |
|---|---|
| `logger.ts` | log in righe JSON (`bigint` come stringhe), `errorMessage`, `errorFields` con lo stack, `logger.redact` |
| `secrets.ts` | `maskUrl`, `urlSecrets`, `redact`: le regole sono in `apps/indexer/indexer.md` §2, "Segreti negli URL" |
| `env.ts` | lettori delle variabili (`readUrl`, `readUrlList`, `readPositiveInt`, `readBoolean`, `isSet`) e `ConfigError(service, problems)`. Ogni lettore aggiunge il suo problema a una lista invece di lanciare, così `loadConfig` di ogni servizio li elenca tutti insieme |
| `testDatabase.ts` | `assertTestDatabaseUrl`: il DB dei test d'integrazione deve finire in `_test` e non essere `DATABASE_URL`. Una sola regola per tutti i pacchetti, perché i test svuotano le tabelle |
| `serviceProcess.ts` | `startServiceProcess`: un servizio come processo figlio per i test (righe del logger lette come JSON, `waitFor`, `stop` con segnale, `exitCode` per un avvio fallito). Lo importano solo i test |

Regole:

- niente viem, Prisma, Express o pacchetti del protocollo: se una funzione ne ha bisogno, sta nel servizio;
- il logger tiene i segreti registrati in una variabile del modulo. Va bene perché ogni processo ha un solo modulo `@oam/node-utils`; un servizio li registra all'avvio, prima di scrivere qualunque riga;
- unit test accanto ai sorgenti, `npm test --workspace @oam/node-utils`.
