# Backend APIs

Date: 2026-10-14, realigned on 2026-12-20. List of the APIs the backend (`apps/api`, Phase 5, closed on 2026-12-12) exposes on top of the indexer's DB: name and purpose. Routes, shapes and access are in `apps/api/api.md` §7 and in `apps/api/openapi.json`. Format decided on 2026-12-01: REST + SSE for the front-end, and for third parties the public subgraph of Phase 9 (project roadmap). The events each entry needs are in `eventResume.md`, Part B.

Note on SDK and APIs: the APIs serve history and aggregates, read from the indexer's DB (which can be a few blocks behind). The current state (share balance right now, mint and redeem previews, current Chainlink price, allowance before a sale) and the transactions go through the SDK, which describes the reads and builds the calldata without calling these APIs; the client (wagmi or viem) runs them on the chain via RPC. The keeper doesn't use these APIs: it finds the candidates by reading the chain with the SDK's descriptors (decided on 2026-11-14, roadmap Phase 7), so it doesn't depend on the indexer. The entries in section 4 serve the admin page, to show what's queued and what failed. Rule of thumb: if the answer must be exact right now or leads to signing a transaction, SDK; if it's a question about the past or requires scanning many events, API.

Note on MultiSig signatures: an owner can confirm a proposal by signing the EIP-712 typed data off-chain (`buildConfirmTypedData` from the SDK) instead of sending a tx. The SDK builds the typed data and the calldata of `confirmTransactionWithSig`, but stores nothing. Until the confirmations reach the threshold (2 of 3) the signatures have to live somewhere: the backend stores them, and that's one of the API writes. The signatures aren't secret and can't be forged: the backend doesn't need to trust whoever sends them and whoever reads them doesn't need to trust the backend, because each party verifies them on its own. The only risk is availability: if the backend is down or loses a signature, the owners confirm on-chain with `confirmTransaction`.

Note on authentication (decided on 2026-11-11, tables `SiweNonce` and `Session`): the app has no accounts or passwords, the user is their wallet. Login is Sign-In with Ethereum (SIWE, EIP-4361): the front-end asks for a nonce (`getSiweNonce`), the wallet signs the SIWE message, `verifySiwe` verifies it (domain, nonce unused and not expired, signature that recovers the address, ERC-1271 included) and opens a session. The session is a random token in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie; the DB stores only its hash. Three access levels: (1) chain data, public, no session (all of section 1, balances, trades and transfers of an address); (2) off-chain personal data, only with a session of the wallet or of a wallet in the same group (linked wallets, declared prices, personal cost and PnL, notifications); (3) actions that must be proven independently of the session, with an EIP-712 signature (MultiSig confirmations, linking a second wallet). The session lasts a fixed 7 days; logout revokes it. The front-end and the API run on different ports of the same host, so they're the same site for the cookie; the API's CORS accepts only the front-end origin, with credentials. Rules for `verifySiwe` and the writes (decided on 2026-11-14): (a) the signature is verified with viem's `verifySiweMessage`, which covers EOA, ERC-1271 (`isValidSignature` on the message's chain, so an RPC is needed for every accepted `chainId`) and ERC-6492 (smart wallets not yet deployed); (b) against login CSRF, `verifySiwe` and all the writes that use the cookie accept only `Content-Type: application/json` (the browser has to send the preflight, which CORS blocks) and check that the `Origin` header is the front-end's: an HTML form from another site sends no preflight and CORS alone doesn't stop it; (c) `getSiweNonce` is public and writes a row on every call, so it has a per-IP rate limit (10 per minute) and the nonce cleanup job runs every few minutes; (d) the `address` parameter of the personal APIs is no proof: cost, PnL, notifications and linked wallets are returned only if the address is the session's or is in its group (`WalletLink`), otherwise only chain data is returned; (e) the cookie is named `__Host-oam_session` (the prefix forces `Secure`, `Path=/` and no `Domain`, so a subdomain can't overwrite it), with a `Max-Age` of 7 days equal to `expiresAt`; on `http://localhost` it works anyway because browsers treat localhost as a secure context.

Note on prices: NAV, TVL, position value and drift from the target weights depend on Chainlink prices. The project's events report token amounts, not prices (with two exceptions: the USD values of `IndexInitialized` and the USDC amounts of mint and redeem). For this data the indexer also stores prices: at every block it reads `latestRoundData()` on the feed proxies and writes a `PricePoint` row for every new round (decided on 2026-11-12, rules in `packages/db/db.md`, "Prices").

## 1. Index (public)

