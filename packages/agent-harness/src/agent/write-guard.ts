// Zero-LLM write guard. One concern: before a tool that declares itself mutating runs, check three invariants
// that need no model call, and refuse with a set text when one fails. The guard is a runtime middleware: its
// `wrapToolExecution` hook sees each tool execution on the runtime it is composed into innermost, inside core's argument
// checks, approval, authorization and every `wrapToolCall` hook, with the arguments the tool runs with, and the tool
// objects themselves are neither wrapped nor copied (core runs and reads the tool as given). A refused call ends as a
// failed tool result whose error is that text, returned without running the tool (the tool's own result projection does
// not see it), so the task's `toolFailures` counts it.
//
//   1. ID provenance. Every value of every `idParams` argument must appear verbatim in an EARLIER TOOL RESULT of
//      this conversation. A value only the user stated does not count: the agent has to look it up first.
//   2. Confirm before write. The agent's previous text message named this action (it mentions the tool's name and,
//      every argument value of the call, those of `idParams` and all others) and the user's latest reply after it says
//      yes: an affirmative word, with no refusal, no hedge (`not`, `can't`, `cannot`, `maybe`, `unsure`) and no
//      trailing question mark. An argument the message states as `name: value` must have exactly that value in the
//      call, and one it states so and the call leaves out refuses the call; an argument only told in prose needs its
//      value to stand somewhere in the message. A tool opts out with `requiresConfirmation: false`; mutating tools
//      default to true.
//      There is no list of tools or policies here, only what each tool declares about itself.
//   3. Repeated-read breaker. The same read call (same tool, same arguments) made by the model 3 times in a row is not
//      run a third time; the call ends as a failed tool call whose error is a set note. The executions of one model
//      call (its `toolRetry` attempts, an `afterTool` retry, a `wrapToolCall` calling `next` again) count as that one call.
//
// Scope. Every execution on that runtime goes through the hook, whatever its agent id: each agent's model call and its
// `toolRetry` attempts, an `afterTool` retry, each `next` of a `wrapToolCall`, a composite's step (also one whose tool
// sits in the composite's own registry) and a workflow tool node. The tool's metadata comes from the definition core
// runs (`context.tool`) and from the entry of that name in the tools given to `middleware`; where both exist and differ,
// the stricter reading wins (see `declaredOf`). The conversation, the lookups and the last read are kept per run (the
// middleware `state` map core gives the hooks of one run) and, inside a run, per agent id: an execution is judged
// against its own run's conversation and the results its own run returned, so one run does not see another's lookups
// or confirmation, also for the same agent id, session or user. A run given earlier turns as history counts the tool
// results those turns hold. A workflow tool node gets a `state` map of its own for each execution, so it has looked
// nothing up and confirmed nothing. A `createAgentTool` delegate runs on its own runtime, which this guard does not see
// unless the host composes a guard into that runtime too.
//
// Tools without metadata are untouched: they run as before (their results still count as lookups for rule 1).
// The guard is opt-in: it is built only when the profile sets `writeGuard: true`.
//
// Value matching (kept simple on purpose): a result contributes "atoms": every string and number found in its
// JSON (numbers as their decimal text), plus the whitespace/punctuation-separated tokens of every string (and of
// a non-JSON result as a whole), each with surrounding `.,;:!?` removed. An argument value is a string or a
// number (or an array of them, every element checked); it matches when its trimmed text equals an atom. Other
// argument types are not checked. Nothing here reads, stores or logs the values themselves beyond that
// in-memory set: the report holds counters and value-free events (tool, argument name, reason code).
//
// Stated arguments: a parameter's name (any case, underscores may be spaces) followed by `:` or `=`. Every such
// statement of a parameter in the message counts, so two calls of one tool with different values need a message each. The
// value stands bare, in quotes or in a code fence, a list or object as JSON (keys may be bare) and a list of plain
// values also as `a, b`. It is compared whole and with its case.
//
// Limits, stated plainly: a failed tool result that echoes an id (an error message) still counts as having
// returned it; "named the action" is a case-insensitive mention of the tool name (underscores may be spaces). An
// argument told only in prose or in a table is not bound to its parameter: each of its values counts when it stands
// anywhere in the message, in any case, so after `transfer 50 from A-1 to A-2` the two ids may be swapped, and a second
// number in the message may be taken for the first. A value without text of its own (`true`, `false`, `null`, an empty
// string, list or object) is told there by its parameter's name, the innermost one, followed by it (`force is true`).
// An argument told in prose and left out of the call is not noticed, nor is a stated one that the `properties` of the
// tool's input schema do not list. A bare text ends at its line, its sentence or the next stated argument, so a longer
// one is told whole only in quotes. A heading such as `Note:` reads as a statement of a parameter `note`. A
// confirmation holds until the agent's next text message, so the same call may run again on it;
// the latest later user-role message is read as the user's reply, including one the harness itself injected; a
// value told in prose is named when it appears in the message not run into a letter, digit or `_`, directly or across a
// joining `-./@:+,` (so `12` is not named by `123`, `B-12` or `12.5`, and `B-100.` at a sentence end names `b-100`).

