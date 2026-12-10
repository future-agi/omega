/**
 * Bounded loops in a workflow graph, analysed: one concern, pure. A loop edge goes back to an earlier node and declares
 * how the loop ends (`loop.until`, a condition on the loop edge's source output, in the same language as an edge's
 * `condition`) and its ceiling (`loop.maxPasses`). Without its loop edges the graph is acyclic; a loop's body is every
 * node on a path from the loop edge's target to its source over the other edges, both ends included. Bodies sit side by
 * side or one inside another, and a node is the source of at most one loop edge, so the most times any node can run is
 * the product of the `maxPasses` of the loops holding it: the ceiling a run can be shown before it starts.
 */
import type { AgentWorkflow, AgentWorkflowCondition, AgentWorkflowEdge } from "./workflow.js";

/** What a loop edge declares: when the loop ends, and the most passes through its body. */
export interface AgentWorkflowLoop {
  /**
   * The exit condition, tested on the loop edge's source output like an edge `condition` (for example
   * `{ path: "output.content", equals: "APPROVED" }`). Once it holds, the loop ends and the edge is not taken.
   */
  readonly until: AgentWorkflowCondition;
  /** The most passes through the loop's body, the first included: a whole number from 1 to `MAX_WORKFLOW_LOOP_PASSES`. */
  readonly maxPasses: number;
}

/** The largest `maxPasses` a loop edge may declare. */
export const MAX_WORKFLOW_LOOP_PASSES = 1000;

/** One loop of a graph whose loop edges validated. */
export interface WorkflowLoopInfo {
  readonly edgeId: string;
  /** The node whose output decides whether the loop goes round again. */
  readonly source: string;
  /** The node a new pass starts at. */
  readonly target: string;
  readonly until: AgentWorkflowCondition;
  readonly maxPasses: number;
  /** Every node on a path from `target` to `source` over the graph's other edges, both included, in node order. */
  readonly body: readonly string[];
  /** The loops whose bodies hold this one, outermost first. */
  readonly enclosing: readonly string[];
}

/** Validated loop bodies indexed by edge, deciding node and the nodes each body contains. */
export interface WorkflowLoopGraph {
  /** In edge order. */
  readonly loops: readonly WorkflowLoopInfo[];
  readonly byEdge: ReadonlyMap<string, WorkflowLoopInfo>;
  readonly bySource: ReadonlyMap<string, WorkflowLoopInfo>;
  /** For each node in some loop body, the loops holding it, outermost first. */
  readonly nodeLoops: ReadonlyMap<string, readonly WorkflowLoopInfo[]>;
}

/** The most runs a graph can make, worked out from its loop declarations before it runs. */
export interface WorkflowLoopCeiling {
  /** For each node, the most times it can run in one run: the product of the `maxPasses` of the loops holding it (1 outside them). */
  readonly nodeRuns: Readonly<Record<string, number>>;
  /** Their sum: the most step runs one run can make. A step's retries count once, and so does a map step's list of items. */
  readonly maxStepRuns: number;
  /** Each loop: its edge, ends, `maxPasses`, body and enclosing loops. */
  readonly loops: readonly WorkflowLoopInfo[];
}

/** Options for `workflowLoopEdge`: the loop's exit condition and ceiling, and the edge's id and label. */
export interface WorkflowLoopEdgeOptions extends AgentWorkflowLoop {
  /** Defaults to `<source>-<target>-loop`. */
  readonly id?: string;
  readonly label?: string;
}

/**
 * A loop edge from `source` back to the earlier node `target`: taken while `until` does not hold on `source`'s output,
 * for at most `maxPasses` passes through the nodes between them. For example
 * `workflowLoopEdge("review", "draft", { until: { path: "output.content", equals: "APPROVED" }, maxPasses: 3 })`.
 */
export function workflowLoopEdge(source: string, target: string, options: WorkflowLoopEdgeOptions): AgentWorkflowEdge {
  return {
    id: options.id ?? `${source}-${target}-loop`,
    source,
    target,
    ...(options.label === undefined ? {} : { label: options.label }),
    loop: { until: options.until, maxPasses: options.maxPasses }
  };
}

/** Whether `edge` is a loop edge (it declares `loop`). */
export function isWorkflowLoopEdge(edge: AgentWorkflowEdge): boolean {
  return edge.loop !== undefined;
}

/** Whether any edge of `workflow` is a loop edge. */
export function workflowHasLoopEdges(workflow: Pick<AgentWorkflow, "edges">): boolean {
  return workflow.edges.some(isWorkflowLoopEdge);
}

/** The graph's edges that are not loop edges: acyclic in a valid graph. */
export function forwardWorkflowEdges(workflow: Pick<AgentWorkflow, "edges">): AgentWorkflowEdge[] {
  return workflow.edges.filter((edge) => !isWorkflowLoopEdge(edge));
}

/** Nodes reachable from `start` (itself included) over `edges`. */
export function reachableOver(edges: readonly AgentWorkflowEdge[], start: string, reverse = false): Set<string> {
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    const [from, to] = reverse ? [edge.target, edge.source] : [edge.source, edge.target];
    next.set(from, [...(next.get(from) ?? []), to]);
  }
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...(next.get(id) ?? []));
  }
  return seen;
}

/** The body of the loop `source → target`: nodes reachable from `target` that reach `source`, over `forward` edges, in node order. */
export function workflowLoopBody(workflow: Pick<AgentWorkflow, "nodes">, forward: readonly AgentWorkflowEdge[], source: string, target: string): string[] {
  const fromTarget = reachableOver(forward, target);
  const toSource = reachableOver(forward, source, true);
  return workflow.nodes.map((node) => node.id).filter((id) => fromTarget.has(id) && toSource.has(id));
}

