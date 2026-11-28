// Handlers of RoleGranted / RoleRevoked on the IndexManager and the TimelockController (roadmap step 14): RoleMember.
// Both change a current-state row instead of inserting one of their own, so they write only on a block written for the
// first time (blockIsNew): processed again, an old RoleGranted would give back a role revoked later.
import { ContractKind } from "@oam/db";
import { grantRole, revokeRole } from "../repositories/roles.js";
import type { Handler } from "./types.js";

const KINDS = [ContractKind.INDEX_MANAGER, ContractKind.TIMELOCK];

/** RoleGranted(role, account, sender): the account holds the role on the emitting contract, granted by `sender`. */
export const roleGranted: Handler<"RoleGranted"> = {
  kinds: KINDS,
  async handle({ db, chainId, block, log, blockIsNew }) {
    if (!blockIsNew) return undefined;
    const { role, account, sender } = log.args;
    await grantRole(db, { chainId, contract: log.address, role, account, grantedBy: sender, blockNumber: block.number, txHash: log.txHash });
    return undefined;
  },
};

/** RoleRevoked(role, account, sender): the account no longer holds the role (revoked, or renounced). */
export const roleRevoked: Handler<"RoleRevoked"> = {
  kinds: KINDS,
  async handle({ db, chainId, log, blockIsNew }) {
    if (!blockIsNew) return undefined;
    await revokeRole(db, { chainId, contract: log.address, role: log.args.role, account: log.args.account });
    return undefined;
  },
};
