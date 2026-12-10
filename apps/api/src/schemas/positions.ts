// Output of getUserPositions (api.md §7, route table "Utente"): the chain data of every position of an address, and the
// personal data of its wallet group (cost and PnL), filled only for a session of that group (roadmap step 11).
import { z } from "zod";
import { eventFields } from "../http/events.js";
import { addressOut, blockNumberString, intString, isoDate, txHashOut, uintString } from "../http/schemas.js";

/** The latest price of the Index's shares in the DB, and the position at that price. */
export const PositionPrice = z
  .object({
    sharePriceUsd: uintString("USD per share, 18 decimals, from the latest NavSnapshot of the Index"),
    valueUsd: uintString("balance × sharePriceUsd / 10^18, USD 18 decimals, rounded down"),
    block: blockNumberString.meta({ description: "Block of that NavSnapshot: how old the price is" }),
    timestamp: isoDate.meta({ description: "Time of that block" }),
  })
  .meta({ id: "PositionPrice" });

export const PublicPosition = z
  .object({
    index: addressOut.meta({ description: "The Index (its shares are the ERC20 at this address)" }),
    name: z.string().meta({ description: "ERC20 name of the shares" }),
    symbol: z.string().meta({ description: "ERC20 symbol of the shares" }),
    balance: uintString("Shares held now, 18 decimals. \"0\" for a closed position"),
    sharesMinted: uintString("Shares received from buys and the seed, 18 decimals"),
    sharesBurned: uintString("Shares sold, 18 decimals"),
    usdcIn: uintString("USDC paid for buys, gross of the fee, 6 decimals"),
    usdcOut: uintString("USDC received from sales, net of the fee, 6 decimals"),
    feesPaid: uintString("Fees of buys and sales, USDC 6 decimals"),
    seedUsdValue: uintString("Value of the seed deposit, USD 18 decimals; \"0\" for anyone but the seeder"),
    updatedBlock: blockNumberString.meta({ description: "Last block that changed this position" }),
    price: PositionPrice.nullable().meta({ description: "Null while the Index has no NavSnapshot (no supply yet)" }),
  })
  .meta({ id: "PublicPosition" });

/** Cost and PnL of some shares of one Index (db.md, "Costo medio e PnL personali"). */
const costFields = {
  index: addressOut,
  balance: uintString("Shares held now, 18 decimals"),
  costBasisUsd: uintString("Cost of the held shares with a known cost (average-cost method), USD 18 decimals"),
  unknownCostShares: uintString("Held shares received from another person without a declared price, 18 decimals"),
  realizedPnlUsd: intString("PnL realized by sales and transfers to other people, on the known-cost part, USD 18 decimals"),
  valueUsd: uintString("balance × sharePriceUsd of the latest NavSnapshot / 10^18, USD 18 decimals").nullable().meta({
    description: "balance × sharePriceUsd of the latest NavSnapshot / 10^18, USD 18 decimals. Null while the Index has no NavSnapshot",
  }),
  unrealizedPnlUsd: intString("(balance − unknownCostShares) × sharePriceUsd / 10^18 − costBasisUsd, USD 18 decimals").nullable().meta({
    description: "(balance − unknownCostShares) × sharePriceUsd / 10^18 − costBasisUsd, USD 18 decimals. Null without NavSnapshot",
  }),
  pnlUsd: intString("realizedPnlUsd + unrealizedPnlUsd, USD 18 decimals").nullable().meta({
    description: "realizedPnlUsd + unrealizedPnlUsd, USD 18 decimals. Null without NavSnapshot",
  }),
  partial: z.boolean().meta({ description: "unknownCostShares > 0: the PnL covers only the shares with a known cost" }),
};

export const PersonalWalletPosition = z
  .object({ wallet: addressOut.meta({ description: "Wallet of the group" }), ...costFields })
  .meta({ id: "PersonalWalletPosition" });

export const PersonalTotal = z.object(costFields).meta({ id: "PersonalTotal", description: "Sums of the wallet rows of one Index" });

export const PersonalPositions = z
  .object({
    wallets: z.array(addressOut).meta({ description: "The wallet group of the address (the address alone without links), sorted" }),
    positions: z.array(PersonalWalletPosition).meta({ description: "One row per wallet and Index, closed positions included, by Index creation then wallet" }),
    totals: z.array(PersonalTotal).meta({ description: "One row per Index: the group's total, in the order of positions" }),
  })
  .meta({ id: "PersonalPositions" });

export const UserPositions = z
  .object({
    address: addressOut,
    positions: z.array(PublicPosition).meta({ description: "Every position of the address, closed ones included, by Index creation" }),
    personal: PersonalPositions.nullable().meta({
      description: "Cost basis and PnL of the address's wallet group. Null without a session of that group (meta.access)",
    }),
  })
  .meta({ id: "UserPositions" });

/** getUserBalances: the open positions, shares only. */
export const UserBalance = z
  .object({
    index: addressOut,
    name: z.string(),
    symbol: z.string(),
    balance: uintString("Shares, 18 decimals"),
  })
  .meta({ id: "UserBalance" });

export const ShareTransfer = z
  .object({
    index: addressOut,
    from: addressOut,
    to: addressOut,
    value: uintString("Shares, 18 decimals"),
    direction: z.enum(["in", "out", "self"]).meta({ description: "Seen from the address of the path" }),
    ...eventFields,
  })
  .meta({ id: "ShareTransfer" });

export const UserAllowance = z
  .object({
    index: addressOut.meta({ description: "The Index whose shares are approved" }),
    spender: addressOut,
    value: uintString("Shares, 18 decimals"),
    unlimited: z.boolean().meta({ description: "value is type(uint256).max: never lowered by transferFrom" }),
    updatedBlock: blockNumberString,
    updatedTx: txHashOut,
  })
  .meta({ id: "UserAllowance" });
