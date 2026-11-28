// Every handler of the indexer, by event name. An event missing here is only stored in RawEvent.
import { approval, indexInitialized, indexRebalanced, sharesBurned, sharesMinted, transfer } from "./indexContract.js";
import { indexActionFailed, indexActionTriggered, indexCreated } from "./indexManager.js";
import type { HandlerMap } from "./types.js";

export const handlers: HandlerMap = {
  Approval: approval,
  IndexActionFailed: indexActionFailed,
  IndexActionTriggered: indexActionTriggered,
  IndexCreated: indexCreated,
  IndexInitialized: indexInitialized,
  IndexRebalanced: indexRebalanced,
  SharesBurned: sharesBurned,
  SharesMinted: sharesMinted,
  Transfer: transfer,
};
