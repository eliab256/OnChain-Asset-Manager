// Step 14 of localHelpers/indexer-roadmap.md: RoleMember from RoleGranted / RoleRevoked of the IndexManager and of the
// TimelockController, against anvil: the roles of the deploy, a grant and a revoke sent by the MultiSig (impersonated,
// it holds DEFAULT_ADMIN_ROLE), and a reorg that cancels a revoke. Needs anvil with the deployment of
// deployments/31337.json (make dev, or anvil --load-state .anvil/31337.json); the transactions are reverted at the end.
import { protocolAddresses } from "@oam/abi";
import { IndexManagerCalls } from "@oam/sdk";
import { createTestClient, http, parseAbi, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { processRange, type RangeDeps } from "../src/pipeline.js";
import { backfill } from "../src/runner.js";
import { ANVIL_CHAIN_ID, probeAnvil, testRpcUrl } from "./helpers/anvil.js";
import { resetDatabase, useTestDatabase } from "./helpers/db.js";
import { dumpChainState } from "./helpers/dump.js";
import { prepareMint, type Minter } from "./helpers/mint.js";

const probe = await probeAnvil();
const fixed = protocolAddresses[ANVIL_CHAIN_ID];
const lower = (address: string) => address.toLowerCase();
const accessControlAbi = parseAbi(["function hasRole(bytes32 role, address account) view returns (bool)"]);
/** Anvil's account 0, the deployer: after the deploy it holds no role of the IndexManager (CLAUDE.md, "Architettura"). */
const DEPLOYER: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
/** An account that holds no role before the test. */
const NEW_KEEPER: Address = "0x000000000000000000000000000000000000ae75";

describe.skipIf(probe.client === undefined)(`roles against anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const client = probe.client as PublicClient;
  const testClient = createTestClient({ mode: "anvil", transport: http(testRpcUrl(), { retryCount: 0 }) });
  const deps = (): RangeDeps => ({ prisma: db(), client, chainId: ANVIL_CHAIN_ID, handlers, batchSize: 2000 });
  let snapshotId: Hex;
  let minter: Minter;
  let granted: TransactionReceipt;
  let revoked: TransactionReceipt;
  const rebalancerRole = IndexManagerCalls.roleHash("REBALANCER");
  const member = (contract: Address, role: Hex, account: Address) =>
    db().roleMember.findUnique({ where: { chainId_contract_role_account: { chainId: ANVIL_CHAIN_ID, contract: lower(contract), role, account: lower(account) } } });

  beforeAll(async () => {
    snapshotId = await testClient.snapshot();
    minter = await prepareMint(testRpcUrl());
    // A keeper added and removed again, and one added for good.
    granted = await minter.sendAsMultiSig(IndexManagerCalls.grantRoleCallParameters({ indexManager: fixed.indexManager, role: "FEE_COLLECTOR", account: NEW_KEEPER }));
    await minter.sendAsMultiSig(IndexManagerCalls.grantRoleCallParameters({ indexManager: fixed.indexManager, role: "REBALANCER", account: NEW_KEEPER }));
    revoked = await minter.sendAsMultiSig(IndexManagerCalls.revokeRoleCallParameters({ indexManager: fixed.indexManager, role: "REBALANCER", account: NEW_KEEPER }));
  }, 60_000);
  afterAll(async () => {
    await testClient.revert({ id: snapshotId });
  });

  it("RoleMember matches hasRole on the chain for every (contract, role, account) that a role event ever named", async () => {
    await backfill(deps(), fixed);
    const events = await db().rawEvent.findMany({ where: { chainId: ANVIL_CHAIN_ID, eventName: { in: ["RoleGranted", "RoleRevoked"] } } });
    expect(events.length).toBeGreaterThan(0);
    const seen = new Set<string>();
    for (const event of events) {
      const { role, account } = event.args as { role: Hex; account: Address };
      const key = `${event.address}:${role}:${account}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const onChain = await client.readContract({ address: event.address as Address, abi: accessControlAbi, functionName: "hasRole", args: [role, account] });
      expect({ key, stored: (await member(event.address as Address, role, account)) !== null }).toEqual({ key, stored: onChain });
    }
    // Both AccessControl contracts of the protocol are covered.
    const contracts = new Set((await db().roleMember.findMany({ where: { chainId: ANVIL_CHAIN_ID }, select: { contract: true } })).map((r) => r.contract));
    expect([...contracts].sort()).toEqual([lower(fixed.indexManager), lower(fixed.timelock)].sort());
  });

  it("the deploy leaves the four IndexManager roles to the MultiSig and none to the deployer", async () => {
    await backfill(deps(), fixed);
    for (const role of ["DEFAULT_ADMIN", "ASSET_MANAGER", "REBALANCER", "FEE_COLLECTOR"] as const) {
      expect(await member(fixed.indexManager, IndexManagerCalls.roleHash(role), fixed.multiSigWallet)).not.toBeNull();
      expect(await member(fixed.indexManager, IndexManagerCalls.roleHash(role), DEPLOYER)).toBeNull();
    }
  });

  it("a grant writes who granted it and where, a revoke removes the row", async () => {
    await backfill(deps(), fixed);
    const row = await member(fixed.indexManager, IndexManagerCalls.roleHash("FEE_COLLECTOR"), NEW_KEEPER);
    expect({ grantedBy: row?.grantedBy, block: row?.grantedBlock, tx: row?.grantedTxHash }).toEqual({ grantedBy: lower(fixed.multiSigWallet), block: granted.blockNumber, tx: granted.transactionHash });
    expect(await member(fixed.indexManager, rebalancerRole, NEW_KEEPER)).toBeNull();
    expect(revoked.status).toBe("success");
  });

  it("processing again the block of a grant revoked later does not give the role back", async () => {
    await backfill(deps(), fixed);
    const grantBlock = revoked.blockNumber - 1n;
    await processRange(deps(), grantBlock, grantBlock);
    await backfill(deps(), fixed);
    expect(await member(fixed.indexManager, rebalancerRole, NEW_KEEPER)).toBeNull();
  });

  // Last: it moves the chain (its own snapshot, reverted inside).
  it("a reorg that cancels a revoke gives the role back with its original grant, and the DB matches a replay", async () => {
    await backfill(deps(), fixed);
    const keeper = minter.keeperOf("rebalancer");
    const before = await member(fixed.indexManager, rebalancerRole, keeper);
    expect(before).not.toBeNull();
    const fork = await testClient.snapshot();
    await minter.sendAsMultiSig(IndexManagerCalls.revokeRoleCallParameters({ indexManager: fixed.indexManager, role: "REBALANCER", account: keeper }));
    await backfill(deps(), fixed);
    expect(await member(fixed.indexManager, rebalancerRole, keeper)).toBeNull();

    await testClient.revert({ id: fork });
    await testClient.mine({ blocks: 2 });
    const result = await backfill(deps(), fixed);
    expect(result.range.reorgs).toHaveLength(1);
    expect(await member(fixed.indexManager, rebalancerRole, keeper)).toEqual(before);

    const afterRollback = await dumpChainState(db(), ANVIL_CHAIN_ID);
    await resetDatabase(db());
    await backfill(deps(), fixed);
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(afterRollback);
  });
});
