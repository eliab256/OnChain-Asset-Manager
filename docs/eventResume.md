# Event summary and API → event map

Date: 2026-10-14, on commit `2830722e`. Realigned on 2026-12-12 to commit `f808bdef`: the contract events haven't changed since 2026-11-14 (ABIs frozen since 2026-10-24), Part B follows the routes of `apps/api`. Sources: `contracts/src/events/*.sol`, `contracts/src/*.sol`, OpenZeppelin v5.5.0 in `lib/`.
The APIs mentioned are the ones in `apis.md`; paths, response shape and access are in `apps/api/api.md` §7. What the indexer writes for each event is in `packages/db/db.md`, "Event → table".

Conventions: **indexed** parameters are in bold. Units as in the NatSpec: asset amounts in the token's decimals, USDC with 6 decimals, shares and USD values with 18 decimals, weights with 1,000,000 = 100%.

---

## Part A: events per contract

### A.1 Index (one per deployed Index, address from `IndexCreated`)

| Event | Parameters | When |
|---|---|---|
| `IndexInitialized (Index)` | **depositor**, asset0Amount, asset1Amount, asset0UsdValue, asset1UsdValue, sharesMinted | Only once, at the first deposit (seed). 1 share = 1 USD. |
| `SharesMinted (Index)` | **user**, sharesMinted, asset0Amount, asset1Amount, usdcAmountIn, feeAmount | Purchase of shares with USDC through the Router. `usdcAmountIn` is gross. |
| `SharesBurned (Index)` | **user**, sharesBurned, asset0Amount, asset1Amount, usdcAmountOut, feeAmount | Sale of shares for USDC through the Router. `usdcAmountOut` is net. |
| `IndexRebalanced (Index)` | asset0ReserveBefore, asset1ReserveBefore, asset0ReserveAfter, asset1ReserveAfter | Successful rebalance (direct or after a weight change). |
| `WeightsUpdateProposed (Index)` | oldAsset0Weight, oldAsset1Weight, newAsset0Weight, newAsset1Weight, executableAt | New weight proposal (2-day timelock, 3-day window). |
| `WeightsUpdated (Index)` | asset0Weight, asset1Weight | Proposal executed, emitted before the rebalance attempt. |
| `WeightsUpdateRebalanceFailed (Index)` | reasonData | The rebalance after the weight change reverted with a custom error; the weights stay updated. With a common error (out-of-gas, `Error(string)`, `Panic`) the whole execution reverts and the event isn't there. |
| `WeightsUpdateRebalanceSkipped (Index)` | none | The rebalance after the weight change isn't needed (already within the threshold). |
| `WeightsUpdateCancelled (Index)` | cancelledAsset0Weight, cancelledAsset1Weight | Explicit cancellation, or a new proposal that replaces an executable or expired one. |
| `FeesCollected (Index)` | **feeCollector**, feeAmount | Collection of all the accrued fees (the counter goes back to zero). |
| `Transfer (Index, ERC20)` | **from**, **to**, value | Every share movement: mint (`from = 0`), burn (`to = 0`), transfers between users. |
| `Approval (Index, ERC20)` | **owner**, **spender**, value | `approve` and `permit`. In OZ v5 spending the allowance in `transferFrom` does **not** emit `Approval`. |

### A.2 IndexManager (not upgradeable)

| Event | Parameters | When |
|---|---|---|
| `IndexCreated (IndexManager)` | **indexAddress**, **asset0**, **asset1**, asset0Weight, asset1Weight, feePercentage, assetManager | Deploy of a new Index. It's the starting point for listening to the Index. |
| `IndexActionTriggered (IndexManager)` | **indexAddress**, **caller**, **action** | Successful action on an Index. No state data: that's in the Index event in the same tx. |
| `IndexActionFailed (IndexManager)` | **indexAddress**, **caller**, **action**, reasonData | Failed action without reverting the call to the Manager. Only for `REBALANCE`, `EXECUTE_WEIGHTS`, `COLLECT_FEES`. In single calls only for custom errors; common errors (out-of-gas, `Error(string)`, `Panic`) revert. |
| `RoleGranted (IndexManager, AccessControl)` | **role**, **account**, **sender** | A role granted, in the constructor too. |
| `RoleRevoked (IndexManager, AccessControl)` | **role**, **account**, **sender** | A role revoked or renounced. |
| `RoleAdminChanged (IndexManager, AccessControl)` | **role**, **previousAdminRole**, **newAdminRole** | Change of a role's admin role (unused today, but part of the ABI). |

