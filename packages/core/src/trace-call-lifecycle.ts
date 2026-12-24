/** Shared call pairing for the idle-flush guard and the GenAI span mapping. Pure: no I/O. */
import { callIdOf, isSameToolCall } from "./tool-call-pairing.js";
import type { JsonObject, JsonValue, TraceEvent } from "./types.js";

export function isRunTerminalEvent(event: TraceEvent): boolean {
  return event.kind === "run.finished" || event.kind === "run.failed" || event.kind === "run.cancelled" ||
    event.kind === "workflow.finished" || event.kind === "workflow.failed";
}

export function closesModelCall(started: TraceEvent, event: TraceEvent): boolean {
  if (event.runId !== started.runId || event.timestamp < started.timestamp) return false;
  return isRunTerminalEvent(event) ||
    ((event.kind === "model.responded" || event.kind === "model.stream.failed") &&
      event.data.turn === started.data.turn);
}

/** A stream retraction supersedes earlier failures, just as collectModelStream resets its error. */
export function findModelCallEnd(started: TraceEvent, events: readonly TraceEvent[]): TraceEvent | undefined {
  return modelCallEndFrom(started, events, events.indexOf(started) + 1);
}

/** `findModelCallEnd`'s scan, starting at `from`. */
function modelCallEndFrom(started: TraceEvent, events: readonly TraceEvent[], from: number): TraceEvent | undefined {
  let failure: TraceEvent | undefined;
  for (let index = from; index < events.length; index += 1) {
    const event = events[index]!;
    if (event.runId !== started.runId || event.timestamp < started.timestamp) continue;
    if (closesModelCall(started, event)) {
      if (event.kind !== "model.stream.failed") return failure ?? event;
      failure ??= event;
    } else if (event.kind === "model.stream.retracted" && event.data.turn === started.data.turn) {
      failure = undefined;
    }
  }
  return failure;
}

export function closesToolCall(started: TraceEvent, event: TraceEvent): boolean {
  if (event.runId !== started.runId || event.timestamp < started.timestamp) return false;
  return isRunTerminalEvent(event) ||
    (event.kind === "tool.finished" && isSameToolCall(started.data, event.data));
}

/** The end of each call started in one event list, as the scans over that whole list find it. */
export interface CallEndIndex {
  /** Same result as `findModelCallEnd(started, events)`. */
  modelCallEnd(started: TraceEvent): TraceEvent | undefined;
  /** Same result as `events.find((event) => closesToolCall(started, event))`, throws included. */
  toolCallEnd(started: TraceEvent): TraceEvent | undefined;
}

/**
 * Groups, in one pass over `events`, the events that can end a call, by run (and tool `callId`). A lookup
 * reads only its run's candidates, in list order, and keeps every check of `findModelCallEnd` and
 * `closesToolCall`: the groups only skip events those checks reject without reading their data.
 */
