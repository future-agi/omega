import { regExpExec, regExpTest, splitLiteral } from "./own-fields.js";

/**
 * The `omega runs search --server …` query language: a small, hand-written, bounded grammar.
 *
 *   query  := item*                       items are joined by spaces, meaning AND
 *   item   := "-"? ( term | group )       a leading "-" negates the term or the group
 *   group  := "(" alt ( "OR" alt )* ")"   OR exists only inside parentheses
 *   alt    := item+
 *
 * No eval, and no regular expression is ever built from the query: entry, tool and model patterns are matched by
 * `globMatch`, a literal two-pointer matcher. Every error names the 1-based column it starts at.
 */
export const QUERY_MAX_LENGTH = 2000, QUERY_MAX_TERMS = 50, QUERY_MAX_DEPTH = 8, QUERY_MAX_VALUE = 512;

export const QUERY_FIELDS = ["status", "entry", "since", "until", "cost", "tokens", "duration", "tool", "model", "feedback", "score", "error", "thread"] as const;
const NUMERIC = ["cost", "tokens", "duration"] as const;
export const QUERY_STATUSES = ["queued", "running", "paused", "waiting", "interrupted", "succeeded", "failed", "refused", "cancelled"] as const;
export type QueryOp = ">" | "<" | ">=" | "<=";

export type QueryTerm =
  | { readonly kind: "status"; readonly value: string }
  | { readonly kind: "entry" | "tool" | "model"; readonly pattern: string }
  | { readonly kind: "thread"; readonly value: string }
  | { readonly kind: "since" | "until"; readonly ms: number }
  | { readonly kind: "cost" | "tokens" | "duration"; readonly op: QueryOp; readonly value: number }
  | { readonly kind: "feedback"; readonly key: string; readonly value?: string }
  | { readonly kind: "score"; readonly key: string; readonly op: QueryOp; readonly value: number }
  | { readonly kind: "error"; readonly text: string };

export type QueryNode =
  | { readonly type: "term"; readonly negated: boolean; readonly term: QueryTerm; readonly column: number; readonly source: string }
  | { readonly type: "group"; readonly negated: boolean; readonly alternatives: readonly (readonly QueryNode[])[]; readonly column: number; readonly source: string };

export interface ParsedQuery { readonly source: string; readonly nodes: readonly QueryNode[]; readonly termCount: number }

/** A parse failure: `message` already carries the column (and a suggestion when one exists). */
export class QueryError extends Error {
  constructor(what: string, readonly column: number, hint = "") { super(`${what} at column ${column}${hint}`); }
}

function levenshtein(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current.push(Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    previous = current;
  }
  return previous[b.length]!;
}
/** The closest known field within two edits, or undefined. */
function suggest(word: string): string | undefined {
  let best: string | undefined, distance = 3;
  for (const field of QUERY_FIELDS) {
    const d = levenshtein(word.toLowerCase(), field);
    if (d < distance) { distance = d; best = field; }
  }
  return best;
}

const isSpace = (ch: string | undefined): boolean => ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
const isLetter = (ch: string | undefined): boolean => ch !== undefined && ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_");
const NUMBER = /^\d{1,15}(?:\.\d{1,12})?(?![\s\S])/;
const SIGNED_NUMBER = /^-?\d{1,15}(?:\.\d{1,12})?(?![\s\S])/;
const FEEDBACK_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(?![\s\S])/;
const DURATION = /^(\d{1,12}(?:\.\d{1,6})?)(ms|s|m|h|d|w)(?![\s\S])/;
const ISO = /^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?(?![\s\S])/;
const UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** `5s`, `500ms`, `2m`, `1h`, `3d`, `1w` as milliseconds; undefined for anything else. */
export function parseDuration(text: string): number | undefined {
  const parts = regExpExec(DURATION, text);
  const unit = parts?.[2] === undefined ? undefined : UNIT_MS[parts[2]];
  const amount = Number(parts?.[1]);
  return unit === undefined || !Number.isFinite(amount) ? undefined : amount * unit;
}

function isoTime(text: string): number | undefined {
  if (!regExpTest(ISO, text)) return undefined;
  const date = splitLiteral(text, "T")[0] ?? "";
  const day = new Date(`${date}T00:00:00.000Z`), time = Date.parse(text);
  if (!Number.isFinite(time) || !Number.isFinite(day.getTime()) || splitLiteral(day.toISOString(), "T")[0] !== date) return undefined;
  return time;
}

