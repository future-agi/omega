import { readFile } from "node:fs/promises";
import { maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import { ProfileTokenFileError, readProfileTokenFile, type ProfileTokenHome } from "./profile-token-file.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";
import type { ProfileConnection } from "./chat/profiles.js";
import {
  RemoteError, RemoteStatusError, UsageError, activeProfileConnection, bearerSource, boundedJson, hasRunConnectionFlag, jsonLine, request,
  selectPair, serverUrl, type ConnectionTier
} from "./runs-remote.js";

/**
 * `omega runs diff <runA> <runB>`: two Studio runs side by side. It reads each run's summary
 * (GET /studio/v1/runs/{id}), trace tree (/trace-tree: the totals and every model and tool call in the order they
 * began) and state (/state), and changes nothing on the server.
 *
 * Exit codes: 0 equivalent (both runs stopped with the same status, every call compared and the same, equal output),
 * 1 different, 2 usage error, 3 a run could not be read.
 */
export const RUNS_DIFF_USAGE = [
  "omega runs diff <runA> <runB> [--json] [--max-steps <n>] [--show-io] [--timeout <s>] [--server <url> --token-file <path>]"
];

const CAP = 1048576;
/** The most read of each answer: on the local content lane a trace tree carries every prompt, and a run every checkpoint. */
const READ_CAP = 32 * CAP;
const MAX_STEPS_DEFAULT = 10000, MAX_STEPS_MAX = 100000;
const TIMEOUT_DEFAULT = 30, TIMEOUT_MAX = 3600;
const OUTPUT_DIFF_LINES = 200;
const DIFF_LINE_LIMIT = 2000;

/** A run that could not be read (exit 3). */
export class UnreadableRun extends RemoteError {}

export interface RunsDiffIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly signal?: AbortSignal;
}

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}]/gu, " "); }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function num(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) ? value : null; }
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }

interface DiffOptions {
  readonly ids: readonly [string, string];
  readonly json: boolean;
  readonly showIo: boolean;
  readonly maxSteps: number;
  readonly timeout: number;
  readonly server: string | undefined;
  readonly tokenFile: string | undefined;
}

function boundedInteger(value: string | undefined, flag: string, max: number, fallback: number): number {
  requireValue(value === undefined || (regExpTest(/^\d{1,7}(?![\s\S])/, value) && Number(value) >= 1 && Number(value) <= max),
    `${flag} must be a base-10 integer from 1 to ${max}.`);
  return value === undefined ? fallback : Number(value);
}

function parseOptions(args: readonly string[]): DiffOptions {
  const values = new Map<string, string>(), positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) { positional.push(arg); continue; }
    requireValue(["--json", "--show-io", "--max-steps", "--timeout", "--server", "--token-file"].includes(arg) && !values.has(arg),
      "Unknown or repeated option for omega runs diff.");
    if (arg === "--json" || arg === "--show-io") { values.set(arg, "true"); continue; }
    const value = args[++i];
    requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
    values.set(arg, value);
  }
  requireValue(positional.length === 2, "omega runs diff needs exactly two run ids: omega runs diff <runA> <runB>.");
  for (const id of positional) requireValue(id.length <= 4096 && id !== "." && id !== "..", "Invalid run id.");
  return {
    ids: [positional[0]!, positional[1]!], json: values.has("--json"), showIo: values.has("--show-io"),
    maxSteps: boundedInteger(values.get("--max-steps"), "--max-steps", MAX_STEPS_MAX, MAX_STEPS_DEFAULT),
    timeout: boundedInteger(values.get("--timeout"), "--timeout", TIMEOUT_MAX, TIMEOUT_DEFAULT),
    server: values.get("--server"), tokenFile: values.get("--token-file")
  };
}

/** Object keys sorted at every depth, so two equal values give one string. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (object(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(field(value, key))}`).join(",")}}`;
  if (typeof value === "string") return JSON.stringify(value);
  return typeof value === "number" && Number.isFinite(value) || typeof value === "boolean" ? String(value) : "null";
}

/** One model or tool call of a run, in the order the calls began. */
export interface DiffCall {
  readonly kind: "model" | "tool";
  /** The tool's name; the model's name for a model call. */
  readonly name: string;
  /** Tool arguments as canonical JSON ("null" when the server keeps none). */
  readonly arguments: string;
  /** The tools a model call asked for, in order. */
  readonly toolChoice: readonly string[];
  readonly status: string;
  /** What the call produced: a tool's result, or a model's text; null when not kept. */
  readonly output: unknown;
}

