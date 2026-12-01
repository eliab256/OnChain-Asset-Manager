import { getAddress, type Address } from "viem";
import { deploymentChainIds, deployments } from "./deployments.generated.js";

// Addresses come from deployments/<chainId>.json, written by the Foundry deploy scripts and listed in
// deployments.generated.ts by `npm run abi`. A chain is supported if and only if its file exists:
// redeploy and regenerate instead of editing anything here.

export const ANVIL_CHAIN_ID = 31337;
export const MAINNET_FORK_CHAIN_ID = 31338;
/** Names only: these chains are supported once deployments/1.json or deployments/11155111.json exists. */
export const MAINNET_CHAIN_ID = 1;
export const SEPOLIA_CHAIN_ID = 11155111;

export const supportedChainIds = deploymentChainIds;
export type SupportedChainId = (typeof supportedChainIds)[number];

/** Proxy addresses only: an implementation behind a proxy has no storage and must never be called. */
export type ProtocolAddresses = {
  indexManager: Address;
  indexFactory: Address;
  router: Address;
  priceFeedManager: Address;
  swapManager: Address;
  usdc: Address;
  multiSigWallet: Address;
  timelock: Address;
  /** Block of the deployment, where an indexer starts reading logs. */
  startBlock: bigint;
};

/** The subset of the deployment file the packages rely on. */
type DeploymentFile = {
  startBlock: number;
  indexManager: string;
  indexFactory: string;
  timelock: string;
  router: { proxy: string };
  priceFeedManager: { proxy: string };
  swapManager: { proxy: string };
  multiSigWallet: { address: string };
  config: { usdc: string };
};

function toProtocolAddresses(deployment: DeploymentFile): ProtocolAddresses {
  return {
    indexManager: getAddress(deployment.indexManager),
    indexFactory: getAddress(deployment.indexFactory),
    router: getAddress(deployment.router.proxy),
    priceFeedManager: getAddress(deployment.priceFeedManager.proxy),
    swapManager: getAddress(deployment.swapManager.proxy),
    usdc: getAddress(deployment.config.usdc),
    multiSigWallet: getAddress(deployment.multiSigWallet.address),
    timelock: getAddress(deployment.timelock),
    startBlock: BigInt(deployment.startBlock),
  };
}

export const protocolAddresses = Object.fromEntries(
  supportedChainIds.map((chainId) => [chainId, toProtocolAddresses(deployments[chainId])]),
) as Readonly<Record<SupportedChainId, ProtocolAddresses>>;

export function isSupportedChainId(chainId: number): chainId is SupportedChainId {
  return (supportedChainIds as readonly number[]).includes(chainId);
}
