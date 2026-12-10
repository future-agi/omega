/** A metadata value a filter may compare against: a string, a finite number, a boolean or null. */
export type FilterScalar = string | number | boolean | null;

/**
 * JSON filter grammar shared by the self-query retriever and the vector stores. Each node accepts
 * exactly the fields in its variant.
 * eq/ne/in/nin accept any scalar; contains is case-sensitive substring matching on strings.
 * gt/gte/lt/lte accept strings (lexicographic) and finite numbers, and match only a value of the
 * same type. in takes a list of scalars (empty matches nothing); nin matches a present, non-null
 * scalar that is not in the list. ne also needs a present, non-null scalar. and/or require
 * nonempty args. A missing or incompatible document value fails every comparison, including ne
 * and nin; not is ordinary Boolean negation, so it can match a missing value. Arrays and objects
 * stored in metadata only match through and/or/not of other comparisons.
 */
export type FilterExpr =
  | { op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains"; attribute: string; value: FilterScalar }
  | { op: "in" | "nin"; attribute: string; value: FilterScalar[] }
  | { op: "and" | "or"; args: FilterExpr[] }
  | { op: "not"; arg: FilterExpr };

/** Bounds enforced by {@link validateFilterExpr}. */
export const METADATA_FILTER_LIMITS = Object.freeze({
  /** Deepest nesting of and/or/not, counting the root as one. */
  maxDepth: 8,
  /** Most nodes (logical and comparison) in one expression. */
  maxNodes: 64,
  /** Most values in one in or nin list. */
  maxListValues: 256,
  /** Longest attribute key, in characters. */
  maxKeyLength: 128
});

/** Why a filter was refused; none of these names a value. */
export type MetadataFilterErrorReason = "bad_shape" | "too_deep" | "too_many_nodes" | "list_too_long" | "unsafe_key" | "bad_value";

/** Payload-free refusal of a metadata filter: it carries a stable code and reason, and names no key or value. */
export class MetadataFilterError extends Error {
  /** Stable failure code. */
  readonly code = "invalid_filter" as const;
  /** Category of the refusal. */
  readonly reason: MetadataFilterErrorReason;

  /** Construct a refusal for a reason category. */
  constructor(reason: MetadataFilterErrorReason) {
    super(`Invalid metadata filter: ${reason}.`);
    this.name = "MetadataFilterError";
    this.reason = reason;
  }
}

function fail(reason: MetadataFilterErrorReason): never { throw new MetadataFilterError(reason); }

function isObject(value: unknown): value is object {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Reads a data property of the object itself; accessors and inherited fields are not consulted.
function ownRead(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor ? (descriptor.value as unknown) : undefined;
}

function exactKeys(value: object, keys: readonly string[]): void {
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) fail("bad_shape");
}

function validKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length < 1 || key.length > METADATA_FILTER_LIMITS.maxKeyLength) return false;
  for (let i = 0; i < key.length; i += 1) {
    const c = key.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45 || c === 46;
    if (!ok) return false;
  }
  return true;
}

function scalarValue(value: unknown): FilterScalar {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return fail("bad_value");
}

/**
 * Check an untrusted filter and return a detached, validated copy. Fields are read as own data
 * properties only. Depth is at most 8, nodes at most 64, in/nin lists at most 256 values; keys are
 * 1 to 128 characters of letters, digits, `_`, `-` and `.`; values are strings, finite numbers,
 * booleans or null. Ordering operators need a string or number operand and contains a string.
 * Throws a {@link MetadataFilterError} that names no key or value.
 */
