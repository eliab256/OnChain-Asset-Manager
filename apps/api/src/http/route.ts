// Route definitions (api.md §6 and §7). A route is data: method, path, access, zod schemas of input and output and a
// handler. The builder does the rest the same way for every route: validation of params, query and body (400 with the
// list of wrong fields, unknown parameters included), the Content-Type of a body (415), the envelope { data, meta }
// or { data, page, meta }, meta.indexedBlock, pagination with the cursor, and the serialization through the output
// schema. The same list of definitions will feed the OpenAPI document (step 4).
import { isSupportedChainId, type SupportedChainId } from "@oam/abi";
import type { PrismaClient } from "@oam/db";
import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import type { ChainClients } from "../chain.js";
import { getIndexedBlock } from "../services/meta.js";
import { decodeCursor, encodeCursor, filtersFingerprint, type CursorKey } from "./cursor.js";
import { ApiError, type FieldError } from "./problem.js";
import type { RouteLimit, RouteLimiter } from "./rateLimit.js";
import { blockNumberString, paginationQuery } from "./schemas.js";
import { clearSessionCookie, setSessionCookie, type SessionInfo } from "./session.js";

/** Who may call a route (api.md §7, "Accesso"). `signature` routes check the signature in their handler. */
export type Access = "public" | "session" | "signature";
export type Method = "get" | "post" | "delete";
/** `chain`: under /v1/{chainId}, with chainId and indexedBlock in meta. `global`: under /v1, valid on every chain. */
export type Scope = "chain" | "global";

/** What a handler receives besides its input. Services get only `prisma` (or a client) and plain parameters. */
export type RouteContext<S extends Scope> = {
  prisma: PrismaClient;
  chains: ChainClients;
  /** The session of the cookie, if valid. Always set on an `access: "session"` route (else 401 before the handler). */
  session: SessionInfo | undefined;
  /** User-Agent of the request, stored with a new session. */
  userAgent: string | undefined;
  /** FRONTEND_ORIGIN: SIWE checks the message's domain and uri against it. */
  frontendOrigin: string;
  /** Server clock of the off-chain rules (sessions, nonces); the chain rules use chainTime.ts. */
  now: Date;
  /** The session cookie of the answer: the only part of the HTTP response a handler may touch. */
  cookies: { setSession: (token: string) => void; clearSession: () => void };
} & (S extends "chain" ? { chainId: SupportedChainId } : Record<never, never>);

type Shape = z.ZodRawShape;
type Parsed<T extends Shape> = z.output<z.ZodObject<T>>;

type Input<P extends Shape, Q extends Shape, B extends Shape> = { params: Parsed<P>; query: Parsed<Q>; body: Parsed<B> };

type BaseSpec<S extends Scope, P extends Shape, Q extends Shape, B extends Shape> = {
  /** The name of the entry in localHelpers/apis.md (getIndex, listIndexes…): operationId of the OpenAPI document. */
  operationId: string;
  summary: string;
  method: Method;
  /** Express path relative to the scope prefix, e.g. "/indexes/:index". */
  path: string;
  scope: S;
  access: Access;
  /**
   * Require Origin = FRONTEND_ORIGIN (403 ORIGIN_FORBIDDEN) even if the route is not a session write. Every write of
   * an `access: "session"` route has the check anyway (api.md §7, "Input"); verifySiwe sets this, because it opens the
   * session and a login CSRF would sign the victim into the attacker's account.
   */
  checkOrigin?: true;
  /**
   * A counter of the route's own (rateLimit.ts, RateLimits), per client and per session wallet, counted after the Origin
   * and session checks. The writes that take the indexer's cost lock set "costWrite".
   */
  rateLimit?: RouteLimit;
  /** Fields of the path. Unknown fields cannot arrive: Express gives only the named ones. */
  params?: P;
  /** Fields of the query string. Any other parameter answers 400. */
  query?: Q;
  /** Fields of the JSON body; with a body the request must be application/json (415). Unknown fields answer 400. */
  body?: B;
};

export type ResourceSpec<S extends Scope, P extends Shape, Q extends Shape, B extends Shape, R extends z.ZodType> = BaseSpec<S, P, Q, B> & {
  /** Schema of `data`. Its output type is the JSON of the answer. */
  response: R;
  /**
   * The answer has personal data (api.md §7, "Campi personali"): `data.personal` is null without access, and meta gets
   * `access`, "owner" when the handler filled `personal` and "public" otherwise.
   */
  personal?: true;
  handler: (input: Input<P, Q, B>, ctx: RouteContext<S>) => Promise<z.input<R>>;
};

