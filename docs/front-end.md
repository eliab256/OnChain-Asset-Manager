# Front-end ideas

Ideas and decisions about the webapp (`apps/web`, Phase 6 of the roadmap) to keep until we get there. The parts that touch the DB and the API point to the reference documents.

## Cost of shares received by transfer (2026-11-11)

### The idea

An Index's shares are an ERC20 and can be transferred outside mint and redeem. On-chain there's no way to know what they cost the receiver, and before this decision the DB counted them at zero cost. The user's proposal:

- a flag marks transfers between two wallets of the **same person**. In that case the cost moves to the new wallet along with the shares, so moving shares between your own wallets doesn't change the P&L;
- if the shares come from **another person** instead, the webapp opens a pop-up announcing the incoming shares, with a field where the user enters the purchase price by hand;
- personal metrics stay separate from the index's: the price entered in the pop-up only affects the P&L of whoever enters it. The index's TVL, NAV, volume, fees and holders don't change.

### Decisions

- **Same owner**: the user links their wallets once, with an EIP-712 signature from each wallet (no login, like the MultiSig signatures). From then on the indexer marks every transfer between linked wallets as a self-transfer on its own, including those made before the link (positions are recomputed). Links form groups: A–B and B–C put A and C in the same group.
- **Price not entered yet**: the shares have an unknown cost. They stay out of the P&L, which the UI shows as partial. When the user enters the price the position is recomputed.
- **Shares sent to another person**: they leave at the average cost, with no realized P&L. The sender doesn't see a fictitious loss.
- **Data separation**: chain data and index metrics never read links, declared prices and personal costs, which live in separate tables.
- **User view**: position and P&L per wallet, plus the total of the wallet group. Index metrics keep counting wallets (two linked wallets are two holders).

### UI behavior

- **"Linked wallets"** page: list of the group's wallets, link (the connected wallet signs, then the other one) and unlink.
- **Pop-up** when the `SHARES_RECEIVED` notification arrives: sender address, Index, shares received, price field. The user can enter the price per share or the total paid (the UI divides by the shares). The declaration needs the session of the wallet that received the shares (or of a wallet in its group), with no further signature. The price can be corrected later from a "transfers awaiting a price" list.
- **"Partial P&L"** badge on positions with shares at unknown cost, with the number of shares waiting and the link to enter the price.
- **Portfolio**: one row per wallet and one row with the group's total.

### References

- Schema and calculation rules: `packages/db/db.md` (sections "Position cost" and "Index metrics and personal metrics"), tables `WalletGroup`, `WalletLink`, `TransferCostDeclaration`, `TransferCost`, `PositionCost`.
- Rationale: `prisma-explain.md`.
- API: `linkWallets`, `unlinkWallet`, `getLinkedWallets`, `declareTransferCost`, `getPendingTransferCosts` in `apis.md`; rules in `apps/api/api.md` §9 and §10.

## Wallet sign-in: SIWE (decided on 2026-11-11)

The app has no accounts, emails or passwords: the user is their wallet. Until now the API had no sessions: reads were public by address and writes were authenticated with an EIP-712 signature on every request. That was fine while personal data was only chain data, which is public anyway. With linked wallets and declared prices the backend holds data the user didn't put on-chain: with public reads anyone could find out that two addresses belong to the same person and how much they paid for the shares. And `markNotificationsRead` had no authentication at all.

### Flow

1. The user connects the wallet with RainbowKit.
2. RainbowKit (`RainbowKitAuthenticationProvider`) asks the API for a nonce and shows the SIWE message (EIP-4361): app domain, address, chain, nonce, expiry.
3. The user signs once. The API verifies and answers with an `HttpOnly` session cookie.
4. From then on personal requests go through with the cookie, with no further signatures.
5. Disconnection, or switching the wallet to an account outside the session's group: the personal parts ask for a new signature for the new account (see "Wallet switch" below). A wallet in the same group keeps using the session.