export function validateFilterExpr(expr: unknown): FilterExpr {
  let nodes = 0;
  const visit = (node: unknown, depth: number): FilterExpr => {
    if (depth > METADATA_FILTER_LIMITS.maxDepth) fail("too_deep");
    nodes += 1;
    if (nodes > METADATA_FILTER_LIMITS.maxNodes) fail("too_many_nodes");
    if (!isObject(node)) return fail("bad_shape");
    const op = ownRead(node, "op");
    if (op === "and" || op === "or") {
      exactKeys(node, ["op", "args"]);
      const args = ownRead(node, "args");
      if (!Array.isArray(args) || args.length === 0) return fail("bad_shape");
      if (args.length > METADATA_FILTER_LIMITS.maxNodes) fail("too_many_nodes");
      const children: FilterExpr[] = [];
      for (let i = 0; i < args.length; i += 1) {
        if (!Object.hasOwn(args, i)) fail("bad_shape");
        children.push(visit(ownRead(args, String(i)), depth + 1));
      }
      return { op, args: children };
    }
    if (op === "not") {
      exactKeys(node, ["op", "arg"]);
      return { op, arg: visit(ownRead(node, "arg"), depth + 1) };
    }
    exactKeys(node, ["op", "attribute", "value"]);
    const attribute = ownRead(node, "attribute");
    if (!validKey(attribute)) return fail("unsafe_key");
    const value = ownRead(node, "value");
    if (op === "in" || op === "nin") {
      if (!Array.isArray(value)) return fail("bad_shape");
      if (value.length > METADATA_FILTER_LIMITS.maxListValues) fail("list_too_long");
      const list: FilterScalar[] = [];
      for (let i = 0; i < value.length; i += 1) {
        if (!Object.hasOwn(value, i)) fail("bad_shape");
        list.push(scalarValue(ownRead(value, String(i))));
      }
      return { op, attribute, value: list };
    }
    if (op === "eq" || op === "ne") return { op, attribute, value: scalarValue(value) };
    if (op === "contains") {
      if (typeof value !== "string") return fail("bad_value");
      return { op, attribute, value };
    }
    if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
      if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) return fail("bad_value");
      return { op, attribute, value };
    }
    return fail("bad_shape");
  };
  return visit(expr, 1);
}

function isPresentScalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

function compileNode(expr: FilterExpr): (metadata: object) => boolean {
  if ("args" in expr) {
    const children = expr.args.map(compileNode);
    return expr.op === "and" ? (m) => children.every((child) => child(m)) : (m) => children.some((child) => child(m));
  }
  if ("arg" in expr) {
    const child = compileNode(expr.arg);
    return (m) => !child(m);
  }
  const { attribute } = expr;
  const read = (m: object): unknown => (Object.hasOwn(m, attribute) ? (m as Record<string, unknown>)[attribute] : undefined);
  const list = expr.value;
  if (Array.isArray(list)) {
    return expr.op === "in"
      ? (m) => { const a = read(m); return (a === null || isPresentScalar(a)) && list.includes(a); }
      : (m) => { const a = read(m); return isPresentScalar(a) && !list.includes(a); };
  }
  const expected = expr.value as FilterScalar;
  switch (expr.op) {
    case "eq": return (m) => { const a = read(m); return a !== undefined && a === expected; };
    case "ne": return (m) => { const a = read(m); return isPresentScalar(a) && a !== expected; };
    case "contains": return (m) => { const a = read(m); return typeof a === "string" && typeof expected === "string" && a.includes(expected); };
    default: break;
  }
  const compare = (a: string | number, b: string | number): number => (a < b ? -1 : a > b ? 1 : 0);
  const accept = expr.op === "gt" ? (c: number) => c > 0 : expr.op === "gte" ? (c: number) => c >= 0
    : expr.op === "lt" ? (c: number) => c < 0 : (c: number) => c <= 0;
  return (m) => {
    const a = read(m);
    if (typeof expected !== "string" && typeof expected !== "number") return false;
    if (typeof a !== typeof expected || (typeof a === "number" && !Number.isFinite(a))) return false;
    return accept(compare(a as string | number, expected));
  };
}

/**
 * Compile a filter into a predicate on a document. The expression is validated first, so an invalid
 * one throws {@link MetadataFilterError} here, not per document. Metadata fields are read as own
 * properties; see {@link FilterExpr} for how missing and mismatched values behave.
 */
export function compileFilterPredicate(expr: unknown): (doc: { metadata: Record<string, unknown> }) => boolean {
  const run = compileNode(validateFilterExpr(expr));
  return (doc) => {
    const metadata = isObject(doc) ? ownRead(doc, "metadata") : undefined;
    return isObject(metadata) && run(metadata);
  };
}

/** SQL text and its positional parameters, as produced by {@link toPgVectorWhere}. */
export interface PgVectorWhere {
  /** Boolean SQL expression using only numbered placeholders. */
  sql: string;
  /** Values for the placeholders, in numbering order starting at the requested first index. */
  params: unknown[];
}