import type { JsonObject, Message, RuntimeMiddleware, ToolCall, ToolDefinition, ToolResult } from "@omega/core";

export type WriteGuardReason = "id_not_from_lookup" | "no_confirmation" | "repeated_read";

/** One block, value-free: the tool, the argument name (null when the reason is not about an argument) and a reason code. */
export interface WriteGuardEvent {
  readonly tool: string;
  readonly arg: string | null;
  readonly reason: WriteGuardReason;
}

/**
 * What the guard did in one task. `writeGuardEvaluations` counts the executions of mutating tools the guard inspected,
 * refused or not, by any agent or caller on the runtime; `provenanceRefusals` and `confirmRefusals` count refused
 * executions, not events. Each execution counts: each attempt of core's `toolRetry` run option counts once, and an
 * `afterTool` retry, a repeated `next` of a `wrapToolCall`, a composite's step and a workflow tool node each count once more.
 */
export interface WriteGuardReport {
  readonly writeGuardEvaluations: number;
  readonly provenanceRefusals: number;
  readonly confirmRefusals: number;
  readonly repeatedReadBreaks: number;
  readonly events: readonly WriteGuardEvent[];
}

/** Optional per-tool metadata, read from the tool object (`mutating` also from `annotations.mutating`). */
export interface WriteGuardToolMetadata {
  /** True: the tool changes something, so the guard checks it. False: a read, eligible for the repeated-read breaker. */
  readonly mutating?: boolean;
  /** Names of the input parameters that hold an entity id. */
  readonly idParams?: readonly string[];
  /** Mutating tools default to true; false opts the tool out of the confirm-before-write rule. */
  readonly requiresConfirmation?: boolean;
}

export interface WriteGuard {
  /**
   * The guard's middleware for the runtime it is composed into. `agentId` is the agent the host composes it for, whose
   * tool list is `tools`; the guard does not filter by it. `beforeModel` records the conversation of each model request
   * under the request's run and agent id. `wrapToolExecution` checks every execution on the runtime before it runs,
   * whatever its agent id, and refuses one by returning a failed tool result without running the tool. It reads the
   * tool's metadata from the definition core runs (`context.tool`) and from the entry of that name in `tools`: mutating
   * when either says so, with the `idParams` of both, and a confirmation opt-out only when every definition opts out. A
   * name in neither runs through (core refuses an unknown tool); a name in `tools` that core does not hold is judged by
   * that entry. The guard keeps the conversation, the lookups and the last read per run (the hooks' `state` map) and
   * per agent id inside it, so each execution is judged against the conversation and lookups of its own run and agent;
   * a run does not see another run's, and a workflow tool node (whose execution has a `state` map of its own) has
   * looked nothing up and confirmed nothing. The repeated-read breaker counts the model's calls: a `toolRetry` attempt,
   * an `afterTool` retry or another `next` of the same call is not a repeat. The tools are not changed. Core runs
   * `wrapToolExecution` innermost, after every `wrapToolCall` hook and core's checks of arguments a `wrapToolCall`
   * changed, so the guard checks the arguments the tool runs with in any middleware order; a `toolRetry` attempt, an
   * `afterTool` retry, a call another tool makes in the run (a composite's step) and a workflow tool node go through it
   * too. A `createAgentTool` delegate's own runtime does not: compose a guard into that runtime's `middleware` to check
   * it.
   */
  middleware(agentId: string, tools: readonly ToolDefinition[]): RuntimeMiddleware;
  report(): WriteGuardReport;
}

/**
 * One report for a run made of several guarded runs (the members of a society, the nodes of a verified society): the
 * counters summed and the events listed in the order of the reports given. No report gives all counters at 0.
 */
export function mergeWriteGuardReports(reports: readonly WriteGuardReport[]): WriteGuardReport {
  return {
    writeGuardEvaluations: reports.reduce((sum, report) => sum + report.writeGuardEvaluations, 0),
    provenanceRefusals: reports.reduce((sum, report) => sum + report.provenanceRefusals, 0),
    confirmRefusals: reports.reduce((sum, report) => sum + report.confirmRefusals, 0),
    repeatedReadBreaks: reports.reduce((sum, report) => sum + report.repeatedReadBreaks, 0),
    events: reports.flatMap((report) => report.events.map((event) => ({ ...event })))
  };
}

