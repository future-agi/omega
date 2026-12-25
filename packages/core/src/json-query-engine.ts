import type { FilterExpr } from "./self-query-retriever.js";
import { extractJsonFromReply } from "./json-reply.js";
import { ownField } from "./own-fields.js";
import { promiseWithAbort } from "./streaming-abort.js";
import type { AgentSpec, JsonValue, Message, ModelProvider, ModelRequest, ModelUsage } from "./types.js";

/** The limits of this module: inputs at creation, and what a model's plan may be. */
export const JSON_QUERY_LIMITS = Object.freeze({
  /** Most rows a table may hold at creation. */
  maxRows: 100_000,
  /** Most columns a table may hold at creation. */
  maxColumns: 256,
  /** Most values (every object, array and scalar) a JSON input may hold at creation. */
  maxNodes: 200_000,
  /** Deepest nesting a JSON input may hold at creation. */
  maxDepth: 64,
  /** Longest JSONPath, in characters. */
  maxPathChars: 512,
  /** Longest model reply, in characters, that is read as a plan. */
  maxReplyChars: 8_000,
  /** Deepest `filter` nesting in a table plan. */
  maxPlanDepth: 8
});

/** Why {@link JsonQueryError} was thrown. */
export type JsonQueryErrorCode = "invalid_plan" | "too_large" | "attempts_exhausted" | "aborted";

/**
 * Why a model's plan was refused before it ran: `not_json` (no JSON object in the reply), `too_long`,
 * `unknown_field` (a key the plan does not have), `unknown_column`, `bad_path`, `bad_type` (a value of the wrong
 * kind for its place, or a column that cannot be used there), `too_deep` or `bad_limit`.
 */
export type JsonPlanRefusal = "not_json" | "too_long" | "unknown_field" | "unknown_column" | "bad_path" | "bad_type" | "too_deep" | "bad_limit";

/** A failure of the JSON or table question answerer. It holds a code and counts only: no question, plan, path or value. */
export class JsonQueryError extends Error {
  /** What went wrong. With more than one attempt allowed, a run of refused plans ends as `attempts_exhausted`. */
  readonly code: JsonQueryErrorCode;
  /** Plan attempts made before the failure; 0 for a failure at creation. */
  readonly attempts: number;
  /** For a refused plan, or the last refusal of an exhausted run: why it was refused. */
  readonly refusal?: JsonPlanRefusal;

  /** Build an error from a code, a fixed reason and the attempt count. */
  constructor(code: JsonQueryErrorCode, reason: string, details: { attempts: number; refusal?: JsonPlanRefusal }) {
    super(`${code}: ${reason}`);
    this.name = "JsonQueryError";
    this.code = code;
    this.attempts = details.attempts;
    if (details.refusal !== undefined) this.refusal = details.refusal;
  }
}

const refuse = (refusal: JsonPlanRefusal, reason: string): JsonQueryError => new JsonQueryError("invalid_plan", reason, { attempts: 0, refusal });

type Scalar = string | number | boolean;
type ColumnType = "string" | "number" | "boolean" | "array" | "object" | "null";
type Row = Readonly<Record<string, JsonValue>>;

