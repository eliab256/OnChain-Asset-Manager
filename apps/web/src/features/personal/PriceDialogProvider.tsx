import { useCallback, useMemo, useState, type ReactNode } from "react";
import type { Schemas } from "../../api/schema.generated";
import { SharesReceivedDialog } from "../notifications/SharesReceivedDialog";
import { PriceDialogContext, type PriceDialogValue } from "./priceDialog-state";

/** Holds the transfer whose price dialog is open; the dialog itself renders once, here. */
export function PriceDialogProvider({ children }: { children: ReactNode }) {
  const [transfer, setTransfer] = useState<Schemas["PendingTransferCost"] | null>(null);
  const openFor = useCallback((t: Schemas["PendingTransferCost"]) => setTransfer(t), []);
  const close = useCallback(() => setTransfer(null), []);
  const isOpen = transfer !== null;
  const value = useMemo<PriceDialogValue>(() => ({ openFor, isOpen }), [openFor, isOpen]);
  return (
    <PriceDialogContext.Provider value={value}>
      {children}
      {/* Keyed so the form resets for each transfer. */}
      {transfer && <SharesReceivedDialog key={`${transfer.txHash}:${transfer.to}`} transfer={transfer} onClose={close} />}
    </PriceDialogContext.Provider>
  );
}
