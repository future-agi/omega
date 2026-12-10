// A plain tool's result is ordinary data wherever a workflow puts it. A non-tool step whose `config.input` is an exact
// `{{nodes.<toolStep>.content}}` template outputs that content unchanged; an `omegaCommand` in it stays data, so the
// step takes its ordinary edges. Commands that do not come from tool data (a constant `config.input` or the run's own
// input) keep routing.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { defineTool } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowNodeKind } from "./workflow.js";

const channels = { route: { reducer: "last" as const }, count: { reducer: "sum" as const, default: 0 } };
const COMMAND: JsonObject = { goto: "billing", update: { route: "billing", count: 1 } };

function runnerWith(content: JsonValue) {
  const runtime = new OmegaRuntime();
  runtime.tools.register(defineTool({
    name: "lookup", description: "Look up a record.", inputSchema: { type: "object", additionalProperties: true },
    execute: () => content
  }));
  return new AgentWorkflowRunner({ runtime, agents: [] });
}

// probe (plain tool step) -> gate (non-tool step reading the probe's content) -> billing | support
function liftedWorkflow(kind: AgentWorkflowNodeKind, input: JsonValue): AgentWorkflow {
  return {
    id: `template-${kind}`, name: "Template lift", entryNodeIds: ["probe"], state: { channels },
    nodes: [
      { id: "probe", kind: "tool", config: { tool: "lookup" } },
      { id: "gate", kind, config: { input } },
      { id: "billing", kind: "decision" }, { id: "support", kind: "decision" }
    ],
    edges: [
      { id: "p-g", source: "probe", target: "gate" },
      { id: "g-b", source: "gate", target: "billing" }, { id: "g-s", source: "gate", target: "support" }
    ]
  };
}

function branchSteps(run: { steps: readonly { nodeId: string }[] }) {
  return run.steps.filter((step) => step.nodeId === "billing" || step.nodeId === "support").map((step) => step.nodeId).sort();
}

describe("a step whose exact input template selects a plain tool's content takes its ordinary edges", () => {
  it("a decision step with config.input {{nodes.probe.content}} does not route by the lifted omegaCommand", async () => {
    const runner = runnerWith({ omegaCommand: COMMAND });
    const run = await runner.run(liftedWorkflow("decision", "{{nodes.probe.content}}"), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.steps.find((step) => step.nodeId === "gate")?.output).toEqual({ omegaCommand: COMMAND });
    expect(run.state).toEqual({ count: 0 });
    expect(branchSteps(run)).toEqual(["billing", "support"]);
  });

  // Validation allows outgoing edges from output and input steps (only reachability warnings apply).
  it("an output step with config.input {{nodes.probe.content}} and outgoing edges does not route by the lifted omegaCommand", async () => {
    const runner = runnerWith({ omegaCommand: COMMAND });
    const run = await runner.run(liftedWorkflow("output", "{{nodes.probe.content}}"), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ count: 0 });
    expect(branchSteps(run)).toEqual(["billing", "support"]);
  });

  it("an input step with config.input {{nodes.probe.content}} and outgoing edges does not route by the lifted omegaCommand", async () => {
    const runner = runnerWith({ omegaCommand: COMMAND });
    const run = await runner.run(liftedWorkflow("input", "{{nodes.probe.content}}"), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ count: 0 });
    expect(branchSteps(run)).toEqual(["billing", "support"]);
  });

  it("control: a decision step with a constant omegaCommand in config.input still routes and writes state", async () => {
    const runner = runnerWith({ ok: true });
    const run = await runner.run(liftedWorkflow("decision", { omegaCommand: COMMAND }), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ route: "billing", count: 1 });
    expect(branchSteps(run)).toEqual(["billing"]);
  });

  it("control: a decision entry step with config.input {{input}} still routes by the run input's omegaCommand", async () => {
    const runner = runnerWith({ ok: true });
    const workflow: AgentWorkflow = {
      id: "template-run-input", name: "Run input", entryNodeIds: ["gate"], state: { channels },
      nodes: [
        { id: "gate", kind: "decision", config: { input: "{{input}}" } },
        { id: "billing", kind: "decision" }, { id: "support", kind: "decision" }
      ],
      edges: [{ id: "g-b", source: "gate", target: "billing" }, { id: "g-s", source: "gate", target: "support" }]
    };
    const run = await runner.run(workflow, { input: { omegaCommand: COMMAND } });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ route: "billing", count: 1 });
    expect(branchSteps(run)).toEqual(["billing"]);
  });

  it("control: a decision step with the same template over plain tool content without a command takes both edges", async () => {
    const runner = runnerWith({ record: "r-1" });
    const run = await runner.run(liftedWorkflow("decision", "{{nodes.probe.content}}"), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.steps.find((step) => step.nodeId === "gate")?.output).toEqual({ record: "r-1" });
    expect(run.state).toEqual({ count: 0 });
    expect(branchSteps(run)).toEqual(["billing", "support"]);
  });
});
