# `@oam/test-utils`

Integration test helpers shared by indexer, API and, from Phase 7, keeper. Born on 2026-12-06 (step 3 of the API) by moving here the helpers the indexer had in `apps/indexer/test/helpers/`, when the API's end-to-end test needed the same ones.

| File | What it holds |
|---|---|
| `database.ts` | `testDatabaseUrl(envFile, label)` (with `assertTestDatabaseUrl` of `@oam/node-utils`: a name ending in `_test`, different from `DATABASE_URL`), `migrateTestDatabase(url)` for the global setup, `resetDatabase(prisma)` |
| `hooks.ts` | `useTestDatabase(url)`: one client per file, tables emptied before every test, closed at the end. Subpath `@oam/test-utils/hooks` |
| `anvil.ts` | `ANVIL_CHAIN_ID`, `testRpcUrl(envFile)`, `probeAnvil(url)` to skip the suites without anvil |
| `mint.ts` | `prepareMint(rpcUrl)`: mint, redeem, transfers, price moves and keeper calls on plain anvil, with the mocks refreshed; `signTypedData(who, typedData)` signs EIP-712 typed data with a buyer's key, without transactions (since 2026-12-10, for `LinkWallets` in the API's tests) |
| `multisig.ts` | `multiSigDriver(rpcUrl)`: anvil's MultiSig driven by its owners, with the EIP-712 confirmation signatures |

Rules:

- only tests import it: no file under a service's `src/`. It's a `devDependency`;
- every service binds its `.env` in thin wrappers under `test/helpers/` (`env.ts`, `db.ts`, `anvil.ts`), so the tests import without file paths;
- `database.ts` and the index don't import vitest: the global setup imports them, and vitest can't be loaded there. The hooks live in `hooks.ts`;
- every service uses the same `oam_test`: two integration suites aren't run together;
- what applies to one service only stays in that service (`dump.ts`, `fakeChain.ts`, `rpcServer.ts` of the indexer).