export interface RunSide {
  readonly id: string;
  readonly status: string;
  readonly entry: string | null;
  readonly models: readonly string[];
  readonly durationMs: number | null;
  readonly tokens: number;
  readonly costUsd: number | null;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly live: boolean;
  readonly contentLane: string;
  readonly calls: readonly DiffCall[];
  readonly output: unknown;
  readonly state: Record<string, unknown> | undefined;
}

function toDiffCall(node: unknown): DiffCall | undefined {
  const kind = field(node, "kind"), call = field(node, "call");
  if (kind === "tool") {
    const result = field(call, "result");
    return { kind, name: String(field(call, "toolName") ?? ""), arguments: canonicalJson(field(call, "arguments") ?? null), toolChoice: [],
      status: String(field(call, "status") ?? ""), output: result === undefined ? null : result };
  }
  if (kind === "model") {
    const planned = field(call, "toolCalls"), content = field(call, "content");
    return { kind, name: String(field(call, "model") ?? ""), arguments: "null",
      toolChoice: Array.isArray(planned) ? planned.map((item) => String(field(item, "name") ?? "")) : [],
      status: String(field(node, "status") ?? ""), output: object(content) ? field(content, "response") ?? null : null };
  }
  return undefined;
}

/** Milliseconds of an ISO time, or null. */
function instant(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

interface Placed<T> { readonly item: T; readonly start: number | null; readonly end: number | null; readonly label: string; readonly order: number }
function placed<T>(node: unknown, item: T, label: string, order: number): Placed<T> {
  return { item, start: instant(field(node, "startedAt")), end: instant(field(node, "endedAt")), label, order };
}

/**
 * The items in the order given, except that items whose times overlap, or that start together, are put in label order
 * (then start, then the order given): work that ran at the same time has no order of its own, and the server lists it
 * by start time. An item with no start time never moves, and nothing moves past it.
 */
function concurrentOrder<T>(items: readonly Placed<T>[]): T[] {
  const out: T[] = [];
  let group: Placed<T>[] = [], groupStart = 0, groupEnd = 0;
  const flush = () => {
    group.sort((x, y) => (x.label < y.label ? -1 : x.label > y.label ? 1 : 0) || (x.start! - y.start!) || (x.order - y.order));
    out.push(...group.map((entry) => entry.item));
    group = [];
  };
  for (const entry of items) {
    if (entry.start === null) { flush(); out.push(entry.item); continue; }
    if (group.length > 0 && (entry.start === groupStart || entry.start < groupEnd)) {
      group.push(entry); groupEnd = Math.max(groupEnd, entry.end ?? entry.start); continue;
    }
    flush();
    group.push(entry); groupStart = entry.start; groupEnd = Math.max(entry.start, entry.end ?? entry.start);
  }
  flush();
  return out;
}

/** What orders a call among calls that ran at the same time: what `sameStep` compares. */
function callLabel(call: DiffCall): string {
  return JSON.stringify(call.kind === "tool" ? [call.kind, call.name, call.arguments] : [call.kind, call.toolChoice]);
}

/**
 * The trace tree's model and tool calls in one order for two equal runs. The server lists each step followed by its
 * calls (their parentId is the step's id), steps in the order they began, a step's calls in the order they began
 * (packages/studio/src/calls/trace-tree.ts:163,180). Steps that ran at the same time move as whole blocks, ordered by
 * node, then by their calls, then by start; tool calls of one step that ran at the same time are ordered by tool name
 * and arguments, then by start.
 */
function orderedCalls(nodes: readonly unknown[]): DiffCall[] {
  interface Block { readonly head: unknown; readonly calls: { readonly node: unknown; readonly call: DiffCall }[]; readonly order: number }
  const blocks: Block[] = [], steps = new Map<string, Block>();
  nodes.forEach((node, order) => {
    const kind = field(node, "kind"), id = field(node, "id");
    if (kind === "step") {
      const block: Block = { head: node, calls: [], order };
      blocks.push(block);
      if (typeof id === "string") steps.set(id, block);
      return;
    }
    const call = toDiffCall(node);
    if (call === undefined) return;
    const parent = field(node, "parentId"), owner = typeof parent === "string" ? steps.get(parent) : undefined;
    if (owner === undefined) blocks.push({ head: node, calls: [{ node, call }], order });
    else owner.calls.push({ node, call });
  });
  // A model call never moves, and nothing moves past one: its end is the time its event was logged, which may fall
  // after the start of the tools it asked for, and the calls of one agent loop run one after the other.
  const pinned = <T>(entry: Placed<T>, model: boolean): Placed<T> => (model ? { ...entry, start: null } : entry);
  const ordered = blocks.map((block) => {
    const calls = concurrentOrder(block.calls.map(({ node, call }, i) => pinned(placed(node, call, callLabel(call), i), call.kind === "model")));
    return pinned(placed(block.head, calls, JSON.stringify([String(field(block.head, "nodeId") ?? ""), calls.map(callLabel)]), block.order),
      field(block.head, "kind") === "model");
  });
  return concurrentOrder(ordered).flat();
}

export function readSide(id: string, run: unknown, tree: unknown, state: unknown): RunSide {
  const nodes = field(tree, "nodes"), tokens = field(tree, "tokens"), cost = field(tree, "cost");
  if (!(boundedJson(run) && boundedJson(tree) && object(run) && field(run, "id") === id && text(field(run, "status"))
    && object(tree) && field(tree, "runId") === id && Array.isArray(nodes) && object(tokens) && object(cost))) {
    throw new UnreadableRun(`Run ${id} has an invalid response.`);
  }
  const calls = orderedCalls(nodes);
  const models = [...new Set(calls.filter((call) => call.kind === "model").map((call) => call.name))].sort();
  // The state is optional: an answer past the JSON bounds counts as no state.
  const values = boundedJson(state) ? field(state, "values") : undefined;
  return {
    id, status: String(field(run, "status")), entry: text(field(run, "entryId")) ? String(field(run, "entryId")) : text(field(run, "workflowId")) ? String(field(run, "workflowId")) : null,
    models, durationMs: num(field(tree, "wallMs")), tokens: num(field(tokens, "total")) ?? 0, costUsd: num(field(cost, "usd")),
    modelCalls: num(field(tree, "modelCalls")) ?? calls.filter((call) => call.kind === "model").length,
    toolCalls: num(field(tree, "toolCalls")) ?? calls.filter((call) => call.kind === "tool").length,
    live: field(tree, "live") === true, contentLane: String(field(tree, "contentLane") ?? "off"), calls,
    output: field(run, "output") ?? null, state: object(values) ? values : undefined
  };
}

/**
 * Same step: the same kind and, for a tool, its name and arguments, and either both ran or neither did (`not-run`: refused
 * or rejected); for a model call, the tools it asked for (its model name does not count).
 */
function sameStep(a: DiffCall, b: DiffCall): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "tool") return a.name === b.name && a.arguments === b.arguments && (a.status === "not-run") === (b.status === "not-run");
  return a.toolChoice.length === b.toolChoice.length && a.toolChoice.every((name, i) => name === b.toolChoice[i]);
}

