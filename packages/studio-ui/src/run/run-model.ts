// What the page knows about one run: one concern, pure. A run is either read whole from the server (its view)
// or followed live from its stream; both give each top-level node a status and the run its checkpoints. A
// status is shown only after the event that causes it: a node is Running from its `step.started` frame,
// Done from `step.finished`, and the run's own end frame settles what an attempt left open. A cancel makes
// only the node it stopped Cancelled (its step record carries the cancel's error), never Failed; a node that
// failed for its own reason stays Failed in a cancelled run too. A followed run also keeps each execution the
// stream told of (a node in one superstep), in the order they started: the story shows a step the moment the
// stream says it ran, and keeps it while the view, read after each checkpoint, catches up.

import { isStudioCancelledStep, isStudioInterruptedStep, type StudioCheckpoint, type StudioRunView } from "@omega/studio-protocol/client";
import type { RunStreamEvent } from "../stream/frames.js";
import { graphStepValues } from "./graph-steps.js";
import type { NodeStatus, RunPhase } from "./status.js";

/** One execution of a node as the run's stream told it: the node, the superstep it ran in, and where it is now. */
export interface LiveExecution {
  readonly nodeId: string;
  /** The superstep it ran in (undefined when the frame did not say). */
  readonly superstep: number | undefined;
  readonly status: NodeStatus;
}

export interface RunModel {
  readonly runId: string;
  readonly status: RunPhase;
  /** Statuses of nodes that have one; every other node is Not run. */
  readonly nodes: Readonly<Record<string, NodeStatus>>;
  /**
   * The executions the stream told of, in the order they started (a followed run's; replayed from the stream's start,
   * so never seeded from a view). Undefined for a run known only from its view.
   */
  readonly executions?: readonly LiveExecution[];
  readonly checkpoints: readonly StudioCheckpoint[];
  /** The last full view read from the server (outputs, inputs); undefined while only the stream is known. */
  readonly view: StudioRunView | undefined;
  /** The stored part of the stream has been replayed; later frames are live. */
  readonly replayed: boolean;
}

export function startingRun(runId: string): RunModel {
  return { runId, status: "starting", nodes: {}, executions: [], checkpoints: [], view: undefined, replayed: false };
}

/** A stopped run just continued: it reads running at once, with the nodes it stopped at running, until the server says more. */
export function continuedRun(model: RunModel): RunModel {
  if (model.status !== "paused" && model.status !== "interrupted") return model;
  const nodes: Record<string, NodeStatus> = { ...model.nodes };
  for (const id of Object.keys(nodes)) if (nodes[id] === model.status) nodes[id] = "running";
  return { ...model, status: "running", nodes };
}

/** A running run read whole, about to be followed from the start of its stream: its executions come from the stream. */
export function followedRun(view: StudioRunView): RunModel {
  return { ...runFromView(view), replayed: false, executions: [] };
}

/** The run as the server reports it now. */
export function runFromView(view: StudioRunView): RunModel {
  return { runId: view.id, status: view.status, nodes: statusesFromView(view), checkpoints: view.checkpoints, view, replayed: true };
}

/** Node statuses a stored run implies: its steps, then what its own status says about the nodes it left open. */
export function statusesFromView(view: StudioRunView): Record<string, NodeStatus> {
  const nodes: Record<string, NodeStatus> = {};
  for (const step of view.steps) {
    // Runs of a node of LangGraph's can go on at once: one that ended does not hide that another one failed.
    if (nodes[step.nodeId] === "failed" && graphStepValues(step) !== undefined) continue;
    if (step.status === "succeeded") nodes[step.nodeId] = "done";
    else if (step.status === "failed") nodes[step.nodeId] = isStudioCancelledStep(step) ? "cancelled" : isStudioInterruptedStep(step) ? "interrupted" : "failed";
    else if (step.status === "waiting") nodes[step.nodeId] = "waiting";
  }
  const last = view.checkpoints.at(-1);
  const open = (last?.nextNodeIds ?? []).filter((id) => nodes[id] !== "done" && nodes[id] !== "waiting");
  if (view.status === "running") for (const id of open) nodes[id] ??= "running";
  if (view.status === "interrupted") for (const id of open) nodes[id] = "interrupted";
  if (view.status === "paused") for (const id of view.pause !== undefined && view.pause.nextNodeIds.length > 0 ? view.pause.nextNodeIds : open) nodes[id] = "paused";
  if (view.status === "cancelled") settleCancelled(nodes, open);
  settleWaits(nodes, view.status);
  return nodes;
}

/**
 * A node whose record still says it waits for a person, in a run that ended, waits for no one: it stopped with the run
 * (Cancelled when it was cancelled or failed around it, Interrupted when omega dev stopped), as the story's row says.
 */
