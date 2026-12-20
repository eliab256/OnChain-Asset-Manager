import { protocolAddresses, type SupportedChainId } from "@oam/abi";
import { MultiSigCalls } from "@oam/sdk";
import { useReadContracts } from "wagmi";

export function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

/**
 * Owners and threshold of the MultiSig of `chainId`, read from the chain (never from a list in the code: each
 * deployment has its own owners). Undefined while loading or when the chain doesn't answer.
 */
export function useMultisigOwners(chainId: number) {
  // Served chains are a subset of the chains with a deployment (src/wallet/chains.ts).
  const multiSig = protocolAddresses[chainId as SupportedChainId].multiSigWallet;
  const reads = useReadContracts({
    allowFailure: false,
    contracts: [
      { ...MultiSigCalls.ownersRead(multiSig), chainId },
      { ...MultiSigCalls.requiredConfirmationsRead(multiSig), chainId },
    ],
  });
  const [owners, required] = reads.data ?? [];
  return { multiSig, owners, required, isPending: reads.isPending, refetch: reads.refetch };
}

export function isOwner(owners: readonly string[] | undefined, address: string | null | undefined): boolean {
  return !!owners && owners.some((o) => sameAddress(o, address));
}
