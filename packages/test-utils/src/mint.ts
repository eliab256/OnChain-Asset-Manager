// A real mint on plain anvil (31337), built with @oam/sdk (shared by the indexer and API tests): Router.buyExactUsdcAmountOfShares, as a user does it.
// On 31337 tokens, feeds and the Universal Router are mocks, so prepareMint first refreshes the feeds (they go stale
// after 1h15m of chain time, and --load-state moves the clock to now) and gives the mock router rates and liquidity,
// as packages/sdk/test/helpers/chain.ts does. Every transaction mines a block (anvil automine).
import { indexManagerAbi, protocolAddresses } from "@oam/abi";
import { Erc20Manager, IndexManager, IndexManagerCalls, PriceFeedReads, RouterManager, anvil, type MethodParameters } from "@oam/sdk";
export type { MethodParameters } from "@oam/sdk";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  http,
  keccak256,
  parseAbi,
  stringToHex,
  type Account,
  type Address,
  type Hex,
  type TransactionReceipt,
  type Transport,
  type TypedDataDefinition,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ANVIL_CHAIN_ID } from "./anvil.js";

// Anvil dev key 0, the deployer: owner of nothing in the protocol, it only signs the calls to the mocks.
// Public test value, not a secret.
const DEPLOYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
/** The buyers of the tests: keys derived from a label, so they hold nothing from the deploy. */
const BUYER_KEYS = {
  buyer: keccak256(stringToHex("oam-indexer-live-test:buyer")),
  other: keccak256(stringToHex("oam-indexer-live-test:other")),
} as const;
export type Buyer = keyof typeof BUYER_KEYS;
/**
 * The keepers of the deploy: forge's makeAddr("rebalancer") / makeAddr("feeCollector") of HelperConfig, whose key is
 * keccak256 of the label. Public test values, not secrets. DeployPeriphery gives them REBALANCER_ROLE and FEE_COLLECTOR_ROLE.
 */
const KEEPER_KEYS = {
  rebalancer: keccak256(stringToHex("rebalancer")),
  feeCollector: keccak256(stringToHex("feeCollector")),
} as const;
export type Keeper = keyof typeof KEEPER_KEYS;
/** Slippage tolerance of the buy, in the Router's scale (the SDK tests use the same value). */
const TOLERANCE = 30_000n;
const RATE_PRECISION = 10n ** 18n;

const mintableAbi = parseAbi(["function mint(address to, uint256 amount)"]);
const mockFeedAbi = parseAbi(["function latestAnswer() view returns (int256)", "function updateAnswer(int256 answer)"]);
const mockUniversalRouterAbi = parseAbi(["function setExchangeRate(address tokenIn, address tokenOut, uint256 rate)"]);