/** Rows to read and where to start, given to a list handler. */
export type PageRequest<K> = {
  /** Rows to read: the page size plus one, to know whether another page follows. */
  take: number;
  /** Sort key of the last row of the previous page; undefined on the first page. */
  after: K | undefined;
};

/**
 * T is the row type the handler returns: at least the input of `item`, possibly more (a stable id for the cursor that
 * the answer does not show). keyOf sees T; the answer is cut to `item` by the schema.
 */
export type ListSpec<S extends Scope, P extends Shape, Q extends Shape, R extends z.ZodType, K, T extends z.input<R> = z.input<R>> = BaseSpec<S, P, Q, Shape> & {
  method: "get";
  /** Schema of one row of `data`. */
  item: R;
  /** Schema of the sort key in the cursor: from its JSON form (strings) to typed values. */
  cursorKey: z.ZodType<K, CursorKey>;
  /** JSON form of the sort key of a row, as the service returned it. */
  keyOf: (row: T) => CursorKey;
  /** Rows in the fixed order of the route, starting after `page.after`, at most `page.take`. */
  handler: (input: Input<P, Q, Shape>, page: PageRequest<K>, ctx: RouteContext<S>) => Promise<T[]>;
  /**
   * Fields the route adds to `meta`, the same on every page (getTimelockOperations: the Timelock's minDelay). They
   * describe the list, not one row, so they stay out of `data`.
   */
  extraMeta?: { shape: Shape; load: (input: Input<P, Q, Shape>, ctx: RouteContext<S>) => Promise<Record<string, unknown>> };
};

/** A route with its types erased: what the app mounts and what the OpenAPI generator will read. */
export type RouteDefinition = {
  operationId: string;
  summary: string;
  method: Method;
  path: string;
  scope: Scope;
  access: Access;
  kind: "resource" | "list";
  /** Whether the answer has personal data, gated by the session (ResourceSpec.personal). */
  personal: boolean;
  /** Whether Origin must be FRONTEND_ORIGIN: every non-GET session route, and the routes with checkOrigin. */
  checkOrigin: boolean;
  /** The route's own rate-limit counter, if any. */
  rateLimit: RouteLimit | undefined;
  schemas: { params: z.ZodType; query: z.ZodType; body: z.ZodType | undefined; response: z.ZodType };
  handle: (req: Request, ctx: RouteContext<Scope> & { chainId?: SupportedChainId }) => Promise<unknown>;
};

/** meta of a chain route: the chain and the block the data reach (api.md §7, "Busta"). */
const ChainMeta = z.object({
  chainId: z.number().int().meta({ description: "Chain id of the path" }),
  indexedBlock: blockNumberString.nullable().meta({
    description: "Last block written by the indexer (Checkpoint): the data include at least every block up to this one. Null before the first block",
  }),
});
const GlobalMeta = z.object({});

/** meta.access of a route with personal data: whether `personal` is filled for this request. */
const Access = z.enum(["public", "owner"]).meta({
  description: "public: data.personal is null (no session, or a session outside this address's wallet group); owner: it is filled",
});

function metaSchema(scope: Scope, personal = false): z.ZodType {
  const base = scope === "chain" ? ChainMeta : GlobalMeta;
  return personal ? base.extend({ access: Access }) : base;
}

/** One FieldError per zod issue; an unknown key becomes one entry per key. */
function fieldErrors(location: FieldError["location"], error: z.ZodError): FieldError[] {
  return error.issues.flatMap((issue): FieldError[] => {
    const path = issue.path.map(String).join(".");
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map((key) => ({ location, path: path === "" ? key : `${path}.${key}`, message: "Unknown parameter" }));
    }
    return [{ location, path, message: issue.message }];
  });
}

/** Parses params, query and body together, so one answer lists every wrong field. */
function parseInput(req: Request, schemas: { params: z.ZodType; query: z.ZodType; body: z.ZodType | undefined }): Record<"params" | "query" | "body", unknown> {
  if (schemas.body !== undefined && !req.is("application/json")) {
    throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "The body must be application/json");
  }
  // mergeParams brings chainId into req.params of a chain route: it is checked by the chain middleware, not here.
  const { chainId: _chainId, ...params } = req.params as Record<string, string>;
  const results = {
    params: schemas.params.safeParse(params),
    query: schemas.query.safeParse(req.query),
    body: schemas.body === undefined ? undefined : schemas.body.safeParse(req.body ?? {}),
  };
  const errors = [
    ...(results.params.success ? [] : fieldErrors("params", results.params.error)),
    ...(results.query.success ? [] : fieldErrors("query", results.query.error)),
    ...(results.body === undefined || results.body.success ? [] : fieldErrors("body", results.body.error)),
  ];
  if (errors.length > 0) throw new ApiError("VALIDATION_FAILED", "Some fields are invalid", errors);
  return {
    params: results.params.data,
    query: results.query.data,
    body: results.body?.data,
  };
}

