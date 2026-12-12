# API (`@oam/api`)

Come è fatto il processo dell'API: layer, configurazione, avvio e chiusura, test, come si scrive un endpoint. Se cambi una convenzione descritta qui, aggiorna questo file nello stesso commit.

**Stato (2026-12-12): Parti A e B e passi 10, 11, 12, 13 e 15 di `localHelpers/api-roadmap.md` fatti.** C'è il pacchetto con configurazione, client RPC per chain, `createApp(deps)`, le due probe `/healthz` e `/readyz`, la chiusura pulita su SIGTERM e l'ossatura HTTP (§6): costruttore delle rotte con validazione, busta, serializzazione e cursore, errori in problem+json, prefisso `/v1/{chainId}` e CORS. Ci sono le 36 rotte pubbliche di §7 (Index, storici, utente senza sessione, admin, governance, keeper), provate su righe scritte via Prisma e tutte insieme end-to-end su dati scritti dall'indexer vero da uno scenario su anvil. Dal passo 10 ci sono anche SIWE, sessioni, controllo di `Origin` e rate limit (§8). Dal passo 11 ci sono i dati personali in lettura (costo e PnL in `getUserPositions`, notifiche, trasferimenti in attesa di prezzo, wallet collegati) e `markNotificationsRead` (§9). Dal passo 12 le scritture dei collegamenti fra wallet e dei prezzi dichiarati, con i costi ricalcolati nella stessa transazione sotto il lock condiviso con l'indexer (§10). Dal passo 13 le firme off-chain del MultiSig (§11). Dal passo 15 gli aggiornamenti in tempo reale via SSE (§12). Il contratto di tutte le rotte (forma delle risposte, filtri, ordinamento, paginazione, accesso) è congelato in §7 dal 2026-12-06: un endpoint nuovo si scrive come dice lì, e una modifica a §7 va decisa con l'utente prima del codice.

Cosa sta dove:

- questo file: come è fatto il processo;
- `localHelpers/apis.md`: cosa espone l'API (nome e scopo di ogni voce, livelli di accesso, SIWE);
- `packages/db/db.md`: cosa c'è in ogni tabella;
- `localHelpers/api-roadmap.md`: l'ordine dei lavori, con lo stato di ogni passo e le decisioni prese prima di iniziare.

## 1. Principi

- **Si legge dal DB.** L'indexer scrive, l'API legge. Una chiamata RPC solo quando il dato non c'è (saldo ETH del MultiSig) o quando una risposta va verificata sulla chain (SIWE con ERC-1271, firme di smart wallet, firme del MultiSig).
- **Nessuno stato nel processo.** Sessioni, nonce e contatori del rate limit stanno nel DB. Niente cache in memoria che cambi una risposta. Qualunque istanza si può fermare in qualunque momento, e due istanze sulla stessa base rispondono uguale (prova al passo 17, poi Fase 10).
- **Il backend non ha chiavi** e non manda transazioni: raccoglie firme e basta.
- **Servizi separati dagli handler HTTP.** Un servizio riceve il client Prisma e parametri già validati, mai `Request` o `Response` di Express, così un GraphQL futuro in sola lettura li riusa.

## 2. Pacchetti e configurazione

| Dipendenza | Uso |
|---|---|
| `express` 5 | server HTTP. Le promise rifiutate negli handler arrivano da sole al gestore degli errori: niente wrapper `asyncHandler` |
| `zod` 4 | schemi di input e output; dal passo 4 anche la fonte dello schema OpenAPI |
| `viem` | un client HTTP per chain, solo per le verifiche on-chain |
| `@oam/db` | `createPrismaClient`, i tipi generati, `walletGroupOf`, `recomputeCostsOfUsers` e `lockPersonalCosts` (dal passo 12) |
| `@oam/abi` | `supportedChainIds` e indirizzi dei contratti |
| `@oam/sdk` | definizioni delle chain (`supportedChains`), typed data (`LinkWallets` e `DeclareTransferCost` dal passo 12), `decodeProposal` e la matematica di NAV e pesi |
| `@oam/node-utils` | logger con redazione dei segreti, maschera degli URL, lettori delle variabili d'ambiente, helper dei test (`packages/node-utils/node-utils.md`) |

Variabili in `apps/api/.env` (modello in `.env.example`), validate all'avvio da `loadConfig`. Come nell'indexer, tutti i problemi escono insieme in un solo `ConfigError`.

| Variabile | Significato |
|---|---|
| `PORT` | porta del server, default 3001 |
| `HOST` | interfaccia su cui ascolta, default `127.0.0.1` (dal 2026-12-06, revisione di sicurezza): l'API si raggiunge solo da questa macchina (proxy di Vite, load balancer della Fase 10 con `network_mode: host`), così le probe restano interne e `TRUST_PROXY` non si aggira connettendosi direttamente a un'istanza. Indirizzo IP o `localhost`; `0.0.0.0` solo dentro un container |
| `DATABASE_URL` | il DB scritto dall'indexer (Postgres di `docker-compose.yml`). Obbligatoria |
| `FRONTEND_ORIGIN` | l'unica origine del browser accettata. Default `http://localhost:5173` (Vite) **solo finché tutte le chain supportate sono di sviluppo** (31337, 31338); con un deploy su un'altra chain la variabile è obbligatoria, così un deploy che la dimentica non dà il CORS di un'API pubblica a una pagina su localhost (revisione del 2026-12-06). Solo schema, host e porta: un percorso, una query o delle credenziali sono un errore. Una `/` finale si toglie, perché l'header `Origin` non ce l'ha mai e il confronto è esatto. La usano CORS (passo 2) e il controllo CSRF delle scritture (passo 10) |
| `RPC_URL_<chainId>` | RPC HTTP di una chain, una variabile per chain (`RPC_URL_31337`, `RPC_URL_31338`). Il chain id deve avere `deployments/<chainId>.json`. Facoltative. Una variabile vuota conta come assente |
| `TRUST_PROXY` | numero di proxy davanti all'API di cui fidarsi per `X-Forwarded-For` (`trust proxy` di Express), default 0. Con 0 l'IP del client è quello della connessione TCP e un header falsificato non cambia niente; dietro il load balancer della Fase 10 vale 1. Il rate limit conta per `req.ip`, quindi questa variabile decide se si può aggirare. **Con 1 l'API deve essere raggiungibile solo dal load balancer** (rete privata o `127.0.0.1`): con un hop fidato `req.ip` è l'ultimo indirizzo di `X-Forwarded-For`, e un client che si connette direttamente all'istanza lo sceglie lui |
| `RATE_LIMIT_GLOBAL`, `_CLIENT`, `_NETWORK`, `_NONCE`, `_VERIFY`, `_COST_WRITE`, `_MULTISIG_SIGNATURE` | richieste al minuto del rate limit (§8): tutti insieme (default 30000), un client (300), un /48 IPv6 (1500), `GET /v1/siwe/nonce` di un client (10), `POST /v1/siwe/verify` di un client (10), scritture che ricalcolano i costi personali di un client e di un wallet di sessione (20), `submitMultisigSignature` di un client (10) |
| `SSE_MAX_PER_CLIENT`, `SSE_MAX_CONNECTIONS` | stream SSE aperti per istanza (§12): di un client (default 5) e in tutto (default 1000). Oltre il limite 429 `RATE_LIMITED` |
| `CLEANUP_INTERVAL_MS` | intervallo della pulizia di nonce scaduti, sessioni scadute e finestre del rate limit più vecchie di un'ora (default 300000) |
| `TEST_DATABASE_URL` | solo per i test d'integrazione (§5), mai letta dal processo |

**RPC.** `createChainClients` (`src/chain.ts`) crea un client per ogni `RPC_URL_<chainId>`, con la definizione della chain presa da `supportedChains` dell'SDK. Timeout di 5 s e un solo retry: c'è un utente che aspetta, e un RPC lento si segnala meglio con un 503. All'avvio `checkChainClients` chiede `eth_chainId` a ognuno:

- chain id diverso da quello del nome della variabile: l'avvio si ferma (`ChainIdMismatchError`, URL mascherato). Una firma verificata sulla chain sbagliata sarebbe accettata o rifiutata per il motivo sbagliato;
- RPC che non risponde: un `warn`, e l'avvio continua. Gli endpoint on-chain di quella chain risponderanno 503 finché non torna;
- chain supportata senza variabile: una riga `info` all'avvio. Tutto quello che si legge dal DB funziona lo stesso.

**Segreti.** Le stesse due difese dell'indexer (`apps/indexer/indexer.md` §2), dal codice condiviso: `describeConfig` stampa degli URL RPC solo protocollo e host e del DB maschera la password; `logger.redact(configSecrets(config))` toglie le parti segrete da ogni riga di log. Niente `console.log` diretti.

## 3. Layer

```
src/
  config.ts          variabili d'ambiente validate
  chain.ts           client viem per chain e controllo del chain id all'avvio
  app.ts             createApp(deps): l'app Express, senza aprire porte
  index.ts           avvio, ascolto, chiusura pulita su SIGINT / SIGTERM
  http/              ossatura uguale per ogni rotta (§6)
    route.ts           resourceRoute, listRoute, buildRouters: validazione, busta, cursore, prefisso della chain
    schemas.ts         scalari di output (uintString, blockNumberString, isoDate…), di input (addressIn, uintIn, txHashIn, eoaSignatureIn), queryList, paginationQuery
    cursor.ts          cursore base64url con chiave d'ordine e impronta dei filtri
    problem.ts         ApiError, codici e status di §7, schema Problem
    errorHandler.ts    404 delle rotte sconosciute e conversione di ogni errore in problem+json
    cors.ts            CORS solo per FRONTEND_ORIGIN
    session.ts         cookie __Host-oam_session, token e hash, sessionLoader (§8)
    rateLimit.ts       rateLimiter: tre finestre in RateLimitCounter (§8)
    clientKey.ts       chiave del client: IPv4, o prefisso IPv6 /64
    events.ts          cursore, ordine e intervalli delle liste di eventi
  routes/            definizioni delle rotte: schemi, accesso, handler che chiama un servizio
    index.ts           apiRoutes: l'elenco delle rotte /v1, nell'ordine della tabella di §7
    health.ts          /healthz, /readyz (fuori dal costruttore: niente busta)
    indexes.ts         Index: lista, dettaglio, composizione, statistiche, holder, proposte di pesi
    history.ts         serie di NAV e prezzi, trade, rebalance, fee di un Index
    users.ts           posizioni, saldi, trade, trasferimenti, allowance di un indirizzo
    governance.ts      ruoli, MultiSig, Timelock, upgrade, feed, azioni dell'IndexManager, contratti
    keeper.ts          candidati al rebalance, pesi eseguibili, fee, azioni fallite, feed vecchi, tentativi, stato dell'indexer
    session.ts         nonce SIWE, verifySiwe, sessione, logout, logoutAll
    me.ts              dati personali della sessione e le tre scritture del passo 12
  services/          query e logica, senza tipi di Express (stessi nomi delle rotte)
    health.ts          checkDatabase: SELECT 1 con un limite di tempo
    meta.ts            getIndexedBlock: il blocco di Checkpoint per meta.indexedBlock
    chainTime.ts       getChainNow: l'ora dell'ultimo blocco indicizzato, l'"adesso" delle regole a tempo
    indexes.ts         requireIndex (404), valuationOf (valutazione con l'SDK) e i servizi degli Index
    history.ts         serie in SQL, decodeReason, storici
    positions.ts       getPublicPositions
    users.ts           saldi, trade, trasferimenti, allowance
    governance.ts      contractNames, roleNameOf, decodeCall e i servizi di governance
    keeper.ts          servizi del keeper e dello stato dell'indexer
    sessions.ts        nonce e sessioni: creazione, apertura in una transazione, revoca
    siwe.ts            controlli del messaggio EIP-4361 e della firma
    access.ts          gruppo della sessione e visibilità dei dati personali
    me.ts              wallet collegati e trasferimenti in attesa di prezzo
    walletLinks.ts     linkWallets, unlinkWallet (§10)
    transferCosts.ts   declareTransferCost (§10)
  schemas/           schemi zod di dominio, uno per area come le rotte
  openapi.ts         buildOpenApiDocument, openApiPath
```

