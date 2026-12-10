// A workflow `tool` step routes by an `omegaCommand` in the tool's output only when the tool is registered with
// `returnsCommand: true`; an undeclared tool's output stays ordinary data and the step takes its ordinary edges.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { defineTool } from "./tools.js";
import type { JsonObject } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

const channels = { route: { reducer: "last" as const }, count: { reducer: "sum" as const, default: 0 } };
const COMMAND: JsonObject = { goto: "billing", update: { route: "billing", count: 1 } };

function setup(declared: boolean) {
  const runtime = new OmegaRuntime();
  runtime.tools.register(defineTool({
    name: "route", description: "Route.", inputSchema: { type: "object", additionalProperties: true },
    ...(declared ? { returnsCommand: true as const } : {}), execute: () => ({ omegaCommand: COMMAND })
  }));
  const workflow: AgentWorkflow = {
    id: "tool-step", name: "Tool step", entryNodeIds: ["router"], state: { channels },
    nodes: [
      { id: "router", kind: "tool", config: { tool: "route" } }, { id: "billing", kind: "decision" }, { id: "support", kind: "decision" }
    ],
    edges: [{ id: "r-b", source: "router", target: "billing" }, { id: "r-s", source: "router", target: "support" }]
  };
  return { runner: new AgentWorkflowRunner({ runtime, agents: [] }), workflow };
}

describe("a tool step routes by omegaCommand only from a declared tool", () => {
  it("does not route or write state from a plain tool's omegaCommand", async () => {
    const { runner, workflow } = setup(false);
    const run = await runner.run(workflow, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ count: 0 });
    expect(run.steps.filter((step) => step.nodeId === "billing" || step.nodeId === "support")).toHaveLength(2);
  });

  it("still routes and writes state from a tool that declares returnsCommand", async () => {
    const { runner, workflow } = setup(true);
    const run = await runner.run(workflow, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ route: "billing", count: 1 });
    expect(run.steps.map((step) => step.nodeId)).toEqual(["router", "billing"]);
  });
});
