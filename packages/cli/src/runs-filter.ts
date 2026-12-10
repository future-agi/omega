import { regExpExec, regExpTest, splitLiteral } from "./own-fields.js";

/**
 * The `--filter` grammar of `omega runs list`: a small subset of LangSmith's run filter language, parsed by hand and
 * evaluated on the client over the Studio run list. Nothing here builds a regular expression from the expression's own
 * text; every function and field name is looked up in a fixed map, never as a property of the typed word.
 *
 *   expr  := call            call := name "(" args ")"
 *   and(e, e, …) or(e, e, …)       two or more expressions
 *   not(e)                         one expression
 *   eq neq gt gte lt lte (field, value)
 *   in(field, [value, …])    has(field)    search("text")
 *
 * Fields: status, entry (entryId), workflow (workflowId), thread (threadId), trace (traceId), created (createdAt),
 * updated (updatedAt) and latency (a run's wall time, `wallMs` from its totals, which only a run that has ended has).
 * Positions in errors count characters: a non-BMP character, two UTF-16 code units, is one.
 */
export const FILTER_MAX_LENGTH = 2000, FILTER_MAX_DEPTH = 64, FILTER_MAX_LIST = 64;

export type FilterField = "status" | "entry" | "workflow" | "thread" | "trace" | "created" | "updated" | "latency";
export type CompareOp = "eq" | "neq" | "gt" | "gte" | "lt" | "lte";
export type FilterNode =
  | { readonly type: "and" | "or"; readonly args: readonly FilterNode[] }
  | { readonly type: "not"; readonly arg: FilterNode }
  | { readonly type: "cmp"; readonly op: CompareOp; readonly field: FilterField; readonly value: string | number }
  | { readonly type: "in"; readonly field: FilterField; readonly values: readonly (string | number)[] }
  | { readonly type: "has"; readonly field: FilterField }
  | { readonly type: "search"; readonly text: string };

/** What the evaluator reads of one run: the list row's fields, and `latencyMs` when the run's totals were read (else null). */
export interface FilterRow {
  readonly id: string; readonly status: string; readonly entryId: string | null; readonly workflowId: string; readonly threadId: string | null;
  readonly traceId: string; readonly createdAt: string; readonly updatedAt: string; readonly latencyMs: number | null;
}

/** A refused expression; `position` is the 1-based character the problem starts at. */
export class FilterError extends Error {
  constructor(message: string, readonly position: number) { super(message); }
}

type FieldKind = "text" | "time" | "duration";
const FIELDS: ReadonlyMap<string, { readonly field: FilterField; readonly kind: FieldKind }> = new Map([
  ["status", { field: "status", kind: "text" }], ["entry", { field: "entry", kind: "text" }], ["workflow", { field: "workflow", kind: "text" }],
  ["thread", { field: "thread", kind: "text" }], ["trace", { field: "trace", kind: "text" }],
  ["created", { field: "created", kind: "time" }], ["updated", { field: "updated", kind: "time" }], ["latency", { field: "latency", kind: "duration" }]
] as const);
const COMPARES: ReadonlyMap<string, CompareOp> = new Map([["eq", "eq"], ["neq", "neq"], ["gt", "gt"], ["gte", "gte"], ["lt", "lt"], ["lte", "lte"]] as const);
const ORDERED = new Set<CompareOp>(["gt", "gte", "lt", "lte"]);
/** The statuses Studio reports; `error` is LangSmith's word for failed, and `waiting_for_input` the CLI's word for waiting. */
const STATUS_WORDS: ReadonlyMap<string, string> = new Map([
  ["queued", "queued"], ["running", "running"], ["paused", "paused"], ["waiting", "waiting"], ["waiting_for_input", "waiting"], ["interrupted", "interrupted"],
  ["succeeded", "succeeded"], ["failed", "failed"], ["refused", "refused"], ["error", "failed"], ["cancelled", "cancelled"]
]);
const DURATION_UNITS: ReadonlyMap<string, number> = new Map([["ms", 1], ["s", 1000], ["m", 60_000], ["h", 3_600_000]]);
const ISO = /^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?(?![\s\S])/;

/** Milliseconds of "500ms", "5s", "2m" or "1h"; undefined for anything else. */
function durationMs(text: string): number | undefined {
  const parts = regExpExec(/^(\d{1,9})(ms|s|m|h)(?![\s\S])/, text);
  const factor = parts === null ? undefined : DURATION_UNITS.get(parts[2] ?? "");
  return parts === null || factor === undefined ? undefined : Number(parts[1]) * factor;
}
/** The instant of an ISO date (UTC midnight) or timestamp with a timezone; undefined when it is not a real calendar date. */
function isoMs(text: string): number | undefined {
  if (!regExpTest(ISO, text)) return undefined;
  const time = Date.parse(text), date = splitLiteral(text, "T")[0] ?? "";
  const day = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(time) && Number.isFinite(day.getTime()) && splitLiteral(day.toISOString(), "T")[0] === date ? time : undefined;
}