/** A field the caller's object holds itself; inherited fields read as absent. */
function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function bounded(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

// A plain object or array whose entries are data properties; anything else is not JSON.
function isPlain(value: object): boolean {
  if (Array.isArray(value)) return true;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/** Counts values in a bounded walk, refusing a cycle, a non-JSON value, too many values or too deep a nesting. */
function measure(value: unknown, name: string, budget: { nodes: number }, depth: number, ancestors: Set<object>): void {
  budget.nodes += 1;
  if (budget.nodes > JSON_QUERY_LIMITS.maxNodes) throw new JsonQueryError("too_large", `${name} holds more than ${JSON_QUERY_LIMITS.maxNodes} values`, { attempts: 0 });
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${name} must hold only finite numbers`);
    return;
  }
  if (typeof value !== "object" || !isPlain(value)) throw new TypeError(`${name} must hold only plain JSON values`);
  if (ancestors.has(value)) throw new TypeError(`${name} must not hold a cycle`);
  if (depth > JSON_QUERY_LIMITS.maxDepth) throw new JsonQueryError("too_large", `${name} is nested deeper than ${JSON_QUERY_LIMITS.maxDepth}`, { attempts: 0 });
  ancestors.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) throw new TypeError(`${name} must not hold a sparse array`);
      measure(Object.getOwnPropertyDescriptor(value, index)?.value, name, budget, depth + 1, ancestors);
    }
  } else {
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) throw new TypeError(`${name} must hold only data properties`);
      measure(descriptor.value, name, budget, depth + 1, ancestors);
    }
  }
  ancestors.delete(value);
}

function checkJson(value: unknown, name: string): JsonValue {
  measure(value, name, { nodes: 0 }, 1, new Set());
  return value as JsonValue;
}

const typeOf = (value: JsonValue | undefined): ColumnType =>
  value === undefined || value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "object" ? "object" : typeof value as ColumnType;

interface Table {
  readonly rows: readonly Row[];
  readonly columns: readonly string[];
  readonly types: ReadonlyMap<string, ColumnType>;
}

function checkTable(rows: unknown): Table {
  if (!Array.isArray(rows)) throw new TypeError("rows must be an array of objects");
  if (rows.length > JSON_QUERY_LIMITS.maxRows) throw new JsonQueryError("too_large", `rows holds more than ${JSON_QUERY_LIMITS.maxRows} rows`, { attempts: 0 });
  const budget = { nodes: 0 };
  const types = new Map<string, ColumnType>();
  for (let index = 0; index < rows.length; index += 1) {
    const row: unknown = Object.hasOwn(rows, index) ? Object.getOwnPropertyDescriptor(rows, index)?.value : undefined;
    if (row === null || typeof row !== "object" || Array.isArray(row) || !isPlain(row)) throw new TypeError("rows must hold only plain objects");
    measure(row, "rows", budget, 1, new Set());
    for (const key of Object.keys(row)) {
      const kind = typeOf(Object.getOwnPropertyDescriptor(row, key)?.value as JsonValue);
      const known = types.get(key);
      if (known === undefined) {
        types.set(key, kind);
        if (types.size > JSON_QUERY_LIMITS.maxColumns) throw new JsonQueryError("too_large", `rows holds more than ${JSON_QUERY_LIMITS.maxColumns} columns`, { attempts: 0 });
      } else if (known === "null" && kind !== "null") types.set(key, kind);
    }
  }
  return { rows: rows as readonly Row[], columns: [...types.keys()], types };
}

const cell = (row: Row, column: string): JsonValue | undefined => (Object.hasOwn(row, column) ? (Object.getOwnPropertyDescriptor(row, column)?.value as JsonValue) : undefined);

// ---- JSONPath subset -------------------------------------------------------------------------------------------

type PathStep =
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "index"; readonly index: number }
  | { readonly kind: "wildcard" }
  | { readonly kind: "slice"; readonly start: number | undefined; readonly end: number | undefined }
  | { readonly kind: "descendant"; readonly name: string }
  | { readonly kind: "filter"; readonly name: string; readonly op: "==" | "!=" | "<" | "<=" | ">" | ">="; readonly value: Scalar | null };

const isDigit = (char: string | undefined): boolean => char !== undefined && char >= "0" && char <= "9";
const isNameChar = (char: string | undefined): boolean =>
  char !== undefined && ((char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || isDigit(char) || char === "_" || char === "-" || char === "$");

function parsePath(path: string): PathStep[] {
  if (path.length > JSON_QUERY_LIMITS.maxPathChars) throw refuse("too_long", "the path is too long");
  const bad = (): never => { throw refuse("bad_path", "the path is not in the supported JSONPath subset"); };
  const steps: PathStep[] = [];
  let at = 0;
  const readName = (): string => {
    const begin = at;
    while (isNameChar(path[at])) at += 1;
    if (at === begin) bad();
    return path.slice(begin, at);
  };
  const readQuoted = (): string => {
    const quote = path[at];
    at += 1;
    let out = "";
    for (;;) {
      const char = path[at];
      if (char === undefined) return bad();
      at += 1;
      if (char === quote) return out;
      if (char === "\\") {
        const next = path[at];
        if (next !== quote && next !== "\\") return bad();
        out += next;
        at += 1;
      } else out += char;
    }
  };
  const readInt = (): number | undefined => {
    const begin = at;
    if (path[at] === "-") at += 1;
    const digits = at;
    while (isDigit(path[at])) at += 1;
    if (at === digits) { at = begin; return undefined; }
    if (at - digits > 9) return bad();
    return Number(path.slice(begin, at));
  };
  const skipSpaces = (): void => { while (path[at] === " ") at += 1; };
  if (path[0] !== "$") bad();
  at = 1;
  while (at < path.length) {
    const char = path[at];
    if (char === ".") {
      if (path[at + 1] === ".") {
        at += 2;
        steps.push({ kind: "descendant", name: readName() });
      } else if (path[at + 1] === "*") {
        at += 2;
        steps.push({ kind: "wildcard" });
      } else {
        at += 1;
        steps.push({ kind: "name", name: readName() });
      }
    } else if (char === "[") {
      at += 1;
      const next = path[at];
      if (next === "*") {
        at += 1;
        steps.push({ kind: "wildcard" });
      } else if (next === "'" || next === "\"") {
        steps.push({ kind: "name", name: readQuoted() });
      } else if (next === "?") {
        at += 1;
        if (path[at] !== "@" || path[at + 1] !== ".") bad();
        at += 2;
        const name = readName();
        skipSpaces();
        const two = path.slice(at, at + 2);
        let op: "==" | "!=" | "<" | "<=" | ">" | ">=";
        if (two === "==" || two === "!=" || two === "<=" || two === ">=") { op = two; at += 2; }
        else if (path[at] === "<" || path[at] === ">") { op = path[at] as "<" | ">"; at += 1; }
        else return bad();
        skipSpaces();
        let value: Scalar | null;
        const lead = path[at];
        if (lead === "'" || lead === "\"") value = readQuoted();
        else if (path.startsWith("true", at)) { value = true; at += 4; }
        else if (path.startsWith("false", at)) { value = false; at += 5; }
        else if (path.startsWith("null", at)) { value = null; at += 4; }
        else {
          const begin = at;
          if (path[at] === "-") at += 1;
          while (isDigit(path[at]) || path[at] === ".") at += 1;
          const parsed = Number(path.slice(begin, at));
          if (at === begin || !Number.isFinite(parsed)) return bad();
          value = parsed;
        }
        skipSpaces();
        if (path[at] !== "]") bad();
        steps.push({ kind: "filter", name, op, value });
      } else {
        const first = readInt();
        if (path[at] === ":") {
          at += 1;
          const end = readInt();
          steps.push({ kind: "slice", start: first, end });
        } else if (first === undefined) bad();
        else steps.push({ kind: "index", index: first });
      }
      if (path[at] !== "]") bad();
      at += 1;
    } else bad();
  }
  return steps;
}

const SEARCH_LIMIT = 2_000_000;

function children(node: JsonValue): JsonValue[] {
  if (Array.isArray(node)) return node;
  if (node !== null && typeof node === "object") return Object.keys(node).map((key) => Object.getOwnPropertyDescriptor(node, key)?.value as JsonValue);
  return [];
}

function filterHolds(candidate: JsonValue, step: Extract<PathStep, { kind: "filter" }>): boolean {
  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate) || !Object.hasOwn(candidate, step.name)) return false;
  const found = Object.getOwnPropertyDescriptor(candidate, step.name)?.value as JsonValue;
  const operand = step.value;
  if (step.op === "==") return found === operand;
  if (step.op === "!=") return typeof found === typeof operand && found !== operand && (found === null) === (operand === null);
  if (typeof found === "number" && typeof operand === "number") return step.op === "<" ? found < operand : step.op === "<=" ? found <= operand : step.op === ">" ? found > operand : found >= operand;
  if (typeof found === "string" && typeof operand === "string") return step.op === "<" ? found < operand : step.op === "<=" ? found <= operand : step.op === ">" ? found > operand : found >= operand;
  return false;
}

/**
 * Runs a JSONPath over `value` and returns the matches in document order, at most `maxMatches` (default 50, 1 to 1,000);
 * `truncated` is true when more matched, or when the search hit its work bound. The supported subset is `$`, `.name`,
 * `['name']`, `[n]` (negative counts from the end), `[*]`, `.*`, `[start:end]`, `..name` and `[?@.name OP scalar]`
 * with `==`, `!=`, `<`, `<=`, `>` or `>=`. A name matches an own key only. Anything else, or a path over 512
 * characters, throws a {@link JsonQueryError} with code `invalid_plan` and refusal `bad_path` or `too_long`.
 */
export function queryJsonPath(value: JsonValue, path: string, options: { readonly maxMatches?: number } = {}): { matches: JsonValue[]; truncated: boolean } {
  const maxMatches = bounded(own(options, "maxMatches"), "maxMatches", 50, 1, 1_000);
  if (typeof path !== "string") throw new TypeError("path must be a string");
  const steps = parsePath(path);
  let truncated = false;
  let work = 0;
  let current: JsonValue[] = [value];
  const capacity = JSON_QUERY_LIMITS.maxNodes;
  for (const step of steps) {
    const next: JsonValue[] = [];
    const push = (item: JsonValue): boolean => {
      if (next.length >= capacity) { truncated = true; return false; }
      next.push(item);
      return true;
    };
    for (const node of current) {
      if (++work > SEARCH_LIMIT) { truncated = true; break; }
      if (step.kind === "name") {
        if (node !== null && typeof node === "object" && !Array.isArray(node) && Object.hasOwn(node, step.name)) push(Object.getOwnPropertyDescriptor(node, step.name)?.value as JsonValue);
      } else if (step.kind === "index") {
        if (Array.isArray(node)) {
          const at = step.index < 0 ? node.length + step.index : step.index;
          if (at >= 0 && at < node.length) push(node[at]!);
        }
      } else if (step.kind === "wildcard") {
        for (const child of children(node)) if (!push(child)) break;
      } else if (step.kind === "slice") {
        if (Array.isArray(node)) {
          const clamp = (given: number | undefined, fallback: number): number => {
            if (given === undefined) return fallback;
            const resolved = given < 0 ? node.length + given : given;
            return Math.min(Math.max(resolved, 0), node.length);
          };
          for (let at = clamp(step.start, 0); at < clamp(step.end, node.length); at += 1) if (!push(node[at]!)) break;
        }
      } else if (step.kind === "filter") {
        for (const child of children(node)) if (filterHolds(child, step) && !push(child)) break;
      } else {
        const stack: JsonValue[] = [node];
        while (stack.length > 0) {
          const visiting = stack.pop()!;
          if (++work > SEARCH_LIMIT) { truncated = true; break; }
          if (visiting !== null && typeof visiting === "object" && !Array.isArray(visiting) && Object.hasOwn(visiting, step.name)) push(Object.getOwnPropertyDescriptor(visiting, step.name)?.value as JsonValue);
          const below = children(visiting);
          for (let at = below.length - 1; at >= 0; at -= 1) stack.push(below[at]!);
        }
      }
    }
    current = next;
  }
  if (current.length > maxMatches) { current = current.slice(0, maxMatches); truncated = true; }
  return { matches: current, truncated };
}

// ---- table plans -----------------------------------------------------------------------------------------------

/**
 * What a model writes for a table question; a plain data object, not code. Order of work: `filter`, `groupBy` with
 * `aggregate`, a stable `sortBy`, `limit`, then `select`. Without `aggregate`, `groupBy` lists the distinct groups.
 */
export interface TablePlan {
  /** Keeps the rows that match. `attribute` is a column; operands are strings, numbers or booleans. */
  readonly filter?: FilterExpr;
  /** Columns to group by. */
  readonly groupBy?: readonly string[];
  /** Values computed per group, or over every row with no `groupBy`. `count` may leave `column` out. */
  readonly aggregate?: readonly { readonly op: "count" | "sum" | "avg" | "min" | "max"; readonly column?: string; readonly as: string }[];
  /** Columns to sort by, from the result of the steps before it. */
  readonly sortBy?: readonly { readonly column: string; readonly order: "asc" | "desc" }[];
  /** Keeps the first rows, from 1 to `maxRows`. */
  readonly limit?: number;
  /** The columns to return, in order. */
  readonly select?: readonly string[];
}

const PLAN_KEYS = ["filter", "groupBy", "aggregate", "select", "sortBy", "limit"];
const AGGREGATE_OPS = ["count", "sum", "avg", "min", "max"];
const MAX_LIST = 16;
const MAX_IN_VALUES = 100;

function exactKeys(value: unknown, allowed: readonly string[]): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw refuse("bad_type", "a plan part must be an object");
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw refuse("unknown_field", "a plan part has a field it does not take");
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > MAX_LIST) throw refuse("bad_type", "a plan list must be an array of at most 16 entries");
  return value.map((_entry, index) => (Object.hasOwn(value, index) ? Object.getOwnPropertyDescriptor(value, index)?.value : undefined));
}

function columnName(value: unknown, columns: ReadonlyMap<string, ColumnType>): string {
  if (typeof value !== "string") throw refuse("bad_type", "a column must be a string");
  if (!columns.has(value)) throw refuse("unknown_column", "the plan names a column the table does not have");
  return value;
}

function validateFilter(value: unknown, types: ReadonlyMap<string, ColumnType>, depth: number): FilterExpr {
  if (depth > JSON_QUERY_LIMITS.maxPlanDepth) throw refuse("too_deep", "the filter is nested too deep");
  const op = own(value, "op");
  if (op === "and" || op === "or") {
    exactKeys(value, ["op", "args"]);
    const args = list(own(value, "args"));
    if (args.length === 0) throw refuse("bad_type", "and and or need at least one argument");
    return { op, args: args.map((arg) => validateFilter(arg, types, depth + 1)) };
  }
  if (op === "not") {
    exactKeys(value, ["op", "arg"]);
    return { op, arg: validateFilter(own(value, "arg"), types, depth + 1) };
  }
  if (op !== "eq" && op !== "ne" && op !== "gt" && op !== "gte" && op !== "lt" && op !== "lte" && op !== "contains" && op !== "in") {
    throw refuse("bad_type", "the filter operator is not supported");
  }
  exactKeys(value, ["op", "attribute", "value"]);
  const attribute = columnName(own(value, "attribute"), types);
  const type = types.get(attribute)!;
  if (type !== "string" && type !== "number" && type !== "boolean") throw refuse("bad_type", "the column cannot be filtered");
  if ((op === "contains" && type !== "string") || ((op === "gt" || op === "gte" || op === "lt" || op === "lte") && type === "boolean")) {
    throw refuse("bad_type", "the operator does not fit the column type");
  }
  const operand = own(value, "value");
  const fits = (input: unknown): input is Scalar => typeof input === type && (type !== "number" || Number.isFinite(input));
  if (op === "in") {
    const operands = Array.isArray(operand) && operand.length <= MAX_IN_VALUES ? list2(operand) : undefined;
    if (operands === undefined || !operands.every(fits)) throw refuse("bad_type", "the filter values do not fit the column type");
    return { op, attribute, value: operands };
  }
  if (!fits(operand)) throw refuse("bad_type", "the filter value does not fit the column type");
  return { op, attribute, value: operand };
}

function list2(value: unknown[]): unknown[] {
  return value.map((_entry, index) => (Object.hasOwn(value, index) ? Object.getOwnPropertyDescriptor(value, index)?.value : undefined));
}

// The branch is chosen from the filter's own `op`, not from which fields it holds, so a field
// inherited from Object.prototype cannot turn a comparison into a logical node.
function isLogicalFilter(filter: FilterExpr): filter is Extract<FilterExpr, { op: "and" | "or" }> {
  return filter.op === "and" || filter.op === "or";
}

function isNotFilter(filter: FilterExpr): filter is Extract<FilterExpr, { op: "not" }> {
  return filter.op === "not";
}

function matches(filter: FilterExpr, row: Row): boolean {
  if (isLogicalFilter(filter)) return filter.op === "and" ? filter.args.every((arg) => matches(arg, row)) : filter.args.some((arg) => matches(arg, row));
  if (isNotFilter(filter)) return !matches(filter.arg, row);
  const found = cell(row, filter.attribute);
  if (typeof found !== "string" && typeof found !== "number" && typeof found !== "boolean") return false;
  const operand = filter.value;
  if (Array.isArray(operand)) {
    const hit = operand.some((candidate) => typeof candidate === typeof found && candidate === found);
    return filter.op === "in" ? hit : !hit;
  }
  if (typeof found !== typeof operand) return false;
  if (filter.op === "eq") return found === operand;
  if (filter.op === "ne") return found !== operand;
  if (filter.op === "contains") return (found as string).includes(operand as string);
  const a = found as string | number;
  const b = operand as string | number;
  return filter.op === "gt" ? a > b : filter.op === "gte" ? a >= b : filter.op === "lt" ? a < b : a <= b;
}

function rank(value: JsonValue | undefined): number {
  return value === null || value === undefined ? 3 : typeof value === "number" ? 0 : typeof value === "string" ? 1 : 2;
}

function compareCells(a: JsonValue | undefined, b: JsonValue | undefined): number {
  const ranks = rank(a) - rank(b);
  if (ranks !== 0) return ranks;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return 0;
}

const finite = (value: number): JsonValue => (Number.isFinite(value) ? value : null);

function aggregateGroup(op: string, column: string | undefined, group: readonly Row[], type: ColumnType): JsonValue {
  if (op === "count" && column === undefined) return group.length;
  const values = group.map((row) => cell(row, column!)).filter((value): value is string | number | boolean => value !== null && value !== undefined);
  if (op === "count") return values.length;
  const numbers = values.filter((value): value is number => typeof value === "number");
  if (op === "sum") return finite(numbers.reduce((sum, value) => sum + value, 0));
  if (op === "avg") return numbers.length === 0 ? null : finite(numbers.reduce((sum, value) => sum + value, 0) / numbers.length);
  // min and max read only values of the column's type, so a stray string cannot hide a number column's values.
  const comparable = values.filter((value) => typeof value === type && (type === "number" || type === "string"));
  if (comparable.length === 0) return null;
  let best = comparable[0]!;
  for (const value of comparable) {
    if (typeof value !== typeof best) continue;
    if (op === "min" ? compareCells(value, best) < 0 : compareCells(value, best) > 0) best = value;
  }
  return best;
}

/**
 * Checks `plan` against the columns of `rows` and runs it. Returns the output `columns` and `rows`, each row an array of
 * cells in column order. `limit` may be at most `maxRows` (default 1,000). A bad plan, or rows over the creation limits,
 * throws a {@link JsonQueryError}; the plan is data and nothing in it is run as code.
 */
export function runTablePlan(rows: readonly Record<string, JsonValue>[], plan: TablePlan, options: { readonly maxRows?: number } = {}): { columns: string[]; rows: JsonValue[][] } {
  const maxRows = bounded(own(options, "maxRows"), "maxRows", 1_000, 1, 1_000);
  const table = checkTable(rows);
  return execute(table, plan, maxRows);
}

function execute(table: Table, plan: unknown, maxRows: number): { columns: string[]; rows: JsonValue[][] } {
  exactKeys(plan, PLAN_KEYS);
  const types = table.types;
  const filterPlan = own(plan, "filter");
  const filter = filterPlan === undefined ? undefined : validateFilter(filterPlan, types, 1);
  const groupPlan = own(plan, "groupBy");
  const groupBy = groupPlan === undefined ? undefined : list(groupPlan).map((entry) => {
    const name = columnName(entry, types);
    const type = types.get(name)!;
    if (type === "array" || type === "object") throw refuse("bad_type", "the column cannot be grouped");
    return name;
  });
  const aggregatePlan = own(plan, "aggregate");
  const aggregates = aggregatePlan === undefined ? undefined : list(aggregatePlan).map((entry) => {
    exactKeys(entry, ["op", "column", "as"]);
    const op = own(entry, "op");
    if (typeof op !== "string" || !AGGREGATE_OPS.includes(op)) throw refuse("bad_type", "the aggregate operator is not supported");
    const columnValue = own(entry, "column");
    if (columnValue === undefined && op !== "count") throw refuse("bad_type", "this aggregate needs a column");
    const column = columnValue === undefined ? undefined : columnName(columnValue, types);
    const type = column === undefined ? undefined : types.get(column);
    if (column !== undefined && ((op === "sum" || op === "avg") ? type !== "number" : (op === "min" || op === "max") ? type !== "number" && type !== "string" : type === "array" || type === "object")) {
      throw refuse("bad_type", "the aggregate does not fit the column type");
    }
    const as = own(entry, "as");
    if (typeof as !== "string" || as === "" || as.length > 64) throw refuse("bad_type", "an aggregate needs a name of 1 to 64 characters");
    return { op, column, as, type: (op === "count" || op === "sum" || op === "avg" ? "number" : type) as ColumnType };
  });

  // The output columns after grouping, then the sort, limit and select checks that read them.
  const outputs = new Map<string, ColumnType>();
  if (groupBy === undefined && aggregates === undefined) for (const [name, type] of types) outputs.set(name, type);
  for (const name of groupBy ?? []) outputs.set(name, types.get(name)!);
  for (const aggregate of aggregates ?? []) {
    if (outputs.has(aggregate.as)) throw refuse("bad_type", "output column names must be distinct");
    outputs.set(aggregate.as, aggregate.type);
  }
  if (groupBy !== undefined && new Set(groupBy).size !== groupBy.length) throw refuse("bad_type", "output column names must be distinct");

  const sortPlan = own(plan, "sortBy");
  const sorts = sortPlan === undefined ? undefined : list(sortPlan).map((entry) => {
    exactKeys(entry, ["column", "order"]);
    const column = columnName(own(entry, "column") , outputs);
    const order = own(entry, "order");
    if (order !== "asc" && order !== "desc") throw refuse("bad_type", "the sort order must be asc or desc");
    const type = outputs.get(column)!;
    if (type === "array" || type === "object") throw refuse("bad_type", "the column cannot be sorted");
    return { column, descending: order === "desc" };
  });
  const limitPlan = own(plan, "limit");
  if (limitPlan !== undefined && (typeof limitPlan !== "number" || !Number.isSafeInteger(limitPlan) || limitPlan < 1 || limitPlan > maxRows)) {
    throw refuse("bad_limit", "the limit must be an integer from 1 to maxRows");
  }
  const selectPlan = own(plan, "select");
  const select = selectPlan === undefined ? undefined : list(selectPlan).map((entry) => columnName(entry, outputs));
  if (select !== undefined && new Set(select).size !== select.length) throw refuse("bad_type", "a select column is listed twice");

  // Run.
  let kept: readonly Row[] = filter === undefined ? table.rows : table.rows.filter((row) => matches(filter, row));
  const columns = [...outputs.keys()];
  let out: JsonValue[][];
  if (groupBy === undefined && aggregates === undefined) {
    out = kept.map((row) => columns.map((name) => cell(row, name) ?? null));
  } else {
    const groups = new Map<string, { keys: JsonValue[]; rows: Row[] }>();
    if (groupBy === undefined) groups.set("", { keys: [], rows: [...kept] });
    else {
      for (const row of kept) {
        const keys = groupBy.map((name) => cell(row, name) ?? null);
        const id = JSON.stringify(keys);
        const group = groups.get(id);
        if (group === undefined) groups.set(id, { keys, rows: [row] });
        else group.rows.push(row);
      }
    }
    out = [...groups.values()].map((group) => [...group.keys, ...(aggregates ?? []).map((aggregate) => aggregateGroup(aggregate.op, aggregate.column, group.rows, aggregate.type))]);
  }
  kept = [];
  if (sorts !== undefined) {
    const positions = sorts.map((sort) => ({ at: columns.indexOf(sort.column), descending: sort.descending }));
    out = out.map((row, index) => ({ row, index })).sort((a, b) => {
      for (const { at, descending } of positions) {
        const x = a.row[at];
        const y = b.row[at];
        // Missing values sort last either way.
        const missing = Number(x === null || x === undefined) - Number(y === null || y === undefined);
        if (missing !== 0) return missing;
        const order = compareCells(x, y);
        if (order !== 0) return descending ? -order : order;
      }
      return a.index - b.index;
    }).map((entry) => entry.row);
  }
  if (typeof limitPlan === "number") out = out.slice(0, limitPlan);
  if (select === undefined) return { columns, rows: out };
  const picks = select.map((name) => columns.indexOf(name));
  return { columns: [...select], rows: out.map((row) => picks.map((at) => row[at] ?? null)) };
}

// ---- the answerers ---------------------------------------------------------------------------------------------

/** Options both answerers take. Only own fields are read; inherited fields are ignored. */
interface QuestionAnswererBase {
  /** The model provider that writes the plan and the answer. */
  readonly model: ModelProvider;
  /** The model identifier sent with each request. Defaults to the provider's `id`. */
  readonly modelId?: string;
  /** Make one more model call that answers from the result. Defaults to true; only true or false is accepted. */
  readonly answer?: boolean;
  /** Plan attempts per question, 1 to 5, counting refused plans. Defaults to 2. */
  readonly maxAttempts?: number;
}

/** Options for {@link createJsonQuestionAnswerer}. */
export interface JsonQuestionAnswererOptions extends QuestionAnswererBase {
  /** The JSON the questions are about, within {@link JSON_QUERY_LIMITS}. */
  readonly value: JsonValue;
  /** A description of the shape, shown to the model. Without one, the shape is derived: keys and types, no values. */
  readonly schema?: JsonValue;
  /** Most matches a result keeps, 1 to 1,000. Defaults to 50. */
  readonly maxMatches?: number;
}

/** Options for {@link createTableQuestionAnswerer}. */
export interface TableQuestionAnswererOptions extends QuestionAnswererBase {
  /** The rows the questions are about, within {@link JSON_QUERY_LIMITS}. Columns are the own keys, in first-seen order. */
  readonly rows: readonly Record<string, JsonValue>[];
  /** What each column means, by column name, shown to the model. */
  readonly columnDescriptions?: Readonly<Record<string, string>>;
  /** Sample rows shown to the model, 0 to 10. Defaults to 3. */
  readonly sampleRows?: number;
  /** Most rows a result keeps, 1 to 1,000; `truncated` is set when the plan returned more. Defaults to 50. */
  readonly maxRows?: number;
}

/** What {@link JsonQuestionAnswerer.ask} resolves to. */
export interface JsonQuestionAnswer {
  /** The JSONPath that ran. */
  readonly path: string;
  /** The values it matched, at most `maxMatches`. */
  readonly matches: readonly JsonValue[];
  /** True when more values matched than `maxMatches`, or when the search hit its work bound; `matches` may then be partial or empty. */
  readonly truncated: boolean;
  /** The model's answer from the matches; absent when `answer` is false. */
  readonly answer?: string;
  /** How many plan attempts it took, refused ones included. */
  readonly attempts: number;
  /** Token usage of every model call, added up field by field; absent when no call reported any. */
  readonly usage?: ModelUsage;
}

/** What {@link TableQuestionAnswerer.ask} resolves to. */
export interface TableQuestionAnswer {
  /** The plan that ran. */
  readonly plan: TablePlan;
  /** The result's column names, in order. */
  readonly columns: readonly string[];
  /** At most `maxRows` rows, each an array of cells in column order. */
  readonly rows: readonly (readonly JsonValue[])[];
  /** True when the plan returned more than `maxRows` rows. */
  readonly truncated: boolean;
  /** The model's answer from the rows; absent when `answer` is false. */
  readonly answer?: string;
  /** How many plan attempts it took, refused ones included. */
  readonly attempts: number;
  /** Token usage of every model call, added up field by field; absent when no call reported any. */
  readonly usage?: ModelUsage;
}

/** A question-answering chain over one JSON value. */
export interface JsonQuestionAnswerer {
  /** The model writes one JSONPath for `question`; it runs over the value and, unless `answer` is false, the model answers from the matches. */
  ask(question: string, options?: { readonly signal?: AbortSignal }): Promise<JsonQuestionAnswer>;
}

/** A question-answering chain over rows. */
export interface TableQuestionAnswerer {
  /** The model writes one {@link TablePlan} for `question`; it runs over the rows and, unless `answer` is false, the model answers from the result. */
  ask(question: string, options?: { readonly signal?: AbortSignal }): Promise<TableQuestionAnswer>;
}

const ANSWER_CHARS = 20_000;
const SAMPLE_CELL_CHARS = 80;
const SHAPE_DEPTH = 6;
const SHAPE_CHARS = 10_000;

function replyText(response: unknown): string {
  const content = own(response, "content");
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (let index = 0; index < content.length; index += 1) {
    const part: unknown = Object.hasOwn(content, index) ? Object.getOwnPropertyDescriptor(content, index)?.value : undefined;
    const text = own(part, "type") === "text" ? own(part, "text") : undefined;
    if (typeof text === "string") out += text;
  }
  return out;
}

function addUsage(total: Map<string, number>, response: unknown): void {
  const usage = own(response, "usage");
  if (usage === null || typeof usage !== "object") return;
  for (const key of Object.keys(usage)) {
    const value = own(usage, key);
    if (typeof value === "number" && Number.isFinite(value)) total.set(key, (total.get(key) ?? 0) + value);
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

const abortedError = (attempts: number): JsonQueryError => new JsonQueryError("aborted", "the question was cancelled", { attempts });

function readCommon(options: unknown, factory: string): { provider: ModelProvider; generate: unknown; modelId: string; answer: boolean; maxAttempts: number } {
  if (options === null || typeof options !== "object") throw new TypeError("options must be an object");
  const provider = own(options, "model");
  if (provider === null || typeof provider !== "object") throw new TypeError("model must be a model provider");
  const generate = ownField(provider, "generate");
  if (typeof generate !== "function") throw new TypeError("model.generate must be a function");
  // Only an absent option takes its default; null and every other value is checked.
  const modelIdOption = own(options, "modelId");
  const modelOption = modelIdOption === undefined ? ownField(provider, "id") : modelIdOption;
  if (typeof modelOption !== "string" || modelOption.trim() === "") throw new TypeError("modelId must be a non-empty string");
  const answerOption = own(options, "answer");
  const answer = answerOption === undefined ? true : answerOption;
  if (answer !== true && answer !== false) throw new TypeError(`${factory}: answer must be true or false.`);
  return { provider: provider as ModelProvider, generate, modelId: modelOption, answer, maxAttempts: bounded(own(options, "maxAttempts"), "maxAttempts", 2, 1, 5) };
}

function shapeOf(value: JsonValue, depth: number): JsonValue {
  if (value === null) return "null";
  if (Array.isArray(value)) return depth >= SHAPE_DEPTH ? "array" : value.length === 0 ? [] : [shapeOf(value[0]!, depth + 1)];
  if (typeof value === "object") {
    if (depth >= SHAPE_DEPTH) return "object";
    const out: { [key: string]: JsonValue } = {};
    for (const key of Object.keys(value)) Object.defineProperty(out, key, { value: shapeOf(Object.getOwnPropertyDescriptor(value, key)?.value as JsonValue, depth + 1), enumerable: true, writable: true, configurable: true });
    return out;
  }
  return typeof value;
}

const cut = (text: string, limit: number): string => (text.length > limit ? `${textStart(text, limit)}…` : text);

/** The system prompt of the JSON call: the shape of the value and the path grammar. */
function jsonPrompt(shape: string, maxMatches: number): string {
  return [
    "You write one JSONPath that finds the answer to the user's question in a JSON value.",
    "Use only the keys in the shape below. Supported: $, .name, ['name'], [n] (negative counts from the end), [*], .*, [start:end], ..name and [?@.name == value] (also !=, <, <=, >, >=).",
    `At most ${maxMatches} matches are read.`,
    "Reply with JSON only: {\"path\": \"$...\"}",
    "",
    "Shape:",
    shape
  ].join("\n");
}

/** The system prompt of the table call: the columns, samples and the plan grammar. */
function tablePrompt(description: string, maxRows: number): string {
  return [
    "You write one plan that answers the user's question from a table. The plan is data; it runs over the rows.",
    "Use only the columns below. The plan is a JSON object with these optional keys, applied in this order:",
    `Every list holds at most ${MAX_LIST} entries, except the values of "in", which holds at most ${MAX_IN_VALUES}.`,
    "filter: {\"op\": \"eq\"|\"ne\"|\"gt\"|\"gte\"|\"lt\"|\"lte\"|\"contains\", \"attribute\": column, \"value\": scalar}, {\"op\": \"in\", \"attribute\": column, \"value\": [scalars]}, {\"op\": \"and\"|\"or\", \"args\": [filters]} or {\"op\": \"not\", \"arg\": filter}",
    "groupBy: [columns]",
    "aggregate: [{\"op\": \"count\"|\"sum\"|\"avg\"|\"min\"|\"max\", \"column\": column (optional for count), \"as\": name}]",
    "sortBy: [{\"column\": column or aggregate name, \"order\": \"asc\"|\"desc\"}]",
    `limit: an integer from 1 to ${maxRows}`,
    "select: [columns or aggregate names]",
    "Reply with the JSON object only.",
    "",
    "Table:",
    description
  ].join("\n");
}

type Attempt<T> = { readonly ok: true; readonly result: T; readonly summary: string } | { readonly ok: false; readonly refusal: JsonPlanRefusal };

async function converse<T>(config: {
  readonly common: ReturnType<typeof readCommon>;
  readonly question: string;
  readonly signal: AbortSignal | undefined;
  readonly instructions: string;
  readonly plan: (reply: string) => Attempt<T>;
  readonly answerInstructions: string;
}): Promise<{ result: T; answer: string | undefined; attempts: number; usage: ModelUsage | undefined }> {
  const { common, signal, question } = config;
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError("signal must be an AbortSignal");
  const usage = new Map<string, number>();
  const call = async (instructions: string, messages: Message[], attempts: number): Promise<string> => {
    if (isAborted(signal)) throw abortedError(attempts);
    const agent: AgentSpec = { id: "omega-json-question-answerer", name: "JSON question answerer", model: common.modelId, instructions };
    const request: ModelRequest = { agent, messages: [{ role: "system", content: instructions }, ...messages], tools: [], modalities: ["text"], ...(signal === undefined ? {} : { signal }) };
    let response: unknown;
    try {
      const work: Promise<unknown> = Promise.resolve(Reflect.apply(common.generate as (...args: unknown[]) => unknown, common.provider, [request]));
      response = await promiseWithAbort(work, signal, () => new Error("aborted"));
    } catch (error) {
      if (isAborted(signal)) throw abortedError(attempts);
      throw error;
    }
    if (isAborted(signal)) throw abortedError(attempts);
    addUsage(usage, response);
    return replyText(response);
  };
  if (isAborted(signal)) throw abortedError(0);
  const messages: Message[] = [{ role: "user", content: `Question: ${question}` }];
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const reply = await call(config.instructions, messages, attempts - 1);
    const attempt = config.plan(reply);
    if (attempt.ok) {
      let answer: string | undefined;
      if (common.answer) {
        answer = (await call(config.answerInstructions, [{ role: "user", content: `Question: ${question}\n\n${attempt.summary}` }], attempts)).trim();
      }
      return { result: attempt.result, answer, attempts, usage: usage.size > 0 ? Object.fromEntries(usage) as ModelUsage : undefined };
    }
    if (attempts >= common.maxAttempts) {
      if (common.maxAttempts === 1) throw new JsonQueryError("invalid_plan", `the model's plan was refused (${attempt.refusal})`, { attempts, refusal: attempt.refusal });
      throw new JsonQueryError("attempts_exhausted", `no plan ran in ${attempts} attempts`, { attempts, refusal: attempt.refusal });
    }
    messages.push(
      { role: "assistant", content: reply.length > JSON_QUERY_LIMITS.maxReplyChars ? "(reply too long)" : reply },
      { role: "user", content: `That plan was refused before it ran. refusal: ${attempt.refusal}. Reply with one corrected plan as JSON only.` }
    );
  }
}

