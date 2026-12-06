// The indexer as a child process (src/index.ts run by node with tsx), for the tests that need the real entry point:
// the live loop, SIGINT / SIGTERM and the exit code. The generic part is startServiceProcess of @oam/node-utils.
import { fileURLToPath } from "node:url";
import { startServiceProcess, type ServiceProcess } from "@oam/node-utils";

export type { LogLine } from "@oam/node-utils";
export type IndexerProcess = ServiceProcess;

const INDEXER_DIR = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Starts the indexer with `env` on top of the test process's environment. Variables set here win over
 * apps/indexer/.env, because dotenv does not override what is already set (an empty string included).
 */
export function startIndexer(env: Record<string, string>): IndexerProcess {
  return startServiceProcess({ name: "indexer", cwd: INDEXER_DIR, entry: "src/index.ts", env });
}
