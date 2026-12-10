// A run's delegations, live: one concern. The workflow runner records each `agent.task.delegated` (the task it gives
// a node across an edge into an agent) only in the app's trace sink, never on the runner's `onEvent`. Studio wraps
// that sink: a delegation recorded by the graph a Studio run executes (not by a nested graph's child run) is stored
// at once in that run's log as a Studio event of kind `studio.handoff` (through attempt-taps.ts; outside an attempt it
// does nothing), with the task id, the edge, both parties, the objective and the approval requirements. It shows in
// the `events` and `debug` modes, never in `custom` (the graph's own data). The trace record is awaited first and
// unchanged. A sink is wrapped once, however many runs share it.

import type { JsonObject, JsonValue, TraceEvent, TraceSink } from "@omega/core";
import {
  STUDIO_HANDOFF_EVENT_KIND, STUDIO_HANDOFFS_PROTOCOL,
  type StudioHandoffDelegation, type StudioHandoffParty
} from "@omega/studio-protocol";

/** An objective longer than this is left out of its delegation, never cut. */
export const STUDIO_HANDOFF_MAX_OBJECTIVE = 4_000;
/** Child runs remembered, so their delegations stay out of their parent's overlay (oldest forgotten first). */
const MAX_CHILD_RUNS = 10_000;

const tapped = new WeakSet<object>();
const childRuns = new Set<string>();

/** Stores a Studio event in the log of the attempt executing the caller (attempt-taps.ts's `emitStudioRunEvent`). */
export type StudioRunEventEmitter = (kind: string, metadata: JsonObject) => boolean;

/** Wraps `trace.record` so the delegations of runs Studio executes are stored in their run's log through `emit`. */
export function tapStudioHandoffs(trace: TraceSink | undefined, emit: StudioRunEventEmitter): void {
  if (trace === undefined || tapped.has(trace)) return;
  const record = trace.record.bind(trace);
  try {
    (trace as { record: TraceSink["record"] }).record = async (event: TraceEvent) => {
      await record(event);
      observe(event, emit);
    };
    tapped.add(trace);
  } catch { /* a frozen sink: delegations stay in the trace only */ }
}

function observe(event: TraceEvent, emit: StudioRunEventEmitter): void {
  if (event.kind === "workflow.started" && typeof event.data.parentWorkflowRunId === "string") {
    childRuns.add(event.runId);
    if (childRuns.size > MAX_CHILD_RUNS) childRuns.delete(childRuns.values().next().value!);
    return;
  }
  if (event.kind !== "agent.task.delegated" || childRuns.has(event.runId)) return;
  const delegation = delegationOf(event);
  if (delegation !== undefined) emit(STUDIO_HANDOFF_EVENT_KIND, delegation as unknown as JsonObject);
}

/** The delegation a trace event records, or undefined when it carries no task. */
export function delegationOf(event: TraceEvent): StudioHandoffDelegation | undefined {
  const task = record(event.data.task);
  if (task === undefined || typeof task.id !== "string" || task.id === "") return undefined;
  const metadata = record(task.metadata) ?? {};
  const objective = typeof task.objective === "string" && task.objective.length <= STUDIO_HANDOFF_MAX_OBJECTIVE ? task.objective : null;
  const requirements = Array.isArray(task.approvalRequirements)
    ? task.approvalRequirements.filter((item): item is string => typeof item === "string" && item !== "") : [];
  return {
    protocol: STUDIO_HANDOFFS_PROTOCOL, kind: "delegated", taskId: task.id, workflowRunId: event.runId,
    edgeId: typeof metadata.edgeId === "string" ? metadata.edgeId : null,
    targetNodeId: typeof metadata.targetNodeId === "string" ? metadata.targetNodeId : null,
    from: party(task.from), to: party(task.to), objective, approvalRequirements: requirements, timestamp: event.timestamp
  };
}

function party(value: JsonValue | undefined): StudioHandoffParty {
  const reference = record(value);
  return {
    kind: typeof reference?.kind === "string" && reference.kind !== "" ? reference.kind : "unknown",
    agentId: typeof reference?.agentId === "string" ? reference.agentId : null,
    name: typeof reference?.name === "string" ? reference.name : null
  };
}

function record(value: JsonValue | undefined): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
