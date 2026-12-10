// A parent `workflow` step whose outputFrom selects a child state channel that a child step filled from an undeclared
// tool's result keeps that value as plain data: the parent takes its ordinary edges. A child that writes a constant to
// the same channel still routes the parent. Deterministic tools only; no provider or network.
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
  for (const name of ["billing", "support"]) {
    tools.register(defineTool({
      name, description: "Record that the step ran.", inputSchema: { type: "object", additionalProperties: true },
      execute() { calls.push(name); return { served: name }; }
    }));
  }
  return { calls, runtime: new OmegaRuntime({ tools }) };
}

/** lookup (undeclared tool) -> write (copies a value into the child's `held` channel). */
function child(held: JsonValue): AgentWorkflow {
  return {
    id: "held-child", name: "Held child", entryNodeIds: ["lookup"], state: { channels: { held: { reducer: "last" as const } } },
    nodes: [
      { id: "lookup", kind: "tool", config: { tool: "lookup", arguments: {} } },
      { id: "write", kind: "decision", config: { input: { omegaCommand: { update: { held } } } } }
    ],
    edges: [{ id: "lookup-write", source: "lookup", target: "write" }]
  };
}

function parent(sub: AgentWorkflow, outputFrom: string): AgentWorkflow {
  return {
    id: "desk", name: "Desk", entryNodeIds: ["sub"],
    nodes: [
      { id: "sub", kind: "workflow", config: { workflow: sub as unknown as JsonObject, outputFrom } },
      { id: "billing", kind: "tool", config: { tool: "billing", arguments: {} } },
      { id: "support", kind: "tool", config: { tool: "support", arguments: {} } }
    ],
    edges: [{ id: "to-billing", source: "sub", target: "billing" }, { id: "to-support", source: "sub", target: "support" }]
  };
}

const TOOL_RESULT = { quoted: { omegaCommand: { goto: "billing" } } };

describe("a parent workflow step selected from a child state channel", () => {
  it("takes its ordinary edges when the channel holds a child tool's result", async () => {
    const { calls, runtime } = runtimeWith(TOOL_RESULT);
    const run = await new AgentWorkflowRunner({ runtime }).run(parent(child("{{nodes.lookup.content.quoted}}"), "state.held"), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.steps.find((step) => step.nodeId === "sub")!.output).toEqual({ omegaCommand: { goto: "billing" } });
    expect([...calls].sort()).toEqual(["billing", "lookup", "support"]);
  });

  it("marks the step as holding tool data for a state.<channel> and a whole-state selection", () => {
    for (const outputFrom of ["state.held", "$.state.held", "state"]) {
      const read = workflowToolData(parent(child("{{nodes.lookup.content.quoted}}"), outputFrom), () => false);
      expect({ outputFrom, holds: read.nodes.has("sub"), command: read.commands.has("sub") })
        .toEqual({ outputFrom, holds: true, command: true });
    }
  });

  // Fail-closed hardening: mappedChildOutput's root is only { input, output, nodes, state }, so an unknown section
  // resolves to null today; the analysis should not silently answer "plain" for a section it does not model.
  it("treats an unknown outputFrom section as holding tool data", () => {
    const read = workflowToolData(parent(child("{{nodes.lookup.content.quoted}}"), "unknownSection.value"), () => false);
    expect(read.commands.has("sub")).toBe(true);
  });

  // Control: the author's constant in the channel is not tool data.
  it("routes the parent when the child writes a constant command to the channel", async () => {
    const { calls, runtime } = runtimeWith({ plain: true });
    const run = await new AgentWorkflowRunner({ runtime }).run(parent(child({ omegaCommand: { goto: "billing" } }), "state.held"), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["lookup", "billing"]);
  });
});
