// Output schemas of the probes (/healthz, /readyz). Public, no input. They are outside /v1 and outside the OpenAPI
// document of the front-end: only the load balancer and the operators call them.
import { z } from "zod";

/** /healthz: the process is up and the event loop answers. Says nothing about the database. */
export const HealthResponse = z.object({
  status: z.literal("ok"),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

/**
 * /readyz: whether this instance should receive traffic. `ready` only when the database answers within the time
 * limit and the process is not shutting down. The reason of a failure goes to the log, never in the answer.
 */
export const ReadyResponse = z.object({
  status: z.enum(["ready", "not_ready"]),
  /** `ok`, `unreachable` (the query failed) or `timeout` (no answer within the limit). */
  database: z.enum(["ok", "unreachable", "timeout"]),
  /** True after SIGTERM / SIGINT, while the requests in progress finish. */
  draining: z.boolean(),
});
export type ReadyResponse = z.infer<typeof ReadyResponse>;
