// Step 12 of localHelpers/indexer-roadmap.md with a fake node: the life of a PriceFeedProposal (overwrite, explicit
// cancel, expiry, reopening on a reorg), with block timestamps chosen by the test. No PriceFeed row exists, so the
// read at the end of each block makes no call (the fake node serves no eth_call); a PriceFeedUpdated for that asset
// shows the IndexerError of an unknown feed.
import { priceFeedManagerAbi } from "@oam/abi";
import { ContractKind, ProposalStatus } from "@oam/db";
import type { Address, Hex, Log } from "viem";
import { describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { processRange, type RangeDeps } from "../src/pipeline.js";
import { useTestDatabase } from "./helpers/db.js";
import { dumpChainState } from "./helpers/dump.js";
import { FakeChain, eventLog, hash } from "./helpers/fakeChain.js";

const CHAIN = 31337;
const PFM: Address = "0x00000000000000000000000000000000000000e2";
const ASSET: Address = "0x00000000000000000000000000000000000000f0";
const FEED_A: Address = "0x00000000000000000000000000000000000000fa";
const FEED_B: Address = "0x00000000000000000000000000000000000000fb";
const T0 = 1_700_000_000n;
const DAY = 86_400n;

type Pos = { blockNumber: bigint; blockHash: Hex; txHash: Hex; logIndex: number };
type BlockSpec = { timestamp: bigint; logs: (at: (tx: string, logIndex: number) => Pos) => Log[] };

const proposedLog = (p: Pos, feed: Address, executableAt: bigint) => eventLog(priceFeedManagerAbi, PFM, p, "PriceFeedUpdateProposed", { asset: ASSET, feed, maxDelay: 3600, executableAt });
const cancelledLog = (p: Pos, feed: Address) => eventLog(priceFeedManagerAbi, PFM, p, "PriceFeedUpdateCancelled", { asset: ASSET, cancelledFeed: feed, cancelledMaxDelay: 3600 });

describe("price feed proposals with a fake node", () => {
  const db = useTestDatabase();

  function write(fake: FakeChain, from: bigint, tag: string, specs: BlockSpec[]): void {
    for (const n of [...fake.blocks.keys()]) if (n >= from) fake.blocks.delete(n);
    fake.logs = fake.logs.filter((log) => (log.blockNumber ?? 0n) < from);
    specs.forEach((spec, i) => {
      const n = from + BigInt(i);
      const block = fake.addBlock(n, `${n}${tag}`, spec.timestamp);
      fake.logs.push(...spec.logs((tx, logIndex) => ({ blockNumber: n, blockHash: block.hash, txHash: hash(tx), logIndex })));
    });
  }
  async function setup(): Promise<FakeChain> {
    const fake = new FakeChain();
    write(fake, 1n, "a", [{ timestamp: T0, logs: () => [] }]);
    await db().contract.create({ data: { chainId: CHAIN, address: PFM, kind: ContractKind.PRICE_FEED_MANAGER, startBlock: 1n } });
    return fake;
  }
  const deps = (fake: FakeChain): RangeDeps => ({ prisma: db(), client: fake.client(), chainId: CHAIN, handlers, batchSize: 10, mismatchRetryDelayMs: 0 });
  const proposals = () => db().priceFeedProposal.findMany({ where: { chainId: CHAIN }, orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }] });

  it("overwrite, explicit cancel and expiry follow the rules of the weights proposals", async () => {
    const fake = await setup();
    const executableAt = T0 + 2n * DAY;
    write(fake, 2n, "a", [
      { timestamp: T0 + 12n, logs: (at) => [proposedLog(at("p2", 0), FEED_A, executableAt)] },
      // Executable: a new proposal overwrites it (Cancelled, then Proposed, same tx).
      { timestamp: executableAt + 12n, logs: (at) => [cancelledLog(at("o3", 0), FEED_A), proposedLog(at("o3", 1), FEED_B, executableAt + 2n * DAY)] },
      // Explicit cancel of the second, then a third left to expire.
      { timestamp: executableAt + 24n, logs: (at) => [cancelledLog(at("c4", 0), FEED_B), proposedLog(at("p4", 1), FEED_A, executableAt + 2n * DAY + 24n)] },
      { timestamp: executableAt + 6n * DAY, logs: () => [] },
    ]);
    await processRange(deps(fake), 2n, 5n);
    expect((await proposals()).map((p) => ({ feed: p.feed, status: p.status, overwritten: p.overwritten, closedTx: p.closedTxHash }))).toEqual([
      { feed: FEED_A, status: ProposalStatus.CANCELLED, overwritten: true, closedTx: hash("o3") },
      { feed: FEED_B, status: ProposalStatus.CANCELLED, overwritten: false, closedTx: hash("c4") },
      { feed: FEED_A, status: ProposalStatus.EXPIRED, overwritten: false, closedTx: null },
    ]);
  });

  it("a PriceFeedUpdated for an asset without a PriceFeed closes the proposal and writes an IndexerError", async () => {
    const fake = await setup();
    const executableAt = T0 + 2n * DAY;
    write(fake, 2n, "a", [
      { timestamp: T0 + 12n, logs: (at) => [proposedLog(at("p2", 0), FEED_B, executableAt)] },
      {
        timestamp: executableAt + 12n,
        logs: (at) => [eventLog(priceFeedManagerAbi, PFM, at("u3", 0), "PriceFeedUpdated", { asset: ASSET, oldFeed: FEED_A, newFeed: FEED_B, maxDelay: 3600 })],
      },
    ]);
    await processRange(deps(fake), 2n, 3n);
    expect((await proposals()).map((p) => p.status)).toEqual([ProposalStatus.EXECUTED]);
    const tags = (await db().indexerError.findMany({ where: { chainId: CHAIN }, orderBy: { id: "asc" } })).map((e) => e.context?.split(" ")[0]);
    expect(tags).toContain("unknownPriceFeed");
    expect(await db().priceFeed.count({ where: { chainId: CHAIN } })).toBe(0);
  });

  it("a reorg opens again a proposal closed in a cancelled block, and the DB matches a replay", async () => {
    const fake = await setup();
    const executableAt = T0 + 2n * DAY;
    write(fake, 2n, "a", [
      { timestamp: T0 + 12n, logs: (at) => [proposedLog(at("p2", 0), FEED_A, executableAt)] },
      { timestamp: T0 + 24n, logs: (at) => [cancelledLog(at("c3", 0), FEED_A)] },
    ]);
    await processRange(deps(fake), 2n, 3n);
    expect((await proposals())[0]?.status).toBe(ProposalStatus.CANCELLED);

    write(fake, 3n, "b", [
      { timestamp: T0 + 24n, logs: () => [] },
      { timestamp: T0 + 36n, logs: () => [] },
    ]);
    const result = await processRange(deps(fake), 4n, 4n);
    expect(result.reorgs[0]?.summary).toMatchObject({ priceFeedProposalsReopened: 1 });
    const [row] = await proposals();
    expect({ status: row?.status, closedTx: row?.closedTxHash, overwritten: row?.overwritten }).toEqual({ status: ProposalStatus.PENDING, closedTx: null, overwritten: false });

    const after = await dumpChainState(db(), CHAIN);
    await db().priceFeedProposal.deleteMany({ where: { chainId: CHAIN } });
    await db().block.deleteMany({ where: { chainId: CHAIN } });
    await db().rawEvent.deleteMany({ where: { chainId: CHAIN } });
    await db().checkpoint.deleteMany({ where: { chainId: CHAIN } });
    // The same range as the first run: blocks 2 to 4.
    await processRange(deps(fake), 2n, 4n);
    expect(await dumpChainState(db(), CHAIN)).toEqual(after);
  });
});