// Reads the model's reply as one JSON object, or says why not.
function readPlanObject(reply: string): { ok: true; value: { [key: string]: JsonValue } } | { ok: false; refusal: JsonPlanRefusal } {
  if (reply.length > JSON_QUERY_LIMITS.maxReplyChars) return { ok: false, refusal: "too_long" };
  const extracted = extractJsonFromReply(reply);
  if (!extracted.ok || extracted.value === null || typeof extracted.value !== "object" || Array.isArray(extracted.value)) return { ok: false, refusal: "not_json" };
  return { ok: true, value: extracted.value as { [key: string]: JsonValue } };
}

function refusalOf(error: unknown): JsonPlanRefusal {
  if (error instanceof JsonQueryError && error.code === "invalid_plan" && error.refusal !== undefined) return error.refusal;
  throw error;
}

function shown(items: readonly JsonValue[]): { text: string; omitted: boolean } {
  let count = items.length;
  while (count > 1 && JSON.stringify(items.slice(0, count)).length > ANSWER_CHARS) count = Math.floor(count / 2);
  const text = JSON.stringify(items.slice(0, count));
  // One item over the cap is cut, not dropped, so the model is not shown an empty result.
  if (text.length > ANSWER_CHARS) return { text: cut(text, ANSWER_CHARS), omitted: true };
  return { text, omitted: count < items.length };
}

