// Breakpoints for a workflow run: one concern. Which nodes a run pauses before or after, the typed
// refusal of a breakpoint that could never fire, the decision taken at each `after_superstep`
// checkpoint, and the typed pause a paused run carries.
//
// A breakpoint pause is a resumable `waiting` run, never a failure and never an approval: its last
// checkpoint is the `after_superstep` checkpoint it stopped at, and its output is
// `{ waiting: { kind: "breakpoint", ... } }`. So `claimWaitingWorkflowRun`, `AgentWorkflowRunner.resume`
// (or `app.resumeWorkflow`) and `continueWorkflowRunRecord` continue it like any waiting run, under the
// same durable run id.

import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue } from "./types.js";
import { isWorkflowShape, MAX_WORKFLOW_NESTING_DEPTH } from "./workflow-shape.js";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunOutput } from "./workflow.js";

/** Root node ids or graph-qualified ids of nodes of embedded workflow and map children, at any depth. */
export interface WorkflowBreakpoints {
  /**
   * Pause before one of these nodes runs: the run stops at the checkpoint that schedules it, and a resume
   * from that checkpoint runs it. An entry breakpoint creates an initial checkpoint with input applied,
   * no nodes executed, and superstep -1; resuming it starts superstep 0.
   */
  readonly before?: readonly string[];
  /**
   * Pause once one of these nodes has finished, at the checkpoint after its superstep. If no nodes
   * remain, the checkpoint retains the terminal output and resuming completes without repeating a step.
   */
  readonly after?: readonly string[];
}

/**
 * Breakpoints, or a function read at the initial frontier and every `after_superstep` checkpoint so a
 * caller (a debugger UI) can change them while the run is live. Only the value read when the run starts
 * is validated; later values fire only for nodes scheduled next (`before`) or just finished (`after`).
 */
export type WorkflowBreakpointsSource = WorkflowBreakpoints | (() => WorkflowBreakpoints);

/** Why breakpoints were refused. */
export type WorkflowBreakpointErrorCode =
  | "breakpoint_invalid"
  | "breakpoint_unknown_node"
  /** Legacy code retained for compatibility; entry breakpoints are now supported. */
  | "breakpoint_before_entry"
  /** Legacy code retained for compatibility; terminal after-breakpoints are now supported. */
  | "breakpoint_after_terminal";

/** Thrown before any step runs when the run's breakpoints could never fire as asked. */
export class WorkflowBreakpointError extends Error {
  constructor(
    /** What is wrong with the breakpoints. */
    readonly code: WorkflowBreakpointErrorCode,
    /** The node the refused breakpoint names, when one does. */
    readonly nodeId: string | undefined,
    message: string
  ) {
    super(message);
    this.name = "WorkflowBreakpointError";
  }
}

/**
 * The pause a run stopped at a breakpoint carries, as `output.waiting`.
 *
 * An object type, not an interface extending JsonObject: a declared index signature rejects the optional
 * `drained` member for consumers that leave exactOptionalPropertyTypes off, and the type is still a JsonValue.
 */
export type WorkflowBreakpointPause = {
  readonly kind: "breakpoint";
  /** The `after_superstep` checkpoint the run stopped at; continue from it. */
  readonly checkpointId: string;
  /** The `before` breakpoints that fired: nodes the checkpoint schedules next. */
  readonly before: string[];
  /** The `after` breakpoints that fired: nodes that finished in the superstep before the checkpoint. */
  readonly after: string[];
  /** Every node a resume from the checkpoint runs first; siblings of a `before` node pause with it. */
  readonly nextNodeIds: string[];
  /** A sentence for logs and UIs, such as `Paused before final.`. */
  readonly reason: string;
  /** Set when the run's `drain` signal stopped it, not a configured breakpoint. */
  readonly drained?: true;
};

// Projected ids were checked by the root run; a child never refuses them and only matches its own nodes with them.
const localBreakpoints = new WeakSet<WorkflowBreakpoints>();

function breakpointField(value: WorkflowBreakpoints | undefined, field: keyof WorkflowBreakpoints): readonly string[] | undefined {
  return value && value !== Object.prototype ? ownField(value, field) : undefined;
}

/** Read the current settings. For a live frontier, ignore ids that cannot identify a unique target. */
export function resolveWorkflowBreakpoints(source: WorkflowBreakpointsSource | undefined, workflow?: AgentWorkflow): WorkflowBreakpoints | undefined {
  const value = typeof source === "function" ? source() : source;
  if (!workflow || !value || localBreakpoints.has(value)) return value;
  const before = breakpointField(value, "before");
  const after = breakpointField(value, "after");
  const lists = { before: Array.isArray(before) ? before : [], after: Array.isArray(after) ? after : [] };
  if (!workflow.nodes.some(({ id }) => id.includes(":") && (lists.before.includes(id) || lists.after.includes(id)))) return lists;
  const targets = childTargets(workflow.nodes);
  return { before: lists.before.filter(id => targets.get(id) !== null), after: lists.after.filter(id => targets.get(id) !== null) };
}