export function indexCallEnds(events: readonly TraceEvent[]): CallEndIndex {
  // First index of each event, as `events.indexOf` gives it.
  const positions = new Map<TraceEvent, number>();
  // Per run: the events findModelCallEnd's scan acts on. Per request: that list and where its scan starts.
  const modelEnds = new Map<string, TraceEvent[]>();
  const modelScans = new Map<TraceEvent, { readonly ends: readonly TraceEvent[]; readonly from: number }>();
  // Per run: every run terminal and tool.finished; those of them that can close a call with any call id
  // (terminals, and tool.finished without a call id); and per call id, the tool.finished events carrying it.
  const toolEnds = new Map<string, TraceEvent[]>();
  const anyCallEnds = new Map<string, TraceEvent[]>();
  const callIdEnds = new Map<string, Map<string, TraceEvent[]>>();
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    const first = !positions.has(event);
    if (first) positions.set(event, index);
    const terminal = isRunTerminalEvent(event);
    if (terminal || event.kind === "model.responded" || event.kind === "model.stream.failed" ||
        event.kind === "model.stream.retracted") {
      listIn(modelEnds, event.runId).push(event);
    } else if (event.kind === "model.requested" && first) {
      const ends = listIn(modelEnds, event.runId);
      modelScans.set(event, { ends, from: ends.length });
    }
    if (terminal || event.kind === "tool.finished") {
      listIn(toolEnds, event.runId).push(event);
      const callId = terminal ? undefined : callIdOf((event.data as JsonObject | undefined)?.callId);
      if (callId === undefined) {
        listIn(anyCallEnds, event.runId).push(event);
      } else {
        let byCallId = callIdEnds.get(event.runId);
        if (byCallId === undefined) {
          byCallId = new Map();
          callIdEnds.set(event.runId, byCallId);
        }
        listIn(byCallId, callId).push(event);
      }
    }
  }
  return {
    modelCallEnd(started) {
      const scan = modelScans.get(started);
      return scan === undefined ? findModelCallEnd(started, events) : modelCallEndFrom(started, scan.ends, scan.from);
    },
    toolCallEnd(started) {
      const closes = (event: TraceEvent) => closesToolCall(started, event);
      const callId = callIdOf((started.data as JsonObject | undefined)?.callId);
      if (callId === undefined) return toolEnds.get(started.runId)?.find(closes);
      // Only events with this call id or none can close it. Both lists are in list order: walk them
      // together, in that order, and stop at the first that closes it, as the scan does.
      const sameId = callIdEnds.get(started.runId)?.get(callId) ?? [];
      const anyId = anyCallEnds.get(started.runId) ?? [];
      let sameAt = 0;
      let anyAt = 0;
      while (sameAt < sameId.length || anyAt < anyId.length) {
        const takeSame = anyAt >= anyId.length ||
          (sameAt < sameId.length && positions.get(sameId[sameAt]!)! < positions.get(anyId[anyAt]!)!);
        const candidate = takeSame ? sameId[sameAt++]! : anyId[anyAt++]!;
        if (closes(candidate)) return candidate;
      }
      return undefined;
    }
  };
}

function listIn(lists: Map<string, TraceEvent[]>, key: string): TraceEvent[] {
  let list = lists.get(key);
  if (list === undefined) {
    list = [];
    lists.set(key, list);
  }
  return list;
}

/**
 * Retain call starts until their own end arrives. Tool failures/denials use tool.finished (ok:false),
 * sometimes without a start; stream failures can be reported twice. Neither may close another call.
 * Non-streaming errors, aborts and failures during bookkeeping may only have a run-terminal event:
 * that event releases every call of its run, leaving calls of other runs in the trace alone.
 * A retraction restores a failed request from the buffered history without reopening completed runs.
 */
export function updateOpenCalls(openCalls: TraceEvent[], event: TraceEvent, events: readonly TraceEvent[]): void {
  if (isRunTerminalEvent(event)) {
    for (let index = openCalls.length - 1; index >= 0; index -= 1) {
      if (openCalls[index]!.runId === event.runId) openCalls.splice(index, 1);
    }
  } else if (event.kind === "model.requested" || event.kind === "tool.started") {
    openCalls.push(event);
  } else if (event.kind === "model.stream.retracted") {
    for (let index = events.indexOf(event) - 1; index >= 0; index -= 1) {
      const candidate = events[index]!;
      if (candidate.runId !== event.runId) continue;
      if (isRunTerminalEvent(candidate)) break;
      if (candidate.data.turn !== event.data.turn) continue;
      if (candidate.kind === "model.responded") break;
      if (candidate.kind === "model.requested") {
        if (!openCalls.includes(candidate)) openCalls.push(candidate);
        break;
      }
    }
  } else {
    const index = openCalls.findIndex((started) => started.kind === "model.requested"
      ? closesModelCall(started, event)
      : closesToolCall(started, event));
    if (index >= 0) openCalls.splice(index, 1);
  }
}

