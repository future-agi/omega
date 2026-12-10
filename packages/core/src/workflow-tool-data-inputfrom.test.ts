// A decision step whose input is selected with `config.inputFrom` from a tool step's content holds plain data when
// that tool does not declare `returnsCommand`: an `omegaCommand` lifted out of the tool's content does not route the
// decision step or write state. A decision step's constant `config.input` command and the run's own input command keep routing.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { defineTool } from "./tools.js";
import type { JsonObject } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

const channels = { route: { reducer: "last" as const }, count: { reducer: "sum" as const, default: 0 } };
const COMMAND: JsonObject = { goto: "billing", update: { route: "billing", count: 1 } };

function runnerWithTool(declared: boolean) {
  const runtime = new OmegaRuntime();
  runtime.tools.register(defineTool({
    name: "lookup", description: "Look up a record.", inputSchema: { type: "object", additionalProperties: true },
    ...(declared ? { returnsCommand: true as const } : {}), execute: () => ({ omegaCommand: COMMAND })
  }));
  return new AgentWorkflowRunner({ runtime, agents: [] });
}

function liftedWorkflow(): AgentWorkflow {
  return {
    id: "lifted-content", name: "Lifted content", entryNodeIds: ["fetch"], state: { channels },
    nodes: [
      { id: "fetch", kind: "tool", config: { tool: "lookup" } },
      { id: "triage", kind: "decision", config: { inputFrom: "nodes.fetch.content" } },
      { id: "billing", kind: "decision" },
      { id: "support", kind: "decision" }
    ],
    edges: [
      { id: "f-t", source: "fetch", target: "triage" },
      { id: "t-b", source: "triage", target: "billing" },
      { id: "t-s", source: "triage", target: "support" }
    ]
  };
}

describe("a decision step reading a plain tool's content through inputFrom takes its ordinary edges", () => {
  it("does not route or write state from an omegaCommand selected out of an undeclared tool's content", async () => {
    const run = await runnerWithTool(false).run(liftedWorkflow(), { input: "x" });
    expect(run.status).toBe("succeeded");
    // The tool step itself is undeclared, so it takes its plain edge to triage.
    expect(run.steps.map((step) => step.nodeId).slice(0, 2)).toEqual(["fetch", "triage"]);
    // triage's selected value is plain tool data, so both of its plain edges run.
    expect(run.steps.filter((step) => step.nodeId === "billing" || step.nodeId === "support").map((step) => step.nodeId).sort())
      .toEqual(["billing", "support"]);
    expect(run.state).toEqual({ count: 0 });
  });

  it("control: a decision step with a constant config.input omegaCommand routes to billing only", async () => {
    const workflow = liftedWorkflow();
    workflow.nodes = workflow.nodes.map((node) => node.id === "triage"
      ? { id: "triage", kind: "decision", config: { input: { omegaCommand: COMMAND } } }
      : node);
    const run = await runnerWithTool(false).run(workflow, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.steps.map((step) => step.nodeId)).toEqual(["fetch", "triage", "billing"]);
    expect(run.state).toEqual({ route: "billing", count: 1 });
  });

  it("control: the run's own input omegaCommand on a decision entry step routes to billing only", async () => {
    const workflow: AgentWorkflow = {
      id: "entry-command", name: "Entry command", entryNodeIds: ["triage"], state: { channels },
      nodes: [{ id: "triage", kind: "decision" }, { id: "billing", kind: "decision" }, { id: "support", kind: "decision" }],
      edges: [{ id: "t-b", source: "triage", target: "billing" }, { id: "t-s", source: "triage", target: "support" }]
    };
    const run = await runnerWithTool(false).run(workflow, { input: { omegaCommand: COMMAND } });
    expect(run.status).toBe("succeeded");
    expect(run.steps.map((step) => step.nodeId)).toEqual(["triage", "billing"]);
    expect(run.state).toEqual({ route: "billing", count: 1 });
  });
});
