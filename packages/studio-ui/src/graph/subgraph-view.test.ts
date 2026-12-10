import { describe, expect, it } from "vitest";
import type { StudioGraphDocument, StudioGraphNode } from "@omega/studio-protocol/client";
import { gedge, gnode, graphDoc } from "./map-test-runs.js";
import { layoutGraph } from "./layout.js";
import { subgraphView } from "./subgraph-view.js";

function nested(id: string, kind: "workflow" | "map", parentId: string | null, localId: string, depth: number): StudioGraphNode {
  return gnode(id, kind, {
    localId, parentId, depth, label: localId,
    subgraph: { workflowId: `${id}-workflow`, name: `${localId} graph`, mode: kind, expanded: true, nodeCount: 2, edgeCount: 1,
      totalNodeCount: 4, entryNodeIds: [`${id}:in`], outputNodeId: `${id}:out` }
  });
}
const workflow = nested("parent:with:colons", "workflow", null, "Parent", 0);
const inner = nested(`${workflow.id}:nested:local`, "workflow", workflow.id, "Nested:local", 1);
const map = nested("each", "map", null, "Each item", 0);
const doc: StudioGraphDocument = {
  ...graphDoc([
    workflow, inner, gnode(`${workflow.id}:in`, "input", { parentId: workflow.id, depth: 1 }),
    gnode(`${workflow.id}:out`, "output", { parentId: workflow.id, depth: 1 }),
    gnode(`${inner.id}:in`, "input", { parentId: inner.id, depth: 2 }),
    gnode(`${inner.id}:out`, "output", { parentId: inner.id, depth: 2 }),
    map, gnode("each:in", "input", { parentId: map.id, depth: 1 }), gnode("each:out", "output", { parentId: map.id, depth: 1 })
  ], [
    gedge(`${workflow.id}:in`, inner.id, { parentId: workflow.id }),
    gedge(inner.id, `${workflow.id}:out`, { parentId: workflow.id }),
    gedge(`${inner.id}:in`, `${inner.id}:out`, { parentId: inner.id }),
    gedge("each:in", "each:out", { parentId: map.id }), gedge(workflow.id, map.id)
  ]), xray: { requested: 2, available: 2 }
};

describe("focused child graph projection", () => {
  it("opens only the requested workflow child, not its sibling", () => {
    const before = JSON.stringify(doc);
    const view = subgraphView(doc, workflow.id);
    expect(view.missing).toBe(false);
    expect(view.graph.nodes.map((node) => node.id)).toEqual([inner.id, `${workflow.id}:in`, `${workflow.id}:out`]);
    expect(view.graph.edges.map((edge) => edge.id)).toEqual(doc.edges.slice(0, 2).map((edge) => edge.id));
    expect(view.graph.nodes.every((node) => node.parentId === null && node.depth === 1)).toBe(true);
    expect(view.graph.edges.every((edge) => edge.parentId === null)).toBe(true);
    expect(view.graph.nodes[0]!.subgraph?.expanded).toBe(false);
    expect(view.graph.entryNodeIds).toEqual([`${workflow.id}:in`]);
    expect(view.graph.outputNodeId).toBe(`${workflow.id}:out`);
    expect(view.graph.workflowId).toBe(workflow.subgraph!.workflowId);
    expect(layoutGraph(view.graph).nodes.map((node) => node.id)).toEqual(view.graph.nodes.map((node) => node.id));
    expect(JSON.stringify(doc)).toBe(before);
  });

  it("opens a nested workflow's immediate children and preserves original depth", () => {
    const view = subgraphView(doc, inner.id);
    expect(view.graph.nodes.map((node) => [node.id, node.depth])).toEqual([[`${inner.id}:in`, 2], [`${inner.id}:out`, 2]]);
    expect(view.graph.edges).toHaveLength(1);
  });

  it("map opens its child template without selecting an item run", () => {
    const view = subgraphView(doc, map.id);
    expect(view.graph.nodes.map((node) => node.id)).toEqual(["each:in", "each:out"]);
    expect(view.graph.edges.map((edge) => edge.id)).toEqual([doc.edges[3]!.id]);
    expect(view.graph.static).toBe(true);
  });

  it("breadcrumbs follow parentId when local IDs contain colons", () => {
    expect(subgraphView(doc, inner.id).crumbs).toEqual([
      { id: undefined, label: "Whole graph", xray: 0 },
      { id: workflow.id, label: "Parent", xray: 1 },
      { id: inner.id, label: "Nested:local", xray: 2 }
    ]);
  });

  it("missing focus keeps Root available without showing an unrelated graph", () => {
    for (const id of ["deleted", `${inner.id}:in`]) {
      const view = subgraphView(doc, id);
      expect(view.missing).toBe(true);
      expect(view.crumbs).toEqual([{ id: undefined, label: "Whole graph", xray: 0 }]);
      expect(view.graph.nodes).toEqual([]);
      expect(view.graph.edges).toEqual([]);
    }
  });

  it("Root keeps the original graph and its global xray view unchanged", () => {
    const view = subgraphView(doc, undefined);
    expect(view.graph).toBe(doc);
    expect(view.missing).toBe(false);
    expect(view.crumbs).toEqual([{ id: undefined, label: "Whole graph", xray: 0 }]);
  });
});