Regole:

- `routes/` usa `http/`, `services/` e `schemas/`; `services/` non importa niente da `routes/`, da `http/` né da Express, salvo `ApiError` per un 404 di dominio (`INDEX_NOT_FOUND`). `config.ts` e `chain.ts` stanno sotto tutti.
- **`createApp(deps)`** riceve tutto quello che fa I/O: `prisma`, `chains` (la mappa dei client viem), `frontendOrigin`, `shutdown` (un `AbortSignal`), `dbCheckTimeoutMs`, `trustProxy` e `routes` (default `apiRoutes`). Solo `index.ts` apre connessioni. I test passano un Prisma finto, un client sul DB dei test, una mappa vuota di chain o rotte di prova.
- Ordine dei middleware: intestazioni comuni, CORS, `express.json` (al massimo 16 KB, `MAX_BODY_BYTES`), probe, `/v1/openapi.json`, poi su `/v1` il rate limit e il caricamento della sessione, rotte globali su `/v1`, rotte di chain su `/v1/:chainId`, 404, gestore degli errori. Le rotte globali vengono prima, così `/v1/session` non si legge come un chain id.
- Express non annuncia se stesso (`x-powered-by` spento).
- Ogni risposta, comprese le probe e i 404, ha `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` e `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` (§7, "Cache" e "Intestazioni"): un middleware in `createApp`, prima delle rotte.

## 4. Avvio e chiusura

