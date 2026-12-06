// The dump of the replay check (indexer-roadmap.md step 8): every table the indexer derives from the chain, read back
// without service columns and in a fixed order, so that two databases built from the same chain give the same dump.
// The tables come from the Prisma client and the service columns from schema.prisma, not from a list written here: a
// model added by a later step is dumped as soon as it exists, and must be left out explicitly (NOT_CHAIN_STATE) if it
// is not chain state. assertDumpCoversSchema fails on a model that is in neither group, or that the dump cannot
// read the same way after a rollback (no chainId, a foreign key on an autoincrement id).
import { readFileSync } from "node:fs";
import { Prisma, type PrismaClient } from "@oam/db";

/** Models left out of the dump, with the reason (db.md, "Metriche dell'index e metriche personali" and "Reorg"). */
export const NOT_CHAIN_STATE = {
  IndexerError: "a log of errors, not state (db.md, Reorg, point 6)",
  IndexerStatus: "the head read against the clock by the metrics reporter",
  WalletGroup: "user input, written by the API",
  WalletLink: "user input, written by the API",
  TransferCostDeclaration: "user input, written by the API",
  MultisigSignature: "off-chain signatures sent to the API",
  SiweNonce: "API sessions",
  Session: "API sessions",
  RateLimitCounter: "request counters of the API rate limit",
  KeeperAttempt: "written by the keeper",
} as const satisfies Partial<Record<Prisma.ModelName, string>>;

/**
 * Dumped models whose rows do not carry chainId: how to select one chain, and how to replace a foreign key on an
 * autoincrement id with the natural key of the row it points at (ids differ between a rolled-back DB and a replay).
 */
const SPECIAL: Partial<Record<Prisma.ModelName, { where: (chainId: number) => object; include: object; idForeignKeys: string[] }>> = {
  TransferCost: {
    where: (chainId) => ({ transfer: { chainId } }),
    include: { transfer: { select: { txHash: true, logIndex: true } } },
    idForeignKeys: ["transferId"],
  },
};

type SchemaModel = { serviceFields: string[]; hasChainId: boolean; idForeignKeys: string[] };

const SCHEMA_URL = new URL("../../../../packages/db/prisma/schema.prisma", import.meta.url);
/** Columns the database fills on its own: autoincrement or generated ids, insertion and update times. */
const SERVICE_ATTRIBUTE = /@default\((autoincrement|now|uuid|cuid)\(\)\)|@updatedAt/;

/** Reads schema.prisma: per model, its service columns, whether it has chainId, and its foreign keys on autoincrement ids. */
function readSchema(): Map<string, SchemaModel> {
  const text = readFileSync(SCHEMA_URL, "utf8");
  const blocks = [...text.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)].map((match) => ({ name: match[1] ?? "", body: match[2] ?? "" }));
  const autoincrementIds = new Set(blocks.filter((block) => /^\s*id\s+\w+\s+@id\s+@default\(autoincrement\(\)\)/m.test(block.body)).map((block) => block.name));

  const models = new Map<string, SchemaModel>();
  for (const { name, body } of blocks) {
    const fields = body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^\w/.test(line))
      .map((line) => ({ name: line.split(/\s+/)[0] ?? "", type: line.split(/\s+/)[1] ?? "", line }));
    const idForeignKeys = fields.flatMap((field) => {
      const relation = /@relation\(fields: \[(\w+)\], references: \[id\]/.exec(field.line);
      return relation?.[1] !== undefined && autoincrementIds.has(field.type.replace(/[?[\]]/g, "")) ? [relation[1]] : [];
    });
    models.set(name, {
      serviceFields: fields.filter((field) => SERVICE_ATTRIBUTE.test(field.line)).map((field) => field.name),
      hasChainId: fields.some((field) => field.name === "chainId"),
      idForeignKeys,
    });
  }
  return models;
}

const schema = readSchema();
const excluded = new Set<string>(Object.keys(NOT_CHAIN_STATE));
/** The dumped models, in the order of Prisma.ModelName (the order of schema.prisma). */
export const CHAIN_STATE_MODELS = Object.values(Prisma.ModelName).filter((model) => !excluded.has(model));

/**
 * Throws if the dump does not cover the schema as it stands: a model of the client missing from schema.prisma, a model
 * left out that no longer exists, a dumped model without chainId and without a SPECIAL entry, or a foreign key on an
 * autoincrement id that SPECIAL does not replace.
 */
export function assertDumpCoversSchema(): void {
  const problems: string[] = [];
  for (const model of Object.values(Prisma.ModelName)) if (!schema.has(model)) problems.push(`${model} is not in schema.prisma`);
  for (const model of excluded) if (!(Object.values(Prisma.ModelName) as string[]).includes(model)) problems.push(`NOT_CHAIN_STATE names ${model}, which is not a model`);
  for (const model of CHAIN_STATE_MODELS) {
    const info = schema.get(model);
    const special = SPECIAL[model];
    if (info === undefined) continue;
    if (!info.hasChainId && special === undefined) problems.push(`${model} has no chainId: add it to SPECIAL or to NOT_CHAIN_STATE`);
    for (const key of info.idForeignKeys) {
      if (special?.idForeignKeys.includes(key) !== true) problems.push(`${model}.${key} points at an autoincrement id: replace it in SPECIAL`);
    }
  }
  if (problems.length > 0) throw new Error(`dump.ts does not cover the schema:\n- ${problems.join("\n- ")}`);
}

/** Plain values for comparison and for readable diffs: bigint and Decimal as strings, Date as ISO. */
function normalize(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Prisma.Decimal.isDecimal(value)) return value.toFixed();
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, normalize(inner)]));
  return value;
}

type Delegate = { findMany: (args: object) => Promise<Record<string, unknown>[]> };

/** The chain state of one chain id: per dumped model, its rows without service columns, sorted. */
export type ChainStateDump = Record<string, Record<string, unknown>[]>;

/**
 * Reads every chain-state table of `chainId`. Rows are sorted by their own content, so the dump does not depend on
 * insertion order; service columns (ids, createdAt, updatedAt) are dropped, and foreign keys on ids become the natural
 * key of the row they point at.
 */
export async function dumpChainState(prisma: PrismaClient, chainId: number): Promise<ChainStateDump> {
  const dump: ChainStateDump = {};
  for (const model of CHAIN_STATE_MODELS) {
    const info = schema.get(model);
    const special = SPECIAL[model];
    const delegate = (prisma as unknown as Record<string, Delegate>)[model.charAt(0).toLowerCase() + model.slice(1)];
    if (info === undefined || delegate === undefined) throw new Error(`dumpChainState: no table for ${model}`);
    const rows = await delegate.findMany(special === undefined ? { where: { chainId } } : { where: special.where(chainId), include: special.include });
    const dropped = new Set([...info.serviceFields, ...(special?.idForeignKeys ?? [])]);
    dump[model] = rows
      .map((row) => normalize(Object.fromEntries(Object.entries(row).filter(([key]) => !dropped.has(key)))) as Record<string, unknown>)
      .map((row) => ({ row, key: JSON.stringify(row) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map(({ row }) => row);
  }
  return dump;
}
