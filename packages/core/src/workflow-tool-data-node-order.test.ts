// Which steps can hold tool data is read from the graph's declarations, so the order a graph lists its nodes in does not
// change the answer. A `workflow` or `map` step whose child already holds tool data of its own can receive more tool data
// through its run input from a step listed after it; the child's state writes from that input still reach the parent's
// shared state. Deterministic graph reading only; no provider or network.
import { describe, expect, it } from "vitest";
import type { JsonObject } from "./types.js";
import type { AgentWorkflow, AgentWorkflowNode } from "./workflow.js";
import { workflowToolData } from "./workflow-tool-data.js";

/** stamp (undeclared tool, so the child's output holds tool data whatever its input) and write (copies the run input to state). */
const child: AgentWorkflow = {
  id: "child", name: "Child", entryNodeIds: ["stamp"], state: { channels: { held: { reducer: "last" as const } } },
  nodes: [
    { id: "stamp", kind: "tool", config: { tool: "stamp", arguments: {} } },
    { id: "write", kind: "decision", config: { input: { omegaCommand: { update: { held: "{{ input }}" } } } } }
  ],
  edges: [{ id: "stamp-write", source: "stamp", target: "write" }]
};

function nodesOf(kind: "workflow" | "map"): Record<string, AgentWorkflowNode> {
  return {
    sub: { id: "sub", kind, config: { workflow: child as unknown as JsonObject, inputFrom: "$.nodes.lookup.content" } },
    lookup: { id: "lookup", kind: "tool", config: { tool: "lookup", arguments: {} } },
    check: { id: "check", kind: "decision", config: { inputFrom: "$.state.held" } }
  };
}

function parent(kind: "workflow" | "map", order: readonly string[]): AgentWorkflow {
  const nodes = nodesOf(kind);
  return {
    id: "desk", name: "Desk", entryNodeIds: ["lookup"], state: { channels: { held: { reducer: "last" as const } } },
    nodes: order.map((id) => nodes[id]!),
    edges: [{ id: "lookup-sub", source: "lookup", target: "sub" }, { id: "sub-check", source: "sub", target: "check" }]
  };
}

const read = (kind: "workflow" | "map", order: readonly string[]) => {
  const data = workflowToolData(parent(kind, order), () => false);
  return { state: data.state, nodes: [...data.nodes].sort(), commands: [...data.commands].sort(), childInputs: [...data.childInputs].sort() };
};

describe.each(["workflow", "map"] as const)("a %s step listed before the tool step its child input reads", (kind) => {
  it("gives the parent's shared state tool data from the child's write of that input", () => {
    const data = read(kind, ["sub", "lookup", "check"]);
    expect(data.state).toBe(true);
    expect(data.nodes).toContain("check");
    expect(data.commands).toContain("check");
  });

  it("reads the same as the graph that lists the tool step first", () => {
    expect(read(kind, ["sub", "lookup", "check"])).toEqual(read(kind, ["lookup", "sub", "check"]));
    expect(read(kind, ["check", "sub", "lookup"])).toEqual(read(kind, ["lookup", "sub", "check"]));
  });
});
