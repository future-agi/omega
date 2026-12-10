// Focus is a graph location, not a node selection. Only this drawing copy is reparented; ids and depths stay intact.
import type { StudioGraphDocument, StudioGraphNode } from "@omega/studio-protocol/client";
import { nodeName } from "./node-words.js";

export interface GraphCrumb {
  readonly id: string | undefined;
  readonly label: string;
  readonly xray: number;
}

/**
 * A node that has a nested graph to open: an Omega workflow or map step, or a bridged framework's subgraph (a LangGraph
 * node that wraps a compiled graph, drawn with kind "node").
 */
export function opensSubgraph(node: StudioGraphNode): node is StudioGraphNode & { readonly subgraph: NonNullable<StudioGraphNode["subgraph"]> } {
  return Object.hasOwn(node, "subgraph") && node.subgraph !== null;
}

export function subgraphView(doc: StudioGraphDocument, focusId: string | undefined): {
  readonly graph: StudioGraphDocument; readonly crumbs: readonly GraphCrumb[]; readonly missing: boolean;
} {
  const root: GraphCrumb = { id: undefined, label: "Whole graph", xray: 0 };
  if (focusId === undefined) return { graph: doc, crumbs: [root], missing: false };
  const byId = new Map(doc.nodes.map((node) => [node.id, node]));
  const parent = byId.get(focusId);
  if (parent === undefined || !opensSubgraph(parent)) {
    return { graph: { ...doc, nodes: [], edges: [] }, crumbs: [root], missing: true };
  }
  const trail: GraphCrumb[] = [];
  const seen = new Set<string>();
  // Local ids may contain colons: parentId, never string splitting, defines the ancestry.
  for (let at: StudioGraphNode | undefined = parent; at !== undefined && !seen.has(at.id); at = at.parentId === null ? undefined : byId.get(at.parentId)) {
    seen.add(at.id);
    trail.push({ id: at.id, label: nodeName(at), xray: at.depth + 1 });
  }
  const nodes = doc.nodes.filter((node) => node.parentId === focusId).map((node) => ({
    ...node, parentId: null, subgraph: node.subgraph === null ? null : { ...node.subgraph, expanded: false }
  }));
  const edges = doc.edges.filter((edge) => edge.parentId === focusId).map((edge) => ({ ...edge, parentId: null }));
  return {
    graph: { ...doc, workflowId: parent.subgraph.workflowId, name: parent.subgraph.name,
      entryNodeIds: parent.subgraph.entryNodeIds, outputNodeId: parent.subgraph.outputNodeId, nodes, edges },
    crumbs: [root, ...trail.reverse()], missing: false
  };
}
