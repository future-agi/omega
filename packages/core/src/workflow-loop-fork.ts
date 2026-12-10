/**
 * Forks and replays of runs of graphs with loop edges: one concern, pure. A fork that edits a node's output routes it
 * again by the runner's own rules (`WorkflowLoopTracker.route`): when the node decides a loop, the loop edge is decided
 * again with the pass the loop was in, so "approved" ends the loop and "revise" goes round. A loop-back the parent took
 * in that step is undone first (the checkpoint keeps what it cleared). The plan says, per loop, the pass it is in and
 * at most how many more passes may run, including passes in later rounds of enclosing loops ("runs at most 5 more
 * passes"). That count is worked out along the chain of enclosing loops, outermost first (`loopFutures`).
 */
import type { WorkflowLoopGraph } from "./workflow-loop-graph.js";
import { loopMessage, WorkflowLoopTracker, type WorkflowLoopStatus, type WorkflowLoopSummary } from "./workflow-loop-runtime.js";
import { groupIncomingEdges, groupOutgoingEdges, nodeIsReady } from "./workflow-scheduling.js";
import { workflowLoopRouting, type AgentWorkflow, type AgentWorkflowCheckpoint } from "./workflow.js";
import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue } from "./types.js";

/** One loop as a fork or replay from a checkpoint finds it. */
export interface WorkflowForkLoopPlan {
  readonly edgeId: string;
  readonly source: string;
  readonly target: string;
  readonly maxPasses: number;
  /** The pass the loop is in at the checkpoint (1 when not reached yet). */
  readonly pass: number;
  readonly status: WorkflowLoopStatus;
  /**
   * At most how many more times this loop's deciding node (`source`) runs from the checkpoint: the passes left in the
   * loop's current round (the pass in flight included), plus `maxPasses` for every later pass of the innermost loop
   * holding it, whose own count is worked out the same way, out to the outermost loop. It is exact when every pass runs
   * the whole body and no exit condition holds; fewer run when an exit condition holds or a branch skips the deciding
   * node. 0 when nothing can run this loop's body again.
   */
  readonly remainingPasses: number;
  /**
   * Such as "in pass 2 of 3: runs at most 5 more passes (this one included)", "not reached yet: runs at most 8 passes"
   * or "ended: hit 4 passes; runs at most 12 more passes" (an enclosing loop can start it again).
   */
  readonly message: string;
}

/** What a fork's edit routes to in a graph with loop edges: the sets and loop counters of the new checkpoint. */
export interface WorkflowLoopReroute {
  readonly matched: string[];
  readonly next: string[];
  readonly completed: string[];
  readonly scheduled: string[];
  readonly loops: JsonObject;
}

/** Each loop of `workflow` at `checkpoint`, or undefined when the graph has no loop edge. */
export function workflowForkLoopPlans(workflow: AgentWorkflow, checkpoint: AgentWorkflowCheckpoint): WorkflowForkLoopPlan[] | undefined {
  const tracker = WorkflowLoopTracker.create(workflow, checkpoint.state);
  if (tracker === undefined) return undefined;
  const summaries = tracker.summaries();
  const futures = loopFutures(tracker.graph, summaries);
  const plural = (n: number) => `${n} ${n === 1 ? "pass" : "passes"}`;
  // One word order for every count: "runs at most N more passes".
  const more = (n: number) => n === 0 ? "runs no more passes" : `runs at most ${n} more ${n === 1 ? "pass" : "passes"}`;
  return summaries.map((loop) => {
    const { passes: remainingPasses, current } = futures.get(loop.edgeId)!;
    const message = loop.status === "exited"
      ? `ended: ${loopMessage(loop, loop.maxPasses)}${remainingPasses > 0 ? `; ${more(remainingPasses)}` : ""}`
      : loop.status === "pending" ? `not reached yet: ${remainingPasses === 0 ? "runs no passes" : `runs at most ${plural(remainingPasses)}`}`
        : `in pass ${loop.pass} of ${loop.maxPasses}: ${more(remainingPasses)}${current > 0 ? " (this one included)" : ""}`;
    return {
      edgeId: loop.edgeId, source: loop.source, target: loop.target, maxPasses: loop.maxPasses, pass: loop.pass, status: loop.status,
      remainingPasses, message
    };
  });
}

