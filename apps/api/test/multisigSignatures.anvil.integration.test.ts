// Off-chain confirmations of the MultiSig against anvil (roadmap step 13, api.md §11): the owners of the anvil deploy
// sign with @oam/sdk as the front-end will, and the API checks the signature against the nonce and digest of the chain
// at the indexer's checkpoint. The rows the indexer would write (wallet, proposal, confirmations, checkpoint) are
// written through Prisma, mirroring the chain, so each case can place the checkpoint where it needs it.
import { ANVIL_CHAIN_ID, multiSigDriver, probeAnvil, type MultiSigDriver, type Owner } from "@oam/test-utils";
import { MultiSigCalls } from "@oam/sdk";
import { createTestClient, http, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChainClients, type ChainClients } from "../src/chain.js";
import { useApp } from "./helpers/app.js";
import { useTestDatabase } from "./helpers/db.js";
import { testRpcUrl } from "./helpers/env.js";

const rpcUrl = testRpcUrl();
const probe = await probeAnvil(rpcUrl);
const v1 = `/v1/${ANVIL_CHAIN_ID}`;
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const N = HALF_N * 2n + 1n;

type Signature = { signer: string; signature: string; nonce: string; digest: string; submittedAt: string; updatedAt: string };

describe.skipIf(probe.client === undefined)(`MultiSig signatures${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  // The chain client counts its RPC reads, to check the cache per block (api.md §11, "RPC reads per block").
  const rpcReads = { readContract: 0, getBalance: 0 };
  const countingChains = () => {
    const client = createChainClients(new Map([[ANVIL_CHAIN_ID, rpcUrl]])).get(ANVIL_CHAIN_ID);
    if (client === undefined) throw new Error("no anvil client");
    const counted = new Proxy(client, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver) as unknown;
        if ((key === "readContract" || key === "getBalance") && typeof value === "function") {
          return (...args: unknown[]) => {
            rpcReads[key] += 1;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return value;
      },
    });
    return new Map([[ANVIL_CHAIN_ID, counted]]) as ChainClients;
  };
  const { request } = useApp(db, { chains: countingChains });
  const noRpc = useApp(db);
  const testClient = createTestClient({ mode: "anvil", transport: http(rpcUrl, { retryCount: 0 }) });
  let driver: MultiSigDriver;
  let snapshot: Hex;
  beforeAll(async () => {
    snapshot = await testClient.snapshot();
    driver = multiSigDriver(rpcUrl);
  });
  afterAll(async () => {
    await testClient.revert({ id: snapshot });
  });

  const wallet = () => driver.multiSig.toLowerCase();
  const owner = (o: Owner) => driver.addressOf(o).toLowerCase();
  // cacheTime 0: viem would answer from a block number up to 4 s old, a checkpoint before the proposal.
  const head = () => probe.client?.getBlockNumber({ cacheTime: 0 }) ?? Promise.resolve(0n);

  /** The checkpoint of the indexer at `block`. */
  async function checkpoint(block: bigint): Promise<void> {
    await db().checkpoint.upsert({
      where: { chainId: ANVIL_CHAIN_ID },
      create: { chainId: ANVIL_CHAIN_ID, lastBlockNumber: block, lastBlockHash: `0x${"cd".repeat(32)}` },
      update: { lastBlockNumber: block },
    });
  }

  /** A new proposal on chain, mirrored in the DB as the indexer would write it, with the checkpoint at the head. */
  async function proposal(): Promise<bigint> {
    const { txId, receipt } = await driver.submit(driver.multiSig);
    if ((await db().multisigWallet.count()) === 0) {
      await db().multisigWallet.create({ data: { chainId: ANVIL_CHAIN_ID, address: wallet(), owners: [0, 1, 2].map((o) => owner(o as Owner)), requiredConfirmations: 2, createdBlock: 1n } });
      await db().rawEvent.create({
        data: {
          chainId: ANVIL_CHAIN_ID, blockNumber: 1n, blockHash: `0x${"01".repeat(32)}`, txHash: `0x${"02".repeat(32)}`, logIndex: 0, timestamp: new Date(1000),
          address: wallet(), eventName: "MultiSigInitialized", args: { owners: [0, 1, 2].map((o) => driver.addressOf(o as Owner)), requiredConfirmations: "2" },
        },
      });
    }
    await db().multisigTransaction.create({
      data: {
        chainId: ANVIL_CHAIN_ID, wallet: wallet(), txId: txId.toString(), proposer: owner(0), target: wallet(), value: "0", data: "0x",
        blockNumber: receipt.blockNumber, txHash: receipt.transactionHash, logIndex: 0, timestamp: new Date(),
      },
    });
    await checkpoint(await head());
    return txId;
  }

  /** An on-chain confirmation (or revoke) by `o`, mirrored in MultisigConfirmation and RawEvent. */
  async function confirmOnChain(o: Owner, txId: bigint, revoke = false): Promise<bigint> {
    const call = revoke ? MultiSigCalls.revokeCallParameters({ multiSig: driver.multiSig, txId }) : MultiSigCalls.confirmCallParameters({ multiSig: driver.multiSig, txId });
    const receipt = await driver.send(o, call);
    const key = { chainId: ANVIL_CHAIN_ID, wallet: wallet(), txId: txId.toString(), owner: owner(o) };
    await db().multisigConfirmation.upsert({
      where: { chainId_wallet_txId_owner: key },
      create: { ...key, active: !revoke, confirmedBlock: receipt.blockNumber, confirmedTxHash: receipt.transactionHash },
      update: { active: !revoke },
    });
    await db().rawEvent.create({
      data: {
        chainId: ANVIL_CHAIN_ID, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, txHash: receipt.transactionHash, logIndex: 0, timestamp: new Date(),
        address: wallet(), eventName: revoke ? "ConfirmationRevoked" : "TransactionConfirmed", args: { txId: txId.toString(), owner: driver.addressOf(o) },
      },
    });
    return receipt.blockNumber;
  }

  async function submit(txId: bigint, body: { signer: string; signature: string }, expected: number, app = request) {
    const res = await app(`${v1}/multisig/transactions/${txId}/signatures`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = (await res.json()) as { data: Signature; code: string; detail: string };
    expect(res.status, JSON.stringify(json)).toBe(expected);
    return json;
  }
  async function getJson<T>(path: string): Promise<T> {
    const res = await request(path);
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: T }).data;
  }

  it("stores a valid signature, lists it, takes the proposal out of the signer's pending, closes its notification, and the contract accepts it", async () => {
    const txId = await proposal();
    const notification = (o: Owner) =>
      db().notification.create({
        data: { chainId: ANVIL_CHAIN_ID, recipient: owner(o), type: "MULTISIG_TO_SIGN", dedupKey: `${wallet()}:${txId}`, payload: { multisig: wallet(), txId: txId.toString(), target: wallet(), confirmations: 0, required: 2 } },
      });
    await notification(1);
    await notification(2);
    const signed = await driver.sign(1, txId);

    const { data } = await submit(txId, { signer: signed.signer, signature: signed.signature }, 200);

    expect(data).toMatchObject({ signer: owner(1), signature: signed.signature.toLowerCase(), nonce: signed.nonce.toString(), digest: signed.digest.toLowerCase() });
    expect(await getJson<Signature[]>(`${v1}/multisig/transactions/${txId}/signatures`)).toEqual([data]);
    const pendingOf = async (o: Owner) => (await getJson<{ txId: string }[]>(`${v1}/multisig/owners/${owner(o)}/pending`)).map((t) => t.txId);
    expect(await pendingOf(1)).not.toContain(txId.toString());
    expect(await pendingOf(2)).toContain(txId.toString());
    expect(await getJson<unknown[]>(`${v1}/multisig/owners/${privateKeyToAccount(generatePrivateKey()).address}/pending`)).toEqual([]);
    const notes = await db().notification.findMany({ orderBy: { recipient: "asc" }, select: { recipient: true, read: true, readAt: true } });
    expect(notes.find((n) => n.recipient === owner(1))).toMatchObject({ read: true, readAt: expect.any(Date) as Date });
    expect(notes.find((n) => n.recipient === owner(2))).toMatchObject({ read: false, readAt: null });
    expect((await getJson<{ txId: string; validSignatures: number }[]>(`${v1}/multisig/transactions`)).find((t) => t.txId === txId.toString())?.validSignatures).toBe(1);

    // Anyone can now use it on chain: here owner 2 sends it.
    const receipt = await driver.send(2, MultiSigCalls.confirmWithSigCallParameters({ multiSig: driver.multiSig, txId, signer: driver.addressOf(1), signature: data.signature as Hex }));
    expect(receipt.status).toBe("success");
  });

  it("accepts v = 0 / 1 and stores it as 27 / 28; refuses a high-s signature before the chain", async () => {
    const txId = await proposal();
    const signed = await driver.sign(0, txId);
    const v = parseInt(signed.signature.slice(130), 16);
    const low = `${signed.signature.slice(0, 130)}${(v - 27).toString(16).padStart(2, "0")}`;

    const { data } = await submit(txId, { signer: signed.signer, signature: low }, 200);
    expect(data.signature).toBe(signed.signature.toLowerCase());

    const s = BigInt(`0x${signed.signature.slice(66, 130)}`);
    const high = `${signed.signature.slice(0, 66)}${(N - s).toString(16).padStart(64, "0")}${(v === 27 ? 28 : 27).toString(16)}`;
    expect((await submit(txId, { signer: signed.signer, signature: high }, 400, noRpc.request)).code).toBe("INVALID_SIGNATURE");
  });

  it("refuses with the DB alone, before any RPC: a missing or executed proposal, a non-owner, an owner already confirmed", async () => {
    const txId = await proposal();
    const signed = await driver.sign(0, txId);
    const stranger = privateKeyToAccount(generatePrivateKey());
    const body = { signer: signed.signer, signature: signed.signature };

    // The app without RPC: every refusal below is decided before the chain is asked.
    expect((await submit(txId + 100n, body, 404, noRpc.request)).code).toBe("MULTISIG_TX_NOT_FOUND");
    expect((await submit(txId, { signer: stranger.address, signature: signed.signature }, 400, noRpc.request)).code).toBe("INVALID_SIGNATURE");
    await confirmOnChain(0, txId);
    expect((await submit(txId, body, 409, noRpc.request)).code).toBe("ALREADY_CONFIRMED");
    const other = await driver.sign(1, txId);
    expect((await submit(txId, { signer: other.signer, signature: other.signature }, 503, noRpc.request)).code).toBe("RPC_UNAVAILABLE");
    await db().multisigTransaction.update({ where: { chainId_wallet_txId: { chainId: ANVIL_CHAIN_ID, wallet: wallet(), txId: txId.toString() } }, data: { executed: true } });
    expect((await submit(txId, { signer: other.signer, signature: other.signature }, 409, noRpc.request)).code).toBe("MULTISIG_TX_EXECUTED");
    expect(await db().multisigSignature.count()).toBe(0);
  });

  it("refuses another owner's signature, and a signature made before a revoke; accepts the new one", async () => {
    const txId = await proposal();
    const before = await driver.sign(1, txId);
    const of2 = await driver.sign(2, txId);
    expect((await submit(txId, { signer: before.signer, signature: of2.signature }, 400)).code).toBe("INVALID_SIGNATURE");

    await confirmOnChain(1, txId);
    await confirmOnChain(1, txId, true);
    await checkpoint(await head());
    expect((await submit(txId, { signer: before.signer, signature: before.signature }, 400)).code).toBe("INVALID_SIGNATURE");

    const after = await driver.sign(1, txId);
    expect(after.nonce).toBe(before.nonce + 1n);
    expect((await submit(txId, { signer: after.signer, signature: after.signature }, 200)).data.nonce).toBe(after.nonce.toString());
  });

  it("refuses an owner the indexer still sees as confirmed, and accepts the same signature once it has seen the revoke", async () => {
    const txId = await proposal();
    const confirmedAt = await confirmOnChain(2, txId);
    // The revoke happens on chain, but the indexer stopped at the confirmation: its rows still say confirmed.
    const revokedAt = await (async () => {
      const receipt = await driver.send(2, MultiSigCalls.revokeCallParameters({ multiSig: driver.multiSig, txId }));
      return receipt.blockNumber;
    })();
    await checkpoint(confirmedAt);
    const signed = await driver.sign(2, txId);
    expect((await submit(txId, { signer: signed.signer, signature: signed.signature }, 409)).code).toBe("ALREADY_CONFIRMED");

    // The indexer sees the revoke: the same signature now passes.
    await db().multisigConfirmation.updateMany({ where: { owner: owner(2) }, data: { active: false } });
    await checkpoint(revokedAt);
    expect((await submit(txId, { signer: signed.signer, signature: signed.signature }, 200)).data.nonce).toBe(signed.nonce.toString());
  });

  it("answers INVALID_SIGNATURE for a nonce the checkpoint does not have yet, with a hint to retry", async () => {
    const txId = await proposal();
    await confirmOnChain(0, txId);
    const confirmedAt = await head();
    await confirmOnChain(0, txId, true);
    // The indexer saw the revoke in its rows (as after a quick catch-up) but the checkpoint stays at the confirmation:
    // the chain at that block still has the old nonce.
    await checkpoint(confirmedAt);
    const signed = await driver.sign(0, txId);

    const refused = await submit(txId, { signer: signed.signer, signature: signed.signature }, 400);
    expect(refused.code).toBe("INVALID_SIGNATURE");
    expect(refused.detail).toContain("indexer");
  });

  it("replaces the signature of a signer, also one no longer VALID", async () => {
    const txId = await proposal();
    const signed = await driver.sign(1, txId);
    const first = (await submit(txId, { signer: signed.signer, signature: signed.signature }, 200)).data;
    await db().multisigSignature.updateMany({ data: { status: "INVALIDATED", usedTxHash: `0x${"ee".repeat(32)}` } });
    expect(await getJson<Signature[]>(`${v1}/multisig/transactions/${txId}/signatures`)).toEqual([]);

    const again = (await submit(txId, { signer: signed.signer, signature: signed.signature }, 200)).data;

    expect(again.submittedAt).toBe(first.submittedAt);
    expect(await db().multisigSignature.findMany({ select: { status: true, usedTxHash: true } })).toEqual([{ status: "VALID", usedTxHash: null }]);
    expect(await getJson<Signature[]>(`${v1}/multisig/transactions/${txId}/signatures`)).toHaveLength(1);
  });

  it("reads nonce, digest and balance once per block of the checkpoint, however many requests ask", async () => {
    const txId = await proposal();
    const forged = { signer: driver.addressOf(1), signature: (await driver.sign(2, txId)).signature };
    const before = { ...rpcReads };

    for (let i = 0; i < 3; i += 1) expect((await submit(txId, forged, 400)).code).toBe("INVALID_SIGNATURE");
    for (let i = 0; i < 3; i += 1) expect((await request(`${v1}/multisig`)).status).toBe(200);
    expect(rpcReads.readContract - before.readContract).toBe(2);
    expect(rpcReads.getBalance - before.getBalance).toBe(1);

    // A new checkpoint: the reads are made again, once.
    await proposal();
    expect((await submit(txId, forged, 400)).code).toBe("INVALID_SIGNATURE");
    await request(`${v1}/multisig`);
    expect(rpcReads.readContract - before.readContract).toBe(4);
    expect(rpcReads.getBalance - before.getBalance).toBe(2);
  });

  it("answers 500, not RPC_UNAVAILABLE, when the contract reverts: the DB has a proposal the chain does not", async () => {
    const real = await proposal();
    const signed = await driver.sign(0, real);
    const ghost = real + 1000n;
    await db().multisigTransaction.create({
      data: { chainId: ANVIL_CHAIN_ID, wallet: wallet(), txId: ghost.toString(), proposer: owner(0), target: wallet(), value: "0", data: "0x", blockNumber: 1n, txHash: `0x${"9a".repeat(32)}`, logIndex: 0, timestamp: new Date() },
    });

    expect((await submit(ghost, { signer: signed.signer, signature: signed.signature }, 500)).code).toBe("INTERNAL_ERROR");
  });
});