/**
 * Refuses breakpoints that could never fire as asked, with a {@link WorkflowBreakpointError}: a list that
 * is not an array of node ids, a breakpoint that names an unknown node, or an ambiguous qualified id: one that
 * names both a root node and a child node, or more than one child node.
 * Runs before any step (and, through `app.runWorkflow`, before any tool is registered).
 */
export function assertWorkflowBreakpoints(workflow: AgentWorkflow, breakpoints: WorkflowBreakpoints | undefined): void {
  // A child's projected breakpoints were checked against the declared child graph when the root run started;
  // an id the running child no longer declares cannot fire, and a live change is never refused.
  if (breakpoints === undefined || localBreakpoints.has(breakpoints)) return;
  if (typeof breakpoints !== "object" || breakpoints === null) {
    throw new WorkflowBreakpointError("breakpoint_invalid", undefined, "Workflow breakpoints must be an object: { before?: nodeId[], after?: nodeId[] }.");
  }
  const nodes = Array.isArray(workflow.nodes) ? workflow.nodes : [];
  const nodeIds = new Set(nodes.map((node) => node.id));
  const before = breakpointList(breakpointField(breakpoints, "before"), "before");
  const after = breakpointList(breakpointField(breakpoints, "after"), "after");
  const requested = new Set([...before, ...after]);
  if ([...requested].some(id => id.includes(":"))) {
    for (const [id, target] of childTargets(nodes)) {
      if (!requested.has(id)) continue;
      if (nodeIds.has(id) || !target) {
        throw new WorkflowBreakpointError("breakpoint_invalid", id, `Ambiguous breakpoint ${id}: it names more than one root or child node.`);
      }
      nodeIds.add(id);
    }
  }
  for (const nodeId of before) {
    assertKnownNode(nodeIds, nodeId, "before");
  }
  for (const nodeId of after) {
    assertKnownNode(nodeIds, nodeId, "after");
  }
}

/**
 * Every qualified id a node of an embedded workflow or map child names, at any depth up to the nesting cap,
 * mapped to the direct child step that holds it and the remainder that step's own runner resolves. Ids are
 * never split: a parent id and a local id can both contain colons, so an id two paths produce maps to null.
 */
function childTargets(nodes: AgentWorkflow["nodes"], depth = 0) {
  const roots = new Set(nodes.map(node => node.id));
  const targets = new Map<string, { parent: string; local: string } | null>();
  const add = (id: string, target: { parent: string; local: string } | null) =>
    targets.set(id, target === null || roots.has(id) || targets.has(id) ? null : target);
  // A graph at the cap embeds nothing core would run, so nothing below it is a breakpoint target.
  if (depth >= MAX_WORKFLOW_NESTING_DEPTH) return targets;
  for (const parent of nodes) {
    if (parent.kind !== "workflow" && parent.kind !== "map") continue;
    const config = ownField(parent, "config");
    // A "stateless" child (MA14) keeps no checkpoint and cannot pause: its nodes are not breakpoint targets.
    if (isJsonObject(config) && ownField(config, "persistence") === "stateless") continue;
    const graph = isJsonObject(config) ? ownField(config, "workflow") : undefined;
    if (!isWorkflowShape(graph)) continue;
    const child = graph as unknown as AgentWorkflow;
    for (const node of child.nodes) add(`${parent.id}:${node.id}`, { parent: parent.id, local: node.id });
    // The child's runner projects the remainder into its own children in turn.
    for (const [local, target] of childTargets(child.nodes, depth + 1)) {
      add(`${parent.id}:${local}`, target === null ? null : { parent: parent.id, local });
    }
  }
  return targets;
}

/**
 * Project the ids one direct child step holds, as that child's local ids, retaining live changes at the child's
 * own step boundaries. A deep id travels down as its remainder (`route:lookup` for step `outer`), which the
 * child's runner projects into its own child in turn.
 */
export function childBreakpointSource(source: WorkflowBreakpointsSource, parent: AgentWorkflow, parentId: string): WorkflowBreakpointsSource {
  const targets = childTargets(parent.nodes);
  const project = (ids: readonly string[] | undefined) => Array.isArray(ids) ? ids.flatMap((id: string) => {
    const target = targets.get(id);
    return target?.parent === parentId ? [target.local] : [];
  }) : [];
  return () => {
    const value = resolveWorkflowBreakpoints(source);
    const points = {
      before: project(breakpointField(value, "before")),
      after: project(breakpointField(value, "after"))
    };
    localBreakpoints.add(points);
    return points;
  };
}

