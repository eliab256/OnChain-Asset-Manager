import { buildLinkWalletsTypedData } from "@oam/sdk";
import { useCallback, useSyncExternalStore } from "react";
import type { Address, Hex } from "viem";
import { useConfig } from "wagmi";
import { signTypedData } from "wagmi/actions";
import { apiClient } from "../../api/client";
import { useRefreshPersonal } from "./queries";

/**
 * Time the two wallets have to sign. The API refuses a deadline more than one hour ahead of its clock; 30 minutes
 * leaves room for a slow switch between wallets and for a browser clock a little off the server's.
 */
const LINK_WINDOW_SECONDS = 30n * 60n;
const KEY = "oam.pending-link";

/** First half of a link: wallet A signed, wallet B still has to. Kept in sessionStorage so it survives a wallet change. */
export interface PendingLink {
  walletA: string;
  walletB: string;
  /** Unix seconds, string (as the API wants it). */
  deadline: string;
  signatureA: Hex;
}

function read(): PendingLink | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<PendingLink>;
    if (typeof value.walletA !== "string" || typeof value.walletB !== "string" || typeof value.deadline !== "string" || typeof value.signatureA !== "string") {
      return null;
    }
    // An expired link can't be completed: drop it instead of asking for a signature the API will refuse.
    if (BigInt(value.deadline) <= BigInt(Math.floor(Date.now() / 1000))) return null;
    return value as PendingLink;
  } catch {
    return null;
  }
}

// One shared copy for every component (the page and the link card must agree on the step), backed by sessionStorage.
// `justLinked` survives the remount of the card when the page switches layout after the link, so the user sees it worked.
interface LinkState {
  pending: PendingLink | null;
  justLinked: boolean;
}
let current: LinkState = { pending: read(), justLinked: false };
const listeners = new Set<() => void>();

function write(value: PendingLink | null, justLinked = false): void {
  current = { pending: value, justLinked };
  try {
    if (value) window.sessionStorage.setItem(KEY, JSON.stringify(value));
    else window.sessionStorage.removeItem(KEY);
  } catch {
    // not remembered: the link has to start again after a reload
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const snapshot = () => current;

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Linking two wallets (linkWallets): the connected wallet signs, the user switches to the other wallet, that one signs
 * the same message and the pair goes to the API. Both are EOA signatures of EIP-712 typed data, no transaction.
 */
export function useWalletLink() {
  const config = useConfig();
  const refresh = useRefreshPersonal();
  const { pending, justLinked } = useSyncExternalStore(subscribe, snapshot);
  const update = useCallback((value: PendingLink | null) => write(value), []);

  /** Step 1: the connected wallet signs the link with `other`. */
  const start = useCallback(
    async (connected: Address, other: Address) => {
      // The deadline is checked by the API against its own clock: the browser's is the right reference here, not the chain's.
      const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
      const deadline = nowSeconds + LINK_WINDOW_SECONDS;
      const typedData = buildLinkWalletsTypedData({ walletA: connected, walletB: other, deadline, nowSeconds });
      const signatureA = await signTypedData(config, { account: connected, ...typedData });
      update({ walletA: connected.toLowerCase(), walletB: other.toLowerCase(), deadline: deadline.toString(), signatureA });
    },
    [config, update],
  );

  /** Step 2: the other wallet, now connected, signs the same message; then the API links the two. */
  const complete = useCallback(
    async (connected: Address) => {
      if (!pending || !sameAddress(connected, pending.walletB)) throw new Error("Connect the second wallet first");
      const deadline = BigInt(pending.deadline);
      const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
      const typedData = buildLinkWalletsTypedData({ walletA: pending.walletA as Address, walletB: pending.walletB as Address, deadline, nowSeconds });
      const signatureB = await signTypedData(config, { account: connected, ...typedData });
      await apiClient.POST("/v1/wallet-links", {
        body: {
          wallets: [
            { address: pending.walletA, signature: pending.signatureA },
            { address: pending.walletB, signature: signatureB },
          ],
          deadline: pending.deadline,
        },
      });
      write(null, true);
      await refresh();
    },
    [config, pending, refresh],
  );

  const cancel = useCallback(() => update(null), [update]);
  /** Clears the "linked" confirmation, to start another link. */
  const dismiss = useCallback(() => update(null), [update]);

  return { pending, justLinked, start, complete, cancel, dismiss };
}
