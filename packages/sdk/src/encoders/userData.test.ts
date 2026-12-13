import { fc, test } from "@fast-check/vitest";
import {
  bytesToHex,
  concat,
  encodeAbiParameters,
  getAddress,
  hashTypedData,
  keccak256,
  maxUint256,
  recoverTypedDataAddress,
  toHex,
  verifyTypedData,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { InvalidDeadlineError, InvalidTxHashError, SameWalletError, ValueOutOfRangeError, ZeroAddressError } from "../errors.js";
import {
  buildDeclareTransferCostTypedData,
  buildLinkWalletsTypedData,
  DECLARE_TRANSFER_COST_TYPES,
  LINK_WALLETS_TYPES,
  sortWalletPair,
  USER_DATA_DOMAIN,
  USER_DATA_DOMAIN_NAME,
  USER_DATA_DOMAIN_VERSION,
} from "./userData.js";

// Anvil accounts 1 and 2: well-known test keys, signing is local.
const alice = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const bob = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");

const ZERO: Address = "0x0000000000000000000000000000000000000000";
const INDEX = getAddress("0x2d2DF19A06b90e886EDcf42f0D9bB0147076084d");
const TX_HASH: Hex = `0x${"ab".repeat(32)}`;
const NOW = 1_800_000_000n;
const DEADLINE = NOW + 600n;

const address = fc.uint8Array({ minLength: 20, maxLength: 20 }).map((bytes) => getAddress(bytesToHex(bytes)));
const nonZeroAddress = address.filter((value) => value.toLowerCase() !== ZERO);
const uint256 = fc.bigInt({ min: 0n, max: maxUint256 });
const txHash = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((bytes) => bytesToHex(bytes));

/** Digest rebuilt from the EIP-712 spec and the struct in docs/apis.md, independently of viem's typed-data code. */
function linkWalletsDigest(walletA: Address, walletB: Address, deadline: bigint): Hex {
  const domainTypeHash = keccak256(toHex("EIP712Domain(string name,string version)"));
  const domainSeparator = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }],
      [domainTypeHash, keccak256(toHex("OnChain Asset Manager")), keccak256(toHex("1"))],
    ),
  );
  const typeHash = keccak256(toHex("LinkWallets(address walletA,address walletB,uint256 deadline)"));
  const structHash = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
      [typeHash, walletA, walletB, deadline],
    ),
  );
  return keccak256(concat(["0x1901", domainSeparator, structHash]));
}

function declareTransferCostDigest(chainId: number, index: Address, hash: Hex, recipient: Address, price: bigint): Hex {
  const domainTypeHash = keccak256(toHex("EIP712Domain(string name,string version,uint256 chainId)"));
  const domainSeparator = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
      [domainTypeHash, keccak256(toHex("OnChain Asset Manager")), keccak256(toHex("1")), BigInt(chainId)],
    ),
  );
  const typeHash = keccak256(
    toHex("DeclareTransferCost(address index,bytes32 txHash,address recipient,uint256 pricePerShareUsd)"),
  );
  const structHash = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "bytes32" }, { type: "address" }, { type: "uint256" }],
      [typeHash, index, hash, recipient, price],
    ),
  );
  return keccak256(concat(["0x1901", domainSeparator, structHash]));
}

/**
 * A checksummed address starting with an uppercase "B". Against a lowercase "0xa..." address, a raw string compare puts
 * "B" (0x42) before "a" (0x61), while the lowercase compare puts "a" first: the pair tells the two orderings apart.
 */
function checksummedStartingWithUpperB(): Address {
  for (let i = 1; ; i++) {
    const candidate = getAddress(`0xb${i.toString(16).padStart(39, "0")}`);
    if (candidate[2] === "B") return candidate;
  }
}

/** The error thrown by `fn`; fails the test when nothing is thrown, so a field check never passes vacuously. */
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

