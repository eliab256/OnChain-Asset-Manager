# API (`@oam/api`)

How the API process is built: layers, configuration, startup and shutdown, tests, how to write an endpoint. If you change a convention described here, update this file in the same commit.

**Status (2026-12-12): Phase 5 closed, all the API steps done, final check included (sequence on anvil and fork with two API instances on the same DB).** There is the package with configuration, an RPC client per chain, `createApp(deps)`, the two probes `/healthz` and `/readyz`, clean shutdown on SIGTERM and the HTTP skeleton (§6): route builder with validation, envelope, serialization and cursor, errors in problem+json, `/v1/{chainId}` prefix and CORS. There are the 36 public routes of §7 (Index, history, user without session, admin, governance, keeper), tested on rows written through Prisma and all together end to end on data written by the real indexer from a scenario on anvil. Since step 10 there are also SIWE, sessions, the `Origin` check and rate limit (§8). Since step 11 there is the personal data for reading (cost and PnL in `getUserPositions`, notifications, transfers waiting for a price, linked wallets) and `markNotificationsRead` (§9). Since step 12 the writes of wallet links and declared prices, with costs recomputed in the same transaction under the lock shared with the indexer (§10). Since step 13 the off-chain MultiSig signatures (§11). Since step 15 the real-time updates over SSE (§12). The contract of all routes (response shape, filters, ordering, pagination, access) has been frozen in §7 since 2026-12-06: a new endpoint is written as it says there, and a change to §7 must be decided with the user before the code.

What lives where:

- this file: how the process is built;
- `docs/apis.md`: what the API exposes (name and purpose of each entry, access levels, SIWE);
- `packages/db/db.md`: what is in each table;

## 1. Principles

- **Reads come from the DB.** The indexer writes, the API reads. An RPC call only when the data isn't there (ETH balance of the MultiSig) or when an answer has to be checked on chain (SIWE with ERC-1271, smart wallet signatures, MultiSig signatures).
- **No state in the process.** Sessions, nonces and rate limit counters live in the DB. No in-memory cache that changes a response. Any instance can be stopped at any time, and two instances on the same database answer the same (tested at step 17, then Phase 10). Two exceptions that change no response (2026-12-12): open SSE streams (§12), which are connections, and the cache of RPC reads per block (§11, "RPC reads per block"), keyed by number and hash of the checkpoint block: a read at a given block always gives the same value, so the cache only changes how many times the RPC is asked.
- **The backend holds no keys** and sends no transactions: it only collects signatures.
- **Services separate from HTTP handlers.** A service receives the Prisma client and already validated parameters, never Express `Request` or `Response`, so a future read-only GraphQL can reuse them.

## 2. Packages and configuration

| Dependency | Use |
|---|---|
| `express` 5 | HTTP server. Promises rejected in handlers reach the error handler on their own: no `asyncHandler` wrapper |
| `zod` 4 | input and output schemas; since step 4 also the source of the OpenAPI schema |
| `viem` | one HTTP client per chain, only for on-chain checks |
| `@oam/db` | `createPrismaClient`, the generated types, `walletGroupOf`, `recomputeCostsOfUsers` and `lockPersonalCosts` (since step 12) |
| `@oam/abi` | `supportedChainIds` and contract addresses |
| `@oam/sdk` | chain definitions (`supportedChains`), typed data (`LinkWallets` and `DeclareTransferCost` since step 12), `decodeProposal` and the NAV and weight math |
| `@oam/node-utils` | logger with secret redaction, URL masking, environment variable readers, test helpers (`packages/node-utils/node-utils.md`) |

Variables in `apps/api/.env` (template in `.env.example`), validated at startup by `loadConfig`. As in the indexer, all problems come out together in a single `ConfigError`.

| Variable | Meaning |
|---|---|
| `PORT` | server port, default 3001 |
| `HOST` | interface it listens on, default `127.0.0.1` (since 2026-12-06, security review): the API can be reached only from this machine (Vite proxy, Phase 10 load balancer with `network_mode: host`), so the probes stay internal and `TRUST_PROXY` can't be bypassed by connecting directly to an instance. IP address or `localhost`; `0.0.0.0` only inside a container |
| `DATABASE_URL` | the DB written by the indexer (Postgres from `docker-compose.yml`). Required |
| `FRONTEND_ORIGIN` | the only browser origin accepted. Default `http://localhost:5173` (Vite) **only as long as all supported chains are development chains** (31337, 31338); with a deploy on another chain the variable is required, so a deploy that forgets it doesn't give a public API's CORS to a page on localhost (review of 2026-12-06). Scheme, host and port only: a path, a query or credentials are an error. A trailing `/` is removed, because the `Origin` header never has it and the comparison is exact. Used by CORS (step 2) and by the CSRF check on writes (step 10) |
| `RPC_URL_<chainId>` | HTTP RPC of a chain, one variable per chain (`RPC_URL_31337`, `RPC_URL_31338`). The chain id must have `deployments/<chainId>.json`. Optional. An empty variable counts as absent |
| `TRUST_PROXY` | number of proxies in front of the API to trust for `X-Forwarded-For` (Express `trust proxy`), default 0. With 0 the client IP is the one of the TCP connection and a forged header changes nothing; behind the Phase 10 load balancer it is 1. The rate limit counts by `req.ip`, so this variable decides whether it can be bypassed. **With 1 the API must be reachable only from the load balancer** (private network or `127.0.0.1`): with one trusted hop `req.ip` is the last address of `X-Forwarded-For`, and a client connecting directly to the instance picks it |
| `RATE_LIMIT_GLOBAL`, `_CLIENT`, `_NETWORK`, `_NONCE`, `_VERIFY`, `_COST_WRITE`, `_MULTISIG_SIGNATURE` | requests per minute of the rate limit (§8): all together (default 30000), one client (300), one IPv6 /48 (1500), `GET /v1/siwe/nonce` of one client (10), `POST /v1/siwe/verify` of one client (10), writes that recompute personal costs of one client and of one session wallet (20), `submitMultisigSignature` of one client (10) |
| `SSE_MAX_PER_CLIENT`, `SSE_MAX_CONNECTIONS` | open SSE streams per instance (§12): of one client (default 5) and in total (default 1000). Over the limit 429 `RATE_LIMITED` |
| `CLEANUP_INTERVAL_MS` | interval of the cleanup of expired nonces, expired sessions and rate limit windows older than one hour (default 300000) |
| `TEST_DATABASE_URL` | only for integration tests (§5), never read by the process |

**RPC.** `createChainClients` (`src/chain.ts`) creates a client for each `RPC_URL_<chainId>`, with the chain definition taken from the SDK's `supportedChains`. 5 s timeout and a single retry: there's a user waiting, and a slow RPC is better reported with a 503. At startup `checkChainClients` asks each one for `eth_chainId`:

- chain id different from the one in the variable name: startup stops (`ChainIdMismatchError`, masked URL). A signature checked on the wrong chain would be accepted or rejected for the wrong reason;
- RPC that doesn't answer: a `warn`, and startup continues. The on-chain endpoints of that chain will answer 503 until it comes back;
- supported chain without a variable: one `info` line at startup. Everything read from the DB works anyway.

**Secrets.** The same two defenses as the indexer (`apps/indexer/indexer.md` §2), from the shared code: `describeConfig` prints only protocol and host of the RPC URLs and masks the DB password; `logger.redact(configSecrets(config))` strips the secret parts from every log line. No direct `console.log`.

## 3. Layers

```
src/
  config.ts          validated environment variables
  chain.ts           viem client per chain and chain id check at startup
  app.ts             createApp(deps): the Express app, without opening ports
  index.ts           startup, listening, clean shutdown on SIGINT / SIGTERM
  http/              skeleton shared by every route (§6)
    route.ts           resourceRoute, listRoute, buildRouters: validation, envelope, cursor, chain prefix
    schemas.ts         output scalars (uintString, blockNumberString, isoDate…), input scalars (addressIn, uintIn, txHashIn, eoaSignatureIn), queryList, paginationQuery
    cursor.ts          base64url cursor with order key and filter fingerprint
    problem.ts         ApiError, codes and statuses of §7, Problem schema
    errorHandler.ts    404 for unknown routes and conversion of every error to problem+json
    cors.ts            CORS only for FRONTEND_ORIGIN
    session.ts         __Host-oam_session cookie, token and hash, sessionLoader (§8)
    rateLimit.ts       rateLimiter: three windows in RateLimitCounter (§8)
    clientKey.ts       client key: IPv4, or IPv6 /64 prefix
    events.ts          cursor, order and ranges of event lists
  routes/            route definitions: schemas, access, handler that calls a service
    index.ts           apiRoutes: the list of /v1 routes, in the order of the §7 table
    health.ts          /healthz, /readyz (outside the builder: no envelope)
    indexes.ts         Index: list, detail, composition, stats, holders, weight proposals
    history.ts         NAV and price series, trades, rebalances, fees of an Index
    users.ts           positions, balances, trades, transfers, allowances of an address
    governance.ts      roles, MultiSig, Timelock, upgrades, feeds, IndexManager actions, contracts
    keeper.ts          rebalance candidates, executable weights, fees, failed actions, stale feeds, attempts, indexer status
    session.ts         SIWE nonce, verifySiwe, session, logout, logoutAll
    me.ts              personal data of the session and the three writes of step 12
  services/          queries and logic, without Express types (same names as the routes)
    health.ts          checkDatabase: SELECT 1 with a time limit
    meta.ts            getIndexedBlock: the Checkpoint block for meta.indexedBlock
    chainTime.ts       getChainNow: the time of the last indexed block, the "now" of time-based rules
    indexes.ts         requireIndex (404), valuationOf (valuation with the SDK) and the Index services
    history.ts         series in SQL, decodeReason, history
    positions.ts       getPublicPositions
    users.ts           balances, trades, transfers, allowances
    governance.ts      contractNames, roleNameOf, decodeCall and the governance services
    keeper.ts          keeper and indexer status services
    sessions.ts        nonces and sessions: creation, opening in one transaction, revocation
    siwe.ts            checks of the EIP-4361 message and of the signature
    access.ts          session group and visibility of personal data
    me.ts              linked wallets and transfers waiting for a price
    walletLinks.ts     linkWallets, unlinkWallet (§10)
    transferCosts.ts   declareTransferCost (§10)
  schemas/           domain zod schemas, one per area like the routes
  openapi.ts         buildOpenApiDocument, openApiPath
```

