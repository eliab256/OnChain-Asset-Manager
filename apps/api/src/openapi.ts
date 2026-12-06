// The OpenAPI 3.1 document of the /v1 routes (api.md §7, "Schema OpenAPI"), built with zod-openapi from the same route
// definitions the app mounts: a route cannot exist in one and not in the other. Inputs are rendered with their input
// type (what the client sends), answers with their output type (the JSON after the serialization of http/schemas.ts).
import { supportedChainIds } from "@oam/abi";
import { z } from "zod";
import { createDocument, type ZodOpenApiObject, type ZodOpenApiOperationObject, type ZodOpenApiPathsObject } from "zod-openapi";
import { Problem } from "./http/problem.js";
import type { RouteDefinition } from "./http/route.js";

/** Version of the document. It changes with the contract of api.md §7, not with every release. */
export const API_VERSION = "1.0.0";

const ACCESS_TEXT: Record<RouteDefinition["access"], string> = {
  public: "Public: no session.",
  session: "Needs the session cookie (__Host-oam_session) of the address or of its wallet group.",
  signature: "Public, authenticated by the EIP-712 signature in the body.",
};

const chainIdParam = z
  .enum(supportedChainIds.map(String) as [string, ...string[]])
  .meta({ description: "Chain id: one with a deployments/<chainId>.json (31337 anvil, 31338 mainnet fork)" });

const problemResponse = {
  description: "Error, as RFC 9457 problem details with a stable code (api.md §7, \"Codici di errore\")",
  content: { "application/problem+json": { schema: Problem } },
};

/** Express path to OpenAPI path: "/users/:address" becomes "/users/{address}", under the scope's prefix. */
export function openApiPath(route: Pick<RouteDefinition, "scope" | "path">): string {
  const prefix = route.scope === "chain" ? "/v1/{chainId}" : "/v1";
  return prefix + route.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

function operation(route: RouteDefinition): ZodOpenApiOperationObject {
  const params = route.schemas.params as z.ZodObject;
  const path = route.scope === "chain" ? params.extend({ chainId: chainIdParam }) : params;
  const description = [ACCESS_TEXT[route.access], route.personal ? "data.personal is null unless meta.access is \"owner\"." : ""].filter((t) => t !== "").join(" ");
  return {
    operationId: route.operationId,
    summary: route.summary,
    description,
    tags: [route.path.split("/")[1] ?? "root"],
    "x-access": route.access,
    ...(route.access === "session" ? { security: [{ session: [] }] } : {}),
    requestParams: { path, query: route.schemas.query as z.ZodObject },
    ...(route.schemas.body === undefined
      ? {}
      : { requestBody: { required: true, content: { "application/json": { schema: route.schemas.body } } } }),
    responses: {
      "200": { description: "OK", content: { "application/json": { schema: route.schemas.response } } },
      default: problemResponse,
    },
  };
}

/** The whole document. Paths sorted, so the file in git changes only when a route changes. */
export function buildOpenApiDocument(routes: readonly RouteDefinition[]): ReturnType<typeof createDocument> {
  const paths: ZodOpenApiPathsObject = {};
  const sortKey = (route: RouteDefinition): string => `${openApiPath(route)} ${route.method}`;
  for (const route of [...routes].sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0))) {
    const key = openApiPath(route);
    paths[key] = { ...paths[key], [route.method]: operation(route) };
  }
  const document: ZodOpenApiObject = {
    openapi: "3.1.0",
    info: {
      title: "OnChain Asset Manager API",
      version: API_VERSION,
      description:
        "REST API of the protocol for the front-end, read from the database written by the indexer. Amounts are decimal strings in base units, block numbers are strings, addresses lowercase. Contract and rules: apps/api/api.md §7.",
    },
    paths,
    components: {
      securitySchemes: {
        session: {
          type: "apiKey",
          in: "cookie",
          name: "__Host-oam_session",
          description: "Session cookie set by POST /v1/siwe/verify (HttpOnly, Secure, SameSite=Lax, 7 days). Writes need Origin = the front-end's origin.",
        },
      },
    },
  };
  // Reused schemas inline: only the ones with an explicit meta id become components, so the names in the committed file
  // are stable and a new route does not renumber "__schemaN" components.
  return createDocument(document);
}
