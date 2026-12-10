/**
 * `omega trace list|get|export` against a Studio server, the remote half of trace-command.ts. Studio serves traces
 * under runs, so a run id is the key Studio reads by: `list` reads one GET /studio/v1/runs page, `get --run` the run's spans
 * (GET …/trace: ids, counts, labels and times, never content) or with `--tree` its trace tree (GET …/trace-tree), and
 * `export --run` writes the spans through the same converter the local export uses, or the tree's JSON. The
 * connection, transport, byte cap and bearer masking are the read-only Studio ones (studio-read-remote.ts).
 * `get <traceId>` and `export --trace-id <id>`, as the local commands spell them, first find the trace's run with
 * one GET /studio/v1/runs?traceId= page, then read it by run id.
 */
import { lstatSync } from "node:fs";
import { askOutcome, type JsonObject, type TraceEvent } from "@omega/core";
import {
  InvalidResponseError, RemoteError, RemoteStatusError, segment, studioReadCommand, UsageError, wholeOption, type StudioReadCommand, type StudioReadContext, type StudioReadIo
} from "./studio-read-remote.js";
import { readStudioRunWithAlias } from "./runs-remote.js";
import { ownField } from "./own-fields.js";
import { traceExportText } from "./trace-command.js";
import { askedByLine, askedByOf, askHandleOf, askStatusWords, COLLECTION_FAILURE_NEXT, collectionFailureWords, missingRunMessage, noTokenReports, openWaitWords, tokenWords, traceAskedLines, UNKNOWN_USAGE_COST } from "./run-trace-words.js";

const CONNECTION = "[--server <url> --token-file <path>]";
export const TRACE_REMOTE_USAGE = [
  `omega trace list [--status <status>] [--limit <n>] [--offset <n>] [--json] ${CONNECTION}`,
  `omega trace get <traceId>|--run <runId> [--tree] [--json] ${CONNECTION}`,
  `omega trace export --trace-id <id>|--run <runId> [--format jsonl|otlp|tree] [--out <new file>] ${CONNECTION}`
];
/** The environment pair, as the env reference spells it. */
export const TRACE_REMOTE_ENV = { server: "OMEGA_TRACES_SERVER", tokenFile: "OMEGA_TRACES_TOKEN_FILE" } as const;

/** Run statuses as `omega runs list` takes them; `waiting_for_input` is Studio's `waiting`. */
const RUN_STATUSES = ["queued", "running", "paused", "waiting", "interrupted", "succeeded", "failed", "cancelled"];
const SPAN_KINDS = ["run", "step", "model", "tool"];
const SPAN_STATUSES = ["running", "waiting", "paused", "succeeded", "failed", "cancelled", "interrupted", "not-run", "waited"];
const NODE_KINDS = ["step", "model", "tool", "wait"];
const MAX_ITEMS = 10000;

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? value[key] : undefined; }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function nullableText(value: unknown): value is string | null { return value === null || typeof value === "string"; }
function count(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function nullableNumber(value: unknown): value is number | null { return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0); }
function date(value: unknown): value is string { return text(value) && Number.isFinite(Date.parse(value)); }
function list(value: unknown, valid: (item: unknown) => boolean): value is unknown[] {
  return Array.isArray(value) && value.length <= MAX_ITEMS && value.every(valid);
}
function refuse(message: string): never { throw new InvalidResponseError(message); }

function runAgent(row: unknown): { readonly id: string; readonly name: string } | undefined {
  const agent = field(row, "agent"), id = field(agent, "id"), name = field(agent, "name");
  return text(id) && text(name) ? { id, name } : undefined;
}

