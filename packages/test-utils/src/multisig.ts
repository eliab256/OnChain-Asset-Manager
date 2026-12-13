// The MultiSigWallet of the anvil deploy driven by its real owners (anvil accounts 1, 2 and 3, threshold 2), with
// calls and EIP-712 confirmation signatures built by @oam/sdk, as the front-end will. For step 15 of the roadmap.
import { protocolAddresses } from "@oam/abi";
import { MultiSigCalls, anvil, buildConfirmTypedData, permitDomainFromEip712Domain, type MethodParameters } from "@oam/sdk";
import { createPublicClient, createWalletClient, http, type Address, type Hex, type TransactionReceipt } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ANVIL_CHAIN_ID } from "./anvil.js";

// Anvil's dev keys 1, 2 and 3: the owners in deployments/31337.json (multiSigWallet.owners). Public test values, not
// secrets. multiSigDriver checks them against getOwners() before the first call.
const OWNER_KEYS = [
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
] as const;
export type Owner = 0 | 1 | 2;

/** A confirmation signature as the API stores it in MultisigSignature. */
export type ConfirmSignature = { signer: Address; signature: Hex; nonce: bigint; digest: Hex };

export type MultiSigDriver = {
  multiSig: Address;
  addressOf: (owner: Owner) => Address;
  /** Sends a call from an owner: 1 transaction, 1 block. Throws if it reverts. */
  send: (owner: Owner, call: MethodParameters) => Promise<TransactionReceipt>;
  /** Submits a call to `target` with no value and no data from owner 0, and returns its txId and receipt. */
  submit: (target: Address) => Promise<{ txId: bigint; receipt: TransactionReceipt }>;
  /** The owner's EIP-712 confirmation of `txId`, with the nonce and digest the contract has for it now. */
  sign: (owner: Owner, txId: bigint) => Promise<ConfirmSignature>;
};

export function multiSigDriver(rpcUrl: string): MultiSigDriver {
  const transport = http(rpcUrl, { retryCount: 0 });
  const publicClient = createPublicClient({ chain: anvil, transport, cacheTime: 0 });
  const owners = OWNER_KEYS.map((key) => createWalletClient({ chain: anvil, transport, account: privateKeyToAccount(key) }));
  const multiSig = protocolAddresses[ANVIL_CHAIN_ID].multiSigWallet;
  const wallet = (owner: Owner) => owners[owner] as (typeof owners)[number];

  let checked = false;
  async function send(owner: Owner, call: MethodParameters): Promise<TransactionReceipt> {
    if (!checked) {
      const onChain = (await publicClient.readContract(MultiSigCalls.ownersRead(multiSig))).map((o) => o.toLowerCase());
      const ours = owners.map((o) => o.account.address.toLowerCase());
      if (ours.some((o) => !onChain.includes(o))) throw new Error(`the test owners ${ours.join(", ")} are not the MultiSig's (${onChain.join(", ")})`);
      checked = true;
    }
    const signer = wallet(owner);
    const hash = await signer.sendTransaction({ to: call.to, data: call.calldata, value: call.value, chain: anvil, account: signer.account });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`MultiSig call reverted (${hash})`);
    return receipt;
  }

  return {
    multiSig,
    addressOf: (owner) => wallet(owner).account.address,
    send,
    async submit(target) {
      const txId = await publicClient.readContract(MultiSigCalls.transactionCountRead(multiSig));
      const receipt = await send(0, MultiSigCalls.submitCallParameters({ multiSig, call: { to: target, calldata: "0x", value: 0n } }));
      return { txId, receipt };
    },
    async sign(owner, txId) {
      const signer = wallet(owner).account.address;
      const [domainResult, transaction, nonce, digest] = await Promise.all([
        publicClient.readContract(MultiSigCalls.eip712DomainRead(multiSig)),
        publicClient.readContract(MultiSigCalls.transactionRead({ multiSig, txId })),
        publicClient.readContract(MultiSigCalls.confirmNonceRead({ multiSig, txId, owner: signer })),
        publicClient.readContract(MultiSigCalls.confirmDigestRead({ multiSig, txId, signer })),
      ]);
      // getTransaction returns a tuple: target, value, data, executed, confirmations.
      const [target, value, data] = transaction;
      const typed = buildConfirmTypedData({ domain: permitDomainFromEip712Domain(domainResult), txId, target, value, data, nonce });
      const signature = await wallet(owner).signTypedData({ ...typed, account: wallet(owner).account });
      return { signer, signature, nonce, digest };
    },
  };
}