| API | Purpose |
|---|---|
| `listIndexes` | List of the available Indexes with share name and symbol, assets, current weights, fee and status (created / initialized). Filters by asset and status. |
| `getIndex` | Detail of an Index: share name and symbol (`Index.name`, `Index.symbol`), assets, target weights, fee, reserves, share supply, pending weight proposal, creation and initialization date. |
| `getIndexComposition` | Current reserves of the two assets and effective weights (by value) compared with the target weights. |
| `getIndexNavHistory` | Time series of total NAV and price per share, for the chart. |
| `getIndexWeightsHistory` | History of the target weights: initial weights, proposals, executions and cancellations. A cancellation with `overwritten = true` is shown as "replaced by a new proposal". |
| `getIndexRebalances` | History of the rebalances with reserves before and after, including the rebalances attempted after a weight change (succeeded, skipped, failed). |
| `getIndexTrades` | Mints and redeems of an Index, paginated, with user, shares, USDC and fee. |
| `getIndexFeesHistory` | Fees accrued on each trade and collected by the fee collector. |
| `getIndexStats` | Aggregate numbers: TVL, mint and redeem volume over a period, number of holders, total fees. |
| `getIndexHolders` | List of the holders of an Index with their share balance. |
| `getPendingWeightProposal` | Open weight proposal: new weights, executable from, window expiry, status `PENDING` or `EXPIRED`. An expired proposal stays open on-chain until someone cancels or overwrites it; the indexer marks it `EXPIRED` at the first block with a timestamp past `expiresAt`. |
| `getAssetPriceHistory` | Price history of an asset from `PricePoint`, one point per Chainlink round (X axis = the round's `updatedAt`). It's read by asset, so the series continues after a feed replacement too. |

## 2. User

| API | Purpose |
|---|---|
| `getUserBalances` | Share balance of an address on each Index. |
| `getUserPositions` | Position per Index: shares, current value, USDC paid in and withdrawn, average cost, estimated PnL. One row per wallet and the total of the wallet group; PnL flagged as partial if there are shares with unknown cost. Cost and PnL come from `PositionCost`, personal metrics that the index APIs never read: without a session only chain data is returned (balance, USDC paid in and withdrawn), with the session of the wallet or of its group cost and PnL too. |
| `getUserTrades` | Mints and redeems of an address, on all Indexes or on one. |
| `getUserTransfers` | Incoming and outgoing share transfers outside mint and redeem. |
| `linkWallets` | **Write.** Links two wallets of the same person. Takes the two addresses and an EIP-712 `LinkWallets` signature from each (both are needed even with an open session, which proves only one of the wallets) (domain without `chainId`: the link holds on every chain). The backend verifies the two signatures with viem's `verifyTypedData` and an expiry in the message against reuse (at most one hour ahead). EOA only (decided on 2026-12-10, `apps/api/api.md` §10): until then this file said ERC-1271 smart wallets were covered too, but an ERC-1271 signature is verified on a single chain, while the link holds on all of them. If the wallets are already in two different groups, the groups are merged. Then it recomputes costs and PnL of the affected wallets. No login required: the signatures authenticate the sender. |
| `unlinkWallet` | **Write, with session.** Removes the session's wallet (or a wallet of the same group) from its group. Recomputes costs and PnL of the group. |
| `getLinkedWallets` | **With session.** Wallets in the same group as the session's wallet. |
| `declareTransferCost` | **Write.** Purchase price (USD per share, 18 decimals) of shares received from another person, with the session of the recipient or of its group (since 2026-11-11 the EIP-712 `DeclareTransferCost` signature is optional and is stored if present). Accepted only for a transfer to that address that isn't a self-transfer. One declaration per (tx, index, recipient): a new one replaces the old one. Recomputes only the declarer's position: the index metrics don't change. |
| `getPendingTransferCosts` | **With session.** Transfers received from other people still without a price (`TransferCost.costBasisUsd` null), for the front-end pop-up. |
| `getUserAllowances` | Non-zero share allowances granted by the address (with `approve` or `permit`): index, spender, value, `unlimited` flag for `type(uint256).max`, block and tx of the last update. Serves the "open allowances" warning and the front-end's revoke list (`front-end.md`). Public (chain data). The front-end rereads each value on-chain before showing it; revoking is an `approve(spender, 0)` tx built by the SDK (`Erc20Manager.approveCallParameters`), not an API. |
| `getSiweNonce` | Single-use nonce for the SIWE message, expires after 10 minutes. |
| `verifySiwe` | **Write.** Takes the SIWE message and signature, verifies domain, `chainId`, nonce and signature, consumes the nonce and opens the session (cookie). |
| `logout` | **Write, with session.** Revokes the current session. |
| `logoutAll` | **Write, with session.** Revokes all the still-valid sessions of the current session's address, this one included (for example after a login from someone else's computer). |
| `getSession` | Address of the current session and its expiry, or no session. |
| `getUserNotifications` | **With session.** In-app notifications of the address and of the wallets in its group, grouped by `(type, dedupKey)`: confirmed trades, shares received, rebalances, weight proposals on owned Indexes, stale oracle, scheduled upgrades and proposed feeds (with the end of the wait), MultiSig proposals for the owners. Drops the `SHARES_RECEIVED` coming from a wallet of the same group (`payload.from`), using the links at that moment: the indexer writes them for every transfer between two different addresses. Full list in `packages/db/db.md`, section "Notifications". |
| `markNotificationsRead` | **Write, with session.** Marks one or more notifications of the session's wallet as read; for a `(type, dedupKey)` pair it marks all the rows of the linked wallet group. |
| `subscribeUpdates` | Push channel to the front-end (personal events only with a session): tx processed by the indexer, new notification, Index updated. |

