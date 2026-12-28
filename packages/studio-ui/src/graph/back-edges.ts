// Which edges of a graph document go back (STUDIO-10X §6.5, loops): one concern, pure. A loop is drawn as a loop, never
// flattened: the edges that go back to an earlier step are set apart, so the layout ranks the graph by its forward edges
// only (the step a loop returns to stays above the step that sends it back) and the map draws them as back edges on
// the side. An edge goes back when it declares a loop (`loop: { until, maxPasses }`, core's bounded loops), when it
// returns to its own source (a self loop), or, for a graph that declares no loop (a LangGraph cycle, say), when a
// depth-first walk from the level's entry steps, in declared order, finds it returning to a step on the walk's path.
// The walk is deterministic, so the same declaration always sets apart the same edges. Each level (the top graph,
// and each expanded nested graph) is read on its own, as the layout lays it out. A declared loop edge that closes no
// cycle (its target cannot reach its source; core refuses such a graph) is drawn as a forward edge.

import type { StudioGraphDocument, StudioGraphEdge, StudioGraphNode } from "@omega/studio-protocol/client";

type Doc = Pick<StudioGraphDocument, "nodes" | "edges"> & Partial<Pick<StudioGraphDocument, "entryNodeIds">>;

export interface LoopFacts {
  /** Edges that go back to an earlier step, self loops included. */
  readonly back: ReadonlySet<string>;
  /** Edges that return to their own source. */
  readonly self: ReadonlySet<string>;
  /** For each back edge, the steps a pass runs again: those on a forward path from its target to its source. */
  readonly bodies: ReadonlyMap<string, readonly string[]>;
}

/** A step's loop, for its card: the edge that sends it round and the most passes the edge declares, when it does. */
export interface NodeLoop {
  readonly edgeId: string;
  readonly maxPasses: number | undefined;
}

const NONE: LoopFacts = { back: new Set(), self: new Set(), bodies: new Map() };

export function loopFacts(doc: Doc): LoopFacts {
  if (doc.edges.length === 0) return NONE;
  const back = new Set<string>();
  const self = new Set<string>();
  const byParent = new Map<string | null, StudioGraphNode[]>();
  for (const node of doc.nodes) byParent.set(node.parentId, [...(byParent.get(node.parentId) ?? []), node]);
  const entries = new Map<string | null, readonly string[]>([[null, doc.entryNodeIds ?? []]]);
  for (const node of doc.nodes) if (node.subgraph?.expanded === true) entries.set(node.id, node.subgraph.entryNodeIds);
  for (const [parentId, nodes] of byParent) {
    const ids = new Set(nodes.map((node) => node.id));
    const edges = doc.edges.filter((edge) => edge.parentId === parentId && ids.has(edge.source) && ids.has(edge.target));
    for (const edge of edges) {
      if (edge.source === edge.target) { self.add(edge.id); back.add(edge.id); } else if (edge.loop !== undefined) back.add(edge.id);
    }
    for (const id of walkBackEdges(nodes, edges.filter((edge) => !back.has(edge.id)), entries.get(parentId) ?? [])) back.add(id);
  }
  // A declared loop edge whose target cannot reach its source along forward edges closes no cycle (core refuses such
  // a graph): it is drawn as the forward edge it is. Dropping it cannot make a cycle, since that would need that path.
  for (const edge of doc.edges) {
    if (!back.has(edge.id) || self.has(edge.id)) continue;
    const forward = doc.edges.filter((other) => !back.has(other.id));
    if (!reach(forward, edge.target, (item) => item.source, (item) => item.target).has(edge.source)) back.delete(edge.id);
  }
  const forward = doc.edges.filter((edge) => !back.has(edge.id));
  const bodies = new Map<string, readonly string[]>();
  for (const edge of doc.edges) if (back.has(edge.id)) bodies.set(edge.id, loopBody(forward, edge));
  return { back, self, bodies };
}

/**
 * The back edges a depth-first walk finds among `edges`: from the level's entry steps, then from each step no forward
 * edge enters, then from any step not reached yet, all in declared order; an edge to a step on the walk's path goes back.
 */
function walkBackEdges(nodes: readonly StudioGraphNode[], edges: readonly StudioGraphEdge[], entryIds: readonly string[]): string[] {
  const out = new Map<string, StudioGraphEdge[]>();
  const entered = new Set<string>();
  for (const edge of edges) { out.set(edge.source, [...(out.get(edge.source) ?? []), edge]); entered.add(edge.target); }
  const order = nodes.map((node) => node.id);
  const known = new Set(order);
  const starts = [...entryIds.filter((id) => known.has(id)), ...order.filter((id) => !entered.has(id)), ...order];
  const state = new Map<string, "open" | "done">();
  const found: string[] = [];
  for (const start of starts) {
    if (state.has(start)) continue;
    // An explicit stack (no recursion), so a long chain never overflows: each frame is a step and its next edge.
    const stack: Array<{ readonly id: string; next: number }> = [{ id: start, next: 0 }];
    state.set(start, "open");
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const edge = out.get(frame.id)?.[frame.next];
      if (edge === undefined) { state.set(frame.id, "done"); stack.pop(); continue; }
      frame.next += 1;
      const seen = state.get(edge.target);
      if (seen === "open") found.push(edge.id);
      else if (seen === undefined) { state.set(edge.target, "open"); stack.push({ id: edge.target, next: 0 }); }
    }
  }
  return found;
}

/** The steps on a forward path from the back edge's target to its source (both included), in declared order. */
function loopBody(forward: readonly StudioGraphEdge[], edge: StudioGraphEdge): readonly string[] {
  if (edge.source === edge.target) return [edge.source];
  const from = reach(forward, edge.target, (item) => item.source, (item) => item.target);
  const to = reach(forward, edge.source, (item) => item.target, (item) => item.source);
  return [...from].filter((id) => to.has(id));
}

function reach(edges: readonly StudioGraphEdge[], start: string, from: (edge: StudioGraphEdge) => string, to: (edge: StudioGraphEdge) => string): Set<string> {
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length > 0) {
    const at = queue.shift()!;
    for (const edge of edges) if (from(edge) === at && !seen.has(to(edge))) { seen.add(to(edge)); queue.push(to(edge)); }
  }
  return seen;
}

/** The innermost loop each step sits in (the one with the smallest body), for "pass 2 · max 3" on a running card. */
export function nodeLoops(doc: Pick<StudioGraphDocument, "edges">, facts: LoopFacts): ReadonlyMap<string, NodeLoop> {
  const loops = new Map<string, { loop: NodeLoop; size: number }>();
  for (const edge of doc.edges) {
    const body = facts.bodies.get(edge.id);
    if (body === undefined) continue;
    for (const id of body) {
      const was = loops.get(id);
      if (was !== undefined && was.size <= body.length) continue;
      loops.set(id, { loop: { edgeId: edge.id, maxPasses: edge.loop?.maxPasses }, size: body.length });
    }
  }
  return new Map([...loops].map(([id, { loop }]) => [id, loop]));
}
