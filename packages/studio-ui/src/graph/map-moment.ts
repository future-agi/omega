// The moment the map draws (STUDIO-10X §6.5, G11): one concern, pure. With no run, the map is the declared graph.
// With a run, the map is that run as the page shows it (the W7 shown-status rule, run/shown-run.ts, stays the only
// source of a node's status): at its newest point by default, or at an earlier point when the step strip selects an
// earlier step. The strip is the one source of the moment, so the map and the strip always name the same step; a
// selected node never moves the moment on its own (to show the map where a node ran, the page selects that node's step
// in the strip: nodeMomentStep says which one). At an earlier point the map is drawn as it was then: the edges taken
// by then, the statuses then, and every node that ran only later dimmed back to "Not run". Steps that ran side by side
// share a superstep, so a parallel peer of the selected step is never dimmed. Edges taken into a node running now are
// the running edges (dashed, moving); when a step has several taken edges into it (a loop's back edge and the edge
// that first led there), only the one from the step that finished last is running. A loop that goes round clears
// its body's finished marks and matched edges in the checkpoint (core's bounded loops), so the path taken is every
// edge matched by the moment, over the strip's checkpoints, and a step that ran by then reads as it ran.

import { nativeDoneBy } from "../threads/native-points.js";
import type { StudioCheckpoint, StudioGraphDocument } from "@omega/studio-protocol/client";
import type { RunModel } from "../run/run-model.js";
import { statusesAtCheckpoint, stepCheckpoints } from "../run/run-model.js";
import type { NodeStatus } from "../run/status.js";
import type { StepRecord } from "./node-preview.js";

export interface MapSelection {
  /** A selected step of the strip, 0-based; undefined when none is. */
  readonly step: number | undefined;
  readonly nodeId: string | undefined;
}

export interface MapMoment {
  /** Top-level statuses at the moment; undefined for the declared graph (no run shown, or one that kept no steps of it). */
  readonly statuses: Readonly<Record<string, NodeStatus>> | undefined;
  /** Edges taken by the moment (matched in any checkpoint up to it: a loop's reset clears them from the next one). */
  readonly taken: ReadonlySet<string>;
  /** Taken edges into a node that runs now (only at the newest point). */
  readonly running: ReadonlySet<string>;
  /** Nodes that ran (or run) only after the moment. */
  readonly dimmed: ReadonlySet<string>;
  /** Each node's newest step record by the moment, and how many times it had run by then. */
  readonly records: ReadonlyMap<string, { readonly record: StepRecord; readonly occurrence: number }>;
  /** The superstep the moment ends at; undefined at the newest point. */
  readonly superstep: number | undefined;
  /** The strip's step the moment is at (0-based) and how many steps the strip shows, when it is an earlier one. */
  readonly earlierAt: { readonly step: number; readonly count: number } | undefined;
}

const EMPTY: ReadonlySet<string> = new Set();
const ENDED: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"]);

type GraphLike = Pick<StudioGraphDocument, "nodes" | "edges"> & Partial<Pick<StudioGraphDocument, "kind">>;

/**
 * True when a bridged framework's run ended and no step record of it is a step of this graph: such a turn is kept as one
 * step, so nothing here says which steps ran, and "Not run" on all of them would be false. An Omega workflow's run keeps
 * every step that ran, so its graph's other steps (renamed or added since) did not run in it.
 */
export function stepsNotKept(model: RunModel | undefined, graph: Omit<GraphLike, "edges"> | undefined): boolean {
  const steps = model?.view?.steps ?? [];
  if (model === undefined || graph?.kind !== "bridge" || !ENDED.has(model.status) || steps.length === 0) return false;
  const known = new Set(graph.nodes.map((node) => node.id));
  return !steps.some((step) => known.has(step.nodeId)) && !Object.keys(model.nodes).some((id) => known.has(id));
}