/** A loop's future from a checkpoint: its passes still to come, and whether a round of it is in flight. */
interface LoopFuture {
  /** At most how many more passes of the loop's body run (its deciding node's runs). */
  readonly passes: number;
  /** Of those, the passes left in the round in flight: the pass the loop is in onward (all of them before it starts). */
  readonly current: number;
  /** A pass of this loop is under way, inside passes under way of every loop holding it: what is inside goes on from its counters. */
  readonly inFlight: boolean;
}

/**
 * Each loop's future, outermost first. The run is the outermost round, under way from any checkpoint. For a loop X
 * whose innermost enclosing loop P has future F(P):
 *   - if a pass of P is under way, X goes on in it from its own counters: its passes left in this round (none once it
 *     ended, `maxPasses` before it starts, else `maxPasses - pass + 1`, the one in flight included); every other pass
 *     of P starts X again at pass 1, for at most `maxPasses(X)` passes each: F(X) = own(X) + (F(P) - 1) * maxPasses(X);
 *   - if not (P has not started its round, or ended it), every pass of P still to come starts X again:
 *     F(X) = F(P) * maxPasses(X). An ended P's round is over, so X's counters in it are spent: X's deciding node sits
 *     before P's, which has decided.
 * A pass of X is under way only when X is running inside a pass of P that is under way. At most: each pass runs X's
 * deciding node at most once, an exit condition only ends a loop early, and a branch only skips nodes.
 */
function loopFutures(graph: WorkflowLoopGraph, summaries: readonly WorkflowLoopSummary[]): Map<string, LoopFuture> {
  const byEdge = new Map(summaries.map((loop) => [loop.edgeId, loop]));
  const futures = new Map<string, LoopFuture>();
  const run: LoopFuture = { passes: 1, current: 1, inFlight: true };
  // A loop's enclosing loops are the enclosing loops of its parent plus the parent, so fewer come first.
  for (const info of [...graph.loops].sort((a, b) => a.enclosing.length - b.enclosing.length)) {
    const loop = byEdge.get(info.edgeId)!;
    const parentId = info.enclosing.at(-1);
    const parent = parentId === undefined ? run : futures.get(parentId)!;
    const current = parent.inFlight ? ownRemaining(loop.status, loop.pass, loop.maxPasses) : 0;
    const fresh = parent.passes - (parent.inFlight ? 1 : 0);
    futures.set(info.edgeId, { passes: current + Math.max(0, fresh) * loop.maxPasses, current, inFlight: parent.inFlight && loop.status === "running" });
  }
  return futures;
}

/** The passes left in a loop's current round: none once it ended, all before it starts, else the pass in flight onward. */
function ownRemaining(status: WorkflowLoopStatus, pass: number, maxPasses: number): number {
  return status === "exited" ? 0 : status === "pending" ? maxPasses : Math.max(0, maxPasses - pass + 1);
}

/**
 * Routes the edited nodes' new outputs at `checkpoint` (an `after_superstep` checkpoint of a graph with loop edges):
 * a loop-back an edited node took in that step is undone, each edited node's outgoing edges are matched again (its loop
 * edge decided with the loop's pass), the loop-backs now taken reset their bodies, and every node not scheduled whose
 * incoming edges are ready runs next.
 */
