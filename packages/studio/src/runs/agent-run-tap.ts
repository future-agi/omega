// The agent runs a tool step starts, live: one concern. A tool's code can run agents itself (`app.run("planner")`),
// and the runtime records such a run's start and end (`run.started`, `run.finished`, `run.failed`) only in the app's
// trace sink. Studio wraps that sink: a run started inside a tool step (the code runs in that node's stream writer
// scope) is stored at once in the Studio run's log as a Studio event of kind `studio.agent_run` (through
// attempt-taps.ts; outside an attempt it does nothing), once at its start and once at its end, with the agent's id
// and name and the tool step's node. Runs started outside a tool step (an agent step's own run) are left out, and so
// are the runs an ask started (asked-run-observer.ts marks them first; Studio records them as asked runs). The
// trace record is awaited first and stays as it was. A sink is wrapped once, however many runs share it.

import { currentStreamWriterScope, type JsonObject, type TraceEvent, type TraceSink } from "@omega/core";
import { STUDIO_AGENT_RUN_EVENT_KIND, STUDIO_AGENT_RUNS_PROTOCOL, type StudioAgentRun } from "@omega/studio-protocol";
import type { StudioRunEventEmitter } from "../handoffs/delegation-tap.js";

/** Runs remembered (asked ones, open ones), oldest forgotten first. */
const MAX_REMEMBERED = 10_000;

const tapped = new WeakSet<object>();
const askedRuns = new Set<string>();
const openRuns = new Map<string, StudioAgentRun>();

/** Marks `runId` as a run an ask started, before its start is recorded, so its start and end are not stored here. */
export function markStudioAskedRun(runId: string): void {
  remember(askedRuns, runId);
}

/** Wraps `trace.record` so the agent runs tool steps start are stored in their Studio run's log through `emit`. */
export function tapStudioAgentRuns(trace: TraceSink | undefined, emit: StudioRunEventEmitter): void {
  if (trace === undefined || tapped.has(trace)) return;
  const record = trace.record.bind(trace);
  try {
    (trace as { record: TraceSink["record"] }).record = async (event: TraceEvent) => {
      await record(event);
      observe(event, emit);
    };
    tapped.add(trace);
  } catch { /* a frozen sink: agent runs stay in the trace only */ }
}

function observe(event: TraceEvent, emit: StudioRunEventEmitter): void {
  if (event.kind === "run.started") {
    const scope = currentStreamWriterScope();
    if (scope === undefined || askedRuns.has(event.runId)) return;
    const data: unknown = event.data;
    const agentId = own(data, "agentId");
    const agentName = own(data, "agentName");
    if (typeof agentId !== "string" || agentId === "") return;
    const run: StudioAgentRun = {
      protocol: STUDIO_AGENT_RUNS_PROTOCOL, runId: event.runId, agentId,
      agentName: typeof agentName === "string" && agentName !== "" ? agentName : null,
      nodeId: scope.nodeId, status: "running", startedAt: event.timestamp, endedAt: null
    };
    if (openRuns.size >= MAX_REMEMBERED) openRuns.delete(openRuns.keys().next().value!);
    openRuns.set(run.runId, run);
    emit(STUDIO_AGENT_RUN_EVENT_KIND, run as unknown as JsonObject);
    return;
  }
  if (event.kind !== "run.finished" && event.kind !== "run.failed") return;
  askedRuns.delete(event.runId);
  const open = openRuns.get(event.runId);
  if (open === undefined) return;
  openRuns.delete(event.runId);
  const ended: StudioAgentRun = { ...open, status: event.kind === "run.finished" ? "succeeded" : "failed", endedAt: event.timestamp };
  emit(STUDIO_AGENT_RUN_EVENT_KIND, ended as unknown as JsonObject);
}

function remember(set: Set<string>, id: string): void {
  if (set.size >= MAX_REMEMBERED) set.delete(set.values().next().value!);
  set.add(id);
}

function own(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}
