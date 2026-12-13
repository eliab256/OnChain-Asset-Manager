// Output schemas of the Index routes (api.md §7, table "Index"). Weights and fees are integers in units of 1e6
// (1_000_000 = 100%) and stay JSON numbers; every amount is a decimal string in base units.
import { z } from "zod";
import { eventFields } from "../http/events.js";
import { addressOut, blockNumberString, isoDate, txHashOut, uintString, weightNumber } from "../http/schemas.js";


export const TokenInfo = z
  .object({
    address: addressOut,
    symbol: z.string().nullable(),
    decimals: z.number().int().nullable().meta({ description: "ERC20 decimals; null if the indexer has no Token row for it" }),
  })
  .meta({ id: "TokenInfo" });

export const IndexSummary = z
  .object({
    address: addressOut,
    name: z.string(),
    symbol: z.string(),
    asset0: TokenInfo,
    asset1: TokenInfo,
    weight0: weightNumber("Target weight of asset0"),
    weight1: weightNumber("Target weight of asset1"),
    feePercentage: weightNumber("Fee on mint and redeem"),
    initialized: z.boolean(),
    totalSupply: uintString("Shares, 18 decimals"),
    holderCount: z.number().int(),
    tvlUsd: uintString("NAV of the latest NavSnapshot, USD 18 decimals").nullable(),
    sharePriceUsd: uintString("USD per share of the latest NavSnapshot, 18 decimals").nullable(),
    createdBlock: blockNumberString,
    createdAt: isoDate,
  })
  .meta({ id: "IndexSummary" });

export const WeightProposal = z
  .object({
    oldWeight0: weightNumber("Weight of asset0 before"),
    oldWeight1: weightNumber("Weight of asset1 before"),
    newWeight0: weightNumber("Proposed weight of asset0"),
    newWeight1: weightNumber("Proposed weight of asset1"),
    executableAt: isoDate,
    expiresAt: isoDate.meta({ description: "executableAt + 3 days: after it the proposal can no longer be executed" }),
    status: z.enum(["PENDING", "EXECUTED", "CANCELLED", "EXPIRED"]),
    overwritten: z.boolean().meta({ description: "Cancelled by a new proposal in the same transaction (shown as \"replaced\")" }),
    proposer: addressOut.nullable(),
    closedBy: addressOut.nullable(),
    closedBlock: blockNumberString.nullable(),
    closedTxHash: txHashOut.nullable(),
    closedAt: isoDate.nullable(),
    ...eventFields,
  })
  .meta({ id: "WeightProposal" });

export const IndexDetail = IndexSummary.extend({
  sharesDecimals: z.literal(18),
  initialWeight0: weightNumber("Weight of asset0 at creation"),
  initialWeight1: weightNumber("Weight of asset1 at creation"),
  reserve0: uintString("Reserve of asset0, asset decimals"),
  reserve1: uintString("Reserve of asset1, asset decimals"),
  accruedFees: uintString("Fees accrued since the last collection, USDC 6 decimals"),
  assetManager: addressOut,
  createdTxHash: txHashOut,
  initializer: addressOut.nullable(),
  initializedBlock: blockNumberString.nullable(),
  initializedAt: isoDate.nullable(),
  updatedBlock: blockNumberString,
  pendingWeightProposal: WeightProposal.nullable().meta({ description: "The open proposal (PENDING or EXPIRED), if any" }),
}).meta({ id: "IndexDetail" });

export const IndexComposition = z
  .object({
    reserve0: uintString("Reserve of asset0, asset decimals"),
    reserve1: uintString("Reserve of asset1, asset decimals"),
    targetWeight0: weightNumber("Target weight of asset0"),
    targetWeight1: weightNumber("Target weight of asset1"),
    valuation: z
      .object({
        price0Usd: uintString("Price of asset0, USD 18 decimals"),
        price1Usd: uintString("Price of asset1, USD 18 decimals"),
        usdValue0: uintString("Value of reserve0, USD 18 decimals"),
        usdValue1: uintString("Value of reserve1, USD 18 decimals"),
        totalUsdValue: uintString("NAV, USD 18 decimals"),
        effectiveWeight0: weightNumber("Weight of asset0 by value"),
        effectiveWeight1: weightNumber("Weight of asset1 by value"),
        needsRebalance: z.boolean().nullable().meta({ description: "Effective weight beyond the rebalance threshold (3%); null before the Index is initialized" }),
        pricedAtBlock: blockNumberString.meta({ description: "Block of the prices (latest NavSnapshot)" }),
        pricedAt: isoDate,
      })
      .nullable()
      .meta({ description: "Null while there is no price for the Index (no NavSnapshot) or no decimals for an asset" }),
  })
  .meta({ id: "IndexComposition" });

export const IndexStats = z
  .object({
    from: isoDate,
    to: isoDate,
    totalSupply: uintString("Shares, 18 decimals"),
    holderCount: z.number().int(),
    tvlUsd: uintString("NAV of the latest NavSnapshot, USD 18 decimals").nullable(),
    sharePriceUsd: uintString("USD per share, 18 decimals").nullable(),
    mintCount: z.number().int().meta({ description: "Buys in the period" }),
    redeemCount: z.number().int().meta({ description: "Sales in the period" }),
    mintVolumeUsdc: uintString("USDC paid by buys in the period, gross, 6 decimals"),
    redeemVolumeUsdc: uintString("USDC paid out by sales in the period, net, 6 decimals"),
    feesUsdc: uintString("Fees of the trades of the period, USDC 6 decimals"),
    feesCollectedUsdc: uintString("Fees collected in the period (FeesCollected events), USDC 6 decimals. The whole history is GET /indexes/{index}/fees"),
    accruedFeesUsdc: uintString("Fees accrued and not collected yet, USDC 6 decimals"),
  })
  .meta({ id: "IndexStats" });

export const IndexHolder = z
  .object({
    address: addressOut,
    balance: uintString("Shares, 18 decimals"),
    updatedBlock: blockNumberString,
  })
  .meta({ id: "IndexHolder" });
