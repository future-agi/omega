import { types as utilTypes } from "node:util";
import { CHECKED_JSON_SCHEMA_FORMATS } from "./json-schema-formats.js";
import type { JsonObject, JsonValue } from "./types.js";

const TYPES = new Set(["string", "number", "integer", "boolean", "array", "object", "null"]);
const ANNOTATIONS = new Set(["title", "description", "$comment", "default", "examples", "example", "deprecated", "readOnly", "writeOnly"]);

// Root depth is zero. Each walk gets its own budget; aliases still cost one visit,
// and support checking also charges array-entry checks and local-reference pointer hops.
const MAX_SCHEMA_DEPTH = 64;
const MAX_SCHEMA_NODES = 10_000;
interface WalkBudget { remaining: number }
interface SchemaSnapshot { value: JsonValue; height: number }
interface CopyContext {
  active: Set<object>;
  completed: Map<object, SchemaSnapshot>;
  budget: WalkBudget;
}

function consume(budget: WalkBudget, depth: number, count = 1): void {
  requireSupport(depth <= MAX_SCHEMA_DEPTH && count <= budget.remaining);
  budget.remaining -= count;
}

function requireSupport(condition: unknown): asserts condition {
  if (!condition) throw new TypeError("Unsupported output schema.");
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Output-only strict subset of tool-contract.ts; never used to change permissive input validation. */
export function supportedAgentToolOutputSchema(schema: unknown): JsonObject {
  // Validate the exact snapshot later handed to the validator, not a second view from getters/traps.
  // Null-prototype property maps also keep inherited names from counting as declared properties.
  const root = copySchemaData(schema, { active: new Set(), completed: new Map(), budget: { remaining: MAX_SCHEMA_NODES } }, 0).value;
  requireSupport(isObject(root));
  const budget: WalkBudget = { remaining: MAX_SCHEMA_NODES };
  const checking = new Set<JsonObject>();
  const checked = new Map<JsonObject, number>();
  const visit = (node: JsonValue, depth: number): number => {
    consume(budget, depth);
    if (typeof node === "boolean") return 0;
    requireSupport(isObject(node) && !checking.has(node));
    const cachedHeight = checked.get(node);
    if (cachedHeight !== undefined) {
      requireSupport(depth + cachedHeight <= MAX_SCHEMA_DEPTH);
      return cachedHeight;
    }
    checking.add(node);
    let height = 0;
    const visitChild = (child: JsonValue): void => {
      height = Math.max(height, 1 + visit(child, depth + 1));
    };
    for (const [key, value] of Object.entries(node)) {
      if (ANNOTATIONS.has(key)) continue;
      switch (key) {
        case "$defs":
        case "definitions":
          requireSupport(isObject(value));
          for (const child of Object.values(value)) visitChild(child);
          break;
        case "$ref": {
          requireSupport(typeof value === "string" && (value === "#" || value.startsWith("#/")));
          // Bound the split allocation as well as the subsequent pointer walk.
          const parts = value === "#" ? [] : value.slice(2).split("/", MAX_SCHEMA_DEPTH + 1);
          consume(budget, parts.length, parts.length);
          let target: JsonValue = root;
          for (const part of parts) {
            const token = decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~");
            if (Array.isArray(target)) {
              requireSupport(/^\d+$/.test(token) && Object.hasOwn(target, Number(token)));
              target = target[Number(token)]!;
            } else {
              requireSupport(isObject(target) && Object.hasOwn(target, token));
              target = target[token]!;
            }
          }
          // The input validator skips boolean targets and reference cycles; neither is safe here.
          requireSupport(isObject(target));
          visitChild(target);
          break;
        }
        case "type":
          if (Array.isArray(value)) consume(budget, depth, value.length);
          requireSupport(typeof value === "string" ? TYPES.has(value)
            : Array.isArray(value) && value.length > 0 && value.every((type) => typeof type === "string" && TYPES.has(type)));
          break;
        case "const":
          break;
        case "enum":
          requireSupport(Array.isArray(value) && value.length > 0);
          break;
        case "required":
          if (Array.isArray(value)) consume(budget, depth, value.length);
          requireSupport(Array.isArray(value) && value.every((field) => typeof field === "string"));
          break;
        case "properties":
          requireSupport(isObject(value));
          for (const child of Object.values(value)) {
            // true is vacuous; false property schemas are not enforced by tool-contract.ts.
            requireSupport(child === true || isObject(child));
            visitChild(child);
          }
          break;
        case "items":
          requireSupport(value === true || isObject(value));
          visitChild(value);
          break;
        case "additionalProperties":
          requireSupport(typeof value === "boolean" || (isObject(value) && Object.keys(value).length === 0));
          break;
        case "minimum":
        case "maximum":
          requireSupport(typeof value === "number");
          break;
        case "minLength":
        case "maxLength":
        case "minItems":
        case "maxItems":
          requireSupport(typeof value === "number" && Number.isInteger(value) && value >= 0);
          break;
        case "pattern":
          requireSupport(typeof value === "string");
          // Match the validator's Unicode-first, legacy-fallback compilation, but never skip a failure.
          try { new RegExp(value, "u"); } catch { new RegExp(value); }
          break;
        case "format":
          requireSupport(typeof value === "string" && CHECKED_JSON_SCHEMA_FORMATS.includes(value));
          break;
        case "anyOf":
        case "oneOf":
        case "allOf":
          requireSupport(Array.isArray(value) && value.length > 0);
          for (const child of value) visitChild(child);
          break;
        case "not":
          visitChild(value);
          break;
        default:
          // Includes scope/dialect switches, patternProperties, unknown extensions and constraints.
          requireSupport(false);
      }
    }
    checking.delete(node);
    checked.set(node, height);
    return height;
  };
  visit(root, 0);
  return root;
}

/** JSON data only: reject accessors, proxies, custom prototypes and cycles rather than dropping them. */
function copySchemaData(value: unknown, context: CopyContext, depth: number): SchemaSnapshot {
  consume(context.budget, depth);
  if (value === null || typeof value === "string" || typeof value === "boolean") return { value, height: 0 };
  if (typeof value === "number") {
    requireSupport(Number.isFinite(value));
    return { value, height: 0 };
  }
  requireSupport(typeof value === "object" && value !== null && !utilTypes.isProxy(value) && !context.active.has(value));
  const cached = context.completed.get(value);
  if (cached !== undefined) {
    // A shallow first occurrence must not hide a deeper path through the same DAG.
    requireSupport(depth + cached.height <= MAX_SCHEMA_DEPTH);
    return cached;
  }
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  requireSupport(array ? prototype === Array.prototype : prototype === null || prototype === Object.prototype);
  // Check array size before enumerating keys, and all immediate children before allocating a copy.
  if (array) requireSupport(value.length <= context.budget.remaining);
  const keys = Reflect.ownKeys(value);
  const childCount = keys.length - (array ? 1 : 0);
  requireSupport(childCount <= context.budget.remaining && (childCount === 0 || depth < MAX_SCHEMA_DEPTH));
  context.active.add(value);
  let height = 0;
  const copyChild = (child: unknown): JsonValue => {
    const snapshot = copySchemaData(child, context, depth + 1);
    height = Math.max(height, 1 + snapshot.height);
    return snapshot.value;
  };
  let copy: JsonValue;
  if (array) {
    requireSupport(childCount === value.length);
    const items: JsonValue[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      requireSupport(descriptor !== undefined && Object.hasOwn(descriptor, "value"));
      items.push(copyChild(descriptor.value));
    }
    copy = items;
  } else {
    const fields = Object.create(null) as JsonObject;
    for (const key of keys) {
      requireSupport(typeof key === "string");
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      requireSupport(descriptor !== undefined && Object.hasOwn(descriptor, "value"));
      fields[key] = copyChild(descriptor.value);
    }
    copy = fields;
  }
  Object.freeze(copy);
  const snapshot = { value: copy, height };
  context.active.delete(value);
  context.completed.set(value, snapshot);
  return snapshot;
}

/** The keywords by which `tool()` tells a finished JSON Schema from a map of parameters, whatever their value. */
const SCHEMA_WORDS = ["type", "properties", "items", "enum", "const", "anyOf", "oneOf", "allOf"];
/** Keywords that hold a schema, a map of schemas or a list. A parameter of that name has a type name as its value. */
const SCHEMA_HOLDERS: ReadonlySet<string> = new Set([
  "not", "if", "then", "else", "required", "additionalProperties", "patternProperties", "propertyNames", "contains", "prefixItems",
  "additionalItems", "unevaluatedItems", "unevaluatedProperties", "dependentSchemas", "dependentRequired", "dependencies", "$defs", "definitions"
]);

/**
 * Whether an agent tool's `inputSchema` is the parameter map `tool()` takes, such as `{ question: "string" }`. Every value must
 * be a type: a map JSON Schema gives another meaning to, such as `{}`, `{ description }` or `{ required, $defs }`, is a schema.
 */
export function isParameterMap(value: JsonObject): boolean {
  const entries = Object.entries(value);
  if (entries.length === 1 && entries[0]![0] === "$params") return isObject(entries[0]![1]);
  return entries.length > 0 && !SCHEMA_WORDS.some((word) => Object.hasOwn(value, word)) &&
    entries.every(([key, type]) => isParameterType(type) && (typeof type === "string" || !SCHEMA_HOLDERS.has(key)));
}

function isParameterType(value: unknown): boolean {
  if (typeof value === "string") return TYPES.has(value);
  if (Array.isArray(value)) return value.length === 1 && isParameterType(value[0]);
  return isObject(value) && (SCHEMA_WORDS.some((word) => Object.hasOwn(value, word)) || isParameterMap(value));
}
