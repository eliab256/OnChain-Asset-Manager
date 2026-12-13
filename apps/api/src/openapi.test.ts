import { readFileSync } from "node:fs";
import type { PrismaClient } from "@oam/db";
import { describe, expect, it } from "vitest";
import { serve } from "../test/helpers/http.js";
import { createApp } from "./app.js";
import { buildOpenApiDocument, openApiPath } from "./openapi.js";
import { apiRoutes } from "./routes/index.js";

type Doc = { paths: Record<string, Record<string, { operationId: string; "x-access": string }>>; components?: { schemas?: Record<string, unknown> } };

const document = JSON.parse(JSON.stringify(buildOpenApiDocument(apiRoutes))) as Doc;

describe("OpenAPI document", () => {
  it("has one operation per route, with its path, method, operationId and access", () => {
    const operations = Object.entries(document.paths).flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, op]) => `${method.toUpperCase()} ${path} ${op.operationId} ${op["x-access"]}`),
    );
    expect(operations.sort()).toEqual(apiRoutes.map((r) => `${r.method.toUpperCase()} ${openApiPath(r)} ${r.operationId} ${r.access}`).sort());
  });

  it("uses every operationId once", () => {
    const ids = apiRoutes.map((r) => r.operationId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("has only named components: no __schemaN that a new route would renumber", () => {
    expect(Object.keys(document.components?.schemas ?? {}).filter((name) => name.startsWith("__schema"))).toEqual([]);
  });

  it("is the openapi.json committed in git (regenerate with npm run openapi --workspace @oam/api)", () => {
    const committed = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8")) as unknown;
    expect(document).toEqual(committed);
  });

  it("is served at /v1/openapi.json", async () => {
    // The rate limiter counts /v1 requests: a stub that answers no counter lets the request through.
    const prisma = { $queryRaw: () => Promise.resolve([]) } as unknown as PrismaClient;
    const server = await serve(createApp({ prisma, chains: new Map(), frontendOrigin: "http://localhost:5173" }));
    try {
      const res = await server.request("/v1/openapi.json");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(document);
    } finally {
      await server.close();
    }
  });
});

describe("openApiPath", () => {
  it("turns Express parameters into OpenAPI ones under the scope prefix", () => {
    expect(openApiPath({ scope: "chain", path: "/indexes/:index/trades" })).toBe("/v1/{chainId}/indexes/{index}/trades");
    expect(openApiPath({ scope: "global", path: "/session" })).toBe("/v1/session");
  });
});
