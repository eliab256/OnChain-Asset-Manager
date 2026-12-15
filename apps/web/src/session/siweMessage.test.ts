import { parseSiweMessage } from "viem/siwe";
import { describe, expect, it } from "vitest";
import { buildSiweMessage } from "./siweMessage";

describe("buildSiweMessage", () => {
  it("binds the message to this page's origin, the chain and the API's nonce", () => {
    const now = new Date("2026-12-15T10:00:00.000Z");
    const message = buildSiweMessage({
      address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      chainId: 31337,
      nonce: "abcdef1234567890",
      now,
      host: "app.example.com",
      origin: "https://app.example.com",
    });
    const parsed = parseSiweMessage(message);
    expect(parsed).toMatchObject({
      domain: "app.example.com",
      uri: "https://app.example.com",
      address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      chainId: 31337,
      nonce: "abcdef1234567890",
      version: "1",
    });
    expect(parsed.issuedAt?.toISOString()).toBe("2026-12-15T10:00:00.000Z");
    // Ten minutes, the life of the API's nonce.
    expect(parsed.expirationTime?.toISOString()).toBe("2026-12-15T10:10:00.000Z");
  });
});
