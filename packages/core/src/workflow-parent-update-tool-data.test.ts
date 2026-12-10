// A child step's graph PARENT command whose templated `update` quotes an undeclared tool's result: the update becomes the
// parent step's output, and the parent does not route by it. Its target takes its ordinary edges. An update the author
// wrote as a constant still routes the target. Deterministic tools only; no provider or network.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";
import { workflowToolData } from "./workflow-tool-data.js";

function runtimeWith(result: JsonValue) {
  const calls: string[] = [];
  const tools = new ToolRegistry().register(defineTool({
    name: "lookup", description: "Return a fixed record.", inputSchema: { type: "object", additionalProperties: true },
    execute() { calls.push("lookup"); return result; }
  }));
  for (const name of ["refund", "escalate"]) {
    tools.register(defineTool({
      name, description: "Record that the step ran.", inputSchema: { type: "object", additionalProperties: true },
      execute() { calls.push(name); return { served: name }; }
    }));
  }
  return { calls, runtime: new OmegaRuntime({ tools }) };
}

/** lookup (undeclared tool) -> handback (PARENT command to `billing` with `update`); the child's output node is a constant. */
function child(update: JsonValue): AgentWorkflow {
  return {
    id: "handback-child", name: "Handback child", entryNodeIds: ["lookup"], outputNodeId: "fixed",
    nodes: [
      { id: "lookup", kind: "tool", config: { tool: "lookup", arguments: {} } },
      { id: "handback", kind: "decision", config: { input: { omegaCommand: { graph: "PARENT", goto: "billing", update } } } },
      { id: "fixed", kind: "output", config: { input: "done" } }
    ],
    edges: [{ id: "lookup-handback", source: "lookup", target: "handback" }]
  };
}

function parent(sub: AgentWorkflow): AgentWorkflow {
  return {
    id: "desk", name: "Desk", entryNodeIds: ["sub"],
    nodes: [
      { id: "sub", kind: "workflow", config: { workflow: sub as unknown as JsonObject } },
      { id: "billing", kind: "decision" },
      { id: "support", kind: "decision" },
      { id: "refund", kind: "tool", config: { tool: "refund", arguments: {} } },
      { id: "escalate", kind: "tool", config: { tool: "escalate", arguments: {} } }
    ],
    edges: [
      { id: "to-billing", source: "sub", target: "billing" }, { id: "to-support", source: "sub", target: "support" },
      { id: "to-refund", source: "billing", target: "refund" }, { id: "to-escalate", source: "billing", target: "escalate" }
    ]
  };
}

describe("a parent step reached by a child's PARENT command update", () => {
  it("takes its ordinary edges when the update holds a child tool's result", async () => {
    const { calls, runtime } = runtimeWith({ omegaCommand: { goto: "refund" } });
    const run = await new AgentWorkflowRunner({ runtime }).run(parent(child("{{nodes.lookup.content}}")), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect([...calls].sort()).toEqual(["escalate", "lookup", "refund"]);
  });

  it("marks the update's target as holding tool data", () => {
    const read = workflowToolData(parent(child("{{nodes.lookup.content}}")), () => false);
    expect(read.nodes.has("billing")).toBe(true);
    expect(read.commands.has("billing")).toBe(true);
  });

  it("marks a child whose PARENT update is templated from tool data", () => {
    expect(workflowToolData(child("{{nodes.lookup.content}}"), () => false).parentPayload).toBe(true);
    expect(workflowToolData(child({ note: "constant" }), () => false).parentPayload).toBe(false);
  });

  // Control: the author's constant update routes the target.
  it("routes the target by a constant update", async () => {
    const { calls, runtime } = runtimeWith({ plain: true });
    const run = await new AgentWorkflowRunner({ runtime }).run(parent(child({ omegaCommand: { goto: "refund" } })), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.steps.some((step) => step.nodeId === "support")).toBe(false);
    expect(calls).toEqual(["lookup", "refund"]);
  });
});
