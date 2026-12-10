// Nested graphs' events, live: one concern. Core runs a `workflow` or `map` step's child graph on a runner of its
// own that emits no events to the parent's `onEvent`; the child's events go only to the app's trace sink, whose
// `workflow.started` names the parent run and step (and the item, for a map). Studio wraps that sink: a child of a
// run Studio executes gets the namespace of its parent plus the step (`research`, `fan[2]`), and each of its
// events is handed to the attempt, which stores it as a `studio.subgraph` event (namespace and event in its
// metadata) in the run's own log, in order, while the child runs. A sink is wrapped once, however many runs share it.

import type { JsonObject, TraceEvent, TraceSink } from "@omega/core";
import { takeStudioContent } from "./content-lane.js";

/** Where a run's nested events go: the attempt that executes its top-level run. */
export interface StudioSubgraphSink {
  readonly contentLane: boolean;
  emit(ns: readonly string[], event: JsonObject): Promise<void>;
}

interface TrackedRun {
  readonly root: string;
  readonly ns: readonly string[];
  readonly sink: StudioSubgraphSink;
}

const runs = new Map<string, TrackedRun>();
const tapped = new WeakSet<object>();

/** Wraps `trace.record` so the events of children of runs Studio executes reach their attempt. */
export function tapStudioSubgraphs(trace: TraceSink | undefined): void {
  if (trace === undefined || tapped.has(trace)) return;
  const record = trace.record.bind(trace);
  try {
    (trace as { record: TraceSink["record"] }).record = async (event: TraceEvent) => {
      await record(event);
      await forward(event);
    };
    tapped.add(trace);
  } catch { /* a frozen sink: nested graphs' events stay in the trace only */ }
}

/** Tracks a top-level run (namespace `[]`) until the returned function is called, with every child it starts. */
export function trackStudioRun(workflowRunId: string, sink: StudioSubgraphSink): () => void {
  runs.set(workflowRunId, { root: workflowRunId, ns: [], sink });
  return () => { for (const [id, run] of runs) if (run.root === workflowRunId) runs.delete(id); };
}

/** The namespace of a tracked run (`[]` for a top-level run, `fan[2]` for a map item); undefined for a run Studio does not track. */
export function studioRunNamespace(workflowRunId: string): readonly string[] | undefined {
  return runs.get(workflowRunId)?.ns;
}

async function forward(event: TraceEvent): Promise<void> {
  const data = event.data;
  if (event.kind === "workflow.started" && typeof data.parentWorkflowRunId === "string" && typeof data.parentNodeId === "string") {
    const parent = runs.get(data.parentWorkflowRunId);
    if (parent === undefined) return;
    const segment = typeof data.itemIndex === "number" ? `${data.parentNodeId}[${data.itemIndex}]` : data.parentNodeId;
    runs.set(event.runId, { root: parent.root, ns: [...parent.ns, segment], sink: parent.sink });
  }
  const run = runs.get(event.runId);
  if (run === undefined || run.ns.length === 0) return;
  // A trace event's `data.kind` is a step's node kind; the nested event keeps it as `nodeKind`, as core's events do.
  const { kind: nodeKind, ...rest } = withContent(data, run.sink.contentLane);
  const nested: JsonObject = {
    ...rest, kind: event.kind, timestamp: event.timestamp, workflowRunId: event.runId, ...(nodeKind === undefined ? {} : { nodeKind })
  };
  await run.sink.emit(run.ns, nested);
}

// A nested agent step's model delta carries its text, as a top-level one does, when the content lane is on.
function withContent(data: JsonObject, contentLane: boolean): JsonObject {
  const stream = data.modelStream;
  if (!contentLane || typeof stream !== "object" || stream === null || Array.isArray(stream) || stream.kind !== "model.stream.delta") return data;
  const text = takeStudioContent(data.runtimeRunId, data.turn);
  return text === undefined ? data : { ...data, modelStream: { ...stream, text } };
}
