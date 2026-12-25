import { writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { ownField, regExpExec, regExpReplace, regExpTest } from "./own-fields.js";
import { captureProfileRequester, profileConnection } from "./chat/profiles.js";
import { TRACE_SHIP_USAGE, traceShipCommand } from "./trace-ship.js";
import { TRACE_REMOTE_ENV, TRACE_REMOTE_USAGE, traceRemoteCommand } from "./trace-remote.js";
import {
  createLearningArtifactPlanFromCommunicationTraceReview,
  learningArtifactPlanToJson,
  parseAgentSpec,
  reviewCommunicationTrace,
  summarizeCommunicationTrace,
  traceEventSpanId,
  type AgentSpec,
  type CommunicationTraceReviewOptions,
  type JsonObject,
  type TraceEvent
} from "@omega/core";

export interface TraceCommandIo {
  readonly stdout: {
    write(chunk: string): unknown;
  };
  /** Remote diagnostics; process.stderr when absent. Local errors stay on stdout, as they always have. */
  readonly stderr?: {
    write(chunk: string): unknown;
  };
}

export async function traceCommand(args: readonly string[], io: TraceCommandIo = { stdout: process.stdout }): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printTraceHelp(io);
    return 0;
  }

  if (command === "list" || command === "get" || command === "export") {
    const mode = traceMode(commandArgs);
    if (mode === "conflict") {
      io.stdout.write("error: --trace-file reads a local trace file; do not combine it with --server or --token-file\n");
      return 2;
    }
    if (mode === "remote") {
      const stderr = Object.hasOwn(io, "stderr") ? ownField(io, "stderr") : undefined;
      return traceRemoteCommand([command, ...commandArgs], {
        stdout: (text) => void io.stdout.write(text),
        stderr: (text) => void (stderr ?? process.stderr).write(text)
      });
    }
    return traceInspect(command, commandArgs, io);
  }

  if (command === "ship") {
    const stderr = Object.hasOwn(io, "stderr") ? ownField(io, "stderr") : undefined;
    const sleep = Object.hasOwn(io, "sleep") ? ownField(io, "sleep") : undefined;
    return traceShipCommand(commandArgs, {
      stdout: (text) => void io.stdout.write(text),
      stderr: (text) => void (stderr ?? process.stderr).write(text),
      ...(typeof sleep === "function" ? { sleep: sleep as (ms: number) => Promise<void> } : {})
    });
  }

  if (command === "communication-review" || command === "review" || command === "communication") {
    return traceCommunicationReview(commandArgs, io, true);
  }

  if (command === "communication-summary" || command === "summary") {
    return traceCommunicationReview(commandArgs, io, false);
  }

  throw new Error(`Unknown trace command: ${command}`);
}

function hasConnectionFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === "--server" || arg.startsWith("--server=") || arg === "--token-file" || arg.startsWith("--token-file="));
}

/**
 * Local with --trace-file, exactly as before; otherwise remote when a Studio connection is named: a connection flag,
 * either OMEGA_TRACES_* variable, or an active profile with a Studio server. With none, the local command runs on
 * OMEGA_TRACE_FILE, else ./.omega/trace.json when it exists (defaultTraceFile), else asks for --trace-file.
 */
function traceMode(args: readonly string[]): "local" | "remote" | "conflict" {
  const remoteFlag = hasConnectionFlag(args);
  if (args.includes("--trace-file") || args.some((arg) => arg.startsWith("--trace-file="))) return remoteFlag ? "conflict" : "local";
  if (remoteFlag || Object.hasOwn(process.env, TRACE_REMOTE_ENV.server) || Object.hasOwn(process.env, TRACE_REMOTE_ENV.tokenFile)) return "remote";
  const snapshot = { ...process.env };
  try {
    const requester = captureProfileRequester(snapshot);
    const connection = profileConnection(snapshot, requester.name, requester);
    return connection !== undefined && Object.hasOwn(connection, "studioServer") && ownField(connection, "studioServer") !== undefined ? "remote" : "local";
  } catch { return "local"; }
}

