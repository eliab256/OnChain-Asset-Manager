import type { Schemas } from "../../api/schema.generated";
import { sharesToNumber, usdcToNumber, weightToFraction } from "../../api/units";
import type { Messages } from "../../i18n/locales/en";
import { shortAddress } from "../../lib/format";
import type { Formatters } from "../../lib/format";

type Notification = Schemas["NotificationGroup"];

/** Names the page knows: the Index's symbol, and the symbol of a token held by some Index. */
export interface KnownNames {
  index: string;
  /** Symbol of a token by address (lowercase), or undefined when no Index holds it. */
  token: (address: string) => string | undefined;
}

/**
 * Body of a notification from its payload. Tokens without a known symbol and contracts show as short addresses.
 */
export function notificationBody(t: Messages, f: Formatters, n: Notification, names: KnownNames): string {
  const indexName = names.index;
  const tokenName = (address: string) => names.token(address) ?? shortAddress(address);
  const b = t.notifications.bodies;
  const p = n.payload;
  const when = (seconds: number) => f.dateTime(new Date(seconds * 1000));
  const weights = (w0: number, w1: number) => `${f.pct(weightToFraction(String(w0)), false)} / ${f.pct(weightToFraction(String(w1)), false)}`;
  switch (p.type) {
    case "TRADE_CONFIRMED":
      return (p.kind === "MINT" ? b.bought : b.sold)(f.number(sharesToNumber(p.shares), 4), indexName, f.number(usdcToNumber(p.usdcAmount), 2));
    case "SHARES_RECEIVED":
      return b.sharesReceived(f.number(sharesToNumber(p.shares), 4), indexName, shortAddress(p.from));
    case "REBALANCE_EXECUTED":
      return b.rebalanced(indexName);
    case "REBALANCE_FAILED":
      return b.rebalanceFailed(indexName, p.error ?? b.unknownReason);
    case "WEIGHTS_PROPOSED":
      return b.weightsProposed(indexName, weights(p.newWeight0, p.newWeight1), when(p.executableAt));
    case "WEIGHTS_UPDATED":
      return b.weightsUpdated(indexName, weights(p.weight0, p.weight1));
    case "WEIGHTS_CANCELLED":
      return b.weightsCancelled(indexName);
    case "PRICE_FEED_STALE":
      return b.feedStale(tokenName(p.asset), when(p.lastUpdatedAt));
    case "PRICE_FEED_PROPOSED":
      return b.feedProposed(tokenName(p.asset), when(p.executableAt));
    case "UPGRADE_SCHEDULED":
      return b.upgradeScheduled(shortAddress(p.proxy), when(p.readyAt));
    case "MULTISIG_TO_SIGN":
      return b.multisigToSign(p.txId, p.confirmations, p.required);
    case "MULTISIG_READY":
      return b.multisigReady(p.txId);
  }
}

/**
 * Where a notification leads: the Index page, or the admin page for the MultiSig, the timelock and the feeds (only an
 * owner signed in sees it; for anyone else the link isn't offered).
 */
export function notificationLink(n: Notification, isAdmin: boolean): string | null {
  switch (n.payload.type) {
    case "MULTISIG_TO_SIGN":
    case "MULTISIG_READY":
    case "UPGRADE_SCHEDULED":
    case "PRICE_FEED_PROPOSED":
      return isAdmin ? "/admin" : null;
    default:
      return n.index ? `/index/${n.index}` : null;
  }
}

/** Transaction of a SHARES_RECEIVED notification: its dedupKey is "<txHash>:<logIndex>". */
export function transferTxHash(n: Notification): string | null {
  return n.payload.type === "SHARES_RECEIVED" ? (n.dedupKey.split(":")[0] ?? null) : null;
}