Values of `IndexAction`: `INITIALIZE` (0), `REBALANCE` (1), `PROPOSE_WEIGHTS` (2), `EXECUTE_WEIGHTS` (3), `CANCEL_WEIGHTS` (4), `COLLECT_FEES` (5).

### A.3 PriceFeedManager (UUPS proxy, owner = IndexManager)

| Event | Parameters | When |
|---|---|---|
| `PriceFeedRegistered (PriceFeedManager)` | **asset**, **feed**, maxDelay | First feed for an asset: a separate tx by the asset manager (`registerPriceFeed`), before `createIndex`, which only checks that the feed exists. |
| `PriceFeedUpdateProposed (PriceFeedManager)` | **asset**, **feed**, maxDelay, executableAt | Replacement proposal (2-day timelock, 3-day window). |
| `PriceFeedUpdated (PriceFeedManager)` | **asset**, **oldFeed**, **newFeed**, maxDelay | Replacement executed. |
| `PriceFeedUpdateCancelled (PriceFeedManager)` | **asset**, **cancelledFeed**, cancelledMaxDelay | Explicit cancellation or replacement of an executable or expired proposal. |
| `OwnershipTransferred (PriceFeedManager, Ownable)` | **previousOwner**, **newOwner** | In `initialize`, to the IndexManager. |
| `Initialized (PriceFeedManager, Initializable)` | version | In `initialize` and in future `reinitializer`s. |
| `Upgraded (PriceFeedManager, ERC1967)` | **implementation** | Proxy creation and every upgrade. |

### A.4 SwapManager (UUPS proxy, owner = IndexManager)

No events of its own, by the user's decision. `registerIndex` and `updateRoute` change the routes without logs.

| Event | Parameters | When |
|---|---|---|
| `OwnershipTransferred (SwapManager, Ownable)` | **previousOwner**, **newOwner** | In `initialize`. |
| `Initialized (SwapManager, Initializable)` | version | In `initialize`. |
| `Upgraded (SwapManager, ERC1967)` | **implementation** | Proxy creation and every upgrade. |

### A.5 Router (UUPS proxy, no owner)

No events of its own: purchases and sales are read from the Index's `SharesMinted`/`SharesBurned`.

| Event | Parameters | When |
|---|---|---|
| `Initialized (Router, Initializable)` | version | In `initialize`. |
| `Upgraded (Router, ERC1967)` | **implementation** | Proxy creation and every upgrade. |

### A.6 MultiSigWallet (2 of 3)

| Event | Parameters | When |
|---|---|---|
| `MultiSigInitialized (MultiSigWallet)` | owners, requiredConfirmations | In the constructor. |
| `Deposit (MultiSigWallet)` | **sender**, value | ETH received with a value greater than zero. |
| `TransactionSubmitted (MultiSigWallet)` | **txId**, **proposer**, **target**, value, data | New transaction proposal. |
| `TransactionConfirmed (MultiSigWallet)` | **txId**, **owner** | Direct confirmation or with an EIP-712 signature. |
| `ConfirmationRevoked (MultiSigWallet)` | **txId**, **owner** | A confirmation revoked. |
| `TransactionExecuted (MultiSigWallet)` | **txId**, **executor** | Successful execution. |

### A.7 TimelockController (OpenZeppelin, sole upgrader of the proxies)

| Event | Parameters | When |
|---|---|---|
| `CallScheduled (TimelockController)` | **id**, **index**, target, value, data, predecessor, delay | Operation scheduled (one per call of the batch). |
| `CallSalt (TimelockController)` | **id**, salt | Scheduling with a non-zero salt. |
| `CallExecuted (TimelockController)` | **id**, **index**, target, value, data | Operation executed. |
| `Cancelled (TimelockController)` | **id** | Operation cancelled (superseded ones too, by hand). |
| `MinDelayChange (TimelockController)` | oldDuration, newDuration | Constructor and `updateDelay`. |
| `RoleGranted` / `RoleRevoked` / `RoleAdminChanged (TimelockController)` | as in A.2 | Proposer, executor, canceller roles. |

### A.8 IndexFactory

No events. The deploy of an Index is read from the IndexManager's `IndexCreated`. An Index created by calling the factory directly isn't registered and must not be indexed.

### A.9 External contracts