async function traceCommunicationReview(args: readonly string[], io: TraceCommandIo, includeReview: boolean): Promise<number> {
  const traceFilePath = valueAfter(args, "--trace-file") ?? valueAfter(args, "--file") ?? positional(args)[0];
  if (traceFilePath === undefined) {
    throw new Error("Usage: omega trace communication-review --trace-file .omega/traces.json [--trace-id trace] [--check] [--json]");
  }
  const requestedTraceId = valueAfter(args, "--trace-id") ?? valueAfter(args, "--id");
  const sourceEvents = await readTraceEvents(traceFilePath);
  const events = requestedTraceId === undefined
    ? sourceEvents
    : sourceEvents.filter((event) => event.traceId === requestedTraceId);
  const options = communicationReviewOptionsFromArgs(args);
  const summary = summarizeCommunicationTrace(events, {
    ...(options.limitItems !== undefined ? { limitItems: options.limitItems } : {})
  });
  const review = reviewCommunicationTrace(events, options);
  const planTraceId = communicationReviewTraceId(events, requestedTraceId);
  const planRunId = communicationReviewRunId(events, valueAfter(args, "--run-id"));
  const workflowId = valueAfter(args, "--workflow-id");
  const releaseId = valueAfter(args, "--release-id");
  const ownerId = valueAfter(args, "--owner-id");
  const tags = stringListValue(valueAfter(args, "--tags"));
  const artifactPlan = includeReview && shouldPlanLearningArtifacts(args)
    ? createLearningArtifactPlanFromCommunicationTraceReview(
      await communicationReviewAgentFromArgs(args),
      review,
      {
        ...(planTraceId !== undefined ? { traceId: planTraceId } : {}),
        ...(planRunId !== undefined ? { runId: planRunId } : {}),
        ...(workflowId !== undefined ? { workflowId } : {}),
        ...(releaseId !== undefined ? { releaseId } : {}),
        ...(ownerId !== undefined ? { ownerId } : {}),
        ...(hasFlag(args, "--include-optional-artifacts") ? { includeOptionalArtifacts: true } : {}),
        metadata: {
          source: "omega-cli",
          sourceKind: "communication_trace_review",
          ...(tags.length > 0 ? { tags } : {})
        }
      }
    )
    : undefined;
  const artifactPlanPath = valueAfter(args, "--learning-artifact-plan-out") ?? valueAfter(args, "--artifact-plan-out");
  if (artifactPlan !== undefined && artifactPlanPath !== undefined) {
    await writeFile(artifactPlanPath, `${JSON.stringify(learningArtifactPlanToJson(artifactPlan), null, 2)}\n`, "utf8");
  }
  const output: Record<string, unknown> = {
    action: includeReview ? "trace.communication_review" : "trace.communication_summary",
    path: traceFilePath,
    ...(requestedTraceId !== undefined ? { traceId: requestedTraceId } : {}),
    events: events.length,
    summary,
    ...(includeReview ? { review } : {}),
    ...(artifactPlan !== undefined ? { artifactPlan: learningArtifactPlanToJson(artifactPlan) } : {}),
    ...(artifactPlanPath !== undefined ? { artifactPlanPath } : {})
  };

  if (hasFlag(args, "--json")) {
    io.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } else if (includeReview) {
    printCommunicationReview(output, io);
  } else {
    printCommunicationSummary(output, io);
  }

  return includeReview && hasFlag(args, "--check") && !review.ready ? 1 : 0;
}

async function readTraceEvents(traceFilePath: string): Promise<TraceEvent[]> {
  const raw = await readJsonInput(traceFilePath, "omega trace");
  const events = Array.isArray(raw)
    ? raw
    : isJsonObject(raw) && Array.isArray(raw.events)
      ? raw.events
      : isJsonObject(raw) && Array.isArray(raw.traceEvents)
        ? raw.traceEvents
        : undefined;
  if (events === undefined) {
    throw new Error(`Trace file must be a JSON array or object with events: ${traceFilePath}`);
  }
  return events.map((event, index) => parseTraceEvent(event, traceFilePath, index));
}

function parseTraceEvent(value: unknown, traceFilePath: string, index: number): TraceEvent {
  if (!isJsonObject(value)) {
    throw new Error(`Trace event ${index} in ${traceFilePath} must be an object.`);
  }
  const kind = stringValue(value.kind);
  if (kind === undefined) {
    throw new Error(`Trace event ${index} in ${traceFilePath} is missing kind.`);
  }
  const traceId = stringValue(value.traceId) ?? stringValue(value.trace_id) ?? "trace";
  const runId = stringValue(value.runId) ?? stringValue(value.run_id) ?? traceId;
  return {
    id: stringValue(value.id) ?? `${traceId}:${index + 1}`,
    traceId,
    runId,
    kind: kind as TraceEvent["kind"],
    timestamp: stringValue(value.timestamp) ?? new Date(0).toISOString(),
    data: isJsonObject(value.data) ? value.data : {}
  };
}

function communicationReviewOptionsFromArgs(args: readonly string[]): CommunicationTraceReviewOptions {
  const limitItems = positiveIntegerValue(valueAfter(args, "--limit-items"));
  const minPeers = positiveIntegerValue(valueAfter(args, "--min-peers"));
  const minRoutes = positiveIntegerValue(valueAfter(args, "--min-routes"));
  const maxRouteEvents = positiveIntegerValue(valueAfter(args, "--max-route-events"));
  const maxWarningItems = positiveIntegerValue(valueAfter(args, "--max-warning-items"));
  const minEvidenceDensity = numberValue(valueAfter(args, "--min-evidence-density"));
  return {
    ...(limitItems !== undefined ? { limitItems } : {}),
    ...(minPeers !== undefined ? { minPeers } : {}),
    ...(minRoutes !== undefined ? { minRoutes } : {}),
    ...(minEvidenceDensity !== undefined ? { minEvidenceDensity } : {}),
    ...(maxRouteEvents !== undefined ? { maxRouteEvents } : {}),
    ...(maxWarningItems !== undefined ? { maxWarningItems } : {}),
    ...optionalBooleanFlag(args, "--require-context-leases", "--no-require-context-leases", "requireContextLeases"),
    ...optionalBooleanFlag(args, "--require-commitments", "--no-require-commitments", "requireCommitments"),
    ...optionalBooleanFlag(args, "--require-governance", "--no-require-governance", "requireGovernance")
  };
}

function printCommunicationReview(output: Record<string, unknown>, io: TraceCommandIo): void {
  const review = output.review as JsonObject;
  const summary = output.summary as JsonObject;
  io.stdout.write(`Communication review: ${review.status} score=${review.score}\n`);
  io.stdout.write(`Events: ${output.events}; protocol items: ${summary.total}; peers: ${(summary.peers as readonly unknown[]).length}; routes: ${(summary.edges as readonly unknown[]).length}\n`);
  const actions = review.actions as readonly JsonObject[];
  if (actions.length > 0) {
    io.stdout.write(`Actions: ${actions.map((action) => `${action.kind}:${action.severity}`).join(", ")}\n`);
  }
  if (output.artifactPlan !== undefined) {
    const artifactPlan = output.artifactPlan as JsonObject;
    const items = artifactPlan.items as readonly JsonObject[];
    io.stdout.write(`Learning artifact plan: ${items.length} item(s)${output.artifactPlanPath !== undefined ? ` -> ${output.artifactPlanPath}` : ""}\n`);
  }
}