Rules:

- `routes/` uses `http/`, `services/` and `schemas/`; `services/` imports nothing from `routes/`, from `http/` or from Express, except `ApiError` for a domain 404 (`INDEX_NOT_FOUND`). `config.ts` and `chain.ts` sit below everything.
- **`createApp(deps)`** receives everything that does I/O: `prisma`, `chains` (the map of viem clients), `frontendOrigin`, `shutdown` (an `AbortSignal`), `dbCheckTimeoutMs`, `trustProxy` and `routes` (default `apiRoutes`). Only `index.ts` opens connections. Tests pass a fake Prisma, a client on the test DB, an empty chain map or test routes.
- Middleware order: common headers, CORS, `express.json` (at most 16 KB, `MAX_BODY_BYTES`), probes, `/v1/openapi.json`, then on `/v1` the rate limit and session loading, global routes on `/v1`, chain routes on `/v1/:chainId`, 404, error handler. Global routes come first, so `/v1/session` isn't read as a chain id.
- Express doesn't announce itself (`x-powered-by` off).
- Every response, probes and 404s included, has `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` (§7, "Cache" and "Headers"): one middleware in `createApp`, before the routes.

## 4. Startup and shutdown

`index.ts`: loads `apps/api/.env`, `loadConfig`, registers the secrets in the logger, creates Prisma and the RPC clients, checks the RPCs, then listens on `PORT` (an `EADDRINUSE` stops startup with exit code 1 instead of arriving later as an exception).

On SIGINT or SIGTERM:

1. `shutdown` is aborted and `/readyz` answers 503 with `draining: true`, so the load balancer stops sending requests even on a keep-alive connection already open;
2. `server.close()` stops accepting connections and closes idle ones right away;
3. open SSE streams (§12) close right away, because they never end on their own and the browser reconnects to another instance; the other requests in progress have 10 s to finish (`SHUTDOWN_GRACE_MS`), then the remaining connections are cut;
4. the `LISTEN` connection (§12) closes, then `prisma.$disconnect()`, `api stopped cleanly` and exit code 0.

After listening starts, the periodic cleanup runs (`src/services/cleanup.ts`, §8), right away and then every `CLEANUP_INTERVAL_MS`; on stop the timer halts and the run in progress is awaited before closing the server. A second signal during the wait exits at once with 130. An error at startup writes `api stopped` with the message and the stack and exits with 1.

**Probes.** Public, outside `/v1/{chainId}` because they describe the instance and not a chain, and outside the front-end's OpenAPI schema. No `{ data, meta }` envelope from §7: the load balancer and the operators read them.

- `GET /healthz`: `{"status":"ok"}`. The process answers, without touching the DB.
- `GET /readyz`: `SELECT 1` with a 2 s limit (`DB_CHECK_TIMEOUT_MS`). Answers 200 `{"status":"ready","database":"ok","draining":false}`, or 503 with `database` set to `unreachable` or `timeout`, or with `draining: true`. The reason for an error goes in the log as `warn`, never in the response. The time limit exists because the `pg` driver has no default one on the connection: with Postgres hung the probe would hang too.

Today the probes can be reached by anyone who reaches the API, and `/readyz` runs a query on every call and tells whether the DB is down or the instance is shutting down. In Phase 10 the API listens only on the load balancer's network and the probes stay internal; the public limit doesn't touch them (§7, "Rate limit"). Findings MEDIA-1 and INFORMATIVA-5 of the review of 2026-12-06.

## 5. Tests

As in the indexer, two vitest projects:

- `npm test --workspace @oam/api`: unit tests next to the sources (`src/**/*.test.ts`), without DB or RPC. The probes are tested with a fake Prisma (`{ $queryRaw }`): query succeeded, failed, hung, and process shutting down;
- `npm run test:integration --workspace @oam/api`: `test/**/*.integration.test.ts`, with Postgres running (`make db`) and, for the `*.anvil.integration.test.ts` files, anvil loaded from the snapshot. `TEST_DATABASE_URL` and `TEST_RPC_URL` in `apps/api/.env`. It's the same `oam_test` as the indexer tests: the two integration suites must not be run together.

**Harness** (since step 3, 2026-12-06), the same as the indexer's, from the `@oam/test-utils` package (`packages/test-utils/test-utils.md`). `test/helpers/env.ts` reads `apps/api/.env`; `test/setup/globalSetup.ts` applies the migrations to `oam_test` with `migrateTestDatabase`; a file calls `useTestDatabase()` from `test/helpers/db.ts`, which opens a client for the file and empties the tables before each test. A file's app is created only once in `beforeAll`, while the client exists only after the harness's `beforeAll`: the test passes it a `Proxy` that forwards every call to the current client. Rows are written through Prisma with small functions in the test file.

The HTTP requests are real: `serve(app)` from `test/helpers/http.ts` listens on an ephemeral port of `127.0.0.1` and `request` uses `fetch`. It's what supertest does, without the dependency. `closedPort()` gives a port nobody listens on, for a DB or an RPC that is down.

The whole process is tested with `startServiceProcess` from `@oam/node-utils` (the same helper as the indexer): startup with an unreachable RPC, probes, SIGTERM with exit code 0; a fake RPC that answers with chain id 1 stops startup; a wrong configuration lists all problems and exits with 1.

