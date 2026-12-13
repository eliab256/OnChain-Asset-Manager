// Schemas of the session's own data besides positions and notifications (roadmap steps 11 and 12): the wallet group,
// the transfers waiting for a declared price, and the writes that change them (api.md §10).
import { z } from "zod";
import { eventFields } from "../http/events.js";
import { addressIn, addressOut, eoaSignatureIn, isoDate, txHashIn, txHashOut, uintIn, uintString } from "../http/schemas.js";

export const LinkedWallets = z
  .object({
    wallets: z
      .array(
        z.object({
          address: addressOut,
          linkedAt: isoDate.nullable().meta({ description: "When the wallet joined the group; null for a wallet without links" }),
        }),
      )
      .meta({ description: "The session's group, sorted by address: the session's wallet alone when it has no links" }),
  })
  .meta({ id: "LinkedWallets" });

export const PendingTransferCost = z
  .object({
    index: addressOut,
    from: addressOut.meta({ description: "Sender, outside the session's group" }),
    to: addressOut.meta({ description: "Wallet of the session's group that received the shares" }),
    value: uintString("Shares, 18 decimals"),
    ...eventFields,
  })
  .meta({ id: "PendingTransferCost" });

/** Body of linkWallets: the two wallets, each with its signature of the same LinkWallets message (SDK). */
export const LinkWalletsBody = {
  wallets: z
    .array(
      z.strictObject({
        address: addressIn,
        signature: eoaSignatureIn.meta({ description: "This wallet's EIP-712 signature of LinkWallets (buildLinkWalletsTypedData of @oam/sdk)" }),
      }),
    )
    .length(2)
    .meta({ description: "The two wallets to link, in any order: both sign the same message, with the pair sorted" }),
  deadline: uintIn("Unix time in seconds of the message: after it, and if more than one hour ahead of the server's clock, the signatures are refused"),
};

/** Body of declareTransferCost. */
export const DeclareTransferCostBody = {
  index: addressIn.meta({ description: "The Index whose shares were received" }),
  txHash: txHashIn.meta({ description: "Transaction of the Transfer" }),
  recipient: addressIn.meta({ description: "Wallet of the session's group that received the shares" }),
  pricePerShareUsd: uintIn("Purchase price, USD with 18 decimals per whole share; 0 for a gift"),
  signature: eoaSignatureIn
    .optional()
    .meta({ description: "Optional EIP-712 signature of DeclareTransferCost by the recipient (buildDeclareTransferCostTypedData of @oam/sdk); checked and kept" }),
};

export const DeclaredTransferCost = z
  .object({
    index: addressOut,
    txHash: txHashOut,
    recipient: addressOut,
    pricePerShareUsd: uintString("USD, 18 decimals, per whole share"),
    signed: z.boolean().meta({ description: "Whether the declaration carries the recipient's signature" }),
    declaredAt: isoDate.meta({ description: "First declaration for this transfer" }),
    updatedAt: isoDate.meta({ description: "Last change of the price" }),
  })
  .meta({ id: "DeclaredTransferCost" });