/**
 * The loops of a graph whose loop declarations validated (see `workflowLoopIssues`), or undefined when it has no loop
 * edge. A loop edge with a malformed declaration is left out; validation reports it.
 */
export function workflowLoopGraph(workflow: AgentWorkflow): WorkflowLoopGraph | undefined {
  if (!workflowHasLoopEdges(workflow)) return undefined;
  const forward = forwardWorkflowEdges(workflow);
  const declared = workflow.edges.filter((edge) => isWellFormedLoop(edge.loop)).map((edge) => ({
    edge, body: workflowLoopBody(workflow, forward, edge.source, edge.target)
  }));
  const loops: WorkflowLoopInfo[] = declared.map(({ edge, body }) => {
    // Bodies nest or are disjoint (validation), so a strictly larger body holding every node of this one encloses it.
    const enclosing = declared
      .filter((other) => other.edge.id !== edge.id && other.body.length > body.length && body.every((id) => other.body.includes(id)))
      .sort((a, b) => b.body.length - a.body.length)
      .map((other) => other.edge.id);
    const loop = edge.loop!;
    return { edgeId: edge.id, source: edge.source, target: edge.target, until: loop.until, maxPasses: loop.maxPasses, body, enclosing };
  });
  const byEdge = new Map(loops.map((loop) => [loop.edgeId, loop]));
  const nodeLoops = new Map<string, WorkflowLoopInfo[]>();
  for (const loop of loops) {
    for (const id of loop.body) nodeLoops.set(id, [...(nodeLoops.get(id) ?? []), loop]);
  }
  for (const [id, list] of nodeLoops) nodeLoops.set(id, list.sort((a, b) => b.body.length - a.body.length));
  return { loops, byEdge, bySource: new Map(loops.map((loop) => [loop.source, loop])), nodeLoops };
}

/** The most runs `workflow` can make, from its loop declarations. A graph without loops runs each node at most once. */
export function workflowLoopCeiling(workflow: AgentWorkflow): WorkflowLoopCeiling {
  const graph = workflowLoopGraph(workflow);
  const nodeRuns: Record<string, number> = {};
  for (const node of workflow.nodes) {
    nodeRuns[node.id] = (graph?.nodeLoops.get(node.id) ?? []).reduce((product, loop) => product * loop.maxPasses, 1);
  }
  return { nodeRuns, maxStepRuns: Object.values(nodeRuns).reduce((sum, runs) => sum + runs, 0), loops: graph?.loops ?? [] };
}

/** `loop.until` is a condition object and `loop.maxPasses` a whole number from 1 to `MAX_WORKFLOW_LOOP_PASSES`. */
export function isWellFormedLoop(loop: unknown): loop is AgentWorkflowLoop {
  if (!isPlainObject(loop)) return false;
  return isPlainObject(loop.until) && isValidMaxPasses(loop.maxPasses);
}

/** Whether `value` is a whole number from 1 to `MAX_WORKFLOW_LOOP_PASSES`. */
export function isValidMaxPasses(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_WORKFLOW_LOOP_PASSES;
}

/**
 * A cycle of `edges`, found depth-first from each node in node order and along edges in their order (as the acyclic check
 * always has): the node met again, and the path from it back to itself.
 */
export function findWorkflowCycle(
  nodeIds: readonly string[],
  edges: readonly AgentWorkflowEdge[]
): { readonly node: string; readonly path: readonly string[]; readonly edgeIds: readonly string[] } | undefined {
  const outgoing = new Map<string, AgentWorkflowEdge[]>();
  for (const edge of edges) {
    const bucket = outgoing.get(edge.source);
    if (bucket === undefined) outgoing.set(edge.source, [edge]);
    else bucket.push(edge);
  }
  const visiting: string[] = [];
  const activeIndex = new Map<string, number>();
  const via: string[] = [];
  const visited = new Set<string>();
  const visit = (nodeId: string): { node: string; path: string[]; edgeIds: string[] } | undefined => {
    const at = activeIndex.get(nodeId);
    if (at !== undefined) return { node: nodeId, path: [...visiting.slice(at), nodeId], edgeIds: via.slice(at) };
    if (visited.has(nodeId)) return undefined;
    activeIndex.set(nodeId, visiting.length);
    visiting.push(nodeId);
    for (const edge of outgoing.get(nodeId) ?? []) {
      via.push(edge.id);
      const cycle = visit(edge.target);
      if (cycle) return cycle;
      via.pop();
    }
    visiting.pop();
    activeIndex.delete(nodeId);
    visited.add(nodeId);
    return undefined;
  };
  for (const id of nodeIds) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return undefined;
}

/** The shortest path of node ids from `from` to `to` over `edges` (`[from]` when they are the same node), or undefined. */
export function shortestWorkflowPath(edges: readonly AgentWorkflowEdge[], from: string, to: string): string[] | undefined {
  const previous = new Map<string, string | null>([[from, null]]);
  const queue = [from];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (id === to) break;
    for (const edge of edges) {
      if (edge.source === id && !previous.has(edge.target)) {
        previous.set(edge.target, id);
        queue.push(edge.target);
      }
    }
  }
  if (!previous.has(to)) return undefined;
  const path: string[] = [];
  for (let id: string | null = to; id !== null; id = previous.get(id) ?? null) path.unshift(id);
  return path;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
