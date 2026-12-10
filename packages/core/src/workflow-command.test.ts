import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { planWorkflowFork } from "./workflow-fork.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint } from "./workflow.js";

const undeclaredDestination = "Workflow command goto must name a declared successor.";
const malformedCommands: JsonValue[] = [
  null, {}, { goto: [] }, { goto: 42 }, { goto: "billing", update: [] }, { goto: "billing", payload: 42 }
];

/** Real tool steps, with no provider or network: record both the selected nodes and their inputs. */
function fixture(routerOutput: JsonValue) {
  const calls: string[] = [];
  const received = new Map<string, JsonObject>();
  const tools = new ToolRegistry().register(defineTool({
    name: "route",
    returnsCommand: true,
    description: "Return a deterministic routing result.",
    inputSchema: { type: "object" },
    execute() { calls.push("router"); return routerOutput; }
  }));
  for (const name of ["billing", "support", "archive"]) {
    tools.register(defineTool({
      name,
      description: "Record a destination's input.",
      inputSchema: { type: "object" },
      execute(args) {
        calls.push(name);
        received.set(name, Object.fromEntries(Object.entries(args).filter(([key]) => key !== "callId")));
        return { served: name };
      }
    }));
  }
  const runtime = new OmegaRuntime({ tools });
  const workflow: AgentWorkflow = {
    id: "command-routing",
    name: "Command routing",
    entryNodeIds: ["router"],
    nodes: [
      { id: "router", kind: "tool", config: { tool: "route", arguments: {} } },
      { id: "billing", kind: "tool", config: { tool: "billing" } },
      { id: "support", kind: "tool", config: { tool: "support" } },
      // It exists in the graph but is NOT a declared successor of the router.
      { id: "archive", kind: "tool", config: { tool: "archive" } }
    ],
    edges: [
      { id: "to-billing", source: "router", target: "billing" },
      { id: "to-support", source: "router", target: "support" }
    ]
  };
  return { calls, received, runtime, workflow, runner: new AgentWorkflowRunner({ runtime }) };
}

function invoiceCommand(goto: JsonValue = "billing"): JsonObject {
  return { omegaCommand: { goto, update: { route: "billing" }, payload: { billing: { invoice: 42 }, support: { ticket: 7 } } } };
}

function roundTrip(checkpoint: AgentWorkflowCheckpoint): AgentWorkflowCheckpoint {
  return JSON.parse(JSON.stringify(checkpoint)) as AgentWorkflowCheckpoint;
}

