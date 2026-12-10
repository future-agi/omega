// A tool Command inside an agent step can carry `send` (fan-out, as a step's `omegaCommand.send` does) and
// `graph: "PARENT"` (route the enclosing workflow step, as a child step's `omegaCommand` does). The agent never runs a
// model here: the runtime's run is replaced by a deterministic result that carries the tool results.
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { defineTool } from "./tools.js";
import type { AgentSpec, JsonObject, JsonValue, RunOutput, ToolResult } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint } from "./workflow.js";

const channels = { route: { reducer: "last" as const }, count: { reducer: "sum" as const, default: 0 } };
const undeclaredSend = "Workflow command send must name a declared successor.";
const undeclaredGoto = "Workflow command goto must name a declared successor.";

function toolResult(content: JsonValue, ok = true): ToolResult {
  return { id: "call_1", name: "route", ok, content };
}
function command(body: JsonObject): ToolResult {
  return toolResult({ command: body });
}

/** A runtime whose `router` agent returns the given tool results; every other agent returns plain text. */
function fixture(results: readonly ToolResult[]) {
  const runtime = new OmegaRuntime();
  // The mocked run reports results of a local `route` tool, which declares that it returns a Command.
  runtime.tools.register(defineTool({ name: "route", description: "Route the step.", inputSchema: { type: "object" }, returnsCommand: true, execute: () => ({}) }));
  const ran: string[] = [];
  vi.spyOn(runtime, "run").mockImplementation(async (spec: AgentSpec) => {
    ran.push(spec.id);
    return {
      id: `run-${spec.id}-${ran.length}`, agentId: spec.id, sessionId: "fixture-session", traceId: `trace-${spec.id}`,
      content: `${spec.id} answered`, messages: [], toolResults: spec.id === "router" ? [...results] : [],
      learningItems: [], memoriesWritten: []
    } as RunOutput;
  });
  const agents: AgentSpec[] = ["router"].map((id) => ({ id, name: id, instructions: "Answer.", model: "fixture", tools: [], memory: false }));
  return { ran, runner: new AgentWorkflowRunner({ runtime, agents }), runtime, agents };
}

/** router (agent) -> worker and other (decisions, which echo their input) -> join. */
const fanOut: AgentWorkflow = {
  id: "fan-out", name: "Fan out", entryNodeIds: ["router"], outputNodeId: "join", state: { channels },
  nodes: [
    { id: "router", kind: "agent", config: { agentId: "router" } },
    { id: "worker", kind: "decision" },
    { id: "other", kind: "decision" },
    { id: "archive", kind: "decision" },
    { id: "join", kind: "output" }
  ],
  edges: [
    { id: "router-worker", source: "router", target: "worker" },
    { id: "router-other", source: "router", target: "other" },
    { id: "worker-join", source: "worker", target: "join" },
    { id: "other-join", source: "other", target: "join" }
  ]
};

/** The child holds the router agent; the parent's `sub` step declares billing and support as successors, not archive. */
const child: AgentWorkflow = {
  id: "triage", name: "Triage", entryNodeIds: ["router"], outputNodeId: "after", state: { channels },
  nodes: [
    { id: "router", kind: "agent", config: { agentId: "router" } },
    { id: "after", kind: "decision" }
  ],
  edges: [{ id: "router-after", source: "router", target: "after" }]
};
function parent(subConfig: JsonObject = {}): AgentWorkflow {
  return {
    id: "desk", name: "Desk", entryNodeIds: ["sub"], state: { channels },
    nodes: [
      { id: "sub", kind: "workflow", config: { workflow: child as unknown as JsonValue, ...subConfig } },
      { id: "billing", kind: "decision" },
      { id: "support", kind: "decision" },
      { id: "archive", kind: "decision" }
    ],
    edges: [
      { id: "to-billing", source: "sub", target: "billing" },
      { id: "to-support", source: "sub", target: "support" }
    ]
  };
}

/** A typed command error in the child fails the child, and the enclosing step reports its message and kind. */
const subError = (run: { steps: readonly { nodeId: string; error?: string }[] }) => run.steps.find((step) => step.nodeId === "sub")?.error;

const workerSteps = (steps: readonly { kind: string; nodeId: string }[]) => steps.filter((step) => step.kind === "decision");