/**
 * The runs that have no `run.started`: what the top span of each is called, by the event that starts it. An eval suite
 * is not among them: the span mapping gives it its own root. A run that only waits in a queue has not started.
 */
export function otherRunOperation(event: TraceEvent): string | undefined {
  switch (event.kind) {
    case "workflow.started": return "invoke_workflow";
    case "simulation.started": return "simulation";
    case "optimization.started":
    case "optimization.generate.started": return "optimization";
    case "run.queued":
    case "run.dispatching": return "durable_run";
    // An agent run records `run.resumed` too, inside the run its `run.started` opened.
    case "run.resumed": return own(event, "previousStatus") === undefined ? undefined : "durable_run";
    // A society that records its phases, and a command subagent with no parent run, are runs of their own.
    case "agent.society.decision": return societyPhase(event, "started") && event.runId === event.traceId ? "society" : undefined;
    case "subagent.started": return own(event, "subagentRunId") === event.runId ? "subagent" : undefined;
    case "subagent.refused": return own(event, "sessionId") === event.runId ? "subagent" : undefined;
    default: return undefined;
  }
}

/** Whether `event` is that boundary of a society's outermost phase: the whole task, or its execution. */
function societyPhase(event: TraceEvent, boundary: "started" | "finished"): boolean {
  const phase = own(event, "phase");
  return own(event, "type") === "society.phase" && own(event, "boundary") === boundary && (phase === "task" || phase === "execution");
}

/** How `event` leaves its run: ended with a span status, `paused`, or `undefined` while the run goes on. */
function otherRunEnd(event: TraceEvent): "OK" | "ERROR" | "UNSET" | "paused" | undefined {
  switch (event.kind) {
    // A simulation that threw ends with its error: it has no result.
    case "simulation.finished": return own(event, "error") === undefined ? "OK" : "ERROR";
    case "workflow.finished":
    case "optimization.finished":
    case "optimization.generate.finished":
    case "run.finished": return "OK";
    case "workflow.failed": return cancelled(event) ? "UNSET" : "ERROR";
    case "run.failed": return "ERROR";
    case "run.cancelled": return "UNSET";
    case "workflow.waiting":
    case "run.paused": return "paused";
    case "agent.society.decision":
      if (!societyPhase(event, "finished")) return undefined;
      return own(event, "outcome") === "success" ? "OK" : own(event, "outcome") === "abort" ? "UNSET" : "ERROR";
    // A subagent under a parent run records these in that run, which they do not end.
    case "subagent.refused": return own(event, "sessionId") === event.runId ? "ERROR" : undefined;
    case "subagent.finished": return own(event, "id") === event.runId ? "OK" : undefined;
    case "subagent.failed":
    case "subagent.timed_out": return own(event, "id") === event.runId ? "ERROR" : undefined;
    case "subagent.cancelled": return own(event, "id") === event.runId ? "UNSET" : undefined;
    default: return undefined;
  }
}

/** Whether a workflow run ended here or paused: no more events come for it, so its trace can be sent at once. */
export function endsWorkflow(event: TraceEvent): boolean {
  return event.kind === "workflow.finished" || event.kind === "workflow.failed" || event.kind === "workflow.waiting";
}

/** Where a run with no `run.started` stands after some of its events. */
export interface OtherRunState {
  readonly start: TraceEvent;
  readonly operation: string;
  /** Absent while the run goes on; a run picked up again after it paused or failed goes on. */
  readonly end?: { readonly event: TraceEvent; readonly status: "OK" | "ERROR" | "UNSET" } | { readonly event: TraceEvent; readonly status: "paused" };
}

/** Whether `event` is the start of a run of any kind but an eval suite. */
export function startsRun(event: TraceEvent): boolean {
  return event.kind === "run.started" || otherRunOperation(event) !== undefined;
}

