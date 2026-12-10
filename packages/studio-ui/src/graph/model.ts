// How the graph document reads on the canvas: one concern, pure. Edge labels come from the declared label or
// the declared condition (never invented) and are cut at 24 characters with the full text kept for the
// tooltip; validation issues attach to the node they name (for a list of graph checks: the map draws none); a node
// cut by the xray depth says what it holds. A node's own words are node-words.ts.

import type { StudioGraphDocument, StudioGraphEdge, StudioGraphIssue, StudioGraphNode } from "@omega/studio-protocol/client";

export const EDGE_LABEL_LIMIT = 24;

export interface EdgeText {
  /** The full label or condition, for the tooltip. */
  readonly full: string;
  /** What the canvas shows (at most EDGE_LABEL_LIMIT characters). */
  readonly short: string;
  /** A loop's ceiling (" · max 3"), the end of `short`: the map draws it apart from the condition, so it is never cut. */
  readonly ceiling?: string;
}

export function edgeText(edge: Pick<StudioGraphEdge, "label" | "condition"> & Partial<Pick<StudioGraphEdge, "loop">>): EdgeText | undefined {
  if (edge.loop !== undefined) return loopText(edge.label, edge.loop);
  const full = edge.label ?? conditionText(edge.condition);
  if (full === undefined || full === "") return undefined;
  return { full, short: cut(full, EDGE_LABEL_LIMIT) };
}

const cut = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

/**
 * A loop edge's pill: when it goes round (its label, else "until" its exit condition) and its ceiling, "needs work ·
 * max 3". The ceiling is never cut: a long condition is cut before it here, and on the map only the condition can end in
 * "…" should a face draw it wider than the room kept (EdgeLine draws the ceiling apart), so the most passes is always shown.
 */
function loopText(label: string | null, loop: NonNullable<StudioGraphEdge["loop"]>): EdgeText {
  const ceiling = ` · max ${loop.maxPasses}`;
  // As the protocol's own loop label reads it: the path without its `output.` head ("verdict = \"approved\"").
  const until = conditionText({ ...loop.until, path: (loop.until.path ?? "output").replace(/^output\./, "") });
  const condition = label !== null && label.trim() !== "" ? label : `until ${until ?? "it ends"}`;
  return { full: `${condition}${ceiling}`, short: `${cut(condition, Math.max(8, EDGE_LABEL_LIMIT - ceiling.length))}${ceiling}`, ceiling };
}

function conditionText(condition: StudioGraphEdge["condition"]): string | undefined {
  if (condition === null) return undefined;
  const path = condition.path ?? "output";
  const not = condition.not === true;
  if (condition.equals !== undefined) return `${path} ${not ? "≠" : "="} ${JSON.stringify(condition.equals)}`;
  if (condition.exists !== undefined) return `${path} ${condition.exists !== not ? "exists" : "is missing"}`;
  if (condition.truthy !== undefined) return `${path} is ${condition.truthy !== not ? "set" : "empty"}`;
  return path;
}

/** Validation and id-collision issues by the node they name (xray depth cuts are not problems). */
export function issuesByNode(doc: Pick<StudioGraphDocument, "issues">): ReadonlyMap<string, readonly StudioGraphIssue[]> {
  const map = new Map<string, StudioGraphIssue[]>();
  for (const issue of doc.issues) {
    if (issue.nodeId === null || issue.code === "xray_depth_cut") continue;
    const list = map.get(issue.nodeId) ?? [];
    list.push(issue);
    map.set(issue.nodeId, list);
  }
  return map;
}

/** "3 steps inside" for a `workflow` or `map` node shown collapsed; undefined for every other node. */
export function collapsedSummary(node: StudioGraphNode): string | undefined {
  if (node.subgraph === null || node.subgraph.expanded) return undefined;
  const count = node.subgraph.totalNodeCount;
  return `${count} ${count === 1 ? "step" : "steps"} inside`;
}

/** Nodes in a stable reading order: top level first, each group's children after it, as declared. */
export function readingOrder(doc: Pick<StudioGraphDocument, "nodes">): readonly StudioGraphNode[] {
  const byParent = new Map<string | null, StudioGraphNode[]>();
  for (const node of doc.nodes) byParent.set(node.parentId, [...(byParent.get(node.parentId) ?? []), node]);
  const order: StudioGraphNode[] = [];
  const visit = (parentId: string | null) => {
    for (const node of byParent.get(parentId) ?? []) { order.push(node); visit(node.id); }
  };
  visit(null);
  return order;
}
