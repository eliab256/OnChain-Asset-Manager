# Architecture of a DeFi project

Contracts, indexer, backend, SDK and frontend: how the work is organized and what each component does. The examples come from this project (a two-asset index fund denominated in USDC).

---

## 1. Guiding principle

**Contract-first**: ABIs and events are the interface between all the layers. They're defined first, then the work runs in parallel without waiting for the contracts to be finished.

---

## 2. Monorepo structure

```
/
├── contracts/          # Foundry project (src, test, script, invariant.md); forge runs with --root contracts
├── deployments/        # <chainId>.json: addresses and start block, written by the deploy scripts
├── packages/
│   ├── abi/            # @oam/abi: ABIs and types generated with @wagmi/cli, addresses per chain; never edited by hand
│   ├── sdk/            # @oam/sdk: pure, no I/O, no React dependency
│   ├── db/             # @oam/db: Prisma schema, migrations and client, shared by indexer, API and keeper
│   ├── node-utils/     # @oam/node-utils: logger, env readers, test helpers for the Node services
│   └── test-utils/     # @oam/test-utils: test DB harness and anvil helpers for the indexer and API tests
├── apps/
│   ├── indexer/        # @oam/indexer: our own indexer on viem and Postgres (no Ponder or subgraph)
│   ├── api/            # @oam/api: Express REST + SSE on the indexer's DB
│   └── web/            # @oam/web: Vite + React + wagmi + RainbowKit
├── tsconfig.base.json  # compiler options shared by every workspace
└── package.json        # npm workspaces (packages/*, apps/*)
```

The keeper (rebalance, weight execution, fee collection) is planned as one more app; it doesn't exist yet.

**Codegen pipeline**: `forge build` → `packages/abi` → every other layer imports from there. The pre-commit hook is the drift check: if the ABI changes and the generated code isn't updated, the commit fails (`npm run check-abi`).

```ts
// packages/abi/wagmi.config.ts (excerpt)
export default defineConfig({
  out: "src/generated.ts",
  plugins: [
    foundry({
      project: "../../contracts",
      include: [
        "Index.sol/Index.json",
        "IndexManager.sol/IndexManager.json",
        "IndexFactory.sol/IndexFactory.json",
        "Router.sol/Router.json",
        "SwapManager.sol/SwapManager.json",
        "PriceFeedManager.sol/PriceFeedManager.json",
        "MultiSigWallet.sol/MultiSigWallet.json",
        "TimelockController.sol/TimelockController.json",
      ],
      // The npm scripts run `forge build` first: the plugin would pass the repo path, which has a space, unquoted.
      forge: { build: false, rebuild: false },
    }),
  ],
});
```

---

## 3. Work phases

| Phase | Activity | Notes |
|---|---|---|
| **0. Spec and threat model** | Invariants, privileged actors, oracle, choices on proxies and governance (multisig + timelock) | Book the audit right away: it's the bottleneck |
| **1. Interfaces and events** | `IIndex.sol`, `IIndexManager.sol`, `IRouter.sol` & co., events designed for the indexer | Rich events = no `eth_call` in the indexer |
| **2. Parallel development** | Contracts (unit, fuzz, invariant, gas snapshot) · SDK (read + math) · Indexer on anvil · Frontend on mocks/anvil | Differential testing between TS math and on-chain math (mint and redeem previews) |
| **3. e2e integration** | Local environment with a single command: anvil fork + deploy + indexer + backend + web | The same environment used in CI |
| **4. Freeze and audit** | Code freeze, Slither/Aderyn, testnet | The contracts aren't touched during the audit |
| **5. Guarded launch** | TVL cap, pause guardian, monitoring, bug bounty | Caps raised step by step |

---

## 4. Role of each component

### Indexer: the queryable historical memory

**Purpose**: listens to the contracts' events, transforms them and stores them in a queryable DB (Postgres, exposed through GraphQL or SQL).

**Answers questions the chain handles poorly**:
- a user's mint and redeem history
- TVL, 24h volume and NAV trend per Index
- Indexes off their target weights, executable weight proposals, fees to collect
- rankings and sorting (Indexes by TVL, by return)

```ts
ponder.on('Index:SharesMinted', async ({ event, context }) => {
  await context.db.insert(trades).values({
    id: event.log.id,
    index: event.log.address,
    user: event.args.user,
    kind: 'mint',
    shares: event.args.sharesMinted,
    usdcAmount: event.args.usdcAmountIn,
    feeAmount: event.args.feeAmount,
    timestamp: event.block.timestamp,
  })
})
```

Indexes are created dynamically: the indexer starts listening to an Index from its `IndexCreated`, emitted by the IndexManager (templates in The Graph, factory pattern in Ponder).

**Doesn't**: write on-chain or hold business logic. It's derived from the chain and can be rebuilt from scratch.
**Requirements**: idempotent and reorg-safe.

---

### SDK: the library that talks to the protocol