function validRow(row: unknown): boolean {
  return text(field(row, "id")) && text(field(row, "workflowId")) && text(field(row, "status")) && date(field(row, "createdAt"))
    && date(field(row, "updatedAt")) && optionalString(row, "traceId") && (field(row, "agent") === undefined || runAgent(row) !== undefined);
}
/** Absent (an older server), or a string: Studio serves "" for a run that has not started, so it has no trace yet. */
function optionalString(value: unknown, key: string): boolean { return !object(value) || !Object.hasOwn(value, key) || typeof field(value, key) === "string"; }
/** The Studio traceId query's bound. */
const MAX_TRACE_ID = 256;
function validSpan(span: unknown): boolean {
  return text(field(span, "id")) && SPAN_KINDS.includes(field(span, "kind") as string) && typeof field(span, "name") === "string"
    && nullableText(field(span, "nodeId")) && nullableText(field(span, "parentId")) && text(field(span, "startedAt"))
    && nullableText(field(span, "endedAt")) && SPAN_STATUSES.includes(field(span, "status") as string) && nullableText(field(span, "detail"));
}
function validTokens(value: unknown): boolean {
  return count(field(value, "input")) && count(field(value, "output")) && count(field(value, "total"));
}
function validCost(value: unknown): boolean { return object(value) && nullableNumber(field(value, "usd")); }
function validNode(node: unknown): boolean {
  const kind = field(node, "kind");
  if (!(text(field(node, "id")) && NODE_KINDS.includes(kind as string) && nullableText(field(node, "parentId")) && typeof field(node, "nodeId") === "string"
    && text(field(node, "status")) && nullableText(field(node, "startedAt")) && nullableNumber(field(node, "durationMs")))) return false;
  if (kind === "step") return validTokens(field(node, "tokens")) && validCost(field(node, "cost"));
  if (kind === "model") return typeof field(field(node, "call"), "model") === "string" && validTokens(field(node, "tokens")) && validCost(field(node, "cost"));
  if (kind === "tool") return typeof field(field(node, "call"), "toolName") === "string";
  return typeof field(node, "waitKind") === "string";
}

/** GET /studio/v1/runs/{runId}/trace, checked: the asked run's spans, and its trace id when the server serves one. */
async function runTrace(context: StudioReadContext, runId: string, errorRunHint = false): Promise<ReturnType<typeof checkRunTrace>> {
  return checkRunTrace(await context.get(`/runs/${segment(runId)!}/trace`, undefined, { errorRunHint }), runId);
}
/** The checked answer of GET /studio/v1/runs/{runId}/trace (`omega trace ship` reads it with its own transport). */
export function checkRunTrace(answer: unknown, runId: string) {
  if (!(field(answer, "runId") === runId && optionalString(answer, "traceId") && count(field(answer, "events")) && list(field(answer, "spans"), validSpan))) {
    refuse("GET /studio/v1/runs/{runId}/trace answered without this run's spans. Check that the URL is an Omega Studio server.");
  }
  const askedBy = askedByOf(answer), askedRuns = field(answer, "askedRuns");
  return { traceId: field(answer, "traceId") as string | undefined, events: field(answer, "events") as number, spans: field(answer, "spans") as Record<string, unknown>[],
    ...(askedBy === undefined ? {} : { askedBy }), ...(Array.isArray(askedRuns) ? { askedRuns } : {}) };
}

/**
 * The run a trace id names: one GET /studio/v1/runs?traceId= page of up to 20. None, or more than one, exits 1 (the
 * latter naming up to 5 runs, so the line keeps its hint within the display cut, and `--run` can pick one); a row of
 * another trace means the server ignored the filter. A server without the filter refuses the query with 400.
 */
async function traceRun(context: StudioReadContext, traceId: string): Promise<string> {
  let page: unknown;
  try { page = await context.get("/runs", { traceId, limit: "20" }); }
  catch (error) {
    if (error instanceof RemoteStatusError && ownField(error, "status") === 400) {
      throw new RemoteError("This Studio server does not look runs up by trace id (HTTP 400); use --run <runId>.");
    }
    throw error;
  }
  const rows = field(page, "runs"), total = field(page, "total");
  if (!(list(rows, validRow) && rows.length <= 20 && count(total) && rows.length <= total && (rows.length > 0 || total === 0)
    && rows.every((row) => field(row, "traceId") === traceId))) {
    refuse("GET /studio/v1/runs?traceId= answered without the runs of that trace. Check that the URL is an Omega Studio server.");
  }
  if (total === 0) throw new RemoteError(`No run has trace ${traceId} (a run id goes in --run <runId>); see omega trace list.`);
  const ids = rows.slice(0, 5).map((row) => field(row, "id") as string);
  if (total === 1) return ids[0]!;
  throw new RemoteError(`Trace ${traceId} belongs to ${total} runs: ${ids.join(", ")}${total > ids.length ? ` and ${total - ids.length} more` : ""}; pick one with --run <runId>.`);
}

