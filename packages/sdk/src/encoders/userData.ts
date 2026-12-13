// EIP-712 typed data of the personal data the backend keeps off-chain (docs/apis.md: linkWallets, declareTransferCost;
// apps/api/api.md §10). No contract verifies them: the domain has no verifyingContract, and the API checks the
// signatures by ECDSA recovery. Built here so that the front-end that asks for the signature and the API that checks it
// hash the same struct.
import { isHex, maxUint256, type Address, type Hex } from "viem";
import { InvalidDeadlineError, InvalidTxHashError, SameWalletError, ValueOutOfRangeError, ZeroAddressError } from "../errors.js";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Name of the EIP-712 domain of the backend's typed data. */
export const USER_DATA_DOMAIN_NAME = "OnChain Asset Manager";
/** Version of the EIP-712 domain of the backend's typed data. */
export const USER_DATA_DOMAIN_VERSION = "1";

/**
 * A wallet link holds on every chain (a key controls the same address everywhere: db.md), so its domain has no
 * chainId: one pair of signatures links the two wallets on all chains.
 */
export const USER_DATA_DOMAIN = { name: USER_DATA_DOMAIN_NAME, version: USER_DATA_DOMAIN_VERSION } as const;

export const LINK_WALLETS_TYPES = {
  LinkWallets: [
    { name: "walletA", type: "address" },
    { name: "walletB", type: "address" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export const DECLARE_TRANSFER_COST_TYPES = {
  DeclareTransferCost: [
    { name: "index", type: "address" },
    { name: "txHash", type: "bytes32" },
    { name: "recipient", type: "address" },
    { name: "pricePerShareUsd", type: "uint256" },
  ],
} as const;

/**
 * The two wallets in the order of the message: ascending by lowercase address, whatever order the caller gives. Both
 * wallets sign the same message, so the front-end can ask the two signatures in any order and the API rebuilds the same
 * struct from the pair.
 * @throws {ZeroAddressError} @throws {SameWalletError}
 */
export function sortWalletPair(walletA: Address, walletB: Address): [Address, Address] {
  if (walletA.toLowerCase() === ZERO_ADDRESS) throw new ZeroAddressError("linkWallets", "walletA");
  if (walletB.toLowerCase() === ZERO_ADDRESS) throw new ZeroAddressError("linkWallets", "walletB");
  const a = walletA.toLowerCase();
  const b = walletB.toLowerCase();
  if (a === b) throw new SameWalletError(walletA);
  return a < b ? [walletA, walletB] : [walletB, walletA];
}

/**
 * EIP-712 typed data `LinkWallets`, ready for `signTypedData` (viem) or `useSignTypedData` (wagmi). Each of the two
 * wallets signs this same message; `linkWallets` of the API wants both signatures. The deadline bounds the reuse of the
 * pair: the API refuses a deadline already passed or more than one hour ahead of its clock.
 * @throws {ZeroAddressError} @throws {SameWalletError} @throws {InvalidDeadlineError} @throws {ValueOutOfRangeError}
 */
export function buildLinkWalletsTypedData(params: {
  walletA: Address;
  walletB: Address;
  /** Unix timestamp in seconds after which the signatures are refused. */
  deadline: bigint;
  /** Unix time in seconds of the caller's clock: the API checks the deadline against its own clock, not the chain's. */
  nowSeconds: bigint;
}) {
  if (params.deadline > maxUint256) throw new ValueOutOfRangeError("linkWallets", "deadline", params.deadline, maxUint256);
  if (params.deadline <= params.nowSeconds) throw new InvalidDeadlineError(params.deadline, params.nowSeconds);
  const [walletA, walletB] = sortWalletPair(params.walletA, params.walletB);
  return {
    domain: USER_DATA_DOMAIN,
    types: LINK_WALLETS_TYPES,
    primaryType: "LinkWallets" as const,
    message: { walletA, walletB, deadline: params.deadline },
  };
}

/**
 * EIP-712 typed data `DeclareTransferCost`: the purchase price the recipient declares for shares received from another
 * person. With a session the API accepts the declaration without it; a signature sent along is checked against
 * `recipient` and kept. The domain has the chainId: a declaration is about one transfer on one chain.
 * @throws {ZeroAddressError} @throws {InvalidTxHashError} @throws {ValueOutOfRangeError}
 */
export function buildDeclareTransferCostTypedData(params: {
  chainId: number;
  /** The Index whose shares were received. */
  index: Address;
  /** Transaction of the Transfer. */
  txHash: Hex;
  /** Wallet that received the shares. */
  recipient: Address;
  /** Purchase price, USD with 18 decimals per whole share (10^18 share units). Zero is a gift. */
  pricePerShareUsd: bigint;
}) {
  if (params.index.toLowerCase() === ZERO_ADDRESS) throw new ZeroAddressError("declareTransferCost", "index");
  if (params.recipient.toLowerCase() === ZERO_ADDRESS) throw new ZeroAddressError("declareTransferCost", "recipient");
  // The length, not size(): size() rounds an odd number of digits up, and 63 digits would pass as 32 bytes.
  if (!isHex(params.txHash, { strict: true }) || params.txHash.length !== 66) throw new InvalidTxHashError(params.txHash);
  if (params.pricePerShareUsd < 0n || params.pricePerShareUsd > maxUint256) {
    throw new ValueOutOfRangeError("declareTransferCost", "pricePerShareUsd", params.pricePerShareUsd, maxUint256);
  }
  return {
    domain: { ...USER_DATA_DOMAIN, chainId: params.chainId },
    types: DECLARE_TRANSFER_COST_TYPES,
    primaryType: "DeclareTransferCost" as const,
    message: { index: params.index, txHash: params.txHash, recipient: params.recipient, pricePerShareUsd: params.pricePerShareUsd },
  };
}
