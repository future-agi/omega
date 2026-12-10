// Studio already streams child traces under studio.subgraph; keep their runs out of the root's node model.
import type { StudioSseFrame } from "@omega/studio-protocol/client";
import { applyRunEvent, startingRun, type RunModel } from "../run/run-model.js";
import { parseRunFrame } from "../stream/frames.js";
import { own } from "../deployment/stop-words.js";

export type LiveSubgraphs = readonly {
  readonly ns: readonly string[]; readonly run: RunModel | undefined; readonly resumed?: boolean;
  readonly checkpoints: Readonly<Record<string, readonly string[]>>;
}[];
const prefix = (parent: readonly string[], child: readonly string[]) => parent.every((part, index) => child[index] === part);
// A parent starts before its resumed child. Invalidate live runs, not the checkpoint evidence they can inherit.
const clearStarted = (live: LiveSubgraphs, parent: readonly string[], nodeId: string): LiveSubgraphs => live.flatMap((row) => {
  const segment = row.ns[parent.length];
  if (!prefix(parent, row.ns) || (segment !== nodeId && !segment?.startsWith(`${nodeId}[`))) return [row];
  return Object.keys(row.checkpoints).length === 0 ? [] : [{ ...row, run: undefined }];
});

/**
 * The superstep of each root node's latest step.started, kept beside the live rows it produced (a new array per frame
 * carries the map on), so the shape of the rows stays as it is.
 */
const rootTicks = new WeakMap<LiveSubgraphs, ReadonlyMap<string, number>>();

export function applySubgraphFrame(live: LiveSubgraphs, frame: Pick<StudioSseFrame, "event" | "data">): LiveSubgraphs {
  const next = applyFrame(live, frame);
  if (next !== live && !rootTicks.has(next)) {
    const ticks = rootTicks.get(live);
    if (ticks !== undefined) rootTicks.set(next, ticks);
  }
  return next;
}

function applyFrame(live: LiveSubgraphs, frame: Pick<StudioSseFrame, "event" | "data">): LiveSubgraphs {
  let data: unknown;
  try { data = JSON.parse(frame.data); } catch { return live; }
  const kind = own(data, "kind");
  const nodeId = own(data, "nodeId");
  if (kind === "workflow.step.started" && typeof nodeId === "string") return rootStarted(live, nodeId, own(data, "nodeKind"), own(data, "superstep"));
  if (kind !== "studio.subgraph") return live;
  const metadata = own(data, "metadata"), event = own(metadata, "event"), ns = own(metadata, "ns");
  const runId = own(event, "workflowRunId"), childKind = own(event, "kind");
  if (!Array.isArray(ns) || ns.length === 0 || !ns.every((part): part is string => typeof part === "string") || typeof runId !== "string") return live;
  const previous = live.find((row) => row.ns.length === ns.length && prefix(ns, row.ns));
  const checkpoints: Readonly<Record<string, readonly string[]>> = previous?.checkpoints ?? {};
  const current = previous?.run?.runId === runId ? previous.run : startingRun(runId);
  if (childKind === "workflow.checkpointed") {
    const id = own(event, "checkpointId"), completed = own(event, "completedNodeIds");
    if (typeof id !== "string" || !Array.isArray(completed) || !completed.every((node): node is string => typeof node === "string")) return live;
    return [...live.filter((row) => row !== previous), { ns, run: current, resumed: previous?.run?.runId === runId && previous?.resumed === true, checkpoints: { ...checkpoints, [id]: completed } }];
  }
  const parsed = parseRunFrame({ event: "", data: JSON.stringify({
    kind: childKind, nodeId: own(event, "nodeId"), superstep: own(event, "superstep"),
    step: { status: childKind === "workflow.step.failed" ? "failed" : undefined, error: own(event, "error") }
  }) });
  if (childKind !== "workflow.started" && childKind !== "workflow.failed" && !parsed.kind.startsWith("step.")) return live;
  const started = childKind === "workflow.started", resumed = own(event, "resumedFromCheckpointId");
  const completed = typeof resumed === "string" && Object.hasOwn(checkpoints, resumed) ? checkpoints[resumed]! : [];
  // Resume inherits only checkpoint evidence, never later successes or fabricated executions.
  const initial = started ? { ...startingRun(runId), nodes: Object.fromEntries(completed.map((id) => [id, "done" as const])) } : current;
  const before = started && typeof resumed !== "string" ? live.filter((row) => !prefix(ns, row.ns))
    : parsed.kind === "step.started" ? clearStarted(live, ns, parsed.nodeId) : live;
  const run = applyRunEvent(initial, childKind === "workflow.failed" ? { kind: "end", status: "failed" } : parsed);
  return [...before.filter((row) => row !== previous), { ns, run, resumed: started ? typeof resumed === "string" : previous?.run?.runId === runId && previous?.resumed === true,
    checkpoints: started && typeof resumed !== "string" ? {} : checkpoints }];
}

/**
 * A root step.started clears the node's live calls, except a repeat for a bridged subgraph node (a LangGraph node, kind
 * "node") in the tick already started: its calls are still the ones running. A new tick (another superstep) clears them;
 * Omega workflow and map nodes clear on every start, as before.
 */
function rootStarted(live: LiveSubgraphs, nodeId: string, nodeKind: unknown, superstep: unknown): LiveSubgraphs {
  const tick = typeof superstep === "number" && Number.isSafeInteger(superstep) && superstep >= 0 ? superstep : undefined;
  const ticks = rootTicks.get(live);
  if (nodeKind === "node" && tick !== undefined && ticks?.get(nodeId) === tick) return live;
  const cleared = clearStarted(live, [], nodeId);
  const next = cleared === live ? [...live] : cleared;
  const recorded = new Map(ticks ?? []);
  if (tick === undefined) recorded.delete(nodeId);
  else recorded.set(nodeId, tick);
  rootTicks.set(next, recorded);
  return next;
}