**Route test files**: `test/positions.integration.test.ts` (step 3), `test/indexes.integration.test.ts` (Index and series), `test/activity.integration.test.ts` (user, governance, keeper), all on rows written through Prisma with the functions of `test/helpers/rows.ts`; `test/helpers/app.ts` gives `useApp(db)` (the file's app and a `get` that checks the status) and `allPages` (follows `nextCursor` to the end). `test/routes.anvil.integration.test.ts` calls every route on an anvil scenario written by the real indexer: every response goes through `numberPaths` with the list of fields that may be numbers, and the figures the chain also has (supply, sum of holders, balance, allowance, owners and balance of the MultiSig) must match. A new route enters that test on its own, because the test walks `apiRoutes`; if it has a new path parameter, it must be added to its `sample`.

**End to end on anvil** (`test/positions.anvil.integration.test.ts`): `evm_snapshot`, a real mint with `prepareMint` from `@oam/test-utils`, then the real indexer as a child process (`startServiceProcess`, cwd `apps/indexer`, test `DATABASE_URL`, `RPC_URL` = `TEST_RPC_URL`, no WebSocket, polling at 500 ms). The test waits for `Checkpoint` to pass the mint block, stops the indexer (exit code 0) and asks the API. The balance must be `balanceOf` read on chain at the indexed block. Before the indexer starts, the same request answers `indexedBlock: null` and no position: that's the signal the front-end uses to tell that the indexer is behind. At the end `evm_revert`. Without anvil the suite is skipped, with the reason in the title: check that it doesn't show up as `skipped`. The test uses the indexer without importing it: the indexer → DB → API flow is the real one, and the API doesn't depend on another app's code.

## 6. How to write an endpoint

Since step 2 (2026-12-06) a route is data: it's written with `resourceRoute` or `listRoute` from `src/http/route.ts` and added to `apiRoutes` in `src/routes/index.ts`. The builder does everything else the same way for every route, so a route can't forget a check. Step 4 will use the same list for the OpenAPI schema.

```ts
export const getIndexRoute = resourceRoute({
  operationId: "getIndex",                 // the name of the entry in docs/apis.md
  summary: "One Index with weights, fees and reserves",
  method: "get",
  path: "/indexes/:index",                 // relative to /v1/{chainId}
  scope: "chain",                          // "global" for the §7 routes without a chain
  access: "public",                        // "session" since step 10, "signature" checks the signature in the handler
  params: { index: addressIn },
  query: {},                               // any other parameter answers 400
  response: IndexDetail,                   // schema of `data`, with the scalars of http/schemas.ts
  handler: ({ params }, ctx) => getIndex(ctx.prisma, ctx.chainId, params.index),
});
```

What the builder does:

1. **Validation.** `params`, `query` and `body` are given as fields of a zod object; the builder closes them with `z.strictObject`, so an unknown parameter answers 400. The three are validated together and a single 400 `VALIDATION_FAILED` lists all the wrong fields (`errors: [{ location, path, message }]`). A repeated single-value parameter (`?kind=A&kind=B`) arrives as an array and is rejected. For multiple values use `queryList(item)`, which accepts at most 20 (`MAX_LIST_VALUES`).
2. **Body.** With `body` the request must be `application/json` (415 otherwise, so an HTML form doesn't get through). Broken JSON 400, over 16 KB 413 `PAYLOAD_TOO_LARGE`.
3. **Chain.** On `/v1/:chainId` a non-numeric value answers 404 `ROUTE_NOT_FOUND`, a number without a deploy 404 `CHAIN_NOT_SUPPORTED`. The handler receives `ctx.chainId` already typed as `SupportedChainId`.
4. **Meta.** `meta.chainId` and `meta.indexedBlock` (from `Checkpoint`). `indexedBlock` is read **before** the data: that way the data contains at least all blocks up to there. Read afterwards, it could name a block the data doesn't contain yet, and the front-end would stop waiting for its tx.
5. **Serialization.** The service returns Prisma types (`bigint`, `Decimal`, `Date`) and the response schema converts them: `uintString(unit)` and `intString(unit)` for amounts, `blockNumberString`, `isoDate`, `addressOut`, `txHashOut`. Every scalar ends in a `pipe` to the JSON type, which is what the OpenAPI will describe. `Decimal` is written with `toFixed()`: `toString()` switches to exponential notation from 1e21 and a million tokens in wei would become `"1e+24"`. If a service returns something the schema doesn't describe (a `number` for an amount), the response is 500 and the error goes in the log: it's a bug in the route, and the client did nothing wrong.
6. **Errors.** A handler or a service throws `ApiError(code, detail)` for client errors. Errors that Express or body-parser have already marked as the client's fault (`status` 4xx following the `http-errors` convention, for example a path parameter with broken percent-encoding, `/indexes/%E0`) answer 400 `BAD_REQUEST` and go in the log as `warn`, without stack: a client that sends them in a loop must not look like a bug. Any other exception becomes 500 `INTERNAL_ERROR` without details, and method, path (without query string) and stack go in the log.

**Lists.** `listRoute` adds `limit` and `cursor` to the query on its own. The handler receives `page: { take, after }`: it reads at most `take` rows (the page size plus one, to know whether there's another page) in the route's fixed order, starting after the `after` key. The route declares:

- `cursorKey`: the schema of the key in the cursor, from JSON form (strings and numbers) to typed values;
- `keyOf(row)`: the key of a row in JSON form. `keyOf` receives the row as the service returns it, which may have more fields than the schema (the stable `id` of `KeeperAttempt`): the response strips them, the cursor uses them. TypeScript doesn't infer the row type when `keyOf` and the handler have unannotated parameters: in that case annotate `keyOf` with the type returned by the service.

Event lists use the building blocks of `src/http/events.ts`: `eventCursorKey` and `eventKeyOf` for the cursor, `EVENT_ORDER` and `afterEvent(after)` for the Prisma query (the "after the cursor" condition expanded, because Prisma doesn't compare tuples), `eventFields` for block, tx, `logIndex` and time of each row, `timeRangeQuery`, `checkRange` and `timeWhere` for `from` and `to`. An `OR` condition of the filter goes in `AND: [{ OR: … }, afterEvent(after)]`, otherwise the two `OR`s overwrite each other.

A list can add to `meta` data of its own, the same on every page, with `extraMeta: { shape, load }` (today `getTimelockOperations`, which puts the address and the current `minDelay` in `meta.timelock`).

The cursor fingerprint covers path, parameters, filters and chain: a cursor of one Index isn't valid on another, nor on another chain. The cursor isn't signed: an invented key only moves the page to another point of public data, and it's validated like any input.

**CORS.** Only `FRONTEND_ORIGIN` receives `Access-Control-Allow-Origin`, `Access-Control-Allow-Credentials: true` and `Access-Control-Expose-Headers: Retry-After` (since 2026-12-10, from a review of steps 5-10: without it, the front-end reads `null` from the `Retry-After` of a 429). The preflight allows `GET, POST, DELETE` and the `Content-Type` header, with a `Max-Age` of 10 minutes. Another origin receives no CORS header: its browser doesn't read the response and, for a JSON write, doesn't send the request after the preflight. `Vary: Origin` on every response. The `Origin` check on writes with the cookie is a separate thing and arrives at step 10: an HTML form does no preflight.

**Testing a route.** Unit tests on the service with the test DB, and real HTTP requests on the route. `numberPaths(json)` from `test/helpers/json.ts` lists the paths of every JSON number in the response: the test compares it with only the fields that may be numbers (`chainId`, `logIndex`, weights). It's the check that no amount in wei comes out as a number. Every route declares its access level, and since personal data exists a test checks that without a session `personal` is `null`.

## 7. API contract (frozen on 2026-12-06)

Decided with the user before step 2, so as not to change routes already written and a client already generated later on. A change to this section is proposed to the user before the code, like a migration.

### Response shape

- **Envelope.** A resource: `{ "data": …, "meta": … }`. A list: `{ "data": [ … ], "page": { "nextCursor": "…" | null }, "meta": … }`. `meta` always has `chainId` and `indexedBlock`, the `Checkpoint` block up to which the data goes (string). The front-end compares it with the block of its receipt to know whether the indexer has already seen it. Routes outside a chain (session, wallet links) have `meta` without those two fields.
- **Errors**: `application/problem+json` (RFC 9457) with a stable `code`, never stack, SQL or RPC URL. The catalog is below.
- **No totals** in lists: no `COUNT(*)` on every page. The counts that are needed live in the aggregates (`holderCount` of `getIndex`, `getIndexStats`).
- **Personal fields with a fixed shape.** A response that contains personal data (today `getUserPositions`) always has the `personal` object, which is `null` without access, and `meta.access` (`"public"` or `"owner"`). The schema doesn't change with the session, the generated client has a single type, and the test on personal fields checks `personal === null`. In the code: a route with `personal: true` in `resourceRoute` receives `meta.access` from the builder, which derives it from the response (`"owner"` if the handler filled `personal`, `"public"` if it's `null`), so the two can't say different things. Shape of `personal` in §9.
- **Numbers**: `bigint` and `Decimal` as decimal strings in base units (wei of the assets, 6 decimals for USDC, 18 for shares, weights in 1e6). **All USD values computed by the API (TVL, value of a position, cost, PnL) have 18 decimals**, like `NavSnapshot` and `PositionCost` (`packages/db/db.md`). `getIndex` also returns the `decimals` of the two assets and of the shares. The unit of each field is in its description in the OpenAPI schema.
- **Dates** ISO 8601 in UTC, block numbers as strings, addresses in lowercase.
- **Enums** with the same values as the DB (uppercase strings, `MINT`, `REBALANCE_EXECUTED`), but defined as zod enums in the API: a new value in the Prisma schema doesn't enter the OpenAPI until it's added here.
- **Public identifiers**: an event is identified by `txHash` + `logIndex`, a MultiSig proposal by `txId`, a Timelock operation by `operationId`, a notification by `(type, dedupKey)`. The DB's autoincrement `id`s never come out: they change at every reorg rollback and every replay.

### Input

- Addresses accepted in checksum or lowercase and normalized to lowercase; an invalid one answers 400.
- A user with no data answers 200 with an empty list. An Index, an asset, a proposal or an operation that doesn't exist answers 404 with its `code`.
- An unknown query parameter answers 400: a front-end typo doesn't slip through silently.
- Lists of values as a repeated parameter (`?asset=0x…&asset=0x…`), at most 20 values. Express 5 uses the "simple" parser, which doesn't accept nested objects.
- Writes: only `Content-Type: application/json` (415 otherwise) and `Origin` equal to `FRONTEND_ORIGIN` (403 otherwise) on those with the cookie. **The `Origin` check depends on the access level and the method, whether or not there is a body**: it applies to every method other than `GET` on a session route, even without a body (`DELETE /v1/session`). The builder's 415 fires only on routes with `body`: without the `Origin` check a `POST` with the cookie and no body could be sent from an HTML form on another site (INFORMATIVA-2 of the review of 2026-12-06, done at step 10). Signature routes (`linkWallets`) don't use the cookie and don't check `Origin`: a forged request doesn't have the keys.

### Filters

- Only on columns with an index, each validated by zod. The filters of each route are in the table below; a new filter goes through here.
- Time ranges with `from` (inclusive) and `to` (exclusive) in ISO 8601. At most 1 year per request, otherwise 400 `RANGE_TOO_LARGE`.

### Ordering

- **Fixed per route**, written in the table and in the OpenAPI schema. The client doesn't choose the column. Only time series go from oldest, all event lists from most recent.
- **Events** (trades, transfers, rebalances, fees, actions, history): key `(timestamp, blockNumber, logIndex)` descending. `timestamp` uses the existing `(chainId, <subject>, timestamp)` indexes, and `blockNumber` with `logIndex` make the order total within the same block. It's the chain's order and doesn't change after a rollback or a replay. Prisma doesn't compare tuples: the cursor condition is written expanded (`ts < x OR (ts = x AND (block < y OR (block = y AND logIndex < z)))`) or in SQL.
- **Holders**: `balance` descending, then `user` ascending (index `(chainId, indexAddress, balance)`).
- **MultiSig proposals**: `txId` descending. **Timelock operations**: scheduling block descending.
- **Off-chain rows** (`KeeperAttempt`): `(createdAt, id)` descending. There the `id` is stable, because a reorg doesn't touch them; it's fine in the cursor, not in the response.
- **Notifications**: `blockNumber` descending; `createdAt` only for those without a block (`PRICE_FEED_STALE`). `createdAt` is the time the indexer wrote the row, not the block time. Grouping by `(type, dedupKey)` is done in SQL before the page (decided with the user on 2026-12-10, step 11), with one group per row (`count` and the latest notification): a group is never split across two pages. Cursor key: block (−1 without a block, so at the bottom), `createdAt` of the latest row, `type`, `dedupKey`, all descending. Details in §9.
- **Small, bounded lists without pagination**: Index, current roles, feeds, contracts, balances and positions of a user, allowances of a user. They return everything, and the front-end sorts as it likes (for example Index by TVL, which is a computed value and not a column).

### Pagination

- Cursor-based. `limit` default 50, max 200.
- The cursor is base64url of `{ sort key, filters fingerprint }`. A cursor used with filters different from the ones it was created with, or tampered with, answers 400 `INVALID_CURSOR`, never 500.
- As the indexer moves forward, new rows arrive at the top and the next page continues from the key without duplicates. If a reorg removes the cursor's row, the next page still starts from the key.

### Time series

`getIndexNavHistory` and `getAssetPriceHistory`: `from` and `to` required; `interval` optional among `1h`, `1d` and `1w`. With `interval` the last point of each interval is returned, aggregated in SQL; without it, every point. At most 1,000 points per response, otherwise 400 `TOO_MANY_POINTS`: the client widens `interval` or narrows the range. Ascending order, no pagination. No candles (open, low, high): it's a NAV chart.

### Access

- **Public**: all chain data, admin and keeper sections included (roles, MultiSig, Timelock, feeds, keeper attempts, failed actions, indexer status). Error text already goes through secret redaction and contains nothing that can't be derived from the chain.
- **Session**: off-chain personal data, only for the session wallet or a wallet in its group (`WalletLink`). The `address` parameter is no proof.
- **EIP-712 signature**: MultiSig confirmations and linking a second wallet. No login required.
- **Rate limit**, three levels (revised after the review of 2026-12-06, MEDIA-1):
  - **global**: a single counter over all of `/v1` of a chain, with a threshold tuned at step 10 on how much Postgres can take. It stops a botnet that stays under the limit on every single IP, and it can be lowered by hand to slow everything down while looking for a cause;
  - **per client**: 300 requests per minute. The key is `req.ip` (see `TRUST_PROXY`) for IPv4 and the **/64 prefix** for IPv6: a single IPv6 customer usually has a whole /64, and with the key on the full address it would change address on every request;
  - **per route**: 10 per minute per client on `GET /v1/siwe/nonce`, which writes a row on every call; since 2026-12-12 (security review, MEDIA-1, user's decision) 20 per minute per client and per session wallet on the writes that take the cost lock (`linkWallets`, `unlinkWallet`, `declareTransferCost`). Since 2026-12-12 (user's decision, before step 13) also 10 per minute per client on `submitMultisigSignature`, which reads the chain over RPC. The response shape doesn't change: over the limit it's the usual 429 `RATE_LIMITED`.

  Fixed-window counters in Postgres (step 10 migration). Over the limit 429 `RATE_LIMITED` with `Retry-After`. The probes aren't under `/v1`: they're protected by keeping them on the internal network (§4). To be measured at step 10: every request adds an upsert, so under attack the limiter itself loads the DB; if the measurement shows it, consider a first in-memory filter per instance in front of the shared counter, knowing it counts per instance.

### Headers

On every response: `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`. An error response echoes client input (the path of a 404, the name of an unknown parameter), and nothing the API sends should be executed or rendered as a page (BASSA-2 of the review of 2026-12-06).

### Cache

`Cache-Control: no-store` on every response: data changes at every block and a reorg can take it back. To be revisited in Phase 10 only for public routes, with a short `max-age`.

### Error codes

| Status | `code` |
|---|---|
| 400 | `BAD_REQUEST` (unreadable request, already discarded by Express: broken percent-encoding, interrupted body), `VALIDATION_FAILED` (with the list of fields), `INVALID_CURSOR`, `RANGE_TOO_LARGE`, `TOO_MANY_POINTS`, `INVALID_SIGNATURE`, `SIWE_INVALID` |
| 401 | `SESSION_REQUIRED` |
| 403 | `ORIGIN_FORBIDDEN`, `NOT_IN_GROUP` |
| 404 | `CHAIN_NOT_SUPPORTED`, `ROUTE_NOT_FOUND`, `INDEX_NOT_FOUND`, `ASSET_NOT_FOUND`, `MULTISIG_TX_NOT_FOUND`, `TRANSFER_NOT_FOUND` |
| 409 | `NONCE_USED`, `MULTISIG_TX_EXECUTED`, `ALREADY_CONFIRMED` |
| 413 | `PAYLOAD_TOO_LARGE` (body over 16 KB) |
| 415 | `UNSUPPORTED_MEDIA_TYPE` |
| 429 | `RATE_LIMITED` |
| 503 | `RPC_UNAVAILABLE`, `DB_UNAVAILABLE` (Postgres unreachable, with `Retry-After: 5`) |
| 500 | `INTERNAL_ERROR` (the cause goes in the log with the stack) |

A new code is added here in the same commit as the endpoint that uses it.

`DB_UNAVAILABLE` (decided with the user on 2026-12-10, from a review of steps 5-10). With Postgres down the rate limit already fails, being the first query of every `/v1` request, and before this all responses were 500 `INTERNAL_ERROR` with a stack in the log for every request. `databaseUnavailableReason` (`src/http/errorHandler.ts`) recognizes Prisma 7 connection errors with the `pg` adapter: the adapter's `DatabaseNotReachable`, `ConnectionClosed`, `SocketTimeout` and `TooManyConnections` `kind`s (in `meta.driverAdapterError.cause` of a raw query, code `P2010`) and the Prisma codes `P1001`, `P1002`, `P1017` and `P2024`. The response is 503 with `Retry-After: 5`; the log gets at most one `warn` every 30 seconds, with the reason and the requests rejected in the meantime, without message or stack. That counter is log state, not response state. Wrong password and nonexistent database stay `INTERNAL_ERROR`: they're configuration faults to fix, not a temporary outage.

`detail` and `errors[].path` can contain client input (a path, the name of a parameter). The front-end shows them as text, never as HTML (`innerHTML`, `dangerouslySetInnerHTML`): otherwise a crafted link becomes an XSS (INFORMATIVA-1 of the review of 2026-12-06).

### SSE events

`GET /v1/{chainId}/updates` (step 15). Events: `block` (public: a processed block), `index` (public: a changed Index), `position` and `notification` (only to the session of the wallet or of its group). The payload contains only identifiers and the block number; the front-end reads the data again with the normal routes. Payload shape, limits and rules in §12.

### OpenAPI schema

Chosen library: `zod-openapi` 6 (2026-12-06, supports zod 4). It uses zod 4's native `.meta()` without changing the prototype, so the schemas stay plain zod and the library can be swapped without rewriting them. Since step 2 every schema has `.meta({ id, description })`.

Since step 4: `src/openapi.ts` builds the document from the `apiRoutes` list, `npm run openapi --workspace @oam/api` writes it to `apps/api/openapi.json` (committed, like `generated.ts` of `@oam/abi`), `apps/api/check-openapi.sh` and the pre-commit fail if it isn't up to date, and the API serves it at `GET /v1/openapi.json`. Reused schemas stay inline: only those with an `id` become components, so the names in the file don't depend on route order. After a change to routes or schemas: `npm run openapi --workspace @oam/api` and `git add apps/api/openapi.json`. Excluded: `@asteasolutions/zod-to-openapi` (it requires `extendZodWithOpenApi`, that is a patch of zod) and a hand-written generator on top of `z.toJSONSchema`.

### Part B clarifications (2026-12-06)

Writing the 36 public routes, some rules above had to be made more precise. None changes the shape of a response already written:

- **"Now"** for time-based rules (proposal ready or expired, stale feed, default period of `getIndexStats`) is the time of the last indexed block, never the server clock: the contracts compare against `block.timestamp`, and on anvil the two times can be far apart. Without blocks the server clock is used.
- **Fees collected in `getIndexStats`**: `feesCollectedUsdc` sums the `FeeCollection`s of the same period as the trades (since 2026-12-10, decided with the user, finding 3.7: before, it summed the whole history, next to the period's `feesUsdc`). Only `accruedFeesUsdc` is a state and not a flow over the period; the full history of collections is `GET /indexes/{index}/fees`.
- **Default period of `getIndexStats`**: it ends 1 ms after the time of the last indexed block, so the trades of that block count (with `to` exclusive and `to` equal to the block time they stayed out until another block arrived; since 2026-12-10, finding 2.3). An explicit `to` stays exclusive.
- **One-year limit**: applies to the series and to `getIndexStats`, which aren't paginated. A paginated list also accepts an open or longer range: the page limits its cost. `from` after `to` is always 400.
- **Price series**: `answer` is in the feed's decimals. `decimals` and `priceUsd` (USD with 18 decimals) are set only for the rounds of the asset's current feed, because the DB doesn't keep the decimals of replaced feeds; for the others they're `null`. An asset without a `PriceFeed` answers 404 `ASSET_NOT_FOUND`.
- **Decoded arguments** (`decoded.args` of MultiSig proposals and Timelock calls): every integer is a decimal string, even the small types (`uint8`, `uint24`, `int24`) that viem decodes as `number`. Schema `JsonValue`, a flat union: `z.json()` became an anonymous `__schemaN` component in the OpenAPI.
- **MultiSig**: the owners come from the `MultiSigInitialized` event in `RawEvent` (they never change). `getMultisigInfo` answers 503 without RPC, because the balance is one of its fields; the lists don't: `fundable` is `null` without RPC, if the RPC doesn't answer or if the balance doesn't arrive within 1 second (`FUNDABLE_BALANCE_TIMEOUT_MS`, since 2026-12-10: a public list doesn't wait the 5 seconds and the RPC client's retry for an optional field). Since 2026-12-12 the balance is read at the checkpoint block (`indexedBlock`) instead of at `latest`: it's consistent with the rest of the response and can be cached per block (§11).
- **Transfers of a user**: without mints (from `0x0`) and burns (to `0x0`), which are trades. A transfer to oneself appears once, with `direction: "self"`, and falls into both `direction=in` and `direction=out`.
- **Failed actions** (`getFailedActions`): union of `IndexActionLog` with `success = false` and the failed `Rebalance`s inside a weight execution (`source: "WEIGHTS_UPDATE_REBALANCE"`). Without the skips of `db.md` (`REBALANCE` with `Index__RebalanceNotNeeded`, `COLLECT_FEES` with `Index__NoFeesToCollect`), excluded in the query on the selector taken from the ABI, so the page stays full (since 2026-12-10, finding 2.2). The two tables are read with the same cursor and the same `take`, then merged and the page is cut: with keyset on both, the page is exact.
- **Upgrades**: `sameAsPrevious` flags a re-upgrade to the same implementation. There are few rows (one per creation and one per upgrade), so the list is read whole and the page is cut in memory.
- **Holders**: only balances greater than zero, cursor `(balance, user)`.
- **Indexer status**: `head` is `null` until the metrics reporter has written `IndexerStatus`; `recentErrors` are the last 20 rows.

### Routes

Prefix `/v1/{chainId}` except where noted. Plural, kebab-case names. `{index}`, `{address}`, `{asset}` and `{owner}` are addresses. Legend: P = public, S = with session, F = with signature; "paginated" = cursor-paginated.

**Index**

| Route | Entry of `docs/apis.md` | Access | Filters | Order |
|---|---|---|---|---|
| `GET /indexes` | `listIndexes` | P | `asset` (repeatable), `status` (`CREATED`, `INITIALIZED`) | all, by creation block |
| `GET /indexes/{index}` | `getIndex` | P | | |
| `GET /indexes/{index}/composition` | `getIndexComposition` | P | | |
| `GET /indexes/{index}/stats` | `getIndexStats` | P | `from`, `to` (default the last 30 days) for the volume | |
| `GET /indexes/{index}/holders` | `getIndexHolders` | P | | paginated, balance descending |
| `GET /indexes/{index}/weight-proposals/pending` | `getPendingWeightProposal` | P | | `data` is `null` without a proposal |
| `GET /indexes/{index}/weight-proposals` | `getIndexWeightsHistory` | P | `status` | paginated, events |
| `GET /indexes/{index}/nav` | `getIndexNavHistory` | P | `from`, `to`, `interval` | ascending series |
| `GET /indexes/{index}/rebalances` | `getIndexRebalances` | P | `outcome`, `from`, `to` | paginated, events |
| `GET /indexes/{index}/trades` | `getIndexTrades` | P | `kind`, `from`, `to` | paginated, events |
| `GET /indexes/{index}/fees` | `getIndexFeesHistory` | P | `from`, `to` | paginated, events (collections); the fees of each trade are in the trades |
| `GET /assets/{asset}/prices` | `getAssetPriceHistory` | P | `from`, `to`, `interval` | ascending series |

**User**

| Route | Entry of `docs/apis.md` | Access | Filters | Order |
|---|---|---|---|---|
| `GET /users/{address}/balances` | `getUserBalances` | P | | all |
| `GET /users/{address}/positions` | `getUserPositions` | P, `personal` with S | | all, one row per wallet and the group total |
| `GET /users/{address}/trades` | `getUserTrades` | P | `index`, `kind`, `from`, `to` | paginated, events |
| `GET /users/{address}/transfers` | `getUserTransfers` | P | `direction` (`in`, `out`, `all`), `index` | paginated, events |
| `GET /users/{address}/allowances` | `getUserAllowances` | P | | all |
| `GET /me/notifications` | `getUserNotifications` | S | `unread` | paginated, notifications |
| `POST /me/notifications/read` | `markNotificationsRead` | S | body: `(type, dedupKey)` pairs | |
| `POST /me/transfer-costs` | `declareTransferCost` | S, 20 per minute per client and per wallet | body | |
| `GET /me/transfer-costs/pending` | `getPendingTransferCosts` | S | | all |
| `GET /updates` | `subscribeUpdates` | P, personal events with S | | SSE |

**Session and linked wallets** (no chain: they apply to all chains)

| Route | Entry of `docs/apis.md` | Access |
|---|---|---|
| `GET /v1/siwe/nonce` | `getSiweNonce` | P, 10 per minute per IP |
| `POST /v1/siwe/verify` | `verifySiwe` | P, opens the session |
| `GET /v1/session` | `getSession` | P (`data` is `null` without a session) |
| `DELETE /v1/session` | `logout` | S |
| `DELETE /v1/sessions` | `logoutAll` | S |
| `POST /v1/wallet-links` | `linkWallets` | F (two signatures), 20 per minute per client |
| `GET /v1/me/wallets` | `getLinkedWallets` | S |
| `DELETE /v1/me/wallets/{address}` | `unlinkWallet` | S, 20 per minute per client and per wallet |

**Admin and governance**

| Route | Entry of `docs/apis.md` | Access | Filters | Order |
|---|---|---|---|---|
| `GET /roles` | `getRoles` | P | | all |
| `GET /roles/history` | `getRoleHistory` | P | `role`, `account` | paginated, events (from `RawEvent`, a few dozen rows) |
| `GET /multisig` | `getMultisigInfo` | P | | ETH balance via RPC, 503 without it |
| `GET /multisig/transactions` | `getMultisigTransactions` | P | `status` (`pending`, `ready`, `executed`) | paginated, `txId` descending |
| `GET /multisig/transactions/{txId}` | `getMultisigTransaction` | P | | |
| `GET /multisig/transactions/{txId}/signatures` | `getMultisigSignatures` | P | | all |
| `POST /multisig/transactions/{txId}/signatures` | `submitMultisigSignature` | F, 10 per minute per client | body: `signer`, `signature` | |
| `GET /multisig/owners/{owner}/pending` | `getPendingMultisigSignatures` | P | | all |
| `GET /timelock/operations` | `getTimelockOperations` | P | `status` | paginated, scheduling descending |
| `GET /upgrades` | `getUpgradeHistory` | P | `proxy` | paginated, events |
| `GET /price-feeds` | `getPriceFeeds` | P | | all |
| `GET /price-feeds/proposals` | `getPriceFeedProposals` | P | `status` (`PENDING`, `EXPIRED`) | all |
| `GET /price-feeds/history` | `getPriceFeedHistory` | P | `asset` | paginated, events |
| `GET /index-actions` | `getIndexActionsLog` | P | `index`, `caller`, `action`, `success` | paginated, events |
| `GET /contracts` | `getProtocolContracts` | P | | all |

**Keeper and operations**

| Route | Entry of `docs/apis.md` | Access | Filters | Order |
|---|---|---|---|---|
| `GET /keeper/rebalance-candidates` | `getIndexesToRebalance` | P | | all |
| `GET /keeper/executable-weight-updates` | `getExecutableWeightUpdates` | P | | all |
| `GET /keeper/collectable-fees` | `getCollectableFees` | P | | all |
| `GET /keeper/failed-actions` | `getFailedActions` | P | `action`, `index` | paginated, events |
| `GET /keeper/stale-price-feeds` | `getStalePriceFeeds` | P | | all |
| `GET /keeper/attempts` | `getKeeperAttempts` | P | `job`, `status` | paginated, `(createdAt, id)` descending |
| `GET /indexer/status` | `getIndexerStatus` | P | | |

DB indexes for these orderings: those of the init plus `20261206172105_api_list_indexes` (holders by balance, transfers of a user by time, action log by caller and by chain). Per-Index lists without an index on time (`WeightProposal`, `TimelockOperation`) have few rows per key: they're sorted in memory after the filter on the index.

## 8. Sessions, Origin and rate limit (step 10)

**SIWE.** `GET /v1/siwe/nonce` creates a 10-minute nonce (`SiweNonce`). The body of `verifySiwe` has `message` up to 4,096 characters and `signature` up to 12,000 (since 2026-12-12; before, 20,000, over the 16 KiB body limit, so a long signature answered 413 before validation): with an ASCII message of maximum length the body stays under `MAX_BODY_BYTES` (a `statement` with many non-ASCII characters can exceed it and answers 413), and it's the largest write of the API. The front-end writes the EIP-4361 message with that nonce, `domain` equal to the host of `FRONTEND_ORIGIN` and `uri` on the same origin, and the wallet signs it. `POST /v1/siwe/verify` (`src/services/siwe.ts`) first checks everything that doesn't write: parsing, domain, `uri`, version 1, chain in `supportedChainIds`, `expirationTime` and `notBefore`. Then it reads the nonce, which must exist and not be expired: otherwise 409 without touching the RPC. Then it checks the signature with viem's `verifySiweMessage`, which goes through the chain's RPC and covers EOA, ERC-1271 and ERC-6492. Reading the nonce before the signature comes from the re-review of 2026-12-06 (MEDIA-1): before, a message with an invented nonce cost an `eth_call`. Finally, in one transaction, it deletes the nonce (`DELETE … WHERE expiresAt > now`), revokes the session already on the cookie and creates the new one. A nonce already used or expired answers 409 `NONCE_USED`: two parallel verifications of the same message open only one session. Without an RPC for the chain it answers 503.

**Session.** The `__Host-oam_session` cookie holds 32 random bytes in base64url (`HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`); the DB keeps only the SHA-256 (`Session.tokenHash`). On every `/v1` request `sessionLoader` (`src/http/session.ts`) looks up the cookie's session that isn't revoked or expired and puts it in `res.locals.session`; a missing, malformed or unknown cookie means no session. A session cookie that opens nothing (malformed, unknown, revoked, expired) is deleted in the same response (`Max-Age=0`, since 2026-12-10): a logout with an already dead cookie answers 401 but leaves the browser clean. `getSession` returns only address and dates, never the token hash, even if the schema didn't strip it. `lastSeenAt` is written only if it's more than 5 minutes old. `DELETE /v1/session` revokes the session and deletes the cookie (`Max-Age=0`); `DELETE /v1/sessions` revokes all valid sessions of the same address.

**In the builder.** An `access: "session"` route without a session answers 401 `SESSION_REQUIRED` before the handler. The `Origin` check (403 `ORIGIN_FORBIDDEN`) fires on every method other than `GET` of a session route and on routes with `checkOrigin: true` (`verifySiwe`, against login CSRF), even without a body; a missing `Origin` is rejected. `Origin` is checked first, then the session, then the input. The handler reads `ctx.session` and sets the cookie with `ctx.cookies`, without Express types.

**Rate limit** (`src/http/rateLimit.ts`, table `RateLimitCounter`). Before every `/v1` route a single SQL statement increments the `global` counter, the client's (`client:<IPv4>` or `client:<IPv6 /64 prefix>`, `src/http/clientKey.ts`) and, for IPv6, the network's (`net48:<IPv6 /48 prefix>`); `GET /v1/siwe/nonce` also `nonce:<client>`, `POST /v1/siwe/verify` also `verify:<client>`. The global one sits close to the measured capacity, not to expected traffic: everything stops only when the DB is really under pressure, and a few clients can't block the others. The /48 counter holds back on its own the customer who has a whole /48, that is 65,536 /64s (re-review of 2026-12-06, MEDIA-2). Fixed one-minute windows, shared by all instances. Over a limit: 429 `RATE_LIMITED` with `Retry-After` (seconds to the end of the window). A rejected request counts anyway. The IP comes from `req.ip`, so from `X-Forwarded-For` only with `TRUST_PROXY`. The probes aren't under `/v1` and don't count. The writes that take the personal cost lock (§10: `linkWallets`, `unlinkWallet`, `declareTransferCost`) declare `rateLimit: "costWrite"` in the route definition, and the builder (`routeLimiter` of `src/http/rateLimit.ts`) increments `costWrite:<client>` and, with a session, `costWrite:wallet:<address>` after the `Origin` and session checks and before the handler: a request rejected for `Origin` doesn't use up the wallet's quota, and someone without the session can't use it up. `submitMultisigSignature` declares `rateLimit: "multisigSignature"` (§11), per client only: it has no session. `linkWallets`, without a session, counts per client only: counting the body's addresses before checking the signatures would let anyone exhaust someone else's wallet quota. The per-wallet counter stops whoever spreads the writes of one session over several IPs (review of 2026-12-12, MEDIA-1). Every per-route counter (`nonce`, `verify`, `costWrite`, `multisigSignature`) also has, for an IPv6 client, a counter for its /48 network (`<name>:net48:<prefix>`) with a limit 5 times the per-client one (`NETWORK_ROUTE_FACTOR`, the same ratio as between `RATE_LIMIT_NETWORK` and `RATE_LIMIT_CLIENT`), in the same SQL statement (fourth review of 2026-12-12, MEDIA-1: before, someone with a /48 changed /64 at every request and climbed up to the generic limit of 1,500 per minute on every route). The route routers are case-sensitive and strict (since 2026-12-10, finding 2.1): the limiter recognizes `getSiweNonce` and `verifySiwe` by comparing `req.path`, and with Express's default routing `/v1/SIWE/Nonce` or `/v1/siwe/nonce/` reached the route without touching their counter. Now every other spelling is a 404, which counts only against the global and per-client limits. Measured cost: a request that only goes through the limiter takes around 26 ms median with 20 concurrent requests, and the global counter, a single row updated by everyone, limits one instance to about 620 requests per second (roadmap, step 10).

**Cleanup** (`src/services/cleanup.ts`, step 14 brought forward by the re-review of 2026-12-06, BASSA-2). Every `CLEANUP_INTERVAL_MS` (5 minutes) it deletes expired nonces, expired sessions and rate limit windows that ended more than an hour ago. A session that is revoked but not expired stays, as an access history. With several instances it runs on each one: a repeated `DELETE … WHERE … < now()` finds nothing to delete.

**Cookie and host** (re-review of 2026-12-06, BASSA-1). Browsers don't separate cookies by port: with front-end and API on the same host, every other web service on that host receives `__Host-oam_session` and can set one with the same name. In development (`localhost:5173` and `localhost:3001`) that's accepted. In production the API goes on its own host, for example `api.example.com`: a `__Host-` cookie is bound to the exact host, and so it stays isolated.

## 9. Personal data (step 11)

Decided with the user on 2026-12-10. The routes are those of §7; here are the response shapes and the rules.

**Group access** (`src/services/access.ts`). The group is read on every request with `walletGroupOf` from `@oam/db`, the function the indexer also uses for costs; the session doesn't keep it, so unlinking a wallet takes its access away at once. The `/me` routes use the group of the session wallet (`sessionGroup`). `getUserPositions` fills `personal` only if the session wallet is in the group of `{address}` (`groupVisibleTo`); for a session outside the group the response is identical to the one without a session, and doesn't say whether the address has links.

**`getUserPositions`, `personal`.** `wallets`: the group, sorted (the address alone without links). `positions`: one row per wallet and Index, closed positions included (they keep the realized PnL), by Index creation and then wallet, with `balance`, `costBasisUsd`, `unknownCostShares`, `realizedPnlUsd` (signed), `valueUsd`, `unrealizedPnlUsd` (signed), `pnlUsd` (signed) and `partial`. `totals`: one row per Index with the sums of the wallet rows, in the same order. Formulas from `db.md` ("Position cost"), price from the latest `NavSnapshot`: `valueUsd = balance × sharePriceUsd / 10¹⁸`, `unrealizedPnlUsd = (balance − unknownCostShares) × sharePriceUsd / 10¹⁸ − costBasisUsd`, `pnlUsd = realizedPnlUsd + unrealizedPnlUsd`; without a `NavSnapshot` the three values are `null`. `partial` is `unknownCostShares > 0`. A `Position` without its `PositionCost` counts as zero cost (the indexer writes them together, the case exists only in a hand-written DB). `positions` outside `personal` stays that of the address in the path.

**`getUserNotifications`.** Rows of the path's chain with a recipient in the group, without the `SHARES_RECEIVED` whose `payload.from` is in the group (`db.md`, "Notifications"). A `GROUP BY (type, dedupKey)` in SQL gives one group per row: `type`, `dedupKey`, `index`, `payload`, `txHash` of the latest row of the group (the rows come from the same log; for `MULTISIG_*` only the confirmation count changes), `read` (all rows read), `count`, `recipients` (sorted), maximum `blockNumber` and `createdAt`. `unread=true` keeps the groups with at least one unread row. The payload has one zod schema per type (`src/schemas/notifications.ts`, discriminated union on `type`); two type checks fail to compile if Prisma's `NotificationType` has a value without a schema or if a schema isn't assignable to `NotificationPayloadOf` from `@oam/db`. No new index: the `GROUP BY` reads the rows of a few recipients with the `(chainId, recipient, read, createdAt)` index; it costs as much as the group's notifications, on every page.

**`markNotificationsRead`.** Body `{ items: [{ type, dedupKey }] }`, from 1 to 100 pairs. It sets `read = true` and `readAt = now` on the group's unread rows with those pairs, on the path's chain, and answers `{ updated }` with the rows changed: a nonexistent or already read pair counts 0 and isn't an error. `readAt` is needed: a reorg rollback reopens only the indexer's closures (`readAt` null), never a read made by a person.

**`getPendingTransferCosts`.** The `ShareTransfer`s to a wallet of the group with `TransferCost.selfTransfer = false` and null `costBasisUsd`, most recent first: `index`, `from`, `to`, `value`, `blockNumber`, `txHash`, `logIndex`, `timestamp`. Not paginated. `TransferCost` is written by the recipient's group, so `selfTransfer` is already relative to the session's group.

**`getLinkedWallets`** (`/v1/me/wallets`, no chain). `{ wallets: [{ address, linkedAt }] }` sorted by address; a wallet without links answers with itself and `linkedAt: null` ("a wallet without links is a group on its own", `db.md`).

**Tests.** `test/me.integration.test.ts` on rows written through Prisma: `personal` null without a session and for an unrelated wallet, access from another wallet of the group with the expected numbers wallet by wallet and in total, access lost after an unlink, grouping, filter of internal `SHARES_RECEIVED`, no group split with `limit=1`, `unread`, cursor from another filter, `markNotificationsRead` with `readAt` and its 401, 403 and 400, pending transfers, linked wallets. `test/routes.anvil.integration.test.ts` calls the session routes with the session of the recipient of a transfer in the scenario and checks, on data written by the real indexer, the pending transfer, the `SHARES_RECEIVED` notification and the shares with unknown cost.

## 10. Links and declared prices (step 12)

Shapes decided with the user on 2026-12-10, before the code. The routes are those of §7; here are typed data, bodies, responses and rules.

**Typed data** (`packages/sdk/src/encoders/userData.ts`). Domain `{ name: "OnChain Asset Manager", version: "1" }`, without `verifyingContract`: no contract verifies them. `LinkWallets { address walletA; address walletB; uint256 deadline }` has the domain **without `chainId`** (a link applies on all chains); `buildLinkWalletsTypedData` sorts the pair by lowercase address, so the two wallets sign the same message and the body can give them in any order. `DeclareTransferCost { address index; bytes32 txHash; address recipient; uint256 pricePerShareUsd }` has the domain with `chainId`.

**EOA only** (decided with the user on 2026-12-10). The signatures of these typed data are verified with viem's `verifyTypedData`, the utility: ECDSA recovery, without RPC. A link applies on all chains, while an ERC-1271 signature is verified on a single chain, and a smart wallet at the same address can have different owners on different chains: the `db.md` rule "one key controls the same address on every chain" holds only for EOAs. The `eoaSignatureIn` schema accepts only 65 bytes, so an ERC-1271 or ERC-6492 signature answers 400 `VALIDATION_FAILED`. A smart wallet can't be linked today. (SIWE sessions accept smart wallets and apply on all chains even though they're verified on one: it's the same limitation, accepted for login.)

**`linkWallets`** (`POST /v1/wallet-links`, access F, global). Body `{ wallets: [{ address, signature }, { address, signature }], deadline }`, with `deadline` in unix seconds as a string. No session and no `Origin` check: the two signatures are the proof. `deadline` must be in the future and at most one hour ahead of the server clock (`MAX_LINK_DEADLINE_SECONDS`), otherwise 400 `INVALID_SIGNATURE`: the link doesn't belong to a chain, so the time is the server's. The one-hour limit narrows the known case: after an unlink, the same pair of signatures relinks the two wallets until it expires. Two wallets without a group create one; one already in a group brings the other into it; two different groups merge into the older one (lowest id), which keeps each wallet's `linkedAt`; two wallets already together only update the signature, without lock or recomputation (since 2026-12-12, security review MEDIA-1: the same body can be resent until `deadline`, and every copy took the lock of all chains and recomputed the group while the indexer waited). The check reads the two `WalletLink`s outside the transaction; if a parallel unlink separates them (the signature write conditioned on `groupId` doesn't find the row, or the group read again at the end no longer contains them), the request goes down the path with the lock, which links them again. Same or zero address: 400 `VALIDATION_FAILED`. Response: `LinkedWallets` of the resulting group.

**`unlinkWallet`** (`DELETE /v1/me/wallets/{address}`, S, global). `address` is the session wallet or another one in its group, otherwise 403 `NOT_IN_GROUP`. A group left with a single wallet is deleted: a wallet on its own is its own group (`db.md`), and a `WalletLink` row with a `linkedAt` would say the opposite. A wallet without links changes nothing and answers 200. Response: the session's `LinkedWallets` after the change.

**`declareTransferCost`** (`POST /v1/{chainId}/me/transfer-costs`, S). Body `{ index, txHash, recipient, pricePerShareUsd, signature? }`, with `pricePerShareUsd` in USD with 18 decimals per whole share, string, 0 for a gift, at most uint256. `recipient` must be in the session's group (403 `NOT_IN_GROUP`). The transfer must come from another person: a `ShareTransfer` of the tx, of the Index and to `recipient`, not from `0x0`, not to oneself, with `TransferCost.selfTransfer = false`; otherwise 404 `TRANSFER_NOT_FOUND`, even for a self-transfer (decided with the user, the §7 catalog stays as it is). Upsert on `(chainId, txHash, index, recipient)`: a new declaration replaces the old one, signature included, because a signature of the old price doesn't match the new one. A `signature`, when present, must be by `recipient` on the typed data with the path's `chainId` (400 `INVALID_SIGNATURE`). Response `DeclaredTransferCost`: `index`, `txHash`, `recipient`, `pricePerShareUsd`, `signed`, `declaredAt` (first declaration), `updatedAt`.

**Recomputation and lock.** Every write is a transaction: lock, change, `recomputeCostsOfUsers` from `@oam/db` (the indexer's function). A link or an unlink recomputes the groups before and after the change in every (chain, Index) where one of their wallets has a `Position`; a declaration only the recipient's group in that Index. The Index metrics don't change. The lock is `lockPersonalCosts` from `@oam/db` (`db.md`, "Position cost", "Concurrency"): a transaction advisory lock per chain. The indexer takes it as the first statement of the transaction of every block and every rollback; the API takes the one of the path's chain for a declaration, those of all `supportedChainIds` in ascending order for a link. Without it, the indexer could read the groups, wait for a row the API was writing and then overwrite the API's result with costs computed on the old groups. A write waits at most until the end of the current block's transaction; the API's transaction limit is 30 s (`WRITE_TX_TIMEOUT_MS`) for links and unlinks, which can recompute many Indexes. Signatures are checked before opening the transaction: a rejected request holds no lock.

**Tests.** `test/walletLinks.integration.test.ts` on rows written through Prisma, with real signatures from local accounts: link in both orders and cost that moves with the transfer, merge of two groups, signatures that are wrong, expired, too far ahead, from the same wallet or from a smart wallet (nothing written), unlink with deletion of the group and unknown cost given back, group of three, `NOT_IN_GROUP`, 401 and `Origin`, declaration with recomputation of the recipient only, replacement and signature removed, signature by someone else, for another price or another chain, declaration from another wallet of the group, self-transfer and nonexistent transfer 404, and a write that waits for the lock held by another transaction. `test/routes.anvil.integration.test.ts` runs, on the real indexer's data, a declaration, a link signed with the keys of the two buyers (`signTypedData` from `prepareMint`) and an unlink, checking cost, pending transfers and group visibility.

## 11. MultiSig signatures (step 13)

Rules decided with the user on 2026-12-12, before the code. The routes are those of §7.

**Who can call them.** Anyone: no session, no IP filter, no `Origin` check (without a cookie there's no CSRF, as for `linkWallets`). The reads are public like the rest of the chain: a confirmation signature isn't secret, its whole purpose is to be collected by anyone and sent to `confirmTransactionWithSig`, and the contract verifies it again. The write's filter is the signature: without an owner's key nobody can produce one that passes. Owners are EOAs only (decided with the user on 2026-12-12), so the signature is verified with ECDSA recovery, without ERC-1271.

**`submitMultisigSignature`** (`POST /v1/{chainId}/multisig/transactions/{txId}/signatures`, F). Body `{ signer, signature }`. Checks in this order, the ones that cost nothing first and the chain last:
1. schema: `signer` an address, `signature` of 65 bytes (`eoaSignatureIn`);
2. signature form: the SDK's `normalizeConfirmSignature` maps `v` 0/1 to 27/28 and rejects a high `s`, like the contract's `ECDSA.recover` (400 `INVALID_SIGNATURE`); the normalized signature is stored, ready for the contract;
3. on the DB: the proposal exists (404 `MULTISIG_TX_NOT_FOUND`) and isn't executed (409 `MULTISIG_TX_EXECUTED`), `signer` is an owner (400 `INVALID_SIGNATURE`: the catalog has no code for "not an owner" and a non-owner's signature isn't valid for the contract), `signer` has no active confirmation (409 `ALREADY_CONFIRMED`);
4. on chain, only at this point: `getConfirmNonce(txId, signer)` and `getConfirmDigest(txId, signer)` over RPC (503 `RPC_UNAVAILABLE` without RPC or if it doesn't answer), and the signature must recover `signer` on that digest (400 `INVALID_SIGNATURE`). The digest is the contract's, so domain, proposal content and nonce aren't rebuilt by hand.

**Block of the reads.** The two reads are done at block `indexedBlock` (the indexer's checkpoint), not at `latest`: that way nonce, confirmations and execution are the ones the DB has already seen, and the signature state stays consistent with the indexer. With a read at `latest`, an owner who revokes the confirmation and signs right after, before the indexer sees the revocation, would have the signature stored as `VALID` and then set to `INVALIDATED` by the `ConfirmationRevoked` that arrives later (the indexer invalidates the owner's `VALID` signatures without looking at the nonce, `db.md`). The cost: in those few blocks the signature with the new nonce answers 400 `INVALID_SIGNATURE`, with a `detail` that says to retry once the indexer has seen the revocation.

**Write and lock.** The write is a transaction that takes the chain lock shared with the indexer (`lockPersonalCosts` from `@oam/db`, taken by the indexer as the first statement of the block): the indexer can't write half a block. Under the lock the checkpoint is read again. If it has moved forward from the block read, the proposal's events that arrived in the meantime are checked in `RawEvent`: a `TransactionExecuted` answers 409 `MULTISIG_TX_EXECUTED`; a now active confirmation by `signer` 409 `ALREADY_CONFIRMED`; a revocation by `signer` 400 `INVALID_SIGNATURE` (the nonce changed: it has to be signed again). If it went back (a reorg below the block read), 503 `RPC_UNAVAILABLE`, to be retried. Then an upsert on `(chainId, wallet, txId, signer)`: a new signature replaces the old one, with `nonce`, `digest`, `status = VALID` and `usedTxHash` null. In the same transaction the `MULTISIG_TO_SIGN` of `signer` for that proposal goes to `read = true` with `readAt` (`db.md`, "Closing the MultiSig notifications"). The RPC calls stay outside the transaction: the indexer never waits for the API's RPC.

**RPC reads per block** (2026-12-12, fourth security review, point 3). `getConfirmNonce`/`getConfirmDigest` of `submitMultisigSignature` and the MultiSig balance of the reads (`getMultisigInfo`, `fundable` of the lists) go through an in-memory cache (`src/services/blockReadCache.ts`) keyed by chain, number and hash of the checkpoint block, plus the read's key. When the checkpoint changes, the chain's cache is emptied; at most 1,000 reads per block. A request with a real owner and a fake signature costs two RPC reads only the first time per block, and a hundred GETs of `/multisig` on the same block cost one. Only successful reads are kept. A contract revert on one of these reads (the DB's proposal doesn't exist on chain at that block) isn't an RPC outage: it answers 500 `INTERNAL_ERROR` with the cause in the log, because it means DB and chain disagree; a transport error, or an RPC that no longer has the state of that block, stays 503 `RPC_UNAVAILABLE`.

**Rate limit.** `rateLimit: "multisigSignature"`, 10 per minute per client (`RATE_LIMIT_MULTISIG_SIGNATURE`), counted by the builder before the handler (§8). A request with a real owner and a fake signature passes the DB checks and costs the RPC reads: the limit keeps them in check.

**Response** of `submitMultisigSignature`: the stored signature, `{ signer, signature, nonce, digest, submittedAt, updatedAt }` (schema `MultisigSignature`). **`getMultisigSignatures`**: the proposal's `VALID` signatures, sorted by `signer`, same schema; 404 `MULTISIG_TX_NOT_FOUND` for a proposal that doesn't exist. Whoever uses them verifies them again (digest and nonce) before sending them. **`getPendingMultisigSignatures`** (`GET /v1/{chainId}/multisig/owners/{owner}/pending`): the unexecuted proposals that `owner` has neither confirmed (active confirmation) nor signed (`VALID` signature), `txId` descending, with the schema of `getMultisigTransactions` (decoded calldata to show before signing); an address that isn't an owner gets an empty list.

**Tests.** `test/multisigSignatures.anvil.integration.test.ts`, against anvil with the real owners of the deploy (`multiSigDriver` from `@oam/test-utils`, signatures built with the SDK) and the indexer's rows written through Prisma, with the checkpoint set where each case needs it: valid signature stored, listed, removed from the signer's pending proposals, notification closed with `readAt`, and accepted by the contract with `confirmTransactionWithSig`; `v` 0/1 stored as 27/28 and high `s` rejected; nonexistent or executed proposal, non-owner and already confirmed owner rejected by an app without RPC (so before the chain), a valid owner without RPC 503; signature by another owner and signature made before a revocation rejected, the new one accepted; owner the indexer still sees as confirmed rejected until it sees the revocation; signature with the nonce of a revocation past the checkpoint rejected with the invitation to retry; replacement of a signature no longer `VALID`; since 2026-12-12 nonce, digest and balance read once per checkpoint block (RPC client that counts the reads) and a contract revert that answers 500. `test/rateLimit.integration.test.ts` covers the per-client limit on a chain path, and the /48 counters of the per-route limits. Not covered by a test: the recheck under the lock of the events indexed between the RPC read and the write (`checkIndexedMeanwhile`), which would require making the indexer advance between two statements of the same request.

## 12. Real-time updates (step 15)

Rules decided with the user on 2026-12-12, before the code. The route and the four events are those of §7 ("SSE events"); no new event.

**From the indexer to the API.** The indexer runs `pg_notify('oam_block', …)` as the last statement of every block's transaction, with `{"chainId":31337,"blockNumber":"123"}` (`notifyBlockIndexed` from `@oam/db`, `db.md` "Block notice"). Postgres delivers the notice only at commit and discards it on a rollback: a cancelled block notifies nobody. A reorg rollback sends no notices; afterwards, the reprocessed blocks send their `block`, and the front-end reads again (no `reorg` event: decided with the user, the contract stays as it is).

**One `LISTEN` connection per instance** (`src/updates/listener.ts`), with the `pg` client outside Prisma's pool, which can't do `LISTEN`. If it drops (Postgres restarted, network), the API closes all open streams, so the browsers reconnect and read the state again, and it reopens the `LISTEN` with a pause of 1 s that doubles up to 30 s. Until it's open, a new stream request answers 503 `DB_UNAVAILABLE`.

**What changes in a block** (`src/updates/hub.ts`). A chain's notices are processed one at a time; those that arrive while one is in progress merge into a block range (in a backfill the indexer writes thousands per second). For a range `(from, to]` there's a single read:
- `block`: `{ chainId, blockNumber }` with `a`, to every stream of the chain;
- `index`: `{ chainId, index, blockNumber }` for every Index with `Index.updatedBlock` or a `NavSnapshot` row (a price move changes the NAV without Index events) in the range, to every stream;
- `position`: `{ chainId, index, address, blockNumber }` for every `Position` with `updatedBlock` in the range, only to streams with a session whose group `address` belongs to;
- `notification`: `{ chainId, type, dedupKey, recipient, blockNumber }` for every `Notification` with `blockNumber` in the range, with the same rule on the recipient.

The `position` and `notification` reads filter in SQL on the wallets of the open sessions' groups, read beforehand: without valid sessions they aren't read (since 2026-12-12, point 6 of the fourth review; before, all the chain's rows in the range were read and filtered afterwards).

Without open streams the range is discarded without reading anything. A notice with a block not past the last processed one (blocks reprocessed after a reorg) is processed on its own.

**Session read again at every block.** For personal events, at every range the streams' sessions (valid, not revoked, not expired) and their wallets' groups are read again in one query, as the personal routes do on every request (§9). After a logout, an unlink or expiry, personal events stop from the next block; the stream stays open with the public ones.

**Limits.** The rate limit of §8 counts the opening as a request. On top of that each instance keeps the open streams in memory: at most `SSE_MAX_PER_CLIENT` per client (5, with the `clientKey` key), 5 times as many for an IPv6 /48 network (25, `NETWORK_ROUTE_FACTOR`) and `SSE_MAX_CONNECTIONS` in total (1000); over that, 429 `RATE_LIMITED` with `Retry-After: 30`. The count is per instance: behind the Phase 10 load balancer a client can have up to 5 per instance. Since 2026-12-12 (fourth review, points 1 and 2):
- **maximum duration** of a stream, one hour (`STREAM_MAX_AGE_MS`): then the API closes it and the browser reconnects on its own after `retry`, going through the rate limit again. Holding an instance's slots is no longer free;
- **client that doesn't read**: after every write, if the response has more than 64 KiB waiting to go out (`res.writableLength`, `MAX_PENDING_BYTES`) the stream is closed. A browser that reads never gets there; one that doesn't read no longer grows the instance's memory.

**Stream shape.** `Content-Type: text/event-stream`, `Cache-Control: no-store, no-transform`, `X-Accel-Buffering: no`. It opens with `retry: 5000` (pause suggested to the browser before reconnecting) and a comment. Every event has `event:` and JSON `data:`; no `id:`, because lost events aren't resent: on reconnection the front-end reads the state again with the normal routes. Every 20 s (`HEARTBEAT_MS`) a `: ping` comment, against proxies that close idle connections. CORS like the rest (only `FRONTEND_ORIGIN`, the front-end opens `EventSource` with `withCredentials` for the cookie). No `Origin` check: it's a GET that changes nothing. Outside the OpenAPI schema, like the probes: it isn't JSON.

**Code.** `src/updates/hub.ts` (`UpdatesHub`: open streams, limits, block ranges, reading of changes and sessions), `src/updates/listener.ts` (`startBlockListener`: `pg` client, `LISTEN`, reconnection), `src/updates/route.ts` (`updatesRouter`, mounted in `createApp` under `/v1/:chainId` before the chain's JSON routes, with the builder's `checkChainId`). `index.ts` creates the hub and the listener; on stop it closes the listener and the streams before `server.close()`. `createApp` receives the hub in `deps.updates`; without it, the route answers 503.

**Tests.** `test/updates.integration.test.ts` on the test DB with the real `LISTEN` and notices sent with `notifyBlockIndexed`: headers, CORS, `retry` and heartbeat; `block` and `index` (also from a price `NavSnapshot`); `position` and `notification` only to the group's session, and no longer after a logout or an unlink; close notices merged and block rewritten after a reorg; per-client and per-instance limits (429), chain without deploy (404); lost `LISTEN` that closes the streams and rejects new ones with 503; since 2026-12-12 the /48 cap, maximum duration and cutting off an HTTP client that never reads the socket. `test/updates.anvil.integration.test.ts`: real mint, real indexer as a child process, and a client with the buyer's session that receives the mint block, the Index and the position, while one without a session doesn't receive the position. The test client is `test/helpers/sse.ts`.

