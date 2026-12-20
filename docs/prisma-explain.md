# Prisma schema: what I did and why

Date: 2026-11-03. References: the project roadmap (Phases 4-8; Phase 3 was dropped on 2026-11-14), `apis.md`, `eventResume.md`, `contracts/src/events/*.sol`.

The result is in `packages/db/`. The event → table map and the reorg rules are in `packages/db/db.md`; this file has the reasoning.

---

## 1. What was wrong with the old schema

The schema was `apps/indexer/prisma/schema.prisma`, generated automatically from every ABI in `out/` by the script `generatePrismaModels.ts` (deleted on 2026-10-28). I found five problems.

**It didn't compile.** `prisma validate` failed with P1012. The 10 `log*` models of forge-std had a field without a name (the anonymous arguments of the `log(string)` event became a line with only the type). Five Uniswap V4 models (`Donate`, `Initialize`, `ModifyLiquidity`, `ProtocolFeeUpdated`, `Swap`) had `id` twice: Prisma's autoincrement one and the event's `PoolId`, which is also called `id`.

**Half the models weren't from the protocol.** Events from forge-std, Uniswap V4, ERC-6909 (`OperatorSet`), `EIP712DomainChanged`, Chainlink's `NewRound` and two events of the mocks (`RateSet`, `SwapExecuted`). The script took everything it found in `out/`, tests and libraries included.

**The protocol's events were the ones from before Phase 0.** Examples: `SharesMinted` without `feeAmount`, `IndexCreated` without weights and fee, `IndexRebalanced` with a `rebalanceTimestamp` that no longer exists. Seven models (`RouterAddressSet`, `FeesCollectionFailed`, `IndexRebalanceFailed`, `WeightUpdateFailed`…) described events removed when the IndexManager moved to `IndexActionTriggered` / `IndexActionFailed`. Those two events were missing instead, along with `WeightsUpdateCancelled`, `WeightsUpdateRebalanceSkipped`, the whole PriceFeedManager, the Timelock, `Upgraded`, `MultiSigInitialized` and `Deposit`.

**The structure couldn't meet the requirements of Phase 4:**
- no `chainId`, but the DB serves two chains (31337 and 31338). The unique key was `(txHash, logIndex)`. On plain anvil, after a restart, the same deploys produce the same hashes, so two different runs would have collided;
- no address of the emitting contract. A `Transfer` couldn't be attributed to any Index, and a `RoleGranted` didn't say whether it came from the IndexManager or the Timelock;
- no `blockHash`, so reorgs couldn't be detected;
- amounts as `String`: no `SUM` in SQL for volumes, fees or TVL;
- checkpoint, raw log, domain tables, notifications, MultiSig signatures, prices and keeper attempts were all missing.

**It was in the wrong place.** The roadmap puts the schema in `packages/db`, because the API and the keeper read it too.

It had to be rewritten from scratch; fixing it wasn't enough. Before touching anything I asked you three choices (structure, scope, location); the answers are in points 2, 3 and 4.

---

## 2. Structure: raw log + domain tables

You picked the roadmap's proposal (Phase 4, point 1).

`RawEvent` records every decoded event as it is: coordinates, contract, name, arguments as JSON. The domain tables (`Index`, `Trade`, `Position`, `Rebalance`…) hold the data already in the shape the API needs.

Why two levels:
- **the API reads ready tables.** `getUserPositions` becomes a `SELECT` on `Position`, with no sums over thousands of `Transfer` rows at every request;
- **events without a domain use aren't lost.** `Deposit`, `Initialized`, `OwnershipTransferred` and `RoleAdminChanged` live only in `RawEvent`. If they're needed one day, they're already there;
- **replay costs less.** If a handler's logic changes, the domain tables can be rebuilt from `RawEvent` without reading the chain again with `getLogs`;
- **histories for free.** `getRoleHistory`, `getPriceFeedHistory` and `getIndexActionsLog` are filters on `RawEvent` (there are indexes on `(chainId, address, eventName)`).

