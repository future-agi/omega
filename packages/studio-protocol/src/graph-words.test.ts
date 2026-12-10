// The graph document's framework words (STUDIO-10X §13.1, lane L1 "generic graph node and conditional edge"): a
// `node` step, a `conditional` edge with the routing result as its label, and an `observed` edge. Each is checked two
// ways: the document's JSON Schema in the OpenAPI components (round trip of a valid document, refusal of each wrong
// shape) and `assertStudioGraphWords`, which says what is wrong in words. An Omega graph's own words stay valid.

import { describe, expect, it } from "vitest";
import { agent, agentStep, defineWorkflow, inputStep, outputStep, workflowEdge } from "@omega/core";
import {
  assertStudioGraphWords, graphFromWorkflow, parseStudioGraph, STUDIO_GRAPH_CONDITIONAL_EDGE_KIND, STUDIO_GRAPH_EDGE_KINDS, STUDIO_GRAPH_GENERIC_NODE_KIND, STUDIO_GRAPH_NODE_KINDS,
  StudioProtocolError, type StudioGraphDocument
} from "./index.js";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";

const node = (id: string, kind: string) => ({
  id, localId: id, parentId: null, depth: 0, kind, label: null, description: null, config: null, fingerprint: `sha256:${"a".repeat(64)}`, subgraph: null
});
const edge = (id: string, source: string, target: string, extra: Record<string, unknown> = {}) => ({
  id, localId: id, parentId: null, source, target, kind: null, label: null, condition: null, config: null, ...extra
});

/** A LangGraph agent as an adapter would project it: START → agent ⇄ tools, agent → END, and one observed edge. */
const langgraphShaped = {
  protocol: "studio-graph/1", entryId: "agent", kind: "langgraph", static: true, workflowId: null, name: "agent",
  fingerprint: `sha256:${"b".repeat(64)}`, entryNodeIds: ["__start__"], outputNodeId: "__end__", xray: { requested: 0, available: 0 },
  nodes: [node("__start__", "input"), node("agent", "node"), node("tools", "node"), node("__end__", "output")],
  edges: [
    edge("start-agent", "__start__", "agent"),
    edge("agent-tools", "agent", "tools", { kind: "conditional", label: "tools" }),
    edge("agent-end", "agent", "__end__", { kind: "conditional", label: "__end__" }),
    edge("tools-agent", "tools", "agent"),
    edge("tools-end", "tools", "__end__", { observed: true })
  ],
  issues: []
};

const components = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const violations = (value: unknown) =>
  validateStudioJsonSchema({ $ref: "#/components/schemas/StudioGraphDocument" }, value, components as never);

describe("graph document words for other frameworks' graphs", () => {
  it("lists core's kinds first, then exactly one generic node kind and one conditional edge kind", () => {
    expect(STUDIO_GRAPH_NODE_KINDS).toEqual(["input", "agent", "tool", "decision", "wait", "approval", "output", "workflow", "map", "node"]);
    expect(STUDIO_GRAPH_EDGE_KINDS).toEqual(["next", "branch", "fallback", "error", "conditional"]);
    expect([STUDIO_GRAPH_GENERIC_NODE_KIND, STUDIO_GRAPH_CONDITIONAL_EDGE_KIND]).toEqual(["node", "conditional"]);
  });

  it("round-trips a LangGraph-shaped document through JSON against the schema, and the words check passes", () => {
    const copy = JSON.parse(JSON.stringify(langgraphShaped)) as StudioGraphDocument;
    expect(copy).toEqual(langgraphShaped);
    expect(violations(copy)).toEqual([]);
    expect(() => assertStudioGraphWords(copy)).not.toThrow();
  });

  it("keeps an Omega graph's own words valid (no generic word needed): a loop edge, a branch and a fallback", () => {
    const omega = {
      ...langgraphShaped, kind: "workflow", nodes: [node("in", "input"), node("write", "agent"), node("check", "decision"), node("out", "output")],
      edges: [
        edge("in-write", "in", "write"), edge("write-check", "write", "check"),
        edge("again", "check", "write", { label: "needs work", loop: { until: { path: "output.content.verdict", equals: "approved" }, maxPasses: 3 } }),
        edge("done", "check", "out", { kind: "branch", condition: { path: "output.content.verdict", equals: "approved" } }),
        edge("else", "check", "out", { kind: "fallback" })
      ]
    };
    expect(violations(omega)).toEqual([]);
    expect(() => assertStudioGraphWords(omega)).not.toThrow();
  });

  it("accepts a workflow's error edge: parseStudioGraph keeps its kind, and the schema and the words check pass it", () => {
    const step = (id: string) => agentStep(id, agent({ id, name: id, model: "m", memory: false, instructions: id }));
    const { workflow } = defineWorkflow({
      id: "checkout", name: "Checkout",
      steps: [inputStep("input"), step("charge"), step("refund"), outputStep("output")],
      edges: [workflowEdge("input", "charge"), workflowEdge("charge", "output"), workflowEdge("charge", "refund", { id: "undo", kind: "error" }), workflowEdge("refund", "output")]
    });
    const parsed = parseStudioGraph(JSON.parse(JSON.stringify(graphFromWorkflow(workflow))));
    expect(parsed.edges.find((item) => item.id === "undo")?.kind).toBe("error");
    const withErrorEdge = { ...langgraphShaped, edges: [...langgraphShaped.edges, edge("undo", "agent", "tools", { kind: "error" })] };
    expect(violations(withErrorEdge)).toEqual([]);
    expect(() => assertStudioGraphWords(withErrorEdge)).not.toThrow();
  });

  it.each([
    ["an unknown node kind", { nodes: [node("x", "lambda")] }, /kind "lambda"/],
    ["an unknown edge kind", { edges: [edge("e", "agent", "tools", { kind: "goto" })] }, /kind "goto"/],
    ["observed false", { edges: [edge("e", "agent", "tools", { observed: false })] }, /observed false/]
  ])("refuses %s in the schema and in words", (_name, change, message) => {
    const wrong = { ...langgraphShaped, ...change };
    expect(violations(wrong).length).toBeGreaterThan(0);
    expect(() => assertStudioGraphWords(wrong)).toThrow(StudioProtocolError);
    expect(() => assertStudioGraphWords(wrong)).toThrow(message);
  });

  it("refuses a conditional edge without its routing result, or with a condition the routing function would decide", () => {
    const unlabelled = { ...langgraphShaped, edges: [edge("e", "agent", "tools", { kind: "conditional" })] };
    expect(() => assertStudioGraphWords(unlabelled)).toThrow(/needs a label: the routing result that selects it/);
    const conditioned = { ...langgraphShaped, edges: [edge("e", "agent", "tools", { kind: "conditional", label: "tools", condition: { path: "output.next", equals: "tools" } })] };
    expect(() => assertStudioGraphWords(conditioned)).toThrow(/carries a condition/);
    try { assertStudioGraphWords(conditioned); } catch (error) { expect((error as StudioProtocolError).code).toBe("invalid_graph"); }
  });
});