/** Glob match on `*` (any run, including empty) and `?` (one character); everything else is literal. No regex. */
export function globMatch(pattern: string, text: string): boolean {
  let p = 0, t = 0, star = -1, mark = 0;
  while (t < text.length) {
    const ch = pattern[p];
    if (p < pattern.length && ch === "*") { star = p++; mark = t; }
    else if (p < pattern.length && (ch === "?" || ch === text[t])) { p++; t++; }
    else if (star >= 0) { p = star + 1; t = ++mark; }
    else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/**
 * Parse `source`. `now` (epoch ms) resolves relative `since:`/`until:` values; it is injected so parsing reads no clock.
 * Throws QueryError.
 */
export function parseQuery(source: string, now: number): ParsedQuery {
  if (source.length > QUERY_MAX_LENGTH) throw new QueryError(`Query is longer than ${QUERY_MAX_LENGTH} characters`, QUERY_MAX_LENGTH + 1);
  let i = 0, terms = 0;
  const col = (index: number): number => index + 1;
  const skip = (): void => { while (i < source.length && isSpace(source[i])) i++; };
  const wordAhead = (word: string): boolean => {
    if (source.startsWith(word, i)) {
      const after = source[i + word.length];
      return after === undefined || isSpace(after) || after === "(" || after === ")";
    }
    return false;
  };

  function quoted(): string {
    const start = i;
    i++; // opening quote
    let out = "";
    for (;;) {
      const ch = source[i];
      if (ch === undefined) throw new QueryError("Unterminated quote", col(start));
      if (ch === "\\" && (source[i + 1] === "\"" || source[i + 1] === "\\")) { out += source[i + 1]; i += 2; continue; }
      i++;
      if (ch === "\"") break;
      out += ch;
      if (out.length > QUERY_MAX_VALUE) throw new QueryError(`Quoted text is longer than ${QUERY_MAX_VALUE} characters`, col(start));
    }
    return out;
  }
  function value(what: string): { text: string; column: number } {
    const start = i;
    if (source[i] === "\"") { const text = quoted(); if (!text) throw new QueryError(`${what} needs a value`, col(start)); return { text, column: col(start) }; }
    while (i < source.length && !isSpace(source[i]) && source[i] !== ")" && source[i] !== "\"" && source[i] !== "(") i++;
    if (source[i] === "\"" || source[i] === "(") throw new QueryError(`Unexpected '${source[i]}' inside a value; quote the value to include it`, col(i));
    const text = source.slice(start, i);
    if (!text) throw new QueryError(`${what} needs a value`, col(start));
    if (text.length > QUERY_MAX_VALUE) throw new QueryError(`${what} value is longer than ${QUERY_MAX_VALUE} characters`, col(start));
    return { text, column: col(start) };
  }
  function operator(field: string): QueryOp {
    const two = source.slice(i, i + 2);
    if (two === ">=" || two === "<=") { i += 2; return two; }
    const one = source[i];
    if (one === ">" || one === "<") { i++; return one; }
    throw new QueryError(`${field} needs a comparison such as ${field === "duration" ? "duration>5s" : field === "score" ? "score(key)>=0.8" : `${field}>10`}`, col(i));
  }
  function number(text: string, column: number, what: string, signed = false): number {
    if (!regExpTest(signed ? SIGNED_NUMBER : NUMBER, text)) throw new QueryError(`${what} needs a number, not '${text}'`, column);
    return Number(text);
  }
  function countTerm(column: number): void {
    terms++;
    if (terms > QUERY_MAX_TERMS) throw new QueryError(`Query has more than ${QUERY_MAX_TERMS} terms`, column);
  }

  function term(negated: boolean, column: number, start: number): QueryNode {
    if (source[i] === "\"") {
      const text = quoted();
      if (!text) throw new QueryError("Empty quoted text", column);
      countTerm(column);
      return { type: "term", negated, term: { kind: "error", text }, column, source: source.slice(start, i) };
    }
    const fieldStart = i;
    while (isLetter(source[i])) i++;
    const word = source.slice(fieldStart, i);
    if (!word) throw new QueryError(`Unexpected '${source[i] ?? ""}'`, col(i));
    const field = QUERY_FIELDS.find((name) => name === word);
    if (field === undefined) {
      const near = suggest(word);
      throw new QueryError(`Unknown field '${word}'`, col(fieldStart), near === undefined ? `; fields are ${QUERY_FIELDS.join(", ")}` : `; did you mean '${near}'?`);
    }
    countTerm(column);
    const done = (value: QueryTerm): QueryNode => ({ type: "term", negated, term: value, column, source: source.slice(start, i) });
    if (field === "score") {
      if (source[i] !== "(") throw new QueryError("score needs a key: score(key)>=0.8", col(i));
      const keyStart = i + 1;
      const close = source.indexOf(")", keyStart);
      if (close < 0) throw new QueryError("Missing ')' after the score key", col(i));
      const key = source.slice(keyStart, close);
      if (!regExpTest(FEEDBACK_KEY, key)) throw new QueryError("score needs a feedback key of letters, digits and . _ : -", col(keyStart));
      i = close + 1;
      const op = operator("score");
      const number_ = value("score");
      return done({ kind: "score", key, op, value: number(number_.text, number_.column, "score", true) });
    }
    if ((NUMERIC as readonly string[]).includes(field)) {
      const op = operator(field);
      const raw = value(field);
      if (field === "duration") {
        const ms = parseDuration(raw.text);
        if (ms === undefined) throw new QueryError(`duration needs a number with a unit (ms, s, m, h, d, w) such as 5s, not '${raw.text}'`, raw.column);
        return done({ kind: "duration", op, value: ms });
      }
      if (field === "cost") return done({ kind: "cost", op, value: number(raw.text.startsWith("$") ? raw.text.slice(1) : raw.text, raw.column, "cost") });
      return done({ kind: "tokens", op, value: number(raw.text, raw.column, "tokens") });
    }
    if (source[i] !== ":") throw new QueryError(`${field} needs ':' and a value, such as ${field}:<value>`, col(i));
    i++;
    const raw = value(field);
    switch (field) {
      case "status": {
        const status = raw.text === "waiting_for_input" ? "waiting" : raw.text;
        if (!(QUERY_STATUSES as readonly string[]).includes(status)) throw new QueryError(`Unknown status '${raw.text}'`, raw.column, `; statuses are ${QUERY_STATUSES.join(", ")}`);
        return done({ kind: "status", value: status });
      }
      case "entry": case "tool": case "model": return done({ kind: field, pattern: raw.text });
      case "thread": return done({ kind: "thread", value: raw.text });
      case "error": return done({ kind: "error", text: raw.text });
      case "since": case "until": {
        const relative = parseDuration(raw.text), absolute = relative === undefined ? isoTime(raw.text) : undefined;
        if (relative === undefined && absolute === undefined) throw new QueryError(`${field} needs a duration such as 2h or 7d, or an ISO date or timestamp with timezone, not '${raw.text}'`, raw.column);
        return done({ kind: field, ms: relative === undefined ? absolute! : now - relative });
      }
      default: {
        const at = raw.text.indexOf("=");
        const [key = "", ...rest] = splitLiteral(raw.text, "="), wanted = at < 0 ? undefined : rest.join("=");
        if (!regExpTest(FEEDBACK_KEY, key)) throw new QueryError("feedback needs a key of letters, digits and . _ : -", raw.column);
        if (wanted !== undefined && !wanted) throw new QueryError("feedback key=value needs a value after '='", raw.column + at);
        return done({ kind: "feedback", key, ...(wanted === undefined ? {} : { value: wanted }) });
      }
    }
  }

  function group(negated: boolean, column: number, start: number, depth: number): QueryNode {
    const open = i;
    if (depth > QUERY_MAX_DEPTH) throw new QueryError(`Groups are nested deeper than ${QUERY_MAX_DEPTH}`, col(open));
    i++; // "("
    const alternatives: QueryNode[][] = [];
    for (;;) {
      const alt = items(depth);
      if (alt.length === 0) throw new QueryError("Empty group or empty side of OR", col(i));
      alternatives.push(alt);
      if (wordAhead("OR")) { i += 2; continue; }
      if (source[i] === ")") { i++; break; }
      throw new QueryError(`Missing ')' for the group opened at column ${col(open)}`, col(i));
    }
    return { type: "group", negated, alternatives, column, source: source.slice(start, i) };
  }

  /** Items until `)`, `OR` or the end; the caller decides whether those are legal there. */
  function items(depth: number): QueryNode[] {
    const out: QueryNode[] = [];
    for (;;) {
      skip();
      if (i >= source.length || source[i] === ")" || wordAhead("OR")) return out;
      const start = i, column = col(i);
      let negated = false;
      if (source[i] === "-") { negated = true; i++; }
      if (source[i] === "(") out.push(group(negated, column, start, depth + 1));
      else out.push(term(negated, column, start));
      if (i < source.length && !isSpace(source[i]) && source[i] !== ")") throw new QueryError(`Unexpected '${source[i]}'; separate terms with spaces`, col(i));
    }
  }

  const nodes = items(0);
  skip();
  if (i < source.length) {
    if (source[i] === ")") throw new QueryError("Unmatched ')'", col(i));
    throw new QueryError("OR is only allowed inside parentheses, such as (status:failed OR status:cancelled)", col(i));
  }
  if (nodes.length === 0) throw new QueryError("Query is empty; try status:failed or a quoted error text", 1);
  return { source, nodes, termCount: terms };
}

/** What a node needs besides the list row: the run's trace tree, and its feedback items. */
export interface QueryNeeds { tree: boolean; feedback: boolean }
export function needsOf(node: QueryNode, into: QueryNeeds = { tree: false, feedback: false }): QueryNeeds {
  if (node.type === "group") { for (const alt of node.alternatives) for (const child of alt) needsOf(child, into); return into; }
  switch (node.term.kind) {
    case "cost": case "tokens": case "duration": case "tool": case "model": case "error": into.tree = true; break;
    case "feedback": case "score": into.feedback = true; break;
    default: break;
  }
  return into;
}

/** The facts a node is judged against. `tree` and `feedback` are present only when `needsOf` asked for them. */
export interface RunFacts {
  readonly status: string;
  readonly entry: string | null;
  readonly thread: string | null;
  readonly createdAtMs: number;
  readonly tree?: { readonly tokens: number; readonly costUsd: number | null; readonly durationMs: number | null; readonly tools: readonly string[]; readonly models: readonly string[]; readonly errors: readonly string[] };
  readonly feedback?: readonly { readonly key: string; readonly score: number | boolean | null; readonly valueText: string | null }[];
}

function compare(actual: number | null | undefined, op: QueryOp, wanted: number): boolean {
  if (actual === null || actual === undefined || !Number.isFinite(actual)) return false;
  return op === ">" ? actual > wanted : op === "<" ? actual < wanted : op === ">=" ? actual >= wanted : actual <= wanted;
}

function termHolds(term: QueryTerm, facts: RunFacts): boolean {
  switch (term.kind) {
    case "status": return facts.status === term.value;
    case "entry": return facts.entry !== null && globMatch(term.pattern, facts.entry);
    case "thread": return facts.thread === term.value;
    case "since": return facts.createdAtMs >= term.ms;
    case "until": return facts.createdAtMs < term.ms;
    case "cost": return compare(facts.tree?.costUsd, term.op, term.value);
    case "tokens": return compare(facts.tree?.tokens, term.op, term.value);
    case "duration": return compare(facts.tree?.durationMs, term.op, term.value);
    case "tool": return facts.tree?.tools.some((name) => globMatch(term.pattern, name)) === true;
    case "model": return facts.tree?.models.some((name) => globMatch(term.pattern, name)) === true;
    case "error": {
      const wanted = term.text.toLowerCase();
      return facts.tree?.errors.some((text) => text.toLowerCase().includes(wanted)) === true;
    }
    case "feedback": return facts.feedback?.some((item) => item.key === term.key && (term.value === undefined || item.valueText === term.value)) === true;
    case "score": return facts.feedback?.some((item) => {
      if (item.key !== term.key || item.score === null) return false;
      return compare(typeof item.score === "boolean" ? (item.score ? 1 : 0) : item.score, term.op, term.value);
    }) === true;
  }
}

/** Whether a node holds for a run; a negated node holds exactly when the plain node does not. */
export function holds(node: QueryNode, facts: RunFacts): boolean {
  const plain = node.type === "term" ? termHolds(node.term, facts) : node.alternatives.some((alt) => alt.every((child) => holds(child, facts)));
  return node.negated ? !plain : plain;
}