describe("user data domain and types", () => {
  it("the domain is name and version only: a wallet link holds on every chain", () => {
    expect(USER_DATA_DOMAIN_NAME).toBe("OnChain Asset Manager");
    expect(USER_DATA_DOMAIN_VERSION).toBe("1");
    expect(USER_DATA_DOMAIN).toEqual({ name: "OnChain Asset Manager", version: "1" });
    expect(USER_DATA_DOMAIN).not.toHaveProperty("chainId");
    expect(USER_DATA_DOMAIN).not.toHaveProperty("verifyingContract");
    expect(USER_DATA_DOMAIN).not.toHaveProperty("salt");
  });

  it("the struct types match the ones the API checks (docs/apis.md)", () => {
    expect(LINK_WALLETS_TYPES).toEqual({
      LinkWallets: [
        { name: "walletA", type: "address" },
        { name: "walletB", type: "address" },
        { name: "deadline", type: "uint256" },
      ],
    });
    expect(DECLARE_TRANSFER_COST_TYPES).toEqual({
      DeclareTransferCost: [
        { name: "index", type: "address" },
        { name: "txHash", type: "bytes32" },
        { name: "recipient", type: "address" },
        { name: "pricePerShareUsd", type: "uint256" },
      ],
    });
  });
});

describe("sortWalletPair", () => {
  it("returns the pair ascending by lowercase address, whatever the input order", () => {
    const low = getAddress("0x1000000000000000000000000000000000000001");
    const high = getAddress("0xf000000000000000000000000000000000000001");
    expect(sortWalletPair(low, high)).toEqual([low, high]);
    expect(sortWalletPair(high, low)).toEqual([low, high]);
  });

  it("sorts mixed-case input by lowercase, not by raw string compare", () => {
    const upperB = checksummedStartingWithUpperB();
    const lowerA: Address = "0xa000000000000000000000000000000000000001";
    expect(sortWalletPair(upperB, lowerA)).toEqual([lowerA, upperB]);
    expect(sortWalletPair(lowerA, upperB)).toEqual([lowerA, upperB]);
  });

  test.prop([nonZeroAddress, nonZeroAddress, fc.boolean(), fc.boolean()], { numRuns: 1000 })(
    "the pair is the same in either order and ascending by lowercase, checksummed or lowercase input",
    (x, y, lowerX, lowerY) => {
      fc.pre(x.toLowerCase() !== y.toLowerCase());
      const a: Address = lowerX ? (x.toLowerCase() as Address) : x;
      const b: Address = lowerY ? (y.toLowerCase() as Address) : y;
      const [first, second] = sortWalletPair(a, b).map((value) => value.toLowerCase());
      const backward = sortWalletPair(b, a).map((value) => value.toLowerCase());
      expect([first, second]).toEqual(backward);
      expect(first! < second!).toBe(true);
      expect([first, second].sort()).toEqual([a.toLowerCase(), b.toLowerCase()].sort());
    },
  );

  it("security: the zero address for either wallet is rejected, naming the field", () => {
    const wallet = alice.address;
    expect(() => sortWalletPair(ZERO, wallet)).toThrow(ZeroAddressError);
    expect(() => sortWalletPair(wallet, ZERO)).toThrow(ZeroAddressError);
    expect(thrown(() => sortWalletPair(ZERO, wallet))).toMatchObject({ field: "walletA" });
    expect(thrown(() => sortWalletPair(wallet, ZERO))).toMatchObject({ field: "walletB" });
  });

  it("security: the same wallet twice is rejected, also in different case", () => {
    expect(() => sortWalletPair(alice.address, alice.address)).toThrow(SameWalletError);
    expect(() => sortWalletPair(alice.address, alice.address.toLowerCase() as Address)).toThrow(SameWalletError);
    expect(() => sortWalletPair(alice.address.toLowerCase() as Address, alice.address)).toThrow(SameWalletError);
  });

  test.prop([nonZeroAddress], { numRuns: 1000 })("any address paired with itself in any case is SameWalletError", (x) => {
    expect(() => sortWalletPair(x, x.toLowerCase() as Address)).toThrow(SameWalletError);
  });
});

