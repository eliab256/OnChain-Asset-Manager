//SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IPriceFeedManager} from "../src/Interface/IPriceFeedManager.sol";
import {DeploymentFile} from "./DeploymentFile.sol";
import {CodeConstants} from "./CodeConstants.sol";
import {AssetTokenMock} from "../test/mocks/AssetTokenMock.sol";
import {UniversalRouterMock} from "../test/mocks/UniversalRouterMock.sol";

/**
 * @notice Aligns the UniversalRouterMock of the anvil deployment with the PriceFeedManager prices and
 *         gives it the output liquidity it needs, so buys and sells through the Router can swap.
 * @dev The deploy leaves the mock with no exchange rates and no balances: every swap would revert with
 *      `UniversalRouterMock__RateNotSet` or `UniversalRouterMock__InsufficientOutputBalance`. Same setup as
 *      `syncRouter` of `packages/test-utils/src/mint.ts`. Idempotent: rates are overwritten with the same
 *      values and liquidity is minted only up to the target.
 */
contract SyncMockSwapRouter is Script, CodeConstants {
    error SyncMockSwapRouter__UnsupportedChain(uint256 chainId);
    error SyncMockSwapRouter__DeploymentFileNotFound(string path);

    /// @dev Decimals added to a token's own decimals to get the liquidity target, i.e. 1e12 whole tokens.
    uint256 private constant LIQUIDITY_EXTRA_DECIMALS = 12;

    ////////////////////////////////////////////////////////////////////
    ///////////////////////////// entry point //////////////////////////
    ////////////////////////////////////////////////////////////////////

    /**
     * @notice Sets the mock exchange rate of every ordered pair of priced tokens and tops up the mock's
     *         balance of each of them to 10**(decimals + 12) base units (1e12 whole tokens).
     * @dev Tokens: `.config.usdc` and `.mocks.<SYMBOL>.token` for every key under `.mocks` of
     *      `deployments/31337.json`; mock router `.config.universalRouter`, PriceFeedManager
     *      `.priceFeedManager.proxy`. A token with no feed registered in the PriceFeedManager is skipped
     *      (LINK and COMP get one only when an Index uses them). Prices come from `getPrice`, so the
     *      feeds must be fresh (`make refresh-feeds` after `--load-state`), otherwise it reverts with
     *      `PriceFeedManager__PriceIsStale`. Needs `--broadcast --private-key` of the deployer, who mints
     *      the mocks. Reverts with SyncMockSwapRouter__UnsupportedChain outside ANVIL_CHAIN_ID and with
     *      SyncMockSwapRouter__DeploymentFileNotFound if nothing is deployed.
     */
    function run() external {
        if (block.chainid != ANVIL_CHAIN_ID) {
            revert SyncMockSwapRouter__UnsupportedChain(block.chainid);
        }
        string memory path = DeploymentFile.getPath();
        if (!vm.exists(path)) {
            revert SyncMockSwapRouter__DeploymentFileNotFound(path);
        }
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(path);
        UniversalRouterMock router = UniversalRouterMock(vm.parseJsonAddress(json, ".config.universalRouter"));
        IPriceFeedManager priceFeedManager = IPriceFeedManager(vm.parseJsonAddress(json, ".priceFeedManager.proxy"));

        (address[] memory tokens, uint256[] memory decimals, uint256[] memory prices) =
            _readPricedTokens(json, priceFeedManager);

        vm.startBroadcast();
        for (uint256 i = 0; i < tokens.length; i++) {
            for (uint256 j = 0; j < tokens.length; j++) {
                if (i == j) continue;
                _setRate(router, tokens[i], tokens[j], prices[i] * 10 ** decimals[j], prices[j] * 10 ** decimals[i]);
            }
            _topUpLiquidity(address(router), tokens[i], decimals[i]);
        }
        vm.stopBroadcast();
    }

    ////////////////////////////////////////////////////////////////////
    /////////////////////////////// helpers ////////////////////////////
    ////////////////////////////////////////////////////////////////////

    /**
     * @notice Reads USDC and every mock token of the deployment file, with decimals and USD price.
     * @dev Tokens with no feed registered in the PriceFeedManager are left out and logged. The returned
     *      arrays are parallel and trimmed to the priced tokens.
     * @param _json The content of `deployments/31337.json`.
     * @param _priceFeedManager The PriceFeedManager proxy.
     * @return The priced tokens, USDC first.
     * @return The decimals of each token.
     * @return The USD price of each token, with 18 decimals.
     */
    function _readPricedTokens(string memory _json, IPriceFeedManager _priceFeedManager)
        internal
        view
        returns (address[] memory, uint256[] memory, uint256[] memory)
    {
        string[] memory symbols = vm.parseJsonKeys(_json, ".mocks");
        address[] memory tokens = new address[](symbols.length + 1);
        uint256[] memory decimals = new uint256[](symbols.length + 1);
        uint256[] memory prices = new uint256[](symbols.length + 1);

        uint256 count = 0;
        for (uint256 i = 0; i <= symbols.length; i++) {
            string memory symbol = i == 0 ? "USDC" : symbols[i - 1];
            address token = i == 0
                ? vm.parseJsonAddress(_json, ".config.usdc")
                : vm.parseJsonAddress(_json, string.concat(".mocks.", symbol, ".token"));

            if (_priceFeedManager.getPriceFeedConfig(token).feed == address(0)) {
                console.log(string.concat(symbol, " ", vm.toString(token), " skipped: no price feed registered"));
                continue;
            }
            tokens[count] = token;
            decimals[count] = IERC20Metadata(token).decimals();
            prices[count] = _priceFeedManager.getPrice(token);
            console.log(
                string.concat(symbol, " ", vm.toString(token), " price (18 decimals) ", vm.toString(prices[count]))
            );
            count++;
        }

        // Trim the arrays to the priced tokens.
        assembly {
            mstore(tokens, count)
            mstore(decimals, count)
            mstore(prices, count)
        }
        return (tokens, decimals, prices);
    }

    /**
     * @notice Sets the mock exchange rate of one ordered pair.
     * @dev rate = priceIn * 10**decOut * RATE_PRECISION / (priceOut * 10**decIn), the formula of `syncRouter`,
     *      so `amountOut = amountIn * rate / RATE_PRECISION` converts base units of tokenIn into base units of
     *      tokenOut at the oracle price. Must run inside a broadcast.
     * @param _router The UniversalRouterMock.
     * @param _tokenIn The input token.
     * @param _tokenOut The output token.
     * @param _numerator priceIn (18 decimals) * 10**decOut.
     * @param _denominator priceOut (18 decimals) * 10**decIn.
     */
    function _setRate(
        UniversalRouterMock _router,
        address _tokenIn,
        address _tokenOut,
        uint256 _numerator,
        uint256 _denominator
    ) internal {
        uint256 rate = _numerator * _router.RATE_PRECISION() / _denominator;
        _router.setExchangeRate(_tokenIn, _tokenOut, rate);
        console.log(
            string.concat(
                "rate ",
                IERC20Metadata(_tokenIn).symbol(),
                " -> ",
                IERC20Metadata(_tokenOut).symbol(),
                " (1e18 scale) ",
                vm.toString(rate)
            )
        );
    }

    /**
     * @notice Mints to the mock router the shortfall of a token below 10**(decimals + 12) base units.
     * @dev A balance at or above the target is left untouched. USDC (MockUSDC) and the asset mocks
     *      (AssetTokenMock) share the permissionless `mint(address,uint256)`, called through AssetTokenMock
     *      as in FundAccounts. Must run inside a broadcast.
     * @param _router The UniversalRouterMock receiving the liquidity.
     * @param _token The token to top up.
     * @param _decimals The decimals of the token.
     */
    function _topUpLiquidity(address _router, address _token, uint256 _decimals) internal {
        uint256 target = 10 ** (_decimals + LIQUIDITY_EXTRA_DECIMALS);
        uint256 balance = IERC20Metadata(_token).balanceOf(_router);
        string memory symbol = IERC20Metadata(_token).symbol();

        if (balance < target) {
            AssetTokenMock(_token).mint(_router, target - balance);
            console.log(string.concat("router ", symbol, " topped up by ", vm.toString(target - balance)));
        } else {
            console.log(string.concat("router ", symbol, " liquidity ", vm.toString(balance), " already at target"));
        }
    }
}