| Event | Contract | Use |
|---|---|---|
| none: `latestRoundData()` read at every block | Chainlink feed proxy (the one registered in the PriceFeedManager) | Historical price for NAV, TVL and the stale feed check. Decided on 2026-11-12 in place of the aggregator's `AnswerUpdated`: the anvil mocks emit no events, on the fork nobody transmits, on mainnet the aggregator changes under the proxy. Rule in `packages/db/db.md`, "Prices". |

The `Transfer` of USDC and of the assets isn't needed: the amounts are already in the Index events.

---

## Part B: events needed for each API

General rule: an Index is listened to only after its `IndexCreated`. All the Index events must be filtered by the addresses collected from that event.

### B.1 Index

**`listIndexes`**
- `IndexCreated (IndexManager)`: address, assets, initial weights, fee, asset manager. Share name and symbol aren't in the event: the indexer reads them with `name()` and `symbol()` via RPC at that block.
- `IndexInitialized (Index)` and `IndexActionTriggered (IndexManager)` with `action == INITIALIZE`: "initialized" status (the second one carries the caller too).
- `WeightsUpdated (Index)`: current weights.

**`getIndex`**
- All the events of `listIndexes`.
- Reserves and supply: see `getIndexComposition`.
- Pending proposal: see `getPendingWeightProposal`.

**`getIndexComposition`**
- `IndexInitialized (Index)`: initial reserves.
- `SharesMinted (Index)`: + asset0Amount, + asset1Amount.
- `SharesBurned (Index)`: − asset0Amount, − asset1Amount.
- `IndexRebalanced (Index)`: absolute reserves after the rebalance (checkpoint, also useful to check the sum).
- `IndexCreated` + `WeightsUpdated (Index)`: target weights.
- Prices (A.9) to go from quantities to effective weights.

**`getIndexNavHistory`**
- Reserves as in `getIndexComposition`.
- `Transfer (Index)` with `from = 0` / `to = 0` (or `IndexInitialized` + `SharesMinted` + `SharesBurned`): total supply.
- Reads of `latestRoundData()` (A.9): asset prices over time.
- Implicit price points: `IndexInitialized` (USD values), `SharesMinted`/`SharesBurned` (USDC per share at the time of the trade).

**`getIndexWeightsHistory`**
- `IndexCreated (IndexManager)`: initial weights.
- `WeightsUpdateProposed (Index)`, `WeightsUpdated (Index)`, `WeightsUpdateCancelled (Index)`. A `WeightsUpdateCancelled` followed in the same tx by a `WeightsUpdateProposed` of the same Index is a replacement (`overwritten`).
- `IndexActionTriggered (IndexManager)` with `PROPOSE_WEIGHTS`, `EXECUTE_WEIGHTS`, `CANCEL_WEIGHTS`: who acted.

**`getIndexRebalances`**
- `IndexRebalanced (Index)`.
- `IndexActionTriggered (IndexManager)` with `REBALANCE` or `EXECUTE_WEIGHTS`: origin and caller. The tx is enough to tell the origin of an `IndexRebalanced`: if a `WeightsUpdated` of the same Index comes before the log, it's a rebalance after a weight change, otherwise it's direct.
- `IndexActionFailed (IndexManager)` with `REBALANCE`: failed attempts. If `reasonData` starts with the selector of `Index__RebalanceNotNeeded` the rebalance was skipped, not failed (Index already within the threshold, normal in batches).
- `WeightsUpdateRebalanceFailed (Index)` and `WeightsUpdateRebalanceSkipped (Index)`: outcome of the rebalance after a weight change.

**`getIndexTrades`**
- `SharesMinted (Index)`, `SharesBurned (Index)`.
- `IndexInitialized (Index)`: the seed, if you want to show it as the first trade.

**`getIndexFeesHistory`**
- `SharesMinted (Index).feeAmount`, `SharesBurned (Index).feeAmount`: accrued fees.
- `FeesCollected (Index)`: collections.
- `IndexActionTriggered` / `IndexActionFailed (IndexManager)` with `COLLECT_FEES`: who launched the collection.

**`getIndexStats`**
- TVL: as in `getIndexNavHistory` (last point).
- Volumes: `SharesMinted.usdcAmountIn`, `SharesBurned.usdcAmountOut` over a time window (needs the block timestamp).
- Holders: `Transfer (Index)`.
- Total fees: as in `getIndexFeesHistory`.

