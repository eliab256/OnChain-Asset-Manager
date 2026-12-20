import { createContext, useContext } from "react";
import type { Schemas } from "../../api/schema.generated";

export interface PriceDialogValue {
  /** Opens the price dialog for a transfer still waiting for a price. */
  openFor: (transfer: Schemas["PendingTransferCost"]) => void;
}

export const PriceDialogContext = createContext<PriceDialogValue | null>(null);

export function usePriceDialog(): PriceDialogValue {
  const value = useContext(PriceDialogContext);
  if (!value) throw new Error("usePriceDialog must be used inside <PriceDialogProvider>");
  return value;
}
