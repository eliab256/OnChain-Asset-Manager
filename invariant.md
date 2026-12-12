# Invariant Analysis

## Index.sol

### State invariants

1. **Supply–Reserve consistency**: if `totalSupply() > 0`, then `s_asset0Reserve > 0 && s_asset1Reserve > 0`. Shares can't exist without underlying reserves.

2. **Reserve–Balance consistency**: `s_asset0Reserve <= i_asset0.balanceOf(address(this))` and `s_asset1Reserve <= i_asset1.balanceOf(address(this))`. The accounting reserves can never exceed the token's actual balance.

3. **Weight sum**: `s_weight0 + s_weight1 == MAX_PERCENTAGE` (1_000_000). The weights must always add up to 100%.

4. **Pending weight sum**: if `s_weightUpdateExecutableAt > 0`, then `s_pendingWeight0 + s_pendingWeight1 == MAX_PERCENTAGE`.

5. **Weight bounds**: `s_weight0 > MIN_WEIGHT && s_weight0 < MAX_WEIGHT`, and the same for `s_weight1`. No weight can be 0% or 100%.

6. **Initialization monotonicity**: once `s_initialized` is `true`, it never goes back to `false`.

7. **No shares before initialization**: if `!s_initialized`, then `totalSupply() == 0`.

8. **Fee accumulation non-decreasing** (between collects): `s_totalFees` can only grow between two calls to `collectFees`. After `collectFees`, `s_totalFees == 0`.

9. **Fee percentage immutable in practice**: `s_feePercentage` is set in the constructor and never changed.

10. **Shares value solvency**: the total USD value of the reserves (`getAssetsUsdValue().totalUsdValue`) must be ≥ the theoretical value of `totalSupply()` (up to the rebalance slippage).

11. **Decimal standard invariant**: `i_decimals0 <= DECIMALS_STANDARD`, `i_decimals1 <= DECIMALS_STANDARD` and `i_decimalsUsdc <= DECIMALS_STANDARD`. Otherwise `_convertToDecimalStandard` reverts.

12. **Mint increases supply and reserves**: after `mintShares`, `totalSupply()` and both reserves must grow (or stay the same if `sharesToMint == 0` → revert).

13. **Redeem decreases supply and reserves**: after `redeem`, `totalSupply()` and at least one reserve must go down.

14. **Rebalance preserves total value**: after `rebalanceIndex`, `totalAssetUsdValueBefore - totalAssetUsdValueAfter <= swappedUsdValue * REBALANCE_SWAP_SLIPPAGE / MAX_PERCENTAGE`, where `swappedUsdValue` is the oracle value of the asset sold. The rebalance swap has `amountOutMinimum` = output expected from the oracle minus `REBALANCE_SWAP_SLIPPAGE`.

15. **Rebalance preserves total supply**: `rebalanceIndex` neither mints nor burns shares; `totalSupply()` stays the same.

16. **Weight update delay**: `executeWeightUpdate` can be called only if `s_weightUpdateExecutableAt > 0` and `s_weightUpdateExecutableAt <= block.timestamp <= s_weightUpdateExecutableAt + WEIGHT_UPDATE_EXECUTION_WINDOW`. `cancelWeightUpdate` always resets the pending weights and the timestamp.
16b. **Weight update and inner rebalance**: after applying the weights, `executeWeightUpdate` tries the rebalance. `Index__RebalanceNotNeeded` → `WeightsUpdateRebalanceSkipped`; another custom error → `WeightsUpdateRebalanceFailed(reasonData)` with the weights applied; a common error (revert data under 4 bytes, out-of-gas included, `Error(string)`, `Panic(uint256)`, see `src/libraries/RevertData.sol`) reverts the whole execution with the same revert data, so target weights, pending weights and timestamp stay unchanged (since 2026-10-28).

17. **No double pending**: `proposeUpdateWeights` reverts if there's already a pending update that isn't executable yet (`s_weightUpdateExecutableAt != 0 && block.timestamp < s_weightUpdateExecutableAt`).

