// Output schemas of the histories (api.md §7, table "Index"; roadmap step 6).
import { z } from "zod";
import { eventFields } from "../http/events.js";
import { addressOut, blockNumberString, intString, isoDate, uintString } from "../http/schemas.js";

export const NavPoint = z
  .object({
    blockNumber: blockNumberString,
    timestamp: isoDate,
    navUsd: uintString("NAV of the Index, USD 18 decimals"),
    sharePriceUsd: uintString("USD per share, 18 decimals"),
    totalSupply: uintString("Shares, 18 decimals"),
  })
  .meta({ id: "NavPoint" });

export const PricePoint = z
  .object({
    feed: addressOut.meta({ description: "Chainlink proxy the round was read from: it changes when the feed of the asset is replaced" }),
    roundId: uintString("Proxy round id (phaseId << 64 | aggregator round)"),
    answer: intString("Answer of the round, in the feed's decimals"),
    decimals: z.number().int().nullable().meta({ description: "Decimals of the feed; null for a feed that is no longer the asset's (the DB keeps only the current one's)" }),
    priceUsd: uintString("Price in USD, 18 decimals; null when the decimals are unknown").nullable(),
    updatedAt: isoDate.meta({ description: "updatedAt of the round (Chainlink): the x axis of a price chart" }),
    blockNumber: blockNumberString.meta({ description: "First block in which the indexer saw the round" }),
    timestamp: isoDate.meta({ description: "Time of that block" }),
  })
  .meta({ id: "PricePoint" });

export const Trade = z
  .object({
    index: addressOut,
    kind: z.enum(["SEED", "MINT", "REDEEM"]),
    user: addressOut,
    shares: uintString("Shares minted or burned, 18 decimals"),
    asset0Amount: uintString("asset0 bought or sold, asset decimals"),
    asset1Amount: uintString("asset1 bought or sold, asset decimals"),
    usdcAmount: uintString("USDC paid (MINT, gross) or received (REDEEM, net), 6 decimals; null for SEED").nullable(),
    feeAmount: uintString("Fee, USDC 6 decimals; null for SEED").nullable(),
    ...eventFields,
  })
  .meta({ id: "Trade" });

const decodedError = z
  .object({ errorName: z.string(), args: z.array(z.string()).meta({ description: "Arguments as strings" }) })
  .nullable()
  .meta({ description: "reasonData decoded with the protocol's custom errors (SDK decodeProtocolError); null when it is not one" });

export const Rebalance = z
  .object({
    origin: z.enum(["DIRECT", "WEIGHTS_UPDATE"]).meta({ description: "DIRECT: rebalanceIndex; WEIGHTS_UPDATE: the rebalance inside executeWeightUpdate" }),
    outcome: z.enum(["SUCCESS", "FAILED", "SKIPPED"]),
    caller: addressOut.nullable(),
    asset0ReserveBefore: uintString("asset decimals, SUCCESS only").nullable(),
    asset1ReserveBefore: uintString("asset decimals, SUCCESS only").nullable(),
    asset0ReserveAfter: uintString("asset decimals, SUCCESS only").nullable(),
    asset1ReserveAfter: uintString("asset decimals, SUCCESS only").nullable(),
    reasonData: z.string().nullable().meta({ description: "Raw revert data of a FAILED or SKIPPED rebalance" }),
    error: decodedError,
    ...eventFields,
  })
  .meta({ id: "Rebalance" });

export const FeeCollection = z
  .object({
    feeCollector: addressOut.meta({ description: "Who received the fees" }),
    amount: uintString("USDC 6 decimals"),
    caller: addressOut.nullable(),
    ...eventFields,
  })
  .meta({ id: "FeeCollection" });

export { decodedError };