### How RainbowKit's provider behaves (2026-12-15)

Implemented in `apps/web/src/session/siwe.tsx`. With `RainbowKitAuthenticationProvider`, RainbowKit asks for the signature right after the wallet connects, and cancelling it disconnects the wallet: signing in is part of connecting. This was a choice made knowing that it changes two points below: a wallet that hasn't signed in doesn't trade (the panel shows "Sign in to trade"), and the "connected but not signed in" state remains only after a reload or a sign-out, with a "Sign in" button that reopens RainbowKit's prompt.

- **Status** comes from the API: `getSession` plus `getLinkedWallets`. "Authenticated" when the session's group holds the connected wallet, so a wallet of the same group keeps the session without a new signature.
- **Account switch**: RainbowKit calls the adapter's `signOut` on every account change, not only on disconnect. The adapter ends the server session only when the wallet is really disconnected; after a switch the status is recomputed (same group: still signed in; other wallet: asked to sign in, and the new login revokes the old session on the API).
- **API unreachable**: authentication is turned off (`enabled={false}`) while `getSession` fails with no answer, so the wallet connects without a signature and on-chain actions keep working; nobody could sign in anyway.
- **Message**: `domain` and `uri` from `window.location` (the API compares them with `FRONTEND_ORIGIN`), `chainId` of the wallet, the API's nonce, `expirationTime` 10 minutes after `issuedAt` (browser time: the API checks them against its own clock).

### What requires login

- **Without login**: list and detail of the Indexes, charts, statistics, balances, trades and transfers of an address (they're chain data).
- **With login**: personal cost and PnL, notifications, linked wallets, pop-up and list of prices to declare. A session of one wallet covers the data of its whole group of linked wallets.
- **Separate signature**: the MultiSig confirmations and linking a second wallet (the session only proves the connected wallet, the other one has to sign). The price in the pop-up and unlinking a wallet don't ask for other signatures: the session is enough.
- **Duration**: the session lasts 7 days, then you sign again. A "Sign out of all devices" button calls `logoutAll`.
- **Wallet switch**: if in the wallet the user switches to an address different from the session's and outside its group, the UI shows the personal parts as "sign in with this wallet" instead of reusing the old session (the API wouldn't return them anyway). A new login revokes the previous session.

References: `apis.md` (note on authentication, `getSiweNonce`, `verifySiwe`, `logout`, `logoutAll`, `getSession`), the project roadmap (Phase 5 point 8, Phase 6 point 7).

## Open allowances on shares (2026-11-11)

The shares of every Index are an ERC20 with `approve` and `permit`. A forgotten allowance to an external contract (a DEX, an aggregator) can be spent at any moment, and if that contract gets compromised the shares are gone. The webapp has to warn the user and let them reset them in one click. The warning covers only the shares: approves of USDC and assets toward the Indexes stay out.

### When it shows up

When the wallet connects and on every portfolio refresh, if the wallet has at least one non-zero allowance on the shares of an Index. No login needed: allowances are chain data.

### What it shows

- A banner in the portfolio, plus a badge on the profile icon: "You have N open approvals on your shares".
- Unlimited allowances (`type(uint256).max`) marked as the riskiest.
- A list with one row per allowance: Index, spender (shortened address, or the name when it is a contract of the deployment or an Index: no third-party address is written in the code, so Permit2 or a DEX router show as addresses), amount or "unlimited", block of the last change with the link to the tx on chains with an explorer (the API gives the block, not a date: 2026-12-20).

### Reset

- **Revoke** on each row: an `approve(spender, 0)` tx, built with the SDK's `Erc20Manager.approveCallParameters({ token: index, spender, amount: 0n })` (which already accepts zero as a revoke).
- **Revoke all**: if the wallet answers `wallet_getCapabilities` (EIP-5792), the revokes go out with `wallet_sendCalls` in a single confirmation; otherwise, or if the wallet then refuses the method, in sequence, one tx per allowance. Every revoke is simulated with `eth_call` first. The anvil test wallets take the sequence (checked on 2026-12-20); the batch path needs a real wallet that supports it.
- After the receipt the row disappears right away, without waiting for the indexer.