function pgColumn(name: string): string {
  if (name.length < 1 || name.length > 63) throw new TypeError("Invalid metadata column");
  for (let i = 0; i < name.length; i += 1) {
    const c = name.charCodeAt(i);
    const letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
    if (!(letter || (i > 0 && c >= 48 && c <= 57))) throw new TypeError("Invalid metadata column");
  }
  return `"${name}"`;
}

/**
 * Translate a filter into a parameterised boolean SQL expression over a jsonb column. Keys and
 * values are bound as parameters (a key is passed to `->` as text, not concatenated) and each
 * comparison yields TRUE or FALSE, not NULL, so `NOT` agrees with {@link compileFilterPredicate}.
 * Numeric comparisons cast only after a `jsonb_typeof` check. String ordering (gt/gte/lt/lte on a
 * string) is not pushed down, because SQL orders by code point and JavaScript by UTF-16 code unit:
 * it becomes a string type check, or FALSE under an odd number of `not`, so the database returns a
 * superset and callers recheck every hit with the predicate. `firstParam` is the number of the
 * first placeholder (default 1). The column must be a bare identifier (letters, digits, `_`).
 */
export function toPgVectorWhere(expr: unknown, metadataColumn: string, firstParam = 1): PgVectorWhere {
  const column = pgColumn(metadataColumn);
  if (!Number.isSafeInteger(firstParam) || firstParam < 1) throw new TypeError("firstParam must be a positive integer");
  const params: unknown[] = [];
  const bind = (value: unknown, cast: string): string => { params.push(value); return `$${firstParam + params.length - 1}::${cast}`; };
  const build = (node: FilterExpr, negated: boolean): string => {
    if ("args" in node) return `(${node.args.map((child) => build(child, negated)).join(node.op === "and" ? " AND " : " OR ")})`;
    if ("arg" in node) return `(NOT ${build(node.arg, !negated)})`;
    const stringOrder = typeof node.value === "string" && (node.op === "gt" || node.op === "gte" || node.op === "lt" || node.op === "lte");
    // Under an odd number of NOT, FALSE keeps the negation a superset; it binds no parameter.
    if (stringOrder && negated) return "FALSE";
    const key = bind(node.attribute, "text");
    const field = `(${column} -> ${key})`;
    const type = `jsonb_typeof${field}`;
    const present = `${type} IN ('string', 'number', 'boolean')`;
    let test: string;
    const operand = node.value;
    if (stringOrder) test = `${type} = 'string'`;
    else if (Array.isArray(operand)) {
      const any = `${field} = ANY(${bind(operand.map((v) => JSON.stringify(v)), "jsonb[]")})`;
      test = node.op === "in" ? any : `${present} AND NOT (${any})`;
    } else if (node.op === "eq") test = `${field} = ${bind(JSON.stringify(operand), "jsonb")}`;
    else if (node.op === "ne") test = `${present} AND ${field} <> ${bind(JSON.stringify(operand), "jsonb")}`;
    else if (node.op === "contains") {
      test = `CASE WHEN ${type} = 'string' THEN position(${bind(operand, "text")} IN (${column} ->> ${key})) > 0 END`;
    } else {
      const operator = node.op === "gt" ? ">" : node.op === "gte" ? ">=" : node.op === "lt" ? "<" : "<=";
      test = `(CASE WHEN ${type} = 'number' THEN (${field})::text::numeric END) ${operator} ${bind(operand, "numeric")}`;
    }
    return `COALESCE((${test}), FALSE)`;
  };
  return { sql: build(validateFilterExpr(expr), false), params };
}

/** A Qdrant field condition. */
export interface QdrantFieldCondition {
  /** Payload path the condition reads. */
  key?: string;
  /** Exact, any-of or except-of match. */
  match?: { value: string | number | boolean } | { any: string[] | number[] } | { except: string[] | number[] };
  /** Numeric range. */
  range?: { gt?: number; gte?: number; lt?: number; lte?: number };
  /** Matches a null value. */
  is_null?: { key: string };
  /** Matches a missing, null or empty value. */
  is_empty?: { key: string };
}

/** A Qdrant filter; its clauses may nest other filters. */
export interface QdrantFilter {
  /** Every condition must hold. */
  must?: (QdrantFieldCondition | QdrantFilter)[];
  /** At least one condition must hold. */
  should?: (QdrantFieldCondition | QdrantFilter)[];
  /** No condition may hold. */
  must_not?: (QdrantFieldCondition | QdrantFilter)[];
}

