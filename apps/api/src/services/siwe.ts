// Checks of a SIWE message (EIP-4361) before its nonce is consumed (db.md, "Sessioni (SIWE)"): first everything that
// writes nothing (parsing, domain and uri of the front-end, supported chain, version, times), then a read of the nonce,
// then the signature with viem's verifySiweMessage, which covers EOAs, ERC-1271 and ERC-6492 through the chain's RPC.
// The nonce is read before the signature so that a message with an invented nonce never costs an eth_call (MEDIA-1 of
// the 2026-12-06 review); it is still consumed by the DELETE of openSession, which is what makes it single-use.
import { isSupportedChainId, type SupportedChainId } from "@oam/abi";
import type { PrismaClient } from "@oam/db";
import type { Hex } from "viem";
import { parseSiweMessage } from "viem/siwe";
import type { ChainClients } from "../chain.js";
import { ApiError } from "../http/problem.js";

export type VerifiedSiwe = { address: string; chainId: SupportedChainId; nonce: string };

function invalid(detail: string): never {
  throw new ApiError("SIWE_INVALID", detail);
}

/**
 * Parses and checks a SIWE message, then its signature.
 * @param frontendOrigin FRONTEND_ORIGIN: the message must name its host as domain and an uri on it.
 * @param now Server clock, for expirationTime and notBefore.
 * @throws ApiError SIWE_INVALID for the message, NONCE_USED for a nonce not issued or expired, INVALID_SIGNATURE for
 *   the signature, RPC_UNAVAILABLE without an RPC.
 */
export async function verifySiwe(prisma: PrismaClient, chains: ChainClients, message: string, signature: Hex, frontendOrigin: string, now: Date): Promise<VerifiedSiwe> {
  let parsed: ReturnType<typeof parseSiweMessage>;
  try {
    parsed = parseSiweMessage(message);
  } catch {
    invalid("The message is not an EIP-4361 message");
  }
  const { address, chainId, domain, nonce, uri, version, expirationTime, notBefore } = parsed;
  if (address === undefined || chainId === undefined || domain === undefined || nonce === undefined || uri === undefined || version === undefined) {
    invalid("The message misses a required field (address, chain id, domain, nonce, uri or version)");
  }
  const front = new URL(frontendOrigin);
  if (domain !== front.host) invalid(`The domain must be ${front.host}`);
  let uriOrigin: string;
  try {
    uriOrigin = new URL(uri).origin;
  } catch {
    invalid("The uri is not a URL");
  }
  if (uriOrigin !== frontendOrigin) invalid(`The uri must be on ${frontendOrigin}`);
  if (version !== "1") invalid("Only version 1 of EIP-4361 is accepted");
  if (!isSupportedChainId(chainId)) invalid(`Chain ${chainId} is not supported`);
  if (expirationTime !== undefined && now >= expirationTime) invalid("The message has expired");
  if (notBefore !== undefined && now < notBefore) invalid("The message is not valid yet");

  // A read only: the DELETE in openSession decides, so two verifications in parallel still open one session.
  const issued = await prisma.siweNonce.findFirst({ where: { nonce, expiresAt: { gt: now } }, select: { nonce: true } });
  if (issued === null) throw new ApiError("NONCE_USED", "The nonce was already used, has expired or was never issued: ask a new one");

  const client = chains.get(chainId);
  if (client === undefined) throw new ApiError("RPC_UNAVAILABLE", `No RPC for chain ${chainId}: the signature cannot be checked`);
  let valid: boolean;
  try {
    // domain, nonce and time again inside viem: the same values, checked twice rather than trusted once.
    valid = await client.verifySiweMessage({ message, signature, domain: front.host, nonce, time: now });
  } catch {
    // The RPC failed and the signature is not a plain ECDSA one of the address (viem falls back to that).
    throw new ApiError("RPC_UNAVAILABLE", "The RPC did not answer: a smart-wallet signature cannot be checked");
  }
  if (!valid) throw new ApiError("INVALID_SIGNATURE", "The signature is not the address's signature of this message");
  return { address: address.toLowerCase(), chainId, nonce };
}
