# `@oam/test-utils`

Helper dei test d'integrazione condivisi da indexer, API e, dalla Fase 7, keeper. Nato il 2026-12-06 (passo 3 di `localHelpers/api-roadmap.md`) spostando qui gli helper che l'indexer aveva in `apps/indexer/test/helpers/`, quando il test end-to-end dell'API ha avuto bisogno degli stessi.

| File | Cosa contiene |
|---|---|
| `database.ts` | `testDatabaseUrl(envFile, label)` (con `assertTestDatabaseUrl` di `@oam/node-utils`: nome che finisce in `_test`, diverso da `DATABASE_URL`), `migrateTestDatabase(url)` per il setup globale, `resetDatabase(prisma)` |
| `hooks.ts` | `useTestDatabase(url)`: client per file, tabelle svuotate prima di ogni test, chiusura alla fine. Sottopercorso `@oam/test-utils/hooks` |
| `anvil.ts` | `ANVIL_CHAIN_ID`, `testRpcUrl(envFile)`, `probeAnvil(url)` per saltare le suite senza anvil |
| `mint.ts` | `prepareMint(rpcUrl)`: mint, redeem, trasferimenti, movimenti di prezzo e chiamate dei keeper su anvil puro, con i mock rinfrescati; `signTypedData(who, typedData)` firma typed data EIP-712 con la chiave di un compratore, senza transazioni (dal 2026-12-10, per `LinkWallets` nei test dell'API) |
| `multisig.ts` | `multiSigDriver(rpcUrl)`: il MultiSig di anvil guidato dai suoi owner, con le firme EIP-712 di conferma |

Regole:

- lo importano solo i test: nessun file sotto `src/` di un servizio. È una `devDependency`;
- ogni servizio lega il suo `.env` in involucri sottili sotto `test/helpers/` (`env.ts`, `db.ts`, `anvil.ts`), così i test importano senza percorsi di file;
- `database.ts` e l'indice non importano vitest: li importa il setup globale, dove vitest non si può caricare. Gli hook stanno in `hooks.ts`;
- tutti i servizi usano lo stesso `oam_test`: due suite d'integrazione non si lanciano insieme;
- quello che vale per un solo servizio resta nel servizio (`dump.ts`, `fakeChain.ts`, `rpcServer.ts` dell'indexer).