type QdrantCondition = QdrantFieldCondition | QdrantFilter;

function hasDottedKey(node: FilterExpr): boolean {
  if ("args" in node) return node.args.some(hasDottedKey);
  if ("arg" in node) return hasDottedKey(node.arg);
  return node.attribute.includes(".");
}

function qdrantEquals(key: string, value: FilterScalar): QdrantCondition | undefined {
  if (value === null) return { is_null: { key } };
  if (typeof value === "number") {
    if (Number.isInteger(value)) return Number.isSafeInteger(value) ? { key, match: { value } } : undefined;
    return { key, range: { gte: value, lte: value } };
  }
  return { key, match: { value } };
}

// Both directions return a condition that matches at least every document the expression (or its
// negation) selects, or undefined when no such narrowing is expressible. Qdrant may return extra
// hits, not fewer; the store rechecks each hit with the local predicate.
function qdrantCondition(node: FilterExpr, negated: boolean, prefix: string): QdrantCondition | undefined {
  if ("arg" in node) return qdrantCondition(node.arg, !negated, prefix);
  if ("args" in node) {
    const children = node.args.map((child) => qdrantCondition(child, negated, prefix));
    if ((node.op === "and") !== negated) {
      const present = children.filter((child): child is QdrantCondition => child !== undefined);
      return present.length === 0 ? undefined : { must: present };
    }
    return children.some((child) => child === undefined) ? undefined : { should: children as QdrantCondition[] };
  }
  if (negated) return undefined;
  const key = `${prefix}${node.attribute}`;
  const operand = node.value;
  if (!Array.isArray(operand)) {
    if (node.op === "eq") return qdrantEquals(key, operand);
    if (node.op === "ne") {
      const equal = qdrantEquals(key, operand);
      return equal === undefined ? undefined : { must_not: [equal] };
    }
    if (node.op === "contains" || typeof operand !== "number") return undefined;
    return { key, range: { [node.op]: operand } };
  }
  const values = operand;
  const strings = values.every((v): v is string => typeof v === "string");
  const integers = values.every((v): v is number => typeof v === "number" && Number.isSafeInteger(v));
  if (node.op === "nin" && values.length === 0) return { must_not: [{ is_empty: { key } }] };
  if (strings || integers) {
    const list = values as string[] | number[];
    return { key, match: node.op === "in" ? { any: list } : { except: list } };
  }
  const each = values.map((v) => qdrantEquals(key, v));
  if (each.some((c) => c === undefined)) return undefined;
  return node.op === "in" ? { should: each as QdrantCondition[] } : { must_not: each as QdrantCondition[] };
}

/**
 * Translate a filter into a Qdrant `{ must, should, must_not }` filter on `metadata.<key>`, using
 * `match.value`, `match.any`, `match.except` and `range`. The result is a narrowing, not an exact
 * test: parts Qdrant cannot express (contains, string ordering, negated comparisons, unsafe
 * integers) are dropped, a key containing `.` (a nested path in Qdrant) disables the translation,
 * and an empty object means no narrowing. Qdrant may therefore return extra hits but not fewer,
 * so callers recheck each hit with {@link compileFilterPredicate}.
 */
export function toQdrantFilter(expr: unknown): QdrantFilter {
  const node = validateFilterExpr(expr);
  if (hasDottedKey(node)) return {};
  const condition = qdrantCondition(node, false, "metadata.");
  if (condition === undefined) return {};
  if ("must" in condition || "should" in condition || "must_not" in condition) return condition;
  return { must: [condition] };
}

/**
 * Report the expression of a `{ where }` store filter, or undefined for any other filter. Only a
 * record whose single own key is `where`, holding an object, qualifies; that cannot be a strict
 * equality filter, because stored metadata does not equal an object.
 *
 * @internal
 */
export function whereExpression(filter: unknown): FilterExpr | undefined {
  if (!isObject(filter) || typeof filter === "function") return undefined;
  const keys = Object.keys(filter);
  if (keys.length !== 1 || keys[0] !== "where") return undefined;
  const where = ownRead(filter, "where");
  return isObject(where) ? validateFilterExpr(where) : undefined;
}
