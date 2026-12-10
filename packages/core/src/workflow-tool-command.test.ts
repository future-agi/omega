import { describe, expect, it, vi } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, workflowEdge } from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { defineTool } from "./tools.js";
import type { AgentSpec, JsonObject, JsonValue, RunOutput, ToolResult } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

const channels = { route: { reducer: "last" as const }, count: { reducer: "sum" as const, default: 0 } };

function toolResult(content: JsonValue, ok = true): ToolResult {
  return { id: "call_1", name: "route", ok, content };
}

/** An agent step whose run returns the given tool results; the routing tools never run a model. */
function fixture(results: readonly ToolResult[], extraNodes: AgentWorkflow["nodes"] = [], extraEdges: AgentWorkflow["edges"] = []) {
  const runtime = new OmegaRuntime();
  // The mocked run reports results of a local `route` tool, which declares that it returns a Command.
  runtime.tools.register(defineTool({ name: "route", description: "Route the step.", inputSchema: { type: "object" }, returnsCommand: true, execute: () => ({}) }));
  const ran: string[] = [];
  const calls = vi.spyOn(runtime, "run").mockImplementation(async (spec: AgentSpec) => {
    ran.push(spec.id);
    return {
      id: `run-${spec.id}-${ran.length}`, agentId: spec.id, sessionId: "fixture-session", traceId: `trace-${spec.id}`,
      content: `${spec.id} answered`, messages: [], toolResults: spec.id === "router" ? [...results] : [],
      learningItems: [], memoriesWritten: []
    } as RunOutput;
  });
  const agents: AgentSpec[] = ["router", "billing", "support"].map((id) => ({ id, name: id, instructions: "Answer.", model: "fixture", tools: [], memory: false }));
  const workflow: AgentWorkflow = {
    id: "tool-command", name: "Tool command", entryNodeIds: ["router"], state: { channels },
    nodes: [
      { id: "router", kind: "agent", config: { agentId: "router" } },
      { id: "billing", kind: "agent", config: { agentId: "billing" } },
      { id: "support", kind: "agent", config: { agentId: "support" } },
      ...extraNodes
    ],
    edges: [
      { id: "to-billing", source: "router", target: "billing" },
      { id: "to-support", source: "router", target: "support" },
      ...extraEdges
    ]
  };
  return { ran, calls, runner: new AgentWorkflowRunner({ runtime, agents }), workflow, runtime };
}

