import { describe, expect, it } from "vitest";
import { bridgeWorkflow } from "./kind.js";
import { parseDescription } from "./protocol.js";

// Describe contract: sdks/python/omega_bridge/adapters/langgraph.py:41-74;
// sdks/python/omega_bridge/bootstrap.py:209-220 forwards the graph unchanged.
// No synthetic SSE frames or executable foreign graph.
const topology = () => ({
  schema: "langgraph-root/1",
  nodes: ["__start__", "first", "last", "__end__"].map(id => ({ id, label: id })),
  edges: [
    { source: "__start__", target: "first", conditional: false, label: null },
    { source: "first", target: "last", conditional: true, label: "finish" },
    { source: "first", target: "__end__", conditional: true, label: "stop" },
    { source: "last", target: "__end__", conditional: false, label: null }
  ]
});
function entry(graph: unknown = topology(), framework = "langgraph") {
  return parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" }, entries: [{
    id: "chosen", label: "LangGraph", framework, state: "native", streams: ["message", "update", "custom"],
    interrupts: true, requiredEnv: [], ...(graph === undefined ? {} : { graph })
  }] }).entries[0]!;
}

describe("bridge root topology", () => {
  it("R25-METADATA carries a detached, whitelisted topology in inert metadata", () => {
    const graph = topology();
    Object.assign(graph.nodes[1]!, { data: { implementation: "not display data" } });
    Object.assign(graph.edges[1]!, { condition: { code: "not executable" } });
    const workflow = bridgeWorkflow(entry(graph));
    expect(workflow.metadata?.bridgeGraph).toEqual(topology());
    graph.nodes[1]!.label = "mutated";
    expect(workflow.metadata?.bridgeGraph).toEqual(topology());
  });

  it("R25-LABELS bounds and cleans node and conditional routing labels", () => {
    const graph = topology();
    graph.nodes[1]!.label = " First\n node\t";
    graph.edges[1]!.label = "x".repeat(121);
    const kept = bridgeWorkflow(entry(graph)).metadata?.bridgeGraph as ReturnType<typeof topology> | undefined;
    expect(kept).toBeDefined();
    expect(kept?.nodes[1]!.label).toBe("First node");
    expect(kept?.edges[1]!.label?.length).toBeLessThanOrEqual(120);
    expect(kept?.edges[2]!.label).toBe("stop");
  });

  it("R25-INVALID omits malformed, disconnected and oversized topology rather than a partial graph", () => {
    // Start with a positive case: this name must be RED on BASE, not a vacuous absent-field pass.
    expect(bridgeWorkflow(entry()).metadata?.bridgeGraph).toEqual(topology());
    const ids = ["__start__", ...Array.from({ length: 255 }, (_, i) => `n${i + 1}`)];
    const chain = ids.slice(1).map((id, i) => ({ source: ids[i]!, target: id, conditional: false, label: null }));
    const boundary = { schema: "langgraph-root/1", nodes: ids.map(id => ({ id, label: id })),
      edges: [...chain, ...Array.from({ length: 1024 - chain.length }, () => chain[0]!)] };
    expect(bridgeWorkflow(entry(boundary)).metadata?.bridgeGraph).toEqual(boundary);
    const duplicate = topology(); duplicate.nodes.push({ ...duplicate.nodes[0]! });
    const dangling = topology(); dangling.edges[0]!.target = "missing";
    // R25-REACH: every node must be reachable from __start__; no partial picture of a disconnected graph.
    const orphan = topology(); orphan.nodes.push({ id: "orphan", label: "orphan" });
    const island = topology(); island.nodes.push({ id: "b", label: "b" }, { id: "c", label: "c" });
    island.edges.push({ source: "b", target: "c", conditional: false, label: null }, { source: "c", target: "b", conditional: false, label: null });
    const rootless = topology(); rootless.nodes[0]!.id = "begin"; rootless.edges[0]!.source = "begin";
    const longId = topology(); longId.nodes[0]!.id = "x".repeat(121);
    const inherited = Object.assign(Object.create({ schema: "langgraph-root/1" }) as object, { nodes: topology().nodes, edges: [] });
    const bad = [duplicate, dangling, orphan, island, rootless, longId, inherited, { ...topology(), schema: "unknown" },
      { ...topology(), nodes: Array.from({ length: 257 }, (_, i) => ({ id: `n${i}`, label: `n${i}` })) },
      { ...topology(), edges: Array.from({ length: 1025 }, () => topology().edges[0]) },
      { ...topology(), edges: [{ ...topology().edges[0], conditional: "yes" }] },
      { ...topology(), nodes: [{ id: "bad\nname", label: "bad" }] }];
    for (const graph of bad) expect(bridgeWorkflow(entry(graph)).metadata).not.toHaveProperty("bridgeGraph");
  });

  it("R25-CONTROL keeps the executable one-node bridge envelope", () => {
    const workflow = bridgeWorkflow(entry());
    expect(workflow.nodes).toEqual([{ id: "agent", kind: "agent", label: "LangGraph" }]);
    expect(workflow.edges).toEqual([]);
    expect(workflow.entryNodeIds).toEqual(["agent"]);
    expect(workflow.outputNodeId).toBe("agent");
    expect(workflow.metadata).toMatchObject({ studioAdapter: "bridge", bridgeFramework: "langgraph", bridgeState: "native" });
  });

  it("R25-CONTROL leaves absent and other-framework optional graphs alone", () => {
    const described = entry();
    const { graph: _graph, ...without } = described;
    for (const value of [without, entry({}, "langgraph"), entry(topology(), "other")]) {
      expect(bridgeWorkflow(value).metadata).not.toHaveProperty("bridgeGraph");
      expect(bridgeWorkflow(value).nodes.map(node => node.id)).toEqual(["agent"]);
    }
  });
});