function settleWaits(nodes: Record<string, NodeStatus>, status: RunModel["status"]): void {
  const ended = status === "cancelled" || status === "failed" ? "cancelled" : status === "interrupted" ? "interrupted" : undefined;
  if (ended === undefined) return;
  for (const id of Object.keys(nodes)) if (nodes[id] === "waiting") nodes[id] = ended;
}

export function applyRunEvent(model: RunModel, event: RunStreamEvent): RunModel {
  switch (event.kind) {
    case "step.started": return withStep({ ...model, status: model.status === "starting" ? "running" : model.status }, event, "running");
    case "step.finished": return withStep(model, event, event.waiting ? "waiting" : "done");
    case "step.failed": return withStep(model, event, event.cancelled ? "cancelled" : event.interrupted === true ? "interrupted" : "failed");
    case "step.waiting": return withStep(model, event, "waiting");
    case "checkpointed":
      return model.checkpoints.some((item) => item.id === event.checkpoint.id) ? model : { ...model, checkpoints: [...model.checkpoints, event.checkpoint] };
    case "replayed": return { ...model, replayed: true };
    case "end": return settle(model, event.status);
    case "ignored": return model;
  }
}

/**
 * What an execution left running becomes when the run stops with a status. The one a cancel stopped is already
 * Cancelled from its own `step.failed` frame; one that failed for its own reason stays Failed.
 */
function settledStatus(node: NodeStatus, status: RunModel["status"]): NodeStatus {
  if (status === "cancelled") return node === "running" ? "cancelled" : node;
  if (status === "interrupted" || status === "paused") return node === "running" ? status : node;
  return node;
}

/** The run stopped with `status`: nodes its last attempt left running take the word that status gives them. */
function settle(model: RunModel, status: RunModel["status"]): RunModel {
  const nodes: Record<string, NodeStatus> = { ...model.nodes };
  const running = Object.keys(nodes).filter((id) => nodes[id] === "running");
  if (status === "cancelled") settleCancelled(nodes, running);
  else if (status === "interrupted") for (const id of running) nodes[id] = "interrupted";
  else if (status === "paused") for (const id of running) nodes[id] = "paused";
  settleWaits(nodes, status);
  const executions = model.executions?.map((item) => {
    const next = settledStatus(item.status, status);
    return next === item.status ? item : { ...item, status: next };
  });
  return { ...model, status, nodes, ...(executions === undefined ? {} : { executions }) };
}

// A cancel stops the nodes still open when the run ended (running, or the next a stopped run was to run);
// the step it aborted is already Cancelled from its own record. Nothing else changes: a Failed node stays Failed.
function settleCancelled(nodes: Record<string, NodeStatus>, open: readonly string[]): void {
  for (const id of open) if (nodes[id] === undefined || nodes[id] === "running") nodes[id] = "cancelled";
}

function withNode(model: RunModel, nodeId: string, status: NodeStatus): RunModel {
  return model.nodes[nodeId] === status ? model : { ...model, nodes: { ...model.nodes, [nodeId]: status } };
}

/**
 * A step's frame: the node takes the status, and so does its execution in that superstep (added in stream order the
 * first time; a replayed frame changes nothing). A frame with no superstep names the node's latest execution, or,
 * when that one has ended, a new one.
 */
function withStep(model: RunModel, event: { readonly nodeId: string; readonly superstep?: number | undefined }, status: NodeStatus): RunModel {
  const next = withNode(model, event.nodeId, status);
  const list = model.executions ?? [];
  let latest = -1;
  list.forEach((item, index) => { if (item.nodeId === event.nodeId) latest = index; });
  const at = event.superstep !== undefined
    ? list.findIndex((item) => item.nodeId === event.nodeId && item.superstep === event.superstep)
    : latest >= 0 && (status !== "running" || list[latest]!.status === "running") ? latest : -1;
  if (at >= 0 && list[at]!.status === status) return next;
  const executions = at >= 0 ? list.map((item, index) => (index === at ? { ...item, status } : item))
    : [...list, { nodeId: event.nodeId, superstep: event.superstep, status }];
  return { ...next, executions };
}

/** One dot per step: every checkpoint but the `finished` copy of the last step. */
export function stepCheckpoints(model: Pick<RunModel, "checkpoints">): readonly StudioCheckpoint[] {
  return model.checkpoints.filter((checkpoint) => checkpoint.phase !== "finished");
}

/** Statuses as of an earlier step: what had finished then, and what it was about to run. */
export function statusesAtCheckpoint(checkpoint: StudioCheckpoint): Record<string, NodeStatus> {
  const nodes: Record<string, NodeStatus> = {};
  for (const id of checkpoint.completedNodeIds) nodes[id] = "done";
  if (checkpoint.phase === "waiting") for (const id of checkpoint.nextNodeIds) nodes[id] = "waiting";
  return nodes;
}
