import type { TradeFailure } from "../features/trade/tradeErrors";
import type { Messages } from "../i18n/locales/en";

/** A failed simulation, signature or transaction outside the trade panel, explained to the user. */
export function txFailureText(t: Messages, failure: TradeFailure): string {
  switch (failure.kind) {
    case "rejected":
      return t.trade.errors.rejected;
    case "revert":
      return t.trade.errors.revert(failure.errorName);
    case "network":
      return t.trade.errors.network;
    case "insufficient":
      return t.trade.errors.insufficient;
    case "stalePrice":
      return t.trade.errors.stalePrice;
    case "notInitialized":
      return t.trade.errors.revert("Index__NotInitialized");
    case "slippage":
      return t.trade.errors.slippage;
    case "unknownRevert":
      return t.trade.errors.unknownRevert;
  }
}
