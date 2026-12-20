import { createContext, useContext } from "react";

/** Demo state kept until the allowances read the chain (step 6): the allowances revoked in this tab. */
export interface DemoStateValue {
  revokedAllowances: ReadonlySet<string>;
  revokeAllowances: (ids: string[]) => void;
}

export const DemoStateContext = createContext<DemoStateValue | null>(null);

export function useDemoState(): DemoStateValue {
  const value = useContext(DemoStateContext);
  if (!value) throw new Error("useDemoState must be used inside <DemoStateProvider>");
  return value;
}