/** GET /studio/v1/runs/{runId}/trace-tree, checked. */
async function runTraceTree(context: StudioReadContext, runId: string, errorRunHint = false): Promise<Record<string, unknown>> {
  return checkTraceTree(await context.get(`/runs/${segment(runId)!}/trace-tree`, undefined, { errorRunHint }), runId);
}
function checkTraceTree(answer: unknown, runId: string): Record<string, unknown> {
  if (!(object(answer) && field(answer, "runId") === runId && text(field(answer, "status")) && typeof field(answer, "live") === "boolean"
    && nullableNumber(field(answer, "wallMs")) && count(field(answer, "modelCalls")) && count(field(answer, "toolCalls"))
    && validTokens(field(answer, "tokens")) && validCost(field(answer, "cost")) && list(field(answer, "nodes"), validNode))) {
    refuse("GET /studio/v1/runs/{runId}/trace-tree answered without this run's trace tree. Check that the URL is an Omega Studio server.");
  }
  return answer;
}

/**
 * The trace events a run's spans stand for, in core's trace event shape: one event per span, at its start, under the
 * run's trace id. Its label, status, node, parent, end and detail are the event's data, so the export converter
 * links parents and marks failed spans exactly as it does for a local trace file.
 */
export function traceEventsFromStudioSpans(runId: string, traceId: string, spans: readonly Record<string, unknown>[]): TraceEvent[] {
  return spans.map((span) => {
    const data: JsonObject = { name: field(span, "name") as string, status: field(span, "status") as string };
    for (const key of ["nodeId", "parentId", "endedAt", "detail"]) {
      const value = field(span, key);
      if (typeof value === "string") data[key] = value;
    }
    return { id: field(span, "id") as string, traceId, runId, kind: field(span, "kind") as TraceEvent["kind"], timestamp: field(span, "startedAt") as string, data };
  });
}

function duration(startedAt: unknown, endedAt: unknown): string {
  if (typeof endedAt !== "string" || typeof startedAt !== "string") return "open";
  const ms = Date.parse(endedAt) - Date.parse(startedAt);
  return Number.isFinite(ms) ? `${ms}ms` : "-";
}
function milliseconds(value: unknown): string { return typeof value === "number" ? `${value}ms` : "-"; }
function costWords(value: unknown, calls: unknown, tokens: unknown): string {
  if (noTokenReports(calls, tokens)) return UNKNOWN_USAGE_COST;
  const usd = field(value, "usd");
  return typeof usd === "number" ? `cost $${usd}` : "cost unpriced";
}
/** Milliseconds as seconds to a tenth ("3.0 s"). */
function seconds(ms: number): string { return `${(ms / 1000).toFixed(1)} s`; }