// Nested groups: sdks/python/omega_bridge/adapters/langgraph.py `_groups`. Each group is a compiled subgraph node's
// own root graph, ids qualified `parent:child` as LangGraph's xray drawing does (langchain_core Graph.extend prefix).
type Group = { id: string; nodes: { id: string; label: string }[];
  edges: { source: string; target: string; conditional: boolean; label: string | null }[]; groups?: Group[] };
const group = (id: string, inner: string[] = ["leaf"], groups?: Group[]): Group => {
  const ids = ["__start__", ...inner, "__end__"];
  return {
    id, nodes: ids.map(local => ({ id: `${id}:${local}`, label: local })),
    edges: ids.slice(1).map((local, i) => ({ source: `${id}:${ids[i]}`, target: `${id}:${local}`, conditional: false, label: null })),
    ...(groups === undefined ? {} : { groups })
  };
};
const nested = () => ({ ...topology(), groups: [group("last", ["a", "inner"], [group("last:inner")])] });

describe("bridge nested subgraph groups", () => {
  it("R45-NESTED carries one and two levels of groups exactly, detached from the wire object", () => {
    const one = { ...topology(), groups: [group("last")] };
    expect(bridgeWorkflow(entry(one)).metadata?.bridgeGraph).toEqual(one);
    const wire = nested();
    const workflow = bridgeWorkflow(entry(wire));
    expect(workflow.metadata?.bridgeGraph).toEqual(nested());
    wire.groups[0]!.groups![0]!.nodes[1]!.label = "mutated";
    expect(workflow.metadata?.bridgeGraph).toEqual(nested());
  });

  it("R45-BOUNDS accepts eight levels and a whole picture of up to 2048 nodes / 8192 edges", () => {
    let deep: Group | undefined;
    for (let level = 8; level >= 1; level--) {
      const id = Array.from({ length: level }, () => "node").join(":");
      deep = group(id, ["node"], deep === undefined ? undefined : [deep]);
    }
    const eight = { ...topology(), nodes: ["__start__", "node", "__end__"].map(id => ({ id, label: id })),
      edges: [{ source: "__start__", target: "node", conditional: false, label: null }, { source: "node", target: "__end__", conditional: false, label: null }],
      groups: [deep!] };
    expect(bridgeWorkflow(entry(eight)).metadata?.bridgeGraph).toEqual(eight);
    const wide = { ...topology(), groups: [group("last", Array.from({ length: 250 }, (_, i) => `f${i}`))] };
    expect(bridgeWorkflow(entry(wide)).metadata?.bridgeGraph).toEqual(wide);
  });

  it("R45-INVALID refuses the whole topology for malformed, oversized or too-deep groups", () => {
    // Positive first, so a base that drops groups is RED here rather than a vacuous pass.
    expect(bridgeWorkflow(entry(nested())).metadata?.bridgeGraph).toEqual(nested());
    const notRootNode = { ...topology(), groups: [group("missing")] };
    const onStart = { ...topology(), groups: [group("__start__")] };
    const duplicate = { ...topology(), groups: [group("last"), group("last")] };
    const unprefixed = { ...topology(), groups: [group("last")] }; unprefixed.groups[0]!.nodes[1]!.id = "leaf";
    const otherPrefix = { ...topology(), groups: [group("last")] }; otherPrefix.groups[0]!.nodes[1]!.id = "first:leaf";
    const orphan = { ...topology(), groups: [group("last")] }; orphan.groups[0]!.nodes.push({ id: "last:orphan", label: "orphan" });
    const noStart = { ...topology(), groups: [group("last")] }; noStart.groups[0]!.nodes[0]!.id = "last:begin";
    noStart.groups[0]!.edges[0]!.source = "last:begin";
    const dangling = { ...topology(), groups: [group("last")] }; dangling.groups[0]!.edges[0]!.target = "last:missing";
    const crossing = { ...topology(), groups: [group("last")] };
    crossing.groups[0]!.edges.push({ source: "last:leaf", target: "first", conditional: false, label: null });
    const nestedOutside = { ...topology(), groups: [group("last", ["leaf"], [group("last:missing")])] };
    const longId = { ...topology(), groups: [group("last", ["x".repeat(116)])] };
    let deep: Group | undefined;
    for (let level = 9; level >= 1; level--) {
      const id = Array.from({ length: level }, () => "node").join(":");
      deep = group(id, ["node"], deep === undefined ? undefined : [deep]);
    }
    const nine = { ...topology(), nodes: ["__start__", "node", "__end__"].map(id => ({ id, label: id })),
      edges: [{ source: "__start__", target: "node", conditional: false, label: null }, { source: "node", target: "__end__", conditional: false, label: null }],
      groups: [deep!] };
    const tooManyNodes = { ...topology(), groups: [group("last", Array.from({ length: 2100 }, (_, i) => `f${i}`))] };
    const tooManyEdges = { ...topology(), groups: [group("last")] };
    tooManyEdges.groups[0]!.edges.push(...Array.from({ length: 8192 - 4 - 2 + 1 }, () => tooManyEdges.groups[0]!.edges[0]!));
    // A qualified id appears once in the whole picture: root, sibling and nested groups.
    const rootClash = { ...topology(), groups: [group("last", ["x"])] };
    rootClash.nodes.splice(3, 0, { id: "last:x", label: "x" });
    rootClash.edges.push({ source: "__start__", target: "last:x", conditional: false, label: null }, { source: "last:x", target: "__end__", conditional: false, label: null });
    const nestedClash = { ...topology(), groups: [group("last", ["inner", "inner:leaf"], [group("last:inner")])] };
    const inherited = { ...topology(), groups: [Object.assign(Object.create({ id: "last" }) as object, { nodes: group("last").nodes, edges: group("last").edges })] };
    const bad: unknown[] = [notRootNode, onStart, duplicate, unprefixed, otherPrefix, orphan, noStart, dangling, crossing, nestedOutside,
      longId, nine, rootClash, nestedClash, tooManyNodes, tooManyEdges, inherited, { ...topology(), groups: "last" }, { ...topology(), groups: [] },
      { ...topology(), groups: [null] }, { ...topology(), groups: [{ ...group("last"), groups: {} }] }];
    for (const graph of bad) expect(bridgeWorkflow(entry(graph)).metadata, JSON.stringify(graph).slice(0, 200)).not.toHaveProperty("bridgeGraph");
  });

  it("R45-LEGACY parses a child without groups exactly as today, with no groups key", () => {
    const kept = bridgeWorkflow(entry()).metadata?.bridgeGraph;
    expect(kept).toEqual(topology());
    expect(Object.keys(kept as object)).toEqual(["schema", "nodes", "edges"]);
  });
});