describe("a tool Command with send inside a workflow agent step", () => {
  it("runs the target once per item in the next superstep with each item's input", async () => {
    const inputs: JsonValue[] = [{ item: "first" }, null, [1, 2], "{{input}}"];
    const { ran, runner } = fixture([command({ send: inputs.map((input) => ({ node: "worker", input })) })]);
    const run = await runner.run(fanOut, { input: "not the Send input" });

    expect(run.status).toBe("succeeded");
    expect(ran).toEqual(["router"]);
    const workers = workerSteps(run.steps) as typeof run.steps;
    expect(workers.map((step) => step.input)).toEqual(inputs);
    expect(workers.map((step) => step.output)).toEqual(inputs);
    expect(workers.every((step) => step.superstep === 1)).toBe(true);
    expect(workers.every((step) => step.nodeId.startsWith("send:"))).toBe(true);
    // The ordinary edges did not run: a send is an explicit route.
    expect(run.steps.some((step) => step.nodeId === "other")).toBe(false);
    expect(run.output).toEqual({ inputs });
  });

  it("reduces the instances' outputs at the join in item order, as a non-agent step's send does", async () => {
    const items = [{ items: ["a"], count: 1 }, { items: ["b"], count: 2 }, { items: ["c"], count: 3 }];
    const { runner } = fixture([command({ send: items.map((input) => ({ node: "worker", input })) })]);
    const graph: AgentWorkflow = { ...fanOut, nodes: fanOut.nodes.map((node) => node.id === "join" ? { ...node, reduce: { items: "append", count: "sum" } } : node) };
    const run = await runner.run(graph, { input: null });
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual({ items: ["a", "b", "c"], count: 6 });
  });

  it("joins the sends of several tool calls in call order, and combines with goto and update", async () => {
    const { ran, runner } = fixture([
      command({ send: [{ node: "worker", input: { n: 1 } }], update: { count: 1 } }),
      command({ send: [{ node: "other", input: { n: 2 } }, { node: "worker", input: { n: 3 } }], goto: "other", update: { route: "mixed", count: 2 } })
    ]);
    const run = await runner.run(fanOut, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(ran).toEqual(["router"]);
    // Updates of one step merge shallowly with the later one winning, as for goto and update alone.
    expect(run.state).toEqual({ route: "mixed", count: 2 });
    const instances = run.steps.filter((step) => step.nodeId.startsWith("send:"));
    expect(instances.map((step) => step.input)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    // goto "other" ran the declared edge once more, with the step's own payload.
    expect(run.steps.filter((step) => step.nodeId === "other")).toHaveLength(1);
  });

  it("an empty send list routes nothing", async () => {
    const { runner } = fixture([command({ send: [] })]);
    const run = await runner.run(fanOut, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.steps.map((step) => step.nodeId)).toEqual(["router"]);
  });

  it("keeps the instances across a serialized checkpoint without running the agent again", async () => {
    const { ran, runner, runtime, agents } = fixture([command({ send: [{ node: "worker", input: { n: 1 } }, { node: "worker", input: { n: 2 } }] })]);
    const first = await runner.run(fanOut, { input: "x" });
    expect(first.status).toBe("succeeded");
    const checkpoint = JSON.parse(JSON.stringify(first.checkpoints[0])) as AgentWorkflowCheckpoint;
    const resumed = await new AgentWorkflowRunner({ runtime, agents }).resume(fanOut, { input: "x" }, { checkpoint });
    expect(resumed.status).toBe("succeeded");
    expect(workerSteps(resumed.steps).map((step) => (step as { input?: JsonValue }).input)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(ran).toEqual(["router"]);
  });

  it("refuses a target that is not a declared successor with the non-agent path's text, and does not run the agent again", async () => {
    const { ran, runner } = fixture([command({ send: [{ node: "archive", input: { n: 1 } }] })]);
    const run = await runner.run({ ...fanOut, nodes: fanOut.nodes.map((node) => node.id === "router" ? { ...node, config: { ...node.config, retry: { maxAttempts: 3, backoffMs: 0 } } } : node) }, { input: "x" });
    expect(run.status).toBe("failed");
    expect(run.steps.find((step) => step.nodeId === "router")?.error).toBe(undeclaredSend);
    expect(ran).toEqual(["router"]);
  });

  it("refuses a malformed send with the generic command error", async () => {
    for (const send of ["worker", [{ node: "worker" }], [{ input: 1 }], [5]] as JsonValue[]) {
      const { ran, runner } = fixture([command({ send })]);
      const run = await runner.run(fanOut, { input: "x" });
      expect(run.status, JSON.stringify(send)).toBe("failed");
      expect(run.steps.find((step) => step.nodeId === "router")?.error, JSON.stringify(send)).toBe("Invalid workflow command.");
      expect(ran).toEqual(["router"]);
    }
  });

  it("a failed tool result with a send routes nothing", async () => {
    const { runner } = fixture([toolResult({ command: { send: [{ node: "worker", input: 1 }] } }, false)]);
    const run = await runner.run(fanOut, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.steps.some((step) => step.nodeId.startsWith("send:"))).toBe(false);
    expect(run.steps.some((step) => step.nodeId === "worker")).toBe(true);
  });
});

describe("a tool Command with graph PARENT inside a child workflow's agent step", () => {
  it("ends the child, routes the parent to the declared successor and reduces the tool's update into the parent's state", async () => {
    const { ran, runner } = fixture([command({ graph: "PARENT", goto: "billing", update: { route: "billing", count: 1 } })]);
    const run = await runner.run(parent(), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(ran).toEqual(["router"]);
    expect(run.state).toEqual({ route: "billing", count: 1 });
    expect(run.steps.map((step) => step.nodeId)).toEqual(["sub", "billing"]);
    expect(run.steps[0]?.childRuns?.[0]?.status).toBe("succeeded");
    expect(run.steps[0]?.childRuns?.[0]?.steps.map((step) => step.nodeId)).toEqual(["router"]);
  });

  it("routes several declared parent successors from a goto list", async () => {
    const { runner } = fixture([command({ graph: "PARENT", goto: ["billing", "support"], update: { count: 2 } })]);
    const run = await runner.run(parent(), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.steps.map((step) => step.nodeId).sort()).toEqual(["billing", "sub", "support"]);
    expect(run.state).toEqual({ count: 2 });
  });

  it("does not write the tool's update into the child's own channels", async () => {
    const { runner } = fixture([command({ graph: "PARENT", goto: "billing", update: { route: "billing" } })]);
    const run = await runner.run(parent(), { input: "x" });
    const childCheckpoint = run.steps[0]?.childRuns?.[0]?.checkpoints?.at(-1);
    // The child's own state, read from its last checkpoint: the checkpoint must exist for the check to mean anything.
    expect(childCheckpoint).toBeDefined();
    expect((childCheckpoint?.state as JsonObject).state).toEqual({ count: 0 });
  });

  it("fails without a retry when the goto is not a declared successor of the parent's workflow step", async () => {
    const { ran, runner } = fixture([command({ graph: "PARENT", goto: "archive" })]);
    const run = await runner.run(parent({ retry: { maxAttempts: 3, backoffMs: 0 } }), { input: "x" });
    expect(run.status).toBe("failed");
    expect(run.steps.find((step) => step.nodeId === "sub")?.error).toBe(undeclaredGoto);
    expect(ran).toEqual(["router"]);
  });

  it("fails without a retry when the update names an undeclared parent channel", async () => {
    const { ran, runner } = fixture([command({ graph: "PARENT", goto: "billing", update: { unknown: 1 } })]);
    const run = await runner.run(parent({ retry: { maxAttempts: 3, backoffMs: 0 } }), { input: "x" });
    expect(run.status).toBe("failed");
    expect(run.steps.find((step) => step.nodeId === "sub")?.metadata).toMatchObject({ failure: "state_channel_undeclared" });
    expect(ran).toEqual(["router"]);
  });

  it("refuses PARENT with a send, a graph other than PARENT, a missing goto and a top-level agent step", async () => {
    const cases: Array<[string, JsonObject, string, boolean]> = [
      ["send", { graph: "PARENT", goto: "billing", send: [{ node: "after", input: 1 }] }, "Workflow command graph PARENT cannot send.", true],
      ["other graph", { graph: "ROOT", goto: "billing" }, "Workflow command graph must be \"PARENT\".", true],
      ["no goto", { graph: "PARENT", update: { count: 1 } }, "Invalid workflow command.", true],
      ["top level", { graph: "PARENT", goto: "worker" }, "Workflow command graph PARENT needs an enclosing workflow step.", false]
    ];
    for (const [name, body, message, nested] of cases) {
      const { ran, runner } = fixture([command(body)]);
      const run = await runner.run(nested ? parent({ retry: { maxAttempts: 3, backoffMs: 0 } }) : fanOut, { input: "x" });
      expect(run.status, name).toBe("failed");
      if (nested) {
        expect(subError(run), name).toBe(message);
        expect(run.steps.find((step) => step.nodeId === "sub")?.metadata, name).toMatchObject({ failure: "parent_command_invalid" });
      } else {
        expect(run.steps.find((step) => step.nodeId === "router")?.error, name).toBe(message);
      }
      expect(ran, name).toEqual(["router"]);
    }
  });

  it("refuses a PARENT command mixed with a local command from another tool call", async () => {
    const { ran, runner } = fixture([
      command({ update: { count: 1 } }),
      command({ graph: "PARENT", goto: "billing" })
    ]);
    const run = await runner.run(parent({ retry: { maxAttempts: 3, backoffMs: 0 } }), { input: "x" });
    expect(run.status).toBe("failed");
    expect(subError(run)).toBe("Workflow tool command cannot mix graph PARENT with a local command.");
    expect(ran).toEqual(["router"]);
  });
});

describe("a tool Command with only goto and update", () => {
  it("behaves as before: no send and no graph in the step's command", async () => {
    const { ran, runner } = fixture([command({ goto: "worker", update: { route: "worker", count: 2 } })]);
    const run = await runner.run(fanOut, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(ran).toEqual(["router"]);
    expect(run.state).toEqual({ route: "worker", count: 2 });
    expect(run.steps.map((step) => step.nodeId)).toEqual(["router", "worker", "join"]);
    const output = run.steps[0]?.output as { omegaCommand: JsonObject };
    expect(Object.keys(output.omegaCommand).sort()).toEqual(["goto", "toolUpdate", "update"]);
  });
});
