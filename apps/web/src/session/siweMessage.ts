import type { Address } from "viem";
import { createSiweMessage } from "viem/siwe";

/** Validity of the signed message: the API's nonce lives 10 minutes anyway. */
const MESSAGE_VALIDITY_MS = 10 * 60_000;
const STATEMENT = "Sign in to OnChain Asset Manager. This request costs no gas and sends no transaction.";

/** The EIP-4361 message the API checks: domain and uri of this page (the API compares them with FRONTEND_ORIGIN). */
export function buildSiweMessage(params: { address: Address; chainId: number; nonce: string; now: Date; host: string; origin: string }): string {
  return createSiweMessage({
    domain: params.host,
    address: params.address,
    statement: STATEMENT,
    uri: params.origin,
    version: "1",
    chainId: params.chainId,
    nonce: params.nonce,
    // Off-chain sign-in: the API checks these times against its own clock, not the chain's.
    issuedAt: params.now,
    expirationTime: new Date(params.now.getTime() + MESSAGE_VALIDITY_MS),
  });
}