The alternative, one typed table per event (about 30), gave more direct queries on events but doubled the tables without giving anything to the API, which works on the domain.

---

## 3. Scope: all of Phases 4-8

You chose to cover every API in `apis.md` right away. That way every handler is written knowing where its data goes, and each phase doesn't need a new migration. The tables Phase 4 doesn't use stay empty until their code arrives.

I checked every API in `apis.md` against the schema:

| Group | API | Tables |
|---|---|---|
| Index | `listIndexes`, `getIndex`, `getIndexComposition` | `Index`, `Token`, `WeightProposal` |
| | `getIndexNavHistory`, `getIndexStats` | `NavSnapshot`, `Trade`, `Index.holderCount` |
| | `getIndexWeightsHistory`, `getPendingWeightProposal` | `Index.initialWeight*`, `WeightProposal` |
| | `getIndexRebalances` | `Rebalance` |
| | `getIndexTrades`, `getIndexFeesHistory` | `Trade`, `FeeCollection` |
| | `getAssetPriceHistory` | `PricePoint` |
| | `getIndexHolders` | `Position` (balance > 0) |
| User | `getUserBalances`, `getUserPositions` | `Position`, `PositionCost`, `WalletLink`, `NavSnapshot` |
| | `getUserTrades`, `getUserTransfers`, `getUserAllowances` | `Trade`, `ShareTransfer`, `Allowance` |
| | `getUserNotifications`, `markNotificationsRead`, `subscribeUpdates` | `Notification`, `Checkpoint` |
| | `linkWallets`, `unlinkWallet`, `getLinkedWallets` | `WalletGroup`, `WalletLink` |
| | `declareTransferCost`, `getPendingTransferCosts` | `TransferCostDeclaration`, `TransferCost`, `ShareTransfer` |
| | `getSiweNonce`, `verifySiwe`, `logout`, `logoutAll`, `getSession` | `SiweNonce`, `Session` |
| Governance | `getRoles`, `getRoleHistory` | `RoleMember`, `RawEvent` |
| | `getMultisigInfo`, `getMultisigTransactions`, `getMultisigTransaction` | `MultisigWallet`, `MultisigTransaction`, `MultisigConfirmation`, `MultisigSignature` |
| | `submitMultisigSignature`, `getMultisigSignatures`, `getPendingMultisigSignatures` | `MultisigSignature` |
| | `getTimelockOperations`, `getUpgradeHistory` | `TimelockOperation`, `TimelockCall`, `TimelockConfig`, `ProxyUpgrade` |
| | `getPriceFeeds`, `getPriceFeedProposals`, `getPriceFeedHistory` | `PriceFeed`, `PriceFeedProposal`, `RawEvent` |
| | `getIndexActionsLog` | `IndexActionLog` |
| | `getProtocolContracts` | `Contract` (plus `deployments/`) |
| Keeper | `getIndexesToRebalance` | `Index`, `NavSnapshot` (prices) |
| | `getExecutableWeightUpdates`, `getCollectableFees` | `WeightProposal`, `Index.accruedFees` |
| | `getFailedActions` | `IndexActionLog`, `Rebalance` |
| | `getStalePriceFeeds` | `PriceFeed.lastUpdatedAt` + `maxDelay` |
| | `getIndexerStatus` | `Checkpoint`, `IndexerStatus`, `IndexerError` |
| | `getKeeperAttempts` | `KeeperAttempt`, `IndexActionLog` |

One table doesn't come from `apis.md`: `Block` (needed for reorgs). `KeeperAttempt` was the second one until 2026-11-14, when `getKeeperAttempts` arrived.

---

## 4. Location: `packages/db`

You chose to move it right away. Indexer, API and keeper are separate processes (roadmap §1) but read the same tables. With the schema inside `apps/indexer`, the API would have had to import from an app, or keep a second copy of the schema. Now there's a single package, `@oam/db`, and every service declares it as a dependency (`"@oam/db": "*"`), as `@oam/abi` and `@oam/sdk` already do.

---

## 5. The conventions, one by one

