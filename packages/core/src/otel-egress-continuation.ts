/**
 * Continuation batches, for the OTLP sink's default encoding only.
 *
 * A batch sent before its run ended (idle, at `maxTraceAgeMs`, or by a flush) leaves the run's
 * `run.started` (`workflow.started` and so on for a run that has none) and the start of each call still open kept here. The later batch that carries the
 * run's end event gets that start back, so the root span goes out again with the same trace id, span
 * id and parent, now finished; a call whose end arrives later is re-sent the same way with its real
 * duration. Re-sent spans carry `omega.trace.continuation: true`, and a re-sent root's timeline leaves
 * out the events an earlier batch already carried.
 *
 * What is kept is bounded:
 * - a slim copy of each start: its id, trace id, run id, kind, timestamp and the data fields its span
 *   reads (never prompt or other content, and never the event's attached detail);
 * - at most `bound` (the sink's `maxQueue`) starts per sink, oldest trace first;
 * - no start kept longer than the age limit the sink passes (four times its `maxTraceAgeMs`), checked
 *   after each batch it encodes;
 * - nothing after `forgetContinuations` (the sink's `close`).
 *
 * Internal: `otel-egress.ts` calls these; the package does not export them.
 */

import { closesModelCall, closesToolCall, leavesRun, otherRunOperation, updateOpenCalls } from "./trace-call-lifecycle.js";
import { traceEventSpanId, traceRunSpanId } from "./otel-genai-spans.js";
import type { OtlpSpan } from "./otel-export.js";
import type { JsonObject, TraceEvent } from "./types.js";

/** The data fields the root, model and tool span mappings read from a start; nothing else is kept. */
const KEPT_DATA_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "run.started": ["agentId", "agentName", "agentDescription", "sessionId", "traceParent"],
  "model.requested": [
    "turn", "model", "requestModel", "maxOutputTokens", "temperature", "topP", "providerId", "requiredModalities",
    "serverAddress", "serverPort"
  ],
  "tool.started": ["name", "callId", "toolDescription", "annotations"],
  "workflow.started": ["workflowId", "traceParent"], "simulation.started": ["scenarioId", "agentId"],
  "run.queued": ["agentId"], "run.dispatching": ["agentId"], "run.resumed": ["agentId", "previousStatus"],
  "agent.society.decision": ["type", "phase", "boundary", "societyId"], "subagent.started": ["subagentRunId", "profileId"]
};

interface ContinuationState {
  starts: Map<string, TraceEvent>;
  calls: TraceEvent[];
}

/** What one batch re-sends. */
export interface ContinuationBatch {
  readonly events: readonly TraceEvent[];
  /** Root span id to the kept events re-sent for that run, which its timeline leaves out. */
  readonly roots: ReadonlyMap<string, readonly TraceEvent[]>;
  /** Span ids of calls re-sent with their late end. */
  readonly calls: ReadonlySet<string>;
  /** Point spans of the re-sent starts (`run.queued`, `simulation.started`): an earlier batch carried them. */
  readonly carried: ReadonlySet<string>;
}

/** The limits on what a sink keeps, and its clock. */
export interface ContinuationLimits {
  /** Most starts kept per sink. */
  readonly bound: number;
  /** The sink's clock now, in milliseconds. */
  readonly now: number;
  /** A start kept this long, or longer, is forgotten. */
  readonly maxAgeMs: number;
}

const continuations = new WeakMap<object, Map<string, ContinuationState>>();
/** When each slim copy was first kept, on the sink's clock. */
const keptAt = new WeakMap<TraceEvent, number>();

/** The slim copy of a start the sink keeps; a copy already kept is returned as it is. */
function slimStart(event: TraceEvent, now: number): TraceEvent {
  if (keptAt.has(event)) return event;
  const data: JsonObject = {};
  for (const field of KEPT_DATA_FIELDS[event.kind] ?? []) {
    const value = Object.hasOwn(event.data, field) ? event.data[field] : undefined;
    if (value !== undefined) data[field] = value;
  }
  const slim: TraceEvent = {
    id: event.id,
    traceId: event.traceId,
    runId: event.runId,
    kind: event.kind,
    timestamp: event.timestamp,
    data
  };
  keptAt.set(slim, now);
  return slim;
}

function fresh(event: TraceEvent, limits: ContinuationLimits): boolean {
  return limits.now - (keptAt.get(event) ?? limits.now) < limits.maxAgeMs;
}

/**
 * Add the kept starts a batch ends to that batch, and keep the starts it leaves open.
 *
 * @returns The events to encode, and which spans of them are re-sent.
 */
