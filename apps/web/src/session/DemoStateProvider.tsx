import { useCallback, useMemo, useState, type ReactNode } from "react";
import { DemoStateContext, type DemoStateValue } from "./demo-state";

export function DemoStateProvider({ children }: { children: ReactNode }) {
  const [revokedAllowances, setRevoked] = useState<ReadonlySet<string>>(() => new Set());
  const revokeAllowances = useCallback((ids: string[]) => setRevoked((s) => new Set([...s, ...ids])), []);
  const value = useMemo<DemoStateValue>(() => ({ revokedAllowances, revokeAllowances }), [revokedAllowances, revokeAllowances]);
  return <DemoStateContext.Provider value={value}>{children}</DemoStateContext.Provider>;
}