/** The first index where the two sequences differ in kind, tool name, tool arguments or the model's tool choice. */
export function firstDivergence(a: readonly DiffCall[], b: readonly DiffCall[], limit: number): { index: number; a: DiffCall | null; b: DiffCall | null } | null {
  const length = Math.min(Math.max(a.length, b.length), limit);
  for (let i = 0; i < length; i++) {
    const left = i < a.length ? a[i]! : null, right = i < b.length ? b[i]! : null;
    if (left === null || right === null || !sameStep(left, right)) return { index: i, a: left, b: right };
  }
  return null;
}

type Edit = { readonly op: " " | "-" | "+"; readonly line: string };
/** A line diff: the common head and tail are trimmed, the middle is an LCS; too large a middle is shown as replaced. */
export function lineDiff(a: readonly string[], b: readonly string[]): Edit[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail), midB = b.slice(head, b.length - tail);
  const edits: Edit[] = a.filter((_, i) => i < head).map((line) => ({ op: " ", line }));
  if (midA.length > DIFF_LINE_LIMIT || midB.length > DIFF_LINE_LIMIT) {
    edits.push(...midA.map((line) => ({ op: "-" as const, line })), ...midB.map((line) => ({ op: "+" as const, line })));
  } else {
    const table: Uint32Array[] = Array.from({ length: midA.length + 1 }, () => new Uint32Array(midB.length + 1));
    for (let i = midA.length - 1; i >= 0; i--) for (let j = midB.length - 1; j >= 0; j--) {
      table[i]![j] = midA[i] === midB[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
    let i = 0, j = 0;
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) { edits.push({ op: " ", line: midA[i]! }); i++; j++; }
      else if (j >= midB.length || (i < midA.length && table[i + 1]![j]! >= table[i]![j + 1]!)) { edits.push({ op: "-", line: midA[i]! }); i++; }
      else { edits.push({ op: "+", line: midB[j]! }); j++; }
    }
  }
  edits.push(...a.slice(a.length - tail).map((line) => ({ op: " " as const, line })));
  return edits;
}