### Exact data

The list comes from `getUserAllowances` (the DB's `Allowance` table), which can be a few blocks behind. Before showing it the UI rereads each value on-chain with `Erc20Manager.allowanceRead` (in a multicall) and hides those already at zero. The indexer also updates `Allowance` after `transferFrom` calls, rereading the value over RPC (rule in `packages/db/db.md`).

## Real-time updates (2026-12-20)

The app keeps one `EventSource` on `GET /v1/{chainId}/updates` (`apps/api/api.md` §12), with the session cookie (`withCredentials`), in `src/features/live/`:

- **Events mark queries stale, they carry no data.** `block` refreshes the indexer status, the open allowances (an approve has no event of its own) and the wagmi reads (balances, allowances, latest block); `index` the Index list, that Index's routes and the positions (a price move changes their value); `position` every personal route of the chain and that Index's holders; `notification` the notifications and the transfers waiting for a price. Events that arrive together (one block) are applied in one invalidation.
- **Lost events are not resent**: at every reconnection every query is read again. When the browser gives up (429, 503, a chain the API doesn't serve), the page reopens after 5 s, doubling up to 60 s.
- **The stream reopens when the signed-in wallet changes**, because the API binds personal events to the session cookie sent at the opening.
- **New notifications** show a toast (10 s, at most three, one per group of linked wallets, above any dialog). `SHARES_RECEIVED` still without a price opens the price dialog instead, unless one is already open.

## Execution buttons: simulate before showing them (2026-11-14)

Some executions fail with a revert the indexer doesn't see, because a reverted tx leaves no events:
- `MultiSigWallet.executeTransaction`: if the call to the target fails it reverts with `MultiSig__TxFailed` and the proposal stays "ready";
- `PriceFeedManager.executePriceFeedUpdate`: reverts before `executableAt` or after the end of the 3-day window;
- `TimelockController.execute` / `executeBatch` (they go through the MultiSig, which is the executor): they revert if the operation isn't ready, if the `predecessor` hasn't been executed (`TimelockUnexecutedPredecessor`) or if a call to the target fails. The UI also shows the pending predecessor.

Rule: before enabling the "Execute" button, the UI simulates the call with `eth_call` (from the connected wallet, on the latest block). If the simulation reverts the button stays disabled, with the reason decoded from the revert data (custom errors from the `@oam/abi` ABIs). For the MultiSig the UI also checks the wallet's ETH balance when the proposal has `value > 0` (`getMultisigTransactions` already flags it). The simulation runs again on every new block while the page is open, because the target's state can change.

## The admin page on the chain (2026-12-20)

- **Owners from the chain.** The MultiSig's owners and threshold are read on-chain (`getOwners`, `getRequiredConfirmations`), never from a list in the code: the admin page, the "MultiSig owner" badge and the 404 for everyone else follow each deployment.
- **What an owner signs is read from the chain.** The proposal's target, value and calldata come from `getTransaction` and are decoded in the browser with the SDK's `decodeProposal`; the API's copy is used for the list only, and a difference is flagged. The EIP-712 confirmation is built with `buildConfirmTypedData` and its hash must equal the contract's `getConfirmDigest` for the connected owner, otherwise signing is disabled.
- **Off-chain signatures, then on-chain.** "Sign" stores the EIP-712 signature through `submitMultisigSignature` (no gas); "Send N signatures on-chain" sends `confirmTransactionWithSig` for each owner not yet confirmed, one transaction each, each simulated first. "Confirm on-chain" and "Revoke my confirmation" stay available.
- **Execute** is enabled only when the MultiSig's own checks pass (not executed, enough confirmations), the MultiSig holds the ETH of the proposal's value, and `executeTransaction` simulated from the owner passes on the latest block; the simulation runs again at every new block.
- **New proposals** come from a fixed list of protocol actions encoded with the SDK (weights, rebalance, fees, price feeds, roles), never free calldata. The inner call is simulated as the MultiSig to show whether it would pass now, but it can be proposed anyway: many actions become possible only after a delay.
- **Weights, timelock and feeds** are read from the API with their state at chain time (waiting, window open, expired). Their execution and cancellation are proposed through the MultiSig (it holds the roles and is the timelock's only executor), with the inner call simulated as the MultiSig at every block. The timelock's `execute` / `executeBatch` is encoded in the front-end from the `@oam/abi` ABI, because the SDK leaves the Timelock out.
- Index creation and initialization (swap routes, deposit) are not in the form yet: they go through the deploy scripts.

## Comparing an Index with a single asset (2026-11-25)

A `/compare` page requested by the user: you pick an Index, an asset with a Chainlink feed and a period (7 days, 30 days, 90 days, 1 year), for example the BTC/ETH Index against BTC.

- Both series start at 100 at the beginning of the period, so returns are compared instead of prices.
- Table with return, annualized volatility (over 365 days, because crypto trades every day), maximum drawdown, best and worst day, plus return difference and correlation of daily returns.
- The selection lives in the URL parameters (`?index=…&asset=…&period=…`), so a comparison can be shared with a link. An Index's detail page has a "Compare with an asset" button that opens the page with the Index's first asset.
- Asset history comes from `getAssetPriceHistory`, the Chainlink prices already indexed in `PricePoint` (decided on 2026-12-14). CoinMarketCap was the first idea and is set aside for now.
- **On real data since 2026-12-20.** The assets offered are those with a feed (`getPriceFeeds`), USDC excluded; the Index's default asset is its asset0. The period ends at chain time. Both series are put on one daily grid ending at the latest block, carrying each value forward until the next NAV change or Chainlink round, and the days before either series starts are dropped: returns, volatility, drawdown and correlation always compare the same days. An Index's detail page links to the comparison with its period.

## Visibility of the admin page (2026-11-25)

Only someone who has signed in (SIWE) with one of the MultiSig owner addresses sees the admin page. For everyone else the link isn't there and `/admin` answers with the ordinary 404, like a page that doesn't exist. Is a connected wallet without sign-in enough? No: you need the session, because the page shows the collected signatures, which are backend data. The owners are read on-chain (`getOwners`), not from a list in the code; while the session or the owners load, `/admin` shows "loading" rather than the 404. This only hides the interface: anyone who calls the contracts or the API without being an owner gets rejected there.

## Buying shares: permit first (2026-12-14)

The buy flow uses `permit` by default: the user signs the USDC permit and the purchase goes out in a single transaction. `approve` followed by the purchase is the second option, for wallets that don't sign typed data or for users who prefer an explicit allowance.

## Which chains the app serves (2026-12-14)

A chain appears in the app when three things hold: it has a deployment (`deployments/<chainId>.json`, through `@oam/abi`), the front-end has a definition for it (`apps/web/src/wallet/chains.ts`: anvil and the fork, mainnet and Sepolia from `viem/chains`), and `VITE_RPC_URL_<chainId>` is set. There is no fallback RPC, not even localhost: the repo commits the local deployments, and without this rule a production build would offer anvil. The first chain on a visit is `VITE_DEFAULT_CHAIN_ID` when served, otherwise the first served one. The anvil test wallets exist only on the local chains. A chain the front-end serves but the API doesn't index shows a notice: balances and trades work, history doesn't. No public chain is served today: the protocol isn't deployed on Sepolia, for the reasons in the README ("Why a fork and not a public testnet"); the front-end is ready for it.

## Index pages (2026-12-15)

- **Periods end at chain time.** The price chart (7d, 30d, 90d, 1y) and the 24h change use the latest block's timestamp as "now", not the browser clock: on a local chain the two can be days apart. Hourly points up to 30 days, daily beyond, so a series stays under the API's 1,000 points.
- **The chart is scaled by time.** On-chain series have points only where something happened; spacing them by position would draw unevenly spaced days as even.
- **Tiny moves stay flat.** The vertical axis covers at least 0.2% of the price, so fees moving the price by fractions of a cent don't look like a spike; a change that rounds to 0.00% is shown as neutral, not as a gain.
- **The fee is per trade.** `feePercentage` is charged on every buy and sell, not a yearly management fee.
- **Header figures** are the sum of the Indexes (a wallet in two Indexes counts twice in holders) and a 30-day volume over the API's default period, which ends at the last indexed block: a 24h figure would need a clock.

## Personal data in the app (2026-12-15)

- **Portfolio**: the positions of the connected wallet are public; with a session of its group the API adds `personal` (every wallet of the group, cost, P&L), and the page shows that instead. Closed positions leave the table but their realized P&L stays in the totals.
- **Linking two wallets**: the connected wallet signs `LinkWallets`, the user switches to the other wallet, which signs the same message, then the pair goes to `linkWallets`. The first signature is kept in `sessionStorage` (it survives the wallet switch and a reload, not closing the tab) and the link expires after 30 minutes, under the API's one-hour limit. The second wallet doesn't need a session: the two signatures are the proof.
- **Declared price**: per share or as the total paid, in USD with 18 decimals computed with `bigint`; 0 is accepted for a gift. Saving it marks the `SHARES_RECEIVED` notification read.
- **Refresh**: signing in, signing out and every personal write refresh the positions too, because their `personal` part depends on the session.

## Trading: rules that hold on a real chain (2026-12-14)

The buy and sell panel is written for a production chain, not for anvil:

- **Chain state only.** Balances, allowance, initialization, max tolerance and the previews (`getMinMintPreview`, `getMinRedeemPreview`) are read from the contracts. The API can be blocks behind, and a trade acts on the chain.
- **Simulate before asking the wallet.** Every transaction is run with `eth_call` from the user's account first; a revert is shown with its reason (decoded with the SDK) and the wallet is never asked to sign something that would fail. A receipt with status `reverted` is simulated again at its block to explain it.
- **Permit with a fallback.** The permit deadline comes from the latest block's timestamp, not the browser clock. If the signature or the simulation fails for a reason outside the protocol's errors (a token's `Error(string)`, a wallet that can't sign typed data), the panel offers to buy with `approve`. That covers smart accounts and EIP-7702 delegated accounts, which make USDC verify the permit through ERC-1271 and reject it.
- **Exact approvals.** `approve` is for the amount of the trade, never unlimited, for the same reason as the open-allowances warning.
- **After the receipt** the panel waits until the indexer's checkpoint reaches the block (up to 60 s), then refreshes every query; past the timeout it says the history will catch up.
- **Wrong network**: the button asks to switch the wallet to the session's chain.

## Tests of the front-end (2026-12-20)

- **vitest** for the logic that isn't only interface: API layer, units, trade amounts and errors, chain time, formatting, statistics, wallet links, live updates, allowances, admin rules, comparison series, plus the bundle checker.
- **Playwright** (`npm run test:e2e --workspace @oam/web`, `apps/web/e2e/*.e2e.ts`): project `dev` against the stack of `make start`, project `production` against the production build in `vite preview` (CSP test), with the system Chrome (no browser download) and one worker, because the tests share one chain. The first test buys shares with an anvil test wallet: RainbowKit, SIWE, permit, receipt, indexer, and the balance the API reports.
- **Layout** (`apps/web/e2e/layout.e2e.ts`): signed in as a MultiSig owner, every page at 390 and 1280 px in English, Italian and Spanish; it fails if a page is wider than the viewport or is a 404, waits for every page to finish loading (the API may rate limit the run) and saves the screenshots in `test-results/layout/`.
- **Bundle check** (`npm run check-bundle --workspace @oam/web`): builds in development mode and requires the dev wallet markers to be there (so a renamed label can't make the check pass silently), then builds for production and fails if any of them is in `dist/`. The markers are the wallets' labels and group name, not addresses: the local deployments, owners included, are in every bundle through `@oam/abi` as deploy data.

## Loading and bundle (2026-12-20)

- **Pages load on first visit.** Every page but the Index list is a `React.lazy` import (`src/App.tsx`), with a "loading" line inside the layout, so header and footer stay. Admin and compare are the heaviest and most visitors never open them.
- **Libraries in their own chunks** (`vite.config.ts`, `manualChunks`): React, wagmi with viem, RainbowKit and TanStack Query. They change far less often than the app, so a new deploy leaves them in the browser's cache. wagmi and viem share one chunk because split they form a cycle Rollup can't order. Modules imported dynamically (RainbowKit's locales and wallet icons, viem's optional parts) are left out of these chunks, so they still load only when needed.
- **RainbowKit is not deferred.** Its provider and the authentication provider run from the first render: they restore the connection after a reload and decide the SIWE status, which the header, the trade panel and the admin page read. Loading it later would mean a header without the wallet for a moment and a second render of everything that depends on the session.
- Measured on 2026-12-20 (JS downloaded on the first load of the Index list): 1,211 KB (361 KB gzip) before, 1,132 KB (345 KB gzip) after, the largest chunk from 1,046 KB to 393 KB. Most of the remaining weight is what the first render needs: viem/wagmi, React, RainbowKit.

## A busy API is not a signed-out user (2026-12-20)

Found by the layout test: sixty pages in a row pass the API's 300 requests per minute, and a 429 on `/v1/session` made the app show a signed-in owner as signed out (the admin page became a 404, RainbowKit would ask for a new signature). Now:

- a busy API (429, 503) on `/v1/session` or `/v1/me/wallets` keeps the status "loading" and the read is retried at the pace of `Retry-After`, up to ten times (`src/session/siweStatus.ts`); a session already known stays while a refetch is rate limited; only an unreachable API turns authentication off, as before;
- while the wallet reconnects after a reload or the session loads (`signInPending`), the header, the portfolio and the trade panel don't ask to sign in, and `/admin` shows "loading" instead of flashing the 404.

## Static hosting (2026-12-20)

`npm run build --workspace @oam/web` gives static files in `apps/web/dist/`, served by any static host over HTTPS (the API's `__Host-` session cookie is `Secure`). No host is chosen yet; the build carries what the common ones need:

- **Fallback to `index.html`.** The routes exist only in the browser (`BrowserRouter`): opening `/admin` or `/index/0x…` directly, or reloading them, must return `index.html`, not a 404. `apps/web/public/_redirects` (copied into `dist/`) does it on Netlify and Cloudflare Pages; `apps/web/deploy/nginx.conf` is the same for a self-hosted nginx, with HTTPS and the redirect from port 80. Asset paths are absolute (`/assets/…`), so nested routes load the right files; the app is served from the root of its domain.
- **Chunks of an older deploy.** Chunk names carry a hash, and a page opened before a deploy asks for chunks that no longer exist when it opens a page it hasn't loaded yet. nginx answers 404 for a missing `/assets/*` file instead of `index.html`; on any host Vite then reports `vite:preloadError`, and `src/main.tsx` reloads the page once (at most once every 10 s, so a chunk that is really missing shows its error instead of looping). Checked on 2026-12-20 with the production build behind a local server applying the nginx rules: deep links, a 404 for a missing chunk, and a "new deploy" with a renamed chunk switched under an open page, which reloaded once and loaded the new chunk.
- Security headers: next section. Environment variables: `apps/web/.env.example`, a reference of every variable with a public deployment example.

## Security headers (2026-12-20)

The production build carries its own headers, computed by `apps/web/deploy/securityHeaders.ts` from the same `VITE_*` variables as the bundle, so the policy always allows exactly the API and the RPCs the app talks to. `vite build` writes them for the host (`apps/web/deploy/headersPlugin.ts`): `dist/_headers` for Netlify and Cloudflare Pages, `deploy/generated/security-headers.conf` (not in git, never public) for the `include` in `deploy/nginx.conf`; `vite preview` sends the same. `npm run dev` sends none: Vite's dev server needs an inline script and its own websocket.

- **What the app really loads**, checked on 2026-12-20 on the production build: no inline script and no `eval`, so `script-src 'self'`; `<style>` elements created at runtime by React 19 and RainbowKit's modal, so `style-src 'self' 'unsafe-inline'` (a nonce needs a server per request); `data:` icons; network only to the site, the API and the RPCs. `enhanced-provider.rainbow.me` (off without a `process.env` key) and IPFS/Arweave (ENS avatars, not shown) are in the bundle but never contacted.
- **`connect-src`** = the site, the origin of `VITE_API_URL` and of every `VITE_RPC_URL_<chainId>` (origin only: an RPC key in the path never reaches the header), plus WalletConnect's relay, RPC and telemetry when `VITE_WALLETCONNECT_PROJECT_ID` is set, with its Verify iframe in `frame-src`. From Reown's CSP page, without the hosts of their AppKit modal, which we don't use.
- **The rest**: `frame-ancestors 'none'` and `X-Frame-Options: DENY` (no framing of the "sign" buttons), `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Strict-Transport-Security: max-age=31536000` (browsers ignore it over http://; no `includeSubDomains` or `preload`, hard to undo).
- **Ready for a public chain, deployed or not yet.** A build whose RPCs include any chain other than anvil and the fork is a public build: `vite build` fails unless the API and every RPC are `https://` (or `wss://`), `VITE_DEV_WALLETS` isn't `true` and `VITE_DEFAULT_CHAIN_ID` is a chain the build serves, naming the variable to fix, so an http endpoint (mixed content), a local RPC left in the configuration, the test wallets or a default chain left at anvil by `.env.production` never ship. Checked with a simulated Sepolia build: refused with an http API, refused with the local RPCs left in, accepted with https endpoints and WalletConnect.
- **First deploy in Report-Only.** `CSP_REPORT_ONLY=true npm run build` sends `Content-Security-Policy-Report-Only`: violations are reported in the console without blocking. WalletConnect can be checked only with a real project id: switch to the enforcing policy once it works.
- **Test**: `apps/web/e2e/csp.e2e.ts` (Playwright project `production`, which builds and starts `vite preview` by itself) uses the app under the real policy and fails on any violation, then checks that an injected inline script doesn't run and a request outside `connect-src` is blocked. Violations are caught in the page with `securitypolicyviolation`: Chrome's own CSP errors don't reach the console readers.

## API types (2026-12-14)

The front-end's API types are generated from `apps/api/openapi.json`, and calls go through `openapi-fetch`, rather than zod schemas rewritten in the front-end. The OpenAPI document is already generated from the API's zod schemas and checked in the pre-commit, so the contract has a single source; the backend already validates its responses, so a second validation in the browser would only add weight. `bigint` and decimal values arrive as strings and are converted in one place, `apps/web/src/api/units.ts`, because the unit depends on the field.

The generator is our own script (`apps/web/scripts/generate-api-types.ts`) rather than `openapi-typescript`, because that tool builds its output with the TypeScript compiler's JavaScript API, which TypeScript 7 (the repo's compiler) no longer has. It writes the same `paths` / `components` shape `openapi-fetch` expects, handles only the JSON Schema keywords the API's zod schemas produce, and fails on any other one. The generated file is committed; `npm run check-api-types` and the pre-commit hook block a new `openapi.json` without regenerated types.