export const WRITE_GUARD_REPEAT_LIMIT = 3;
const MAX_ATOMS = 100_000;
const TOKEN_SPLIT = /[\s,;:()[\]{}"'`<>=|]+/u;
const EDGE_PUNCTUATION = /^[.,;:!?]+|(?<![.,;:!?])[.,;:!?]+$/gu;
// A letter, digit, mark or `_` continues a token; letters of scripts written without spaces between words do not, so a
// value written straight after one still counts as named. A joiner continues a token only when a token character follows.
const TOKEN_CHAR = /(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}])[\p{L}\p{N}\p{M}_]/u;
const TOKEN_JOINER = /[-./@:+,]/u;

const refusalNotLookedUp = (param: string): string =>
  `Refused: ${param} was not returned by an earlier lookup in this conversation. Look it up first, then retry.`;
const REFUSAL_UNCONFIRMED =
  "Refused: state this action (name the tool and every argument of this one call as `name: value`, with its exact value, texts in double quotes, lists and objects as JSON, and no argument the call leaves out) in a message to the user and wait for their confirmation before calling it.";
const NOTE_REPEATED_READ =
  `Note: this identical read was repeated ${WRITE_GUARD_REPEAT_LIMIT} times in a row and was not run again. Use the earlier result or take a different step.`;

function textOf(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return (message.content as readonly unknown[]).map((part) => {
    const text = (part as { text?: unknown } | null)?.text;
    return typeof text === "string" ? text : "";
  }).join("\n");
}

function addToken(into: Set<string>, text: string): void {
  const trimmed = text.trim();
  if (trimmed !== "") into.add(trimmed);
}

function addString(into: Set<string>, text: string): void {
  addToken(into, text);
  for (const piece of text.split(TOKEN_SPLIT)) addToken(into, piece.replace(EDGE_PUNCTUATION, ""));
}

function collect(value: unknown, into: Set<string>, depth = 0): void {
  if (into.size >= MAX_ATOMS || depth > 64) return;
  if (typeof value === "string") addString(into, value);
  else if (typeof value === "number" && Number.isFinite(value)) into.add(String(value));
  else if (Array.isArray(value)) for (const child of value) collect(child, into, depth + 1);
  else if (value !== null && typeof value === "object") for (const child of Object.values(value)) collect(child, into, depth + 1);
}

/** The atoms of one tool result: its JSON when it parses (a string result is also tokenised as text). */
function atomsOf(value: unknown, into: Set<string>): void {
  collect(value, into);
  if (typeof value !== "string") return;
  try { collect(JSON.parse(value) as unknown, into); } catch { /* plain text: the tokens above are all there is */ }
}

/**
 * Precompute the nearest non-joiner index to the left and right of every position in `text` so checking whether a
 * candidate match sits inside a larger token is O(1) even for long joiner runs (`"----"`, `"...."`, `"////"`).
 */
function endsTokenFor(text: string): {
  readonly left: (at: number) => boolean;
  readonly right: (at: number) => boolean;
} {
  const n = text.length;
  const prevNonJoiner = new Int32Array(n);
  const nextNonJoiner = new Int32Array(n);
  let last = -1;
  for (let i = 0; i < n; i += 1) {
    if (!TOKEN_JOINER.test(text[i]!)) last = i;
    prevNonJoiner[i] = last;
  }
  let next = n;
  for (let i = n - 1; i >= 0; i -= 1) {
    if (!TOKEN_JOINER.test(text[i]!)) next = i;
    nextNonJoiner[i] = next;
  }
  return {
    left(at) {
      if (at < 0) return true;
      const stop = prevNonJoiner[at]!;
      return stop < 0 || !TOKEN_CHAR.test(text[stop]!);
    },
    right(at) {
      if (at >= n) return true;
      const stop = nextNonJoiner[at]!;
      return stop >= n || !TOKEN_CHAR.test(text[stop]!);
    }
  };
}

/** Whether `text` names `value` (compared literally) as a whole token or run of tokens, not as part of a longer one. */
function namesValue(text: string, value: string, ends = endsTokenFor(text)): boolean {
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
    if (ends.left(at - 1) && ends.right(at + value.length)) return true;
  }
  return false;
}

function argValues(value: unknown): string[] {
  const out: string[] = [];
  const one = (item: unknown): void => {
    if (typeof item === "string") { const text = item.trim(); if (text !== "") out.push(text); }
    else if (typeof item === "number" && Number.isFinite(item)) out.push(String(item));
  };
  if (Array.isArray(value)) value.forEach(one); else one(value);
  return out;
}

/** `text` as a pattern that matches exactly it: every character with a meaning in a pattern is escaped, the backslash too. */
function patternText(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");
}