**Purpose**: a TypeScript package (`@oam/sdk`, in `packages/sdk`) that holds the knowledge of the protocol and never talks to the network. Full rules and structure in `packages/sdk/sdk.md`.

**Contains**:
- addresses and ABIs per chain (from `@oam/abi`)
- read descriptors (`{ address, abi, functionName, args }`) to pass to viem or wagmi
- off-chain math in the `Index` entity: NAV, effective weights, mint and redeem previews, exact-out estimates
- transaction calldata (USDC approve, buy, buy with permit, sell, keeper actions)
- typed data for the permit and for the MultiSig confirmations, event and revert parsers
- calldata for the admin actions that go through the MultiSig (`createIndex`, `initializeIndex`, roles, feeds) and for the proposal that wraps them (`MultiSigCalls`)

```ts
const { router, usdc } = getProtocolAddresses(31337)

const minShares = await publicClient.readContract(
  RouterManager.minMintPreviewRead({ router, index, usdcAmount, tolerance }),
)
const buy = RouterManager.buyCallParameters({ router, index, usdcAmount, tolerance })
await walletClient.sendTransaction({ to: buy.to, data: buy.calldata, value: buy.value })
```

**Used by**: frontend (with wagmi), backend (keeper/bot, with viem), external integrators.
**Doesn't**: do any I/O. It doesn't create clients, read, sign or send, and it doesn't call the API. It doesn't store the MultiSig signatures: it builds the typed data to sign and the calldata that uses them, but holding them until there are enough is the backend's job. Whoever uses the SDK runs the reads and the transactions.
**Rule**: no React in the core; hooks go in `apps/web` or in a separate `sdk-react` package. A typed API client, if there is one, goes in its own package (for example `packages/api-client`), outside the SDK.

---

### API: the communication contract with the outside

**Purpose**: the API is an **interface** rather than a component, meaning the menu of HTTP/GraphQL endpoints exposed to the frontend and to partners.

**Examples**:
- `GET /v1/{chainId}/indexes`: indexer data enriched with Chainlink prices (the front-end sorts it, by TVL for example)
- `GET /v1/{chainId}/indexes/{index}/nav`: share price and NAV time series for the chart
- `GET /v1/{chainId}/users/{address}/positions`: public positions, plus cost and PnL for a session of the wallet's group
- `GET /v1/{chainId}/me/notifications`: notifications of the signed-in wallet group

The full list is in `apis.md`; the frozen contract (shapes, filters, access) is in `apps/api/api.md` §7.

**SDK or API?** The SDK is for the **current state** of the chain and for **transactions**; the API is for **history** and **aggregates**. Some reads go through the SDK too: shares balance right now, mint and redeem previews, current Chainlink price, allowance before a sale. The SDK describes them and the caller's client (wagmi or viem) runs them on the chain over RPC. The API reads the indexer's DB, which can be a few blocks behind. The API also does more than display the DB: it adds computed data (NAV, TVL, PnL, effective vs target weights), notifications, SSE push and two writes, both to the backend's DB and never to the contracts: `markNotificationsRead` and `submitMultisigSignature` (the off-chain signatures of the MultiSig confirmations, see below).

**Requirements**: versioned (`/v1`), documented (OpenAPI), stable. What sits behind it can change without breaking its users.

---

### Backend: what has to run on a server

**Purpose**: implements the API and runs the processes that work with no user in front of them.

**1. API service (request/response)**
- aggregates the indexer, external prices and the SDK
- cache, rate limiting, auth for partners
- push to the frontend (SSE) when the indexer has processed a tx

**2. Worker / keeper (background)**
- `rebalanceIndex()` when an Index goes past the rebalance threshold
- execution of weight proposals once the timelock has passed
- periodic fee collection
- monitoring of stale Chainlink feeds and alerts

```ts
setInterval(async () => {
  const outOfRange = await indexer.query(indexesBeyondRebalanceThreshold())
  for (const index of outOfRange) {
    // the indexer can be behind: rebuild the state from the chain before signing
    const fund = await loadIndex(publicClient, index) // IndexManager.snapshotReads + prices
    if (!fund.needsRebalance()) continue
    const call = IndexManagerCalls.rebalanceCallParameters({ indexManager, index })
    await keeperWallet.sendTransaction({ to: call.to, data: call.calldata, value: call.value })
  }
}, 12_000)
```

In general a keeper can use the indexer's data (or the API's) to find candidates, and reread the on-chain state before sending a tx, as in the example. In this project the choice made on 2026-11-14 was to read everything from the chain (`getInitializedIndexes()` and the SDK descriptors): with few Indexes it's cheap and the keeper doesn't depend on the indexer. `loadIndex` and the sending are keeper code, because the SDK does no I/O.

**3. Collecting the MultiSig signatures**

The MultiSig is 2-of-3 and accepts confirmations signed off-chain (EIP-712), which anyone can register with `confirmTransactionWithSig`. The flow:

