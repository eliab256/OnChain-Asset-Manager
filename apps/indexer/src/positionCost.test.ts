// Unit tests of computeGroupCosts of @oam/db (roadmap step 13; db.md, "Costo delle posizioni"). They live here because
// @oam/db has no test runner and the indexer is its first user. Shares and USD have 18 decimals, USDC 6.
import { computeGroupCosts, type CostEvent } from "@oam/db";
import { describe, expect, it } from "vitest";

const E18 = 10n ** 18n;
const USDC = (n: bigint) => n * 10n ** 6n;
const shares = (n: bigint) => n * E18;
const usd = (n: bigint) => n * E18;
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const P = "0x00000000000000000000000000000000000000c3";
const noPrice = () => undefined;
let nextId = 1n;
const transfer = (from: string, to: string, value: bigint, txHash = "0xt"): CostEvent => ({ kind: "TRANSFER", transferId: nextId++, from, to, value, txHash });

describe("computeGroupCosts", () => {
  it("seed and mint add to the cost (the mint gross, fee included)", () => {
    const { wallets } = computeGroupCosts(new Set([A]), [
      { kind: "SEED", user: A, shares: shares(100n), seedUsd: usd(100n) },
      { kind: "MINT", user: A, shares: shares(1_000n), usdcIn: USDC(1_010n) },
    ], noPrice);
    expect(wallets.get(A)).toEqual({ costBasisUsd: usd(1_110n), unknownCostShares: 0n, realizedPnlUsd: 0n });
  });

  it("a redeem takes out the cost in proportion and realizes the PnL on the USDC received", () => {
    const { wallets } = computeGroupCosts(new Set([A]), [
      { kind: "MINT", user: A, shares: shares(1_000n), usdcIn: USDC(1_000n) },
      { kind: "REDEEM", user: A, shares: shares(500n), usdcOut: USDC(550n) },
    ], noPrice);
    expect(wallets.get(A)).toEqual({ costBasisUsd: usd(500n), unknownCostShares: 0n, realizedPnlUsd: usd(50n) });
  });

  it("shares sent to another person leave at cost with no PnL; without a declared price they arrive at unknown cost", () => {
    const sent = transfer(A, P, shares(200n));
    const sender = computeGroupCosts(new Set([A]), [{ kind: "MINT", user: A, shares: shares(1_000n), usdcIn: USDC(1_000n) }, sent], noPrice);
    expect(sender.wallets.get(A)).toEqual({ costBasisUsd: usd(800n), unknownCostShares: 0n, realizedPnlUsd: 0n });
    // The sender's group writes no TransferCost: the row belongs to the recipient's group.
    expect(sender.transfers).toEqual([]);

    const recipient = computeGroupCosts(new Set([P]), [sent], noPrice);
    expect(recipient.wallets.get(P)).toEqual({ costBasisUsd: 0n, unknownCostShares: shares(200n), realizedPnlUsd: 0n });
    expect(recipient.transfers).toEqual([{ transferId: sent.kind === "TRANSFER" ? sent.transferId : 0n, selfTransfer: false, costBasisUsd: null }]);
  });

  it("with a declared price the received shares carry price × value", () => {
    const sent = transfer(A, P, shares(200n), "0xdeclared");
    const price = (txHash: string, recipient: string) => (txHash === "0xdeclared" && recipient === P ? 15n * 10n ** 17n : undefined);
    const { wallets, transfers } = computeGroupCosts(new Set([P]), [sent], price);
    expect(wallets.get(P)).toEqual({ costBasisUsd: usd(300n), unknownCostShares: 0n, realizedPnlUsd: 0n });
    expect(transfers.map((t) => ({ self: t.selfTransfer, cost: t.costBasisUsd }))).toEqual([{ self: false, cost: usd(300n) }]);
  });

  it("an exit takes the known and the unknown part in proportion, and the PnL counts only the known part", () => {
    // A holds 900 shares at known cost (900 USD) and 100 at unknown cost; it redeems 500 for 600 USDC.
    const received = transfer(P, A, shares(100n));
    const { wallets } = computeGroupCosts(new Set([A]), [
      { kind: "MINT", user: A, shares: shares(900n), usdcIn: USDC(900n) },
      received,
      { kind: "REDEEM", user: A, shares: shares(500n), usdcOut: USDC(600n) },
    ], noPrice);
    // knownOut = 500 × 900 / 1000 = 450, costOut = 900 × 450 / 900 = 450; proceeds on the known part = 600 × 450 / 500 = 540.
    expect(wallets.get(A)).toEqual({ costBasisUsd: usd(450n), unknownCostShares: shares(50n), realizedPnlUsd: usd(90n) });
  });

  it("between linked wallets the cost and the unknown part move with the shares, and the group's total stays the same", () => {
    const received = transfer(P, A, shares(100n));
    const self = transfer(A, B, shares(300n));
    const { wallets, transfers } = computeGroupCosts(new Set([A, B]), [
      { kind: "MINT", user: A, shares: shares(900n), usdcIn: USDC(900n) },
      received,
      self,
    ], noPrice);
    // knownOut = 300 × 900 / 1000 = 270, costOut = 270; the other 30 shares move at unknown cost.
    expect(wallets.get(A)).toEqual({ costBasisUsd: usd(630n), unknownCostShares: shares(70n), realizedPnlUsd: 0n });
    expect(wallets.get(B)).toEqual({ costBasisUsd: usd(270n), unknownCostShares: shares(30n), realizedPnlUsd: 0n });
    expect(transfers.map((t) => ({ self: t.selfTransfer, cost: t.costBasisUsd }))).toEqual([
      { self: false, cost: null },
      { self: true, cost: usd(270n) },
    ]);
  });

  it("a transfer to itself changes nothing and is a self-transfer carrying its share of the cost", () => {
    const { wallets, transfers } = computeGroupCosts(new Set([A]), [{ kind: "MINT", user: A, shares: shares(1_000n), usdcIn: USDC(1_000n) }, transfer(A, A, shares(250n))], noPrice);
    expect(wallets.get(A)).toEqual({ costBasisUsd: usd(1_000n), unknownCostShares: 0n, realizedPnlUsd: 0n });
    expect(transfers.map((t) => ({ self: t.selfTransfer, cost: t.costBasisUsd }))).toEqual([{ self: true, cost: usd(250n) }]);
  });

  it("every wallet of the group is in the result, at zero when no event touched it", () => {
    const { wallets } = computeGroupCosts(new Set([A, B]), [{ kind: "MINT", user: A, shares: shares(10n), usdcIn: USDC(10n) }], noPrice);
    expect(wallets.get(B)).toEqual({ costBasisUsd: 0n, unknownCostShares: 0n, realizedPnlUsd: 0n });
  });

  it("an exit from a wallet with no balance (an event missed) moves nothing", () => {
    const { wallets } = computeGroupCosts(new Set([A]), [{ kind: "REDEEM", user: A, shares: shares(5n), usdcOut: USDC(5n) }], noPrice);
    expect(wallets.get(A)).toEqual({ costBasisUsd: 0n, unknownCostShares: 0n, realizedPnlUsd: 0n });
  });
});