function printCommunicationSummary(output: Record<string, unknown>, io: TraceCommandIo): void {
  const summary = output.summary as JsonObject;
  const counts = summary.counts as JsonObject;
  io.stdout.write(`Communication summary: ${summary.total} protocol items\n`);
  io.stdout.write(`Messages: ${counts.messages}; tasks: ${counts.tasks}; leases: ${counts.leases}; commitments: ${counts.commitments}; negotiations: ${counts.negotiations}\n`);
  io.stdout.write(`Peers: ${(summary.peers as readonly string[]).join(", ") || "none"}\n`);
}

function printTraceHelp(io: TraceCommandIo): void {
  io.stdout.write(`omega trace

Commands:
  omega trace list --trace-file <path> [--limit <n>] [--offset <n>] [--json]
  omega trace get <traceId> --trace-file <path> [--json]
  omega trace export --trace-file <path> [--trace-id <id>] [--format jsonl|otlp] [--out <new file>]
${TRACE_REMOTE_USAGE.map((line) => `  ${line}`).join("\n")}
  ${TRACE_SHIP_USAGE}
  omega trace communication-review --trace-file .omega/traces.json [--trace-id trace] [--require-context-leases] [--learning-artifact-plan-out plan.json] [--check] [--json]
  omega trace communication-summary --trace-file .omega/traces.json [--trace-id trace] [--json]

Trace files may be a JSON array of trace events or an object with an events array.
Without --trace-file, list, get and export read OMEGA_TRACE_FILE, else ./.omega/trace.json when it exists, unless a Studio
server is named (below); a server is keyed by trace id (get <traceId>, export --trace-id) or run id (--run).
Studio get accepts run_ and workflow_run_ IDs in place of <traceId>. A trace id that names no run exits 1, and one that
names several exits 1 naming up to 5 of them.
The connection is a matched pair of
--server and --token-file, then ${TRACE_REMOTE_ENV.server} and ${TRACE_REMOTE_ENV.tokenFile}, then the active profile's
Studio server and token. --trace-file with a connection flag is refused. Remote get shows spans or, with --tree, steps
and calls with model, tokens, latency and cost. The asked-run backlink can include the masked question.

An OTLP export names each span by its Studio name (a node, model or tool), keeps its kind as the omega.kind attribute,
ends it at its endedAt, and derives span ids from the run and span ids, so runs sharing a trace id never collide.

omega trace ship sends the traces of the Studio runs in a time window to an OTLP/HTTP collector. The window is on a run's
createdAt (--since, default 1h, to --until); windows must tile, so cron or CI passes aligned absolute --since <iso>
--until <iso> that end at least the longest run time before now. Without --status only finished runs (succeeded, failed,
cancelled) are shipped; unfinished ones are named, not shipped, and do not fail the ship. It POSTs OTLP JSON to
--otlp-endpoint (https, or http to a loopback host; /v1/traces when the URL has no path; redirects are never followed),
--batch runs per request (each under 4 MiB), retried on 429, 502, 503, 504, network errors and timeouts. Headers come
from --header-file, "Name: value" lines in a file only its owner can read (chmod 600); values are never printed. It reads
the runs connection (--server and --token-file, OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE, or the active profile) and
refuses OMEGA_TRACES_SERVER or OMEGA_TRACES_TOKEN_FILE without OMEGA_RUNS_SERVER. Exit 0 when every selected run
shipped; 1 when a batch failed or is unverified, spans were rejected, a run was skipped, --max-runs cut the window, or a
report line was withheld (--dry-run sends nothing and exits 1 only on a run it would skip); 2 for usage; 3 when the Studio
server was unreadable before the collector accepted anything.
`);
}

function positional(args: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined || arg.startsWith("--")) {
      if (arg !== undefined && flagConsumesValue(arg) && args[index + 1] !== undefined) {
        index += 1;
      }
      continue;
    }
    values.push(arg);
  }
  return values;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function shouldPlanLearningArtifacts(args: readonly string[]): boolean {
  return hasFlag(args, "--plan-learning-artifacts") ||
    hasFlag(args, "--learning-artifacts") ||
    valueAfter(args, "--learning-artifact-plan-out") !== undefined ||
    valueAfter(args, "--artifact-plan-out") !== undefined;
}

async function communicationReviewAgentFromArgs(args: readonly string[]): Promise<AgentSpec> {
  const agentFile = valueAfter(args, "--agent-file");
  if (agentFile !== undefined) {
    return parseAgentSpec(await readJsonInput(agentFile, "omega trace"));
  }
  const id = valueAfter(args, "--agent-id") ?? valueAfter(args, "--agent") ?? "communication-review-agent";
  return {
    id,
    name: valueAfter(args, "--agent-name") ?? "Communication Review Agent",
    instructions: "Convert multi-agent communication reviews into governed learning artifacts.",
    model: valueAfter(args, "--model") ?? "echo"
  };
}

function communicationReviewTraceId(events: readonly TraceEvent[], requestedTraceId: string | undefined): string | undefined {
  if (requestedTraceId !== undefined) {
    return requestedTraceId;
  }
  const traceIds = uniqueStrings(events.map((event) => event.traceId));
  return traceIds.length === 1 ? traceIds[0] : undefined;
}