/** The changed lines with two lines of context, hunks apart marked by "…". */
function unifiedLines(edits: readonly Edit[]): string[] {
  const keep = new Array<boolean>(edits.length).fill(false);
  edits.forEach((edit, i) => {
    if (edit.op === " ") return;
    for (let k = Math.max(0, i - 2); k <= Math.min(edits.length - 1, i + 2); k++) keep[k] = true;
  });
  const lines: string[] = [];
  let gap = false;
  edits.forEach((edit, i) => {
    if (!keep[i]) { gap = lines.length > 0; return; }
    if (gap) { lines.push("…"); gap = false; }
    lines.push(`${edit.op} ${edit.line}`);
  });
  return lines;
}

/** Pretty JSON lines; two strings are compared as text, otherwise a string keeps its quotes so "1" and 1 differ. */
function pretty(value: unknown, asText: boolean): string[] {
  if (typeof value === "string") return (asText ? value : JSON.stringify(value)).split("\n");
  return (JSON.stringify(sortedCopy(value), null, 2) ?? "null").split("\n");
}
function sortedCopy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedCopy);
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedCopy(field(value, key))]));
  return value;
}

function delta(a: number | null, b: number | null): { delta: number | null; percent: number | null } {
  if (a === null || b === null) return { delta: null, percent: null };
  return { delta: b - a, percent: a === 0 ? null : ((b - a) / a) * 100 };
}

function toolCounts(calls: readonly DiffCall[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const call of calls) if (call.kind === "tool") counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  return counts;
}

function stateKeysChanged(a: RunSide, b: RunSide): string[] {
  if (a.state === undefined || b.state === undefined) return [];
  const keys = new Set([...Object.keys(a.state), ...Object.keys(b.state)]);
  return [...keys].sort().filter((key) => canonicalJson(Object.hasOwn(a.state!, key) ? field(a.state, key) : undefined)
    !== canonicalJson(Object.hasOwn(b.state!, key) ? field(b.state, key) : undefined)
    || Object.hasOwn(a.state!, key) !== Object.hasOwn(b.state!, key));
}

export function summaryOf(side: RunSide): Record<string, unknown> {
  return { id: side.id, status: side.status, entry: side.entry, models: side.models, durationMs: side.durationMs, tokens: side.tokens,
    costUsd: side.costUsd, modelCalls: side.modelCalls, toolCalls: side.toolCalls, live: side.live, contentLane: side.contentLane };
}
function callView(call: DiffCall | null): Record<string, unknown> | null {
  return call === null ? null : { kind: call.kind, name: call.name, ...(call.kind === "tool" ? { arguments: JSON.parse(call.arguments) as unknown } : { toolChoice: call.toolChoice }),
    status: call.status, output: call.output };
}

export interface RunsDiffResult {
  readonly equivalent: boolean;
  readonly report: Record<string, unknown>;
  readonly a: RunSide;
  readonly b: RunSide;
  readonly divergence: { index: number; a: DiffCall | null; b: DiffCall | null } | null;
  readonly outputEqual: boolean;
  readonly outputEdits: Edit[];
  readonly changedKeys: string[];
  readonly truncated: boolean;
  /** False when either run is off the local content lane: the server kept no tool arguments to compare. */
  readonly argumentsCompared: boolean;
  /** The runs ended with different statuses. */
  readonly statusDiffers: boolean;
}