/**
 * Builds a chain that answers questions about one JSON value, like LlamaIndex's `JSONQueryEngine`. Each `ask` makes
 * one model call that writes a JSONPath from the value's shape (the `schema` you pass, or keys and types derived from
 * the value, with no values), runs it with {@link queryJsonPath}, and, unless `answer` is false, makes one more call that
 * answers from the matches (at most 20,000 characters of them).
 *
 * - The path is data in a small JSONPath subset and nothing in it is run as code. A refused path uses one of
 *   `maxAttempts`; the next prompt carries the model's reply and `refusal: <code>` only.
 * - Failures are {@link JsonQueryError}s and carry no question, path or value. Model provider errors other than
 *   cancellation propagate as they are.
 * - The value is checked at creation against {@link JSON_QUERY_LIMITS}; it is not copied, so do not change it while questions run.
 *
 * @example
 * ```ts
 * const qa = createJsonQuestionAnswerer({ value: { cities: [{ name: "Tokyo" }] }, model });
 * const { path, matches, answer } = await qa.ask("Which city is listed first?");
 * ```
 */
export function createJsonQuestionAnswerer(options: JsonQuestionAnswererOptions): JsonQuestionAnswerer {
  const common = readCommon(options, "createJsonQuestionAnswerer");
  const value = checkJson(own(options, "value"), "value");
  const schema = own(options, "schema");
  const maxMatches = bounded(own(options, "maxMatches"), "maxMatches", 50, 1, 1_000);
  const shape = schema === undefined ? cut(JSON.stringify(shapeOf(value, 0)), SHAPE_CHARS) : JSON.stringify(checkJson(schema, "schema"));
  const instructions = jsonPrompt(shape, maxMatches);
  return {
    async ask(question, callOptions) {
      if (typeof question !== "string" || question.trim() === "") throw new TypeError("question must be a non-empty string");
      const signal = own(callOptions, "signal") as AbortSignal | undefined;
      const run = await converse<{ path: string; matches: JsonValue[]; truncated: boolean }>({
        common, question, signal, instructions,
        answerInstructions: "Answer the user's question from the JSONPath result only. If nothing matched, say that nothing matched. Do not invent values that are not in the result.",
        plan: (reply) => {
          const read = readPlanObject(reply);
          if (!read.ok) return read;
          const keys = Object.keys(read.value);
          if (keys.some((key) => key !== "path")) return { ok: false, refusal: "unknown_field" };
          const path = own(read.value, "path");
          if (typeof path !== "string") return { ok: false, refusal: keys.length === 0 ? "not_json" : "bad_type" };
          try {
            const found = queryJsonPath(value, path, { maxMatches });
            const display = shown(found.matches);
            return { ok: true, result: { path, matches: found.matches, truncated: found.truncated }, summary: `JSONPath: ${path}\nMatches: ${display.text}${display.omitted || found.truncated ? "\n(More matches exist that are not shown.)" : ""}` };
          } catch (error) {
            return { ok: false, refusal: refusalOf(error) };
          }
        }
      });
      return {
        path: run.result.path, matches: run.result.matches, truncated: run.result.truncated, attempts: run.attempts,
        ...(run.answer === undefined ? {} : { answer: run.answer }),
        ...(run.usage === undefined ? {} : { usage: run.usage })
      };
    }
  };
}