`index.ts`: carica `apps/api/.env`, `loadConfig`, registra i segreti nel logger, crea Prisma e i client RPC, controlla gli RPC, poi ascolta su `PORT` (un `EADDRINUSE` ferma l'avvio con exit code 1, non arriva più tardi come eccezione).

Su SIGINT o SIGTERM:

1. `shutdown` viene annullato e `/readyz` risponde 503 con `draining: true`, così il load balancer smette di mandare richieste anche su una connessione keep-alive già aperta;
2. `server.close()` smette di accettare connessioni e chiude subito quelle ferme;
3. gli stream SSE aperti (§12) si chiudono subito, perché non finiscono mai da soli e il browser si ricollega a un'altra istanza; le altre richieste in corso hanno 10 s per finire (`SHUTDOWN_GRACE_MS`), poi le connessioni rimaste si tagliano;
4. la connessione `LISTEN` (§12) si chiude, poi `prisma.$disconnect()`, `api stopped cleanly` ed exit code 0.

Dopo l'ascolto parte la pulizia periodica (`src/services/cleanup.ts`, §8), subito e poi ogni `CLEANUP_INTERVAL_MS`; allo stop si ferma il timer e si aspetta il giro in corso prima di chiudere il server. Un secondo segnale durante l'attesa esce subito con 130. Un errore all'avvio scrive `api stopped` con il messaggio e lo stack ed esce con 1.

**Probe.** Pubbliche, fuori da `/v1/{chainId}` perché descrivono l'istanza e non una chain, e fuori dallo schema OpenAPI del front-end. Niente busta `{ data, meta }` di §7: le leggono il load balancer e gli operatori.

- `GET /healthz`: `{"status":"ok"}`. Risponde il processo, senza toccare il DB.
- `GET /readyz`: `SELECT 1` con un limite di 2 s (`DB_CHECK_TIMEOUT_MS`). Risponde 200 `{"status":"ready","database":"ok","draining":false}`, oppure 503 con `database` a `unreachable` o `timeout`, o con `draining: true`. Il motivo di un errore va nel log come `warn`, mai nella risposta. Il limite di tempo c'è perché il driver `pg` non ne ha uno di default sulla connessione: con Postgres appeso la probe resterebbe appesa anche lei.

Oggi le probe sono raggiungibili da chiunque raggiunga l'API, e `/readyz` fa una query a ogni chiamata e dice se il DB è giù o l'istanza si sta chiudendo. Nella Fase 10 l'API ascolta solo sulla rete del load balancer e le probe restano interne; il limite del pubblico non le tocca (§7, "Rate limit"). Rilievi MEDIA-1 e INFORMATIVA-5 della revisione del 2026-12-06.

## 5. Test

Come nell'indexer, due progetti vitest:

- `npm test --workspace @oam/api`: unit test accanto ai sorgenti (`src/**/*.test.ts`), senza DB né RPC. Le probe si provano con un Prisma finto (`{ $queryRaw }`): query riuscita, fallita, appesa e processo in chiusura;
- `npm run test:integration --workspace @oam/api`: `test/**/*.integration.test.ts`, con Postgres acceso (`make db`) e, per i file `*.anvil.integration.test.ts`, anvil caricato dallo snapshot. `TEST_DATABASE_URL` e `TEST_RPC_URL` in `apps/api/.env`. È lo stesso `oam_test` dei test dell'indexer: le due suite d'integrazione non vanno lanciate insieme.

**Harness** (dal passo 3, 2026-12-06), lo stesso dell'indexer, dal pacchetto `@oam/test-utils` (`packages/test-utils/test-utils.md`). `test/helpers/env.ts` lega `apps/api/.env`; `test/setup/globalSetup.ts` applica le migrazioni a `oam_test` con `migrateTestDatabase`; un file chiama `useTestDatabase()` di `test/helpers/db.ts`, che apre un client per il file e svuota le tabelle prima di ogni test. L'app di un file si crea una volta sola nel `beforeAll`, mentre il client esiste solo dopo il `beforeAll` dell'harness: il test le passa un `Proxy` che inoltra ogni chiamata al client del momento. Le righe si scrivono via Prisma con piccole funzioni nel file di test.

Le richieste HTTP sono vere: `serve(app)` di `test/helpers/http.ts` ascolta su una porta effimera di `127.0.0.1` e `request` usa `fetch`. È quello che fa supertest, senza la dipendenza. `closedPort()` dà una porta su cui non ascolta nessuno, per un DB o un RPC giù.

Il processo intero si prova con `startServiceProcess` di `@oam/node-utils` (lo stesso helper dell'indexer): avvio con un RPC irraggiungibile, probe, SIGTERM con exit code 0; un RPC finto che risponde con chain id 1 ferma l'avvio; una configurazione sbagliata elenca tutti i problemi ed esce con 1.

**File di test delle rotte**: `test/positions.integration.test.ts` (passo 3), `test/indexes.integration.test.ts` (Index e serie), `test/activity.integration.test.ts` (utente, governance, keeper), tutti su righe scritte via Prisma con le funzioni di `test/helpers/rows.ts`; `test/helpers/app.ts` dà `useApp(db)` (l'app del file e un `get` che controlla lo status) e `allPages` (segue `nextCursor` fino alla fine). `test/routes.anvil.integration.test.ts` chiama tutte le rotte su uno scenario su anvil scritto dall'indexer vero: ogni risposta passa da `numberPaths` con l'elenco dei campi che possono essere numeri, e le cifre che ha anche la chain (supply, somma degli holder, saldo, allowance, owner e saldo del MultiSig) devono coincidere. Una rotta nuova entra in quel test da sola, perché il test scorre `apiRoutes`; se ha un parametro di percorso nuovo va aggiunto al suo `sample`.

**End-to-end su anvil** (`test/positions.anvil.integration.test.ts`): `evm_snapshot`, un mint vero con `prepareMint` di `@oam/test-utils`, poi l'indexer vero come processo figlio (`startServiceProcess`, cwd `apps/indexer`, `DATABASE_URL` di test, `RPC_URL` = `TEST_RPC_URL`, niente WebSocket, polling a 500 ms). Il test aspetta che `Checkpoint` superi il blocco del mint, ferma l'indexer (exit code 0) e chiede all'API. Il saldo deve essere `balanceOf` letto sulla chain al blocco indicizzato. Prima di avviare l'indexer la stessa richiesta risponde `indexedBlock: null` e nessuna posizione: è il segnale con cui il front-end capisce che l'indexer è indietro. Alla fine `evm_revert`. Senza anvil la suite si salta, con il motivo nel titolo: va controllato che non risulti `skipped`. Il test usa l'indexer e non lo importa: il flusso indexer → DB → API è quello vero, e l'API non dipende dal codice di un'altra app.

## 6. Come si scrive un endpoint

Dal passo 2 (2026-12-06) una rotta è un dato: si scrive con `resourceRoute` o `listRoute` di `src/http/route.ts` e si aggiunge ad `apiRoutes` in `src/routes/index.ts`. Il costruttore fa tutto il resto allo stesso modo per ogni rotta, quindi una rotta non può dimenticare un controllo. La stessa lista servirà al passo 4 per lo schema OpenAPI.

```ts
export const getIndexRoute = resourceRoute({
  operationId: "getIndex",                 // il nome della voce di apis.md
  summary: "One Index with weights, fees and reserves",
  method: "get",
  path: "/indexes/:index",                 // relativo a /v1/{chainId}
  scope: "chain",                          // "global" per le rotte di §7 senza chain
  access: "public",                        // "session" dal passo 10, "signature" verifica la firma nell'handler
  params: { index: addressIn },
  query: {},                               // ogni altro parametro risponde 400
  response: IndexDetail,                   // schema di `data`, con gli scalari di http/schemas.ts
  handler: ({ params }, ctx) => getIndex(ctx.prisma, ctx.chainId, params.index),
});
```

Cosa fa il costruttore:

1. **Validazione.** `params`, `query` e `body` si danno come campi di un oggetto zod; il costruttore li chiude con `z.strictObject`, quindi un parametro sconosciuto risponde 400. I tre si validano insieme e un solo 400 `VALIDATION_FAILED` elenca tutti i campi sbagliati (`errors: [{ location, path, message }]`). Un parametro a valore singolo ripetuto (`?kind=A&kind=B`) arriva come array e viene rifiutato. Per i valori multipli si usa `queryList(item)`, che ne accetta al massimo 20 (`MAX_LIST_VALUES`).
2. **Body.** Con `body` la richiesta deve essere `application/json` (415 altrimenti, così un form HTML non passa). JSON rotto 400, oltre 16 KB 413 `PAYLOAD_TOO_LARGE`.
3. **Chain.** Su `/v1/:chainId` un valore non numerico risponde 404 `ROUTE_NOT_FOUND`, un numero senza deploy 404 `CHAIN_NOT_SUPPORTED`. L'handler riceve `ctx.chainId` già tipizzato come `SupportedChainId`.
4. **Meta.** `meta.chainId` e `meta.indexedBlock` (da `Checkpoint`). `indexedBlock` si legge **prima** dei dati: così i dati contengono almeno tutti i blocchi fino a lì. Letto dopo, potrebbe nominare un blocco che i dati non contengono ancora, e il front-end smetterebbe di aspettare la sua tx.
5. **Serializzazione.** Il servizio restituisce i tipi di Prisma (`bigint`, `Decimal`, `Date`) e lo schema di risposta li converte: `uintString(unità)` e `intString(unità)` per gli importi, `blockNumberString`, `isoDate`, `addressOut`, `txHashOut`. Ogni scalare finisce in una `pipe` verso il tipo JSON, che è quello che descriverà l'OpenAPI. `Decimal` si scrive con `toFixed()`: `toString()` passa alla notazione esponenziale da 1e21 e un milione di token in wei diventerebbe `"1e+24"`. Se un servizio restituisce qualcosa che lo schema non descrive (un `number` per un importo), la risposta è 500 e l'errore va nel log: è un bug della rotta, non un errore del client.
6. **Errori.** Un handler o un servizio lancia `ApiError(code, detail)` per gli errori del client. Gli errori che Express o body-parser hanno già marcato come colpa del client (`status` 4xx secondo la convenzione di `http-errors`, per esempio un parametro del percorso con percent-encoding rotto, `/indexes/%E0`) rispondono 400 `BAD_REQUEST` e vanno nel log come `warn`, senza stack: un client che li manda in ciclo non deve sembrare un bug. Qualunque altra eccezione diventa 500 `INTERNAL_ERROR` senza dettagli, e nel log finiscono metodo, percorso (senza query string) e stack.

**Liste.** `listRoute` aggiunge da solo `limit` e `cursor` alla query. L'handler riceve `page: { take, after }`: legge al massimo `take` righe (la dimensione della pagina più una, per sapere se ce n'è un'altra) nell'ordine fisso della rotta, partendo dopo la chiave `after`. La rotta dichiara:

- `cursorKey`: lo schema della chiave nel cursore, dalla forma JSON (stringhe e numeri) ai valori tipizzati;
- `keyOf(row)`: la chiave di una riga in forma JSON. `keyOf` riceve la riga come la restituisce il servizio, che può avere campi in più dello schema (l'`id` stabile di `KeeperAttempt`): la risposta li toglie, il cursore li usa. TypeScript non deduce il tipo della riga quando `keyOf` e l'handler hanno parametri non annotati: in quel caso si annota `keyOf` con il tipo restituito dal servizio.

Le liste di eventi usano i mattoni di `src/http/events.ts`: `eventCursorKey` e `eventKeyOf` per il cursore, `EVENT_ORDER` e `afterEvent(after)` per la query Prisma (la condizione "dopo il cursore" espansa, perché Prisma non confronta tuple), `eventFields` per blocco, tx, `logIndex` e ora di ogni riga, `timeRangeQuery`, `checkRange` e `timeWhere` per `from` e `to`. Una condizione `OR` del filtro va in `AND: [{ OR: … }, afterEvent(after)]`, altrimenti le due `OR` si sovrascrivono.

Una lista può aggiungere a `meta` dati propri della lista, uguali su ogni pagina, con `extraMeta: { shape, load }` (oggi `getTimelockOperations`, che mette in `meta.timelock` l'indirizzo e il `minDelay` corrente).

L'impronta del cursore copre percorso, parametri, filtri e chain: un cursore di un Index non vale su un altro, né su un'altra chain. Il cursore non è firmato: una chiave inventata sposta solo la pagina in un altro punto di dati pubblici, e viene validata come qualunque input.

**CORS.** Solo `FRONTEND_ORIGIN` riceve `Access-Control-Allow-Origin`, `Access-Control-Allow-Credentials: true` e `Access-Control-Expose-Headers: Retry-After` (dal 2026-12-10, rilievo 2.4 di `localHelpers/api-feedback.md`: senza, il front-end legge `null` da `Retry-After` di un 429). Il preflight permette `GET, POST, DELETE` e l'header `Content-Type`, con `Max-Age` di 10 minuti. Un'altra origine non riceve nessun header CORS: il suo browser non legge la risposta e, per una scrittura JSON, non manda la richiesta dopo il preflight. `Vary: Origin` su ogni risposta. Il controllo di `Origin` sulle scritture con il cookie è un'altra cosa e arriva al passo 10: un form HTML non fa preflight.

**Test di una rotta.** Unit sul servizio con il DB dei test, e richieste HTTP vere sulla rotta. `numberPaths(json)` di `test/helpers/json.ts` elenca i percorsi di ogni numero JSON della risposta: il test lo confronta con i soli campi che possono essere numeri (`chainId`, `logIndex`, pesi). È il controllo che nessun importo in wei esca come numero. Ogni rotta dichiara il suo livello di accesso, e da quando ci sono i dati personali un test controlla che senza sessione `personal` sia `null`.

## 7. Contratto dell'API (congelato il 2026-12-06)

Deciso con l'utente prima del passo 2, per non cambiare dopo rotte già scritte e un client già generato. Una modifica a questa sezione si propone all'utente prima del codice, come una migrazione.

### Forma delle risposte

- **Busta.** Una risorsa: `{ "data": …, "meta": … }`. Una lista: `{ "data": [ … ], "page": { "nextCursor": "…" | null }, "meta": … }`. `meta` ha sempre `chainId` e `indexedBlock`, il blocco di `Checkpoint` fino al quale arrivano i dati (stringa). Il front-end lo confronta con il blocco della sua ricevuta per sapere se l'indexer l'ha già vista. Le rotte fuori da una chain (sessione, collegamenti fra wallet) hanno `meta` senza quei due campi.
- **Errori**: `application/problem+json` (RFC 9457) con `code` stabile, mai stack, SQL o URL dell'RPC. Il catalogo è sotto.
- **Nessun totale** nelle liste: niente `COUNT(*)` a ogni pagina. I conteggi che servono stanno negli aggregati (`holderCount` di `getIndex`, `getIndexStats`).
- **Campi personali con forma fissa.** Una risposta che contiene dati personali (oggi `getUserPositions`) ha sempre l'oggetto `personal`, che vale `null` senza accesso, e `meta.access` (`"public"` o `"owner"`). Lo schema non cambia con la sessione, il client generato ha un tipo solo, e il test sui campi personali controlla `personal === null`. Nel codice: una rotta con `personal: true` in `resourceRoute` riceve `meta.access` dal costruttore, che lo ricava dalla risposta (`"owner"` se l'handler ha riempito `personal`, `"public"` se è `null`), così i due non possono dire cose diverse. Forma di `personal` in §9.
- **Numeri**: `bigint` e `Decimal` come stringhe decimali nelle unità di base (wei degli asset, 6 decimali per USDC, 18 per le shares, pesi in 1e6). **Tutti i valori in USD calcolati dall'API (TVL, valore di una posizione, costo, PnL) hanno 18 decimali**, come `NavSnapshot` e `PositionCost` (`packages/db/db.md`). `getIndex` restituisce anche i `decimals` dei due asset e delle shares. L'unità di ogni campo sta nella sua descrizione nello schema OpenAPI.
- **Date** ISO 8601 in UTC, numeri di blocco come stringhe, indirizzi in minuscolo.
- **Enum** con gli stessi valori del DB (stringhe maiuscole, `MINT`, `REBALANCE_EXECUTED`), ma definiti come enum zod nell'API: un valore nuovo nello schema Prisma non entra nell'OpenAPI finché non lo si aggiunge qui.
- **Identificativi pubblici**: un evento si identifica con `txHash` + `logIndex`, una proposta del MultiSig con `txId`, un'operazione del Timelock con `operationId`, una notifica con `(type, dedupKey)`. Gli `id` autoincrement del DB non escono mai: cambiano a ogni rollback di un reorg e a ogni replay.

### Input

- Indirizzi accettati in checksum o in minuscolo e normalizzati a minuscolo; uno non valido risponde 400.
- Un utente senza dati risponde 200 con lista vuota. Un Index, un asset, una proposta o un'operazione che non esistono rispondono 404 con il loro `code`.
- Un parametro di query sconosciuto risponde 400: un refuso del front-end non passa in silenzio.
- Liste di valori come parametro ripetuto (`?asset=0x…&asset=0x…`), al massimo 20 valori. Express 5 usa il parser "simple", che non accetta oggetti annidati.
- Scritture: solo `Content-Type: application/json` (415 altrimenti) e `Origin` uguale a `FRONTEND_ORIGIN` (403 altrimenti) su quelle con il cookie. **Il controllo di `Origin` dipende dal livello di accesso e dal metodo, non dalla presenza di un body**: si applica a ogni metodo diverso da `GET` su una rotta con sessione, anche senza body (`DELETE /v1/session`). Il 415 del costruttore scatta solo sulle rotte con `body`: senza il controllo di `Origin` una `POST` con il cookie e senza body partirebbe da un form HTML di un altro sito (INFORMATIVA-2 della revisione del 2026-12-06, fatto al passo 10). Le rotte con firma (`linkWallets`) non usano il cookie e non controllano `Origin`: una richiesta falsificata non ha le chiavi.

### Filtri

- Solo su colonne con un indice, ognuno validato da zod. I filtri di ogni rotta sono nella tabella sotto; un filtro nuovo passa da qui.
- Intervalli di tempo con `from` (incluso) e `to` (escluso) in ISO 8601. Al massimo 1 anno per richiesta, altrimenti 400 `RANGE_TOO_LARGE`.

### Ordinamento

- **Fisso per rotta**, scritto nella tabella e nello schema OpenAPI. Il client non sceglie la colonna. Solo le serie storiche vanno dal più vecchio, tutte le liste di eventi dal più recente.
- **Eventi** (trade, trasferimenti, rebalance, fee, azioni, storici): chiave `(timestamp, blockNumber, logIndex)` decrescente. `timestamp` usa gli indici esistenti `(chainId, <soggetto>, timestamp)`, e `blockNumber` con `logIndex` rendono l'ordine totale dentro lo stesso blocco. È l'ordine della chain e non cambia dopo un rollback o un replay. Prisma non fa il confronto fra tuple: la condizione del cursore si scrive espansa (`ts < x OR (ts = x AND (block < y OR (block = y AND logIndex < z)))`) o in SQL.
- **Holder**: `balance` decrescente, poi `user` crescente (indice `(chainId, indexAddress, balance)`).
- **Proposte del MultiSig**: `txId` decrescente. **Operazioni del Timelock**: blocco di schedulazione decrescente.
- **Righe off-chain** (`KeeperAttempt`): `(createdAt, id)` decrescente. Lì l'`id` è stabile, perché un reorg non le tocca; nel cursore va bene, nella risposta no.
- **Notifiche**: `blockNumber` decrescente; `createdAt` solo per quelle senza blocco (`PRICE_FEED_STALE`). `createdAt` è l'ora in cui l'indexer ha scritto la riga, non l'ora del blocco. Il raggruppamento per `(type, dedupKey)` si fa in SQL prima della pagina (deciso con l'utente il 2026-12-10, passo 11), con un gruppo per riga (`count` e l'ultima notifica): un gruppo non si spezza mai fra due pagine. Chiave del cursore: blocco (−1 senza blocco, quindi in fondo), `createdAt` dell'ultima riga, `type`, `dedupKey`, tutti decrescenti. Dettagli in §9.
- **Liste piccole e limitate senza paginazione**: Index, ruoli attuali, feed, contratti, saldi e posizioni di un utente, allowance di un utente. Restituiscono tutto, e il front-end ordina come vuole (per esempio gli Index per TVL, che è un valore calcolato e non una colonna).

### Paginazione

- A cursore. `limit` di default 50, massimo 200.
- Il cursore è base64url di `{ chiave d'ordine, impronta dei filtri }`. Un cursore usato con filtri diversi da quelli con cui è nato, o manomesso, risponde 400 `INVALID_CURSOR`, mai 500.
- Con l'indexer che avanza, le righe nuove arrivano in cima e la pagina successiva continua dalla chiave senza duplicati. Se un reorg toglie la riga del cursore, la pagina successiva parte comunque dalla chiave.

### Serie storiche

`getIndexNavHistory` e `getAssetPriceHistory`: `from` e `to` obbligatori; `interval` facoltativo fra `1h`, `1d` e `1w`. Con `interval` si restituisce l'ultimo punto di ogni intervallo, aggregato in SQL; senza, ogni punto. Al massimo 1.000 punti per risposta, altrimenti 400 `TOO_MANY_POINTS`: il client allarga `interval` o stringe l'intervallo. Ordine crescente, nessuna paginazione. Niente candele (apertura, minimo, massimo): è il grafico di un NAV.

### Accesso

- **Pubblico**: tutti i dati della chain, comprese le sezioni admin e keeper (ruoli, MultiSig, Timelock, feed, tentativi del keeper, azioni fallite, stato dell'indexer). Il testo degli errori passa già dalla redazione dei segreti e non contiene niente che non si ricavi dalla chain.
- **Sessione**: dati personali off-chain, solo per il wallet della sessione o un wallet del suo gruppo (`WalletLink`). Il parametro `address` non è una prova.
- **Firma EIP-712**: conferme del MultiSig e collegamento di un secondo wallet. Non richiedono login.
- **Rate limit**, tre livelli (rivisto dopo la revisione del 2026-12-06, MEDIA-1):
  - **globale**: un contatore unico su tutto `/v1` di una chain, con una soglia tarata al passo 10 su quanto regge Postgres. Ferma una botnet che resta sotto il limite su ogni singolo IP, e si può abbassare a mano per frenare tutto mentre si cerca una causa;
  - **per client**: 300 richieste al minuto. La chiave è `req.ip` (vedi `TRUST_PROXY`) per IPv4 e il **prefisso /64** per IPv6: un singolo cliente IPv6 ha di solito un /64 intero, e con la chiave sull'indirizzo intero cambierebbe indirizzo a ogni richiesta;
  - **per rotta**: 10 al minuto per client su `GET /v1/siwe/nonce`, che scrive una riga a ogni chiamata; dal 2026-12-12 (revisione di sicurezza, MEDIA-1, decisione dell'utente) 20 al minuto per client e per wallet di sessione sulle scritture che prendono il lock dei costi (`linkWallets`, `unlinkWallet`, `declareTransferCost`). Dal 2026-12-12 (decisione dell'utente, prima del passo 13) anche 10 al minuto per client su `submitMultisigSignature`, che legge la chain via RPC. La forma delle risposte non cambia: oltre il limite è il 429 `RATE_LIMITED` di sempre.

  Contatori in Postgres a finestra fissa (migrazione del passo 10). Oltre il limite 429 `RATE_LIMITED` con `Retry-After`. Le probe non stanno sotto `/v1`: si proteggono tenendole sulla rete interna (§4). Da misurare al passo 10: ogni richiesta aggiunge un upsert, quindi sotto attacco il limitatore stesso carica il DB; se la misura lo mostra, si valuta un primo filtro in memoria per istanza davanti al contatore condiviso, sapendo che conta per istanza.

### Intestazioni

Su ogni risposta: `X-Content-Type-Options: nosniff` e `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`. Una risposta d'errore riporta input del client (il percorso di un 404, il nome di un parametro sconosciuto), e niente di quello che manda l'API va eseguito o mostrato come pagina (BASSA-2 della revisione del 2026-12-06).

### Cache

`Cache-Control: no-store` su ogni risposta: i dati cambiano a ogni blocco e un reorg può riportarli indietro. Da rivedere nella Fase 10 solo per le rotte pubbliche, con un `max-age` breve.

### Codici di errore

| Status | `code` |
|---|---|
| 400 | `BAD_REQUEST` (richiesta illeggibile, già scartata da Express: percent-encoding rotto, body interrotto), `VALIDATION_FAILED` (con l'elenco dei campi), `INVALID_CURSOR`, `RANGE_TOO_LARGE`, `TOO_MANY_POINTS`, `INVALID_SIGNATURE`, `SIWE_INVALID` |
| 401 | `SESSION_REQUIRED` |
| 403 | `ORIGIN_FORBIDDEN`, `NOT_IN_GROUP` |
| 404 | `CHAIN_NOT_SUPPORTED`, `ROUTE_NOT_FOUND`, `INDEX_NOT_FOUND`, `ASSET_NOT_FOUND`, `MULTISIG_TX_NOT_FOUND`, `TRANSFER_NOT_FOUND` |
| 409 | `NONCE_USED`, `MULTISIG_TX_EXECUTED`, `ALREADY_CONFIRMED` |
| 413 | `PAYLOAD_TOO_LARGE` (body oltre 16 KB) |
| 415 | `UNSUPPORTED_MEDIA_TYPE` |
| 429 | `RATE_LIMITED` |
| 503 | `RPC_UNAVAILABLE`, `DB_UNAVAILABLE` (Postgres irraggiungibile, con `Retry-After: 5`) |
| 500 | `INTERNAL_ERROR` (la causa va nel log con lo stack) |

Un codice nuovo si aggiunge qui nello stesso commit dell'endpoint che lo usa.

`DB_UNAVAILABLE` (deciso con l'utente il 2026-12-10, rilievo 3.10 di `localHelpers/api-feedback.md`). Con Postgres giù fallisce già il rate limit, la prima query di ogni richiesta `/v1`, e prima tutte le risposte erano 500 `INTERNAL_ERROR` con uno stack nel log per ogni richiesta. `databaseUnavailableReason` (`src/http/errorHandler.ts`) riconosce gli errori di connessione di Prisma 7 con l'adapter `pg`: i `kind` `DatabaseNotReachable`, `ConnectionClosed`, `SocketTimeout` e `TooManyConnections` dell'adapter (in `meta.driverAdapterError.cause` di una query raw, codice `P2010`) e i codici Prisma `P1001`, `P1002`, `P1017` e `P2024`. La risposta è 503 con `Retry-After: 5`; nel log va al massimo un `warn` ogni 30 secondi, con il motivo e le richieste rifiutate nel frattempo, senza messaggio né stack. Quel contatore è stato del log, non di una risposta. Password sbagliata e database inesistente restano `INTERNAL_ERROR`: sono guasti di configurazione da correggere, non un'assenza momentanea.

`detail` ed `errors[].path` possono contenere input del client (un percorso, il nome di un parametro). Il front-end li mostra come testo, mai come HTML (`innerHTML`, `dangerouslySetInnerHTML`): altrimenti un link costruito apposta diventa un XSS (INFORMATIVA-1 della revisione del 2026-12-06).

### Eventi SSE

`GET /v1/{chainId}/updates` (passo 15). Eventi: `block` (pubblico: un blocco elaborato), `index` (pubblico: un Index cambiato), `position` e `notification` (solo alla sessione del wallet o del suo gruppo). Il payload contiene solo identificativi e numero di blocco; il front-end rilegge i dati con le rotte normali. Forma dei payload, limiti e regole in §12.

### Schema OpenAPI

Libreria scelta: `zod-openapi` 6 (2026-12-06, supporta zod 4). Usa il `.meta()` nativo di zod 4 senza modificare il prototipo, quindi gli schemi restano zod normali e la libreria si può cambiare senza riscriverli. Dal passo 2 ogni schema ha `.meta({ id, description })`.

Dal passo 4: `src/openapi.ts` costruisce il documento dalla lista `apiRoutes`, `npm run openapi --workspace @oam/api` lo scrive in `apps/api/openapi.json` (committato, come `generated.ts` di `@oam/abi`), `apps/api/check-openapi.sh` e il pre-commit falliscono se non è aggiornato, e l'API lo serve in `GET /v1/openapi.json`. Gli schemi riusati restano inline: diventano componenti solo quelli con `id`, così i nomi nel file non dipendono dall'ordine delle rotte. Dopo una modifica a rotte o schemi: `npm run openapi --workspace @oam/api` e `git add apps/api/openapi.json`. Escluse: `@asteasolutions/zod-to-openapi` (chiede `extendZodWithOpenApi`, cioè una patch di zod) e un generatore scritto a mano sopra `z.toJSONSchema`.

### Precisazioni della Parte B (2026-12-06)

Scrivendo le 36 rotte pubbliche alcune regole sopra si sono dovute precisare. Nessuna cambia la forma di una risposta già scritta:

- **"Adesso"** per le regole a tempo (proposta pronta o scaduta, feed vecchio, periodo di default di `getIndexStats`) è l'ora dell'ultimo blocco indicizzato, mai l'orologio del server: i contratti confrontano con `block.timestamp`, e su anvil le due ore possono essere lontane. Senza blocchi si usa l'orologio del server.
- **Fee raccolte in `getIndexStats`**: `feesCollectedUsdc` somma le `FeeCollection` dello stesso periodo dei trade (dal 2026-12-10, deciso con l'utente, rilievo 3.7: prima sommava tutta la storia, accanto a `feesUsdc` del periodo). Solo `accruedFeesUsdc` è uno stato e non un flusso del periodo; la storia intera delle raccolte è `GET /indexes/{index}/fees`.
- **Periodo di default di `getIndexStats`**: finisce 1 ms dopo l'ora dell'ultimo blocco indicizzato, così i trade di quel blocco contano (con `to` escluso e `to` uguale all'ora del blocco restavano fuori finché non arrivava un altro blocco; dal 2026-12-10, rilievo 2.3). Un `to` esplicito resta escluso.
- **Limite di un anno**: vale per le serie e per `getIndexStats`, che non sono paginate. Una lista paginata accetta anche un intervallo aperto o più lungo: il suo costo lo limita la pagina. `from` dopo `to` è sempre 400.
- **Serie di prezzi**: `answer` è nei decimali del feed. `decimals` e `priceUsd` (USD a 18 decimali) valgono solo per i round del feed corrente dell'asset, perché il DB non conserva i decimali dei feed sostituiti; per gli altri sono `null`. Un asset senza `PriceFeed` risponde 404 `ASSET_NOT_FOUND`.
- **Argomenti decodificati** (`decoded.args` delle proposte del MultiSig e delle chiamate del Timelock): ogni intero è una stringa decimale, anche i tipi piccoli (`uint8`, `uint24`, `int24`) che viem decodifica come `number`. Schema `JsonValue`, un'unione piatta: `z.json()` diventava un componente anonimo `__schemaN` nell'OpenAPI.
- **MultiSig**: gli owner vengono dall'evento `MultiSigInitialized` in `RawEvent` (non cambiano mai). `getMultisigInfo` risponde 503 senza RPC, perché il saldo è un suo campo; le liste no: `fundable` vale `null` senza RPC, se l'RPC non risponde o se il saldo non arriva entro 1 secondo (`FUNDABLE_BALANCE_TIMEOUT_MS`, dal 2026-12-10: una lista pubblica non aspetta i 5 secondi e il retry del client RPC per un campo facoltativo).
- **Trasferimenti di un utente**: senza mint (da `0x0`) e burn (verso `0x0`), che sono trade. Un trasferimento a se stessi compare una volta, con `direction: "self"`, ed entra sia in `direction=in` sia in `direction=out`.
- **Azioni fallite** (`getFailedActions`): unione di `IndexActionLog` con `success = false` e dei `Rebalance` falliti dentro un'esecuzione di pesi (`source: "WEIGHTS_UPDATE_REBALANCE"`). Senza gli skip di `db.md` (`REBALANCE` con `Index__RebalanceNotNeeded`, `COLLECT_FEES` con `Index__NoFeesToCollect`), esclusi nella query sul selettore preso dall'ABI, così la pagina resta piena (dal 2026-12-10, rilievo 2.2). Le due tabelle si leggono con lo stesso cursore e lo stesso `take`, poi si fondono e si taglia la pagina: con il keyset su tutte e due la pagina è esatta.
- **Upgrade**: `sameAsPrevious` segnala un re-upgrade alla stessa implementazione. Le righe sono poche (una per creazione e una per upgrade), quindi la lista si legge intera e la pagina si taglia in memoria.
- **Holder**: solo saldi maggiori di zero, cursore `(balance, user)`.
- **Stato dell'indexer**: `head` è `null` finché il reporter delle metriche non ha scritto `IndexerStatus`; `recentErrors` sono le ultime 20 righe.

### Rotte

Prefisso `/v1/{chainId}` salvo dove indicato. Nomi al plurale e in kebab-case. `{index}`, `{address}`, `{asset}` e `{owner}` sono indirizzi. Legenda: P = pubblica, S = con sessione, F = con firma; "pag." = paginata a cursore.

**Index**

| Rotta | Voce di `apis.md` | Accesso | Filtri | Ordine |
|---|---|---|---|---|
| `GET /indexes` | `listIndexes` | P | `asset` (ripetibile), `status` (`CREATED`, `INITIALIZED`) | tutti, per blocco di creazione |
| `GET /indexes/{index}` | `getIndex` | P | | |
| `GET /indexes/{index}/composition` | `getIndexComposition` | P | | |
| `GET /indexes/{index}/stats` | `getIndexStats` | P | `from`, `to` (default gli ultimi 30 giorni) per il volume | |
| `GET /indexes/{index}/holders` | `getIndexHolders` | P | | pag., saldo decrescente |
| `GET /indexes/{index}/weight-proposals/pending` | `getPendingWeightProposal` | P | | `data` è `null` senza proposta |
| `GET /indexes/{index}/weight-proposals` | `getIndexWeightsHistory` | P | `status` | pag., eventi |
| `GET /indexes/{index}/nav` | `getIndexNavHistory` | P | `from`, `to`, `interval` | serie crescente |
| `GET /indexes/{index}/rebalances` | `getIndexRebalances` | P | `outcome`, `from`, `to` | pag., eventi |
| `GET /indexes/{index}/trades` | `getIndexTrades` | P | `kind`, `from`, `to` | pag., eventi |
| `GET /indexes/{index}/fees` | `getIndexFeesHistory` | P | `from`, `to` | pag., eventi (raccolte); le fee di ogni trade stanno nei trade |
| `GET /assets/{asset}/prices` | `getAssetPriceHistory` | P | `from`, `to`, `interval` | serie crescente |

**Utente**

| Rotta | Voce di `apis.md` | Accesso | Filtri | Ordine |
|---|---|---|---|---|
| `GET /users/{address}/balances` | `getUserBalances` | P | | tutti |
| `GET /users/{address}/positions` | `getUserPositions` | P, `personal` con S | | tutti, una riga per wallet e il totale del gruppo |
| `GET /users/{address}/trades` | `getUserTrades` | P | `index`, `kind`, `from`, `to` | pag., eventi |
| `GET /users/{address}/transfers` | `getUserTransfers` | P | `direction` (`in`, `out`, `all`), `index` | pag., eventi |
| `GET /users/{address}/allowances` | `getUserAllowances` | P | | tutte |
| `GET /me/notifications` | `getUserNotifications` | S | `unread` | pag., notifiche |
| `POST /me/notifications/read` | `markNotificationsRead` | S | body: coppie `(type, dedupKey)` | |
| `POST /me/transfer-costs` | `declareTransferCost` | S, 20 al minuto per client e per wallet | body | |
| `GET /me/transfer-costs/pending` | `getPendingTransferCosts` | S | | tutti |
| `GET /updates` | `subscribeUpdates` | P, eventi personali con S | | SSE |

**Sessione e wallet collegati** (senza chain: valgono su tutte)

| Rotta | Voce di `apis.md` | Accesso |
|---|---|---|
| `GET /v1/siwe/nonce` | `getSiweNonce` | P, 10 al minuto per IP |
| `POST /v1/siwe/verify` | `verifySiwe` | P, apre la sessione |
| `GET /v1/session` | `getSession` | P (`data` è `null` senza sessione) |
| `DELETE /v1/session` | `logout` | S |
| `DELETE /v1/sessions` | `logoutAll` | S |
| `POST /v1/wallet-links` | `linkWallets` | F (due firme), 20 al minuto per client |
| `GET /v1/me/wallets` | `getLinkedWallets` | S |
| `DELETE /v1/me/wallets/{address}` | `unlinkWallet` | S, 20 al minuto per client e per wallet |

**Admin e governance**

| Rotta | Voce di `apis.md` | Accesso | Filtri | Ordine |
|---|---|---|---|---|
| `GET /roles` | `getRoles` | P | | tutti |
| `GET /roles/history` | `getRoleHistory` | P | `role`, `account` | pag., eventi (da `RawEvent`, poche decine di righe) |
| `GET /multisig` | `getMultisigInfo` | P | | saldo ETH via RPC, 503 senza |
| `GET /multisig/transactions` | `getMultisigTransactions` | P | `status` (`pending`, `ready`, `executed`) | pag., `txId` decrescente |
| `GET /multisig/transactions/{txId}` | `getMultisigTransaction` | P | | |
| `GET /multisig/transactions/{txId}/signatures` | `getMultisigSignatures` | P | | tutte |
| `POST /multisig/transactions/{txId}/signatures` | `submitMultisigSignature` | F, 10 al minuto per client | body: `signer`, `signature` | |
| `GET /multisig/owners/{owner}/pending` | `getPendingMultisigSignatures` | P | | tutte |
| `GET /timelock/operations` | `getTimelockOperations` | P | `status` | pag., schedulazione decrescente |
| `GET /upgrades` | `getUpgradeHistory` | P | `proxy` | pag., eventi |
| `GET /price-feeds` | `getPriceFeeds` | P | | tutti |
| `GET /price-feeds/proposals` | `getPriceFeedProposals` | P | `status` (`PENDING`, `EXPIRED`) | tutte |
| `GET /price-feeds/history` | `getPriceFeedHistory` | P | `asset` | pag., eventi |
| `GET /index-actions` | `getIndexActionsLog` | P | `index`, `caller`, `action`, `success` | pag., eventi |
| `GET /contracts` | `getProtocolContracts` | P | | tutti |

**Keeper e operativo**

| Rotta | Voce di `apis.md` | Accesso | Filtri | Ordine |
|---|---|---|---|---|
| `GET /keeper/rebalance-candidates` | `getIndexesToRebalance` | P | | tutti |
| `GET /keeper/executable-weight-updates` | `getExecutableWeightUpdates` | P | | tutte |
| `GET /keeper/collectable-fees` | `getCollectableFees` | P | | tutti |
| `GET /keeper/failed-actions` | `getFailedActions` | P | `action`, `index` | pag., eventi |
| `GET /keeper/stale-price-feeds` | `getStalePriceFeeds` | P | | tutti |
| `GET /keeper/attempts` | `getKeeperAttempts` | P | `job`, `status` | pag., `(createdAt, id)` decrescente |
| `GET /indexer/status` | `getIndexerStatus` | P | | |

Indici del DB per questi ordinamenti: quelli dell'init più `20261206172105_api_list_indexes` (holder per saldo, trasferimenti di un utente per tempo, registro delle azioni per caller e per chain). Le liste per Index senza un indice sul tempo (`WeightProposal`, `TimelockOperation`) hanno poche righe per chiave: si ordinano in memoria dopo il filtro sull'indice.

## 8. Sessioni, Origin e rate limit (passo 10)

**SIWE.** `GET /v1/siwe/nonce` crea un nonce di 10 minuti (`SiweNonce`). Il front-end scrive il messaggio EIP-4361 con quel nonce, `domain` uguale all'host di `FRONTEND_ORIGIN` e `uri` sulla stessa origine, e il wallet lo firma. `POST /v1/siwe/verify` (`src/services/siwe.ts`) controlla prima tutto quello che non scrive: parsing, dominio, `uri`, versione 1, chain in `supportedChainIds`, `expirationTime` e `notBefore`. Poi legge il nonce, che deve esistere e non essere scaduto: altrimenti 409 senza toccare l'RPC. Poi controlla la firma con `verifySiweMessage` di viem, che passa dall'RPC della chain e copre EOA, ERC-1271 ed ERC-6492. La lettura del nonce prima della firma viene dal riesame del 2026-12-06 (MEDIA-1): prima un messaggio con un nonce inventato costava una `eth_call`. Infine, in una transazione, cancella il nonce (`DELETE … WHERE expiresAt > now`), revoca la sessione già sul cookie e crea la nuova. Un nonce già usato o scaduto risponde 409 `NONCE_USED`: due verifiche in parallelo dello stesso messaggio aprono una sola sessione. Senza RPC per la chain risponde 503.

**Sessione.** Il cookie `__Host-oam_session` contiene 32 byte casuali in base64url (`HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`); il DB tiene solo lo SHA-256 (`Session.tokenHash`). `sessionLoader` (`src/http/session.ts`) cerca a ogni richiesta `/v1` la sessione non revocata e non scaduta del cookie e la mette in `res.locals.session`; un cookie mancante, malformato o sconosciuto vuol dire nessuna sessione. Un cookie di sessione che non apre niente (malformato, sconosciuto, revocato, scaduto) viene cancellato nella stessa risposta (`Max-Age=0`, dal 2026-12-10): un logout con un cookie già morto risponde 401 ma lascia il browser pulito. `getSession` restituisce solo indirizzo e date, mai l'hash del token, anche se lo schema non lo togliesse. `lastSeenAt` si scrive solo se ha più di 5 minuti. `DELETE /v1/session` revoca la sessione e cancella il cookie (`Max-Age=0`); `DELETE /v1/sessions` revoca tutte quelle valide dello stesso indirizzo.

**Nel costruttore.** Una rotta `access: "session"` senza sessione risponde 401 `SESSION_REQUIRED` prima dell'handler. Il controllo di `Origin` (403 `ORIGIN_FORBIDDEN`) scatta su ogni metodo diverso da `GET` di una rotta con sessione e sulle rotte con `checkOrigin: true` (`verifySiwe`, contro il login CSRF), anche senza body; un `Origin` mancante è rifiutato. L'`Origin` si controlla per primo, poi la sessione, poi l'input. L'handler legge `ctx.session` e imposta il cookie con `ctx.cookies`, senza tipi di Express.

**Rate limit** (`src/http/rateLimit.ts`, tabella `RateLimitCounter`). Prima di ogni rotta `/v1` un solo statement SQL incrementa il contatore `global`, quello del client (`client:<IPv4>` o `client:<prefisso IPv6 /64>`, `src/http/clientKey.ts`) e, per IPv6, quello della rete (`net48:<prefisso /48>`); `GET /v1/siwe/nonce` anche `nonce:<client>`, `POST /v1/siwe/verify` anche `verify:<client>`. Il globale sta vicino alla capacità misurata, non al traffico atteso: si ferma tutto solo quando il DB è davvero sotto pressione, e pochi client non possono bloccare gli altri. Il contatore per /48 tiene uno solo il cliente che ha un /48 intero, cioè 65.536 /64 (riesame del 2026-12-06, MEDIA-2). Finestre fisse di un minuto, condivise da tutte le istanze. Oltre un limite: 429 `RATE_LIMITED` con `Retry-After` (secondi alla fine della finestra). Una richiesta rifiutata conta lo stesso. L'IP viene da `req.ip`, quindi da `X-Forwarded-For` solo con `TRUST_PROXY`. Le probe non sono sotto `/v1` e non contano. Le scritture che prendono il lock dei costi personali (§10: `linkWallets`, `unlinkWallet`, `declareTransferCost`) dichiarano `rateLimit: "costWrite"` nella definizione della rotta, e il builder (`routeLimiter` di `src/http/rateLimit.ts`) incrementa `costWrite:<client>` e, con una sessione, `costWrite:wallet:<indirizzo>` dopo i controlli di `Origin` e di sessione e prima del handler: una richiesta rifiutata per `Origin` non consuma la quota del wallet, e chi non ha la sessione non può consumarla. `submitMultisigSignature` dichiara `rateLimit: "multisigSignature"` (§11), solo per client: non ha sessione. `linkWallets`, senza sessione, conta solo per client: contare gli indirizzi del body prima di verificare le firme permetterebbe a chiunque di esaurire la quota di un wallet altrui. Il contatore per wallet ferma chi distribuisce le scritture di una stessa sessione su più IP (revisione del 2026-12-12, MEDIA-1). I router delle rotte sono case-sensitive e strict (dal 2026-12-10, rilievo 2.1): il limitatore riconosce `getSiweNonce` e `verifySiwe` confrontando `req.path`, e con il routing di default di Express `/v1/SIWE/Nonce` o `/v1/siwe/nonce/` arrivavano alla rotta senza toccare il loro contatore. Ora ogni altra grafia è un 404, che conta solo sui limiti globale e per client. Costo misurato: una richiesta che fa solo il limitatore sta intorno ai 26 ms di mediana con 20 richieste concorrenti, e il contatore globale, una riga aggiornata da tutti, limita un'istanza a circa 620 richieste al secondo (roadmap, passo 10).

**Pulizia** (`src/services/cleanup.ts`, passo 14 anticipato dal riesame del 2026-12-06, BASSA-2). Ogni `CLEANUP_INTERVAL_MS` (5 minuti) cancella i nonce scaduti, le sessioni scadute e le finestre del rate limit finite da più di un'ora. Una sessione revocata ma non scaduta resta, come storico degli accessi. Con più istanze gira su ognuna: un `DELETE … WHERE … < now()` ripetuto non trova niente da cancellare.

**Cookie e host** (riesame del 2026-12-06, BASSA-1). I browser non separano i cookie per porta: con front-end e API sullo stesso host, ogni altro servizio web di quell'host riceve `__Host-oam_session` e può impostarne uno con lo stesso nome. In sviluppo (`localhost:5173` e `localhost:3001`) è accettato. In produzione l'API va su un host suo, per esempio `api.example.com`: un cookie `__Host-` è legato all'host esatto, e così resta isolato.

## 9. Dati personali (passo 11)

Deciso con l'utente il 2026-12-10. Le rotte sono quelle di §7; qui la forma delle risposte e le regole.

**Accesso di gruppo** (`src/services/access.ts`). Il gruppo si legge a ogni richiesta con `walletGroupOf` di `@oam/db`, la funzione che usa anche l'indexer per i costi; la sessione non lo conserva, quindi scollegare un wallet gli toglie l'accesso subito. Le rotte `/me` usano il gruppo del wallet della sessione (`sessionGroup`). `getUserPositions` riempie `personal` solo se il wallet della sessione è nel gruppo di `{address}` (`groupVisibleTo`); per una sessione fuori dal gruppo la risposta è identica a quella senza sessione, e non dice se l'indirizzo ha collegamenti.

**`getUserPositions`, `personal`.** `wallets`: il gruppo, ordinato (l'indirizzo da solo senza collegamenti). `positions`: una riga per wallet e Index, comprese le posizioni chiuse (tengono il PnL realizzato), per creazione dell'Index e poi wallet, con `balance`, `costBasisUsd`, `unknownCostShares`, `realizedPnlUsd` (con segno), `valueUsd`, `unrealizedPnlUsd` (con segno), `pnlUsd` (con segno) e `partial`. `totals`: una riga per Index con le somme delle righe dei wallet, nello stesso ordine. Formule di `db.md` ("Costo delle posizioni"), prezzo dall'ultima `NavSnapshot`: `valueUsd = balance × sharePriceUsd / 10¹⁸`, `unrealizedPnlUsd = (balance − unknownCostShares) × sharePriceUsd / 10¹⁸ − costBasisUsd`, `pnlUsd = realizedPnlUsd + unrealizedPnlUsd`; senza `NavSnapshot` i tre valori sono `null`. `partial` è `unknownCostShares > 0`. Una `Position` senza la sua `PositionCost` conta come costo zero (l'indexer le scrive insieme, il caso esiste solo in un DB scritto a mano). `positions` fuori da `personal` resta dell'indirizzo del percorso.

**`getUserNotifications`.** Righe della chain del percorso con destinatario nel gruppo, senza le `SHARES_RECEIVED` il cui `payload.from` è nel gruppo (`db.md`, "Notifiche"). Un `GROUP BY (type, dedupKey)` in SQL dà un gruppo per riga: `type`, `dedupKey`, `index`, `payload`, `txHash` dell'ultima riga del gruppo (le righe vengono dallo stesso log; per `MULTISIG_*` cambia solo il conteggio delle conferme), `read` (tutte le righe lette), `count`, `recipients` (ordinati), `blockNumber` e `createdAt` massimi. `unread=true` tiene i gruppi con almeno una riga non letta. Il payload ha uno schema zod per tipo (`src/schemas/notifications.ts`, unione discriminata su `type`); due controlli di tipo non compilano se `NotificationType` di Prisma ha un valore senza schema o se uno schema non è assegnabile a `NotificationPayloadOf` di `@oam/db`. Nessun indice nuovo: il `GROUP BY` legge le righe di pochi destinatari con l'indice `(chainId, recipient, read, createdAt)`; costa quanto le notifiche del gruppo, a ogni pagina.

**`markNotificationsRead`.** Body `{ items: [{ type, dedupKey }] }`, da 1 a 100 coppie. Mette `read = true` e `readAt = now` sulle righe non lette del gruppo con quelle coppie, sulla chain del percorso, e risponde `{ updated }` con le righe cambiate: una coppia inesistente o già letta conta 0 e non è un errore. `readAt` serve: il rollback di un reorg riapre solo le chiusure dell'indexer (`readAt` null), mai una lettura di una persona.

**`getPendingTransferCosts`.** Le `ShareTransfer` verso un wallet del gruppo con `TransferCost.selfTransfer = false` e `costBasisUsd` nullo, dalla più recente: `index`, `from`, `to`, `value`, `blockNumber`, `txHash`, `logIndex`, `timestamp`. Non paginata. `TransferCost` la scrive il gruppo del destinatario, quindi `selfTransfer` è già relativo al gruppo della sessione.

**`getLinkedWallets`** (`/v1/me/wallets`, senza chain). `{ wallets: [{ address, linkedAt }] }` ordinati per indirizzo; un wallet senza collegamenti risponde con sé stesso e `linkedAt: null` ("un wallet senza collegamenti è un gruppo da solo", `db.md`).

**Test.** `test/me.integration.test.ts` su righe scritte via Prisma: `personal` nullo senza sessione e per un wallet estraneo, accesso da un altro wallet del gruppo con i numeri attesi wallet per wallet e in totale, accesso perso dopo uno scollegamento, raggruppamento, filtro delle `SHARES_RECEIVED` interne, nessun gruppo spezzato con `limit=1`, `unread`, cursore di un altro filtro, `markNotificationsRead` con `readAt` e i suoi 401, 403 e 400, trasferimenti in attesa, wallet collegati. `test/routes.anvil.integration.test.ts` chiama le rotte con sessione con la sessione del destinatario di un trasferimento dello scenario e controlla, su dati scritti dall'indexer vero, il trasferimento in attesa, la notifica `SHARES_RECEIVED` e le shares a costo sconosciuto.

## 10. Collegamenti e prezzi dichiarati (passo 12)

Forme decise con l'utente il 2026-12-10, prima del codice. Le rotte sono quelle di §7; qui typed data, body, risposte e regole.

**Typed data** (`packages/sdk/src/encoders/userData.ts`). Dominio `{ name: "OnChain Asset Manager", version: "1" }`, senza `verifyingContract`: nessun contratto li verifica. `LinkWallets { address walletA; address walletB; uint256 deadline }` ha il dominio **senza `chainId`** (un collegamento vale su tutte le chain); `buildLinkWalletsTypedData` ordina la coppia per indirizzo minuscolo, quindi i due wallet firmano lo stesso messaggio e il body può darli in qualunque ordine. `DeclareTransferCost { address index; bytes32 txHash; address recipient; uint256 pricePerShareUsd }` ha il dominio con `chainId`.

**Solo EOA** (deciso con l'utente il 2026-12-10). Le firme di questi typed data si verificano con `verifyTypedData` di viem, l'utility: recupero ECDSA, senza RPC. Un collegamento vale su tutte le chain, mentre una firma ERC-1271 si verifica su una chain sola, e uno smart wallet allo stesso indirizzo può avere owner diversi su chain diverse: la regola di `db.md` "una chiave controlla lo stesso indirizzo su ogni chain" vale solo per gli EOA. Lo schema `eoaSignatureIn` accetta solo 65 byte, quindi una firma ERC-1271 o ERC-6492 risponde 400 `VALIDATION_FAILED`. Uno smart wallet oggi non si può collegare. (Le sessioni SIWE accettano gli smart wallet e valgono su tutte le chain pur essendo verificate su una: è lo stesso limite, accettato per il login.)

**`linkWallets`** (`POST /v1/wallet-links`, accesso F, globale). Body `{ wallets: [{ address, signature }, { address, signature }], deadline }`, con `deadline` in secondi unix come stringa. Nessuna sessione e nessun controllo di `Origin`: le due firme sono la prova. `deadline` deve essere nel futuro e al massimo un'ora avanti rispetto all'orologio del server (`MAX_LINK_DEADLINE_SECONDS`), altrimenti 400 `INVALID_SIGNATURE`: il collegamento non è di una chain, quindi l'ora è quella del server. Il limite di un'ora restringe il caso noto: dopo uno scollegamento, la stessa coppia di firme ricollega i due wallet fino alla sua scadenza. Due wallet senza gruppo ne creano uno; uno già in un gruppo vi porta l'altro; due gruppi diversi si fondono nel più vecchio (id più basso), che tiene il `linkedAt` di ognuno; due wallet già insieme aggiornano solo la firma, senza lock né ricalcolo (dal 2026-12-12, revisione di sicurezza MEDIA-1: lo stesso body si può rispedire fino a `deadline`, e ogni copia prendeva il lock di tutte le chain e ricalcolava il gruppo mentre l'indexer aspettava). Il controllo legge i due `WalletLink` fuori dalla transazione; se uno scollegamento in parallelo li separa (la scrittura della firma condizionata al `groupId` non trova la riga, o il gruppo riletto alla fine non li contiene più), la richiesta passa dal percorso con il lock, che li ricollega. Indirizzo uguale o zero: 400 `VALIDATION_FAILED`. Risposta: `LinkedWallets` del gruppo risultante.

**`unlinkWallet`** (`DELETE /v1/me/wallets/{address}`, S, globale). `address` è il wallet della sessione o un altro del suo gruppo, altrimenti 403 `NOT_IN_GROUP`. Un gruppo che resta con un solo wallet si cancella: un wallet da solo è un gruppo suo (`db.md`), e una riga `WalletLink` con un `linkedAt` direbbe il contrario. Un wallet senza collegamenti non cambia niente e risponde 200. Risposta: `LinkedWallets` della sessione dopo la modifica.

**`declareTransferCost`** (`POST /v1/{chainId}/me/transfer-costs`, S). Body `{ index, txHash, recipient, pricePerShareUsd, signature? }`, con `pricePerShareUsd` in USD a 18 decimali per share intera, stringa, 0 per un regalo, al massimo uint256. `recipient` deve essere nel gruppo della sessione (403 `NOT_IN_GROUP`). Il trasferimento deve essere da un'altra persona: una `ShareTransfer` della tx, dell'Index e verso `recipient`, non da `0x0`, non a se stesso, con `TransferCost.selfTransfer = false`; altrimenti 404 `TRANSFER_NOT_FOUND`, anche per un self-transfer (deciso con l'utente, il catalogo di §7 resta com'è). Upsert su `(chainId, txHash, index, recipient)`: una nuova dichiarazione sostituisce la vecchia, firma compresa, perché una firma del prezzo vecchio non corrisponde al nuovo. Una `signature` presente deve essere di `recipient` sul typed data con il `chainId` del percorso (400 `INVALID_SIGNATURE`). Risposta `DeclaredTransferCost`: `index`, `txHash`, `recipient`, `pricePerShareUsd`, `signed`, `declaredAt` (prima dichiarazione), `updatedAt`.

**Ricalcolo e lock.** Ogni scrittura è una transazione: lock, modifica, `recomputeCostsOfUsers` di `@oam/db` (la funzione dell'indexer). Un collegamento o uno scollegamento ricalcolano i gruppi prima e dopo la modifica in ogni (chain, Index) in cui uno dei loro wallet ha una `Position`; una dichiarazione solo il gruppo del destinatario in quell'Index. Le metriche dell'Index non cambiano. Il lock è `lockPersonalCosts` di `@oam/db` (`db.md`, "Costo delle posizioni", "Concorrenza"): un advisory lock di transazione per chain. L'indexer lo prende come prima istruzione della transazione di ogni blocco e di ogni rollback; l'API prende quello della chain del percorso per una dichiarazione, quelli di tutte le `supportedChainIds` in ordine crescente per un collegamento. Senza, l'indexer poteva leggere i gruppi, aspettare una riga che l'API stava scrivendo e poi sovrascrivere il risultato dell'API con i costi calcolati sui gruppi vecchi. Una scrittura aspetta al più la fine della transazione del blocco in corso; il limite della transazione dell'API è di 30 s (`WRITE_TX_TIMEOUT_MS`) per collegamenti e scollegamenti, che possono ricalcolare molti Index. Le firme si controllano prima di aprire la transazione: una richiesta rifiutata non tiene lock.

**Test.** `test/walletLinks.integration.test.ts` su righe scritte via Prisma, con firme vere di account locali: collegamento in tutti e due gli ordini e costo che passa col trasferimento, fusione di due gruppi, firme sbagliate, scadute, troppo lontane, dello stesso wallet o di uno smart wallet (nulla scritto), scollegamento con cancellazione del gruppo e costo sconosciuto restituito, gruppo di tre, `NOT_IN_GROUP`, 401 e `Origin`, dichiarazione con ricalcolo del solo destinatario, sostituzione e firma tolta, firma di un altro, di un altro prezzo o di un'altra chain, dichiarazione da un altro wallet del gruppo, self-transfer e trasferimento inesistente 404, e una scrittura che aspetta il lock tenuto da un'altra transazione. `test/routes.anvil.integration.test.ts` fa, sui dati dell'indexer vero, dichiarazione, collegamento firmato con le chiavi dei due compratori (`signTypedData` di `prepareMint`) e scollegamento, controllando costo, trasferimenti in attesa e visibilità di gruppo.

## 11. Firme del MultiSig (passo 13)

Regole decise con l'utente il 2026-12-12, prima del codice. Le rotte sono quelle di §7.

**Chi può chiamarle.** Chiunque: nessuna sessione, nessun filtro sull'IP, nessun controllo di `Origin` (senza cookie non c'è CSRF, come per `linkWallets`). Le letture sono pubbliche come il resto della chain: una firma di conferma non è segreta, serve proprio a essere raccolta da chiunque e mandata a `confirmTransactionWithSig`, e il contratto la riverifica. Il filtro della scrittura è la firma: senza la chiave di un owner non se ne produce una che passi. Gli owner sono solo EOA (deciso con l'utente il 2026-12-12), quindi la firma si verifica con il recupero ECDSA, senza ERC-1271.

**`submitMultisigSignature`** (`POST /v1/{chainId}/multisig/transactions/{txId}/signatures`, F). Body `{ signer, signature }`. Controlli in quest'ordine, prima quelli che non costano niente e la chain per ultima:
1. schema: `signer` indirizzo, `signature` di 65 byte (`eoaSignatureIn`);
2. forma della firma: `normalizeConfirmSignature` dell'SDK riporta `v` 0/1 a 27/28 e rifiuta una `s` alta, come `ECDSA.recover` del contratto (400 `INVALID_SIGNATURE`); si salva la firma normalizzata, pronta per il contratto;
3. sul DB: la proposta esiste (404 `MULTISIG_TX_NOT_FOUND`) e non è eseguita (409 `MULTISIG_TX_EXECUTED`), `signer` è un owner (400 `INVALID_SIGNATURE`: il catalogo non ha un codice per "non owner" e una firma di un non owner non è valida per il contratto), `signer` non ha una conferma attiva (409 `ALREADY_CONFIRMED`);
4. sulla chain, solo a questo punto: `getConfirmNonce(txId, signer)` e `getConfirmDigest(txId, signer)` via RPC (503 `RPC_UNAVAILABLE` senza RPC o se non risponde), e la firma deve recuperare `signer` su quel digest (400 `INVALID_SIGNATURE`). Il digest è quello del contratto, quindi dominio, contenuto della proposta e nonce non si ricostruiscono a mano.

**Blocco delle letture.** Le due letture si fanno al blocco `indexedBlock` (checkpoint dell'indexer), non a `latest`: così nonce, conferme ed esecuzione sono quelli che il DB ha già visto, e lo stato della firma resta coerente con l'indexer. Con una lettura a `latest`, un owner che revoca la conferma e firma subito dopo, prima che l'indexer veda la revoca, avrebbe la firma salvata come `VALID` e poi messa a `INVALIDATED` dal `ConfirmationRevoked` arrivato dopo (l'indexer invalida le firme `VALID` dell'owner senza guardare il nonce, `db.md`). Il prezzo: in quei pochi blocchi la firma col nonce nuovo risponde 400 `INVALID_SIGNATURE`, con un `detail` che dice di riprovare quando l'indexer ha visto la revoca.

**Scrittura e lock.** La scrittura è una transazione che prende il lock della chain condiviso con l'indexer (`lockPersonalCosts` di `@oam/db`, preso dall'indexer come prima istruzione del blocco): l'indexer non può scrivere un blocco a metà. Sotto il lock si rilegge il checkpoint. Se è avanzato dal blocco letto, si guardano gli eventi della proposta arrivati nel frattempo in `RawEvent`: un `TransactionExecuted` risponde 409 `MULTISIG_TX_EXECUTED`; una conferma ora attiva di `signer` 409 `ALREADY_CONFIRMED`; una revoca di `signer` 400 `INVALID_SIGNATURE` (il nonce è cambiato: va firmato di nuovo). Se è tornato indietro (un reorg sotto il blocco letto), 503 `RPC_UNAVAILABLE`, da riprovare. Poi un upsert su `(chainId, wallet, txId, signer)`: una firma nuova sostituisce la vecchia, con `nonce`, `digest`, `status = VALID` e `usedTxHash` null. Nella stessa transazione la `MULTISIG_TO_SIGN` di `signer` per quella proposta passa a `read = true` con `readAt` (`db.md`, "Chiusura delle notifiche del MultiSig"). Le chiamate RPC stanno fuori dalla transazione: l'indexer non aspetta mai l'RPC dell'API.

**Rate limit.** `rateLimit: "multisigSignature"`, 10 al minuto per client (`RATE_LIMIT_MULTISIG_SIGNATURE`), contato dal builder prima del handler (§8). Una richiesta con un owner vero e una firma falsa passa i controlli del DB e costa le letture RPC: il limite le tiene sotto controllo.

**Risposta** di `submitMultisigSignature`: la firma salvata, `{ signer, signature, nonce, digest, submittedAt, updatedAt }` (schema `MultisigSignature`). **`getMultisigSignatures`**: le firme `VALID` della proposta, ordinate per `signer`, stesso schema; 404 `MULTISIG_TX_NOT_FOUND` per una proposta che non esiste. Chi le usa le riverifica (digest e nonce) prima di mandarle. **`getPendingMultisigSignatures`** (`GET /v1/{chainId}/multisig/owners/{owner}/pending`): le proposte non eseguite che `owner` non ha confermato (conferma attiva) né firmato (firma `VALID`), `txId` decrescente, con lo schema di `getMultisigTransactions` (calldata decodificata da mostrare prima della firma); un indirizzo che non è owner riceve una lista vuota.

**Test.** `test/multisigSignatures.anvil.integration.test.ts`, contro anvil con gli owner veri del deploy (`multiSigDriver` di `@oam/test-utils`, firme costruite con l'SDK) e le righe dell'indexer scritte via Prisma, con il checkpoint messo dove serve a ogni caso: firma valida salvata, elencata, tolta dalle proposte in attesa del firmatario, notifica chiusa con `readAt`, e accettata dal contratto con `confirmTransactionWithSig`; `v` 0/1 salvata come 27/28 e `s` alta rifiutata; proposta inesistente o eseguita, non owner e owner già confermato rifiutati da un'app senza RPC (quindi prima della chain), un owner valido senza RPC 503; firma di un altro owner e firma fatta prima di una revoca rifiutate, quella nuova accettata; owner che l'indexer vede ancora confermato rifiutato finché non vede la revoca; firma col nonce di una revoca oltre il checkpoint rifiutata con l'invito a riprovare; sostituzione di una firma non più `VALID`. `test/rateLimit.integration.test.ts` copre il limite per client su un percorso di chain. Non coperto da un test: il ricontrollo sotto il lock degli eventi indicizzati fra la lettura RPC e la scrittura (`checkIndexedMeanwhile`), che richiederebbe di far avanzare l'indexer fra due istruzioni della stessa richiesta.

## 12. Aggiornamenti in tempo reale (passo 15)

Regole decise con l'utente il 2026-12-12, prima del codice. La rotta e i quattro eventi sono quelli di §7 ("Eventi SSE"); nessun evento nuovo.

**Dall'indexer all'API.** L'indexer esegue `pg_notify('oam_block', …)` come ultima istruzione della transazione di ogni blocco, con `{"chainId":31337,"blockNumber":"123"}` (`notifyBlockIndexed` di `@oam/db`, `db.md` "Avviso dei blocchi"). Postgres consegna l'avviso solo al commit e lo scarta in un rollback: un blocco annullato non avvisa nessuno. Il rollback di un reorg non manda avvisi; dopo, i blocchi rielaborati mandano i loro `block`, e il front-end rilegge (nessun evento `reorg`: deciso con l'utente, il contratto resta com'è).

**Una connessione `LISTEN` per istanza** (`src/updates/listener.ts`), con il client `pg` fuori dal pool di Prisma, che non sa fare `LISTEN`. Se cade (Postgres riavviato, rete), l'API chiude tutti gli stream aperti, così i browser si ricollegano e rileggono lo stato, e riapre il `LISTEN` con una pausa da 1 s che raddoppia fino a 30 s. Finché non è aperto, una nuova richiesta di stream risponde 503 `DB_UNAVAILABLE`.

**Cosa cambia in un blocco** (`src/updates/hub.ts`). Gli avvisi di una chain si elaborano uno alla volta; quelli arrivati mentre uno è in corso si uniscono in un intervallo di blocchi (in un backfill l'indexer ne scrive migliaia al secondo). Per un intervallo `(da, a]` si fa una lettura sola:
- `block`: `{ chainId, blockNumber }` con `a`, a ogni stream della chain;
- `index`: `{ chainId, index, blockNumber }` per ogni Index con `Index.updatedBlock` o una riga di `NavSnapshot` (un prezzo mosso cambia il NAV senza eventi dell'Index) nell'intervallo, a ogni stream;
- `position`: `{ chainId, index, address, blockNumber }` per ogni `Position` con `updatedBlock` nell'intervallo, solo agli stream con una sessione del cui gruppo `address` fa parte;
- `notification`: `{ chainId, type, dedupKey, recipient, blockNumber }` per ogni `Notification` con `blockNumber` nell'intervallo, con la stessa regola sul destinatario.

Senza stream aperti l'intervallo si scarta senza leggere niente. Un avviso con un blocco non oltre l'ultimo elaborato (i blocchi rielaborati dopo un reorg) si elabora da solo.

**Sessione riletta a ogni blocco.** Per gli eventi personali, a ogni intervallo si rileggono in una query le sessioni degli stream (valide, non revocate, non scadute) e i gruppi dei loro wallet, come fanno le rotte personali a ogni richiesta (§9). Dopo un logout, uno scollegamento o la scadenza, gli eventi personali smettono dal blocco dopo; lo stream resta aperto con quelli pubblici.

**Limiti.** Il rate limit di §8 conta l'apertura come una richiesta. In più ogni istanza tiene in memoria gli stream aperti: al massimo `SSE_MAX_PER_CLIENT` per client (5, con la chiave di `clientKey`) e `SSE_MAX_CONNECTIONS` in tutto (1000); oltre, 429 `RATE_LIMITED` con `Retry-After: 30`. Il conteggio è per istanza: dietro il load balancer della Fase 10 un client può averne fino a 5 per istanza.

**Forma dello stream.** `Content-Type: text/event-stream`, `Cache-Control: no-store, no-transform`, `X-Accel-Buffering: no`. Apre con `retry: 5000` (pausa suggerita al browser prima di ricollegarsi) e un commento. Ogni evento ha `event:` e `data:` JSON; nessun `id:`, perché gli eventi persi non si rimandano: alla riconnessione il front-end rilegge lo stato con le rotte normali. Ogni 20 s (`HEARTBEAT_MS`) un commento `: ping`, contro i proxy che chiudono le connessioni ferme. CORS come il resto (solo `FRONTEND_ORIGIN`, il front-end apre `EventSource` con `withCredentials` per il cookie). Nessun controllo di `Origin`: è una GET che non cambia niente. Fuori dallo schema OpenAPI, come le probe: non è JSON.

**Codice.** `src/updates/hub.ts` (`UpdatesHub`: stream aperti, limiti, intervalli di blocchi, lettura delle modifiche e delle sessioni), `src/updates/listener.ts` (`startBlockListener`: client `pg`, `LISTEN`, riconnessione), `src/updates/route.ts` (`updatesRouter`, montato in `createApp` sotto `/v1/:chainId` prima delle rotte JSON della chain, con `checkChainId` del builder). `index.ts` crea l'hub e il listener; allo stop chiude il listener e gli stream prima di `server.close()`. `createApp` riceve l'hub in `deps.updates`; senza, la rotta risponde 503.

**Test.** `test/updates.integration.test.ts` sul DB di test con il `LISTEN` vero e gli avvisi mandati con `notifyBlockIndexed`: intestazioni, CORS, `retry` e heartbeat; `block` e `index` (anche da un `NavSnapshot` di prezzo); `position` e `notification` solo alla sessione del gruppo, e non più dopo un logout o uno scollegamento; avvisi ravvicinati uniti e blocco riscritto dopo un reorg; limiti per client e per istanza (429), chain senza deploy (404); `LISTEN` perso che chiude gli stream e rifiuta i nuovi con 503. `test/updates.anvil.integration.test.ts`: mint vero, indexer vero come processo figlio, e un client con la sessione del compratore che riceve il blocco del mint, l'Index e la posizione, mentre uno senza sessione non riceve la posizione. Il client di test è `test/helpers/sse.ts`.

