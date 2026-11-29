// Step 15 of localHelpers/indexer-roadmap.md: the MultiSig driven by its real owners (2 of 3), with confirmation
// signatures stored in MultisigSignature as the API would, against anvil. Proposals, confirmations (direct and with a
// signature), a revoke, executions, the status of every signature, and a reorg that cancels an execution. Needs anvil
// with the deployment of deployments/31337.json (make dev, or anvil --load-state .anvil/31337.json); the transactions
// are reverted at the end.
import { protocolAddresses } from "@oam/abi";
import { SignatureStatus } from "@oam/db";
import { MultiSigCalls } from "@oam/sdk";
import { createTestClient, http, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { processRange, type RangeDeps } from "../src/pipeline.js";
import { backfill, bootstrap } from "../src/runner.js";
import { ANVIL_CHAIN_ID, probeAnvil, testRpcUrl } from "./helpers/anvil.js";
import { resetDatabase, useTestDatabase } from "./helpers/db.js";
import { dumpChainState } from "./helpers/dump.js";
import { multiSigDriver, type ConfirmSignature, type MultiSigDriver } from "./helpers/multisig.js";

const probe = await probeAnvil();
const fixed = protocolAddresses[ANVIL_CHAIN_ID];
const lower = (address: string) => address.toLowerCase();
/** The target of the proposals: an account with no code, so the call of an execution always succeeds. */
const TARGET: Address = "0x000000000000000000000000000000000000beef";

describe.skipIf(probe.client === undefined)(`MultiSig against anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const client = probe.client as PublicClient;
  const testClient = createTestClient({ mode: "anvil", transport: http(testRpcUrl(), { retryCount: 0 }) });
  const deps = (): RangeDeps => ({ prisma: db(), client, chainId: ANVIL_CHAIN_ID, handlers, batchSize: 2000 });
  let snapshotId: Hex;
  let ms: MultiSigDriver;
  let firstBlock: bigint;
  /** Signatures by name, with the proposal they confirm: stored before indexing, as the API would have. */
  const signatures: Record<string, ConfirmSignature & { txId: bigint }> = {};
  let tx0: bigint;
  let tx1: bigint;
  let tx2: bigint;
  let executed0: TransactionReceipt;
  let usedWithSig: TransactionReceipt;
  let revoked: TransactionReceipt;

  /** Indexes up to the block before the scenario, stores the signatures (the wallet row exists by then), then the rest. */
  async function indexWithSignatures(): Promise<void> {
    const start = await bootstrap(db(), ANVIL_CHAIN_ID, fixed);
    await processRange(deps(), start.fromBlock, firstBlock - 1n);
    for (const s of Object.values(signatures)) {
      await db().multisigSignature.create({
        data: { chainId: ANVIL_CHAIN_ID, wallet: lower(ms.multiSig), txId: s.txId.toString(), signer: lower(s.signer), signature: s.signature, nonce: s.nonce.toString(), digest: s.digest },
      });
    }
    await backfill(deps(), fixed);
  }
  const signatureStatus = async (name: string) =>
    (await db().multisigSignature.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, signer: lower(signatures[name]?.signer ?? "0x"), txId: (signatures[name]?.txId ?? 0n).toString() } })).status;
  const transaction = (txId: bigint) => db().multisigTransaction.findUniqueOrThrow({ where: { chainId_wallet_txId: { chainId: ANVIL_CHAIN_ID, wallet: lower(ms.multiSig), txId: txId.toString() } } });

  beforeAll(async () => {
    snapshotId = await testClient.snapshot();
    ms = multiSigDriver(testRpcUrl());
    const single = (txId: bigint) => ({ multiSig: ms.multiSig, txId });

    // tx0: owner 0 confirms, owner 1's signature is used by owner 2 as a relayer, owner 2's own signature is left
    // behind when owner 2 confirms directly, then owner 0 executes.
    const submitted0 = await ms.submit(TARGET);
    tx0 = submitted0.txId;
    firstBlock = submitted0.receipt.blockNumber;
    signatures.used = { ...(await ms.sign(1, tx0)), txId: tx0 };
    signatures.direct = { ...(await ms.sign(2, tx0)), txId: tx0 };
    await ms.send(0, MultiSigCalls.confirmCallParameters(single(tx0)));
    usedWithSig = await ms.send(2, MultiSigCalls.confirmWithSigCallParameters({ ...single(tx0), signer: ms.addressOf(1), signature: signatures.used.signature }));
    await ms.send(2, MultiSigCalls.confirmCallParameters(single(tx0)));
    executed0 = await ms.send(0, MultiSigCalls.executeCallParameters(single(tx0)));

    // tx1: owner 0 confirms and revokes (its signature is invalidated), owners 2 and 0 confirm, the execution archives
    // owner 1's unused signature.
    tx1 = (await ms.submit(TARGET)).txId;
    signatures.revoked = { ...(await ms.sign(0, tx1)), txId: tx1 };
    signatures.archived = { ...(await ms.sign(1, tx1)), txId: tx1 };
    await ms.send(0, MultiSigCalls.confirmCallParameters(single(tx1)));
    revoked = await ms.send(0, MultiSigCalls.revokeCallParameters(single(tx1)));
    await ms.send(2, MultiSigCalls.confirmCallParameters(single(tx1)));
    await ms.send(0, MultiSigCalls.confirmCallParameters(single(tx1)));
    await ms.send(0, MultiSigCalls.executeCallParameters(single(tx1)));

    // tx2: one confirmation and owner 1's signature waiting, for the reorg test.
    tx2 = (await ms.submit(TARGET)).txId;
    signatures.pending = { ...(await ms.sign(1, tx2)), txId: tx2 };
    await ms.send(0, MultiSigCalls.confirmCallParameters(single(tx2)));
  }, 90_000);
  afterAll(async () => {
    await testClient.revert({ id: snapshotId });
  });

  it("MultiSigInitialized gives the wallet with the owners and threshold of the chain", async () => {
    await indexWithSignatures();
    const row = await db().multisigWallet.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: lower(ms.multiSig) } } });
    const owners = await client.readContract(MultiSigCalls.ownersRead(ms.multiSig));
    const required = await client.readContract(MultiSigCalls.requiredConfirmationsRead(ms.multiSig));
    expect({ owners: row.owners, required: row.requiredConfirmations }).toEqual({ owners: owners.map(lower), required: Number(required) });
  });

  it("proposals and confirmations match the chain: counts, executions, who confirmed and who revoked", async () => {
    await indexWithSignatures();
    for (const txId of [tx0, tx1, tx2]) {
      const row = await transaction(txId);
      const [target, value, data, executed, confirmations] = await client.readContract(MultiSigCalls.transactionRead({ multiSig: ms.multiSig, txId }));
      expect({ target: row.target, value: BigInt(row.value.toFixed()), data: row.data, executed: row.executed, confirmations: row.confirmations, proposer: row.proposer }).toEqual({
        target: lower(target),
        value,
        data,
        executed,
        confirmations: Number(confirmations),
        proposer: lower(ms.addressOf(0)),
      });
      for (const owner of [0, 1, 2] as const) {
        const confirmed = await client.readContract(MultiSigCalls.isConfirmedRead({ multiSig: ms.multiSig, txId, owner: ms.addressOf(owner) }));
        const stored = await db().multisigConfirmation.findUnique({
          where: { chainId_wallet_txId_owner: { chainId: ANVIL_CHAIN_ID, wallet: lower(ms.multiSig), txId: txId.toString(), owner: lower(ms.addressOf(owner)) } },
        });
        expect({ txId, owner, active: stored?.active ?? false }).toEqual({ txId, owner, active: confirmed });
      }
    }
    const tx0Row = await transaction(tx0);
    expect({ executor: tx0Row.executor, executedTx: tx0Row.executedTxHash }).toEqual({ executor: lower(ms.addressOf(0)), executedTx: executed0.transactionHash });
    // Owner 0 on tx1: confirmed, revoked, confirmed again: active, with the revoke cleared.
    const again = await db().multisigConfirmation.findUniqueOrThrow({
      where: { chainId_wallet_txId_owner: { chainId: ANVIL_CHAIN_ID, wallet: lower(ms.multiSig), txId: tx1.toString(), owner: lower(ms.addressOf(0)) } },
    });
    expect({ active: again.active, revokedBlock: again.revokedBlock }).toEqual({ active: true, revokedBlock: null });
    expect(revoked.status).toBe("success");
  });

  it("each signature ends in the status the chain gives it: used, left behind by a direct confirm, revoked, archived, pending", async () => {
    await indexWithSignatures();
    expect({
      used: await signatureStatus("used"),
      direct: await signatureStatus("direct"),
      revoked: await signatureStatus("revoked"),
      archived: await signatureStatus("archived"),
      pending: await signatureStatus("pending"),
    }).toEqual({
      used: SignatureStatus.USED,
      direct: SignatureStatus.INVALIDATED,
      revoked: SignatureStatus.INVALIDATED,
      archived: SignatureStatus.ARCHIVED,
      pending: SignatureStatus.VALID,
    });
    const used = await db().multisigSignature.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, signer: lower(ms.addressOf(1)), txId: tx0.toString() } });
    expect(used.usedTxHash).toBe(usedWithSig.transactionHash);
  });

  /** The MultiSig notifications of a proposal of the scenario, as [type, recipient, read], sorted. */
  const notificationsOf = async (txId: bigint) =>
    (
      await db().notification.findMany({
        where: { chainId: ANVIL_CHAIN_ID, type: { in: ["MULTISIG_TO_SIGN", "MULTISIG_READY"] }, AND: [{ payload: { path: ["multisig"], equals: lower(ms.multiSig) } }, { payload: { path: ["txId"], equals: txId.toString() } }] },
        orderBy: [{ type: "asc" }, { recipient: "asc" }],
      })
    ).map((n) => [n.type, n.recipient, n.read]);

  it("every owner gets MULTISIG_TO_SIGN at submit and MULTISIG_READY at the threshold; a confirmation closes its own, an execution all", async () => {
    await indexWithSignatures();
    const owners = ([0, 1, 2] as const).map((i) => lower(ms.addressOf(i))).sort();
    // Executed: everything closed. tx1 reached the threshold once (the revoke had brought it back to one).
    for (const txId of [tx0, tx1]) {
      // Enum order of the schema: MULTISIG_TO_SIGN before MULTISIG_READY.
      expect(await notificationsOf(txId)).toEqual([...owners.map((o) => ["MULTISIG_TO_SIGN", o, true]), ...owners.map((o) => ["MULTISIG_READY", o, true])]);
    }
    // tx2: owner 0 confirmed, the other two still have to sign; below the threshold, no READY.
    expect(await notificationsOf(tx2)).toEqual(owners.map((o) => ["MULTISIG_TO_SIGN", o, o === lower(ms.addressOf(0))]));
    const ready = await db().notification.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, type: "MULTISIG_READY", payload: { path: ["txId"], equals: tx0.toString() } } });
    expect({ payload: ready.payload, readAt: ready.readAt }).toEqual({
      payload: { type: "MULTISIG_READY", multisig: lower(ms.multiSig), txId: tx0.toString(), target: lower(TARGET), confirmations: 2, required: 2 },
      readAt: null,
    });
  });

  it("a notification read by a person stays read through a reorg; one closed by the indexer opens again", async () => {
    await indexWithSignatures();
    const owner1 = lower(ms.addressOf(1));
    const owner2 = lower(ms.addressOf(2));
    const where = (recipient: string) => ({ chainId: ANVIL_CHAIN_ID, type: "MULTISIG_TO_SIGN" as const, recipient, payload: { path: ["txId"], equals: tx2.toString() } });
    // As markNotificationsRead of the API would: owner 2 reads its notification.
    await db().notification.updateMany({ where: where(owner2), data: { read: true, readAt: new Date() } });
    const fork = await testClient.snapshot();
    await ms.send(2, MultiSigCalls.confirmCallParameters({ multiSig: ms.multiSig, txId: tx2 }));
    await ms.send(1, MultiSigCalls.executeCallParameters({ multiSig: ms.multiSig, txId: tx2 }));
    await backfill(deps(), fixed);
    expect((await db().notification.findFirstOrThrow({ where: where(owner1) })).read).toBe(true);

    await testClient.revert({ id: fork });
    await testClient.mine({ blocks: 3 });
    const result = await backfill(deps(), fixed);
    expect(result.range.reorgs[0]?.summary).toMatchObject({ multisigNotificationsReopened: 1 });
    expect((await db().notification.findFirstOrThrow({ where: where(owner1) })).read).toBe(false);
    expect((await db().notification.findFirstOrThrow({ where: where(owner2) })).read).toBe(true);
    expect(await db().notification.count({ where: { chainId: ANVIL_CHAIN_ID, type: "MULTISIG_READY", payload: { path: ["txId"], equals: tx2.toString() } } })).toBe(0);
  });

  // Last: it moves the chain (its own snapshot, reverted inside).
  it("a reorg that cancels a confirmation with a signature and an execution brings the signature back to VALID", async () => {
    await indexWithSignatures();
    const before = await transaction(tx2);
    const fork = await testClient.snapshot();
    await ms.send(2, MultiSigCalls.confirmWithSigCallParameters({ multiSig: ms.multiSig, txId: tx2, signer: ms.addressOf(1), signature: signatures.pending?.signature ?? "0x" }));
    await ms.send(0, MultiSigCalls.executeCallParameters({ multiSig: ms.multiSig, txId: tx2 }));
    await backfill(deps(), fixed);
    expect({ status: await signatureStatus("pending"), executed: (await transaction(tx2)).executed }).toEqual({ status: SignatureStatus.USED, executed: true });

    await testClient.revert({ id: fork });
    await testClient.mine({ blocks: 3 });
    const result = await backfill(deps(), fixed);
    expect(result.range.reorgs).toHaveLength(1);
    expect(result.range.reorgs[0]?.summary).toMatchObject({ multisigUnexecuted: 1, multisigSignaturesRestored: 1 });
    expect(await signatureStatus("pending")).toBe(SignatureStatus.VALID);
    const after = await transaction(tx2);
    expect({ executed: after.executed, executor: after.executor, confirmations: after.confirmations }).toEqual({ executed: before.executed, executor: before.executor, confirmations: before.confirmations });
    const used = await db().multisigSignature.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, signer: lower(ms.addressOf(1)), txId: tx2.toString() } });
    expect(used.usedTxHash).toBeNull();

    // The closures made by the cancelled confirmation and execution are undone: owners 1 and 2 have to sign again.
    expect(await notificationsOf(tx2)).toEqual(([0, 1, 2] as const).map((i) => lower(ms.addressOf(i))).sort().map((o) => ["MULTISIG_TO_SIGN", o, o === lower(ms.addressOf(0))]));

    // The chain tables match a replay (signatures are not chain state: the dump leaves them out).
    const afterRollback = await dumpChainState(db(), ANVIL_CHAIN_ID);
    await resetDatabase(db());
    await backfill(deps(), fixed);
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(afterRollback);
  });
});