/**
 * Builds a chain that answers questions about rows, like LlamaIndex's `PandasQueryEngine` without running any code. Each
 * `ask` makes one model call that writes a {@link TablePlan} (a filter, grouping, aggregates, a sort, a limit and the
 * columns to return, as JSON) from the columns, their types, `columnDescriptions` and `sampleRows` sample rows, runs it
 * with {@link runTablePlan}, keeps at most `maxRows` rows, and, unless `answer` is false, makes one more call that answers
 * from the rows (at most 20,000 characters of them).
 *
 * - Sample rows are your data shown to the model; set `sampleRows: 0` to keep them out.
 * - A refused plan uses one of `maxAttempts`; the next prompt carries the model's reply and `refusal: <code>` only.
 * - Failures are {@link JsonQueryError}s and carry no question, plan or value. Model provider errors other than
 *   cancellation propagate as they are.
 * - The rows are checked at creation against {@link JSON_QUERY_LIMITS}; they are not copied, so do not change them while questions run.
 *
 * @example
 * ```ts
 * const qa = createTableQuestionAnswerer({ rows: [{ city: "Tokyo", people: 37 }], model });
 * const { plan, rows, answer } = await qa.ask("Which city has the most people?");
 * ```
 */
export function createTableQuestionAnswerer(options: TableQuestionAnswererOptions): TableQuestionAnswerer {
  const common = readCommon(options, "createTableQuestionAnswerer");
  const table = checkTable(own(options, "rows"));
  const sampleRows = bounded(own(options, "sampleRows"), "sampleRows", 3, 0, 10);
  const maxRows = bounded(own(options, "maxRows"), "maxRows", 50, 1, 1_000);
  const described = own(options, "columnDescriptions");
  const descriptions = new Map<string, string>();
  if (described !== undefined) {
    if (described === null || typeof described !== "object" || Array.isArray(described)) throw new TypeError("columnDescriptions must be an object");
    const keys = Object.keys(described);
    if (keys.length > JSON_QUERY_LIMITS.maxColumns) throw new JsonQueryError("too_large", `columnDescriptions holds more than ${JSON_QUERY_LIMITS.maxColumns} entries`, { attempts: 0 });
    for (const key of keys) {
      const text = own(described, key);
      if (typeof text !== "string" || text.length > 500) throw new TypeError("columnDescriptions must hold strings of at most 500 characters");
      descriptions.set(key, text);
    }
  }
  const lines = table.columns.map((name) => `- ${JSON.stringify(name)} (${table.types.get(name)})${descriptions.has(name) ? `: ${descriptions.get(name)}` : ""}`);
  const samples = table.rows.slice(0, sampleRows).map((row) => JSON.stringify(table.columns.map((name) => {
    const value = cell(row, name) ?? null;
    return typeof value === "string" ? cut(value, SAMPLE_CELL_CHARS) : typeof value === "object" && value !== null ? cut(JSON.stringify(value), SAMPLE_CELL_CHARS) : value;
  })));
  const description = [`Columns: ${table.rows.length} rows`, ...lines, ...(samples.length > 0 ? ["Sample rows (cells in column order):", ...samples] : [])].join("\n");
  const instructions = tablePrompt(description, maxRows);
  return {
    async ask(question, callOptions) {
      if (typeof question !== "string" || question.trim() === "") throw new TypeError("question must be a non-empty string");
      const signal = own(callOptions, "signal") as AbortSignal | undefined;
      const run = await converse<{ plan: TablePlan; columns: string[]; rows: JsonValue[][]; truncated: boolean }>({
        common, question, signal, instructions,
        answerInstructions: "Answer the user's question from the table result only. If the result has no rows, say that nothing matched. Do not invent values that are not in the result.",
        plan: (reply) => {
          const read = readPlanObject(reply);
          if (!read.ok) return read;
          try {
            const ran = execute(table, read.value, maxRows);
            const truncated = ran.rows.length > maxRows;
            const kept = truncated ? ran.rows.slice(0, maxRows) : ran.rows;
            const display = shown(kept as JsonValue[]);
            return {
              ok: true, result: { plan: read.value as TablePlan, columns: ran.columns, rows: kept, truncated },
              summary: `Plan: ${JSON.stringify(read.value)}\nColumns: ${JSON.stringify(ran.columns)}\nRows: ${display.text}${display.omitted || truncated ? "\n(More rows exist that are not shown.)" : ""}`
            };
          } catch (error) {
            return { ok: false, refusal: refusalOf(error) };
          }
        }
      });
      return {
        plan: run.result.plan, columns: run.result.columns, rows: run.result.rows, truncated: run.result.truncated, attempts: run.attempts,
        ...(run.answer === undefined ? {} : { answer: run.answer }),
        ...(run.usage === undefined ? {} : { usage: run.usage })
      };
    }
  };
}
import { textStart } from "./society-text-cut.js";