class Parser {
  private at = 0;
  constructor(private readonly source: string) {}

  parse(): FilterNode {
    // A character is one or two UTF-16 code units, so more than twice the limit in units is over it without counting.
    if (this.source.length > FILTER_MAX_LENGTH && (this.source.length > 2 * FILTER_MAX_LENGTH || this.characters(this.source.length) > FILTER_MAX_LENGTH)) {
      this.refuse(`the expression is longer than ${FILTER_MAX_LENGTH} characters`, FILTER_MAX_LENGTH + 1);
    }
    const node = this.expression(1);
    this.space();
    if (this.at < this.source.length) this.fail("unexpected text after the expression");
    return node;
  }

  /** Refuses at the code unit `index`, named as its 1-based character position. */
  private fail(message: string, index = this.at): never {
    return this.refuse(message, this.characters(index) + 1);
  }
  private refuse(message: string, position: number): never {
    throw new FilterError(`${message} at position ${position}`, position);
  }
  /** The characters in the first `units` UTF-16 code units: a surrogate pair (a non-BMP character such as an emoji) is one. */
  private characters(units: number): number {
    let count = 0;
    for (let unit = 0; unit < units && unit < this.source.length; unit++) {
      const code = this.source.charCodeAt(unit), next = unit + 1 < units && unit + 1 < this.source.length ? this.source.charCodeAt(unit + 1) : 0;
      if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) unit += 1;
      count += 1;
    }
    return count;
  }
  private space(): void {
    while (this.at < this.source.length && " \t\r\n".includes(this.source.charAt(this.at))) this.at += 1;
  }
  private peek(): string { return this.at < this.source.length ? this.source.charAt(this.at) : ""; }
  private expect(char: string): void {
    this.space();
    if (this.peek() !== char) this.fail(`expected "${char}"`);
    this.at += 1;
  }
  private word(): { text: string; start: number } {
    this.space();
    const start = this.at;
    while (this.at < this.source.length && this.isWordChar(this.source.charAt(this.at))) this.at += 1;
    return { text: this.source.slice(start, this.at), start };
  }
  private isWordChar(char: string): boolean {
    return (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || (char >= "0" && char <= "9") || char === "_";
  }

  private expression(depth: number): FilterNode {
    this.space();
    const { text: name, start } = this.word();
    if (name.length === 0) this.fail("expected a function such as and(…), or(…), not(…), eq(…), has(…) or search(…)", start);
    if (depth > FILTER_MAX_DEPTH) this.fail(`the expression is nested deeper than ${FILTER_MAX_DEPTH} levels`, start);
    this.space();
    if (this.peek() !== "(") this.fail("expected \"(\"");
    this.at += 1;
    const compare = COMPARES.get(name);
    let node: FilterNode;
    if (name === "and" || name === "or") {
      const args: FilterNode[] = [this.expression(depth + 1)];
      for (this.space(); this.peek() === ","; this.space()) { this.at += 1; args.push(this.expression(depth + 1)); }
      if (args.length < 2) this.fail(`${name} needs at least 2 expressions`, start);
      node = { type: name, args };
    } else if (name === "not") node = { type: "not", arg: this.expression(depth + 1) };
    else if (compare !== undefined) node = this.compare(name, compare, start);
    else if (name === "in") node = this.membership();
    else if (name === "has") node = { type: "has", field: this.field().field };
    else if (name === "search") {
      this.space();
      const textAt = this.at, text = this.string();
      if (text.length === 0) this.fail("search needs some text, not an empty string", textAt);
      node = { type: "search", text: text.toLowerCase() };
    } else return this.fail("unknown function; use and, or, not, eq, neq, gt, gte, lt, lte, in, has or search", start);
    this.expect(")");
    return node;
  }

  private field(): { field: FilterField; kind: FieldKind } {
    const { text, start } = this.word();
    const known = FIELDS.get(text);
    if (known === undefined) this.fail("unknown field; use status, entry, workflow, thread, trace, created, updated or latency", start);
    return known;
  }

  private compare(name: string, op: CompareOp, start: number): FilterNode {
    const { field, kind } = this.field();
    if (ORDERED.has(op) && kind === "text") this.fail(`${name} works on created, updated and latency, not ${field}`, start);
    this.expect(",");
    return { type: "cmp", op, field, value: this.value(field, kind) };
  }

  private membership(): FilterNode {
    const { field, kind } = this.field();
    this.expect(",");
    this.space();
    if (this.peek() !== "[") this.fail("expected \"[\" and a list of values");
    this.at += 1;
    this.space();
    const listAt = this.at;
    if (this.peek() === "]") this.fail("in needs at least one value", listAt);
    const values: (string | number)[] = [this.value(field, kind)];
    for (this.space(); this.peek() === ","; this.space()) {
      this.at += 1;
      if (values.length >= FILTER_MAX_LIST) this.fail(`in takes at most ${FILTER_MAX_LIST} values`, this.at - 1);
      values.push(this.value(field, kind));
    }
    this.expect("]");
    return { type: "in", field, values };
  }

  /** A double-quoted string; `\"` and `\\` are its only escapes. */
  private string(): string {
    this.space();
    const start = this.at;
    if (this.peek() !== "\"") this.fail("expected a double-quoted string");
    this.at += 1;
    let text = "";
    for (;;) {
      if (this.at >= this.source.length) this.fail("unterminated string", start);
      const char = this.source.charAt(this.at);
      if (char === "\"") { this.at += 1; break; }
      if (char === "\\") {
        const next = this.at + 1 < this.source.length ? this.source.charAt(this.at + 1) : "";
        if (next !== "\"" && next !== "\\") this.fail("the only escapes are \\\" and \\\\", this.at);
        text += next; this.at += 2;
      } else {
        if (char.charCodeAt(0) < 0x20) this.fail("a string holds no control character", this.at);
        text += char; this.at += 1;
      }
    }
    return text;
  }

  /**
   * One value, typed for its field: a string for status, entry, workflow, thread and trace; an instant for created and
   * updated; milliseconds for latency. Every value is a double-quoted string: a bare number is refused, for latency too,
   * so a unitless 5 never quietly means 5 milliseconds to one reader and 5 seconds to another.
   */
  private value(field: FilterField, kind: FieldKind): string | number {
    this.space();
    const start = this.at, char = this.peek();
    if (char === "") this.fail("expected a value");
    if (char >= "0" && char <= "9") {
      if (kind === "duration") this.fail("latency needs a unit: write a duration such as \"5s\" or \"500ms\"", start);
      this.fail(`${field} needs a string value in double quotes, not a number`, start);
    }
    if (char !== "\"") this.fail(char === ")" || char === "," || char === "]" ? "expected a value" : "expected a double-quoted string value", start);
    const text = this.string();
    if (kind === "text") {
      if (field !== "status") return text;
      const status = STATUS_WORDS.get(text);
      if (status === undefined) this.fail("status must be queued, running, paused, waiting, interrupted, succeeded, failed, cancelled or error (an alias of failed)", start);
      return status;
    }
    if (kind === "duration") {
      const ms = durationMs(text);
      if (ms === undefined) this.fail("latency needs a duration such as \"500ms\", \"5s\", \"2m\" or \"1h\" (up to 9 digits and a unit)", start);
      return ms;
    }
    const time = isoMs(text);
    if (time === undefined) {
      this.fail(regExpTest(ISO, text) ? "that is not a valid calendar date" : `${field} needs an ISO date or a timestamp with a timezone, such as "2026-03-10T12:00:00Z"`, start);
    }
    return time;
  }
}