**Lowercase addresses.** viem returns checksummed addresses (mixed upper and lower case). If the indexer saves one checksummed and the API looks for the same one in lowercase, Postgres doesn't find it. One form, decided once: the indexer calls `.toLowerCase()` before writing, the API before searching.

**`Decimal(78, 0)` for amounts.** The maximum `uint256` has 78 digits (checked in Postgres with 2^256 − 1). So every on-chain value fits without loss, and `SUM`, comparisons and sorting work in SQL. Postgres `BigInt` goes up to 2^63, which isn't enough; `String` can't be summed. Values stay in on-chain units (no division by 10^6 or 10^18): the UI does the conversion, as the SDK already does.

**`Int` for weights, fees and `maxDelay`.** Weights go up to 1,000,000, the fee is in millionths, `maxDelay` is a `uint32`. `Decimal` would just be awkward there.

**Coordinates on every event row and the key `(chainId, txHash, logIndex)`.** It's the key the roadmap suggests (Phase 4, point 1). The indexer upserts on this key, so processing the same block twice duplicates nothing (Phase 4, point 4). I tried it in Postgres: two identical inserts on 31337 give one row, the same event on 31338 gives another.

**`chainId` inside every natural key.** An Index is `(chainId, address)`, not just `address`. Anvil and the fork can end up in the same DB, and anvil reuses the same addresses at every deploy from scratch.

**MultiSig signatures have a different key.** `MultisigSignature` is unique on `(chainId, wallet, txId, signer)`: that's the rule in `apis.md` ("one signature per pair, a new one replaces the old one"). They have no block coordinates because they don't come from the chain.

**Notifications have a `dedupKey`.** I wanted the unique key on the event's coordinates, but the "stale oracle" notification has no event at all (eventResume, Part C). In Postgres two `NULL`s in a unique column don't collide, so idempotency broke exactly on those. With `dedupKey` (`"<txHash>:<logIndex>"` or `"stale:<feed>:<lastUpdatedAt>"`) the key `(chainId, recipient, type, dedupKey)` works for every case.

**Enums instead of strings.** `IndexAction` follows the order of `contracts/src/types.sol` (the event carries the number, the indexer translates it by position). For states (`PENDING`, `EXECUTED`…) enums block a misspelled value, which a string would let through silently.

**Relations only where they're needed.** The Index's child tables (`Trade`, `Position`, `Rebalance`…) have a foreign key to `Index` with `onDelete: Cascade`. If a reorg deletes an `IndexCreated`, everything that depended on that Index goes with it. The same for the children of `MultisigWallet` and `TimelockOperation`. Elsewhere relations would only have complicated the order of the inserts.

---

## 6. The tables, with the reason for each

### Infrastructure

- **`Block`**: hash and parent hash of every processed block. The roadmap (Phase 4, point 5) detects reorgs by comparing the parent hash of the new block with the saved hash. The `blockHash` inside events isn't enough: a block with no events has to be compared too.
- **`Checkpoint`**: last processed block, one row per chain. The indexer restarts from here after a restart.
- **`RawEvent`**: the raw log of point 2.
- **`Contract`**: the list of sources to listen to. It's the hand-written version of The Graph's "templates" (Phase 4, point 3): at startup it's filled from `deployments/<chainId>.json`, then every `IndexCreated` adds an Index. Chainlink feeds aren't there: the indexer doesn't listen to their events, it reads the proxies at every block (see `PricePoint`). Until 2026-11-12 the aggregators were there too (`PRICE_FEED_AGGREGATOR`, `parentAddress`, `active`); they were removed when prices moved to the read per block.
- **`IndexerError`**: the "recent errors" of `getIndexerStatus` and the metrics of Phase 4, point 7. Since 2026-11-29 (migration `indexer_error_kind_and_status`) it has `kind`, the error type, as a column: before, it was the first word of `context`, and counting errors by type meant splitting a string. It's a string and not a Prisma enum, because a new error type is born with the code and shouldn't require a migration every time; TypeScript checks the values.
- **`IndexerStatus`** (2026-11-29): chain head, lag and speed of the indexer, one row per chain written by the metrics reporter. `getIndexerStatus` has to show the lag behind the head, and the API doesn't make RPC calls for data that can live in the DB (roadmap, Phase 5, point 1). It's a separate table rather than columns of `Checkpoint`, because `Checkpoint` takes part in the replay comparison and the head, read on a timer, doesn't.
- **`RateLimitCounter`** (2026-12-06, migration `api_rate_limit`): the API's rate limit, one counter per key and one-minute window, shared by every API instance through the DB rather than kept in memory. It isn't chain state: no reorg touches it and the replay dump leaves it out. Details in `packages/db/db.md`.

