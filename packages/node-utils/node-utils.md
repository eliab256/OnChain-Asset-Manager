# `@oam/node-utils`

Node code shared by the off-chain services: indexer, API and, from Phase 7, keeper. Born on 2026-12-06 (step 1 of the API) by moving here the indexer's logger and secrets, so there aren't three copies of them.

| File | What it holds |
|---|---|
| `logger.ts` | logs as JSON lines (`bigint` as strings), `errorMessage`, `errorFields` with the stack, `logger.redact` |
| `secrets.ts` | `maskUrl`, `urlSecrets`, `redact`: the rules are in `apps/indexer/indexer.md` §2, "Secrets in URLs" |
| `env.ts` | variable readers (`readUrl`, `readUrlList`, `readPositiveInt`, `readBoolean`, `isSet`) and `ConfigError(service, problems)`. Every reader adds its problem to a list instead of throwing, so each service's `loadConfig` lists them all at once |
| `testDatabase.ts` | `assertTestDatabaseUrl`: the integration tests' DB must end in `_test` and must not be `DATABASE_URL`. One rule for every package, because the tests empty the tables |
| `serviceProcess.ts` | `startServiceProcess`: a service as a child process for the tests (logger lines read as JSON, `waitFor`, `stop` with a signal, `exitCode` for a failed start). Only tests import it |

Rules:

- no viem, Prisma, Express or protocol packages: if a function needs them, it belongs in the service;
- the logger keeps the registered secrets in a module variable. That's fine because each process has a single `@oam/node-utils` module; a service registers them at startup, before writing any line;
- unit tests next to the sources, `npm test --workspace @oam/node-utils`.