/** Children under their parents, depth first, each at its depth (at most 20); an unknown parent or a cycle starts a root. */
function nested<T>(items: readonly T[], id: (item: T) => string, parent: (item: T) => string | null): Array<readonly [T, number]> {
  const known = new Set(items.map(id)), children = new Map<string, T[]>(), roots: T[] = [];
  for (const item of items) {
    const up = parent(item);
    if (up !== null && up !== id(item) && known.has(up)) children.set(up, [...(children.get(up) ?? []), item]);
    else roots.push(item);
  }
  const ordered: Array<readonly [T, number]> = [], seen = new Set<string>();
  const visit = (item: T, depth: number): void => {
    if (seen.has(id(item))) return;
    seen.add(id(item)); ordered.push([item, Math.min(depth, 20)]);
    for (const child of children.get(id(item)) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  for (const item of items) visit(item, 0);
  return ordered;
}

/**
 * An ask_agent or ask_agent_result call's own outcome for its tree line: the agent asked, then how the ask went and its
 * code (`refused (ask_refused_by_target)`). Read from the call's `ask` (run state, kept on either content lane) or, from a
 * server that stamps none, from the kept result's own structured fields (core's askOutcome); never from message text
 * or arguments. Undefined for another tool, or a call with neither.
 */
function askWords(call: unknown): { readonly agent: string | null; readonly outcome: string } | undefined {
  const ask = askOf(call);
  if (ask === undefined || ask === null) {
    const agent = field(call, "askedAgentId");
    return field(call, "toolName") === "ask_agent" && field(call, "status") === "running" && text(agent) ? { agent, outcome: "running" } : undefined;
  }
  const status = field(ask, "status"), code = field(ask, "code"), agentId = field(ask, "agentId"), agentName = field(ask, "agentName");
  const agent = text(agentId) ? agentId : text(agentName) ? agentName : null;
  const collectedBy = field(ask, "collectedBy"), collector = field(collectedBy, "callId"), afterMs = field(collectedBy, "afterMs");
  // The configured wait, time to collection, and the tool's wall duration describe different intervals.
  const elapsed = nullableNumber(afterMs) && afterMs !== null ? `, ${seconds(afterMs)} after the ask` : "";
  const waited = [field(field(call, "askWait"), "timeoutMs"), field(ask, "timeoutMs"), field(field(call, "result"), "timeoutMs")]
    .find((ms): ms is number => ms !== null && nullableNumber(ms));
  const failure = collectionFailureWords(field(collectedBy, "status"));
  if (text(collector) && failure !== undefined) {
    const history = status !== "timed_out" ? "" : waited !== undefined ? ` · stopped waiting at ${seconds(waited)}` : " · ask wait timed out";
    return { agent, outcome: `${failure} in ${collector}${elapsed}${history}${COLLECTION_FAILURE_NEXT}` };
  }
  const by = text(collector) ? `collected by ${collector}${elapsed}` : undefined;
  // An open handle becomes collected. A poll also records that the ask was running when it checked.
  let words = askStatusWords(status)!;
  if (status === "timed_out") {
    if (by === undefined && field(ask, "open") === true) words = openWaitWords(field(call, "toolName") === "ask_agent" ? askHandleOf(call) : undefined);
    if (by !== undefined && waited !== undefined) words = `timed out after ${seconds(waited)}`;
  } else if (status === "open" && by !== undefined) {
    words = field(call, "toolName") === "ask_agent_result" ? "running" : "";
  }
  const coded = typeof code === "string" && code.length > 0 ? ` (${code})` : "";
  return { agent, outcome: by === undefined ? `${words}${coded}` : words === "" ? `${by}${coded}` : `${words}${coded} · ${by}` };
}

/** An ask_agent or ask_agent_result call's ask: its stamped `ask` with a known status, or else its kept result's outcome. */
function askOf(call: unknown): unknown {
  const toolName = field(call, "toolName");
  if (typeof toolName !== "string") return undefined;
  const ask = field(call, "ask");
  if (askStatusWords(field(ask, "status")) !== undefined) return ask;
  return resultOutcome(toolName, field(call, "result"));
}

/**
 * core's askOutcome of a kept result, with a limit stop's own `not_sent` result read as not sent too (an older server
 * kept a limit stop as `refused` with a limit code, which askOutcome reads as not sent).
 */
function resultOutcome(toolName: string, result: unknown): unknown {
  const outcome = askOutcome(toolName, result);
  if (outcome !== undefined || !object(result) || field(result, "status") !== "not_sent") return outcome;
  const read = askOutcome(toolName, { ...result, status: "done" });
  return read === undefined ? undefined : { ...read, status: "not_sent", open: false };
}

/** A live wait or recorded answer, matched by the server without printing the opaque handle. */
function collectionLine(node: unknown, call: unknown): string | undefined {
  const callId = field(call, "callId");
  if (field(call, "toolName") !== "ask_agent_result" || !text(callId)) return undefined;
  const collection = field(node, "collection"), sender = field(collection, "callId"), agent = field(collection, "agentName");
  const target = text(sender) ? `${text(agent) ? agent : "unknown agent"} (${sender})` : "unknown ask";
  const label = `tool ask_agent_result ${callId} -> ${target}`;
  if (field(node, "status") === "running") return `${label}  waiting for answer`;
  if (!text(sender) || field(askOf(call), "status") !== "done") return undefined;
  const ms = field(collection, "afterMs");
  const elapsed = typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? `, ${seconds(ms)} after the ask` : "";
  return `${label}  answered ${sender}${elapsed}`;
}

/** One line per node: kind, label, status, time, tokens and cost, excluding call content. */
function treeLine(node: unknown): string {
  const kind = field(node, "kind"), call = field(node, "call"), tokens = field(node, "tokens");
  const time = `${String(field(node, "status"))}  ${milliseconds(field(node, "durationMs"))}`;
  if (kind === "step") {
    const failed = field(node, "error") === null || field(node, "error") === undefined ? "" : "  error";
    const usage = tokenWords(field(node, "modelCalls"), tokens, String(field(tokens, "total")));
    return [`step ${String(field(node, "nodeId"))}#${String(field(node, "occurrence"))}`, time, usage, `${costWords(field(node, "cost"), field(node, "modelCalls"), tokens)}${failed}`].filter((part) => part !== undefined).join("  ");
  }
  if (kind === "model") {
    const usage = tokenWords(1, tokens, `${field(tokens, "input")}/${field(tokens, "output")}/${field(tokens, "total")}`);
    return `model ${String(field(call, "model"))}  ${time}  ${usage}  ${costWords(field(node, "cost"), 1, tokens)}`;
  }
  if (kind === "tool") {
    const collection = collectionLine(node, call);
    if (collection !== undefined) return collection;
    const ask = askWords(call);
    if (ask === undefined) return `tool ${String(field(call, "toolName"))}  ${time}`;
    const agent = ask.agent === null ? "" : ` → ${ask.agent}`;
    return `tool ${String(field(call, "toolName"))}${agent}  ${ask.outcome}  ${milliseconds(field(node, "durationMs"))}`;
  }
  const decision = field(node, "decision");
  return `wait ${String(field(node, "waitKind"))}  ${time}${typeof decision === "string" ? `  decision ${decision}` : ""}`;
}

/** The selected run is read directly; an unavailable record does not substitute another run's trace. */
async function readRun<T>(runId: string, read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    if (error instanceof RemoteStatusError && ownField(error, "status") === 404) throw new RemoteError(missingRunMessage(runId));
    throw error;
  }
}

function traceLinks(context: StudioReadContext, view: unknown, nodes: readonly unknown[] = []): string[] {
  const sent = new Map<string, unknown>(), handles = new Map<string, string | undefined>();
  for (const node of nodes) {
    if (field(node, "kind") !== "tool") continue;
    const call = field(node, "call"), callId = field(call, "callId");
    if (field(call, "toolName") !== "ask_agent" || !text(callId)) continue;
    // A bare call ID reused across steps does not identify which send produced the link.
    sent.set(callId, sent.has(callId) ? undefined : askOf(call));
    handles.set(callId, handles.has(callId) ? undefined : askHandleOf(call));
  }
  const asker = askedByLine(view), asked = traceAskedLines(view, sent, handles);
  if (asker !== undefined) asked.unshift(asker);
  return asked.map((line) => context.line(line));
}

const command: StudioReadCommand = {
  family: "trace",
  noun: "Trace",
  env: TRACE_REMOTE_ENV,
  usage: TRACE_REMOTE_USAGE,
  actions: {
    list: { values: ["--status", "--limit", "--offset"], switches: [] },
    get: { values: ["--run"], switches: ["--tree"], arguments: 1, argumentsOptional: true },
    export: { values: ["--run", "--trace-id", "--format", "--out"], switches: [] }
  },
  check(action, options, args) {
    if (action === "list") {
      const status = options.get("--status");
      if (status !== undefined && !RUN_STATUSES.includes(status) && status !== "waiting_for_input") {
        throw new UsageError(`--status must be one of ${RUN_STATUSES.join(", ")} or waiting_for_input.`);
      }
      wholeOption(options, "--limit", 100, 1, 1000, "--limit must be an integer from 1 to 1000 (default 100).");
      wholeOption(options, "--offset", 0, 0, Number.MAX_SAFE_INTEGER, "--offset must be a whole number, 0 or more (default 0).");
      return;
    }
    const runId = options.get("--run"), traceId = action === "get" ? args[0] : options.get("--trace-id");
    const traceKey = action === "get" ? "<traceId>" : "--trace-id <id>";
    if ((runId === undefined) === (traceId === undefined)) {
      throw new UsageError(`omega trace ${action} needs ${traceKey} or --run <runId>, not both (see omega trace list).`);
    }
    if (runId !== undefined && segment(runId) === undefined) throw new UsageError("Invalid --run id: it cannot be empty, '.' or '..', or longer than 4096 characters.");
    if (traceId !== undefined && (traceId.length === 0 || traceId.length > MAX_TRACE_ID)) {
      throw new UsageError(`Invalid trace id: it must be 1 to ${MAX_TRACE_ID} characters.`);
    }
    if (action !== "export") return;
    if (options.has("--json")) throw new UsageError("omega trace export writes its --format; it takes no --json.");
    const format = options.get("--format");
    if (format !== undefined && format !== "jsonl" && format !== "otlp" && format !== "tree") throw new UsageError("--format must be jsonl, otlp or tree.");
    const out = options.get("--out");
    let existing = false;
    if (out !== undefined) try { existing = lstatSync(out, { throwIfNoEntry: false }) !== undefined; } catch { existing = true; }
    if (existing) throw new UsageError("--out must name a new file; an existing path is refused.");
  },
  output(action, options) { return action === "export" ? options.get("--out") : undefined; },
  async run(action, context) {
    const { options } = context;
    if (action === "list") {
      const limit = wholeOption(options, "--limit", 100, 1, 1000, ""), offset = wholeOption(options, "--offset", 0, 0, Number.MAX_SAFE_INTEGER, "");
      const status = options.get("--status");
      const query: Record<string, string> = { limit: String(limit), offset: String(offset),
        ...(status === undefined ? {} : { status: status === "waiting_for_input" ? "waiting" : status }) };
      const page = await context.get("/runs", query);
      const rows = field(page, "runs"), total = field(page, "total"), next = field(page, "nextOffset");
      // Studio's page: total counts every match, and the cursor is the first match after this page, or null at the end.
      if (!(list(rows, validRow) && rows.length <= limit && count(total) && (next === null ? offset + rows.length >= total
        : count(next) && rows.length > 0 && next === offset + rows.length && next < total))) {
        refuse("GET /studio/v1/runs answered without a page of runs. Check that the URL is an Omega Studio server.");
      }
      // entryId names the entry the run ran (null for a run of none, or from a server that sends none).
      const shown = rows.map((row) => {
        const agent = runAgent(row);
        return { traceId: text(field(row, "traceId")) ? field(row, "traceId") : null, runId: field(row, "id"), status: field(row, "status"),
          startedAt: field(row, "createdAt"), workflowId: field(row, "workflowId"), entryId: text(field(row, "entryId")) ? field(row, "entryId") : null,
          ...(agent === undefined ? {} : { agent }) };
      });
      if (options.has("--json")) return context.json({ runs: shown, total, nextOffset: next });
      if (!shown.length) return `(no runs${offset > 0 ? ` at offset ${offset}` : ""})\n`;
      const lines = shown.map((row) => context.line(`${String(row.traceId ?? "-")}  ${String(row.runId)}  ${String(row.entryId ?? "-")}  ${context.clip(row.agent?.name ?? "-", 80)}  ${String(row.status)}  ${String(row.startedAt)}`));
      return ["TRACE  RUN  ENTRY  AGENT  STATUS  STARTED\n", ...lines, next === null ? "" : `More runs: use --offset ${String(next)}.\n`].join("");
    }
    const traceId = action === "get" ? context.arguments[0] : options.get("--trace-id");
    const requested = traceId === undefined ? options.get("--run")!
      : action === "get" && (traceId.startsWith("run_") || traceId.startsWith("workflow_run_")) ? traceId : await traceRun(context, traceId);
    const aliasLine = (id: string) => requested === id ? "" : context.line(`internal agent run ${requested} → workflow run ${id}`);
    if (action === "get" && !options.has("--tree")) {
      const { id: runId, value: trace } = await readStudioRunWithAlias(requested, (id) => runTrace(context, id, true));
      if (options.has("--json")) return context.json({ runId, ...trace, ...(runId === requested ? {} : { requestedRunId: requested }) });
      const lines = nested(trace.spans, (span) => field(span, "id") as string, (span) => field(span, "parentId") as string | null)
        .map(([span, depth]) => context.line(`${"  ".repeat(depth)}${String(field(span, "name"))}  ${String(field(span, "kind"))}  ${String(field(span, "status"))}  ${duration(field(span, "startedAt"), field(span, "endedAt"))}${typeof field(span, "detail") === "string" ? `  ${String(field(span, "detail"))}` : ""}`));
      const traced = text(trace.traceId) ? `  trace ${trace.traceId}` : "";
      return [aliasLine(runId), context.line(`run ${runId}${traced}  ${trace.events} events  ${trace.spans.length} spans`), ...lines, ...traceLinks(context, trace)].join("");
    }
    if (action === "get" || options.get("--format") === "tree") {
      if (action === "export") return context.json(await readRun(requested, () => runTraceTree(context, requested)));
      const { id: runId, value: tree } = await readStudioRunWithAlias(requested, (id) => runTraceTree(context, id, true));
      if (options.has("--json")) return context.json(runId === requested ? tree : { ...tree, requestedRunId: requested });
      const nodes = field(tree, "nodes") as unknown[], tokens = field(tree, "tokens");
      const calls = field(tree, "modelCalls"), usage = tokenWords(calls, tokens, String(field(tokens, "total")));
      const header = [
        `run ${runId}`, `${String(field(tree, "status"))}${field(tree, "live") === true ? " (live)" : ""}`, `wall ${milliseconds(field(tree, "wallMs"))}`,
        `model calls ${calls}`, `tool calls ${field(tree, "toolCalls")}`, usage, costWords(field(tree, "cost"), calls, tokens)
      ].filter((part) => part !== undefined).join("  ");
      const lines = nested(nodes, (node) => field(node, "id") as string, (node) => field(node, "parentId") as string | null)
        .map(([node, depth]) => context.line(`${"  ".repeat(depth)}${treeLine(node)}`));
      return [aliasLine(runId), context.line(header), ...lines, ...traceLinks(context, tree, nodes)].join("");
    }
    // jsonl or otlp: the run's spans under its trace id, through the local export's converter. The trace carries the
    // id; a server whose trace has no traceId field is asked for the run once. "" is a run that has not started yet.
    // The spans pass through the masked JSON first, so a bearer the server echoed is redacted before conversion.
    const runId = requested;
    const trace = await readRun(runId, () => runTrace(context, runId));
    let exportId = trace.traceId;
    if (exportId === undefined) {
      const run = await context.get(`/runs/${segment(runId)!}`);
      if (!(field(run, "id") === runId && typeof field(run, "traceId") === "string")) {
        refuse("GET /studio/v1/runs/{runId} answered without this run's trace id. Check that the URL is an Omega Studio server.");
      }
      exportId = field(run, "traceId") as string;
    }
    if (exportId === "") throw new RemoteError(`Run ${runId} has not started, so it has no trace to export yet.`);
    const masked = JSON.parse(context.json({ traceId: exportId, spans: trace.spans })) as { traceId: string; spans: Record<string, unknown>[] };
    const events = traceEventsFromStudioSpans(runId, masked.traceId, masked.spans);
    try { return traceExportText(events, options.get("--format") === "otlp" ? "otlp" : "jsonl"); }
    catch (error) { return refuse(error instanceof Error ? error.message.replace("Trace file", "The run's trace") : "The run's trace cannot be exported."); }
  }
};

/** Runs a remote trace action. Usage errors exit 2 before any read; transport and response errors exit 1. */
export function traceRemoteCommand(args: readonly string[], io: StudioReadIo = {}): Promise<number> {
  return studioReadCommand(command, args, io);
}
