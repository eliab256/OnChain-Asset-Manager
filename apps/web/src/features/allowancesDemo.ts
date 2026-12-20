// Open allowances on the shares, still from the demo data until step 6 reads them (API + on-chain check).
import { useMemo } from "react";
import { allowancesOf } from "../mock/accounts";
import { useDemoState } from "../session/demo-state";
import { useSession } from "../session/context";

/** Allowances need no sign-in: they are chain data of the connected wallet only. */
export function useOpenAllowances() {
  const { address } = useSession();
  const { revokedAllowances } = useDemoState();
  return useMemo(
    () => (address ? allowancesOf(address).filter((a) => !revokedAllowances.has(a.id)) : []),
    [address, revokedAllowances],
  );
}