/**
 * The answer through its schema. A failure here is a bug of the route (a service returned something the schema does
 * not describe): a plain Error, logged by the error handler as INTERNAL_ERROR, never shown to the client.
 */
function serialize(schema: z.ZodType, value: unknown, operationId: string): unknown {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(`${operationId}: the answer does not match its schema\n${z.prettifyError(result.error)}`);
  return result.data;
}

async function chainMeta(ctx: { prisma: PrismaClient; chainId?: SupportedChainId }): Promise<{ chainId: number; indexedBlock: bigint | null } | Record<never, never>> {
  if (ctx.chainId === undefined) return {};
  return { chainId: ctx.chainId, indexedBlock: await getIndexedBlock(ctx.prisma, ctx.chainId) };
}

/** A route that answers one resource: { data, meta }. */
export function resourceRoute<S extends Scope, P extends Shape = Record<never, never>, Q extends Shape = Record<never, never>, B extends Shape = Record<never, never>, R extends z.ZodType = z.ZodType>(
  spec: ResourceSpec<S, P, Q, B, R>,
): RouteDefinition {
  const schemas = {
    params: z.strictObject(spec.params ?? {}),
    query: z.strictObject(spec.query ?? {}),
    body: spec.body === undefined ? undefined : z.strictObject(spec.body),
    response: z.object({ data: spec.response, meta: metaSchema(spec.scope, spec.personal) }).meta({ id: `${spec.operationId}Response` }),
  };
  return {
    ...describe(spec),
    kind: "resource",
    personal: spec.personal === true,
    schemas,
    handle: async (req, ctx) => {
      const input = parseInput(req, schemas) as Input<P, Q, B>;
      // indexedBlock is read before the data: the data then contain at least every block up to it. Read after, it
      // could name a block the data do not contain yet, and the front-end would stop waiting for its transaction.
      const meta = await chainMeta(ctx);
      const data = await spec.handler(input, ctx as RouteContext<S>);
      // meta.access follows the data: "owner" exactly when the handler filled `personal`, so the two cannot disagree.
      const access = spec.personal === true ? { access: (data as { personal?: unknown }).personal == null ? ("public" as const) : ("owner" as const) } : {};
      return serialize(schemas.response, { data, meta: { ...meta, ...access } }, spec.operationId);
    },
  };
}

/** A paginated list: { data, page: { nextCursor }, meta }, with `limit` and `cursor` added to the query. */
export function listRoute<
  S extends Scope,
  P extends Shape = Record<never, never>,
  Q extends Shape = Record<never, never>,
  R extends z.ZodType = z.ZodType,
  K = unknown,
  T extends z.input<R> = z.input<R>,
>(spec: ListSpec<S, P, Q, R, K, T>): RouteDefinition {
  const schemas = {
    params: z.strictObject(spec.params ?? {}),
    query: z.strictObject({ ...(spec.query ?? {}), ...paginationQuery }),
    body: undefined,
    response: z
      .object({
        data: z.array(spec.item),
        page: z.object({
          nextCursor: z.string().nullable().meta({ description: "Pass it as `cursor` with the same filters for the next page; null on the last page" }),
        }),
        meta: spec.extraMeta === undefined ? metaSchema(spec.scope) : (metaSchema(spec.scope) as z.ZodObject).extend(spec.extraMeta.shape),
      })
      .meta({ id: `${spec.operationId}Response` }),
  };
  return {
    ...describe(spec),
    kind: "list",
    personal: false,
    schemas,
    handle: async (req, ctx) => {
      const { params, query } = parseInput(req, schemas) as { params: Parsed<P>; query: Parsed<Q> & { limit: number; cursor?: string } };
      const { limit, cursor, ...filters } = query;
      // The path is part of the filters: a cursor of one Index is not valid on another.
      const fingerprint = filtersFingerprint({ path: spec.path, params, filters, chainId: ctx.chainId });
      const after = cursor === undefined ? undefined : decodeCursor(cursor, fingerprint, spec.cursorKey);
      const meta = await chainMeta(ctx);
      const input = { params, query: filters as Parsed<Q>, body: {} as Parsed<Shape> };
      const rows = await spec.handler(input, { take: limit + 1, after }, ctx as RouteContext<S>);
      const extra = spec.extraMeta === undefined ? {} : await spec.extraMeta.load(input, ctx as RouteContext<S>);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const nextCursor = rows.length > limit && last !== undefined ? encodeCursor(spec.keyOf(last), fingerprint) : null;
      return serialize(schemas.response, { data: page, page: { nextCursor }, meta: { ...meta, ...extra } }, spec.operationId);
    },
  };
}