### Index and users

- **`Token`**: symbol and decimals of the assets. No event carries them, so the indexer reads them once over RPC the first time they appear. The UI needs them to show 8 decimals for WBTC and 18 for WETH (roadmap, Phase 6).
- **`Index`**: the current state of every registered Index. Name and symbol of the shares, initial and current weights, reserves, supply, accrued fees, number of holders. `name` and `symbol` (since 2026-11-14) aren't in `IndexCreated`: the indexer reads them over RPC once, as for `Token`, so the API doesn't have to rebuild them from the assets' symbols. Reserves come from mint, burn and rebalance (eventResume, `getIndexComposition`), not from `balanceOf`, consistent with the contract, which uses `s_asset*Reserve`.
- **`Trade`**: seed, mint and redeem in one table with `kind`, because `getUserTrades` and `getIndexTrades` show them together. The fields that don't apply to all of them (USDC and fee don't exist in the seed, USD values exist only in the seed) are optional.
- **`ShareTransfer`**: every `Transfer` of shares. It's the only complete source of the balance (eventResume, B.2): it also covers transfers between users, which `SharesMinted` and `SharesBurned` don't see.
- **`Position`**: one row per (Index, user). The balance comes only from `ShareTransfer`; USDC paid in, taken out and fees paid come from `Trade`. The two sources stay separate, otherwise mint and burn are counted twice (eventResume, B.2 warns about it).
- **`Allowance`**: last value per (owner, spender) from `Approval`, for `getUserAllowances` and for the front-end's "open allowances" warning. In OZ v5 `transferFrom` lowers the allowance without emitting `Approval`, and the spender can't be derived from the `Transfer` (it's usually a contract, while the user signs the tx). So for every `Transfer` with `from ≠ 0`, if `from` has rows in `Allowance` with a value above zero and not unlimited, the indexer reads `allowance(from, spender)` again over RPC at that block number for each of those spenders and saves the value it reads, with the transfer's `updatedBlock` and `updatedTx` (rule fixed on 2026-11-11; before, the tx sender was used as the spender, which is wrong with contract spenders).
- **`Rebalance`**: one table for four different events (`IndexRebalanced`, `WeightsUpdateRebalanceFailed`, `WeightsUpdateRebalanceSkipped`, `IndexActionFailed` with `REBALANCE`). `getIndexRebalances` wants exactly the single list "succeeded, skipped, failed". `origin` tells a direct rebalance from one after a weights change, `outcome` the result. A direct rebalance that reverts with `Index__RebalanceNotNeeded` is saved as `SKIPPED`, not `FAILED`: it's the same case that inside `executeWeightUpdate` becomes `WeightsUpdateRebalanceSkipped`, and counting it as a failure would fill `getFailedActions` at every keeper batch (rules in `packages/db/db.md`).
- **`WeightProposal`**: one row per proposal, opened by `WeightsUpdateProposed` and closed by `WeightsUpdated` or `WeightsUpdateCancelled`. `expiresAt` = `executableAt` + 3 days: the window is a constant of the contract and isn't in the event (eventResume, Part C), so the indexer computes it once. The keeper's `getExecutableWeightUpdates` becomes `status = PENDING AND executableAt <= now <= expiresAt`. Since 2026-11-14 the `EXPIRED` state is in the enum: the indexer writes it when a block's timestamp passes `expiresAt`, with no event. It's saved instead of computed because keeper and UI search by status, and otherwise every query would have to compare dates. An `EXPIRED` row is still the open proposal on chain, and only a `WeightsUpdateCancelled` closes it. `overwritten` says whether the cancellation comes from a new proposal in the same tx. It's a boolean and not a foreign key: the replacing proposal is the one whose `txHash` equals `closedTxHash`.
- **`FeeCollection`**: the collections. Accrued fees are already in `Trade.feeAmount`, the current sum in `Index.accruedFees`.
- **`IndexActionLog`**: `IndexActionTriggered` and `IndexActionFailed` in one table with `success`, filterable by Index, caller and action as `getIndexActionsLog` asks. The caller read here also fills `Rebalance.caller`, `WeightProposal.proposer` and `FeeCollection.caller`: the Index's event doesn't know who called the IndexManager.
- **`NavSnapshot`**: NAV and price per share at the end of the block, one row per Index and per block. Without this table every point of the `getIndexNavHistory` chart would need the reserves, supply and prices of that moment rebuilt. It's written when reserves or supply change (`trigger = EVENT`) and when a new price arrives (`trigger = PRICE`). Prices are normalized to USD with 18 decimals, because Chainlink feeds have different decimals.

### Prices

- **`PriceFeed`**: current feed and `maxDelay` per asset, plus the latest answer. `getStalePriceFeeds` is a comparison between `lastUpdatedAt + maxDelay` and the timestamp of the last processed block.
- **`PriceFeedProposal`**: like `WeightProposal`, with the same 3-day window, the same `EXPIRED` state and the same `overwritten`.
- **`PricePoint`**: the price history, one row per new round read with `latestRoundData()` on the feed's proxy at every block. The protocol's events carry quantities and not prices (`apis.md`, note on prices), so without this table NAV, TVL and PnL can't be computed. `answer` is signed because Chainlink returns an `int256`. `asset` keeps the history continuous even when an asset's feed is replaced. Two times: `updatedAt` is when Chainlink published the round (X axis of the charts), `blockNumber`/`timestamp` when the indexer saw it (NAV and reorgs). The curve is a step function: one point per round, which on mainnet arrives by deviation threshold or heartbeat.

  Why the read per block and not `AnswerUpdated` (decided on 2026-11-12): anvil's `MockV3Aggregator` emits no events and has no `aggregator()`, on the fork nobody transmits, and on mainnet the event comes from the aggregator, which Chainlink swaps under the proxy without an event from the proxy. The read gets exactly what the contract reads, works the same on all three chains and also sees prices changed by the market simulator with `anvil_setStorageAt`. It costs one multicall per block; the mainnet backfill needs an archive RPC.

### Governance

- **`RoleMember`**: the current members of every role, for IndexManager and Timelock (`contract` tells them apart). The history is in `RawEvent`.
- **`MultisigWallet`**: owners and threshold from `MultiSigInitialized`. The contract has no functions to change them, so there's a single row.
- **`MultisigTransaction`**: the proposals, with the counter of on-chain confirmations and the execution state. `txId` is a `uint256`, so `Decimal`.
- **`MultisigConfirmation`**: who confirmed. It needs one row per owner (with `active`) because a revoke followed by a new confirmation has to become active again, and a counter alone doesn't say who's missing.
- **`MultisigSignature`**: the EIP-712 signatures collected by the API (roadmap, Phase 5 point 6). It was the first table written by the API; today the API also writes wallet links, price declarations, sessions, SIWE nonces and the read flag of notifications. The life cycle follows the events: `VALID` on receipt, `USED` when the signer shows up as confirmed and their `getConfirmNonce` went up (the signature was consumed), `INVALIDATED` if they confirmed directly with `confirmTransaction` (the nonce doesn't change, rule in `packages/db/db.md`) or on `ConfirmationRevoked` (the owner's nonce changes and the old signature is no longer valid), `ARCHIVED` after `TransactionExecuted`. `nonce` and `digest` are saved so the signature can be checked again without rebuilding the typed data.
- **`TimelockOperation`** and **`TimelockCall`**: a Timelock operation can be a batch, and `CallScheduled` arrives once per call with the same id. So one operation and N calls. `readyAt` = block timestamp + `delay`, as eventResume says. A cancelled id can be scheduled again: in that case the row is overwritten and the history stays in `RawEvent` (I chose this to keep the key simple). For the same reason, on a reorg `TimelockOperation` is rebuilt from `RawEvent` like a state table: deleting it by `scheduledBlock` would lose the cycle before the new scheduling. `TimelockCall` has no execution field: `execute` and `executeBatch` are atomic, so the calls are executed exactly when the operation is `EXECUTED`. The old `TimelockCall.executed` repeated that and was removed on 2026-11-14 (migration later absorbed into the init on 2026-11-15).
- **`TimelockConfig`**: the current minimum delay, from `MinDelayChange`.
- **`ProxyUpgrade`**: the implementations of the three proxies over time, linked to the Timelock operation through the first following `CallExecuted` in the same tx with `target` equal to the proxy (`getUpgradeHistory`).

### Notifications and keeper

- **`Notification`**: the roadmap (Phase 8, point 1) asks that the indexer write notifications in the same DB transaction in which it saves the event, so a restart neither loses nor duplicates them. The `dedupKey` of point 5 makes the write idempotent. The index `(chainId, recipient, read, createdAt)` serves the unread counter. `recipient` is a wallet and not a group, because a link can be removed: the API groups the rows of linked wallets by `(type, dedupKey)`. On 2026-11-14 `UPGRADE_SCHEDULED` and `PRICE_FEED_PROPOSED` were added: the two timelocks exist to give holders time, and without a warning that time passes with nobody knowing.
- **`KeeperAttempt`**: every keeper attempt, failed ones included, with the raw and decoded revert (Phase 7). `PARTIAL` covers the batches where some Indexes fail and others don't. It's in the DB and not only in the logs because the admin page has to show it (Phase 8: "keeper errors go to the logs and to the admin page"). `getKeeperAttempts` reads it (added on 2026-11-14). The per-Index result of a batch has no columns of its own: it's read from `IndexActionLog` with a join on `txHash`.

---

## 7. Reorg: what gets deleted and what gets recomputed

The tables are of two kinds, and the reorg treats them differently.

**Event tables** (one row per log: `Trade`, `ShareTransfer`, `Rebalance`…; `PricePoint` has one row per round read, with the block of the read). They have `blockNumber`, so after a reorg the rows above the last common block are deleted.

**Current state tables** (`Index`, `Position`, `Allowance`, `RoleMember`, `PriceFeed`…). They're updated in place, so you can't "delete a block" from a balance. After the deletion the indexer recomputes them for the touched entities, starting from the event tables that are left.

**Event tables with a closing** (`WeightProposal`, `PriceFeedProposal`, `MultisigTransaction`; `TimelockOperation` is rebuilt from `RawEvent`, see above). A row opens with one event and closes with another, maybe days later. If the reorg cuts between the two, deleting by `blockNumber` isn't enough: the row stays, but `EXECUTED` or `CANCELLED` for a tx that no longer exists. It's reopened (initial state, closing fields set to null) and the indexer closes it again if the tx comes back. For the two proposal tables the reopened state is `PENDING` or `EXPIRED` depending on `expiresAt` compared with the timestamp of the common block, with `overwritten = false`; an `EXPIRED` row with `expiresAt` not before that timestamp goes back to `PENDING`. A separate table for the closings would have avoided this, but every read would have paid a join for a case that only happens in reorgs.

**MultiSig signatures** are never deleted: they're data the backend received, not chain data. If the reorg removes a confirmation, the signature goes back to `VALID`. The same holds for wallet links and declared prices (section 8).

**`KeeperAttempt`** isn't deleted: attempts with a `txHash` in a cancelled block go back to `PENDING` and the keeper checks the receipt again.

The full sequence is in `packages/db/db.md`, section "Reorg".

---

## 8. Cost of shares received by transfer (decided on 2026-11-11)

The first version of the schema gave zero cost to shares received from another wallet (`Position.hasTransferredIn`), and the sender lost them without `usdcOut`, so their PnL got worse. The user asked for two things: a transfer between wallets of the same person carries its cost with it, and whoever receives shares from another person enters the price by hand from a pop-up. The full idea and the UI behaviour are in `front-end.md`. Introduced on 2026-11-11.

**How we know two wallets belong to the same person.** Neither the chain nor the indexer says so. The user links the wallets once, with an EIP-712 signature from each (`WalletGroup`, `WalletLink`), the same login-free scheme as the MultiSig signatures. Rejected: a declaration for every transfer (to repeat each time, with the sender's signature) and a click by the recipient alone (anyone receiving shares from a stranger could take the stranger's cost). Groups make the link transitive. There's no `chainId`: one key controls the same address on every chain.

**Price not declared yet: unknown cost.** Those shares sit in `PositionCost.unknownCostShares`, stay out of the PnL, and the UI shows the PnL as partial. Zero cost would have inflated the PnL until the user declares.

**Three levels instead of fields in `Position`.** The user wants a declared price to touch only the PnL of whoever enters it, never the Index's metrics. That's why `Position` and `ShareTransfer` stay pure chain data, the users' inputs live in their own tables (`WalletGroup`, `WalletLink`, `TransferCostDeclaration`) and the derived personal metrics in two more (`TransferCost`, `PositionCost`). With fields in the existing tables the separation would have depended on whoever writes the queries; this way an Index query can't read a personal value by mistake. The Index's metrics count wallets: two linked wallets are still two holders.

**Average cost.** It's the simplest method that handles partial transfers: the shares that leave take the same fraction of the cost with them. Shares sent to another person leave at cost, with no realized PnL, so the sender doesn't see a fake loss. The formulas are in `packages/db/db.md`, section "Position cost".

**Declaration without `logIndex` in the key.** `TransferCostDeclaration` is unique on `(chainId, txHash, indexAddress, recipient)`. After a reorg the same tx can end up in another block with a different `logIndex`, because `logIndex` is the log's position in the block. With this key the declaration finds its transfer again. Two transfers to the same recipient in the same tx take the same price per share, and that's acceptable.

**`TransferCost` tied to `ShareTransfer` with a cascade.** It's derived data: if the reorg deletes the transfer, its cost goes too, and it's recomputed when the transfer comes back.


**SIWE sessions (2026-11-11).** With linked wallets and declared prices the backend keeps personal data that isn't on chain, and public reads by address would have exposed it to anyone. Login is SIWE (EIP-4361), consistent with an app without accounts: email and password would have introduced an identity separate from the wallet. `SiweNonce` is a table because deleting the row on first use guarantees single use even with several API processes (the alternative, a cookie signed with the nonce, makes single use harder). `Session` saves only the SHA-256 of the token: a copy of the DB gives no usable sessions, and an unsalted hash is enough because the token is random. There's no foreign key to `WalletLink`: access to the group's data is computed at every request. Logout sets `revokedAt` and the row stays as an access history. With the session, `declareTransferCost` no longer asks for a signature at every pop-up, so `TransferCostDeclaration.signature` became optional; `WalletLink.signature` stays, because the second wallet has to be proven anyway.
---

## 9. Checks done

- `prisma validate` and `prisma format`: valid schema.
- `prisma migrate dev --name init` against the Postgres of `make db`: 30 tables created (plus `_prisma_migrations`). That was the schema of 2026-11-03: today (2026-12-20) there are 39 models, in four migrations (`20261112000000_init`, `20261129192853_indexer_error_kind_and_status`, `20261206172105_api_list_indexes`, `20261206194546_api_rate_limit`).
- In Postgres: the same event inserted twice on 31337 gives a single row, on 31338 a second row; 2^256 − 1 fits in `numeric(78,0)`.
- `npm run typecheck` and `npm run lint` from the root: 0 errors.
- `npm audit` reports 17 vulnerabilities, all in packages that were already there (eslint, vitest, viem/ws, zod), none in Prisma or `pg`.
