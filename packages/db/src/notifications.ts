// The Json of Notification.payload, typed: written by the indexer, read by the API and the front-end (db.md,
// "Notifications"). One shape per NotificationType, with the type repeated inside so that a payload read on its own
// can be narrowed. The mapped type fails to compile when a NotificationType has no payload.
//
// Units: uint256 amounts as decimal strings (Json has no bigint), timestamps as Unix seconds, addresses in lowercase,
// weights in units of 1_000_000 = 100%.
import type { NotificationType } from "./generated/prisma/client.js";

type PayloadFields = {
  /** SharesMinted / SharesBurned of the recipient. */
  TRADE_CONFIRMED: {
    kind: "MINT" | "REDEEM";
    /** Shares minted or burned, 18 decimals. */
    shares: string;
    /** USDC 6 decimals: gross in for MINT, net out for REDEEM. */
    usdcAmount: string;
    /** USDC 6 decimals. */
    feeAmount: string;
  };
  /** Transfer of shares from another person (not a linked wallet). */
  SHARES_RECEIVED: {
    from: string;
    /** 18 decimals. */
    shares: string;
  };
  REBALANCE_EXECUTED: { origin: "DIRECT" | "WEIGHTS_UPDATE" };
  REBALANCE_FAILED: {
    origin: "DIRECT" | "WEIGHTS_UPDATE";
    /** Name of the custom error decoded from reasonData, null when it is not one of the protocol's. */
    error: string | null;
  };
  WEIGHTS_PROPOSED: {
    oldWeight0: number;
    oldWeight1: number;
    newWeight0: number;
    newWeight1: number;
    /** Unix seconds from which the update can be executed. */
    executableAt: number;
  };
  WEIGHTS_UPDATED: { weight0: number; weight1: number };
  /** The weights of the cancelled proposal. */
  WEIGHTS_CANCELLED: { weight0: number; weight1: number };
  /** No event: the feed is older than maxDelay at the timestamp of the block. */
  PRICE_FEED_STALE: {
    asset: string;
    feed: string;
    /** Unix seconds of the last round. */
    lastUpdatedAt: number;
    /** Seconds. */
    maxDelay: number;
  };
  PRICE_FEED_PROPOSED: {
    asset: string;
    /** Null when the asset had no feed (never the case for a proposal today, kept for safety). */
    oldFeed: string | null;
    newFeed: string;
    /** Seconds. */
    maxDelay: number;
    /** Unix seconds from which the update can be executed. */
    executableAt: number;
  };
  UPGRADE_SCHEDULED: {
    proxy: string;
    /** Decoded from the data of upgradeToAndCall. */
    newImplementation: string;
    operationId: string;
    /** Unix seconds from which the operation can be executed. */
    readyAt: number;
  };
  MULTISIG_TO_SIGN: MultisigPayload;
  MULTISIG_READY: MultisigPayload;
};

type MultisigPayload = {
  multisig: string;
  /** uint256 as a decimal string. */
  txId: string;
  /** Target of the proposed call. */
  target: string;
  /** Confirmations after the event, and the threshold. */
  confirmations: number;
  required: number;
};

/** The payload of one notification type. */
export type NotificationPayloadOf<T extends NotificationType> = { type: T } & PayloadFields[T];

/** The payload of any notification: a union discriminated on `type`. */
export type NotificationPayload = { [T in NotificationType]: NotificationPayloadOf<T> }[NotificationType];
