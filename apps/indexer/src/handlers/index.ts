// Every handler of the indexer, by event name. An event missing here is only stored in RawEvent.
import { approval, indexInitialized, indexRebalanced, sharesBurned, sharesMinted, transfer } from "./indexContract.js";
import { indexActionFailed, indexActionTriggered, indexCreated } from "./indexManager.js";
import { priceFeedRegistered, priceFeedUpdateCancelled, priceFeedUpdated, priceFeedUpdateProposed } from "./priceFeeds.js";
import { roleGranted, roleRevoked } from "./roles.js";
import { confirmationRevoked, multiSigInitialized, transactionConfirmed, transactionExecuted, transactionSubmitted } from "./multisig.js";
import { callExecuted, callSalt, callScheduled, cancelled, minDelayChange, upgraded } from "./timelock.js";
import type { HandlerMap } from "./types.js";
import {
  feesCollected,
  weightsUpdateCancelled,
  weightsUpdated,
  weightsUpdateProposed,
  weightsUpdateRebalanceFailed,
  weightsUpdateRebalanceSkipped,
} from "./weights.js";

export const handlers: HandlerMap = {
  Approval: approval,
  CallExecuted: callExecuted,
  CallSalt: callSalt,
  CallScheduled: callScheduled,
  Cancelled: cancelled,
  ConfirmationRevoked: confirmationRevoked,
  FeesCollected: feesCollected,
  IndexActionFailed: indexActionFailed,
  IndexActionTriggered: indexActionTriggered,
  IndexCreated: indexCreated,
  IndexInitialized: indexInitialized,
  IndexRebalanced: indexRebalanced,
  MinDelayChange: minDelayChange,
  MultiSigInitialized: multiSigInitialized,
  PriceFeedRegistered: priceFeedRegistered,
  PriceFeedUpdateCancelled: priceFeedUpdateCancelled,
  PriceFeedUpdated: priceFeedUpdated,
  PriceFeedUpdateProposed: priceFeedUpdateProposed,
  RoleGranted: roleGranted,
  RoleRevoked: roleRevoked,
  SharesBurned: sharesBurned,
  SharesMinted: sharesMinted,
  TransactionConfirmed: transactionConfirmed,
  TransactionExecuted: transactionExecuted,
  TransactionSubmitted: transactionSubmitted,
  Transfer: transfer,
  Upgraded: upgraded,
  WeightsUpdateCancelled: weightsUpdateCancelled,
  WeightsUpdated: weightsUpdated,
  WeightsUpdateProposed: weightsUpdateProposed,
  WeightsUpdateRebalanceFailed: weightsUpdateRebalanceFailed,
  WeightsUpdateRebalanceSkipped: weightsUpdateRebalanceSkipped,
};