1. an owner proposes with `submitTransaction` (calldata from `MultiSigCalls.submitCallParameters`);
2. the other owners see the proposal (`getPendingMultisigSignatures`), read the decoded calldata and sign the typed data in their wallet;
3. the front-end sends the signature to `submitMultisigSignature`, and the backend verifies and stores it;
4. when on-chain confirmations plus valid signatures reach the threshold, an owner takes the signatures (`getMultisigSignatures`), sends `confirmTransactionWithSig` for each one and executes with `executeTransaction`.

The backend acts as a noticeboard and holds nothing in custody: the signatures aren't secret, they're bound to the txId, the transaction content, the nonce and the MultiSig address, and whoever uses them can verify them on their own. The backend has no keys in this flow. The indexer keeps the table in sync: a revoke invalidates that owner's signatures (the nonce changes), and an on-chain confirmation or the execution makes them useless. If the backend is down the owners confirm on-chain and the MultiSig works anyway.

```ts
// backend, POST of the signature: everything is checked against data read from the chain, never against the client's
const [target, value, data, executed] = await publicClient.readContract(MultiSigCalls.transactionRead({ multiSig, txId }))
if (executed) throw new Conflict()
if (!(await publicClient.readContract(MultiSigCalls.isOwnerRead({ multiSig, account: signer })))) throw new Forbidden()
const nonce = await publicClient.readContract(MultiSigCalls.confirmNonceRead({ multiSig, txId, owner: signer }))
const typedData = buildConfirmTypedData({ domain, txId, target, value, data, nonce })
if (!isAddressEqual(await recoverTypedDataAddress({ ...typedData, signature }), signer)) throw new BadRequest()
await db.multisigSignature.upsert({ txId, signer, signature, nonce })
```

**Security**: it's the only layer with private keys. Use dedicated keeper wallets, with minimal funds and **never admin roles**. In this project the keeper uses two accounts: `config.rebalancer` with `REBALANCER_ROLE` (rebalance and weight execution, since 2026-11-14) and `config.feeCollector` with `FEE_COLLECTOR_ROLE`. Neither is an admin role. One weak spot remains: fee collection sends the USDC to `msg.sender`, that is the fee collector's hot wallet, which has to forward them to a treasury.
**Rule**: keep the backend as thin as possible; if a piece of data comes from the indexer or from RPC, it doesn't need a service.

---

## 5. Flow between the components

```
            ┌──────────── Blockchain (contracts) ────────────┐
            │  current state + events                        │
            └──────┬──────────────────────────────▲───────────┘
          events   │                              │ signed tx
                   ▼                              │
              ┌─────────┐                         │
              │ Indexer │  history, aggregates    │
              └────┬────┘                         │
                   │ query                        │
                   ▼                              │
   ┌──────────── Backend ─────────────┐           │
   │  API service   │  worker/keeper ─┼───────────┤
   └──────┬─────────┴──────────────────┘           │
          │ exposes the API                        │
          ▼                                        │
   Frontend / partners ── use the SDK ─────────────┘
```

---

## 6. Rule of thumb: where does this go?

| Need | Where it goes |
|---|---|
| Shares balance or current state of an Index | SDK (descriptor, read over RPC by the client) |
| NAV history, trades, rebalances, aggregates | Indexer |
| Mint and redeem previews, slippage | SDK |
| Building a transaction (buy, sell, permit) | SDK |
| Signing a user transaction | Wallet (never the backend) |
| Typed data of the MultiSig confirmation | SDK (`buildConfirmTypedData`); the owner's wallet does the signing |
| Storing the MultiSig signatures until there are enough | Backend (API writing to its own DB), invalidated by the events read by the indexer |
| Rebalance, weight execution, fee collection | Backend (worker) |
| Data combined with off-chain sources (USD prices, metadata) | Backend (API) |
| Endpoints for partners and aggregators | API, implemented by the backend |
| Current allowance or Chainlink price | SDK (descriptor, read over RPC by the client) |
| In-app notifications and SSE push | API |

**Criterion**: if the answer has to be exact right now, or leads to signing a transaction, use the SDK. If it's a question about the past, or needs to scan many events, use the API.

**Healthy architecture test**: if you switch off the backend, users must still be able to buy and sell shares with just frontend + SDK + RPC. They lose charts and convenience, but keep access to their funds.

---

## 7. Cross-cutting principles

- **Upgradeability**: it's an explicit trade-off. An immutable core with a replaceable periphery is often the better choice (here: IndexManager and Index immutable, Router, SwapManager and PriceFeedManager UUPS).
- **Deterministic deployments**: CREATE2 for identical addresses across chains (here the Indexes use CREATE2 with salt `keccak256(asset0, asset1)`), versioned Foundry scripts, committed deployment files.
- **CI**: `forge test`, coverage, gas snapshot, Slither, typecheck, drift check on codegen, e2e tests.
- **Governance**: multisig + timelock for the admin roles, separate pause guardian.