/**
 * The decision at one `after_superstep` checkpoint: the pause when a `before` node is scheduled next or an
 * `after` node finished in the superstep, else undefined. An empty next frontier can still pause `after`.
 */
export function workflowBreakpointPause(
  breakpoints: WorkflowBreakpoints | undefined,
  checkpoint: AgentWorkflowCheckpoint,
  finishedNodeIds: readonly string[]
): WorkflowBreakpointPause | undefined {
  if (breakpoints === undefined || checkpoint.phase !== "after_superstep") {
    return undefined;
  }
  const beforeList = breakpointField(breakpoints, "before");
  const afterList = breakpointField(breakpoints, "after");
  const beforeIds = new Set(Array.isArray(beforeList) ? beforeList : []);
  const afterIds = new Set(Array.isArray(afterList) ? afterList : []);
  const before = checkpoint.nextNodeIds.filter((nodeId) => beforeIds.has(nodeId));
  const after = finishedNodeIds.filter((nodeId) => afterIds.has(nodeId));
  if (before.length === 0 && after.length === 0) {
    return undefined;
  }
  return makePause(checkpoint.id, before, after, [...checkpoint.nextNodeIds]);
}

/** A child checkpoint stays inside the enclosing step. Only ids displayed to the user are qualified. */
export function qualifyChildPause(parentId: string, pause: WorkflowBreakpointPause): WorkflowBreakpointPause {
  const qualify = (id: string) => `${parentId}:${id}`;
  return makePause(pause.checkpointId, pause.before.map(qualify), pause.after.map(qualify), pause.nextNodeIds.map(qualify));
}

/** Only a barrier consisting entirely of child breakpoints is a breakpoint-only pause. */
export function childBarrierPause(checkpointId: string, waits: readonly (JsonObject | undefined)[]): WorkflowBreakpointPause | undefined {
  const states = waits.flatMap(wait => wait && Object.hasOwn(wait, "pending") && Array.isArray(wait.pending) ? wait.pending : [wait]);
  if (!states.length || !states.every(isBreakpointPause)) return undefined;
  const ids = (field: "before" | "after" | "nextNodeIds") => [...new Set(states.flatMap(state => state[field]))];
  return makePause(checkpointId, ids("before"), ids("after"), ids("nextNodeIds"));
}

function makePause(checkpointId: string, before: string[], after: string[], nextNodeIds: string[]): WorkflowBreakpointPause {
  const reasons = [
    ...(before.length > 0 ? [`before ${before.join(", ")}`] : []),
    ...(after.length > 0 ? [`after ${after.join(", ")}`] : [])
  ];
  return {
    kind: "breakpoint",
    checkpointId,
    before,
    after,
    nextNodeIds,
    reason: `Paused ${reasons.join(" and ")}.`
  };
}

/**
 * The breakpoint pause a run is stopped at, or undefined. Only a `waiting` run whose output is a breakpoint
 * pause for its own last checkpoint counts, so a run that went on after the pause is not reported as paused.
 */
export function workflowRunBreakpointPause(
  run: Pick<AgentWorkflowRunOutput, "status" | "output" | "checkpoints">
): WorkflowBreakpointPause | undefined {
  if (run.status !== "waiting" || !isJsonObject(run.output)) {
    return undefined;
  }
  const waiting = run.output.waiting;
  if (!isBreakpointPause(waiting)) {
    return undefined;
  }
  return waiting.checkpointId === run.checkpoints.at(-1)?.id ? waiting : undefined;
}

function breakpointList(value: unknown, side: "before" | "after"): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new WorkflowBreakpointError("breakpoint_invalid", undefined, `Workflow breakpoints.${side} must be a list of node ids.`);
  }
  return value as readonly string[];
}

function assertKnownNode(nodeIds: ReadonlySet<string>, nodeId: string, side: "before" | "after"): void {
  if (!nodeIds.has(nodeId)) {
    throw new WorkflowBreakpointError("breakpoint_unknown_node", nodeId, `Breakpoint ${side} ${nodeId}: the workflow has no node ${nodeId}.`);
  }
}

/** Whether a waiting state is a breakpoint pause: its kind, checkpoint id and id lists. */
export function isWorkflowBreakpointPause(value: JsonValue | undefined): value is WorkflowBreakpointPause {
  return isBreakpointPause(value);
}

function isBreakpointPause(value: JsonValue | undefined): value is WorkflowBreakpointPause {
  return isJsonObject(value) &&
    value.kind === "breakpoint" &&
    typeof value.checkpointId === "string" &&
    isStringList(value.before) &&
    isStringList(value.after) &&
    isStringList(value.nextNodeIds);
}

function isStringList(value: JsonValue | undefined): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
