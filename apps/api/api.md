# API (`@oam/api`)

Come è fatto il processo dell'API: layer, configurazione, avvio e chiusura, test, come si scrive un endpoint. Se cambi una convenzione descritta qui, aggiorna questo file nello stesso commit.

**Stato (2026-12-06): passo 1 di `localHelpers/api-roadmap.md` fatto.** C'è il pacchetto con configurazione, client RPC per chain, `createApp(deps)`, le due probe `/healthz` e `/readyz` e la chiusura pulita su SIGTERM. Nessun endpoint `/v1` ancora. Il contratto di tutte le rotte (forma delle risposte, filtri, ordinamento, paginazione, accesso) è congelato in §7 dal 2026-12-06: un endpoint nuovo si scrive come dice lì, e una modifica a §7 va decisa con l'utente prima del codice.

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
| `@oam/db` | `createPrismaClient`, i tipi generati e `recomputeCostsOfUsers` (dal passo 12) |
| `@oam/abi` | `supportedChainIds` e indirizzi dei contratti |
| `@oam/sdk` | definizioni delle chain (`supportedChains`), typed data, `decodeProposal` e la matematica di NAV e pesi |
| `@oam/node-utils` | logger con redazione dei segreti, maschera degli URL, lettori delle variabili d'ambiente, helper dei test (`packages/node-utils/node-utils.md`) |

Variabili in `apps/api/.env` (modello in `.env.example`), validate all'avvio da `loadConfig`. Come nell'indexer, tutti i problemi escono insieme in un solo `ConfigError`.

| Variabile | Significato |
|---|---|
| `PORT` | porta del server, default 3001 |
| `DATABASE_URL` | il DB scritto dall'indexer (Postgres di `docker-compose.yml`). Obbligatoria |
| `FRONTEND_ORIGIN` | l'unica origine del browser accettata, default `http://localhost:5173` (Vite). Solo schema, host e porta: un percorso, una query o delle credenziali sono un errore. Una `/` finale si toglie, perché l'header `Origin` non ce l'ha mai e il confronto è esatto. La usano CORS (passo 2) e il controllo CSRF delle scritture (passo 10) |
| `RPC_URL_<chainId>` | RPC HTTP di una chain, una variabile per chain (`RPC_URL_31337`, `RPC_URL_31338`). Il chain id deve avere `deployments/<chainId>.json`. Facoltative. Una variabile vuota conta come assente |
| `TRUST_PROXY` | numero di proxy davanti all'API di cui fidarsi per `X-Forwarded-For` (`trust proxy` di Express), default 0. Con 0 l'IP del client è quello della connessione TCP e un header falsificato non cambia niente; dietro il load balancer della Fase 10 vale 1. Il rate limit conta per `req.ip`, quindi questa variabile decide se si può aggirare |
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
  routes/            handler HTTP: leggono la richiesta, chiamano un servizio, serializzano con lo schema
    health.ts          /healthz, /readyz
  services/          query e logica, senza tipi di Express
    health.ts          checkDatabase: SELECT 1 con un limite di tempo
  schemas/           schemi zod di input e output
    health.ts          HealthResponse, ReadyResponse
