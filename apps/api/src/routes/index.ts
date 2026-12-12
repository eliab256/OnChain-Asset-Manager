// Every /v1 route of the API, in the order of the route table of api.md §7. The app mounts this list, and the OpenAPI
// document is generated from it: a route missing here exists for neither.
import type { RouteDefinition } from "../http/route.js";
import {
  getIndexActionsLogRoute,
  getMultisigInfoRoute,
  getMultisigSignaturesRoute,
  getMultisigTransactionRoute,
  getMultisigTransactionsRoute,
  getPendingMultisigSignaturesRoute,
  getPriceFeedHistoryRoute,
  getPriceFeedProposalsRoute,
  getPriceFeedsRoute,
  getProtocolContractsRoute,
  getRoleHistoryRoute,
  getRolesRoute,
  getTimelockOperationsRoute,
  getUpgradeHistoryRoute,
  submitMultisigSignatureRoute,
} from "./governance.js";
import { getAssetPriceHistoryRoute, getIndexFeesHistoryRoute, getIndexNavHistoryRoute, getIndexRebalancesRoute, getIndexTradesRoute } from "./history.js";
import {
  getIndexCompositionRoute,
  getIndexHoldersRoute,
  getIndexRoute,
  getIndexStatsRoute,
  getIndexWeightsHistoryRoute,
  getPendingWeightProposalRoute,
  listIndexesRoute,
} from "./indexes.js";
import {
  getCollectableFeesRoute,
  getExecutableWeightUpdatesRoute,
  getFailedActionsRoute,
  getIndexerStatusRoute,
  getIndexesToRebalanceRoute,
  getKeeperAttemptsRoute,
  getStalePriceFeedsRoute,
} from "./keeper.js";
import {
  declareTransferCostRoute,
  getLinkedWalletsRoute,
  getPendingTransferCostsRoute,
  getUserNotificationsRoute,
  linkWalletsRoute,
  markNotificationsReadRoute,
  unlinkWalletRoute,
} from "./me.js";
import { getSessionRoute, getSiweNonceRoute, logoutAllRoute, logoutRoute, verifySiweRoute } from "./session.js";
import { getUserAllowancesRoute, getUserBalancesRoute, getUserPositionsRoute, getUserTradesRoute, getUserTransfersRoute } from "./users.js";

export const apiRoutes: readonly RouteDefinition[] = [
  // Index
  listIndexesRoute,
  getIndexRoute,
  getIndexCompositionRoute,
  getIndexStatsRoute,
  getIndexHoldersRoute,
  getPendingWeightProposalRoute,
  getIndexWeightsHistoryRoute,
  getIndexNavHistoryRoute,
  getIndexRebalancesRoute,
  getIndexTradesRoute,
  getIndexFeesHistoryRoute,
  getAssetPriceHistoryRoute,
  // User
  getUserBalancesRoute,
  getUserPositionsRoute,
  getUserTradesRoute,
  getUserTransfersRoute,
  getUserAllowancesRoute,
  getUserNotificationsRoute,
  markNotificationsReadRoute,
  declareTransferCostRoute,
  getPendingTransferCostsRoute,
  // Session (global: valid on every chain)
  getSiweNonceRoute,
  verifySiweRoute,
  getSessionRoute,
  logoutRoute,
  logoutAllRoute,
  linkWalletsRoute,
  getLinkedWalletsRoute,
  unlinkWalletRoute,
  // Admin and governance
  getRolesRoute,
  getRoleHistoryRoute,
  getMultisigInfoRoute,
  getMultisigTransactionsRoute,
  getMultisigTransactionRoute,
  getMultisigSignaturesRoute,
  submitMultisigSignatureRoute,
  getPendingMultisigSignaturesRoute,
  getTimelockOperationsRoute,
  getUpgradeHistoryRoute,
  getPriceFeedsRoute,
  getPriceFeedProposalsRoute,
  getPriceFeedHistoryRoute,
  getIndexActionsLogRoute,
  getProtocolContractsRoute,
  // Keeper and operations
  getIndexesToRebalanceRoute,
  getExecutableWeightUpdatesRoute,
  getCollectableFeesRoute,
  getFailedActionsRoute,
  getStalePriceFeedsRoute,
  getKeeperAttemptsRoute,
  getIndexerStatusRoute,
];
