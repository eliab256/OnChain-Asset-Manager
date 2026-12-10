// Schemas of the session's own data besides positions and notifications (roadmap step 11): the wallet group and the
// transfers waiting for a declared price.
import { z } from "zod";
import { eventFields } from "../http/events.js";
import { addressOut, isoDate, uintString } from "../http/schemas.js";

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