18. **collectFees drains exactly s_totalFees**: after `collectFees`, the amount transferred == the pre-call value of `s_totalFees`, and `s_totalFees == 0`.

19. **Price feed freshness**: the Index reads prices only for asset0, asset1 and USDC, with the internal helper `_getPrice`, which delegates to `PriceFeedManager.getPrice`, which reverts if the feed isn't registered, `answer <= 0`, `answeredInRound < roundId` or `block.timestamp - updatedAt > maxDelay` of the feed.


20. **Index manager fixed at creation**: `i_indexManager` is the constructor's `_indexManager` parameter (never zero, `Index__ZeroAddress`) and never changes. The `IndexFactory` always passes its own caller, so for every index created with `IndexManager.createIndex`, `getIndexManager() == address(indexManager)` holds.
---

## IndexManager.sol

### State invariants

1. **Index uniqueness**: for every sorted pair `(asset0, asset1)` there's at most one index: `s_getIndex[asset0][asset1]` is set once and never overwritten.

2. **Bidirectional mapping consistency**: if `s_getIndex[a0][a1] == index`, then `s_indexAssets[index] == (a0, a1)` and `s_isIndex[index] == true`.

3. **isIndex monotonicity**: once `s_isIndex[addr] = true`, it never goes back to `false`.

4. **isInitialized monotonicity**: once `s_isInitialized[addr] = true`, it never goes back to `false`.

5. **Initialization requires isIndex**: `s_isInitialized[addr] == true` implies `s_isIndex[addr] == true`.

6. **deployedIndexes ⊇ initializedIndexes**: every address in `s_initializedIndexes` is also in `s_deployedIndexes`.

7. **No duplicate in deployedIndexes**: every address appears at most once in `s_deployedIndexes` (guaranteed by the `IndexAlreadyExists` check).

8. **No duplicate in initializedIndexes**: every address appears at most once in `s_initializedIndexes` (guaranteed by the `IndexAlreadyInitialized` check).

9. **USDC exclusion**: no index can have `i_usdc` as asset0 or asset1.

10. **Fee percentage bounds**: every index created has `MIN_FEES_PERCENTAGE <= feePercentage <= MAX_FEES_PERCENTAGE`.

11. **Weight sum at creation**: for every index created, `asset0.weightPercentage + asset1.weightPercentage == MAX_WEIGHT`.

12. **Single Router proxy**: `i_router` is the ERC1967 proxy created in the constructor, it never changes, and every Index saves it as the immutable `i_router` (readable with `getRouter()`). An upgrade of the Router (only through the `TimelockController`) applies to every index, the ones already created included.

13. **Single SwapManager proxy**: `i_swapManager` is the ERC1967 proxy created in the constructor, it never changes, and it's the same address passed to every Index (`Index.i_swapManager == IndexManager.getSwapManagerAddress()`). The proxy's owner is the IndexManager.

14. **totalFeesCollected monotonicity**: `s_totalFeesCollected` can only grow (never decremented).

15. **totalFeesCollected consistency**: `s_totalFeesCollected == Σ` of every `feeAmount` collected successfully from the single indexes.

16. **sortAssets determinism**: `_sortAssets(a, b) == _sortAssets(b, a)` and always `token0 < token1` (internal function of the IndexManager).

17. **No self-pair index**: `createIndex` reverts if `_assetA.asset == _assetB.asset`.

18. **ERC20 validation**: the PriceFeedManager does it in `registerPriceFeed`: the asset must answer `symbol()` with data (`PriceFeedManager__InvalidAsset`) and `decimals()` with a value ≤ 18 (`PriceFeedManager__InvalidAssetDecimals`). Since `createIndex` requires a registered feed for both assets (invariant 19), every asset of an index has been validated.

19. **Price feed registration**: `createIndex` reverts if asset0, asset1 or USDC have no feed registered in the PriceFeedManager.