function describe(spec: BaseSpec<Scope, Shape, Shape, Shape>): Pick<RouteDefinition, "operationId" | "summary" | "method" | "path" | "scope" | "access" | "checkOrigin" | "rateLimit"> {
  return {
    operationId: spec.operationId,
    summary: spec.summary,
    method: spec.method,
    path: spec.path,
    scope: spec.scope,
    access: spec.access,
    // By access level and method, never by the presence of a body (INFORMATIVA-2 of the 2026-12-06 review): a session
    // write without a body (DELETE /v1/session) is checked too.
    checkOrigin: spec.checkOrigin === true || (spec.access === "session" && spec.method !== "get"),
    rateLimit: spec.rateLimit,
  };
}

/**
 * CSRF check (api.md §7, "Input"): the request must come from the front-end. A browser always sends Origin on a
 * cross-origin request and on a same-origin non-GET one, so a missing Origin is refused as well: a form or a script of
 * another site cannot leave it out. A client that is not a browser can set any Origin, but it holds no victim's cookie.
 */
function checkOriginOf(origin: string | undefined, frontendOrigin: string): void {
  if (origin !== frontendOrigin) throw new ApiError("ORIGIN_FORBIDDEN", "This write is accepted only from the front-end's origin");
}

/**
 * Checks the chainId of the path (api.md §7): not a number is an unknown route, a number without a deployment is
 * CHAIN_NOT_SUPPORTED. Both 404.
 */
export const checkChainId: RequestHandler = (req, _res, next) => {
  const raw = (req.params as { chainId?: string }).chainId ?? "";
  if (!/^\d+$/.test(raw)) return next(new ApiError("ROUTE_NOT_FOUND", `No route for ${req.method} ${req.originalUrl.split("?")[0] ?? ""}`));
  if (!isSupportedChainId(Number(raw))) return next(new ApiError("CHAIN_NOT_SUPPORTED", `Chain ${raw} has no deployment`));
  next();
};

/**
 * The /v1 routers. Global routes are matched first, so /v1/session is never read as a chain id.
 * @returns The two routers, to mount on the app under /v1 and /v1/:chainId.
 */
export function buildRouters(
  routes: readonly RouteDefinition[],
  deps: { prisma: PrismaClient; chains: ChainClients; frontendOrigin: string; now: () => Date; limitRoute?: RouteLimiter },
): { global: Router; chain: Router } {
  // Exact paths only: no case folding, no trailing slash. The rate limiter recognizes the routes with their own limit
  // (getSiweNonce, verifySiwe) by req.path, so any other spelling the router accepted would skip that limit.
  const global = Router({ caseSensitive: true, strict: true });
  const chain = Router({ mergeParams: true, caseSensitive: true, strict: true });
  chain.use(checkChainId);
  for (const route of routes) {
    const router = route.scope === "chain" ? chain : global;
    router[route.method](route.path, async (req, res) => {
      // Origin first: a forged request is refused before anything else is looked at.
      if (route.checkOrigin) checkOriginOf(req.headers.origin, deps.frontendOrigin);
      const session = res.locals["session"] as SessionInfo | undefined;
      if (route.access === "session" && session === undefined) throw new ApiError("SESSION_REQUIRED", "Sign in with Ethereum first (POST /v1/siwe/verify)");
      // After the checks above, so a request without the front-end's Origin or a session spends no wallet's quota.
      if (route.rateLimit !== undefined && deps.limitRoute !== undefined) await deps.limitRoute(req, res, route.rateLimit, session?.address);
      const chainId = route.scope === "chain" ? (Number((req.params as { chainId: string }).chainId) as SupportedChainId) : undefined;
      const body = await route.handle(req, {
        prisma: deps.prisma,
        chains: deps.chains,
        session,
        userAgent: req.headers["user-agent"],
        frontendOrigin: deps.frontendOrigin,
        now: deps.now(),
        cookies: { setSession: (token) => setSessionCookie(res, token), clearSession: () => clearSessionCookie(res) },
        ...(chainId === undefined ? {} : { chainId }),
      });
      res.json(body);
    });
  }
  return { global, chain };
}
