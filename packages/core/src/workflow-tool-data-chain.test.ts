// A decision step whose input is lifted out of an undeclared tool's raw content, and a second decision step that
// receives that value through a plain edge, both treat the tool data as ordinary data: neither routes by the
// omegaCommand inside it, so every plain edge downstream is taken. Commands that do not come from tool data (a
// decision step's constant `config.input`) keep routing.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { defineTool } from "./tools.js";
import type { JsonObject } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowNode } from "./workflow.js";

const channels = { route: { reducer: "last" as const }, count: { reducer: "sum" as const, default: 0 } };

function setup(command: JsonObject, d2: AgentWorkflowNode = { id: "d2", kind: "decision" }) {
  const runtime = new OmegaRuntime();
  runtime.tools.register(defineTool({
    name: "route", description: "Route.", inputSchema: { type: "object", additionalProperties: true },
    execute: () => ({ omegaCommand: command })
  }));
  const workflow: AgentWorkflow = {
    id: "tool-chain", name: "Tool chain", entryNodeIds: ["router"], state: { channels },
    nodes: [
      { id: "router", kind: "tool", config: { tool: "route" } },
      { id: "d1", kind: "decision", config: { inputFrom: "nodes.router.content" } },
      d2,
      { id: "billing", kind: "decision" },
      { id: "support", kind: "decision" }
    ],
    edges: [
      { id: "r-d1", source: "router", target: "d1" },
      { id: "d1-d2", source: "d1", target: "d2" },
      { id: "d2-b", source: "d2", target: "billing" },
      { id: "d2-s", source: "d2", target: "support" }
    ]
  };
  return { runner: new AgentWorkflowRunner({ runtime, agents: [] }), workflow };
}

describe("a decision chain fed by an undeclared tool's content takes its ordinary edges", () => {
  // Today d1's input is the tool content { omegaCommand: { goto: "billing" } }, d1 outputs it and routes by it.
  // "billing" is not a successor of d1, so d1 fails with "Workflow command goto must name a declared successor."
  // (a WorkflowCommandError), d2 and the branches do not run, and the run fails: the status assertion fails with
  // "failed" instead of "succeeded".
  it("runs d1, d2 and both branches when d1 lifts a goto from the tool content", async () => {
    const { runner, workflow } = setup({ goto: "billing" });
    const run = await runner.run(workflow, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.steps.map((step) => step.nodeId).sort()).toEqual(["billing", "d1", "d2", "router", "support"]);
  });

  // Today d1 applies the lifted state update (there is no goto, so the run still succeeds and every step runs):
  // the state assertion fails with { route: "billing", count: 1 } instead of { count: 0 }.
  it("keeps state unchanged when the lifted tool content carries only a state update", async () => {
    const { runner, workflow } = setup({ update: { route: "billing", count: 1 } });
    const run = await runner.run(workflow, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ count: 0 });
    expect(run.steps.map((step) => step.nodeId).sort()).toEqual(["billing", "d1", "d2", "router", "support"]);
  });

  it("still routes by a decision step's constant config.input command", async () => {
    const { runner, workflow } = setup({ update: {} }, {
      id: "d2", kind: "decision", config: { input: { omegaCommand: { goto: "billing", update: { route: "billing", count: 1 } } } }
    });
    const run = await runner.run(workflow, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toMatchObject({ route: "billing" });
    expect(run.steps.map((step) => step.nodeId)).toContain("billing");
    expect(run.steps.map((step) => step.nodeId)).not.toContain("support");
  });
});