20. **Rebalance/fee collection non-reverting batch**: rebalance, execution of weights and fee collection (single and multiple variants, all through `_tryIndexAction`) don't revert if an index fails with a custom error: they emit `IndexActionFailed(index, caller, action, reasonData)` with the original revert data. The multiple variants also absorb common errors (revert data under 4 bytes, out-of-gas included, `Error(string)`, `Panic(uint256)`); the single variants, on a common error, revert with the same revert data and don't emit `IndexActionFailed` (since 2026-10-27). The multiple variants revert only if an address in the list isn't an initialized index.

21. **Proxy upgrade timelock**: SwapManager, PriceFeedManager and Router have as `upgrader` (`UpgraderAuth`, ERC-7201 storage `onchainassetmanager.storage.UpgraderAuth`) the `TimelockController` passed to the IndexManager's constructor (never zero, `IndexManager__ZeroAddress`). Only the upgrader can call `upgradeToAndCall`: IndexManager, owner, admin or anyone else get `UpgraderAuth__Unauthorized(caller)`. Every upgrade therefore needs `schedule` + a wait of at least `getMinDelay()` (2 days) + `execute` by the MultiSig; `cancel` is possible until it's executed. The upgrader has no setter: it changes only with an upgrade. The IndexManager no longer has upgrade functions.


22. **Indexes created only through the factory**: `i_indexFactory` is fixed in the constructor (it must have code, `IndexManager__InvalidIndexFactory`) and never changes. `createIndex` deploys every index with `IIndexFactory.deployIndex`, and the IndexManager doesn't embed the Index's bytecode. The index's address is the factory's CREATE2 with salt `keccak256(asset0, asset1)` and the IndexManager as caller.

---

## IndexFactory.sol

### State invariants

1. **Immutable creation code**: the two data contracts (`getCodePointers()`) are created in the constructor and their code is `0x00` followed by one half of the Index's initcode. Addresses and lengths are immutable, so `getIndexCreationCode()` always returns the same value (equal to the `type(Index).creationCode` passed at deploy).

2. **Inert data contracts**: the first byte of each data contract is `STOP`, so a direct call executes nothing and changes no state.

3. **Manager = caller**: `deployIndex` always passes `msg.sender` as the new Index's `_indexManager`. Anyone can call it, but gets an Index managed by themselves and not registered in the official IndexManager (`isIndexAddress == false`).

4. **Deterministic address per caller**: the address depends on factory, salt and initcode (which includes the caller as `_indexManager`). Different callers with the same parameters end up at different addresses, so nobody can take an official index's address in advance. Same caller and same salt twice: `IndexFactory__IndexDeployFailed`.

5. **No events and no mutable state**: the factory has no storage and emits no events; `IndexCreated` stays with the IndexManager.

6. **Size limits**: each data contract has at most 24,576 bytes of runtime (`SplitCode__DataTooLarge`). The rebuilt Index initcode must respect EIP-3860 (49,152 B) and the Index runtime EIP-170 (24,576 B), otherwise the CREATE2 fails with `IndexFactory__IndexDeployFailed`.
---

## Router.sol

### State invariants

1. **Storage and proxy**: indexManager and usdc live in the ERC-7201 storage `onchainassetmanager.storage.Router`, are set once by `initialize` (never zero) and stay the same after an upgrade. The implementation can't be initialized; only the upgrader (`TimelockController`) can call `upgradeToAndCall`. The Router has no owner.

2. **USDC consistency**: `getUsdc() == IIndexManager(getIndexManager()).getUsdc()`.

3. **Valid index gate**: every `buy/sell` operation requires the index to be initialized in `IndexManager`.

4. **Non-zero amount**: `buyExactUsdcAmountOfShares` and `sellExactAmountOfSharesForUsdc` revert if `_amount == 0`.

5. **Tolerance bounds**: `0 < _maxTolerance < 10_000`. Values out of range revert.

6. **Sufficient balance (buy)**: `buyExactUsdcAmountOfShares` reverts if `i_usdc.balanceOf(msg.sender) < _usdcAmount`.

7. **Sufficient balance (sell)**: `sellExactAmountOfSharesForUsdc` reverts if `index.balanceOf(msg.sender) < _sharesAmount`.

8. **Reentrancy protection**: no reentrant call is possible thanks to `ReentrancyGuard.nonReentrant`.