function communicationReviewRunId(events: readonly TraceEvent[], requestedRunId: string | undefined): string | undefined {
  if (requestedRunId !== undefined) {
    return requestedRunId;
  }
  const runIds = uniqueStrings(events.map((event) => event.runId));
  return runIds.length === 1 ? runIds[0] : undefined;
}

function optionalBooleanFlag<T extends string>(args: readonly string[], yes: string, no: string, key: T): { readonly [K in T]?: boolean } {
  if (hasFlag(args, yes)) {
    return { [key]: true } as { readonly [K in T]?: boolean };
  }
  if (hasFlag(args, no)) {
    return { [key]: false } as { readonly [K in T]?: boolean };
  }
  return {};
}

function stringListValue(value: string | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function positiveIntegerValue(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer, received: ${value}`);
  }
  return parsed;
}

function numberValue(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected a number, received: ${value}`);
  }
  return parsed;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function flagConsumesValue(flag: string): boolean {
  return ![
    "--json",
    "--check",
    "--require-context-leases",
    "--no-require-context-leases",
    "--require-commitments",
    "--no-require-commitments",
    "--require-governance",
    "--no-require-governance"
  ].includes(flag);
}

async function traceInspect(command: "list" | "get" | "export", args: readonly string[], io: TraceCommandIo): Promise<number> {
  const fail = (code: number, message: string) => { io.stdout.write(`error: ${cutForDisplay(message, 240)}\n`); return code; };
  const validId = (id: string | undefined) => id !== undefined && id.length > 0 && !id.startsWith("--") && !regExpTest(/[\s\x00-\x1f\x7f]/, id);
  const id = command === "get" ? args[0] : undefined;
  if (command === "get" && !validId(id)) return fail(2, "get needs a non-empty <traceId> without whitespace or control characters");
  const allowed = ["--trace-file", ...(command === "list" ? ["--limit", "--offset", "--json"] : command === "get" ? ["--json"] : ["--trace-id", "--format", "--out"])];
  const options = new Map<string, string>();
  for (let i = command === "get" ? 1 : 0; i < args.length; i += 1) {
    const flag = args[i]!;
    if (!allowed.includes(flag) || options.has(flag)) return fail(2, `Unknown or duplicate option: ${flag}`);
    const value = flag === "--json" ? "true" : args[++i];
    if (value === undefined || !value.trim() || value.startsWith("--")) return fail(2, `${flag} needs a value`);
    options.set(flag, value);
  }
  const file = options.get("--trace-file") ?? defaultTraceFile();
  if (file === undefined) return fail(2, "--trace-file needs a <path>");
  for (const flag of ["--limit", "--offset"]) {
    const raw = options.get(flag);
    if (raw !== undefined && (!regExpTest(/^\d+$/, raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < (flag === "--limit" ? 1 : 0))) {
      return fail(2, `${flag} must be a ${flag === "--limit" ? "positive" : "non-negative"} safe integer`);
    }
  }
  const format = options.get("--format") ?? "jsonl";
  if (format !== "jsonl" && format !== "otlp") return fail(2, "--format must be jsonl or otlp");
  const requestedId = id ?? options.get("--trace-id");
  if (requestedId !== undefined && !validId(requestedId)) return fail(2, "--trace-id must be non-empty without whitespace or control characters");
  const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  try {
    const source = await readTraceEvents(file);
    const events = requestedId === undefined ? source : source.filter((event) => event.traceId === requestedId);
    if (requestedId !== undefined && events.length === 0) return fail(1, `No trace ${requestedId} in ${file}`);
    if (command === "export") {
      const text = traceExportText(events, format);
      const destination = options.get("--out");
      if (destination === undefined) io.stdout.write(text);
      else await writeFile(destination, text, { encoding: "utf8", flag: "wx" });
      return 0;
    }
    if (events.some((event) => !Number.isFinite(Date.parse(event.timestamp)))) return fail(1, "Trace file contains an invalid timestamp");
    events.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || compareId(a.id, b.id));
    if (command === "get") {
      const shown = events.slice(0, 500);
      const remaining = events.length - shown.length;
      if (options.has("--json")) io.stdout.write(`${JSON.stringify({ traceId: requestedId, events: shown, remaining }, null, 2)}\n`);
      else printLocalEvents(events, source, shown.length, io);
      return 0;
    }
    const groups = new Map<string, TraceEvent[]>();
    for (const event of events) {
      const group = groups.get(event.traceId) ?? [];
      group.push(event); groups.set(event.traceId, group);
    }
    // Index agents across trace ids for linked workflow steps and asked runs.
    const runAgents = new Map<string, TraceAgent>();
    for (const event of events) {
      const agent = event.kind === "run.started" ? traceAgent(event) : undefined;
      if (agent !== undefined && !runAgents.has(event.runId)) runAgents.set(event.runId, agent);
    }
    const whoByTrace = new Map<string, string>();
    const traces = [...groups].map(([traceId, group]) => {
      const { fields, words } = traceWho(group, runAgents);
      whoByTrace.set(traceId, words);
      const firstTimestamp = group[0]!.timestamp, lastTimestamp = group[group.length - 1]!.timestamp;
      const kinds = new Set(group.map((event) => event.kind));
      const hasError = group.some(traceEventHasError);
      const hasAvailabilityTransition = kinds.has("tool.withdrawn") || kinds.has("tool.restored");
      return { traceId, eventCount: group.length, firstTimestamp, lastTimestamp,
        durationMs: Date.parse(lastTimestamp) - Date.parse(firstTimestamp), kinds: [...kinds],
        ...(hasError || !hasAvailabilityTransition ? { hasError } : {}), ...fields };
    }).sort((a, b) => Date.parse(b.firstTimestamp) - Date.parse(a.firstTimestamp) || compareId(a.traceId, b.traceId));
    const offset = Number(options.get("--offset") ?? 0), limit = options.get("--limit");
    const page = traces.slice(offset, limit === undefined ? undefined : offset + Number(limit));
    if (options.has("--json")) io.stdout.write(`${JSON.stringify({ traces: page }, null, 2)}\n`);
    else for (const row of page) {
      io.stdout.write(`${cutForDisplay(row.traceId, 80)}  ${whoByTrace.get(row.traceId)!}  ${row.eventCount} events  ${cutForDisplay(row.firstTimestamp, 40)} .. ${cutForDisplay(row.lastTimestamp, 40)}  ${row.durationMs}ms  ${cutForDisplay(row.kinds.join(", "), 80)}${row.hasError === undefined ? "" : `  error=${row.hasError}`}\n`);
    }
    return 0;
  } catch (error) {
    return fail(1, error instanceof Error ? error.message : String(error));
  }
}