export function rerouteWithLoops(
  workflow: AgentWorkflow, checkpoint: AgentWorkflowCheckpoint, edited: readonly string[], nodes: JsonObject, definition = workflow
): WorkflowLoopReroute {
  // Loop state belongs to declarations; expanded instances keep their scheduling and matched-edge identities.
  const tracker = WorkflowLoopTracker.create(definition, checkpoint.state)!;
  const mapping = workflowLoopRouting({ sendInstances: (ownField(checkpoint.state, "sendInstances") ?? {}) as JsonObject, loops: tracker });
  const sets = {
    completed: new Set(checkpoint.completedNodeIds), scheduled: new Set(checkpoint.scheduledNodeIds), matchedEdges: new Set(checkpoint.matchedEdgeIds)
  };
  for (const nodeId of edited) tracker.undoEntry(mapping.nodeId(nodeId), checkpoint.superstep, sets);
  const outgoing = groupOutgoingEdges(workflow);
  const deciding = new Set(edited.flatMap((id) => (outgoing.get(id) ?? []).filter((edge) => edge.loop !== undefined).map(mapping.edgeId)));
  for (const edge of workflow.edges) if (edge.loop !== undefined && deciding.has(mapping.edgeId(edge))) sets.matchedEdges.delete(edge.id);
  const taken = new Set<string>();
  for (const nodeId of edited) {
    const routes = outgoing.get(nodeId) ?? [];
    for (const edge of tracker.route(nodeId, routes.map((edge) => ({ ...edge, id: mapping.edgeId(edge) })), (nodes[nodeId] ?? null) as JsonValue,
      checkpoint.superstep, sets.matchedEdges).map((edge) => routes.find((route) => mapping.edgeId(route) === edge.id)!)) {
      sets.matchedEdges.add(edge.id);
      taken.add(edge.id);
    }
  }
  // As in the runner, a new declared pass clears old instance routes, not completed instance histories.
  const priorLoops = tracker.summaries();
  tracker.enter(checkpoint.superstep, sets);
  for (const edge of workflow.edges) if (taken.has(edge.id) && !taken.has(mapping.edgeId(edge))) sets.matchedEdges.delete(mapping.edgeId(edge));
  for (const loop of tracker.summaries()) {
    if (priorLoops.find((prior) => prior.edgeId === loop.edgeId)?.pass === loop.pass) continue;
    const body = new Set(tracker.graph.byEdge.get(loop.edgeId)!.body);
    for (const edge of workflow.edges) if (edge.loop === undefined && mapping.nodeId(edge.source) !== edge.source
      && body.has(mapping.nodeId(edge.source))) sets.matchedEdges.delete(edge.id);
  }
  const incoming = groupIncomingEdges(workflow);
  const next = workflow.nodes
    .filter((node) => !sets.scheduled.has(node.id) && nodeIsReady(node.id, incoming.get(node.id) ?? [], incoming, sets.scheduled, sets.completed, sets.matchedEdges))
    .map((node) => node.id);
  const order = workflow.nodes.map((node) => node.id);
  return {
    matched: workflow.edges.map((edge) => edge.id).filter((id) => sets.matchedEdges.has(id)),
    next,
    completed: order.filter((id) => sets.completed.has(id)),
    scheduled: order.filter((id) => sets.scheduled.has(id)),
    loops: tracker.toJson()
  };
}

/**
 * Every node that can still run from `frontier`, not counting nodes already finished, except that a loop edge whose
 * loop can still go round (at `checkpoint`) makes its whole body able to run again. `redecided` names nodes that run
 * again and decide their loop afresh, so an early exit they produced does not close it.
 */
export function reachableWithLoops(
  workflow: AgentWorkflow, checkpoint: AgentWorkflowCheckpoint, frontier: readonly string[], finished: ReadonlySet<string>, definition = workflow,
  redecided: readonly string[] = []
): string[] {
  // Instance edges route through the declared loop, not a second loop with a truncated body.
  const tracker = WorkflowLoopTracker.create(definition, checkpoint.state);
  const graph = tracker?.graph;
  const mapping = workflowLoopRouting({ sendInstances: (ownField(checkpoint.state, "sendInstances") ?? {}) as JsonObject, loops: tracker });
  const plans = workflowForkLoopPlans(definition, checkpoint) ?? [];
  // A loop that exited early stays able to go round when its deciding node runs again (a reopened child replaces the
  // output that ended it), exactly as the runner can then take the back edge on resume.
  const deciding = new Set(redecided.map((id) => mapping.nodeId(id)));
  const goesRound = new Set(plans.filter((plan) => plan.pass < plan.maxPasses && (plan.status !== "exited" || deciding.has(plan.source)))
    .map((plan) => plan.edgeId));
  const outgoing = groupOutgoingEdges(workflow);
  const reopened = new Set<string>();
  const seen = new Set<string>();
  const queue = frontier.filter((id) => !finished.has(id));
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const edge of outgoing.get(id) ?? []) {
      if (edge.loop !== undefined) {
        const edgeId = mapping.edgeId(edge);
        if (!goesRound.has(edgeId)) continue;
        for (const member of graph?.byEdge.get(edgeId)?.body ?? []) { reopened.add(member); if (!seen.has(member)) queue.push(member); }
        continue;
      }
      if ((!finished.has(edge.target) || reopened.has(edge.target)) && !seen.has(edge.target)) queue.push(edge.target);
    }
  }
  return workflow.nodes.map((node) => node.id).filter((id) => seen.has(id));
}
