/**
 * A small JSON Schema validator for schemas/reference-model.schema.json. It implements exactly the
 * keywords that schema uses (type, properties, required, additionalProperties, items, enum, const,
 * pattern, minimum, $ref into #/$defs) so the Omega workspace needs no extra dependency. The site
 * validates the same schema with a full validator.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../schemas/reference-model.schema.json");
let schema;

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const matches = (want, v) => {
  const t = typeOf(v);
  return t === want || (want === "number" && t === "integer");
};

function check(node, value, at, errors) {
  if (errors.length >= 5) return;
  if (node.$ref) {
    const name = node.$ref.replace("#/$defs/", "");
    return check(schema.$defs[name], value, at, errors);
  }
  if (node.const !== undefined && value !== node.const) errors.push(`${at} must equal ${JSON.stringify(node.const)}`);
  if (node.enum && !node.enum.includes(value)) errors.push(`${at} must be one of ${node.enum.join("|")}, got ${JSON.stringify(value)}`);
  if (node.type) {
    const types = [].concat(node.type);
    if (!types.some((t) => matches(t, value))) return void errors.push(`${at} must be ${types.join("|")}, got ${typeOf(value)}`);
  }
  if (typeof value === "string" && node.pattern && !new RegExp(node.pattern).test(value)) errors.push(`${at} "${value.slice(0, 60)}" does not match ${node.pattern}`);
  if (typeof value === "number" && node.minimum !== undefined && value < node.minimum) errors.push(`${at} must be >= ${node.minimum}`);
  if (Array.isArray(value) && node.items) value.forEach((item, i) => check(node.items, item, `${at}/${i}`, errors));
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of node.required ?? []) if (!(key in value)) errors.push(`${at} is missing ${key}`);
    const props = node.properties ?? {};
    for (const [key, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (props[key]) check(props[key], v, `${at}/${key}`, errors);
      else if (node.additionalProperties === false) errors.push(`${at} has unexpected property ${key}`);
      else if (node.additionalProperties && typeof node.additionalProperties === "object") check(node.additionalProperties, v, `${at}/${key}`, errors);
    }
  }
}

/** Validate a shard. Returns up to five error strings; an empty list means valid. */
export function validateShard(shard) {
  schema ??= JSON.parse(readFileSync(SCHEMA_FILE, "utf8"));
  const errors = [];
  check(schema, shard, "", errors);
  return errors;
}
