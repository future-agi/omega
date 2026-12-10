// Graph projection over hand-written declarations: declared-only edges, namespaced xray with explicit
// cuts, collisions, and fingerprints that follow the declaration and nothing else. No model runs here.
import { describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import type { StudioProjectEntry, StudioEntryBody } from "../project/types.js";
import { parseXray, projectStudioGraph } from "./projection.js";
import { entryFingerprint } from "./fingerprint.js";

const leaf: AgentWorkflow = {
  id: "leaf", name: "Leaf", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output" }], edges: [{ id: "in-out", source: "in", target: "out" }]
};
const middle: AgentWorkflow = {
  id: "middle", name: "Middle", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    { id: "inner", kind: "workflow", config: { workflow: leaf as never, outputFrom: "output" } },
    { id: "out", kind: "output" }
  ],
  edges: [{ id: "in-inner", source: "in", target: "inner" }, { id: "inner-out", source: "inner", target: "out" }]
};
const top: AgentWorkflow = {
  id: "top", name: "Top", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "route", kind: "decision", label: "Route" },
    { id: "one", kind: "workflow", config: { workflow: middle as never } },
    { id: "each", kind: "map", config: { workflow: leaf as never, maxConcurrency: 2 } },
    { id: "final", kind: "output" }
  ],
  edges: [
    { id: "input-route", source: "input", target: "route" },
    { id: "to-one", source: "route", target: "one", kind: "branch", label: "go one", condition: { path: "output.go", equals: "one" } },
    { id: "to-each", source: "route", target: "each", kind: "fallback" },
    { id: "one-final", source: "one", target: "final" },
    { id: "each-final", source: "each", target: "final" }
  ]
};

const entry: StudioProjectEntry = { id: "top", kind: "workflow", label: "Top", source: { module: "./top.ts", export: "workflow" } };
const body = (workflow: AgentWorkflow, extra: Partial<StudioEntryBody> = {}): StudioEntryBody => ({ workflow, agents: [], tools: [], ...extra });

describe("graph projection (declared only, no model)", () => {
  it("xray=0 shows the top level, collapses each child graph with its counts and names every cut", () => {
    const graph = projectStudioGraph(entry, body(top), 0);
    expect(graph.nodes.map((node) => node.id)).toEqual(["input", "route", "one", "each", "final"]);
    expect(graph.edges.map((edge) => [edge.id, edge.source, edge.target, edge.kind]))
      .toEqual(top.edges.map((edge) => [edge.id, edge.source, edge.target, edge.kind ?? null]));
    expect(graph.edges[1]!.condition).toEqual({ path: "output.go", equals: "one" });
    const one = graph.nodes.find((node) => node.id === "one")!;
    expect(one.subgraph).toEqual({
      workflowId: "middle", name: "Middle", mode: "workflow", expanded: false, nodeCount: 3, edgeCount: 2, totalNodeCount: 5,
      entryNodeIds: ["one:in"], outputNodeId: "one:out"
    });
    expect(one.config).toEqual({});
    expect(graph.nodes.find((node) => node.id === "each")!.config).toEqual({ maxConcurrency: 2 });
    expect(graph.issues.filter((issue) => issue.code === "xray_depth_cut").map((issue) => issue.nodeId)).toEqual(["one", "each"]);
    expect(graph.xray).toEqual({ requested: 0, available: 2 });
  });

  it("xray=1 namespaces child nodes under their parent, keeps only their declared edges, and cuts the next level", () => {
    const graph = projectStudioGraph(entry, body(top), 1);
    expect(graph.nodes.filter((node) => node.parentId === "one").map((node) => [node.id, node.localId, node.depth]))
      .toEqual([["one:in", "in", 1], ["one:inner", "inner", 1], ["one:out", "out", 1]]);
    expect(graph.nodes.filter((node) => node.parentId === "each").map((node) => node.id)).toEqual(["each:in", "each:out"]);
    // Declared only: the child's own two edges, none from the parent into the child.
    expect(graph.edges.filter((edge) => edge.parentId === "one").map((edge) => [edge.source, edge.target]))
      .toEqual([["one:in", "one:inner"], ["one:inner", "one:out"]]);
    expect(graph.edges).toHaveLength(top.edges.length + middle.edges.length + leaf.edges.length);
    expect(graph.nodes.some((node) => node.id.startsWith("one:inner:"))).toBe(false);
    expect(graph.issues.filter((issue) => issue.code === "xray_depth_cut").map((issue) => issue.nodeId)).toEqual(["one:inner"]);
    const full = projectStudioGraph(entry, body(top), parseXray("true"));
    expect(full.nodes.filter((node) => node.parentId === "one:inner").map((node) => node.id)).toEqual(["one:inner:in", "one:inner:out"]);
    expect(full.issues.filter((issue) => issue.code === "xray_depth_cut")).toEqual([]);
  });

  it("reports ids that collide once namespaced instead of merging them", () => {
    const colliding: AgentWorkflow = { ...top, nodes: [...top.nodes, { id: "one:in", kind: "decision" }], edges: top.edges };
    const graph = projectStudioGraph(entry, body(colliding), 1);
    expect(graph.nodes.filter((node) => node.id === "one:in")).toHaveLength(1);
    expect(graph.issues.find((issue) => issue.code === "id_collision")).toMatchObject({ severity: "error", nodeId: "one:in" });
  });

  it("fingerprints follow the declaration: same declaration same print, a changed condition or tool schema a new one", () => {
    const tool = { name: "lookup", description: "Look up", inputSchema: { type: "object" } };
    const base = entryFingerprint("workflow", body(top, { tools: [tool] }));
    expect(entryFingerprint("workflow", body(JSON.parse(JSON.stringify(top)), { tools: [{ ...tool }] }))).toBe(base);
    const changed = { ...top, edges: top.edges.map((edge) => edge.id === "to-one" ? { ...edge, condition: { path: "output.go", equals: "two" } } : edge) };
    expect(entryFingerprint("workflow", body(changed, { tools: [tool] }))).not.toBe(base);
    expect(entryFingerprint("workflow", body(top, { tools: [{ ...tool, inputSchema: { type: "object", required: ["id"] } }] }))).not.toBe(base);
    const before = projectStudioGraph(entry, body(top), 0).nodes.find((node) => node.id === "one")!.fingerprint;
    const renamed = { workflow: { ...middle, name: "Renamed" } as never };
    const deeper = { ...top, nodes: top.nodes.map((node) => node.id === "one" ? { ...node, config: renamed } : node) };
    expect(projectStudioGraph(entry, body(deeper), 0).nodes.find((node) => node.id === "one")!.fingerprint).not.toBe(before);
    expect(projectStudioGraph(entry, body(top), 0).fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("parses xray as a depth, true or false, and refuses anything else", () => {
    expect([parseXray(null), parseXray("0"), parseXray("false"), parseXray("3"), parseXray("true")]).toEqual([0, 0, 0, 3, 16]);
    for (const bad of ["-1", "1.5", "x", "100", "01"]) expect(() => parseXray(bad)).toThrow("xray must be true or a depth");
  });
});
