import { protocolAddresses, type ProtocolAddresses, type SupportedChainId } from "@oam/abi";
import { CHAINS, useSession } from "../session/context";

/** Proxy addresses of the session's chain, read from deployments/<chainId>.json through @oam/abi. */
export function useProtocolAddresses(): ProtocolAddresses {
  const { chain } = useSession();
  return protocolAddresses[CHAINS[chain].id as SupportedChainId];
}