export function compareRuns(a: RunSide, b: RunSide, maxSteps: number): RunsDiffResult {
  const divergence = firstDivergence(a.calls, b.calls, maxSteps);
  const truncated = divergence === null && (a.calls.length > maxSteps || b.calls.length > maxSteps);
  const outputEqual = canonicalJson(a.output) === canonicalJson(b.output);
  const asText = typeof a.output === "string" && typeof b.output === "string";
  const outputEdits = outputEqual ? [] : lineDiff(pretty(a.output, asText), pretty(b.output, asText));
  const changedKeys = stateKeysChanged(a, b);
  const countsA = toolCounts(a.calls), countsB = toolCounts(b.calls);
  const names = [...new Set([...countsA.keys(), ...countsB.keys()])].sort();
  const tools = {
    a: Object.fromEntries([...countsA].sort()), b: Object.fromEntries([...countsB].sort()),
    onlyA: names.filter((name) => !countsB.has(name)), onlyB: names.filter((name) => !countsA.has(name))
  };
  // A cut comparison, a run still running, or two runs that ended differently are never equivalent.
  const statusDiffers = a.status !== b.status;
  const argumentsCompared = a.contentLane === "local" && b.contentLane === "local";
  const equivalent = divergence === null && outputEqual && !truncated && !statusDiffers && !a.live && !b.live;
  const report = {
    a: summaryOf(a), b: summaryOf(b), argumentsCompared,
    delta: { durationMs: delta(a.durationMs, b.durationMs), tokens: delta(a.tokens, b.tokens), costUsd: delta(a.costUsd, b.costUsd),
      modelCalls: delta(a.modelCalls, b.modelCalls), toolCalls: delta(a.toolCalls, b.toolCalls) },
    firstDivergence: divergence === null ? null : { index: divergence.index, a: callView(divergence.a), b: callView(divergence.b) },
    tools, outputEqual, ...(outputEqual ? {} : { outputDiff: unifiedLines(outputEdits) }), stateKeysChanged: changedKeys,
    equivalent, callCounts: { a: a.calls.length, b: b.calls.length }, ...(truncated ? { truncatedAt: maxSteps } : {})
  };
  return { equivalent, report, a, b, divergence, outputEqual, outputEdits, changedKeys, truncated, argumentsCompared, statusDiffers };
}

/** The connection a read-only runs verb uses: flags, else OMEGA_RUNS_SERVER/OMEGA_RUNS_TOKEN_FILE, else the active profile. */
async function connect(options: DiffOptions, flagged: boolean): Promise<{ url: URL; token: string; path: string; raw: string }> {
  const envServer = env("OMEGA_RUNS_SERVER"), envFile = env("OMEGA_RUNS_TOKEN_FILE");
  let connection: ProfileConnection | undefined;
  let profileHomes: ProfileTokenHome[] = [];
  if (!flagged && envServer === undefined) ({ connection, profileHomes } = activeProfileConnection(envFile === undefined));
  const profileServer = connection !== undefined && Object.hasOwn(connection, "studioServer") ? ownField(connection, "studioServer") : undefined;
  const flagTier: ConnectionTier = { source: "flags", server: options.server, file: options.tokenFile };
  const envTier: ConnectionTier = { source: "environment", server: envServer, file: envFile };
  const profileTier: ConnectionTier = { source: "profile", server: profileServer,
    file: connection !== undefined && Object.hasOwn(connection, "tokenFile") ? ownField(connection, "tokenFile") : undefined };
  const { raw, tokenFile, source } = selectPair(flagged ? [flagTier] : envServer !== undefined ? [envTier] : [envTier, profileTier]);
  const url = serverUrl(raw);
  let token: string;
  try { token = (source === "profile" ? await readProfileTokenFile(tokenFile, { profileHomes }) : await readFile(tokenFile, "utf8")).trim(); }
  catch (error) {
    if (error instanceof ProfileTokenFileError) throw new UsageError(error.message);
    if (source !== "profile" && isUnreadableTokenFile(error)) throw new UsageError(unreadableTokenFileMessage(source === "flags" ? "--token-file" : "OMEGA_RUNS_TOKEN_FILE"));
    throw error;
  }
  requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
  let path = regExpReplace(url.pathname, /\/+$/, "");
  path = regExpReplace(path, /\/studio\/v1(?![\s\S])/, "");
  return { url, token, path, raw };
}