describe("buildLinkWalletsTypedData", () => {
  it("builds the LinkWallets typed data on the chainless domain, with the sorted pair", () => {
    const typed = buildLinkWalletsTypedData({ walletA: bob.address, walletB: alice.address, deadline: DEADLINE, nowSeconds: NOW });
    const [first, second] = sortWalletPair(alice.address, bob.address);
    expect(typed.domain).toEqual({ name: "OnChain Asset Manager", version: "1" });
    expect(typed.domain).not.toHaveProperty("chainId");
    expect(typed.domain).not.toHaveProperty("verifyingContract");
    expect(typed.types).toBe(LINK_WALLETS_TYPES);
    expect(typed.primaryType).toBe("LinkWallets");
    expect(typed.message).toEqual({ walletA: first, walletB: second, deadline: DEADLINE });
  });

  it("hashes to the digest rebuilt from the EIP-712 spec", () => {
    const typed = buildLinkWalletsTypedData({ walletA: alice.address, walletB: bob.address, deadline: DEADLINE, nowSeconds: NOW });
    const [first, second] = sortWalletPair(alice.address, bob.address);
    expect(hashTypedData(typed)).toBe(linkWalletsDigest(first, second, DEADLINE));
  });

  test.prop([nonZeroAddress, nonZeroAddress, fc.boolean(), uint256], { numRuns: 200 })(
    "the message and its hash do not depend on the order or the case of the two wallets",
    (x, y, lowerY, deadline) => {
      fc.pre(x.toLowerCase() !== y.toLowerCase() && deadline > 0n);
      const b: Address = lowerY ? (y.toLowerCase() as Address) : y;
      const forward = buildLinkWalletsTypedData({ walletA: x, walletB: b, deadline, nowSeconds: 0n });
      const backward = buildLinkWalletsTypedData({ walletA: b, walletB: x, deadline, nowSeconds: 0n });
      expect(forward.message.walletA.toLowerCase()).toBe(backward.message.walletA.toLowerCase());
      expect(forward.message.walletB.toLowerCase()).toBe(backward.message.walletB.toLowerCase());
      expect(forward.message.walletA.toLowerCase() < forward.message.walletB.toLowerCase()).toBe(true);
      expect(forward.message.deadline).toBe(deadline);
      expect(hashTypedData(forward)).toBe(hashTypedData(backward));
      const [low, high] = [x.toLowerCase(), y.toLowerCase()].sort() as [Address, Address];
      expect(hashTypedData(forward)).toBe(linkWalletsDigest(low, high, deadline));
    },
  );

  it("security: an expired deadline (equal to or before now) is rejected", () => {
    const base = { walletA: alice.address, walletB: bob.address, nowSeconds: NOW };
    expect(() => buildLinkWalletsTypedData({ ...base, deadline: NOW })).toThrow(InvalidDeadlineError);
    expect(() => buildLinkWalletsTypedData({ ...base, deadline: NOW - 1n })).toThrow(InvalidDeadlineError);
    expect(() => buildLinkWalletsTypedData({ ...base, deadline: 0n })).toThrow(InvalidDeadlineError);
    expect(() => buildLinkWalletsTypedData({ ...base, deadline: -1n })).toThrow(InvalidDeadlineError);
    expect(buildLinkWalletsTypedData({ ...base, deadline: NOW + 1n }).message.deadline).toBe(NOW + 1n);
  });

  it("security: a deadline above uint256 is rejected, maxUint256 is accepted", () => {
    const base = { walletA: alice.address, walletB: bob.address, nowSeconds: NOW };
    expect(() => buildLinkWalletsTypedData({ ...base, deadline: maxUint256 + 1n })).toThrow(ValueOutOfRangeError);
    expect(buildLinkWalletsTypedData({ ...base, deadline: maxUint256 }).message.deadline).toBe(maxUint256);
  });

  it("security: zero address and same wallet are rejected by the builder too", () => {
    const base = { deadline: DEADLINE, nowSeconds: NOW };
    expect(() => buildLinkWalletsTypedData({ ...base, walletA: ZERO, walletB: bob.address })).toThrow(ZeroAddressError);
    expect(() => buildLinkWalletsTypedData({ ...base, walletA: bob.address, walletB: ZERO })).toThrow(ZeroAddressError);
    expect(() =>
      buildLinkWalletsTypedData({ ...base, walletA: bob.address, walletB: bob.address.toLowerCase() as Address }),
    ).toThrow(SameWalletError);
  });
});