9. **Router is stateless**: besides the configuration written by `initialize` (and the state of the `ReentrancyGuard`), the Router keeps no mutable state of its own; it acts as a pure dispatcher.

10. **Preview consistency**: `getMinMintPreview` and `getMinRedeemPreview` return values consistent with the logic of `Index.minMintPreview` / `Index.minRedeemPreview` for the same inputs.

---

## SwapManager.sol

### State invariants

1. **Route registration completeness**: after `registerIndex`, all three routes (`ASSET0_USDC`, `ASSET1_USDC`, `ASSET0_ASSET1`) are set for that index.

2. **V4 route validity**: every registered V4 route has `currency0 != address(0) || currency1 != address(0)` (at least one non-zero currency).

3. **V3 route validity**: every registered V3 route has `v3Path.length >= 43`.

4. **Index registration check**: `buildSingleSwapParams` and `buildDoubleSwapParams` revert with `SwapManager__IndexNotRegistered` if the index has no registered routes.

5. **updateRoute requires prior registration**: `updateRoute` reverts if the index isn't registered.

6. **Route update atomicity**: `updateRoute` changes only the given `SwapType`; the other two routes stay the same.

7. **Command byte correctness**: for V4 routes, the command byte is `0x10` (`V4_SWAP`). For V3 routes, it's `0x00` (`V3_SWAP_EXACT_IN`).

8. **Token direction correctness (V4)**: if `tokenIn == currency0`, then `tokenOut == currency1`, and vice versa. The `zeroForOne` flag is consistent.

9. **Token direction correctness (V3)**: `tokenOut` is always taken from the last 20 bytes of `v3Path`.

10. **Double swap decomposition**: `buildDoubleSwapParams` produces `commands` and `inputs` such that `commands[i]` and `inputs[i]` match exactly `buildSingleSwapParams` with the respective parameters.

11. **Owner-only registration**: only the address with the right role (IndexManager) can call `registerIndex` and `updateRoute`.

11b. **Upgrade and storage**: only the upgrader (`TimelockController`) can call `upgradeToAndCall`; the owner (IndexManager) stays for the operational functions. The routes live in the ERC-7201 storage `onchainassetmanager.storage.SwapManager` and stay the same after an upgrade. The implementation can't be initialized (`_disableInitializers`) and `initialize` on the proxy is called only once.

12. **V3 input encoding**: the V3 input encodes `payerIsUser == false` and `amountOutMin` equal to the `_amountOutMinimum` passed (V4: `ExactInputSingleParams.amountOutMinimum`).

13. **V4 action count**: the decoded V4 input contains exactly 3 actions: `SWAP_EXACT_IN_SINGLE`, `SETTLE_ALL`, `TAKE_ALL`.

---

## PriceFeedManager.sol

### State invariants

1. **One feed per asset**: every asset has at most one `FeedConfig`; all the indexes with the same asset read the same feed.

2. **Valid configuration**: every registered feed has code, returned `answer > 0` at registration, has `decimals() <= 18`, and `0 < maxDelay <= MAX_FEED_DELAY_LIMIT`.

3. **Registered only once**: `registerPriceFeed` succeeds only if the asset doesn't already have a feed; every replacement goes through `proposePriceFeedUpdate` → `executePriceFeedUpdate`.

4. **Timelock on feeds**: `executePriceFeedUpdate` succeeds only if `executableAt <= block.timestamp <= executableAt + PRICE_FEED_UPDATE_EXECUTION_WINDOW`; the proposed feed is validated again at execution. After execute or cancel the proposal is reset.

5. **Permissions**: register/propose/execute/cancel need `ASSET_MANAGER_ROLE` on the IndexManager (owner); `upgradeToAndCall` only the upgrader (`TimelockController`).

6. **Normalized prices**: `getPrice` always returns the price with 18 decimals.

7. **Storage and proxy**: the configuration lives in the ERC-7201 storage `onchainassetmanager.storage.PriceFeedManager` and stays the same after an upgrade; the proxy is unique and its address is immutable in the IndexManager and in every Index.