function money(value: number | null): string { return value === null ? "unpriced" : `$${value}`; }
function seconds(value: number | null): string { return value === null ? "-" : `${(value / 1000).toFixed(2)}s`; }
function change(d: { delta: number | null; percent: number | null }, format: (n: number) => string = String): string {
  if (d.delta === null) return "-";
  const sign = d.delta > 0 ? "+" : "";
  return `${sign}${format(d.delta)}${d.percent === null ? "" : ` (${d.percent > 0 ? "+" : ""}${d.percent.toFixed(1)}%)`}`;
}

export async function runsDiffCommand(args: readonly string[], io: RunsDiffIo): Promise<number> {
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined;
  // The bearer's spellings, then the credential values this process holds (environment and saved keys), in every output.
  const redact = (s: string) => maskForDisplay(bearerAll ? regExpReplace(maskKnownSecretSpellings(s, spellings), bearerAll, "[redacted]") : s);
  const human = (s: string, width = 320) => cutForDisplay(printable(redact(s)), width);
  const emit = (out: string) => {
    if (bearer && regExpTest(bearer, out)) throw new RemoteError("Run output withheld: it would contain the bearer token.");
    if (Buffer.byteLength(out, "utf8") > CAP) throw new RemoteError("Run output exceeds 1 MiB; nothing was written.");
    io.stdout(out);
  };
  try {
    const options = parseOptions(args);
    const { url, token, path, raw } = await connect(options, hasRunConnectionFlag(args));
    spellings = secretValueSpellings([token]);
    bearer = new RegExp(bearerSource(token)); bearerAll = new RegExp(bearer.source, "g");
    const get = async (id: string, tail: string, noun: string, optional = false): Promise<unknown> => {
      const target = new URL(url.href); target.search = ""; target.pathname = `${path}/studio/v1/runs/${encodeURIComponent(id)}${tail}`;
      try {
        return await request(target, token, { noun, timeoutMs: options.timeout * 1000, maxBytes: READ_CAP, ...(io.signal === undefined ? {} : { signal: io.signal }) });
      } catch (error) {
        if (optional) return undefined;
        if (error instanceof RemoteStatusError && error.status === 404) throw new UnreadableRun(`No run ${id} on the server.`);
        throw new UnreadableRun(error instanceof RemoteError ? error.message : `Run ${id} could not be read: the request failed, timed out, or returned invalid JSON.`);
      }
    };
    const load = async (id: string): Promise<RunSide> => {
      const run = await get(id, "", "Run");
      const tree = await get(id, "/trace-tree", "Run trace tree");
      const state = await get(id, "/state", "Run state", true);
      return readSide(id, run, tree, state);
    };
    const a = await load(options.ids[0]), b = await load(options.ids[1]);
    const result = compareRuns(a, b, options.maxSteps);
    if (options.json) {
      emit(jsonLine(result.report, token, redact));
      return result.equivalent ? 0 : 1;
    }
    emit(renderText(result, options, human));
    return result.equivalent ? 0 : 1;
  } catch (error) {
    const usage = error instanceof UsageError;
    const message = usage || error instanceof RemoteError ? error.message : "Run request failed, timed out, or returned invalid JSON; check the connection and token file.";
    io.stderr(`error: ${human(message)}\n`);
    return usage ? 2 : 3;
  }
}