## 3. Admin and governance

| API | Purpose |
|---|---|
| `getRoles` | Current members of each IndexManager role (`DEFAULT_ADMIN_ROLE`, `ASSET_MANAGER_ROLE`, `REBALANCER_ROLE`, `FEE_COLLECTOR_ROLE`) and of the TimelockController. |
| `getRoleHistory` | History of role grants and revocations, with who made them. |
| `getMultisigInfo` | MultiSig owners, confirmation threshold, number of transactions, current ETH balance (read with `eth_getBalance`, can't be rebuilt from the `Deposit` events). |
| `getMultisigTransactions` | MultiSig transactions with status (pending, ready = active confirmations ≥ threshold and not executed, executed), "not executable" flag if `value` exceeds the wallet's ETH balance, on-chain confirmations, off-chain signatures still valid and decoded calldata (`decodeProposal` from the SDK). |
| `getMultisigTransaction` | Detail of a MultiSig transaction with the history of confirmations and revocations. |
| `submitMultisigSignature` | **Write.** Takes `txId`, `signer` and the EIP-712 signature of a confirmation. The backend accepts it only if: the transaction exists and isn't executed, `signer` is an owner, hasn't already confirmed on-chain, the signature recovers `signer` on the digest computed with the current nonce (`getConfirmNonce`). One signature per (txId, signer) pair: a new one replaces the old one. |
| `getMultisigSignatures` | Off-chain signatures of a transaction that are still valid, ready for `confirmTransactionWithSig`. Whoever uses them verifies them again (digest and nonce) before sending them. |
| `getPendingMultisigSignatures` | For an owner: non-executed proposals they haven't confirmed or signed yet, with the decoded calldata to show before signing. |
| `getTimelockOperations` | TimelockController operations (upgrades): scheduled, executable from when, executed, cancelled. The "ready" status is computed (`status = SCHEDULED` and `readyAt <= now`); if the `predecessor` isn't zero and isn't executed yet, the operation can't be executed and the response says so. Also reports the current minimum delay (`TimelockConfig`). |
| `getUpgradeHistory` | History of the implementations of each proxy (SwapManager, PriceFeedManager, Router), with the Timelock operation that executed each upgrade. An upgrade to the same implementation as the previous row is shown as "re-upgrade (same implementation)", not as a change. Optional: compares the last row with the ERC-1967 implementation slot read with `eth_getStorageAt` (`0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc`) and reports if they don't match. |
| `getPriceFeeds` | Chainlink feed registered for each asset with its `maxDelay`. |
| `getPriceFeedProposals` | Open feed replacements, with executable from, expiry and status `PENDING` or `EXPIRED`. An expired proposal stays open on-chain until someone cancels or overwrites it; the indexer marks it `EXPIRED` at the first block with a timestamp past `expiresAt`. |
| `getPriceFeedHistory` | History of feed registrations, replacements and cancellations. A cancellation with `overwritten = true` is shown as "replaced by a new proposal". |
| `getIndexActionsLog` | Log of the actions launched by the IndexManager on the Indexes (succeeded and failed), filterable by Index, caller and action type. |
| `getProtocolContracts` | Addresses of the protocol contracts and deploy block (from `deployments/<chainId>.json`). |

## 4. Keeper and operations (for the admin page)

| API | Purpose |
|---|---|
| `getIndexesToRebalance` | Initialized Indexes whose effective weight drifts from the target beyond the rebalance threshold (3%). |
| `getExecutableWeightUpdates` | Weight proposals already executable and not yet expired. |
| `getCollectableFees` | Fees accrued and not yet collected for each Index. |
| `getFailedActions` | Failed actions (rebalance, weight execution, fee collection, rebalance after a weight change) with the decoded revert. |
| `getStalePriceFeeds` | Feeds whose last update exceeds the `maxDelay` (against the timestamp of the last processed block): the Indexes with that asset as `asset0` or `asset1` are blocked. Every Index uses the USDC feed in mint and redeem, so if it's stale all of them are blocked. |
| `getKeeperAttempts` | Latest keeper attempts per job (`REBALANCE`, `EXECUTE_WEIGHTS`, `COLLECT_FEES`): status, tx, nonce, decoded error and, for batches, the outcome per Index from `IndexActionLog`. Public, read-only: for the admin page. |
| `getIndexerStatus` | Indexer status: last processed block, lag from the head, recent errors. All from the DB, no RPC (verified on 2026-11-29, indexer step 18): last block from `Checkpoint`, head, lag and speed from `IndexerStatus` (an old `headCheckedAt` means the indexer is stopped), recent errors and counts per `kind` from `IndexerError`. |