**`getIndexHolders`**
- `Transfer (Index)`: balance per address (sum of the inflows minus the outflows, `address(0)` excluded).

**`getPendingWeightProposal`**
- `WeightsUpdateProposed (Index)`: new weights and `executableAt`.
- Closing the proposal: `WeightsUpdated (Index)` or `WeightsUpdateCancelled (Index)`.
- Expiry: `executableAt` + 3 days (constant `WEIGHT_UPDATE_EXECUTION_WINDOW`, not in the event). No event signals it: the indexer moves the row to `EXPIRED` at the first block with a timestamp past the expiry, and the proposal stays open until a `WeightsUpdateCancelled` closes it.

**`getAssetPriceHistory`**
- No events: reads `PricePoint`, written from the reads of `latestRoundData()` (A.9).

### B.2 User

**`getUserBalances`**
- `Transfer (Index)`: it's the only complete source of the balance (it covers mint, burn and transfers between users).
- `SharesMinted`, `SharesBurned`, `IndexInitialized (Index)`: not needed for the balance, which `Transfer` already reflects, but they give the USDC detail of the movements. They must not be added to `Transfer`, otherwise mint and burn are counted twice.

**`getUserPositions`**
- Balance as in `getUserBalances`.
- `SharesMinted (Index)` (usdcAmountIn) and `SharesBurned (Index)` (usdcAmountOut) filtered by `user`: USDC paid in and withdrawn, average cost.
- `IndexInitialized (Index)` filtered by `depositor`: cost of the seed (USD values).
- Current price per share: as in `getIndexNavHistory`.
- Shares received by transfer have no known cost. Decided on 2026-11-11: between wallets linked by the same person the cost moves with the shares; from another person the recipient declares the price, and until they do those shares have unknown cost and stay out of the PnL. Personal metrics only (`PositionCost`, `TransferCost`): the index metrics don't change. Details in `packages/db/db.md` and `prisma-explain.md` §8. The price is declared with `declareTransferCost` (`apps/api/api.md` §10).

**`getUserTrades`**
- `SharesMinted (Index)` and `SharesBurned (Index)` filtered by `user`.
- `IndexInitialized (Index)` filtered by `depositor`.

**`getUserTransfers`**
- `Transfer (Index)` with `from` or `to` equal to the address, `address(0)` excluded (mint and burn).

**`getUserAllowances`**
- `Approval (Index)` filtered by `owner`: the last value per owner/spender pair, from `permit` too.
- `Transfer (Index)` with `from = owner`: in OZ v5 `transferFrom` reduces the allowance without emitting `Approval`, so the reduction has to be computed separately (except for an infinite allowance). The tx sender doesn't identify the spender: the spender is usually a contract (a DEX) and the user signs the tx, and `Transfer` doesn't tell `transfer` apart from `transferFrom`. Rule decided on 2026-11-11: for every `Transfer` with `from ≠ 0`, if `from` has rows in `Allowance` with a value greater than zero and not unlimited, the indexer rereads `allowance(from, spender)` via RPC at that block number for each of those spenders and stores the value read, with the transfer's `updatedBlock` and `updatedTx`. Today the Router doesn't use `transferFrom` on the shares (the redeem calls `_burn` directly), so the case only concerns external spenders.

**`getUserNotifications`** / **`markNotificationsRead`** / **`subscribeUpdates`**
- They don't read events directly: they use the notifications table written by the indexer. Events that generate notifications:
  - `SharesMinted`, `SharesBurned (Index)`: trade confirmed for `user`;
  - `IndexRebalanced`, `WeightsUpdateRebalanceFailed (Index)`, `IndexActionFailed (IndexManager)` with `REBALANCE` (`Index__RebalanceNotNeeded` excluded): for the holders of the Index (from `Transfer`);
  - `WeightsUpdateProposed`, `WeightsUpdated`, `WeightsUpdateCancelled (Index)`: for the holders;
  - stale feed: there's no event, see `getStalePriceFeeds` (check against the block timestamp);
  - `PriceFeedUpdateProposed (PriceFeedManager)`: for the holders of the Indexes with that asset as `asset0` or `asset1`, and for USDC for the holders of all the Indexes (`PRICE_FEED_PROPOSED`, since 2026-11-14); the same goes for the stale feed;
  - `CallScheduled (Timelock)` on `upgradeToAndCall` of one of the three proxies: for the holders of all the Indexes (`UPGRADE_SCHEDULED`, since 2026-11-14);
  - `TransactionSubmitted`, `TransactionConfirmed` at the threshold `(MultiSigWallet)`: for the owners (`MULTISIG_TO_SIGN`, `MULTISIG_READY`);
  - `Transfer (Index)` between different people: for the recipient (`SHARES_RECEIVED`).