describe("LinkWallets signature round trip", () => {
  it("each wallet's signature recovers that wallet and only that wallet", async () => {
    const typed = buildLinkWalletsTypedData({ walletA: alice.address, walletB: bob.address, deadline: DEADLINE, nowSeconds: NOW });
    const aliceSignature = await alice.signTypedData(typed);
    const bobSignature = await bob.signTypedData(typed);
    expect(await recoverTypedDataAddress({ ...typed, signature: aliceSignature })).toBe(alice.address);
    expect(await recoverTypedDataAddress({ ...typed, signature: bobSignature })).toBe(bob.address);
    expect(await verifyTypedData({ ...typed, address: alice.address, signature: aliceSignature })).toBe(true);
    expect(await verifyTypedData({ ...typed, address: bob.address, signature: bobSignature })).toBe(true);
  });

  it("security: wallet A's signature does not verify for wallet B", async () => {
    const typed = buildLinkWalletsTypedData({ walletA: alice.address, walletB: bob.address, deadline: DEADLINE, nowSeconds: NOW });
    const aliceSignature = await alice.signTypedData(typed);
    expect(await verifyTypedData({ ...typed, address: bob.address, signature: aliceSignature })).toBe(false);
  });

  it("a signature over the pair in one order verifies on the typed data rebuilt in the other order, lowercase too", async () => {
    const signed = buildLinkWalletsTypedData({ walletA: alice.address, walletB: bob.address, deadline: DEADLINE, nowSeconds: NOW });
    const aliceSignature = await alice.signTypedData(signed);
    const bobSignature = await bob.signTypedData(signed);
    const rebuilt = buildLinkWalletsTypedData({
      walletA: bob.address.toLowerCase() as Address,
      walletB: alice.address.toLowerCase() as Address,
      deadline: DEADLINE,
      nowSeconds: NOW,
    });
    expect(await verifyTypedData({ ...rebuilt, address: alice.address, signature: aliceSignature })).toBe(true);
    expect(await verifyTypedData({ ...rebuilt, address: bob.address, signature: bobSignature })).toBe(true);
  });

  it("security: a signature does not verify with another deadline", async () => {
    const typed = buildLinkWalletsTypedData({ walletA: alice.address, walletB: bob.address, deadline: DEADLINE, nowSeconds: NOW });
    const aliceSignature = await alice.signTypedData(typed);
    const later = buildLinkWalletsTypedData({ walletA: alice.address, walletB: bob.address, deadline: DEADLINE + 1n, nowSeconds: NOW });
    expect(await verifyTypedData({ ...later, address: alice.address, signature: aliceSignature })).toBe(false);
  });
});

