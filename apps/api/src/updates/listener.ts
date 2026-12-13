// The LISTEN connection of one API instance (api.md §12): a pg client of its own, outside Prisma's pool, on the
// channel where the indexer announces every block it commits. When it drops the hub ends every stream, and the
// connection opens again after a pause that grows from 1 s to 30 s.
import { BLOCK_CHANNEL, parseBlockNotification, type BlockNotification } from "@oam/db";
import { errorFields, logger } from "@oam/node-utils";
import pg from "pg";

export const LISTEN_RETRY_INITIAL_MS = 1_000;
export const LISTEN_RETRY_MAX_MS = 30_000;

export type BlockListener = {
  /** Closes the connection and stops the reconnections. */
  stop: () => Promise<void>;
};

/**
 * Opens the LISTEN connection and keeps it open until `stop`.
 * @param onBlock Every notice of the channel, parsed (a malformed one is logged and dropped).
 * @param onState true once LISTEN is active, false when the connection is lost.
 */
export function startBlockListener(
  databaseUrl: string,
  onBlock: (notice: BlockNotification) => void,
  onState: (listening: boolean) => void,
  retry: { initialMs: number; maxMs: number } = { initialMs: LISTEN_RETRY_INITIAL_MS, maxMs: LISTEN_RETRY_MAX_MS },
): BlockListener {
  let stopped = false;
  let client: pg.Client | undefined;
  let timer: NodeJS.Timeout | undefined;
  let pause = retry.initialMs;

  const scheduleReconnect = (): void => {
    if (stopped || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void connect();
    }, pause);
    pause = Math.min(pause * 2, retry.maxMs);
  };

  const lost = (current: pg.Client, error?: unknown): void => {
    if (client !== current) return;
    client = undefined;
    onState(false);
    current.removeAllListeners();
    // A client that failed may still hold a socket: end it, ignoring a second error.
    current.on("error", () => undefined);
    void current.end().catch(() => undefined);
    if (stopped) return;
    logger.warn("updates: LISTEN connection lost, streams closed", { retryInMs: pause, ...(error === undefined ? {} : errorFields(error)) });
    scheduleReconnect();
  };

  async function connect(): Promise<void> {
    if (stopped) return;
    const current = new pg.Client({ connectionString: databaseUrl });
    client = current;
    current.on("error", (error) => lost(current, error));
    current.on("end", () => lost(current));
    current.on("notification", (message) => {
      if (message.channel !== BLOCK_CHANNEL) return;
      const notice = parseBlockNotification(message.payload);
      if (notice === undefined) logger.warn("updates: malformed block notice dropped", { payload: message.payload?.slice(0, 200) ?? null });
      else onBlock(notice);
    });
    try {
      await current.connect();
      await current.query(`LISTEN ${BLOCK_CHANNEL}`);
    } catch (error) {
      lost(current, error);
      return;
    }
    if (stopped || client !== current) return;
    pause = retry.initialMs;
    onState(true);
    logger.info("updates: listening for indexed blocks", { channel: BLOCK_CHANNEL });
  }

  void connect();
  return {
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      const current = client;
      client = undefined;
      if (current === undefined) return;
      current.removeAllListeners();
      current.on("error", () => undefined);
      onState(false);
      await current.end().catch(() => undefined);
    },
  };
}