export function renderText(result: RunsDiffResult, options: { readonly maxSteps: number; readonly showIo: boolean }, human: (s: string, width?: number) => string): string {
  const { a, b } = result;
  const report = result.report as { delta: Record<string, { delta: number | null; percent: number | null }>; tools: { a: Record<string, number>; b: Record<string, number>; onlyA: string[]; onlyB: string[] } };
  const out: string[] = [];
  const row = (label: string, left: string, right: string, d = "") => out.push(human(`  ${label.padEnd(12)} ${left.padEnd(28)} ${right.padEnd(28)} ${d}`.trimEnd()));
  out.push(human(`A ${a.id}   B ${b.id}`));
  if (a.live) out.push(`A is still running; compared as far as it got. A run still running is not called equivalent.`);
  if (b.live) out.push(`B is still running; compared as far as it got. A run still running is not called equivalent.`);
  if (result.statusDiffers) out.push(human(`The runs ended differently (A ${a.status}, B ${b.status}), so they are not called equivalent.`));
  out.push("Summary");
  row("", "A", "B", "delta");
  row("status", a.status, b.status);
  row("entry", a.entry ?? "-", b.entry ?? "-");
  row("models", a.models.join(", ") || "-", b.models.join(", ") || "-");
  row("duration", seconds(a.durationMs), seconds(b.durationMs), change(report.delta.durationMs!, (n) => `${(n / 1000).toFixed(2)}s`));
  row("tokens", String(a.tokens), String(b.tokens), change(report.delta.tokens!));
  row("cost", money(a.costUsd), money(b.costUsd), change(report.delta.costUsd!, (n) => `$${Number(n.toPrecision(6))}`));
  row("model calls", String(a.modelCalls), String(b.modelCalls), change(report.delta.modelCalls!));
  row("tool calls", String(a.toolCalls), String(b.toolCalls), change(report.delta.toolCalls!));
  if (a.contentLane !== "local" || b.contentLane !== "local") {
    out.push("Tool arguments and outputs are kept only on the local content lane; calls are compared by kind, tool name and the model's tool choice where they are missing.");
  }
  out.push("First divergence");
  const divergence = result.divergence;
  const describe = (call: DiffCall | null): string => {
    if (call === null) return "(no step: this run ended)";
    const detail = call.kind === "tool" ? `tool ${call.name} ${call.arguments}` : `model ${call.name}${call.toolChoice.length > 0 ? ` asked for ${call.toolChoice.join(", ")}` : " answered"}`;
    const shown = call.output === null ? "" : `  -> ${typeof call.output === "string" ? call.output : JSON.stringify(call.output)}`;
    return human(`${detail}${shown}`, 400);
  };
  if (divergence === null) {
    out.push(result.truncated ? `  no difference in the first ${options.maxSteps} steps (--max-steps); later steps were not compared, so the runs are not called equivalent${a.calls.length !== b.calls.length ? `. A has ${a.calls.length} steps and B has ${b.calls.length}` : ""}.` : `  none: the call sequences are the same (${a.calls.length} steps).`);
  } else {
    if (divergence.index > 0) out.push(`  same up to step ${divergence.index}`);
    out.push(`  step ${divergence.index + 1}  A: ${describe(divergence.a)}`);
    out.push(`  step ${divergence.index + 1}  B: ${describe(divergence.b)}`);
  }
  out.push("Tool calls");
  const names = [...new Set([...Object.keys(report.tools.a), ...Object.keys(report.tools.b)])].sort();
  if (names.length === 0) out.push("  (no tool calls)");
  for (const name of names) out.push(human(`  ${name}  A ${Object.hasOwn(report.tools.a, name) ? ownField(report.tools.a, name) : 0}  B ${Object.hasOwn(report.tools.b, name) ? ownField(report.tools.b, name) : 0}`));
  if (report.tools.onlyA.length > 0) out.push(human(`  only in A: ${report.tools.onlyA.join(", ")}`));
  if (report.tools.onlyB.length > 0) out.push(human(`  only in B: ${report.tools.onlyB.join(", ")}`));
  out.push(`Final output: ${result.outputEqual ? "equal" : "differ"}`);
  if (!result.outputEqual) {
    const lines = unifiedLines(result.outputEdits);
    for (const line of lines.filter((_, i) => i < OUTPUT_DIFF_LINES)) out.push(human(`  ${line}`, 400));
    if (lines.length > OUTPUT_DIFF_LINES) out.push(`  … ${lines.length - OUTPUT_DIFF_LINES} more lines not shown (use --json for the full diff).`);
  }
  out.push("State");
  if (a.state === undefined || b.state === undefined) out.push("  (state not available for both runs)");
  else if (result.changedKeys.length === 0) out.push("  no top-level key differs");
  else {
    out.push(human(`  keys that differ: ${result.changedKeys.join(", ")}`));
    if (options.showIo) {
      for (const key of result.changedKeys) {
        const show = (side: RunSide) => Object.hasOwn(side.state!, key) ? JSON.stringify(sortedCopy(field(side.state, key))) : "(absent)";
        out.push(human(`    ${key}  A: ${show(a)}`, 400));
        out.push(human(`    ${key}  B: ${show(b)}`, 400));
      }
    }
  }
  out.push(`Result: ${result.equivalent ? "equivalent" : "different"}${result.argumentsCompared ? ""
    : " (tool arguments were not compared: the server keeps them only on the local content lane)"}`);
  return `${out.join("\n")}\n`;
}
