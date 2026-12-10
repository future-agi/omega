// Layout and reading of a graph document shaped like `GET /studio/v1/entries/nested/graph?xray=1` on the
// fixture project (two levels of nesting, the inner one cut): one laid-out node per document node.
import { describe, expect, it } from "vitest";
import type { StudioGraphDocument, StudioGraphEdge, StudioGraphNode } from "@omega/studio-protocol/client";
import { GROUP_HEADER, GROUP_PADDING, layoutGraph } from "./layout.js";
import { collapsedSummary, edgeText, EDGE_LABEL_LIMIT, issuesByNode, readingOrder } from "./model.js";

type Subgraph = Partial<NonNullable<StudioGraphNode["subgraph"]>>;
const node = (id: string, kind: StudioGraphNode["kind"], parentId: string | null, subgraph: Subgraph | null = null) => ({
  id, localId: id.split(":").at(-1)!, parentId, depth: parentId === null ? 0 : 1, kind, label: null, description: null, config: null,
  fingerprint: "sha256:x",
  subgraph: subgraph === null ? null : {
    workflowId: id, name: id, mode: "workflow", expanded: false, nodeCount: 3, edgeCount: 2, totalNodeCount: 3, entryNodeIds: [], outputNodeId: null,
    ...subgraph
  }
}) as StudioGraphNode;
const edge = (id: string, source: string, target: string, parentId: string | null = null) => ({
  id, localId: id, parentId, source, target, kind: null, label: null, condition: null, config: null
}) as StudioGraphEdge;

const nested: Pick<StudioGraphDocument, "nodes" | "edges" | "issues"> = {
  nodes: [
    node("input", "input", null), node("research", "workflow", null, { expanded: true, totalNodeCount: 7 }),
    node("research:input", "input", "research"), node("research:echo", "tool", "research"),
    node("research:deep", "workflow", "research", { expanded: false, totalNodeCount: 3 }), node("research:done", "output", "research"),
    node("final", "output", null)
  ],
  edges: [
    edge("research:input-echo", "research:input", "research:echo", "research"), edge("research:echo-deep", "research:echo", "research:deep", "research"),
    edge("research:deep-done", "research:deep", "research:done", "research"), edge("input-research", "input", "research"),
    edge("research-final", "research", "final")
  ],
  issues: [
    { severity: "info", code: "xray_depth_cut", path: "$", message: "cut", nodeId: "research:deep", edgeId: null },
    { severity: "warning", code: "validation", path: "$", message: "Decision node \"x\" has no branch.", nodeId: "final", edgeId: null }
  ]
};

describe("graph layout", () => {
  it("lays out exactly one node per document node, parents first, children inside their group", () => {
    const layout = layoutGraph(nested);
    expect(layout.nodes.map((item) => item.id).sort()).toEqual(nested.nodes.map((item) => item.id).sort());
    const at = new Map(layout.nodes.map((item, index) => [item.id, index]));
    for (const item of layout.nodes) if (item.parentId !== null) expect(at.get(item.parentId)!).toBeLessThan(at.get(item.id)!);
    const group = layout.nodes.find((item) => item.id === "research")!;
    expect(group.group).toBe(true);
    for (const child of layout.nodes.filter((item) => item.parentId === "research")) {
      expect(child.x).toBeGreaterThanOrEqual(GROUP_PADDING - 0.5);
      expect(child.y).toBeGreaterThanOrEqual(GROUP_PADDING + GROUP_HEADER - 0.5);
      expect(child.x + child.width).toBeLessThanOrEqual(group.width + 0.5);
      expect(child.y + child.height).toBeLessThanOrEqual(group.height + 0.5);
    }
    // Top to bottom: input above the group above final.
    const y = (id: string) => layout.nodes.find((item) => item.id === id)!.y;
    expect(y("input")).toBeLessThan(y("research"));
    expect(y("research")).toBeLessThan(y("final"));
  });

  it("keeps a collapsed nested graph a single node that says what it holds", () => {
    const collapsed = { nodes: [node("input", "input", null), node("research", "workflow", null, { totalNodeCount: 7 }), node("final", "output", null)],
      edges: [edge("input-research", "input", "research"), edge("research-final", "research", "final")] };
    expect(layoutGraph(collapsed).nodes.filter((item) => item.group)).toEqual([]);
    expect(collapsedSummary(collapsed.nodes[1]!)).toBe("7 steps inside");
    expect(collapsedSummary(nested.nodes[1]!)).toBeUndefined();
  });

  it("reads edges from their declared label or condition, cut at 24 characters, and pins issues to their node", () => {
    expect(edgeText({ label: "route = fast", condition: null })).toEqual({ full: "route = fast", short: "route = fast" });
    const long = edgeText({ label: null, condition: { path: "output.content", equals: "{\"route\":\"slow\"}" } })!;
    expect(long.full).toBe('output.content = "{\\"route\\":\\"slow\\"}"');
    expect(long.short).toHaveLength(EDGE_LABEL_LIMIT);
    expect(long.short.endsWith("…")).toBe(true);
    expect(edgeText({ label: null, condition: null })).toBeUndefined();
    expect([...issuesByNode(nested).keys()]).toEqual(["final"]);
    expect(readingOrder(nested).map((item) => item.id)).toEqual([
      "input", "research", "research:input", "research:echo", "research:deep", "research:done", "final"
    ]);
  });
});
