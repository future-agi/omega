import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore } from "@omega/core";
import { bridgeWorkflow, parseDescription } from "@omega/studio-adapter-bridge";
import { assertStudioGraphWords, checkResponse, studioOpenApiDocument, withStudioToken } from "@omega/studio-protocol";
import type { StudioEntryBody, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { projectStudioGraph } from "./projection.js";

// The describe wire for test_langgraph_topology.py's NESTED_SOURCE, as _with_groups emits it
// (sdks/python/omega_bridge/adapters/langgraph.py): root START -> first -> last -> END, where `last` is a
// compiled subgraph (START -> a -> inner | END) and `inner` is a compiled subgraph (START -> leaf -> END).
// A subgraph node stays a generic `node`: its `subgraph` summary carries the nesting, while the kinds that Studio
// gives Omega child-run controls (`workflow`, `map`: open child run, source code) stay off a LangGraph step.
const nodes = (prefix: string, ids: string[]) => ids.map(id => ({ id: prefix + id, label: id }));
const edge = (source: string, target: string, conditional = false, label: string | null = null) => ({ source, target, conditional, label });
const nested = {
  schema: "langgraph-root/1",
  nodes: nodes("", ["__start__", "first", "last", "__end__"]),
  edges: [edge("__start__", "first"), edge("first", "last"), edge("last", "__end__")],
  groups: [{
    id: "last",
    nodes: nodes("last:", ["__start__", "a", "inner", "__end__"]),
    edges: [edge("last:__start__", "last:a"), edge("last:a", "last:__end__", true, "stop"), edge("last:a", "last:inner", true, "finish"),
      edge("last:inner", "last:__end__")],
    groups: [{
      id: "last:inner",
      nodes: nodes("last:inner:", ["__start__", "leaf", "__end__"]),
      edges: [edge("last:inner:__start__", "last:inner:leaf"), edge("last:inner:leaf", "last:inner:__end__")]
    }]
  }]
};
const describe_ = (graph: unknown) => parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" }, entries: [{
  id: "chosen", label: "LangGraph", framework: "langgraph", state: "native", streams: ["message", "update", "custom"],
  interrupts: true, requiredEnv: [], graph
}] }).entries[0]!;
const workflow = bridgeWorkflow(describe_(nested));
const entry: StudioProjectEntry = { id: "chosen", kind: "bridge", label: "LangGraph", source: { module: "langgraph.json", export: "chosen" } };
const body: StudioEntryBody = { workflow, agents: [], tools: [] };
const rows = (depth: number) => projectStudioGraph(entry, body, depth).nodes.map(node => [node.id, node.localId, node.parentId, node.depth, node.kind]);