function dataField(data: JsonObject, key: string): unknown { return Object.hasOwn(data, key) ? data[key] : undefined; }

function shownRunId(id: string): string { return cutForDisplay(regExpReplace(maskForDisplay(id), /[\p{C}\p{Zl}\p{Zp}]/gu, " "), 128); }

/**
 * Look up the root workflow for an agent run: workflow.step.finished names the agent run as runtimeRunId,
 * and workflow.started links any nested workflow to its parent. A server keeps the root workflow run.
 */
function workflowRootLookup(events: readonly TraceEvent[]): (agentRunId: string) => string | undefined {
  const workflowOf = new Map<string, string>(), parents = new Map<string, unknown>();
  for (const event of events) {
    if (event.kind === "workflow.started") parents.set(event.runId, dataField(event.data, "parentWorkflowRunId"));
    if (event.kind !== "workflow.step.finished") continue;
    const runtimeRunId = stringValue(dataField(event.data, "runtimeRunId"));
    if (runtimeRunId !== undefined && runtimeRunId !== event.runId && !workflowOf.has(runtimeRunId)) workflowOf.set(runtimeRunId, event.runId);
  }
  return (agentRunId) => {
    const seen = new Set<string>();
    let run = workflowOf.get(agentRunId);
    while (run !== undefined && parents.has(run) && !seen.has(run)) {
      const parent = parents.get(run);
      if (parent === undefined) return run;
      seen.add(run);
      run = stringValue(parent);
    }
    return undefined;
  };
}

// Link runs without printing ask content. With a mapping, lead with the enclosing workflow;
// without one, the asking agent run may itself be available on the server.
function askEventLink(event: TraceEvent, rootWorkflowOf: (agentRunId: string) => string | undefined): string {
  const received = event.kind === "agent.ask.received";
  if (!received && event.kind !== "agent.ask.finished") return "";
  const id = stringValue(dataField(event.data, received ? "fromRunId" : "toRunId"));
  if (id === undefined) return "";
  if (!received) return `  asked run ${shownRunId(id)}`;
  const workflow = rootWorkflowOf(id);
  const internal = `internal agent run: ${shownRunId(id)}`;
  return workflow === undefined
    ? `  asking internal agent run: ${shownRunId(id)}; this file does not name an enclosing workflow run`
    : `  asking workflow run (use with --run on the server): ${shownRunId(workflow)} · ${internal}`;
}

/** An agent's id and name as recorded in the trace, each null when absent. */
interface TraceAgent { readonly id: string | null; readonly name: string | null }
function traceAgent(event: TraceEvent): TraceAgent | undefined {
  const id = stringValue(dataField(event.data, "agentId")) ?? null, name = stringValue(dataField(event.data, "agentName")) ?? null;
  return id === null && name === null ? undefined : { id, name };
}
/** The agent that asked an asked run, from its agent.ask.received: the asking agent, its name (from its run's run.started), run and trace. */
interface TraceAsker { readonly agentId: string | null; readonly agentName: string | null; readonly runId: string | null; readonly traceId: string | null }
/**
 * The trace list identity comes from the first named run, the first named workflow, and any recorded asker.
 * A workflow that starts before or with the agent leads the label. Its step or delegation can identify an agent
 * whose run is on a separate trace.
 */