// A bridged LangGraph graph as the studio projection draws it: a node that wraps a compiled subgraph keeps kind "node"
// and carries the subgraph, its children are namespaced under its id, and each group has its own __start__ and __end__.
const research = gnode("research", "node", { label: "Research", subgraph: {
  workflowId: "research", name: "Research", mode: "workflow", expanded: true, nodeCount: 3, edgeCount: 2, totalNodeCount: 6,
  entryNodeIds: ["research:__start__"], outputNodeId: "research:__end__"
} });
const deep = gnode("research:deep", "node", { localId: "deep", parentId: research.id, depth: 1, label: "Deep search", subgraph: {
  workflowId: "research:deep", name: "Deep search", mode: "workflow", expanded: true, nodeCount: 3, edgeCount: 2, totalNodeCount: 3,
  entryNodeIds: ["research:deep:__start__"], outputNodeId: "research:deep:__end__"
} });
const bridgeDoc: StudioGraphDocument = {
  ...graphDoc([
    gnode("__start__", "input"), research,
    gnode("research:__start__", "input", { localId: "__start__", parentId: research.id, depth: 1 }), deep,
    gnode("research:deep:__start__", "input", { localId: "__start__", parentId: deep.id, depth: 2 }),
    gnode("research:deep:search", "node", { localId: "search", parentId: deep.id, depth: 2 }),
    gnode("research:deep:__end__", "output", { localId: "__end__", parentId: deep.id, depth: 2 }),
    gnode("research:__end__", "output", { localId: "__end__", parentId: research.id, depth: 1 }),
    gnode("answer", "node"), gnode("__end__", "output")
  ], [
    gedge("__start__", research.id), gedge(research.id, "answer"), gedge("answer", "__end__"),
    gedge("research:__start__", deep.id, { parentId: research.id }), gedge(deep.id, "research:__end__", { parentId: research.id }),
    gedge("research:deep:__start__", "research:deep:search", { parentId: deep.id }),
    gedge("research:deep:search", "research:deep:__end__", { parentId: deep.id })
  ]), xray: { requested: 2, available: 2 }
};

describe("focused bridged subgraph projection", () => {
  it("opens a bridged LangGraph subgraph (a kind node step with a subgraph) like a workflow step", () => {
    const before = JSON.stringify(bridgeDoc);
    const view = subgraphView(bridgeDoc, research.id);
    expect(view.missing).toBe(false);
    expect(view.graph.nodes.map((node) => node.id)).toEqual(["research:__start__", deep.id, "research:__end__"]);
    expect(view.graph.edges.map((edge) => edge.id)).toEqual([`research:__start__-${deep.id}`, `${deep.id}-research:__end__`]);
    expect(view.graph.nodes.every((node) => node.parentId === null && node.depth === 1)).toBe(true);
    expect(view.graph.nodes[1]!.subgraph?.expanded).toBe(false);
    expect(view.graph.workflowId).toBe("research");
    expect(view.graph.entryNodeIds).toEqual(["research:__start__"]);
    expect(view.graph.outputNodeId).toBe("research:__end__");
    expect(layoutGraph(view.graph).nodes.map((node) => node.id)).toEqual(view.graph.nodes.map((node) => node.id));
    expect(JSON.stringify(bridgeDoc)).toBe(before);
    // A plain LangGraph step has no child graph, so focusing it still falls back to Root.
    expect(subgraphView(bridgeDoc, "answer").missing).toBe(true);
  });

  it("a nested bridged subgraph opens with breadcrumbs that follow parentId", () => {
    const view = subgraphView(bridgeDoc, deep.id);
    expect(view.missing).toBe(false);
    expect(view.graph.nodes.map((node) => [node.id, node.depth])).toEqual([
      ["research:deep:__start__", 2], ["research:deep:search", 2], ["research:deep:__end__", 2]
    ]);
    expect(view.crumbs).toEqual([
      { id: undefined, label: "Whole graph", xray: 0 },
      { id: research.id, label: "Research", xray: 1 },
      { id: deep.id, label: "Deep search", xray: 2 }
    ]);
  });
});