/** The strip's checkpoint for a superstep (the one an earlier node's record ended in). */
function checkpointAt(steps: readonly StudioCheckpoint[], superstep: number): number {
  return steps.findIndex((checkpoint) => checkpoint.superstep === superstep);
}

/** The strip index the selection points at, when it is earlier than the newest step. */
function earlierStep(steps: readonly StudioCheckpoint[], selection: MapSelection): number | undefined {
  const last = steps.length - 1;
  return selection.step !== undefined && selection.step >= 0 && selection.step < last ? selection.step : undefined;
}

/**
 * The strip's step (0-based) that shows the map where a top-level node ran, for a turn that has ended; undefined when
 * that is the newest point (nothing ran later), the node never ran or is under way, or the turn still goes (a step the
 * conversation shows running or waiting is never dimmed). The contract for a page that wants a selected node to move
 * the moment: it selects this step in the strip, so the strip and the map move together.
 */
export function nodeMomentStep(model: RunModel | undefined, graph: GraphLike, nodeId: string): number | undefined {
  if (model?.view === undefined || !ENDED.has(model.status)) return undefined;
  if (graph.nodes.find((node) => node.id === nodeId)?.parentId !== null) return undefined;
  const record = model.view.steps.filter((step) => step.nodeId === nodeId && step.status !== "skipped").at(-1);
  if (record === undefined || record.status === "waiting" || model.nodes[nodeId] === "running") return undefined;
  const steps = stepCheckpoints(model);
  const index = checkpointAt(steps, record.superstep);
  return index >= 0 && index < steps.length - 1 ? index : undefined;
}

/**
 * Where a node's step is in the run's strip, numbered as the map's note numbers it ("step 2 of 4"): the step chosen
 * (`index`, when one is), else the step its latest record finished in; undefined before it has run.
 */
export function nodeStepPlace(model: Pick<RunModel, "view" | "checkpoints"> | undefined, nodeId: string, index?: number): { readonly step: number; readonly count: number } | undefined {
  if (model?.view === undefined) return undefined;
  const steps = stepCheckpoints(model);
  if (index !== undefined) return index >= 0 && index < steps.length ? stepNumber(steps, index) : undefined;
  const record = model.view.steps.filter((step) => step.nodeId === nodeId && step.status !== "skipped").at(-1);
  if (record === undefined) return undefined;
  const at = checkpointAt(steps, record.superstep);
  return at < 0 ? undefined : stepNumber(steps, at);
}

/**
 * A strip index (0-based) as the page numbers it for people (1-based) among the steps the map shows: a wait for a
 * person that the run then resumed is one step with the run it resumed (core keeps the wait and the approved run as two
 * checkpoints), so a 4-node run that waited for an approval says "of 4". A wait that is the newest point counts.
 */
export function stepNumber(steps: readonly Pick<StudioCheckpoint, "phase">[], index: number): { readonly step: number; readonly count: number } {
  const joined = (at: number) => steps[at]!.phase === "waiting" && at < steps.length - 1;
  let before = 0;
  let count = 0;
  steps.forEach((_, at) => { if (joined(at)) return; count += 1; if (at < index) before += 1; });
  return { step: before + 1, count };
}

/** The run's step records up to `superstep` (all when undefined), in the order they ran, skipped ones left out. */
export function recordsUpTo(model: RunModel | undefined, superstep: number | undefined): readonly StepRecord[] {
  return (model?.view?.steps ?? []).filter((record) => record.status !== "skipped" && (superstep === undefined || record.superstep <= superstep));
}

/** Records up to `superstep` (all when undefined), newest per node, with how many times each node had run. */
function recordsBy(model: RunModel, superstep: number | undefined): MapMoment["records"] {
  const records = new Map<string, { record: StepRecord; occurrence: number }>();
  for (const record of model.view?.steps ?? []) {
    if (record.status === "skipped" || (superstep !== undefined && record.superstep > superstep)) continue;
    records.set(record.nodeId, { record, occurrence: (records.get(record.nodeId)?.occurrence ?? 0) + 1 });
  }
  return records;
}