```

Regole:

- `routes/` usa `services/` e `schemas/`; `services/` non importa niente da `routes/` né da Express. `config.ts` e `chain.ts` stanno sotto tutti e due.
- **`createApp(deps)`** riceve tutto quello che fa I/O: `prisma`, `chains` (la mappa dei client viem), `shutdown` (un `AbortSignal`) e `dbCheckTimeoutMs`. Solo `index.ts` apre connessioni. I test passano un Prisma finto, un client sul DB dei test o una mappa vuota di chain.
- Express non annuncia se stesso (`x-powered-by` spento).
- Ogni risposta, comprese le probe e i 404, ha `Cache-Control: no-store` (§7, "Cache"): un middleware in `createApp`, prima delle rotte.

## 4. Avvio e chiusura

`index.ts`: carica `apps/api/.env`, `loadConfig`, registra i segreti nel logger, crea Prisma e i client RPC, controlla gli RPC, poi ascolta su `PORT` (un `EADDRINUSE` ferma l'avvio con exit code 1, non arriva più tardi come eccezione).

Su SIGINT o SIGTERM:

1. `shutdown` viene annullato e `/readyz` risponde 503 con `draining: true`, così il load balancer smette di mandare richieste anche su una connessione keep-alive già aperta;
2. `server.close()` smette di accettare connessioni e chiude subito quelle ferme;
3. le richieste in corso hanno 10 s per finire (`SHUTDOWN_GRACE_MS`), poi le connessioni rimaste si tagliano. Servirà con l'SSE del passo 15, le cui connessioni non finiscono mai da sole;
4. `prisma.$disconnect()`, poi `api stopped cleanly` ed exit code 0.

Un secondo segnale durante l'attesa esce subito con 130. Un errore all'avvio scrive `api stopped` con il messaggio e lo stack ed esce con 1.

**Probe.** Pubbliche, fuori da `/v1/{chainId}` perché descrivono l'istanza e non una chain, e fuori dallo schema OpenAPI del front-end. Niente busta `{ data, meta }` di §7: le leggono il load balancer e gli operatori.

- `GET /healthz`: `{"status":"ok"}`. Risponde il processo, senza toccare il DB.
- `GET /readyz`: `SELECT 1` con un limite di 2 s (`DB_CHECK_TIMEOUT_MS`). Risponde 200 `{"status":"ready","database":"ok","draining":false}`, oppure 503 con `database` a `unreachable` o `timeout`, o con `draining: true`. Il motivo di un errore va nel log come `warn`, mai nella risposta. Il limite di tempo c'è perché il driver `pg` non ne ha uno di default sulla connessione: con Postgres appeso la probe resterebbe appesa anche lei.

## 5. Test

Come nell'indexer, due progetti vitest:

- `npm test --workspace @oam/api`: unit test accanto ai sorgenti (`src/**/*.test.ts`), senza DB né RPC. Le probe si provano con un Prisma finto (`{ $queryRaw }`): query riuscita, fallita, appesa e processo in chiusura;
- `npm run test:integration --workspace @oam/api`: `test/**/*.integration.test.ts`, con Postgres acceso (`make db`). `TEST_DATABASE_URL` in `apps/api/.env`, controllata da `assertTestDatabaseUrl` di `@oam/node-utils` (nome che finisce in `_test`, diverso da `DATABASE_URL`). È lo stesso `oam_test` dei test dell'indexer: le due suite d'integrazione non vanno lanciate insieme.

Le richieste HTTP sono vere: `serve(app)` di `test/helpers/http.ts` ascolta su una porta effimera di `127.0.0.1` e `request` usa `fetch`. È quello che fa supertest, senza la dipendenza. `closedPort()` dà una porta su cui non ascolta nessuno, per un DB o un RPC giù.

Il processo intero si prova con `startServiceProcess` di `@oam/node-utils` (lo stesso helper dell'indexer): avvio con un RPC irraggiungibile, probe, SIGTERM con exit code 0; un RPC finto che risponde con chain id 1 ferma l'avvio; una configurazione sbagliata elenca tutti i problemi ed esce con 1.

Da qui al passo 3 mancano il setup globale con `migrate deploy` e il reset delle tabelle fra un test e l'altro: con le sole probe non servono.

## 6. Come si scrive un endpoint

Valido dal passo 2 in poi, quando ci saranno validazione, errori e prefisso `/v1/{chainId}`. Ogni endpoint ha tre parti:

1. lo schema zod di input (params, query, body) e di output in `src/schemas/`, con le unità di ogni campo nella descrizione;
2. il servizio in `src/services/`: riceve il client Prisma e i parametri già validati, restituisce dati di dominio;
3. la rotta in `src/routes/`: valida, chiama il servizio, serializza con lo schema di output.

Ogni endpoint dichiara il suo livello di accesso (pubblico, con sessione, con firma) e ha un test che controlla che senza sessione i campi personali non escano.

## 7. Contratto dell'API (congelato il 2026-12-06)

Deciso con l'utente prima del passo 2, per non cambiare dopo rotte già scritte e un client già generato. Una modifica a questa sezione si propone all'utente prima del codice, come una migrazione.

### Forma delle risposte

- **Busta.** Una risorsa: `{ "data": …, "meta": … }`. Una lista: `{ "data": [ … ], "page": { "nextCursor": "…" | null }, "meta": … }`. `meta` ha sempre `chainId` e `indexedBlock`, il blocco di `Checkpoint` fino al quale arrivano i dati (stringa). Il front-end lo confronta con il blocco della sua ricevuta per sapere se l'indexer l'ha già vista. Le rotte fuori da una chain (sessione, collegamenti fra wallet) hanno `meta` senza quei due campi.
- **Errori**: `application/problem+json` (RFC 9457) con `code` stabile, mai stack, SQL o URL dell'RPC. Il catalogo è sotto.
- **Nessun totale** nelle liste: niente `COUNT(*)` a ogni pagina. I conteggi che servono stanno negli aggregati (`holderCount` di `getIndex`, `getIndexStats`).
- **Campi personali con forma fissa.** Una risposta che contiene dati personali (oggi `getUserPositions`) ha sempre l'oggetto `personal`, che vale `null` senza accesso, e `meta.access` (`"public"` o `"owner"`). Lo schema non cambia con la sessione, il client generato ha un tipo solo, e il test sui campi personali controlla `personal === null`.
- **Numeri**: `bigint` e `Decimal` come stringhe decimali nelle unità di base (wei degli asset, 6 decimali per USDC, 18 per le shares, pesi in 1e6). **Tutti i valori in USD calcolati dall'API (TVL, valore di una posizione, costo, PnL) hanno 18 decimali**, come `NavSnapshot` e `PositionCost` (`packages/db/db.md`). `getIndex` restituisce anche i `decimals` dei due asset e delle shares. L'unità di ogni campo sta nella sua descrizione nello schema OpenAPI.
- **Date** ISO 8601 in UTC, numeri di blocco come stringhe, indirizzi in minuscolo.
- **Enum** con gli stessi valori del DB (stringhe maiuscole, `MINT`, `REBALANCE_EXECUTED`), ma definiti come enum zod nell'API: un valore nuovo nello schema Prisma non entra nell'OpenAPI finché non lo si aggiunge qui.
- **Identificativi pubblici**: un evento si identifica con `txHash` + `logIndex`, una proposta del MultiSig con `txId`, un'operazione del Timelock con `operationId`, una notifica con `(type, dedupKey)`. Gli `id` autoincrement del DB non escono mai: cambiano a ogni rollback di un reorg e a ogni replay.

### Input

- Indirizzi accettati in checksum o in minuscolo e normalizzati a minuscolo; uno non valido risponde 400.
- Un utente senza dati risponde 200 con lista vuota. Un Index, un asset, una proposta o un'operazione che non esistono rispondono 404 con il loro `code`.
- Un parametro di query sconosciuto risponde 400: un refuso del front-end non passa in silenzio.
- Liste di valori come parametro ripetuto (`?asset=0x…&asset=0x…`). Express 5 usa il parser "simple", che non accetta oggetti annidati.
- Scritture: solo `Content-Type: application/json` (415 altrimenti) e `Origin` uguale a `FRONTEND_ORIGIN` (403 altrimenti) su quelle con il cookie.

### Filtri

- Solo su colonne con un indice, ognuno validato da zod. I filtri di ogni rotta sono nella tabella sotto; un filtro nuovo passa da qui.
- Intervalli di tempo con `from` (incluso) e `to` (escluso) in ISO 8601. Al massimo 1 anno per richiesta, altrimenti 400 `RANGE_TOO_LARGE`.

### Ordinamento

- **Fisso per rotta**, scritto nella tabella e nello schema OpenAPI. Il client non sceglie la colonna. Solo le serie storiche vanno dal più vecchio, tutte le liste di eventi dal più recente.
- **Eventi** (trade, trasferimenti, rebalance, fee, azioni, storici): chiave `(timestamp, blockNumber, logIndex)` decrescente. `timestamp` usa gli indici esistenti `(chainId, <soggetto>, timestamp)`, e `blockNumber` con `logIndex` rendono l'ordine totale dentro lo stesso blocco. È l'ordine della chain e non cambia dopo un rollback o un replay. Prisma non fa il confronto fra tuple: la condizione del cursore si scrive espansa (`ts < x OR (ts = x AND (block < y OR (block = y AND logIndex < z)))`) o in SQL.
- **Holder**: `balance` decrescente, poi `user` crescente (indice `(chainId, indexAddress, balance)`).
- **Proposte del MultiSig**: `txId` decrescente. **Operazioni del Timelock**: blocco di schedulazione decrescente.
- **Righe off-chain** (`KeeperAttempt`): `(createdAt, id)` decrescente. Lì l'`id` è stabile, perché un reorg non le tocca; nel cursore va bene, nella risposta no.
- **Notifiche**: `blockNumber` decrescente; `createdAt` solo per quelle senza blocco (`PRICE_FEED_STALE`). `createdAt` è l'ora in cui l'indexer ha scritto la riga, non l'ora del blocco. Il raggruppamento per `(type, dedupKey)` si fa sulla pagina, con un gruppo per riga (`count` e l'ultima notifica). Se servirà un raggruppamento esatto fra pagine si decide al passo 11, senza cambiare questa forma.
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
- **Rate limit** per IP (`req.ip`, vedi `TRUST_PROXY`): 300 richieste al minuto su tutto `/v1`, più 10 al minuto su `GET /v1/siwe/nonce`. Contatori in Postgres a finestra fissa (migrazione del passo 10). Oltre il limite 429 `RATE_LIMITED` con `Retry-After`.

### Cache

`Cache-Control: no-store` su ogni risposta: i dati cambiano a ogni blocco e un reorg può riportarli indietro. Da rivedere nella Fase 10 solo per le rotte pubbliche, con un `max-age` breve.

### Codici di errore

| Status | `code` |
|---|---|
| 400 | `VALIDATION_FAILED` (con l'elenco dei campi), `INVALID_CURSOR`, `RANGE_TOO_LARGE`, `TOO_MANY_POINTS`, `INVALID_SIGNATURE`, `SIWE_INVALID` |
| 401 | `SESSION_REQUIRED` |
| 403 | `ORIGIN_FORBIDDEN`, `NOT_IN_GROUP` |
| 404 | `CHAIN_NOT_SUPPORTED`, `ROUTE_NOT_FOUND`, `INDEX_NOT_FOUND`, `ASSET_NOT_FOUND`, `MULTISIG_TX_NOT_FOUND`, `TRANSFER_NOT_FOUND` |
| 409 | `NONCE_USED`, `MULTISIG_TX_EXECUTED`, `ALREADY_CONFIRMED` |
| 415 | `UNSUPPORTED_MEDIA_TYPE` |
| 429 | `RATE_LIMITED` |
| 503 | `RPC_UNAVAILABLE` |
| 500 | `INTERNAL_ERROR` (la causa va nel log con lo stack) |

Un codice nuovo si aggiunge qui nello stesso commit dell'endpoint che lo usa.

### Eventi SSE

`GET /v1/{chainId}/updates` (passo 15). Eventi: `block` (pubblico: un blocco elaborato), `index` (pubblico: un Index cambiato), `position` e `notification` (solo alla sessione del wallet o del suo gruppo). Il payload contiene solo identificativi e numero di blocco; il front-end rilegge i dati con le rotte normali.

### Schema OpenAPI

Libreria scelta: `zod-openapi` 6 (2026-12-06, supporta zod 4). Usa il `.meta()` nativo di zod 4 senza modificare il prototipo, quindi gli schemi restano zod normali e la libreria si può cambiare senza riscriverli. Dal passo 2 ogni schema ha `.meta({ id, description })`; la generazione del documento arriva al passo 4. Escluse: `@asteasolutions/zod-to-openapi` (chiede `extendZodWithOpenApi`, cioè una patch di zod) e un generatore scritto a mano sopra `z.toJSONSchema`.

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
| `POST /me/transfer-costs` | `declareTransferCost` | S | body | |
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
| `POST /v1/wallet-links` | `linkWallets` | F (due firme) |
| `GET /v1/me/wallets` | `getLinkedWallets` | S |
| `DELETE /v1/me/wallets/{address}` | `unlinkWallet` | S |

**Admin e governance**

| Rotta | Voce di `apis.md` | Accesso | Filtri | Ordine |
|---|---|---|---|---|
| `GET /roles` | `getRoles` | P | | tutti |
| `GET /roles/history` | `getRoleHistory` | P | `role`, `account` | pag., eventi (da `RawEvent`, poche decine di righe) |
| `GET /multisig` | `getMultisigInfo` | P | | saldo ETH via RPC, 503 senza |
| `GET /multisig/transactions` | `getMultisigTransactions` | P | `status` (`pending`, `ready`, `executed`) | pag., `txId` decrescente |
| `GET /multisig/transactions/{txId}` | `getMultisigTransaction` | P | | |
| `GET /multisig/transactions/{txId}/signatures` | `getMultisigSignatures` | P | | tutte |
| `POST /multisig/transactions/{txId}/signatures` | `submitMultisigSignature` | F | body: `signer`, `signature` | |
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
