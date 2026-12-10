// A parent `workflow` step whose output is selected from a child's undeclared tool result keeps that result as plain
// data: the parent takes its ordinary edges. A child that ends with a PARENT command from a declared tool, and a parent
// step whose constant input carries the command, still route the parent. Deterministic tools only.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

const channels = { route: { reducer: "last" as const }, count: { reducer: "sum" as const, default: 0 } };
const COMMAND: JsonObject = { goto: "billing", update: { route: "billing", count: 1 } };

function runtimeWith(result: JsonValue, declared: boolean) {
  const calls: string[] = [];
  const tools = new ToolRegistry().register(defineTool({
    name: "lookup", description: "Return a fixed record.", inputSchema: { type: "object", additionalProperties: true },
    ...(declared ? { returnsCommand: true as const } : {}),
    execute() { calls.push("lookup"); return result; }
  }));
  for (const name of ["billing", "support"]) {
    tools.register(defineTool({
      name, description: "Record that the step ran.", inputSchema: { type: "object", additionalProperties: true },
      execute() { calls.push(name); return { served: name }; }
    }));
  }
  return { calls, runtime: new OmegaRuntime({ tools }) };
}

function parent(child: AgentWorkflow | undefined, subConfig: JsonObject = {}): AgentWorkflow {
  return {
    id: "desk", name: "Desk", entryNodeIds: ["sub"], state: { channels },
    nodes: [
      { id: "sub", kind: "workflow", config: { ...(child ? { workflow: child as unknown as JsonObject } : {}), ...subConfig } },
      { id: "billing", kind: "tool", config: { tool: "billing", arguments: {} } },
      { id: "support", kind: "tool", config: { tool: "support", arguments: {} } }
    ],
    edges: [{ id: "to-billing", source: "sub", target: "billing" }, { id: "to-support", source: "sub", target: "support" }]
  };
}

const toolOnlyChild: AgentWorkflow = {
  id: "lookup-child", name: "Lookup child", entryNodeIds: ["lookup"],
  nodes: [{ id: "lookup", kind: "tool", config: { tool: "lookup", arguments: {} } }], edges: []
};

const terminalOutputChild: AgentWorkflow = {
  id: "lookup-output-child", name: "Lookup output child", entryNodeIds: ["lookup"], outputNodeId: "done",
  nodes: [
    { id: "lookup", kind: "tool", config: { tool: "lookup", arguments: {} } },
    { id: "done", kind: "output", config: { inputFrom: "nodes.lookup.content" } }
  ],
  edges: [{ id: "lookup-done", source: "lookup", target: "done" }]
};

// The same child, with plain edges from its output node to its own billing and support steps.
const branchingOutputChild: AgentWorkflow = {
  ...terminalOutputChild, id: "lookup-branching-child", name: "Lookup branching child",
  nodes: [...terminalOutputChild.nodes, { id: "billing", kind: "decision" }, { id: "support", kind: "decision" }],
  edges: [
    ...terminalOutputChild.edges,
    { id: "done-billing", source: "done", target: "billing" }, { id: "done-support", source: "done", target: "support" }
  ]
};

describe("a parent workflow step selected from a child's undeclared tool result takes its ordinary edges", () => {
  it("does not route the parent from outputFrom over the child tool step's content", async () => {
    const { calls, runtime } = runtimeWith({ omegaCommand: COMMAND }, false);
    const run = await new AgentWorkflowRunner({ runtime }).run(
      parent(toolOnlyChild, { outputFrom: "nodes.lookup.content" }), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ count: 0 });
    expect([...calls].sort()).toEqual(["billing", "lookup", "support"]);
  });

  // The child's output node outputs the selected content; it takes no command from it, the child succeeds, and the
  // parent step keeps the content as its output while taking both edges.
  it("does not route the parent from a child output node that selects the tool step's content", async () => {
    const { calls, runtime } = runtimeWith({ omegaCommand: { goto: "billing" } }, false);
    const run = await new AgentWorkflowRunner({ runtime }).run(parent(terminalOutputChild), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect([...calls].sort()).toEqual(["billing", "lookup", "support"]);
    expect(run.steps.find((step) => step.nodeId === "sub")!.output).toEqual({ omegaCommand: { goto: "billing" } });
  });

  // With successors of its own, the child's output node takes both of its edges too.
  it("does not route a child output node that selects the tool step's content", async () => {
    const { calls, runtime } = runtimeWith({ omegaCommand: { goto: "billing" } }, false);
    const run = await new AgentWorkflowRunner({ runtime }).run(parent(branchingOutputChild), { input: "x" });
    expect(run.status).toBe("succeeded");
    const child = run.steps.find((step) => step.nodeId === "sub")!.childRuns![0]!;
    expect(child.steps.map((step) => step.nodeId).filter((id) => id === "billing" || id === "support").sort())
      .toEqual(["billing", "support"]);
    expect([...calls].sort()).toEqual(["billing", "lookup", "support"]);
  });

  it("routes the parent when the child ends with a PARENT command from a declared tool", async () => {
    const { calls, runtime } = runtimeWith({ omegaCommand: { graph: "PARENT", ...COMMAND } }, true);
    const run = await new AgentWorkflowRunner({ runtime }).run(parent(toolOnlyChild), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ route: "billing", count: 1 });
    expect(calls).toEqual(["lookup", "billing"]);
  });

  it("routes the parent from a constant step input selected by outputFrom", async () => {
    const { calls, runtime } = runtimeWith({ plain: true }, false);
    const passThrough: AgentWorkflow = { id: "pass", name: "Pass", outputNodeId: "done",
      nodes: [{ id: "c1", kind: "input" }, { id: "done", kind: "output", config: { inputFrom: "nodes.c1" } }],
      edges: [{ id: "c1-done", source: "c1", target: "done" }] };
    const run = await new AgentWorkflowRunner({ runtime }).run(
      parent(passThrough, { input: { result: { omegaCommand: COMMAND } }, outputFrom: "output.result" }), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ route: "billing", count: 1 });
    expect(calls).toEqual(["billing"]);
  });
});