function traceWho(group: readonly TraceEvent[], runAgents: ReadonlyMap<string, TraceAgent>): {
  fields: { agent?: TraceAgent; workflowId?: string; askedBy?: TraceAsker }; words: string
} {
  let agent: TraceAgent | undefined, askedBy: TraceAsker | undefined;
  let agentStartedAt: number | undefined;
  let workflow: { id: string; start: TraceEvent } | undefined;
  for (const event of group) {
    if (agent === undefined && event.kind === "run.started") {
      agent = traceAgent(event);
      if (agent !== undefined) agentStartedAt = Date.parse(event.timestamp);
    }
    if (workflow === undefined && event.kind === "workflow.started") {
      const id = stringValue(dataField(event.data, "workflowId"));
      if (id !== undefined) workflow = { id, start: event };
    }
    if (askedBy === undefined && event.kind === "agent.ask.received") {
      const runId = stringValue(dataField(event.data, "fromRunId")) ?? null;
      askedBy = { agentId: stringValue(dataField(event.data, "fromAgentId")) ?? null, agentName: (runId === null ? undefined : runAgents.get(runId)?.name) ?? null,
        runId, traceId: stringValue(dataField(event.data, "fromTraceId")) ?? null };
    }
  }
  const workflowLead = workflow !== undefined && (agentStartedAt === undefined || Date.parse(workflow.start.timestamp) <= agentStartedAt) ? workflow : undefined;
  if (workflowLead !== undefined) agent ??= workflowTraceAgent(group, workflowLead.start.runId, runAgents);
  const fields = { ...(agent === undefined ? {} : { agent }), ...(workflow === undefined ? {} : { workflowId: workflow.id }), ...(askedBy === undefined ? {} : { askedBy }) };
  const agentWords = agent === undefined ? undefined : cutForDisplay(agent.name ?? agent.id ?? "", 80);
  const who = workflowLead !== undefined ? `workflow ${cutForDisplay(workflowLead.id, 80)}${agentWords === undefined ? "" : `, ${agentWords}`}` : agentWords ?? "-";
  return { fields, words: whoWords(who, askedBy) };
}

function workflowTraceAgent(group: readonly TraceEvent[], workflowRunId: string, runAgents: ReadonlyMap<string, TraceAgent>): TraceAgent | undefined {
  let stepAgent: TraceAgent | undefined;
  const delegations: TraceAgent[] = [];
  for (const event of group) {
    if (event.runId !== workflowRunId) continue;
    if (event.kind === "workflow.step.finished" && stepAgent === undefined) {
      const runtimeRunId = stringValue(dataField(event.data, "runtimeRunId"));
      const runtimeAgent = runtimeRunId === undefined ? undefined : runAgents.get(runtimeRunId);
      const id = stringValue(dataField(event.data, "agentId")) ?? runtimeAgent?.id ?? null;
      const name = runtimeAgent?.id != null && runtimeAgent.id !== id ? null : runtimeAgent?.name ?? null;
      if (id !== null || name !== null) stepAgent = { id, name };
    } else if (event.kind === "agent.task.delegated") {
      const task = dataField(event.data, "task");
      const target = isJsonObject(task) ? dataField(task, "to") : undefined;
      if (!isJsonObject(target)) continue;
      const id = stringValue(dataField(target, "agentId")) ?? null;
      const name = stringValue(dataField(target, "name")) ?? null;
      if (id !== null || name !== null) delegations.push({ id, name });
    }
  }
  const agent = stepAgent ?? delegations[0];
  if (agent === undefined || agent.name !== null) return agent;
  return { id: agent.id, name: delegations.find((target) => target.id === agent.id && target.name !== null)?.name ?? null };
}
/** Adds the asking agent and trace to the trace list's identity column when a trace records an ask. */
function whoWords(who: string, asker: TraceAsker | undefined): string {
  if (asker === undefined) return who;
  const by = asker.agentName ?? asker.agentId ?? (asker.runId === null ? "another agent" : `run ${asker.runId}`);
  return `${who}, asked by ${cutForDisplay(by, 80)}${asker.traceId === null ? "" : ` in trace ${cutForDisplay(asker.traceId, 80)}`}`;
}
function traceParentId(event: TraceEvent): string | undefined {
  return stringValue(dataField(event.data, "parentId")) ?? stringValue(dataField(event.data, "parent_id"));
}
function traceEventHasError(event: TraceEvent): boolean {
  return regExpTest(/(?:^|[._])(?:error|failed)(?:$|[._])/, event.kind) || Boolean(dataField(event.data, "error")) || isFailedStatus(dataField(event.data, "status"));
}

/**
 * The text `omega trace export` writes for these events: one JSON line per event (jsonl), or one OpenTelemetry
 * OTLP/JSON request (otlp). Local and remote exports share it, so the same events give the same bytes.
 * Throws on a timestamp OTLP cannot carry.
 */