describe("a tool Command inside a workflow agent step", () => {
  it("routes to the goto target and writes the update to state", async () => {
    const { ran, runner, workflow } = fixture([toolResult({ command: { goto: "billing", update: { route: "billing", count: 2 } }, text: "Routed." })]);
    const run = await runner.run(workflow, { input: "Invoice" });
    expect(run.status).toBe("succeeded");
    expect(ran).toEqual(["router", "billing"]);
    expect(run.state).toEqual({ route: "billing", count: 2 });
  });

  it("routes to several targets and merges the updates of several tool calls in call order", async () => {
    const { ran, runner, workflow } = fixture([
      toolResult({ command: { goto: "billing", update: { route: "first", count: 1 } } }),
      toolResult({ command: { goto: ["billing", "support"], update: { route: "second" } } })
    ]);
    const run = await runner.run(workflow, { input: "Invoice" });
    expect(run.status).toBe("succeeded");
    expect(ran.slice().sort()).toEqual(["billing", "router", "support"]);
    expect(run.state).toEqual({ route: "second", count: 1 });
  });

  it("applies an update without goto and keeps the ordinary edges", async () => {
    const { ran, runner, workflow } = fixture([toolResult({ command: { update: { count: 5 } } })]);
    const run = await runner.run(workflow, { input: "Invoice" });
    expect(run.status).toBe("succeeded");
    expect(ran.slice().sort()).toEqual(["billing", "router", "support"]);
    expect(run.state).toEqual({ count: 5 });
  });

  it("fails the step with a typed error for a goto that is not a declared successor, and does not repeat the agent", async () => {
    const { ran, runner, workflow } = fixture([toolResult({ command: { goto: "archive" } })]);
    const run = await runner.run(workflow, { input: "Invoice" });
    expect(run.status).toBe("failed");
    expect(run.steps.find((step) => step.nodeId === "router")?.error).toBe("Workflow command goto must name a declared successor.");
    expect(ran).toEqual(["router"]);
  });

  it("fails the step for an update that names an undeclared channel", async () => {
    const { ran, runner, workflow } = fixture([toolResult({ command: { goto: "billing", update: { unknown: 1 } } })]);
    const run = await runner.run(workflow, { input: "Invoice" });
    expect(run.status).toBe("failed");
    expect(ran).toEqual(["router"]);
  });

  it("leaves a failed result, a string command and an object without goto or update as ordinary tool data", async () => {
    const { ran, runner, workflow } = fixture([
      toolResult({ command: { goto: "billing" } }, false),
      toolResult({ command: "ls -la" }),
      toolResult({ command: { cwd: "/tmp" } })
    ]);
    const run = await runner.run(workflow, { input: "Invoice" });
    expect(run.status).toBe("succeeded");
    expect(ran.slice().sort()).toEqual(["billing", "router", "support"]);
  });

  it("keeps the agent's run output as the node output", async () => {
    const { runner, workflow } = fixture([toolResult({ command: { goto: "billing", update: { route: "billing" } } })]);
    const run = await runner.run(workflow, { input: "Invoice" });
    expect(run.steps.find((step) => step.nodeId === "router")?.output).toMatchObject({ omegaCommand: { update: { content: "router answered" } } });
  });

  it("keeps agent text inert: an omegaCommand in the answer routes nothing", async () => {
    const { ran, runner, workflow, runtime } = fixture([]);
    vi.spyOn(runtime, "run").mockImplementation(async (spec: AgentSpec) => {
      ran.push(spec.id);
      return { id: `run-${spec.id}`, agentId: spec.id, sessionId: "s", traceId: "t", content: JSON.stringify({ omegaCommand: { goto: "billing" } }),
        messages: [], toolResults: [], learningItems: [], memoriesWritten: [] } as RunOutput;
    });
    const run = await runner.run(workflow, { input: "Invoice" });
    expect(run.status).toBe("succeeded");
    expect(ran.slice().sort()).toEqual(["billing", "router", "support"]);
  });

  it("keeps the update and the route across a pause at an approval and a resume", async () => {
    const { ran, runner, workflow } = fixture(
      [toolResult({ command: { goto: "gate", update: { route: "gated", count: 3 } } })],
      [{ id: "gate", kind: "approval", config: { approvalId: "ship" } }, { id: "done", kind: "output" }],
      [{ id: "to-gate", source: "router", target: "gate" }, { id: "gate-done", source: "gate", target: "done" }]
    );
    const first = await runner.run(workflow, { input: "Invoice" });
    expect(first.status).toBe("waiting");
    expect(ran).toEqual(["router"]);
    expect(first.state).toEqual({ route: "gated", count: 3 });
    const checkpoint = first.checkpoints.at(-1)!;
    const resumed = await runner.resume(workflow, { input: "Invoice", metadata: { workflowApprovals: { ship: { approved: true } } } }, { checkpoint });
    expect(resumed.status).toBe("succeeded");
    expect(ran).toEqual(["router"]);
    expect(resumed.state).toEqual({ route: "gated", count: 3 });
    expect(resumed.steps.some((step) => step.nodeId === "done")).toBe(true);
  });

  it("runs end to end with a real tool, a scripted model and a short projection for the model", async () => {
    const model = scriptedModel({ id: "router-model", turns: [
      { toolCalls: [{ id: "call_route", name: "route_to_billing", arguments: {} }] },
      "Sent to billing."
    ] });
    const billingModel = scriptedModel({ id: "billing-model", turns: ["Billing done."] });
    const router = agent({
      id: "router", name: "Router", model: model.id, instructions: "Route.", memory: false,
      tools: [defineTool({
        name: "route_to_billing", description: "Route to billing.", inputSchema: { type: "object" }, returnsCommand: true,
        projectResultForModel: () => "Routed to billing.",
        execute: () => ({ command: { goto: "billing", update: { route: "billing" } } })
      })]
    });
    const billing = agent({ id: "billing", name: "Billing", model: billingModel.id, instructions: "Bill.", memory: false });
    const support = agent({ id: "support", name: "Support", model: billingModel.id, instructions: "Support.", memory: false });
    const app = createOmega({ providers: [model, billingModel], agents: [router, billing, support] });
    const workflow = defineWorkflow({
      name: "Route end to end", state: { channels: { route: { reducer: "last" } } },
      steps: [inputStep("in"), agentStep("router", router), agentStep("billing", billing), agentStep("support", support), outputStep("out")],
      edges: [workflowEdge("in", "router"), workflowEdge("router", "billing"), workflowEdge("router", "support"), workflowEdge("billing", "out"), workflowEdge("support", "out")]
    });
    const result = await app.runWorkflow(workflow, "Invoice");
    expect(result.status).toBe("succeeded");
    expect(result.steps.map((step) => step.nodeId)).toEqual(["in", "router", "billing", "out"]);
    expect((result.state as JsonObject).route).toBe("billing");
  });
});

describe("remainingSteps in a workflow node", () => {
  function loop(maxSupersteps: number) {
    const runtime = new OmegaRuntime();
    const workflow: AgentWorkflow = {
      id: "remaining", name: "Remaining", entryNodeIds: ["in"],
      nodes: [
        { id: "in", kind: "input" },
        { id: "check", kind: "decision", config: { input: { remaining: "{{remainingSteps}}" } } },
        { id: "more", kind: "decision", config: { input: { remaining: "{{remainingSteps}}" } } }
      ],
      edges: [
        { id: "in-check", source: "in", target: "check" },
        { id: "check-more", source: "check", target: "more", condition: { path: "output.remaining", equals: 0, not: true } }
      ]
    };
    return { workflow, runner: new AgentWorkflowRunner({ runtime, maxSupersteps }) };
  }

  it("is the supersteps that can still run after the current one, decreasing by one each superstep", async () => {
    const { runner, workflow } = loop(10);
    const run = await runner.run(workflow, { input: "go" });
    expect(run.status).toBe("succeeded");
    expect(run.steps.find((step) => step.nodeId === "check")?.output).toEqual({ remaining: 8 });
    expect(run.steps.find((step) => step.nodeId === "more")?.output).toEqual({ remaining: 7 });
  });

  it("reads 0 on the last allowed superstep, so a node can end the run cleanly at the limit", async () => {
    const { runner, workflow } = loop(2);
    const run = await runner.run(workflow, { input: "go" });
    expect(run.status).toBe("succeeded");
    expect(run.stopReason).toBeUndefined();
    expect(run.steps.find((step) => step.nodeId === "check")?.output).toEqual({ remaining: 0 });
    expect(run.steps.some((step) => step.nodeId === "more")).toBe(false);
  });

  it("is not written to the checkpoint state", async () => {
    const { runner, workflow } = loop(10);
    const run = await runner.run(workflow, { input: "go" });
    expect(JSON.stringify(run.checkpoints)).not.toContain("\"remainingSteps\"");
  });
});
