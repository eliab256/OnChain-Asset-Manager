// Schemas of SIWE and sessions (api.md §7, table "Session and linked wallets"; roadmap step 10).
import { z } from "zod";
import { addressOut, isoDate } from "../http/schemas.js";

export const SiweNonce = z
  .object({
    nonce: z.string().meta({ description: "Single-use nonce to put in the SIWE message" }),
    expiresAt: isoDate.meta({ description: "After this the nonce is refused (10 minutes)" }),
  })
  .meta({ id: "SiweNonce" });

export const SiweVerifyBody = {
  message: z.string().min(1).max(4096).meta({ description: "The EIP-4361 message, exactly as signed" }),
  signature: z
    .string()
    .regex(/^0x[0-9a-fA-F]+$/)
    // With an ASCII message of the longest length the body stays under MAX_BODY_BYTES (16 KiB): a longer limit here
    // would only turn into a 413 before the validation.
    .max(12_000)
    .meta({ description: "Signature of the message (65 bytes for an EOA; longer for ERC-1271 and ERC-6492 smart wallets)" }),
};

export const SessionView = z
  .object({
    address: addressOut.meta({ description: "The wallet signed in" }),
    issuedAt: isoDate,
    expiresAt: isoDate.meta({ description: "Fixed: 7 days after sign-in, no renewal" }),
  })
  .meta({ id: "Session" });

export const LogoutAllResult = z
  .object({ revoked: z.number().int().meta({ description: "Sessions revoked, this one included" }) })
  .meta({ id: "LogoutAllResult" });
