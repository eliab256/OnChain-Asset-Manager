// Probes of the load balancer (roadmap phase 10) and of the operators. Access: public. Outside /v1/{chainId}: they
// describe the instance, not a chain.
import { errorFields, logger } from "@oam/node-utils";
import { Router } from "express";
import type { AppDeps } from "../app.js";
import { HealthResponse, ReadyResponse } from "../schemas/health.js";
import { checkDatabase } from "../services/health.js";

export function healthRouter(deps: AppDeps): Router {
  const router = Router();

  router.get("/healthz", (_req, res) => {
    res.json(HealthResponse.parse({ status: "ok" }));
  });

  router.get("/readyz", async (_req, res) => {
    const draining = deps.shutdown?.aborted ?? false;
    const check = await checkDatabase(deps.prisma, deps.dbCheckTimeoutMs);
    if (check.status === "unreachable") logger.warn("readiness: database unreachable", errorFields(check.error));
    else if (check.status === "timeout") logger.warn("readiness: database timeout");
    const ready = check.status === "ok" && !draining;
    const body = ReadyResponse.parse({ status: ready ? "ready" : "not_ready", database: check.status, draining });
    res.status(ready ? 200 : 503).json(body);
  });

  return router;
}
