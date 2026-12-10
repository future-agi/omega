// A described entry's own JSON schemas (`schemas` in describe): LangGraph's input, output, state and config schemas.
// Describe refuses a `schemas` value that is not an object. A member that is not a JSON object, or is larger than
// BRIDGE_SCHEMA_BYTES_MAX as compact UTF-8 JSON, is dropped by name on stderr and the others kept, as the Python adapter drops one it
// cannot bound (the two serialisers can differ by a few bytes for some numbers). Only own members are read.

import type { JsonObject } from "@omega/core";

/** The schema names an entry may describe under `schemas`; other members are ignored. */
export const BRIDGE_SCHEMA_NAMES = Object.freeze(["input", "output", "state", "config"] as const);
export type BridgeSchemaName = typeof BRIDGE_SCHEMA_NAMES[number];
export type BridgeEntrySchemas = { readonly [name in BridgeSchemaName]?: JsonObject };
/** The schema names a compiled subgraph (a topology group) may describe: an entry's, and its context. */
export const BRIDGE_GROUP_SCHEMA_NAMES = Object.freeze([...BRIDGE_SCHEMA_NAMES, "context"] as const);
export type BridgeGroupSchemaName = typeof BRIDGE_GROUP_SCHEMA_NAMES[number];
export type BridgeGroupSchemas = { readonly [name in BridgeGroupSchemaName]?: JsonObject };
/** All the schemas of the groups of one described graph together may not exceed this many bytes of compact JSON. */
export const BRIDGE_GROUP_SCHEMAS_BYTES_MAX = 4_194_304;
/** The largest schema an entry may describe, as compact UTF-8 JSON. */
export const BRIDGE_SCHEMA_BYTES_MAX = 1_048_576;

/** Why a described `schemas` value is refused; undefined when it is an object. */
export function schemasProblem(value: unknown): string | undefined {
  return record(value) === undefined ? "schemas that is not an object" : undefined;
}

/** A `schemas` object's own known members that are JSON objects within the bound (a copy), or undefined. */
export function bridgeSchemas(value: unknown): BridgeEntrySchemas | undefined {
  const schemas = record(value);
  if (schemas === undefined) return undefined;
  const kept: { [name in BridgeSchemaName]?: JsonObject } = {};
  for (const name of BRIDGE_SCHEMA_NAMES) {
    if (!Object.hasOwn(schemas, name)) continue;
    const schema = record(schemas[name]);
    let text: string | undefined;
    try { text = schema === undefined ? undefined : JSON.stringify(schema); } catch { text = undefined; }
    const reason = schema === undefined ? "not a JSON object" : text === undefined ? "not JSON"
      : new TextEncoder().encode(text).length > BRIDGE_SCHEMA_BYTES_MAX ? `larger than ${BRIDGE_SCHEMA_BYTES_MAX} bytes` : undefined;
    if (reason === undefined) kept[name] = schema as JsonObject;
    else process.stderr.write(`${name} schema not served: ${reason}\n`); // Only the schema's name, never its content.
  }
  return kept;
}

/**
 * A topology group's own `schemas` (a compiled subgraph's input, output, state, config and context): its own known members
 * that are JSON objects within the per-schema bound, a copy, spent against `remaining` bytes (the whole graph's bound).
 * A member that is not a JSON object, is too large or would pass the whole bound is left out, silently: the graph picture
 * stays and the subgraph answers null for that schema. Undefined when no member is kept.
 */
export function bridgeGroupSchemas(value: unknown, remaining: { bytes: number }): BridgeGroupSchemas | undefined {
  const schemas = record(value);
  if (schemas === undefined) return undefined;
  const kept: { [name in BridgeGroupSchemaName]?: JsonObject } = {};
  for (const name of BRIDGE_GROUP_SCHEMA_NAMES) {
    if (!Object.hasOwn(schemas, name)) continue;
    const schema = record(schemas[name]);
    let size: number | undefined;
    try { size = schema === undefined ? undefined : new TextEncoder().encode(JSON.stringify(schema)).length; } catch { size = undefined; }
    if (schema === undefined || size === undefined || size > BRIDGE_SCHEMA_BYTES_MAX || size > remaining.bytes) continue;
    remaining.bytes -= size;
    kept[name] = JSON.parse(JSON.stringify(schema)) as JsonObject;
  }
  return Object.keys(kept).length === 0 ? undefined : kept;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : undefined;
}
