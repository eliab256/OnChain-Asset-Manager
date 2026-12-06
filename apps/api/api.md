# API (`@oam/api`)

Come è fatto il processo dell'API: layer, configurazione, avvio e chiusura, test, come si scrive un endpoint. Se cambi una convenzione descritta qui, aggiorna questo file nello stesso commit.

**Stato (2026-12-06): passo 1 di `localHelpers/api-roadmap.md` fatto.** C'è il pacchetto con configurazione, client RPC per chain, `createApp(deps)`, le due probe `/healthz` e `/readyz` e la chiusura pulita su SIGTERM. Nessun endpoint `/v1` ancora.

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

## 4. Avvio e chiusura

`index.ts`: carica `apps/api/.env`, `loadConfig`, registra i segreti nel logger, crea Prisma e i client RPC, controlla gli RPC, poi ascolta su `PORT` (un `EADDRINUSE` ferma l'avvio con exit code 1, non arriva più tardi come eccezione).

Su SIGINT o SIGTERM:

1. `shutdown` viene annullato e `/readyz` risponde 503 con `draining: true`, così il load balancer smette di mandare richieste anche su una connessione keep-alive già aperta;
2. `server.close()` smette di accettare connessioni e chiude subito quelle ferme;
3. le richieste in corso hanno 10 s per finire (`SHUTDOWN_GRACE_MS`), poi le connessioni rimaste si tagliano. Servirà con l'SSE del passo 15, le cui connessioni non finiscono mai da sole;
4. `prisma.$disconnect()`, poi `api stopped cleanly` ed exit code 0.

Un secondo segnale durante l'attesa esce subito con 130. Un errore all'avvio scrive `api stopped` con il messaggio e lo stack ed esce con 1.

**Probe.** Pubbliche, fuori da `/v1/{chainId}` perché descrivono l'istanza e non una chain, e fuori dallo schema OpenAPI del front-end. Tutte e due con `Cache-Control: no-store`.

- `GET /healthz`: `{"status":"ok"}`. Il processo risponde; il DB non viene toccato.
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