describe("Python LangGraph bridge xray", () => {
  it("BRIDGE-XRAY-AVAILABLE reports the real subgraph nesting depth at every requested depth", () => {
    for (const depth of [0, 1, 2, 16]) expect(projectStudioGraph(entry, body, depth).xray).toEqual({ requested: depth, available: 2 });
  });

  it("BRIDGE-XRAY-0 keeps the root picture and collapses the compiled subgraph node with its counts", () => {
    const graph = projectStudioGraph(entry, body, 0);
    expect(rows(0)).toEqual([["__start__", "__start__", null, 0, "input"], ["first", "first", null, 0, "node"],
      ["last", "last", null, 0, "node"], ["__end__", "__end__", null, 0, "output"]]);
    expect(graph.nodes.find(node => node.id === "last")?.subgraph).toEqual({
      workflowId: "last", name: "last", mode: "workflow", expanded: false, nodeCount: 4, edgeCount: 4, totalNodeCount: 7,
      entryNodeIds: ["last:__start__"], outputNodeId: "last:__end__"
    });
    expect(graph.nodes.filter(node => node.id !== "last").every(node => node.subgraph === null)).toBe(true);
    expect(graph.edges.map(item => [item.id, item.parentId, item.source, item.target]))
      .toEqual([["edge.0", null, "__start__", "first"], ["edge.1", null, "first", "last"], ["edge.2", null, "last", "__end__"]]);
    expect(graph.issues.map(item => [item.severity, item.code, item.nodeId])).toEqual([["info", "xray_depth_cut", "last"]]);
    expect(graph.issues[0]?.message).toContain("xray=1");
    expect(() => assertStudioGraphWords(graph)).not.toThrow();
  });

  it("BRIDGE-XRAY-1 expands one level with LangGraph's qualified ids and cuts the next", () => {
    const graph = projectStudioGraph(entry, body, 1);
    expect(rows(1)).toEqual([["__start__", "__start__", null, 0, "input"], ["first", "first", null, 0, "node"],
      ["last", "last", null, 0, "node"],
      ["last:__start__", "__start__", "last", 1, "input"], ["last:a", "a", "last", 1, "node"], ["last:inner", "inner", "last", 1, "node"],
      ["last:__end__", "__end__", "last", 1, "output"],
      ["__end__", "__end__", null, 0, "output"]]);
    expect(graph.nodes.find(node => node.id === "last")?.subgraph?.expanded).toBe(true);
    expect(graph.nodes.find(node => node.id === "last:inner")?.subgraph).toMatchObject({ expanded: false, totalNodeCount: 3 });
    expect(graph.edges.filter(item => item.parentId === "last").map(item => [item.id, item.localId, item.source, item.target, item.kind, item.label]))
      .toEqual([["last:edge.0", "edge.0", "last:__start__", "last:a", "next", null],
        ["last:edge.1", "edge.1", "last:a", "last:__end__", "conditional", "stop"],
        ["last:edge.2", "edge.2", "last:a", "last:inner", "conditional", "finish"],
        ["last:edge.3", "edge.3", "last:inner", "last:__end__", "next", null]]);
    expect(graph.issues.map(item => [item.code, item.nodeId])).toEqual([["xray_depth_cut", "last:inner"]]);
    expect(() => assertStudioGraphWords(graph)).not.toThrow();
  });

  it("BRIDGE-XRAY-ALL expands every level and reports no cut", () => {
    const graph = projectStudioGraph(entry, body, 16);
    expect(graph.nodes.filter(node => node.parentId === "last:inner").map(node => [node.id, node.localId, node.depth]))
      .toEqual([["last:inner:__start__", "__start__", 2], ["last:inner:leaf", "leaf", 2], ["last:inner:__end__", "__end__", 2]]);
    expect(graph.nodes).toHaveLength(11);
    expect(graph.edges).toHaveLength(9);
    expect(graph.nodes.filter(node => node.subgraph !== null).every(node => node.subgraph!.expanded)).toBe(true);
    expect(new Set(graph.nodes.map(node => node.id)).size).toBe(graph.nodes.length);
    expect(new Set(graph.edges.map(item => item.id)).size).toBe(graph.edges.length);
    expect(graph.issues).toEqual([]);
    expect(graph.entryNodeIds).toEqual(["__start__"]);
    expect(graph.outputNodeId).toBe("__end__");
    expect(() => assertStudioGraphWords(graph)).not.toThrow();
  });

  it("BRIDGE-XRAY-FINGERPRINT keeps root node fingerprints stable across xray depths", () => {
    const shallow = projectStudioGraph(entry, body, 0), deep = projectStudioGraph(entry, body, 16);
    expect(deep.fingerprint).toBe(shallow.fingerprint);
    for (const node of shallow.nodes) expect(deep.nodes.find(item => item.id === node.id)?.fingerprint).toBe(node.fingerprint);
  });

  it("BRIDGE-XRAY-ENDPOINT serves the requested depth through the authenticated graph route and matches the OpenAPI", async () => {
    const token = "studio_topology_test_token_0000000000000000";
    const server = await startStudioServer({ token, store: new InMemoryWorkflowRunStore(), project: {
      name: "xray-test", root: tmpdir(), source: "manifest", secretValues: [], entries: [{ ...entry, body }]
    } });
    try {
      for (const [query, depth] of [["1", 1], ["true", 16]] as const) {
        const response = await fetch(`${server.url}/studio/v1/entries/chosen/graph?xray=${query}`, withStudioToken(token));
        expect(response.status).toBe(200);
        const graph = await response.json();
        expect(graph.xray).toEqual({ requested: depth, available: 2 });
        expect(graph).toEqual(JSON.parse(JSON.stringify(projectStudioGraph(entry, body, depth))));
        expect(checkResponse(studioOpenApiDocument(), "get", "/studio/v1/entries/{entryId}/graph", 200,
          response.headers.get("content-type")!, JSON.stringify(graph)).ok).toBe(true);
      }
    } finally { await server.close(); }
  });

  it("BRIDGE-XRAY-CONTROL leaves a graph without groups, and the execution envelope, unchanged", () => {
    const { groups: _groups, ...flat } = nested;
    const plain = projectStudioGraph(entry, { ...body, workflow: bridgeWorkflow(describe_(flat)) }, 16);
    expect(plain.xray).toEqual({ requested: 16, available: 0 });
    expect(plain.nodes.map(node => [node.id, node.kind, node.depth, node.subgraph])).toEqual([["__start__", "input", 0, null],
      ["first", "node", 0, null], ["last", "node", 0, null], ["__end__", "output", 0, null]]);
    expect(plain.issues).toEqual([]);
    expect(workflow.nodes.map(node => node.id)).toEqual(["agent"]);
    expect(workflow.edges).toEqual([]);
  });
});