describe("buildDeclareTransferCostTypedData", () => {
  const base = { chainId: 31337, index: INDEX, txHash: TX_HASH, recipient: alice.address, pricePerShareUsd: 12n * 10n ** 18n };

  it("builds the DeclareTransferCost typed data on the domain with the chainId", () => {
    const typed = buildDeclareTransferCostTypedData(base);
    expect(typed.domain).toEqual({ name: "OnChain Asset Manager", version: "1", chainId: 31337 });
    expect(typed.domain).not.toHaveProperty("verifyingContract");
    expect(typed.types).toBe(DECLARE_TRANSFER_COST_TYPES);
    expect(typed.primaryType).toBe("DeclareTransferCost");
    expect(typed.message).toEqual({
      index: INDEX,
      txHash: TX_HASH,
      recipient: alice.address,
      pricePerShareUsd: 12n * 10n ** 18n,
    });
  });

  it("does not modify the shared domain constant", () => {
    buildDeclareTransferCostTypedData(base);
    expect(USER_DATA_DOMAIN).not.toHaveProperty("chainId");
  });

  test.prop([fc.integer({ min: 1, max: 2 ** 31 }), nonZeroAddress, txHash, nonZeroAddress, uint256], { numRuns: 200 })(
    "the message carries the inputs unchanged and hashes to the digest rebuilt from the spec",
    (chainId, index, hash, recipient, price) => {
      const typed = buildDeclareTransferCostTypedData({ chainId, index, txHash: hash, recipient, pricePerShareUsd: price });
      expect(typed.domain.chainId).toBe(chainId);
      expect(typed.message).toEqual({ index, txHash: hash, recipient, pricePerShareUsd: price });
      expect(hashTypedData(typed)).toBe(declareTransferCostDigest(chainId, index, hash, recipient, price));
    },
  );

  it("security: a zero index or recipient is rejected, naming the field", () => {
    expect(() => buildDeclareTransferCostTypedData({ ...base, index: ZERO })).toThrow(ZeroAddressError);
    expect(() => buildDeclareTransferCostTypedData({ ...base, recipient: ZERO })).toThrow(ZeroAddressError);
    expect(thrown(() => buildDeclareTransferCostTypedData({ ...base, index: ZERO }))).toMatchObject({ field: "index" });
    expect(thrown(() => buildDeclareTransferCostTypedData({ ...base, recipient: ZERO }))).toMatchObject({ field: "recipient" });
  });

  it.each([
    ["31 bytes", `0x${"ab".repeat(31)}`],
    ["33 bytes", `0x${"ab".repeat(33)}`],
    ["not hex", `0x${"zz".repeat(32)}`],
    ["missing 0x", "ab".repeat(32)],
    ["empty", "0x"],
  ])("security: a txHash of %s is InvalidTxHashError", (_label, bad) => {
    expect(() => buildDeclareTransferCostTypedData({ ...base, txHash: bad as Hex })).toThrow(InvalidTxHashError);
  });

  // Was a bug (fixed 2026-12-10): viem size() rounds 63 nibbles up to 32 bytes, and the encoding right-padded the hash,
  // so the signed bytes32 was not the string the caller and the API hold.
  it("security: a txHash of 63 hex digits (odd length) is InvalidTxHashError", () => {
    const oddLength: Hex = `0x${"ab".repeat(31)}a`;
    expect(() => buildDeclareTransferCostTypedData({ ...base, txHash: oddLength })).toThrow(InvalidTxHashError);
  });

  it("accepts an uppercase-hex 32-byte txHash", () => {
    const upper: Hex = `0x${"AB".repeat(32)}`;
    expect(buildDeclareTransferCostTypedData({ ...base, txHash: upper }).message.txHash).toBe(upper);
  });

  it("security: pricePerShareUsd negative or above uint256 is rejected, 0 (a gift) and maxUint256 are accepted", () => {
    expect(() => buildDeclareTransferCostTypedData({ ...base, pricePerShareUsd: -1n })).toThrow(ValueOutOfRangeError);
    expect(() => buildDeclareTransferCostTypedData({ ...base, pricePerShareUsd: maxUint256 + 1n })).toThrow(ValueOutOfRangeError);
    expect(buildDeclareTransferCostTypedData({ ...base, pricePerShareUsd: 0n }).message.pricePerShareUsd).toBe(0n);
    expect(buildDeclareTransferCostTypedData({ ...base, pricePerShareUsd: maxUint256 }).message.pricePerShareUsd).toBe(maxUint256);
  });

  it("signature round trip: the recipient's signature recovers the recipient", async () => {
    const typed = buildDeclareTransferCostTypedData(base);
    const signature = await alice.signTypedData(typed);
    expect(await recoverTypedDataAddress({ ...typed, signature })).toBe(alice.address);
    expect(await verifyTypedData({ ...typed, address: alice.address, signature })).toBe(true);
    expect(await verifyTypedData({ ...typed, address: bob.address, signature })).toBe(false);
  });

  it("security: a signature for chainId 31337 does not recover the signer on chainId 31338", async () => {
    const signature = await alice.signTypedData(buildDeclareTransferCostTypedData(base));
    const otherChain = buildDeclareTransferCostTypedData({ ...base, chainId: 31338 });
    expect(await recoverTypedDataAddress({ ...otherChain, signature })).not.toBe(alice.address);
    expect(await verifyTypedData({ ...otherChain, address: alice.address, signature })).toBe(false);
  });

  it("security: a signature does not carry over to another price or another transfer", async () => {
    const signature = await alice.signTypedData(buildDeclareTransferCostTypedData(base));
    const otherPrice = buildDeclareTransferCostTypedData({ ...base, pricePerShareUsd: base.pricePerShareUsd + 1n });
    const otherTx = buildDeclareTransferCostTypedData({ ...base, txHash: `0x${"cd".repeat(32)}` });
    expect(await verifyTypedData({ ...otherPrice, address: alice.address, signature })).toBe(false);
    expect(await verifyTypedData({ ...otherTx, address: alice.address, signature })).toBe(false);
  });
});
