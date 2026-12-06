// Output of getUserPositions (api.md §7, route table "Utente"): the chain data of every position of an address, and the
// slot of the personal data, null until the session exists (step 10) and filled from step 11.
import { z } from "zod";
import { addressOut, blockNumberString, isoDate, uintString } from "../http/schemas.js";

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

export const UserPositions = z
  .object({
    address: addressOut,
    positions: z.array(PublicPosition).meta({ description: "Every position of the address, closed ones included, by Index creation" }),
    personal: z.null().meta({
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
    blockNumber: blockNumberString,
    txHash: z.string().regex(/^0x[0-9a-f]{64}$/),
    logIndex: z.number().int(),
    timestamp: isoDate,
  })
  .meta({ id: "ShareTransfer" });

export const UserAllowance = z
  .object({
    index: addressOut.meta({ description: "The Index whose shares are approved" }),
    spender: addressOut,
    value: uintString("Shares, 18 decimals"),
    unlimited: z.boolean().meta({ description: "value is type(uint256).max: never lowered by transferFrom" }),
    updatedBlock: blockNumberString,
    updatedTx: z.string().regex(/^0x[0-9a-f]{64}$/),
  })
  .meta({ id: "UserAllowance" });