export type Minter = {
  publicClient: ReturnType<typeof createPublicClient>;
  testClient: ReturnType<typeof createTestClient>;
  /** The Index that receives the mints: the first initialized one of the IndexManager. */
  index: Address;
  /** Address of a buyer. */
  addressOf: (who: Buyer) => Address;
  /** Address of a keeper. */
  keeperOf: (who: Keeper) => Address;
  /** An EIP-712 signature of a buyer (the backend's typed data of @oam/sdk: LinkWallets, DeclareTransferCost). No transaction. */
  signTypedData: (who: Buyer, typedData: TypedDataDefinition) => Promise<Hex>;
  /** The mock feed of `asset` answers `num / den` times its current price, and the mock router follows: 2+ blocks. Returns the feed update. */
  movePrice: (asset: Address, num: bigint, den: bigint) => Promise<TransactionReceipt>;
  /** A new round of a mock feed with the same answer (a fresh updatedAt): 1 transaction, 1 block. */
  refreshFeed: (feed: Address) => Promise<TransactionReceipt>;
  /** A buy of "buyer" and a price move of `asset` in the same block (automine off for it). */
  mintAndMovePriceInOneBlock: (usdcAmount: bigint, asset: Address, num: bigint, den: bigint) => Promise<{ mint: TransactionReceipt; price: TransactionReceipt }>;
  /** Sends a call built by the SDK from a keeper: 1 transaction, 1 block. Throws if it reverts. */
  sendAsKeeper: (who: Keeper, call: MethodParameters) => Promise<TransactionReceipt>;
  /** Sends a call built by the SDK from the impersonated MultiSig: 1 transaction, 1 block. Throws if it reverts. */
  sendAsMultiSig: (call: MethodParameters) => Promise<TransactionReceipt>;
  /** Moves the chain's clock forward by `seconds` (one block), then refreshes the mock feeds, which go stale after 1h15m. */
  timeTravel: (seconds: bigint) => Promise<void>;
  /** The two assets of the Index, checksummed as the contracts return them. */
  assets: { asset0: Address; asset1: Address };
  /** Funds `who` (default "buyer") with `usdcAmount`, approves the Index and buys: 3 transactions, 3 blocks. Returns the buy's receipt. */
  mint: (usdcAmount: bigint, who?: Buyer) => Promise<TransactionReceipt>;
  /** ERC20 transfer of `shares` (18 decimals) of the Index from `from` to `to`: 1 transaction, 1 block. */
  transferShares: (from: Buyer, to: Address, shares: bigint) => Promise<TransactionReceipt>;
  /** Sells `shares` of `who` for USDC through the Router (Router.sellExactAmountOfSharesForUsdc): 1 transaction, 1 block. */
  redeem: (shares: bigint, who?: Buyer) => Promise<TransactionReceipt>;
  /** ERC20 approve of the Index's shares from `owner` to `spender`: 1 transaction, 1 block. */
  approveShares: (owner: Buyer, spender: Address, shares: bigint) => Promise<TransactionReceipt>;
  /** ERC20 transferFrom of the Index's shares sent by `spender`, from `owner` to `to`: 1 transaction, 1 block. */
  transferSharesFrom: (spender: Buyer, owner: Address, to: Address, shares: bigint) => Promise<TransactionReceipt>;
};

/**
 * Clients, the Index and the mocks set up for a buy. Take the evm_snapshot before calling it: its transactions are test state.
 * @param rpcUrl The anvil of the tests (TEST_RPC_URL).
 */