describe("workflow command results (deterministic, no provider)", () => {
  it("updates the normal node-output state and gives only billing its destination payload", async () => {
    const { calls, received, runner, workflow } = fixture(invoiceCommand());
    const run = await runner.run(workflow, { input: "invoice request" });

    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["router", "billing"]);
    expect(received.get("billing")).toEqual({ invoice: 42 });
    expect(run.steps.find((step) => step.nodeId === "billing")?.input).toEqual({ invoice: 42 });
    expect(run.checkpoints.at(-1)?.state.nodes).toMatchObject({ router: { route: "billing" } });
    expect(run.checkpoints[0]?.matchedEdgeIds).toEqual(["to-billing"]);
    expect(run.steps.some((step) => step.nodeId === "support")).toBe(false);
  });

  it("selects declared successors even when their ordinary edge conditions would not match", async () => {
    const { calls, runner, workflow } = fixture(invoiceCommand());
    const conditional: AgentWorkflow = {
      ...workflow,
      edges: [
        { ...workflow.edges[0]!, kind: "branch", condition: { path: "output.never", equals: true } },
        { ...workflow.edges[1]!, kind: "fallback" }
      ]
    };
    const run = await runner.run(conditional, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["router", "billing"]);
    expect(run.checkpoints[0]?.matchedEdgeIds).toEqual(["to-billing"]);
  });

  it("fans out a goto array once per named successor in declared graph order, with separate payloads", async () => {
    const { calls, received, runner, workflow } = fixture(invoiceCommand(["support", "billing", "support"]));
    const run = await runner.run(workflow, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["router", "billing", "support"]);
    expect(received.get("billing")).toEqual({ invoice: 42 });
    expect(received.get("support")).toEqual({ ticket: 7 });
    expect(run.checkpoints[0]?.matchedEdgeIds).toEqual(["to-billing", "to-support"]);
    expect(run.checkpoints[0]?.nextNodeIds).toEqual(["billing", "support"]);
  });

  it("delivers one destination payload even when multiple declared edges target the same successor", async () => {
    const { calls, received, runner, workflow } = fixture(invoiceCommand());
    const run = await runner.run({
      ...workflow,
      edges: [workflow.edges[0]!, { ...workflow.edges[0]!, id: "also-billing" }, workflow.edges[1]!]
    }, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["router", "billing"]);
    expect(received.get("billing")).toEqual({ invoice: 42 });
    expect(run.checkpoints[0]?.matchedEdgeIds).toEqual(["to-billing", "also-billing"]);
  });

  it("lets an explicit goto array select primary and fallback successors together", async () => {
    const { calls, runner, workflow } = fixture(invoiceCommand(["billing", "support"]));
    const run = await runner.run({
      ...workflow,
      edges: [workflow.edges[0]!, { ...workflow.edges[1]!, kind: "fallback" }]
    }, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["router", "billing", "support"]);
  });

  it("preserves a null payload and uses the update as input when a destination has no payload", async () => {
    const command = { omegaCommand: { goto: ["billing", "support"], update: { route: "both" }, payload: { billing: null } } };
    const { runner, workflow } = fixture(command);
    const run = await runner.run(workflow, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(run.steps.find((step) => step.nodeId === "billing")?.input).toBeNull();
    expect(run.steps.find((step) => step.nodeId === "support")?.input).toEqual({ route: "both" });
  });

  it("uses an empty normal output when update and payload are omitted", async () => {
    const { calls, runner, workflow } = fixture({ omegaCommand: { goto: "billing" } });
    const run = await runner.run(workflow, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["router", "billing"]);
    expect(run.steps.find((step) => step.nodeId === "billing")?.input).toEqual({});
    expect(run.checkpoints.at(-1)?.state.nodes).toMatchObject({ router: {} });
  });

  it.each([{ goto: "archive" }, { goto: "missing" }, { goto: ["billing", "archive"] }])("fails with fixed text and runs no successor for undeclared goto %j", async ({ goto }) => {
    const { calls, runner, workflow } = fixture(invoiceCommand(goto));
    const run = await runner.run({
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === "router"
        ? { ...node, config: { ...node.config, retry: { maxAttempts: 3 } } }
        : node)
    }, { input: "x" });

    expect(run.status).toBe("failed");
    expect(run.output).toEqual({ error: undeclaredDestination });
    expect(calls).toEqual(["router"]);
    expect(run.steps.some((step) => ["billing", "support", "archive"].includes(step.nodeId))).toBe(false);
  });

  it.each([{ goto: "billing" }, { goto: ["support", "billing"] }])("resumes the same choice and payloads from a JSON checkpoint after the router for goto %j", async ({ goto }) => {
    const first = fixture(invoiceCommand(goto));
    const paused = await new AgentWorkflowRunner({ runtime: first.runtime, breakpoints: { after: ["router"] } })
      .run(first.workflow, { input: "x" });

    expect(paused.status).toBe("waiting");
    expect(first.calls).toEqual(["router"]);
    const checkpoint = roundTrip(paused.checkpoints.at(-1)!);
    expect(checkpoint.state.nodes).toEqual({ router: { route: "billing" } });
    expect(checkpoint.nextNodeIds).toEqual(typeof goto === "string" ? ["billing"] : ["billing", "support"]);

    // Fresh runner/runtime; if the router ran again, it would choose the OTHER route.
    const fresh = fixture({ omegaCommand: { goto: "support", payload: { support: { wrong: true } } } });
    const resumed = await fresh.runner.resume(first.workflow, { input: "x" }, { checkpoint });
    const uninterrupted = fixture(invoiceCommand(goto));
    const whole = await uninterrupted.runner.run(uninterrupted.workflow, { input: "x" });

    expect(resumed.status).toBe("succeeded");
    expect(fresh.calls).toEqual(uninterrupted.calls.slice(1));
    expect([...fresh.received]).toEqual([...uninterrupted.received]);
    expect(resumed.steps.map((step) => ({ nodeId: step.nodeId, input: step.input })))
      .toEqual(whole.steps.map((step) => ({ nodeId: step.nodeId, input: step.input })));
    expect(resumed.checkpoints.at(-1)?.state.nodes).toMatchObject({ router: { route: "billing" } });
  });

  it.each([{ edit: "no-op", route: "billing" }, { edit: "changed", route: "support" }])
    ("preserves recorded command goto across a $edit /route fork and JSON resume", async ({ route }) => {
      const first = fixture(invoiceCommand());
      const input = { input: "x" };
      const paused = await new AgentWorkflowRunner({ runtime: first.runtime, breakpoints: { after: ["router"] } })
        .run(first.workflow, input);
      expect(paused.status).toBe("waiting");
      expect(first.calls).toEqual(["router"]);
      const checkpoint = roundTrip(paused.checkpoints.at(-1)!);
      const source = { workflow: first.workflow, input, steps: paused.steps, checkpoints: [checkpoint] };
      const before = JSON.stringify(source);
      const plan = planWorkflowFork({
        source, workflow: first.workflow, checkpointId: checkpoint.id,
        patch: [{ nodeId: "router", op: "replace", path: "/route", value: route }]
      });
      const fresh = fixture({ omegaCommand: { goto: "support" } });
      const resumed = await fresh.runner.resume(first.workflow, plan.input, {
        checkpoint: roundTrip(plan.checkpoint), previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints
      });

      expect(resumed.status).toBe("succeeded");
      expect(fresh.calls).toEqual(["billing"]);
      expect(fresh.received.get("billing")).toEqual({ invoice: 42 });
      expect(fresh.received.has("support")).toBe(false);
      expect(resumed.steps.some((step) => step.nodeId === "support")).toBe(false);
      expect(resumed.steps.find((step) => step.nodeId === "router")?.output).toEqual({ route });
      expect(plan.checkpoint.state.nodes).toEqual({ router: { route } });
      expect(plan.checkpoint.state.commandPayloads).toEqual({ router: { billing: { invoice: 42 } } });
      expect(plan.checkpoint.matchedEdgeIds).toEqual(["to-billing"]);
      expect(plan.frontier).toEqual(["billing"]);
      expect(plan.reroute).toEqual({ removedEdgeIds: [], addedEdgeIds: [] });
      expect(JSON.stringify(source)).toBe(before);
    });

  it("keeps a payload-free command's route and passes its patched update to the selected successor", async () => {
    const first = fixture({ omegaCommand: { goto: "billing", update: { route: "billing" } } });
    const input = { input: "x" };
    const paused = await new AgentWorkflowRunner({ runtime: first.runtime, breakpoints: { after: ["router"] } })
      .run(first.workflow, input);
    expect(paused.status).toBe("waiting");
    const checkpoint = roundTrip(paused.checkpoints.at(-1)!);
    const plan = planWorkflowFork({
      source: { workflow: first.workflow, input, steps: paused.steps, checkpoints: [checkpoint] },
      workflow: first.workflow, checkpointId: checkpoint.id,
      patch: [{ nodeId: "router", op: "replace", path: "/route", value: "support" }]
    });
    const fresh = fixture(invoiceCommand("support"));
    const resumed = await fresh.runner.resume(first.workflow, plan.input, { checkpoint: roundTrip(plan.checkpoint) });

    expect(resumed.status).toBe("succeeded");
    expect(fresh.calls).toEqual(["billing"]);
    expect(fresh.received.get("billing")).toEqual({ route: "support" });
    expect(plan.checkpoint.state.commandPayloads).toEqual({ router: {} });
  });

  it("preserves a non-tool command's recorded route and payload across repeated output-patch forks", async () => {
    const workflow: AgentWorkflow = {
      id: "decision-command-fork", name: "Decision command fork", entryNodeIds: ["router"], outputNodeId: "billing",
      nodes: [{ id: "router", kind: "decision" }, { id: "billing", kind: "output" }, { id: "support", kind: "output" }],
      edges: [{ id: "to-billing", source: "router", target: "billing" }, { id: "to-support", source: "router", target: "support" }]
    };
    const input = { input: invoiceCommand() };
    const paused = await new AgentWorkflowRunner({ breakpoints: { after: ["router"] } }).run(workflow, input);
    expect(paused.status).toBe("waiting");
    const checkpoint = roundTrip(paused.checkpoints.at(-1)!);
    const first = planWorkflowFork({
      source: { workflow, input, steps: paused.steps, checkpoints: [checkpoint] }, workflow, checkpointId: checkpoint.id,
      patch: [{ nodeId: "router", op: "replace", path: "/route", value: "billing" }]
    });
    const second = planWorkflowFork({
      source: { workflow, input: first.input, steps: first.previousSteps, checkpoints: first.previousCheckpoints },
      workflow, checkpointId: first.checkpoint.id,
      patch: [{ nodeId: "router", op: "replace", path: "/route", value: "support" }]
    });
    const resumed = await new AgentWorkflowRunner().resume(workflow, second.input, { checkpoint: roundTrip(second.checkpoint) });

    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.map((step) => step.nodeId)).toEqual(["router", "billing"]);
    expect(resumed.output).toEqual({ invoice: 42 });
    expect(second.checkpoint.state.nodes).toEqual({ router: { route: "support" } });
    expect(second.checkpoint.state.commandPayloads).toEqual({ router: { billing: { invoice: 42 } } });
  });

  it("still reroutes a non-command fork by the patched ordinary output", async () => {
    const first = fixture({ route: "billing" });
    const workflow: AgentWorkflow = {
      ...first.workflow,
      edges: [
        { ...first.workflow.edges[0]!, condition: { path: "output.content.route", equals: "billing" } },
        { ...first.workflow.edges[1]!, kind: "fallback" }
      ]
    };
    const input = { input: "x" };
    const paused = await new AgentWorkflowRunner({ runtime: first.runtime, breakpoints: { after: ["router"] } }).run(workflow, input);
    expect(paused.status).toBe("waiting");
    const checkpoint = roundTrip(paused.checkpoints.at(-1)!);
    const plan = planWorkflowFork({
      source: { workflow, input, steps: paused.steps, checkpoints: [checkpoint] }, workflow, checkpointId: checkpoint.id,
      patch: [{ nodeId: "router", op: "replace", path: "/content/route", value: "support" }]
    });
    const fresh = fixture(invoiceCommand());
    const resumed = await fresh.runner.resume(workflow, plan.input, { checkpoint: roundTrip(plan.checkpoint) });

    expect(resumed.status).toBe("succeeded");
    expect(fresh.calls).toEqual(["support"]);
    expect(fresh.received.get("support")).toMatchObject({ content: { route: "support" } });
    expect(plan.checkpoint.matchedEdgeIds).toEqual(["to-support"]);
    expect(plan.reroute).toEqual({ removedEdgeIds: ["to-billing"], addedEdgeIds: ["to-support"] });
    expect(plan.checkpoint.state).not.toHaveProperty("commandPayloads");
  });

  it("recognizes a top-level command from a non-tool structured node output", async () => {
    const workflow: AgentWorkflow = {
      id: "decision-command", name: "Decision command", entryNodeIds: ["router"], outputNodeId: "billing",
      nodes: [{ id: "router", kind: "decision" }, { id: "billing", kind: "output" }, { id: "support", kind: "output" }],
      edges: [{ id: "billing", source: "router", target: "billing" }, { id: "support", source: "router", target: "support" }]
    };
    const run = await new AgentWorkflowRunner().run(workflow, { input: invoiceCommand() });

    expect(run.status).toBe("succeeded");
    expect(run.steps.map((step) => step.nodeId)).toEqual(["router", "billing"]);
    expect(run.output).toEqual({ invoice: 42 });
    expect(run.checkpoints.at(-1)?.state.nodes).toMatchObject({ router: { route: "billing" } });
  });

  it("does not interpret omegaCommand inside nested application data", async () => {
    const output = { data: invoiceCommand(), route: "ordinary" };
    const { calls, runner, workflow } = fixture(output);
    const run = await runner.run(workflow, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["router", "billing", "support"]);
    expect(run.steps.find((step) => step.nodeId === "router")?.output).toMatchObject({ content: output });
    expect(run.checkpoints.at(-1)?.state).not.toHaveProperty("commandPayloads");
  });

  it("keeps non-command tool envelopes, conditional routing and checkpoint state unchanged", async () => {
    const { calls, received, runner, workflow } = fixture({ route: "billing" });
    const run = await runner.run({
      ...workflow,
      edges: [
        { ...workflow.edges[0]!, condition: { path: "output.content.route", equals: "billing" } },
        { ...workflow.edges[1]!, kind: "fallback" }
      ]
    }, { input: { request: 1 } });

    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["router", "billing"]);
    const router = run.steps[0]!;
    expect(router.output).toEqual({
      id: router.toolResult!.id, name: "route", ok: true, content: { route: "billing" }, metadata: router.toolResult!.metadata
    });
    expect(received.get("billing")).toEqual(router.output);
    expect(run.checkpoints[0]?.state).toEqual({
      input: { request: 1 },
      nodes: { router: router.output },
      steps: [{
        nodeId: "router", kind: "tool", status: "succeeded", superstep: 0,
        startedAt: router.startedAt, endedAt: router.endedAt, input: { request: 1 },
        output: router.output, toolResult: router.output
      }]
    });
  });

  it.each(malformedCommands)
    ("fails rather than falling back to ordinary routing for malformed top-level command %j", async (omegaCommand) => {
      const { calls, runner, workflow } = fixture({ omegaCommand });
      const run = await runner.run(workflow, { input: "x" });

      expect(run.status).toBe("failed");
      expect(run.output).toEqual({ error: "Invalid workflow command." });
      expect(calls).toEqual(["router"]);
    });
});