// What may stand between a parameter's name and a value without text of its own: `force is true`, `| force | true |`.
const NAMED_LITERAL = new Map(["true", "false", "null", '""', "[]", "{}"].map((literal) =>
  [literal, new RegExp(`^[\\s"'\`*:=|]{0,8}(?:(?:is|to)\\s["'\`*]{0,2})?${patternText(literal)}(?![\\p{L}\\p{N}\\p{M}_])`, "u")] as const));
const LITERAL_REACH = 24;

/** Whether `text` names the parameter `name` (underscores may be spaces) followed by `literal`, one of `NAMED_LITERAL`. */
function namesLiteral(text: string, name: string, literal: string, ends: ReturnType<typeof endsTokenFor>): boolean {
  const pattern = NAMED_LITERAL.get(literal)!;
  for (const spelling of new Set([name, name.replaceAll("_", " ")])) {
    if (spelling === "") continue;
    for (let at = text.indexOf(spelling); at >= 0; at = text.indexOf(spelling, at + 1)) {
      const end = at + spelling.length;
      if (ends.left(at - 1) && pattern.test(text.slice(end, end + LITERAL_REACH))) return true;
    }
  }
  return false;
}

/**
 * For an argument not stated as `name: value`: whether `text` (lower case) names every value in `value`, the argument `name`: a text or number as a whole token, a
 * value without text of its own behind the name. A value nested deeper than 64 levels counts as not named.
 */
function namesArgument(text: string, name: string, value: unknown, ends: ReturnType<typeof endsTokenFor>, named: Set<string>, depth = 0): boolean {
  if (depth > 64) return false;
  if (typeof value === "string" || typeof value === "number") {
    const wanted = String(value).trim().toLowerCase();
    if (wanted === "") return namesLiteral(text, name, '""', ends);
    if (!named.has(wanted) && !namesValue(text, wanted, ends)) return false;
    named.add(wanted);
    return true;
  }
  if (Array.isArray(value)) {
    return value.length === 0 ? namesLiteral(text, name, "[]", ends) : value.every((item) => namesArgument(text, name, item, ends, named, depth + 1));
  }
  if (typeof value === "boolean" || value === null) return namesLiteral(text, name, String(value), ends);
  if (typeof value !== "object") return true; // Not a JSON value (undefined): the call carries no argument here.
  const members = Object.entries(value);
  return members.length === 0 ? namesLiteral(text, name, "{}", ends)
    : members.every(([key, member]) => namesArgument(text, key.toLowerCase(), member, ends, named, depth + 1));
}

/**
 * The text of one value as JSON writes it, or `undefined` when JSON leaves it out (an undefined, function or symbol
 * member). Objects list their own enumerable keys sorted by code unit. The text is built by concatenation so no
 * object or array reaches `JSON.stringify`, where a polluted `Object.prototype.toJSON` could rewrite it.
 */
function keyText(value: unknown): string | undefined {
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "bigint") return `${value.toString()}n`;
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.map((item: unknown) => keyText(item) ?? "null").join(",")}]`;
  if (typeof value !== "object") return undefined;
  const members: string[] = [];
  for (const [name, member] of Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const text = keyText(member);
    if (text !== undefined) members.push(`${JSON.stringify(name)}:${text}`);
  }
  return `{${members.join(",")}}`;
}

const NAME_MARKS = "[\"'`*]{0,3}";
const CLOSING_QUOTE = new Map([['"', '"'], ["'", "'"], ["`", "`"], ["\u201c", "\u201d"], ["\u2018", "\u2019"]]);

/** Where the text or number (or flag, or `null`) `value` told at `at` ends, or -1 when something else stands there. */
function scalarEnd(text: string, at: number, value: unknown): number {
  const raw = String(value);
  const plain = raw.trim();
  if (text.startsWith("```", at)) {
    const start = text.indexOf("\n", at) + 1;
    const close = start === 0 ? -1 : text.indexOf("```", start);
    return close >= 0 && text.slice(start, close).trim() === plain ? close + 3 : -1;
  }
  const closing = CLOSING_QUOTE.get(text[at] ?? "");
  if (closing === undefined) {
    const told = text.slice(at, at + plain.length);
    return plain !== "" && (told === plain || (typeof value !== "string" && told.toLowerCase() === plain)) ? at + plain.length : -1;
  }
  for (const form of [raw, plain, ...(closing === '"' ? [raw, plain].map((each) => JSON.stringify(each).slice(1, -1)) : [])]) {
    if (text.startsWith(form + closing, at + 1)) return at + 1 + form.length + closing.length;
  }
  return -1;
}