/** Parses an expression; throws {@link FilterError} (with the position) when it is not in the grammar. */
export function parseFilter(source: string): FilterNode {
  return new Parser(source).parse();
}

function valueOf(field: FilterField, row: FilterRow): string | number | null {
  switch (field) {
    case "status": return row.status;
    case "entry": return row.entryId;
    case "workflow": return row.workflowId;
    case "thread": return row.threadId;
    case "trace": return row.traceId.length === 0 ? null : row.traceId;
    case "created": { const time = Date.parse(row.createdAt); return Number.isFinite(time) ? time : null; }
    case "updated": { const time = Date.parse(row.updatedAt); return Number.isFinite(time) ? time : null; }
    case "latency": return row.latencyMs;
  }
}

/**
 * Whether the row passes. A null field (no thread, no entry, no trace yet, no latency) never equals, orders against or
 * belongs to anything; it passes `neq` only, and fails `has`.
 */
export function evaluateFilter(node: FilterNode, row: FilterRow): boolean {
  switch (node.type) {
    case "and": return node.args.every((arg) => evaluateFilter(arg, row));
    case "or": return node.args.some((arg) => evaluateFilter(arg, row));
    case "not": return !evaluateFilter(node.arg, row);
    case "has": return valueOf(node.field, row) !== null;
    case "in": { const actual = valueOf(node.field, row); return actual !== null && node.values.includes(actual); }
    case "search": return [row.id, row.entryId, row.workflowId].some((text) => text !== null && text.toLowerCase().includes(node.text));
    case "cmp": {
      const actual = valueOf(node.field, row);
      if (actual === null) return node.op === "neq";
      switch (node.op) {
        case "eq": return actual === node.value;
        case "neq": return actual !== node.value;
        // Ordered operators are parsed only on created, updated and latency: both sides are numbers.
        case "gt": return typeof actual === "number" && typeof node.value === "number" && actual > node.value;
        case "gte": return typeof actual === "number" && typeof node.value === "number" && actual >= node.value;
        case "lt": return typeof actual === "number" && typeof node.value === "number" && actual < node.value;
        case "lte": return typeof actual === "number" && typeof node.value === "number" && actual <= node.value;
      }
    }
  }
}