/** Every edge matched in the strip's checkpoints up to `index` (all when undefined). */
function takenBy(steps: readonly StudioCheckpoint[], index: number | undefined): Set<string> {
  const taken = new Set<string>();
  for (const checkpoint of index === undefined ? steps : steps.slice(0, index + 1)) for (const id of checkpoint.matchedEdgeIds) taken.add(id);
  return taken;
}

/**
 * The superstep each edge was last matched in, from the checkpoints: an edge that newly reads as matched in a checkpoint
 * was matched in its superstep (a loop's reset clears it, and the next pass matches it again). The checkpoints come
 * with the view and with the stream alike, so this holds while the view, read after each checkpoint, lags the stream.
 */
function lastMatched(model: RunModel): Map<string, number> {
  const last = new Map<string, number>();
  let before = new Set<string>();
  for (const checkpoint of model.checkpoints) {
    for (const id of checkpoint.matchedEdgeIds) if (!before.has(id)) last.set(id, checkpoint.superstep);
    before = new Set(checkpoint.matchedEdgeIds);
  }
  return last;
}

/** Taken edges into a running step that were matched last (the loop's back edge on pass 2, never the edge of pass 1). */
function runningEdges(model: RunModel, graph: GraphLike, taken: ReadonlySet<string>): Set<string> {
  const last = lastMatched(model);
  const into = graph.edges.filter((edge) => taken.has(edge.id) && model.nodes[edge.target] === "running");
  const latest = new Map<string, number>();
  for (const edge of into) latest.set(edge.target, Math.max(latest.get(edge.target) ?? -1, last.get(edge.id) ?? -1));
  return new Set(into.filter((edge) => (last.get(edge.id) ?? -1) === latest.get(edge.target)).map((edge) => edge.id));
}

/** A step's own record status as the map's word, for a step a loop's reset cleared from the checkpoint. */
const RECORD_STATUS: Readonly<Record<string, NodeStatus>> = { succeeded: "done", failed: "failed", waiting: "waiting" };

export function mapMoment(model: RunModel | undefined, graph: GraphLike, selection: MapSelection): MapMoment {
  if (model === undefined || stepsNotKept(model, graph)) {
    return { statuses: undefined, taken: EMPTY, running: EMPTY, dimmed: EMPTY, records: new Map(), superstep: undefined, earlierAt: undefined };
  }
  const steps = stepCheckpoints(model);
  const index = earlierStep(steps, selection);
  if (index === undefined) {
    const taken = takenBy(steps, undefined);
    return { statuses: model.nodes, taken, running: runningEdges(model, graph, taken), dimmed: EMPTY, records: recordsBy(model, undefined), superstep: undefined, earlierAt: undefined };
  }
  const checkpoint = steps[index]!;
  const records = recordsBy(model, checkpoint.superstep);
  const statuses = statusesAtCheckpoint(checkpoint);
  for (const id of nativeDoneBy(steps, index)) statuses[id] ??= "done";
  for (const [id, { record }] of records) if (statuses[id] === undefined && RECORD_STATUS[record.status] !== undefined) statuses[id] = RECORD_STATUS[record.status]!;
  // What ran (or runs) later: a node with a later record, or one the run shows under way, that had not run by then.
  const later = new Set<string>();
  for (const record of model.view?.steps ?? []) if (record.superstep > checkpoint.superstep && record.status !== "skipped") later.add(record.nodeId);
  for (const [id, status] of Object.entries(model.nodes)) if (status !== "not-run") later.add(id);
  const dimmed = new Set([...later].filter((id) => statuses[id] === undefined && !records.has(id)));
  return {
    statuses, taken: takenBy(steps, index), running: EMPTY, dimmed, records, superstep: checkpoint.superstep,
    earlierAt: { step: index, count: steps.length }
  };
}