/** The JSON list or object that starts at `at` (keys may be bare) and where it ends, or `undefined` when none does. */
function jsonAt(text: string, at: number): { readonly value: unknown; readonly end: number } | undefined {
  let depth = 0;
  let quoted = false;
  for (let i = at; i < text.length; i += 1) {
    const char = text[i]!;
    if (quoted) { if (char === "\\") i += 1; else if (char === '"') quoted = false; continue; }
    if (char === '"') quoted = true;
    else if (char === "[" || char === "{") depth += 1;
    else if ((char === "]" || char === "}") && (depth -= 1) === 0) {
      const json = text.slice(at, i + 1);
      for (const form of [json, json.replace(/([{,]\s*)([\p{L}_][\p{L}\p{N}_-]*)(\s*:)/gu, '$1"$2"$3')]) {
        try { return { value: JSON.parse(form) as unknown, end: i + 1 }; } catch { /* the next form, or no JSON */ }
      }
      return undefined;
    }
  }
  return undefined;
}

/** Where `value` told at `at` ends, or -1 when something else stands there. A list of plain values may also be told as `a, b`. */
function toldEnd(text: string, at: number, value: unknown): number {
  if (value === null || typeof value !== "object") return scalarEnd(text, at, value);
  const bracket = text[at] === "[";
  if (bracket || text[at] === "{") {
    const told = jsonAt(text, at);
    if (told !== undefined) return keyText(told.value) === keyText(value) ? told.end : -1;
  }
  if (!Array.isArray(value) || value.length === 0) return -1;
  let end = bracket ? at + 1 : at;
  for (const [index, item] of (value as readonly unknown[]).entries()) {
    if (item !== null && typeof item === "object") return -1;
    if (index > 0) {
      const comma = /,\s*/uy;
      comma.lastIndex = end;
      if (!comma.test(text)) return -1;
      end = comma.lastIndex;
    }
    end = scalarEnd(text, end, item);
    if (end < 0) return -1;
  }
  return !bracket ? end : text[end] === "]" ? end + 1 : -1;
}

/**
 * The arguments `text` states as `name: value`, each with the value it has in `args`; `undefined` when a statement gives
 * another value, or names one of `parameters` (the names the tool's schema lists) that `args` does not hold.
 */
function statedArguments(text: string, args: ReadonlyMap<string, unknown>, parameters: Iterable<string>): Set<string> | undefined {
  const plainName = (name: string): string => name.toLowerCase().replaceAll("_", " ");
  const byName = new Map<string, string>();
  for (const name of [...parameters, ...args.keys()]) if (name.trim() !== "" && name !== "callId") byName.set(plainName(name), name);
  const stated = new Set<string>();
  if (byName.size === 0) return stated;
  const names = [...byName.values()].sort((a, b) => b.length - a.length)
    .map((name) => patternText(name).replaceAll("_", "[_ ]")).join("|");
  const statement = `(${names})${NAME_MARKS}\\s*(?::(?!//)|=(?!>))`;
  const next = new RegExp(`(?:(?<=(?:^|\\s)--?)|(?<![\\p{L}\\p{N}\\p{M}_./-]))${statement}\\s*`, "giu");
  // What may follow a value: the end of the line or sentence, a remark in brackets or behind a dash, the next statement.
  const over = `[*"'\`)\\]}]*(?:\\s*$|[,;]?[^\\S\\n]*\\n|[.!?;]+(?=\\s|$)|\\s*[\u3002\uff0c\u3001\uff1b\uff1f\uff01]|\\s+\\(|\\s+[-\u2013\u2014|](?=\\s)|(?:[,;]\\s*|\\s+)(?:(?:and|with)\\s+)?-{0,2}${NAME_MARKS}${statement}`;
  const ended = new RegExp(`${over})`, "iuy");
  // A value that shows its own end (a number, an id, a path, a flag, anything quoted or in brackets) may also run on in the sentence
  // or into the closing question (`, shall I proceed?`), not in a second value.
  const runsOn = new RegExp(`${over}|[,;]\\s*(?:shall|should|may|can|ok|okay|proceed|right)\\b[^,;:?\\n]*\\?|[,;]\\s*(?!or\\b)[^,;:?=\\n\\d/@"'\`]*(?:\\?|\\bconfirm[^\\S\\n]*(?:[.!](?=\\s|$)|$|\\n))|,?\\s+(?:and|with|for|from|to|in|on|at|by|as|then)\\b(?!\\s+(?:["'\`]|\\S*[\\d/@])))`, "iuy");
  for (let match = next.exec(text); match !== null; match = next.exec(text)) {
    const name = byName.get(plainName(match[1]!))!;
    if (!args.has(name)) return undefined;
    const value = args.get(name);
    const at = next.lastIndex;
    let end = -1;
    for (const start of new Set([at, at + /^\*{0,2}\s*/u.exec(text.slice(at, at + 8))![0].length])) {
      const told = toldEnd(text, start, value);
      if (told < 0) continue;
      const form = text.slice(start, told);
      const complete = (typeof value !== "string" && !Array.isArray(value)) || /^["'`[\u201c\u2018]/u.test(form) || (!/\s/u.test(form) && /[\d/@]/u.test(form));
      const tail = complete ? runsOn : ended;
      tail.lastIndex = told;
      if (tail.test(text)) { end = told; break; }
    }
    if (end < 0) return undefined;
    stated.add(name);
    next.lastIndex = end;
  }
  return stated;
}

function callKey(name: string, input: JsonObject): string {
  const { callId: _callId, ...args } = input ?? {};
  return `${name}:${keyText(args) ?? "null"}`;
}

// The reader below follows core's `annotationRead` and `harnessApprover` in governance.ts: the tool's own property, or one
// its own class or base object holds (a getter runs once, read as `tool[key]`), not `Object.prototype`'s.
const capturedHasOwn = Object.hasOwn;
const capturedPrototypeOf = Object.getPrototypeOf;
const capturedOwnDescriptor = Object.getOwnPropertyDescriptor;
const capturedGet = Reflect.get;
const realmObjectPrototype = Object.prototype;

/** Whether `holder` is an `Object.prototype`: this realm's, or a `vm` context's (no prototype, the Object.prototype methods its own). */
function isObjectPrototype(holder: object): boolean {
  return holder === realmObjectPrototype
    || (capturedPrototypeOf(holder) === null && capturedHasOwn(holder, "isPrototypeOf") && capturedHasOwn(holder, "propertyIsEnumerable")
      && capturedHasOwn(holder, "__lookupGetter__"));
}

/** `tool[key]` as the tool holds it, itself or through its own class or base object, or `undefined` when only an `Object.prototype` has it. */
function toolField(tool: object, key: string): unknown {
  for (let holder: object | null = tool; holder !== null; holder = capturedPrototypeOf(holder) as object | null) {
    if (holder !== tool && isObjectPrototype(holder)) return undefined;
    const descriptor = capturedOwnDescriptor(holder, key);
    if (descriptor === undefined) continue;
    if (capturedHasOwn(descriptor, "value")) return descriptor.value;
    // Read through the tool, not by applying the getter to `holder`: the getter runs with the tool as `this` (a `#private` read works).
    return descriptor.get === undefined ? undefined : capturedGet(tool, key);
  }
  return undefined;
}

function mutatingOf(tool: ToolDefinition): boolean | undefined {
  const own = toolField(tool, "mutating");
  if (typeof own === "boolean") return own;
  // `annotations.mutating` as the tool holds it, itself or through its class or base object, not `Object.prototype`'s.
  const annotations = toolField(tool, "annotations");
  const annotated = annotations !== null && typeof annotations === "object" ? toolField(annotations, "mutating") : undefined;
  return typeof annotated === "boolean" ? annotated : undefined;
}

/**
 * What one agent (or caller) has shown the guard in one run: its last conversation, the atoms of its tool results, and
 * the last read it called (`call` names the model call: its turn and call id, the same for every execution of that call).
 */
interface AgentRecord {
  conversation: readonly Message[];
  readonly atoms: Set<string>;
  readonly scanned: WeakSet<object>;
  lastRead: { key: string; count: number; call: string } | undefined;
}

/** The metadata of one execution, read from every definition the guard has for it, fail-closed where they differ. */
interface DeclaredMetadata {
  readonly mutating: boolean | undefined;
  readonly idParams: readonly unknown[];
  readonly requiresConfirmation: boolean;
  /** The parameter names the input schemas list. */
  readonly parameters: ReadonlySet<string>;
}

/**
 * The definitions merged: mutating when any says `mutating: true`, a read when none does and one says `false`; the
 * `idParams` of all of them; confirmation required unless every one of them says `requiresConfirmation: false`.
 */
function declaredOf(definitions: readonly ToolDefinition[]): DeclaredMetadata {
  const marks = definitions.map(mutatingOf);
  const idParams = new Set<unknown>();
  const parameters = new Set<string>();
  for (const definition of definitions) {
    const declared = toolField(definition, "idParams");
    if (Array.isArray(declared)) for (const param of declared as readonly unknown[]) idParams.add(param);
    const schema = toolField(definition, "inputSchema");
    const properties = schema !== null && typeof schema === "object" ? toolField(schema, "properties") : undefined;
    if (properties !== null && typeof properties === "object") for (const name of Object.keys(properties)) parameters.add(name);
  }
  return {
    mutating: marks.includes(true) ? true : marks.includes(false) ? false : undefined,
    idParams: [...idParams],
    parameters,
    requiresConfirmation: !definitions.every((definition) => toolField(definition, "requiresConfirmation") === false)
  };
}

export function createWriteGuard(): WriteGuard {
  // Per run, then per agent id: the conversation `beforeModel` saw last for that agent in that run and the atoms of the
  // tool results its executions returned in that run. A run is the middleware `state` map core gives every hook of one
  // run (a workflow tool node gets a map of its own for each execution), so the records go with the run. An execution is
  // judged against the record of its own run and agent only.
  const runs = new WeakMap<object, Map<string, AgentRecord>>();
  // For a caller that calls the hooks itself with no `state` map: one record per agent id for the guard's life.
  const unscoped = new Map<string, AgentRecord>();
  const events: WriteGuardEvent[] = [];
  let writeGuardEvaluations = 0;
  let provenanceRefusals = 0;
  let confirmRefusals = 0;
  let repeatedReadBreaks = 0;

  const recordOf = (context: unknown, agentId: string): AgentRecord => {
    const state = context !== null && typeof context === "object" && capturedHasOwn(context, "state") ? (context as { readonly state: unknown }).state : undefined;
    let records = unscoped;
    if (state !== null && typeof state === "object") {
      records = runs.get(state) ?? new Map<string, AgentRecord>();
      runs.set(state, records);
    }
    let record = records.get(agentId);
    if (record === undefined) {
      record = { conversation: [], atoms: new Set<string>(), scanned: new WeakSet<object>(), lastRead: undefined };
      records.set(agentId, record);
    }
    return record;
  };

  const AFFIRMATIVE_REPLY = /\b(?:yes|yeah|yep|yup|sure|ok|okay|confirm|confirmed|proceed|go\s+ahead|do\s+it|approv(?:e|ed)|accept|continue|please\s+do)\b/iu;
  const NEGATIVE_REPLY = /\b(?:no|nope|nah|don'?t|do\s+not|never|stop|abort|decline|reject|wait|hold\s+on|not\s+now)\b/iu;
  // A hedge or a question is not a yes, even with an affirmative word in it: "I'm not sure", "can't confirm yet",
  // "maybe", "is it safe to continue?". The tail after the last `?` excludes `?` itself, so a long run of question
  // marks is read once (linear) instead of once per mark.
  const HEDGED_REPLY = /\b(?:not|unsure|uncertain|maybe|perhaps|cannot|cant|\w+n't)\b|\?[^\p{L}\p{N}?]*$/iu;
  const TYPOGRAPHIC_APOSTROPHE = /[\u2018\u2019\u02BC]/gu;

  /** Whether the confirmation prompt tells every argument of the call, and states none otherwise than the call has it. */
  const namesArguments = (prompt: string, declared: DeclaredMetadata, input: JsonObject): boolean => {
    const args = new Map<string, unknown>();
    // The id parameters are read as the provenance rule reads them; every other argument from the call's own members.
    for (const param of declared.idParams as readonly string[]) args.set(String(param), (input as Record<string, unknown>)[param]);
    for (const [key, value] of Object.entries(input)) if (key !== "callId") args.set(key, value);
    for (const [key, value] of args) if (value === undefined) args.delete(key);
    const stated = statedArguments(prompt, args, declared.parameters);
    if (stated === undefined) return false;
    const text = prompt.toLowerCase();
    const ends = endsTokenFor(text);
    const named = new Set<string>();
    return [...args].every(([key, value]) => stated.has(key) || namesArgument(text, key.toLowerCase(), value, ends, named));
  };

  const confirmed = (
    conversation: readonly Message[],
    toolName: string,
    declared: DeclaredMetadata,
    input: JsonObject
  ): boolean => {
    let named = -1;
    for (let i = conversation.length - 1; i >= 0; i -= 1) {
      const message = conversation[i]!;
      if (message.role === "assistant" && textOf(message).trim() !== "") { named = i; break; }
    }
    if (named < 0) return false;
    const prompt = textOf(conversation[named]!);
    const text = prompt.toLowerCase();
    const name = toolName.toLowerCase();
    if (!text.includes(name) && !text.includes(name.replaceAll("_", " "))) return false;
    // Bind every argument to the assistant's confirmation prompt, so confirming one call never authorizes a call with
    // another target or with arguments the user was not told.
    if (!namesArguments(prompt, declared, input)) return false;
    const userReplies = conversation.slice(named + 1).filter((message) => message.role === "user");
    if (userReplies.length === 0) return false;
    const latestReply = textOf(userReplies[userReplies.length - 1]!).trim().replace(TYPOGRAPHIC_APOSTROPHE, "'");
    if (latestReply.length === 0 || NEGATIVE_REPLY.test(latestReply) || HEDGED_REPLY.test(latestReply)) return false;
    return AFFIRMATIVE_REPLY.test(latestReply);
  };

  const guardWrite = (toolName: string, declared: DeclaredMetadata, record: AgentRecord, input: JsonObject): string | undefined => {
    writeGuardEvaluations += 1;
    const failing: string[] = [];
    for (const param of declared.idParams as readonly string[]) {
      const values = argValues((input as Record<string, unknown>)[param]);
      if (values.some((value) => !record.atoms.has(value))) failing.push(param);
    }
    if (failing.length > 0) {
      provenanceRefusals += 1;
      for (const param of failing) events.push({ tool: toolName, arg: param, reason: "id_not_from_lookup" });
      return refusalNotLookedUp(failing[0]!);
    }
    if (declared.requiresConfirmation && !confirmed(record.conversation, toolName, declared, input)) {
      confirmRefusals += 1;
      events.push({ tool: toolName, arg: null, reason: "no_confirmation" });
      return REFUSAL_UNCONFIRMED;
    }
    return undefined;
  };

  /** A failed tool result for `call` whose error is `text`: what the model reads, with the tool not run. */
  const refused = (call: ToolCall, text: string): ToolResult => ({ id: call.id, name: call.name, ok: false, content: null, error: text });

  return {
    middleware(_agentId, tools) {
      // The tools by name, as given (the first of a name, as core's registry would refuse a second). Their metadata
      // applies to an execution of that name by any agent on the runtime.
      const byName = new Map<string, ToolDefinition>();
      for (const tool of tools) if (!byName.has(tool.name)) byName.set(tool.name, tool);
      return {
        name: "write-guard",
        beforeModel(request, context) {
          const record = recordOf(context, request.agent.id);
          record.conversation = request.messages;
          for (const message of request.messages) {
            if (message.role !== "tool" || record.scanned.has(message)) continue;
            record.scanned.add(message);
            atomsOf(textOf(message), record.atoms);
          }
          return undefined;
        },
        // Innermost, at each execution on the runtime whatever its agent id, with the arguments the tool runs with and the
        // tool as core holds it: nothing here replaces, copies or wraps the tool. A refused execution stays refused on a
        // retry, which comes through here again.
        async wrapToolExecution(call, next, context) {
          const listed = byName.get(call.name);
          // The definition core runs, which may be outside `tools` (a composite's step from the composite's own registry).
          const running = capturedHasOwn(context, "tool") ? context.tool : undefined;
          // Neither: core holds no tool of this name, and its registry refuses the call as an unknown tool.
          if (listed === undefined && running === undefined) return next();
          const definitions = listed === undefined || running === undefined || listed === running ? [(running ?? listed)!] : [running, listed];
          const declared = declaredOf(definitions);
          // An agent or caller with no conversation recorded in this run (a workflow tool node) has looked nothing up and
          // confirmed nothing, so its writes are refused unless the tool declares neither rule applies.
          const record = recordOf(context, context.agent.id);
          const input = call.arguments;
          if (declared.mutating === true) {
            record.lastRead = undefined;
            const refusal = guardWrite(call.name, declared, record, input);
            // A failed tool result whose error is the refusal: the model reads the refusal itself (core does not pass a
            // failed result through the tool's projectResultForModel), `toolFailures` counts the call, the tool does not run.
            if (refusal !== undefined) return refused(call, refusal);
          } else if (declared.mutating === false) {
            // The breaker counts the model's calls: another execution of the same call (a toolRetry attempt, an
            // `afterTool` retry, a `wrapToolCall` calling `next` again) is that call again, not a repeat of it.
            const key = callKey(call.name, input);
            const turn = capturedHasOwn(context, "turn") ? context.turn : undefined;
            const modelCall = `${String(turn)}:${call.id}`;
            const last = record.lastRead;
            const count = last?.key !== key ? 1 : last.call === modelCall ? last.count : last.count + 1;
            record.lastRead = { key, count, call: modelCall };
            if (count >= WRITE_GUARD_REPEAT_LIMIT) {
              repeatedReadBreaks += 1;
              events.push({ tool: call.name, arg: null, reason: "repeated_read" });
              // Failed like a refusal: the model reads the note itself, not the tool's projection of it.
              return refused(call, NOTE_REPEATED_READ);
            }
          } else record.lastRead = undefined;
          const result = await next();
          // The tool's own return value (before any projection), as a lookup for rule 1 of this agent.
          if (result.ok) atomsOf(result.content, record.atoms);
          return result;
        }
      };
    },
    report() {
      return { writeGuardEvaluations, provenanceRefusals, confirmRefusals, repeatedReadBreaks, events: events.map((event) => ({ ...event })) };
    }
  };
}