export function traceExportText(events: readonly TraceEvent[], format: "jsonl" | "otlp"): string {
  if (format === "jsonl") return events.map((event) => `${JSON.stringify(event)}\n`).join("");
  const hash = (value: string, bytes: number) => createHash("sha256").update(value).digest().subarray(0, bytes).toString("hex");
  // A span id is the event id within its run: runs that share a trace id (a run started under a caller's traceparent)
  // reuse ids such as step:plan:1, and must not collide in one backend trace.
  const spanId = (event: TraceEvent, id: string) => hash(`${event.runId}\u0000${id}`, 8);
  // A traced() span names its parent by the span id core gives that event; only a parent in this export can be linked.
  const eventsBySpanId = new Map<string, TraceEvent>();
  for (const event of events) {
    const key = `${event.runId}\u0000${traceEventSpanId(event)}`;
    if (!eventsBySpanId.has(key)) eventsBySpanId.set(key, event);
  }
  const spans = events.map((event) => {
    const start = otlpNanos(event.timestamp);
    if (start === undefined) throw new Error("Trace file contains an invalid timestamp: OTLP export needs RFC 3339 with at most nanosecond precision");
    if (start < 0n || start > OTLP_MAX_NANOS) throw new Error("Trace file contains a timestamp outside the OTLP range (1970 to 2554)");
    const time = start.toString();
    // The span ends at its endedAt when that is a valid time no earlier than its start; otherwise it is an instant.
    const endedAt = stringValue(dataField(event.data, "endedAt"));
    const end = endedAt === undefined ? undefined : otlpNanos(endedAt);
    let startTime = time;
    let endTime = end !== undefined && end >= start && end <= OTLP_MAX_NANOS ? end.toString() : time;
    // A traced() span (span.custom only, as core's exporter reads it) runs from its own startTime to its endTime, when
    // both are valid times in order and the end is no later than the event, which core records when the span ends.
    const traced = event.kind === "span.custom";
    const tracedStartText = traced ? stringValue(dataField(event.data, "startTime")) : undefined;
    const tracedEndText = traced ? stringValue(dataField(event.data, "endTime")) : undefined;
    const tracedStart = tracedStartText === undefined ? undefined : otlpNanos(tracedStartText);
    const tracedEnd = tracedEndText === undefined ? undefined : otlpNanos(tracedEndText);
    if (tracedStart !== undefined && tracedEnd !== undefined && tracedStart >= 0n && tracedStart <= tracedEnd && tracedEnd <= start) {
      startTime = tracedStart.toString();
      endTime = tracedEnd.toString();
    }
    const attributes: { key: string; value: Record<string, string | number | boolean> }[] = [];
    for (const [key, value] of Object.entries(event.data)) {
      if (attributes.length === 61) break; // 64 in all, with the three Omega identifiers below
      if (key === "omega.trace_id" || key === "omega.event_id" || key === "omega.kind") continue;
      if (typeof value === "string") attributes.push({ key, value: { stringValue: value } });
      else if (typeof value === "boolean") attributes.push({ key, value: { boolValue: value } });
      else if (typeof value === "number" && Number.isFinite(value)) {
        attributes.push({ key, value: Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value } });
      }
    }
    attributes.push({ key: "omega.trace_id", value: { stringValue: event.traceId } },
      { key: "omega.event_id", value: { stringValue: event.id } }, { key: "omega.kind", value: { stringValue: event.kind } });
    const parent = traceParentId(event);
    const tracedParentName = traced ? stringValue(dataField(event.data, "parentSpanId")) : undefined;
    const named = parent === undefined && tracedParentName !== undefined
      ? eventsBySpanId.get(`${event.runId}\u0000${tracedParentName}`) : undefined;
    const tracedParent = named === event ? undefined : named; // a span is never its own parent
    // The span is named by its own name (a node, model or tool name); its kind stays the omega.kind attribute.
    return { traceId: hash(event.traceId, 16), spanId: spanId(event, event.id),
      ...(parent !== undefined ? { parentSpanId: spanId(event, parent) }
        : tracedParent !== undefined ? { parentSpanId: spanId(tracedParent, tracedParent.id) } : {}), name: stringValue(dataField(event.data, "name")) ?? event.kind,
      startTimeUnixNano: startTime, endTimeUnixNano: endTime, attributes,
      ...(traceEventHasError(event) ? { status: { code: 2 } } : {}) };
  });
  return `${JSON.stringify({ resourceSpans: [{
    resource: { attributes: [{ key: "service.name", value: { stringValue: "omega" } }] },
    scopeSpans: [{ scope: { name: "omega" }, spans }]
  }] })}\n`;
}

/** The largest OTLP time: unsigned 64-bit nanoseconds since the epoch. */
const OTLP_MAX_NANOS = 18446744073709551615n;
/**
 * Exact nanoseconds under one strict grammar: RFC 3339 date-time with an optional 1-9 digit fraction and a zone (Z, z or
 * an offset). Anything else is undefined rather than left to Date.parse, which drops sub-ms digits.
 */
function otlpNanos(timestamp: string): bigint | undefined {
  const parts = regExpExec(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?([Zz]|[+-]\d{2}:?\d{2})$/, timestamp);
  if (parts === null || parts[0] !== timestamp) return undefined;
  const wholeSeconds = Date.parse(`${parts[1]!}${parts[3]!.toUpperCase()}`);
  if (!Number.isFinite(wholeSeconds)) return undefined;
  return BigInt(wholeSeconds) * 1_000_000n + BigInt((parts[2] ?? "").padEnd(9, "0"));
}

/**
 * A failed or error status in any letter case, as a string only: an object or array status is not one, and is never coerced.
 * Broader on purpose than core's own exporter, which marks a span.custom an error only for the exact "ERROR".
 */
function isFailedStatus(status: unknown): boolean {
  if (typeof status !== "string") return false;
  const lower = status.toLowerCase();
  return lower === "error" || lower === "failed";
}

/** `  file_read`, `  file_read ok`, `  shell failed` or `  shell not run, a person answered instead` after a tool step's kind; else empty. */
function toolStepLabel(event: TraceEvent, shown: (value: string, max: number) => string = traceText): string {
  if (!event.kind.startsWith("tool.")) return "";
  const name = stringValue(dataField(event.data, "name"));
  if (name === undefined) return "";
  const ok = dataField(event.data, "ok");
  const outcome = event.kind === "tool.finished" && typeof ok === "boolean" ? (!ok ? " failed" : dataField(event.data, "reviewerResponded") === true ? " not run, a person answered instead" : " ok") : "";
  return `  ${shown(name, 80)}${outcome}`;
}

import { displayText } from "./display-cut.js";

/**
 * The local trace file when no --trace-file is given and no Studio connection is named: OMEGA_TRACE_FILE when it is
 * set, else ./.omega/trace.json when it exists, the file the docs' line-mode chat writes with
 * OMEGA_TRACE_FILE=.omega/trace.json. Undefined otherwise, so the usage error stays as it was.
 */