export async function prepareMint(rpcUrl: string): Promise<Minter> {
  const transport = http(rpcUrl, { retryCount: 0 });
  // cacheTime 0: evm_revert rewinds the chain, a cached block number would point past the head.
  const publicClient = createPublicClient({ chain: anvil, transport, cacheTime: 0 });
  const testClient = createTestClient({ chain: anvil, mode: "anvil", transport });
  const deployer = createWalletClient({ chain: anvil, transport, account: privateKeyToAccount(DEPLOYER_KEY) });
  const buyers = {
    buyer: createWalletClient({ chain: anvil, transport, account: privateKeyToAccount(BUYER_KEYS.buyer) }),
    other: createWalletClient({ chain: anvil, transport, account: privateKeyToAccount(BUYER_KEYS.other) }),
  };
  const keepers = {
    rebalancer: createWalletClient({ chain: anvil, transport, account: privateKeyToAccount(KEEPER_KEYS.rebalancer) }),
    feeCollector: createWalletClient({ chain: anvil, transport, account: privateKeyToAccount(KEEPER_KEYS.feeCollector) }),
  };
  const { indexManager, router, priceFeedManager, usdc } = protocolAddresses[ANVIL_CHAIN_ID];

  async function send(wallet: WalletClient<Transport, typeof anvil, Account>, call: MethodParameters): Promise<TransactionReceipt> {
    const hash = await wallet.sendTransaction({ to: call.to, data: call.calldata, value: call.value, chain: anvil, account: wallet.account });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`transaction to ${call.to} reverted (${hash})`);
    return receipt;
  }
  const mintMock = (token: Address, to: Address, amount: bigint) =>
    send(deployer, { to: token, calldata: encodeFunctionData({ abi: mintableAbi, functionName: "mint", args: [to, amount] }), value: 0n });

  const first = (await publicClient.readContract(IndexManagerCalls.initializedIndexesRead(indexManager)))[0];
  if (first === undefined) throw new Error("no initialized Index on anvil: run make snapshot or make dev");
  // A typed const: the narrowing of `first` does not reach the closures below.
  const index: Address = first;
  const reads = IndexManager.snapshotReads(index);
  const [asset0, asset1, universalRouter] = await Promise.all([
    publicClient.readContract(reads[0]),
    publicClient.readContract(reads[1]),
    publicClient.readContract({ address: indexManager, abi: indexManagerAbi, functionName: "getUniswapUniversalRouter" }),
  ]);
  for (const wallet of [...Object.values(buyers), ...Object.values(keepers)]) await testClient.setBalance({ address: wallet.account.address, value: 10n ** 20n });

  // Feeds: the same answer with a fresh timestamp. Again after every jump in time (timeTravel).
  const tokens = [usdc, asset0, asset1];
  async function refreshFeeds(): Promise<void> {
    for (const asset of tokens) {
      const { feed } = await publicClient.readContract(PriceFeedReads.feedConfigRead({ priceFeedManager, asset }));
      const answer = await publicClient.readContract({ address: feed, abi: mockFeedAbi, functionName: "latestAnswer" });
      await send(deployer, { to: feed, calldata: encodeFunctionData({ abi: mockFeedAbi, functionName: "updateAnswer", args: [answer] }), value: 0n });
    }
  }
  await refreshFeeds();

  // The MultiSig holds ASSET_MANAGER_ROLE (weights proposals and cancels): a contract, so it is impersonated rather than
  // driven through its 2-of-3 flow, which step 15 tests on its own.
  const { multiSigWallet } = protocolAddresses[ANVIL_CHAIN_ID];
  await testClient.impersonateAccount({ address: multiSigWallet });
  await testClient.setBalance({ address: multiSigWallet, value: 10n ** 20n });
  const multiSig = createWalletClient({ chain: anvil, transport, account: multiSigWallet });

  // Mock router: rates from the PriceFeedManager prices, and liquidity of every token. Again after every price move.
  async function syncRouter(): Promise<void> {
    const info = await Promise.all(
      tokens.map(async (token) => ({
        token,
        decimals: await publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
        price: await publicClient.readContract(PriceFeedReads.priceRead({ priceFeedManager, asset: token })),
      })),
    );
    for (const tokenIn of info) {
      for (const tokenOut of info) {
        if (tokenIn.token === tokenOut.token) continue;
        const rate = (tokenIn.price * 10n ** BigInt(tokenOut.decimals) * RATE_PRECISION) / (tokenOut.price * 10n ** BigInt(tokenIn.decimals));
        await send(deployer, {
          to: universalRouter,
          calldata: encodeFunctionData({ abi: mockUniversalRouterAbi, functionName: "setExchangeRate", args: [tokenIn.token, tokenOut.token, rate] }),
          value: 0n,
        });
      }
      const liquidity = 10n ** BigInt(tokenIn.decimals + 12);
      const balance = await publicClient.readContract(Erc20Manager.balanceOfRead({ token: tokenIn.token, owner: universalRouter }));
      if (balance < liquidity) await mintMock(tokenIn.token, universalRouter, liquidity - balance);
    }
  }
  await syncRouter();

  /** The updateAnswer call that moves the mock feed of `asset` to `num / den` of its current answer. */
  async function priceMoveCall(asset: Address, num: bigint, den: bigint): Promise<MethodParameters> {
    const { feed } = await publicClient.readContract(PriceFeedReads.feedConfigRead({ priceFeedManager, asset }));
    const answer = await publicClient.readContract({ address: feed, abi: mockFeedAbi, functionName: "latestAnswer" });
    return { to: feed, calldata: encodeFunctionData({ abi: mockFeedAbi, functionName: "updateAnswer", args: [(answer * num) / den] }), value: 0n };
  }

  async function movePrice(asset: Address, num: bigint, den: bigint): Promise<TransactionReceipt> {
    const receipt = await send(deployer, await priceMoveCall(asset, num, den));
    await syncRouter();
    return receipt;
  }

  async function refreshFeed(feed: Address): Promise<TransactionReceipt> {
    const answer = await publicClient.readContract({ address: feed, abi: mockFeedAbi, functionName: "latestAnswer" });
    return send(deployer, { to: feed, calldata: encodeFunctionData({ abi: mockFeedAbi, functionName: "updateAnswer", args: [answer] }), value: 0n });
  }

  async function mintAndMovePriceInOneBlock(usdcAmount: bigint, asset: Address, num: bigint, den: bigint): Promise<{ mint: TransactionReceipt; price: TransactionReceipt }> {
    const buyer = buyers.buyer;
    await mintMock(usdc, buyer.account.address, usdcAmount);
    await send(buyer, Erc20Manager.approveCallParameters({ token: usdc, spender: index, amount: usdcAmount }));
    const priceCall = await priceMoveCall(asset, num, den);
    const buyCall = RouterManager.buyCallParameters({ router, index, usdcAmount, tolerance: TOLERANCE });
    // Automine off for one block: both transactions wait in the mempool, then one evm_mine puts them in the same block.
    // The gas is explicit, because an estimate against the pending state is not needed and the buy reverts on none.
    await testClient.setAutomine(false);
    try {
      const priceHash = await deployer.sendTransaction({ to: priceCall.to, data: priceCall.calldata, chain: anvil, account: deployer.account, gas: 200_000n });
      const mintHash = await buyer.sendTransaction({ to: buyCall.to, data: buyCall.calldata, chain: anvil, account: buyer.account, gas: 3_000_000n });
      await testClient.mine({ blocks: 1 });
      const price = await publicClient.waitForTransactionReceipt({ hash: priceHash });
      const mint = await publicClient.waitForTransactionReceipt({ hash: mintHash });
      if (price.status !== "success" || mint.status !== "success") throw new Error("the mint or the price move of the shared block reverted");
      if (price.blockNumber !== mint.blockNumber) throw new Error("the mint and the price move landed in different blocks");
      return { mint, price };
    } finally {
      await testClient.setAutomine(true);
      await syncRouter();
    }
  }

  async function mint(usdcAmount: bigint, who: Buyer = "buyer"): Promise<TransactionReceipt> {
    const buyer = buyers[who];
    await mintMock(usdc, buyer.account.address, usdcAmount);
    await send(buyer, Erc20Manager.approveCallParameters({ token: usdc, spender: index, amount: usdcAmount }));
    return send(buyer, RouterManager.buyCallParameters({ router, index, usdcAmount, tolerance: TOLERANCE }));
  }

  function transferShares(from: Buyer, to: Address, shares: bigint): Promise<TransactionReceipt> {
    const calldata = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, shares] });
    return send(buyers[from], { to: index, calldata, value: 0n });
  }

  function redeem(shares: bigint, who: Buyer = "buyer"): Promise<TransactionReceipt> {
    return send(buyers[who], RouterManager.sellCallParameters({ router, index, sharesAmount: shares, tolerance: TOLERANCE }));
  }

  function approveShares(owner: Buyer, spender: Address, shares: bigint): Promise<TransactionReceipt> {
    const calldata = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, shares] });
    return send(buyers[owner], { to: index, calldata, value: 0n });
  }

  function transferSharesFrom(spender: Buyer, owner: Address, to: Address, shares: bigint): Promise<TransactionReceipt> {
    const calldata = encodeFunctionData({ abi: erc20Abi, functionName: "transferFrom", args: [owner, to, shares] });
    return send(buyers[spender], { to: index, calldata, value: 0n });
  }

  return {
    publicClient,
    testClient,
    index,
    addressOf: (who) => buyers[who].account.address,
    keeperOf: (who) => keepers[who].account.address,
    signTypedData: (who, typedData) => buyers[who].signTypedData({ ...typedData, account: buyers[who].account }),
    movePrice,
    refreshFeed,
    mintAndMovePriceInOneBlock,
    sendAsKeeper: (who, call) => send(keepers[who], call),
    sendAsMultiSig: (call) => send(multiSig, call),
    async timeTravel(seconds) {
      await testClient.increaseTime({ seconds: Number(seconds) });
      await testClient.mine({ blocks: 1 });
      await refreshFeeds();
    },
    assets: { asset0, asset1 },
    mint,
    transferShares,
    redeem,
    approveShares,
    transferSharesFrom,
  };
}
