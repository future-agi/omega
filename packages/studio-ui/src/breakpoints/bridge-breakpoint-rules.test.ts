// Pause points on a bridge entry, pure: a LangGraph agent that describes its native graph pauses at that graph's own
// steps (the ids the server accepts); a bridge map drawn from the one-step envelope offers none.
import { describe, expect, it } from "vitest";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { gedge, gnode, graphDoc } from "../graph/map-test-runs.js";
import { breakpointRules, sendableBreakpoints } from "./breakpoint-rules.js";

// As the server projects a LangGraph bridge entry with a described graph (graph/projection.ts).
const described: StudioGraphDocument = {
  ...graphDoc([gnode("__start__", "input"), gnode("first", "node"), gnode("second", "node"), gnode("__end__", "output")],
    [gedge("__start__", "first"), gedge("first", "second"), gedge("second", "__end__")]),
  kind: "bridge"
};
// The same kind of entry at ?xray=1: root step `last` is a compiled subgraph, expanded one level (graph/xray.ts).
const subgraph = { workflowId: "last", name: "last", mode: "workflow" as const, expanded: true, nodeCount: 3, edgeCount: 2,
  totalNodeCount: 3, entryNodeIds: ["last:__start__"], outputNodeId: "last:__end__" };
const nested = (id: string, kind: "input" | "output" | "node") => gnode(`last:${id}`, kind, { localId: id, parentId: "last", depth: 1 });
const expanded: StudioGraphDocument = {
  ...graphDoc([gnode("__start__", "input"), gnode("first", "node"), gnode("last", "node", { subgraph }),
    nested("__start__", "input"), nested("a", "node"), nested("__end__", "output"), gnode("__end__", "output")],
  [gedge("__start__", "first"), gedge("first", "last"), gedge("last", "__end__")]),
  kind: "bridge"
};
// A bridge entry with no described graph: the envelope's synthetic step.
const envelope: StudioGraphDocument = { ...graphDoc([gnode("agent", "agent")], []), kind: "bridge" };

describe("bridge pause points", () => {
  it("offers both sides on every step of a described native graph, and nothing on its start and end", () => {
    const rules = breakpointRules(described);
    for (const id of ["first", "second"]) {
      expect(rules.onGraph(id)).toBe(true);
      expect(rules.refusal(id, "before")).toBeUndefined();
      expect(rules.refusal(id, "after")).toBeUndefined();
    }
    for (const id of ["__start__", "__end__", "agent"]) {
      expect(rules.onGraph(id)).toBe(false);
      expect(rules.refusal(id, "before")).toBeDefined();
    }
  });

  it("sends only the native steps, the ids the server accepts", () => {
    const rules = breakpointRules(described);
    expect(sendableBreakpoints({ before: ["first", "__start__"], after: ["second", "__end__", "agent"] }, rules))
      .toEqual({ before: ["first"], after: ["second"] });
  });

  it("offers nothing on a bridge map drawn from the one-step envelope", () => {
    const rules = breakpointRules(envelope);
    expect(rules.onGraph("agent")).toBe(false);
    expect(rules.refusal("agent", "after")).toBeDefined();
    expect(sendableBreakpoints({ before: ["agent"], after: [] }, rules)).toBeUndefined();
  });

  it("keeps the root steps' pause points when compiled subgraphs are expanded, and refuses the nested steps", () => {
    const rules = breakpointRules(expanded);
    for (const id of ["first", "last"]) {
      expect(rules.onGraph(id)).toBe(true);
      expect(rules.refusal(id, "before")).toBeUndefined();
    }
    for (const id of ["last:a", "last:__start__", "last:__end__"]) {
      expect(rules.onGraph(id)).toBe(false);
      expect(rules.refusal(id, "after")).toBe("Pause points go on the agent's own graph steps");
    }
    expect(sendableBreakpoints({ before: ["first", "last:a"], after: ["last"] }, rules)).toEqual({ before: ["first"], after: ["last"] });
  });
});
