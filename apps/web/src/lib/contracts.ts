import { protocolAddresses, type ProtocolAddresses, type SupportedChainId } from "@oam/abi";
import { useSession } from "../session/context";

/** Proxy addresses of the session's chain, read from deployments/<chainId>.json through @oam/abi. */
export function useProtocolAddresses(): ProtocolAddresses {
  // Served chains are a subset of the chains with a deployment (src/wallet/chains.ts).
  const { chainId } = useSession();
  return protocolAddresses[chainId as SupportedChainId];
}