export function continuationBatch(sink: object, batch: readonly TraceEvent[], limits: ContinuationLimits): ContinuationBatch {
  const traces = continuations.get(sink) ?? new Map<string, ContinuationState>();
  continuations.set(sink, traces);
  const resent: TraceEvent[] = [];
  const roots = new Map<string, TraceEvent[]>();
  const calls = new Set<string>(), carried = new Set<string>();
  for (const traceId of new Set(batch.map((event) => event.traceId))) {
    const own = batch.filter((event) => event.traceId === traceId);
    const prior: ContinuationState = traces.get(traceId) ?? { starts: new Map<string, TraceEvent>(), calls: [] };
    const late: TraceEvent[] = [];
    for (const call of prior.calls) {
      const closes = (event: TraceEvent): boolean => call.kind === "model.requested"
        ? closesModelCall(call, event)
        : closesToolCall(call, event);
      if (!own.some(closes)) continue;
      late.push(call);
      calls.add(traceEventSpanId(call));
    }
    for (const [runId, start] of prior.starts) {
      const ends = own.some((event) => leavesRun(start, event));
      if (!ends || own.some((event) => event.runId === runId && event.kind === "run.started")) continue;
      roots.set(traceRunSpanId(runId), [start, ...late.filter((call) => call.runId === runId)]);
      late.push(start);
      carried.add(traceEventSpanId(start));
    }
    // What stays kept: starts of runs that have not ended, and calls still open after this batch.
    const events = [...late, ...own].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const open = prior.calls.filter((call) => !late.includes(call));
    const starts = new Map(prior.starts);
    for (const event of events) {
      updateOpenCalls(open, event, events);
      if (event.kind === "run.started" || (otherRunOperation(event) !== undefined && !starts.has(event.runId))) starts.set(event.runId, event);
      const start = starts.get(event.runId);
      if (start !== undefined && event.kind !== "run.paused" && leavesRun(start, event)) starts.delete(event.runId);
    }
    traces.delete(traceId);
    const kept: ContinuationState = {
      starts: new Map([...starts].map(([runId, start]) => [runId, slimStart(start, limits.now)])),
      calls: open.map((call) => slimStart(call, limits.now))
    };
    if (kept.starts.size > 0 || kept.calls.length > 0) traces.set(traceId, kept);
    resent.push(...late);
  }
  forgetOld(traces, limits);
  return { events: resent.length === 0 ? batch : [...resent, ...batch], roots, calls, carried };
}

/** Drop starts kept too long, then the oldest traces' starts past the bound. */
function forgetOld(traces: Map<string, ContinuationState>, limits: ContinuationLimits): void {
  let held = 0;
  for (const [traceId, state] of [...traces]) {
    for (const [runId, start] of [...state.starts]) {
      if (!fresh(start, limits)) state.starts.delete(runId);
    }
    state.calls = state.calls.filter((call) => fresh(call, limits));
    if (state.starts.size === 0 && state.calls.length === 0) traces.delete(traceId);
    else held += state.starts.size + state.calls.length;
  }
  for (const [traceId, state] of traces) {
    if (held <= Math.max(1, limits.bound)) break;
    held -= state.starts.size + state.calls.length;
    traces.delete(traceId);
  }
}

/** Mark a re-sent span (before the allowlist, which may withhold the mark) and trim a re-sent root's timeline. */
export function continuationSpan(span: OtlpSpan, continued: ContinuationBatch): OtlpSpan {
  const carried = continued.roots.get(span.spanId);
  if (carried === undefined && !continued.calls.has(span.spanId)) return span;
  const pending = (carried ?? []).map((event) => `omega.${event.kind}@${isoNanos(event.timestamp)}`);
  const isFresh = (entry: { readonly name: string; readonly timeUnixNano: string }): boolean => {
    const index = pending.indexOf(`${entry.name}@${entry.timeUnixNano}`);
    if (index < 0) return true;
    pending.splice(index, 1);
    return false;
  };
  return {
    ...span,
    attributes: [...span.attributes, { key: "omega.trace.continuation", value: { boolValue: true } }],
    ...(carried !== undefined && span.events !== undefined ? { events: span.events.filter(isFresh) } : {})
  };
}

/** Forget every start a sink kept. */
export function forgetContinuations(sink: object): void {
  continuations.delete(sink);
}

/** The slim starts a sink keeps now, for tests. */
export function retainedContinuationEvents(sink: object): TraceEvent[] {
  const traces = continuations.get(sink);
  if (traces === undefined) return [];
  return [...traces.values()].flatMap((state) => [...state.starts.values(), ...state.calls]);
}

/** The OTLP span-event time `toOtelSpans` gives an ISO timestamp. */
function isoNanos(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? "0" : (BigInt(ms) * 1_000_000n).toString();
}