/** Reads one run's events, in time order. `undefined` for an agent run, an eval suite and a run still in its queue. */
export function otherRunState(runEvents: readonly TraceEvent[]): OtherRunState | undefined {
  let start: TraceEvent | undefined;
  let end: OtherRunState["end"];
  let begun = false;
  for (const event of runEvents) {
    if (event.kind === "run.started") return undefined;
    if (otherRunOperation(event) !== undefined) {
      start ??= event;
      end = undefined;
      begun ||= event.kind !== "run.queued";
    }
    const status = otherRunEnd(event);
    if (status !== undefined) end = { event, status };
  }
  const ended = end !== undefined && end.status !== "paused";
  if (start === undefined || (!begun && !ended)) return undefined;
  return { start, operation: otherRunOperation(start)!, ...(end === undefined ? {} : { end }) };
}

/** The start events of every run with no `run.started` that still goes on: dispatched, not ended and not paused. With
 * `orWaiting`, a durable run that is paused or in its queue too: it goes on under the same id. */
export function openOtherRunStarts(events: readonly TraceEvent[], orWaiting = false): TraceEvent[] {
  return eventsByRun(events).flatMap((runEvents) => {
    const state = otherRunState(runEvents);
    const queued = state === undefined && !runEvents.some((event) => event.kind === "run.started");
    const open = state === undefined ? queued && orWaiting : state.end === undefined || (orWaiting && state.end.event.kind === "run.paused");
    return open ? runEvents.filter((event) => otherRunOperation(event) !== undefined) : [];
  });
}

/** Whether {@link openOtherRunStarts} finds any. Reads the run `events` starts with first: in a workflow's trace that is the workflow. */
export function hasOpenOtherRun(events: readonly TraceEvent[]): boolean {
  const first = events[0];
  if (first === undefined) return false;
  if (otherRunOperation(first) !== undefined && first.kind !== "run.queued" &&
      !events.some((event) => event.runId === first.runId && (event.kind === "run.started" || otherRunEnd(event) !== undefined))) return true;
  return openOtherRunStarts(events).length > 0;
}

/**
 * The recorded error text of each failed run with no `run.started`, by run id. It is the real message of the tool, model
 * or provider, which can quote content: only an exporter that captures content may send it.
 */
export function otherRunErrors(events: readonly TraceEvent[]): Map<string, string> {
  return new Map(eventsByRun(events).flatMap((runEvents) => {
    const end = otherRunState(runEvents)?.end;
    const error = end?.status === "ERROR" ? own(end.event, "error") : undefined;
    return typeof error === "string" && error !== "" ? [[end!.event.runId, error] as const] : [];
  }));
}

/** The events of each run, in their order. */
function eventsByRun(events: readonly TraceEvent[]): TraceEvent[][] {
  return [...groupByRun(events).values()];
}

/** The events of each run by its id, in their order. */
export function groupByRun(events: readonly TraceEvent[]): Map<string, TraceEvent[]> {
  const byRun = new Map<string, TraceEvent[]>();
  for (const event of events) {
    const runEvents = byRun.get(event.runId);
    if (runEvents === undefined) byRun.set(event.runId, [event]);
    else runEvents.push(event);
  }
  return byRun;
}

/** Whether `event` ends the run `start` opened, or pauses a run that is not an agent run. */
export function leavesRun(start: TraceEvent, event: TraceEvent): boolean {
  if (event.runId !== start.runId) return false;
  return isRunTerminalEvent(event) || (start.kind !== "run.started" && otherRunEnd(event) !== undefined);
}

function own(event: TraceEvent, key: string): JsonValue | undefined {
  return Object.hasOwn(event.data, key) ? event.data[key] : undefined;
}

/** A pattern and not `=== "cancelled"`: this file compiles early, and the literal here would reorder a union in the published types. */
function cancelled(event: TraceEvent): boolean {
  const reason = own(event, "stopReason");
  return typeof reason === "string" && regExpTest(/^cancelled$/, reason);
}

import { regExpTest } from "./own-fields.js";