function defaultTraceFile(): string | undefined {
  const fromEnvironment = Object.hasOwn(process.env, "OMEGA_TRACE_FILE") ? ownField(process.env, "OMEGA_TRACE_FILE") : undefined;
  if (typeof fromEnvironment === "string" && fromEnvironment.trim().length > 0) return fromEnvironment.trim();
  const local = path.join(".omega", "trace.json");
  return existsSync(local) ? local : undefined;
}

import { existsSync } from "node:fs";
import path from "node:path";

/**
 * A trace field for the text view of `trace get`: normalised first ({@link normalisedForDisplay} deletes the invisible
 * characters and escape sequences that could split a value), then credential-shaped text masked WHOLE (a trace file may
 * come from another machine, whose values this one has not registered), then masked for registered values and cut by
 * {@link displayText}, so no masked value or leading part of one prints. `--json` prints the events as read.
 */
function traceText(value: string, max: number): string {
  return displayText(redactSecretsInText(normalisedForDisplay(value)), { max });
}

import { redactSecretsInText } from "@omega/core";
import { normalisedForDisplay } from "./display-cut.js";

/**
 * {@link traceText} for one `trace get` call: the registered-value masker's environment read is made once
 * (display-cut.ts displayTextMasker) and shared by every field the call shows; each field is normalised, masked for
 * credential shapes and masked and cut as {@link traceText} does it.
 */
function traceTextMasker(): (value: string, max: number) => string {
  const shown = displayTextMasker();
  return (value, max) => shown(redactSecretsInText(normalisedForDisplay(value)), { max });
}

import { displayTextMasker } from "./display-cut.js";

function localSpan(event: TraceEvent) {
  if (event.kind !== "span.custom") return undefined;
  const field = (key: string) => stringValue(dataField(event.data, key));
  const id = field("spanId"), name = field("name"), status = field("status");
  const duration = dataField(event.data, "durationMs");
  if (!id || !name || !status || typeof duration !== "number" || !Number.isFinite(duration)) return undefined;
  const startTime = field("startTime") ?? "";
  const start = Date.parse(startTime);
  const nanos = (otlpNanos(startTime) ?? 0n) % 1_000_000n;
  return { id, name, status, duration, parent: field("parentSpanId"),
    start: Number.isFinite(start) ? start : Date.parse(event.timestamp) - duration,
    subMs: Number((nanos + 1_000_000n) % 1_000_000n) / 1_000_000 };
}

function localEventLine(
  event: TraceEvent,
  span: ReturnType<typeof localSpan>,
  shown: (value: string, max: number) => string,
  rootWorkflowOf: (agentRunId: string) => string | undefined,
): string {
  if (span) return `${shown(span.name, 80)}  ${shown(span.status, 80)}  ${span.duration} ms`;
  return `${shown(event.id, 80)}  ${shown(event.timestamp, 40)}  ${shown(event.kind, 80)}${toolStepLabel(event, shown)}${askEventLink(event, rootWorkflowOf)}`;
}

function printLocalEvents(events: TraceEvent[], source: readonly TraceEvent[], limit: number, io: TraceCommandIo): void {
  const spans = new Map<TraceEvent, NonNullable<ReturnType<typeof localSpan>>>();
  const spanEvents = new Map<string, string>();
  for (const event of events) {
    const span = localSpan(event);
    if (span) { spans.set(event, span); spanEvents.set(span.id, event.id); }
  }
  const ids = new Set(events.map((event) => event.id));
  const children = new Map<string, TraceEvent[]>(), roots: TraceEvent[] = [];
  for (const event of events) {
    const spanParent = spans.get(event)?.parent;
    const parent = (spanParent === undefined ? undefined : spanEvents.get(spanParent)) ?? traceParentId(event);
    if (parent === undefined || parent === event.id || !ids.has(parent)) roots.push(event);
    else {
      const group = children.get(parent);
      if (group) group.push(event);
      else children.set(parent, [event]);
    }
  }
  // Sort siblings, not flattened rows: a grandchild's indentation must identify its own parent.
  if (spans.size) {
    const start = (event: TraceEvent) => spans.get(event)?.start ?? Date.parse(event.timestamp);
    const subMs = (event: TraceEvent) => spans.get(event)?.subMs ?? 0;
    const compareStart = (a: TraceEvent, b: TraceEvent) => start(a) - start(b) + subMs(a) - subMs(b);
    roots.sort(compareStart);
    for (const group of children.values()) group.sort(compareStart);
  }
  type Row = { event: TraceEvent; depth: number };
  const ordered: Row[] = [], visited = new Set<string>();
  const visit = (root: TraceEvent) => {
    if (visited.has(root.id) || ordered.length >= limit) return;
    const stack: Row[] = [{ event: root, depth: 0 }];
    while (stack.length && ordered.length < limit) {
      const row = stack.pop()!;
      if (visited.has(row.event.id)) continue;
      visited.add(row.event.id);
      ordered.push(row);
      const group = children.get(row.event.id) ?? [];
      for (let i = group.length - 1; i >= 0; i--) stack.push({ event: group[i]!, depth: row.depth + 1 });
    }
  };
  for (const root of roots) visit(root);
  for (const event of events) visit(event);
  const rootWorkflowOf = workflowRootLookup(source);
  const shown = traceTextMasker();
  for (const { event, depth } of ordered) {
    io.stdout.write(`${"  ".repeat(Math.min(depth, 20))}${localEventLine(event, spans.get(event), shown, rootWorkflowOf)}\n`);
  }
  if (events.length > ordered.length) io.stdout.write(`+${events.length - ordered.length} more\n`);
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonInput } from "./run-spec-file.js";
