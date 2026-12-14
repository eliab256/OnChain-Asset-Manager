// Generates src/api/schema.generated.ts from apps/api/openapi.json: the `paths` and `components`
// types that openapi-fetch expects, the same shape openapi-typescript would write.
// Our own generator rather than openapi-typescript, because that one builds the output with the
// TypeScript compiler's JavaScript API, which TypeScript 7 (the repo's compiler) no longer has.
// It covers only the JSON Schema keywords the API's zod schemas produce today and stops on any
// other one, so a new construct in the API fails here instead of turning into a wrong type.
//
// Run with Node's own TypeScript support: node scripts/generate-api-types.ts (npm run api-types).
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const INPUT = resolve(here, "../../api/openapi.json");
const OUTPUT = resolve(here, "../src/api/schema.generated.ts");

type Schema = Record<string, unknown>;

/** Keywords that only document or constrain values: they don't change the TypeScript type. */
const IGNORED = new Set([
  "description",
  "example",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "title",
  "default",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "propertyNames",
]);
const HANDLED = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "const", "anyOf", "oneOf", "$ref"]);
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

function fail(where: string, message: string): never {
  throw new Error(`generate-api-types: ${where}: ${message}`);
}

function checkKeywords(schema: Schema, where: string): void {
  for (const key of Object.keys(schema)) {
    if (!HANDLED.has(key) && !IGNORED.has(key)) fail(where, `unsupported keyword "${key}"`);
  }
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const propName = (name: string) => (IDENTIFIER.test(name) ? name : JSON.stringify(name));
const indent = (depth: number) => "  ".repeat(depth);

function comment(schema: Schema, depth: number): string {
  const text = typeof schema.description === "string" ? schema.description : null;
  if (!text) return "";
  return `${indent(depth)}/** ${text.replaceAll("*/", "* /").replaceAll("\n", " ")} */\n`;
}

function literal(value: unknown, where: string): string {
  if (value === null || ["string", "number", "boolean"].includes(typeof value)) return JSON.stringify(value);
  fail(where, `unsupported literal ${JSON.stringify(value)}`);
}

function union(parts: string[]): string {
  const unique = [...new Set(parts)];
  if (unique.length === 1 && unique[0] !== undefined) return unique[0];
  return unique.map((p) => (p.includes("\n") ? `(${p})` : p)).join(" | ");
}

function objectType(schema: Schema, depth: number, where: string): string {
  const properties = (schema.properties ?? {}) as Record<string, Schema>;
  const required = new Set((schema.required ?? []) as string[]);
  const lines: string[] = [];
  for (const [name, prop] of Object.entries(properties)) {
    const optional = required.has(name) ? "" : "?";
    lines.push(`${comment(prop, depth + 1)}${indent(depth + 1)}${propName(name)}${optional}: ${toType(prop, depth + 1, `${where}.${name}`)};`);
  }
  const extra = schema.additionalProperties;
  if (extra !== undefined && extra !== false) {
    const valueType = extra === true ? "unknown" : toType(extra as Schema, depth + 1, `${where}[*]`);
    lines.push(`${indent(depth + 1)}[key: string]: ${valueType};`);
  }
  if (lines.length === 0) return extra === false ? "Record<string, never>" : "Record<string, unknown>";
  return `{\n${lines.join("\n")}\n${indent(depth)}}`;
}

function singleType(type: string, schema: Schema, depth: number, where: string): string {
  switch (type) {
    case "string":
    case "boolean":
      return type;
    case "integer":
    case "number":
      return "number";
    case "null":
      return "null";
    case "array":
      return schema.items === undefined ? "unknown[]" : `${wrapArrayItem(toType(schema.items as Schema, depth, `${where}[]`))}[]`;
    case "object":
      return objectType(schema, depth, where);
    default:
      fail(where, `unsupported type "${type}"`);
  }
}

function wrapArrayItem(type: string): string {
  return /^[A-Za-z0-9_."[\]]+$/.test(type) || type.startsWith("{") ? type : `(${type})`;
}

function toType(schema: Schema, depth: number, where: string): string {
  checkKeywords(schema, where);
  if (typeof schema.$ref === "string") {
    const match = /^#\/components\/schemas\/(.+)$/.exec(schema.$ref);
    if (!match) fail(where, `unsupported $ref ${schema.$ref}`);
    return `components["schemas"][${JSON.stringify(match[1])}]`;
  }
  if ("const" in schema) return literal(schema.const, where);
  if (Array.isArray(schema.enum)) return union(schema.enum.map((v) => literal(v, where)));
  const variants = (schema.anyOf ?? schema.oneOf) as Schema[] | undefined;
  if (variants) return union(variants.map((v, i) => toType(v, depth, `${where}|${i}`)));
  if (Array.isArray(schema.type)) return union((schema.type as string[]).map((t) => singleType(t, schema, depth, where)));
  if (typeof schema.type === "string") return singleType(schema.type, schema, depth, where);
  if (schema.properties || schema.additionalProperties !== undefined) return objectType(schema, depth, where);
  // `{}`: any JSON value.
  return "unknown";
}

interface Parameter {
  in: "path" | "query" | "header" | "cookie";
  name: string;
  required?: boolean;
  description?: string;
  schema: Schema;
}

interface Operation {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: Parameter[];
  requestBody?: { required?: boolean; content: Record<string, { schema: Schema }> };
  responses: Record<string, { description?: string; content?: Record<string, { schema: Schema }> }>;
}

function parametersType(params: Parameter[], depth: number, where: string): string {
  const groups = { query: [] as Parameter[], header: [] as Parameter[], path: [] as Parameter[], cookie: [] as Parameter[] };
  for (const p of params) {
    if (!(p.in in groups)) fail(where, `unsupported parameter location "${p.in}"`);
    groups[p.in].push(p);
  }
  const lines = Object.entries(groups).map(([location, list]) => {
    if (list.length === 0) return `${indent(depth + 1)}${location}?: never;`;
    const allOptional = list.every((p) => !p.required);
    const fields = list
      .map((p) => {
        const doc = p.description ? `${indent(depth + 2)}/** ${p.description.replaceAll("*/", "* /")} */\n` : "";
        return `${doc}${indent(depth + 2)}${propName(p.name)}${p.required ? "" : "?"}: ${toType(p.schema, depth + 2, `${where} ${location}.${p.name}`)};`;
      })
      .join("\n");
    return `${indent(depth + 1)}${location}${allOptional ? "?" : ""}: {\n${fields}\n${indent(depth + 1)}};`;
  });
  return `{\n${lines.join("\n")}\n${indent(depth)}}`;
}

function contentType(content: Record<string, { schema: Schema }> | undefined, depth: number, where: string): string {
  if (!content) return "never";
  const lines = Object.entries(content).map(
    ([media, { schema }]) => `${indent(depth + 1)}${JSON.stringify(media)}: ${toType(schema, depth + 1, `${where} ${media}`)};`,
  );
  return `{\n${lines.join("\n")}\n${indent(depth)}}`;
}

function operationType(op: Operation, depth: number, where: string): string {
  const lines: string[] = [];
  lines.push(`${indent(depth + 1)}parameters: ${parametersType(op.parameters ?? [], depth + 1, where)};`);
  if (op.requestBody) {
    const optional = op.requestBody.required ? "" : "?";
    lines.push(`${indent(depth + 1)}requestBody${optional}: {\n${indent(depth + 2)}content: ${contentType(op.requestBody.content, depth + 2, `${where} body`)};\n${indent(depth + 1)}};`);
  } else {
    lines.push(`${indent(depth + 1)}requestBody?: never;`);
  }
  const responses = Object.entries(op.responses).map(([status, response]) => {
    const key = /^\d+$/.test(status) ? status : JSON.stringify(status);
    const doc = response.description ? `${indent(depth + 2)}/** ${response.description.replaceAll("*/", "* /")} */\n` : "";
    return `${doc}${indent(depth + 2)}${key}: {\n${indent(depth + 3)}headers: { [name: string]: unknown };\n${indent(depth + 3)}content: ${contentType(response.content, depth + 3, `${where} ${status}`)};\n${indent(depth + 2)}};`;
  });
  lines.push(`${indent(depth + 1)}responses: {\n${responses.join("\n")}\n${indent(depth + 1)}};`);
  return `{\n${lines.join("\n")}\n${indent(depth)}}`;
}

function generate(): string {
  const doc = JSON.parse(readFileSync(INPUT, "utf8")) as {
    openapi: string;
    paths: Record<string, Record<string, Operation>>;
    components: { schemas: Record<string, Schema> };
  };
  if (!doc.openapi.startsWith("3.1")) fail("document", `OpenAPI ${doc.openapi}, expected 3.1`);

  const out: string[] = [
    "// Generated by scripts/generate-api-types.ts from apps/api/openapi.json: do not edit by hand.",
    "// Regenerate with `npm run api-types --workspace @oam/web`; checked by the pre-commit hook.",
    "",
    "export interface paths {",
  ];

  const operations: string[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    out.push(`  ${JSON.stringify(path)}: {`);
    out.push("    parameters: { query?: never; header?: never; path?: never; cookie?: never };");
    for (const method of Object.keys(item)) {
      if (!(METHODS as readonly string[]).includes(method)) fail(path, `unsupported key "${method}"`);
    }
    for (const method of METHODS) {
      const op = item[method];
      if (!op) {
        out.push(`    ${method}?: never;`);
        continue;
      }
      const id = op.operationId ?? fail(`${method} ${path}`, "missing operationId");
      out.push(`    ${method}: operations[${JSON.stringify(id)}];`);
      const docLine = [op.summary, op.description].filter(Boolean).join(" ");
      const docComment = docLine ? `  /** ${method.toUpperCase()} ${path}: ${docLine.replaceAll("*/", "* /")} */\n` : "";
      operations.push(`${docComment}  ${propName(id)}: ${operationType(op, 1, `${method} ${path}`)};`);
    }
    out.push("  };");
  }
  out.push("}", "");

  out.push("export interface components {", "  schemas: {");
  for (const [name, schema] of Object.entries(doc.components.schemas)) {
    out.push(`${comment(schema, 2)}    ${propName(name)}: ${toType(schema, 2, `schemas.${name}`)};`);
  }
  out.push("  };", "  responses: never;", "  parameters: never;", "  requestBodies: never;", "  headers: never;", "  pathItems: never;", "}", "");

  out.push("export interface operations {", ...operations, "}", "");
  out.push('export type Schemas = components["schemas"];', "");
  return out.join("\n");
}

writeFileSync(OUTPUT, generate());
console.log(`generate-api-types: wrote ${OUTPUT}`);