- Full table type → event → recipients and rules (holders, linked wallets, closing of the MultiSig notifications) in `packages/db/db.md`, section "Notifications".
- `subscribeUpdates` (SSE, `GET /v1/{chainId}/updates`) doesn't read events: the indexer calls `pg_notify` at every written block, even one without logs, and the API sends `block`, `index` (`Index` or `NavSnapshot` row changed), `position` and `notification` (only to the group's session). Rules in `apps/api/api.md` §12.

### B.3 Admin and governance

**`getRoles`** / **`getRoleHistory`**
- `RoleGranted`, `RoleRevoked`, `RoleAdminChanged (IndexManager)`.
- `RoleGranted`, `RoleRevoked`, `RoleAdminChanged (TimelockController)`.
- The role's bytes32 must be mapped to the known names (`keccak256("REBALANCER_ROLE")` etc., `0x00` for `DEFAULT_ADMIN_ROLE`).

**`getMultisigInfo`**
- `MultiSigInitialized (MultiSigWallet)`: owners and threshold (they don't change, the contract has no functions to modify them).
- `TransactionSubmitted (MultiSigWallet)`: count.
- ETH balance: read with `eth_getBalance` at the checkpoint block, with a per-block cache (`apps/api/api.md` §11), can't be rebuilt from the events (the outflows are in the `value` of the executed transactions, transfers to zero don't log). `Deposit (MultiSigWallet)` goes only into `RawEvent`.

**`getMultisigTransactions`** / **`getMultisigTransaction`**
- `TransactionSubmitted`: target, value, calldata (decodable with the protocol ABIs).
- `TransactionConfirmed`, `ConfirmationRevoked`: current confirmations per owner.
- `TransactionExecuted`: executed status.
- `MultiSigInitialized.requiredConfirmations`: for the "ready" status.

**`submitMultisigSignature`** / **`getMultisigSignatures`** / **`getPendingMultisigSignatures`**
- `TransactionSubmitted`: existence of the transaction and content (target, value, data) the digest is computed on.
- `TransactionConfirmed`: that owner's signature is no longer needed. The indexer rereads `getConfirmNonce(txId, owner)` at that block: if it went up the signature was used (`USED`), if it's the same the confirmation was direct (`INVALIDATED`). Rule in `packages/db/db.md`, "MultiSig signatures".
- `ConfirmationRevoked`: the owner's nonce for that transaction went up and all their signatures collected earlier become invalid.
- `TransactionExecuted`: the transaction closes, the remaining signatures are archived.
- `MultiSigInitialized`: owners and threshold, to accept a signature and to tell when the transaction is ready.
- The signatures themselves aren't in any event until someone calls `confirmTransactionWithSig` (see Part C).

**`getTimelockOperations`**
- `CallScheduled`, `CallSalt`: scheduled operations, executable from = block timestamp + `delay`.
- `CallExecuted`, `Cancelled`: closing. `execute` and `executeBatch` are atomic, so the calls of an operation are all executed when the operation is `EXECUTED`.
- `MinDelayChange`: current minimum delay.
- `TransactionSubmitted`/`TransactionExecuted (MultiSigWallet)` with target = timelock: who proposed and executed.

**`getUpgradeHistory`**
- `Upgraded (SwapManager, PriceFeedManager, Router)`: implementations over time.
- `CallExecuted (TimelockController)`: links the upgrade to the timelock operation. Positional rule: the first `CallExecuted` of the same tx with a higher `logIndex` and `target` equal to the proxy.
- `Initialized`: any reinitializations after the upgrade.

**`getPriceFeeds`**
- `PriceFeedRegistered`, `PriceFeedUpdated (PriceFeedManager)`: current feed and `maxDelay` per asset.

**`getPriceFeedProposals`**
- `PriceFeedUpdateProposed (PriceFeedManager)`.
- Closing: `PriceFeedUpdated` or `PriceFeedUpdateCancelled`.
- Expiry: `executableAt` + 3 days (constant `PRICE_FEED_UPDATE_EXECUTION_WINDOW`). As with the weights, the indexer moves the row to `EXPIRED` from the block timestamp and a later `PriceFeedUpdateCancelled` closes it; if a `PriceFeedUpdateProposed` of the same asset follows in the same tx, it's a replacement (`overwritten`).