/** Whether any term reads latency, which only a run's own read supplies. */
export function filterUsesLatency(node: FilterNode): boolean {
  switch (node.type) {
    case "and": case "or": return node.args.some(filterUsesLatency);
    case "not": return filterUsesLatency(node.arg);
    case "cmp": case "in": case "has": return node.field === "latency";
    case "search": return false;
  }
}

/**
 * The status the server can filter on without changing the answer: the value of an `eq(status, …)` that is the whole
 * expression or a direct argument of a top-level `and`. Under `or`, `not` or `neq` the list would drop runs the expression keeps.
 */
export function filterServerStatus(node: FilterNode): string | undefined {
  const top = node.type === "and" ? node.args : [node];
  for (const term of top) if (term.type === "cmp" && term.op === "eq" && term.field === "status") return String(term.value);
  return undefined;
}

/** The numbers a latency term compares against, so every outcome the expression can have over a latency is sampled. */
function latencyConstants(node: FilterNode, into: Set<number>): void {
  switch (node.type) {
    case "and": case "or": node.args.forEach((arg) => latencyConstants(arg, into)); return;
    case "not": latencyConstants(node.arg, into); return;
    case "cmp": if (node.field === "latency" && typeof node.value === "number") into.add(node.value); return;
    case "in": if (node.field === "latency") node.values.forEach((value) => { if (typeof value === "number") into.add(value); }); return;
    case "has": case "search": return;
  }
}

/** Three-valued (Kleene) evaluation with latency unknown: every latency term is undefined, and and, or and not carry it. */
function evaluateWithoutLatency(node: FilterNode, row: FilterRow): boolean | undefined {
  switch (node.type) {
    case "and": case "or": {
      // and: any false decides it; or: any true decides it. Otherwise an unknown argument leaves it unknown.
      const decides = node.type === "or";
      let unknown = false;
      for (const arg of node.args) {
        const value = evaluateWithoutLatency(arg, row);
        if (value === decides) return decides;
        if (value === undefined) unknown = true;
      }
      return unknown ? undefined : !decides;
    }
    case "not": { const value = evaluateWithoutLatency(node.arg, row); return value === undefined ? undefined : !value; }
    case "cmp": case "in": case "has": return node.field === "latency" ? undefined : evaluateFilter(node, row);
    case "search": return evaluateFilter(node, row);
  }
}

/**
 * The answer for a run judged from its list row alone, with its latency unknown: true or false when no latency could change
 * it (so its latency is never read), undefined when it depends on latency. Three-valued logic decides first. It leaves a
 * term such as or(has(latency), not(has(latency))) unknown although every latency gives the same answer, so an unknown
 * result is then tried at no latency, 0, a huge value and each latency constant with its neighbours. Latency enters only
 * through comparisons with fixed integers, so those samples cover every distinct outcome.
 */
export function filterOutcome(node: FilterNode, row: FilterRow): boolean | undefined {
  const known = evaluateWithoutLatency(node, row);
  if (known !== undefined) return known;
  const constants = new Set<number>();
  latencyConstants(node, constants);
  const samples = new Set<number | null>([null, 0, Number.MAX_SAFE_INTEGER]);
  for (const value of constants) { samples.add(value - 1); samples.add(value); samples.add(value + 1); }
  let passes = false, fails = false;
  for (const latencyMs of samples) {
    if (evaluateFilter(node, { ...row, latencyMs })) passes = true; else fails = true;
  }
  return passes && fails ? undefined : passes;
}
