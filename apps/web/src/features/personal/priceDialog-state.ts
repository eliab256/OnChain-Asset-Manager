import { createContext, useContext } from "react";
import type { Schemas } from "../../api/schema.generated";

export interface PriceDialogValue {
  /** Opens the price dialog for a transfer still waiting for a price. */
  openFor: (transfer: Schemas["PendingTransferCost"]) => void;
  /** A price dialog is open: live updates don't replace it with another one. */
  isOpen: boolean;
}

export const PriceDialogContext = createContext<PriceDialogValue | null>(null);

export function usePriceDialog(): PriceDialogValue {
  const value = useContext(PriceDialogContext);
  if (!value) throw new Error("usePriceDialog must be used inside <PriceDialogProvider>");
  return value;
}