**`getPriceFeedHistory`**
- All four PriceFeedManager events.

**`getIndexActionsLog`**
- `IndexActionTriggered`, `IndexActionFailed (IndexManager)`, filterable by the three indexed topics (index, caller, action).

**`getProtocolContracts`**
- No events: reads `deployments/<chainId>.json`. Alternatively, for the proxies, the first `Upgraded` and `Initialized`.

### B.4 Keeper and operations

**`getIndexesToRebalance`**
- Reserves and target weights as in `getIndexComposition`.
- Prices (A.9).
- Initialized Indexes as in `listIndexes`.
- Threshold: constant `REBALANCE_THRESHOLD` (3%), not in the events.

**`getExecutableWeightUpdates`**
- As in `getPendingWeightProposal`, filtering `executableAt <= now < executableAt + 3 days`.

**`getCollectableFees`**
- Sum of `SharesMinted.feeAmount` + `SharesBurned.feeAmount` since the last `FeesCollected (Index)` (which resets the counter). The keeper puts in `collectFeesFromMultipleIndexes` only the Indexes with fees greater than zero, otherwise each of the others produces an `IndexActionFailed` with `Index__NoFeesToCollect`.

**`getFailedActions`**
- `IndexActionFailed (IndexManager)`: `reasonData` to decode with the error ABIs. Excluded: the `REBALANCE` ones with `Index__RebalanceNotNeeded` (skipped rebalances) and the `COLLECT_FEES` ones with `Index__NoFeesToCollect` (Index with no accrued fees, normal in batches).
- `WeightsUpdateRebalanceFailed (Index)`: rebalances failed after a weight change (in that case the IndexManager emits `IndexActionTriggered` with `EXECUTE_WEIGHTS`, not a failure).

**`getStalePriceFeeds`**
- Feed and `maxDelay` as in `getPriceFeeds`.
- Read of `latestRoundData()` (A.9): `updatedAt` of the last round, compared with the block timestamp.
- Blocked Indexes: the ones with the asset as `asset0` or `asset1`; a stale USDC feed blocks mint and redeem of all the Indexes.

**`getIndexerStatus`**
- No events: reads `Checkpoint`, `IndexerStatus` (head, lag and pace, written by the indexer metrics) and the latest rows of `IndexerError`.

### B.5 APIs that don't read events

`getKeeperAttempts` reads `KeeperAttempt`, written by the keeper. The login APIs (`getSiweNonce`, `verifySiwe`, `logout`, `logoutAll`, `getSession`) and `linkWallets`, `unlinkWallet`, `getLinkedWallets`, `declareTransferCost`, `getPendingTransferCosts` read and write off-chain API tables (`SiweNonce`, `Session`, `WalletGroup`, `WalletLink`, `TransferCostDeclaration`), plus the recomputed `TransferCost` and `PositionCost`.

---

## Part C: data that can't be rebuilt from the project's events alone

| Data | Why | Possible solution |
|---|---|---|
| Asset prices (NAV, TVL, effective weights, PnL) | No project event reports prices, except the seed and the trades | Read of `latestRoundData` on the proxy at every block (chosen on 2026-11-12) |
| Feed freshness | No event when a feed goes stale | `updatedAt` of the last round read + `maxDelay` |
| Swap routes | SwapManager emits no events (user decision) | Read of `getRoute` when needed, or no API on the routes |
| Router `maxTolerance` | Set in `initialize` without an event | Read of `getMaxTolerance` or from `deployments/` |
| Execution windows (weights, feeds) and rebalance threshold | Constants of `ContractCodeConstants` | Constants duplicated in the backend or read from the shared configuration |
| Allowances spent with `transferFrom` | OZ v5 doesn't emit `Approval` in `_spendAllowance` | Reread of `allowance` via RPC at the block of every `Transfer` (decided on 2026-11-11) |
| Off-chain signatures of the MultiSig confirmations | They exist only off-chain until they're used with `confirmTransactionWithSig` | Table in the backend DB written by `submitMultisigSignature`, invalidated by the MultiSig events |
| MultiSig ETH balance | The outflows have no dedicated event | `eth_getBalance` (decided on 2026-11-14), at the checkpoint block since 2026-12-12 |
