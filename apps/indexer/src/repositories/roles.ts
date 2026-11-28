// RoleMember: who holds which role on the AccessControl contracts of the protocol, IndexManager and TimelockController
// (db.md, "Evento → tabella"; roadmap step 14). A current state: RoleGranted adds the row, RoleRevoked removes it. OZ
// emits RoleGranted only when the account did not have the role, and RoleRevoked only when it had it.
import type { Db } from "./db.js";

export type RoleGrant = {
  chainId: number;
  contract: string;
  /** bytes32 role id. */
  role: string;
  account: string;
  grantedBy: string;
  blockNumber: bigint;
  txHash: string;
};

const keyOf = (input: { chainId: number; contract: string; role: string; account: string }) => ({
  chainId: input.chainId,
  contract: input.contract.toLowerCase(),
  role: input.role.toLowerCase(),
  account: input.account.toLowerCase(),
});

/** RoleGranted: the row of (contract, role, account), with who granted it and where. */
export async function grantRole(db: Db, grant: RoleGrant): Promise<void> {
  const key = keyOf(grant);
  const values = { grantedBy: grant.grantedBy.toLowerCase(), grantedBlock: grant.blockNumber, grantedTxHash: grant.txHash.toLowerCase() };
  await db.roleMember.upsert({ where: { chainId_contract_role_account: key }, create: { ...key, ...values }, update: values });
}

/** RoleRevoked: the row goes. */
export async function revokeRole(db: Db, input: { chainId: number; contract: string; role: string; account: string }): Promise<void> {
  await db.roleMember.deleteMany({ where: keyOf(input) });
}

/**
 * Rollback (db.md, "Reorg", point 3): RoleMember rebuilt from the RoleGranted / RoleRevoked left in RawEvent, applied in
 * chain order, as a replay would. All the rows of the chain, not only the touched ones: role events are a few dozen,
 * and one rule (apply them again) is simpler than two.
 * @returns How many rows the chain has after the rebuild.
 */
export async function rebuildRoleMembers(db: Db, chainId: number): Promise<number> {
  await db.roleMember.deleteMany({ where: { chainId } });
  const events = await db.rawEvent.findMany({
    where: { chainId, eventName: { in: ["RoleGranted", "RoleRevoked"] } },
    orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
    select: { eventName: true, address: true, blockNumber: true, txHash: true, args: true },
  });
  for (const event of events) {
    const args = event.args as { role: string; account: string; sender: string };
    const key = { chainId, contract: event.address, role: args.role, account: args.account };
    if (event.eventName === "RoleGranted") await grantRole(db, { ...key, grantedBy: args.sender, blockNumber: event.blockNumber, txHash: event.txHash });
    else await revokeRole(db, key);
  }
  return db.roleMember.count({ where: { chainId } });
}
