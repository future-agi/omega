// MA14: a `workflow` or `map` step chooses how its child persists (LangGraph's checkpointer per subgraph).
// "per-invocation" (the default) is today's behaviour; "per-thread" gives the child its own thread, kept
// across parent runs that share a sessionId; "stateless" embeds no child checkpoint and refuses pauses.
import { describe, expect, it } from "vitest";
import * as core from "./index.js";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  InMemoryMemoryStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  validateAgentWorkflow,
  type AgentSpec,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type JsonObject,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

/** Echo that keeps every request, so a test can read what the agent was shown. */
class RecordingEcho extends EchoModelProvider {
  readonly requests: ModelRequest[] = [];
  override async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return super.generate(request);
  }
}

const assistant: AgentSpec = {
  id: "assistant",
  name: "Assistant",
  instructions: "Reply briefly.",
  model: "echo",
  memory: { enabled: true, scopes: ["session"], writeUserMessages: true }
} as AgentSpec;

const threadChild: AgentWorkflow = {
  id: "chat-thread",
  name: "Chat thread",
  entryNodeIds: ["in"],
  outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    { id: "reply", kind: "agent", config: { agentId: "assistant" } },
    { id: "out", kind: "output" }
  ],
  edges: [
    { id: "in-reply", source: "in", target: "reply" },
    { id: "reply-out", source: "reply", target: "out" }
  ]
};

function chatParent(kind: "workflow" | "map", config: JsonObject = {}): AgentWorkflow {
  return {
    id: "chat",
    name: "Chat",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "thread", kind, config: { workflow: threadChild as unknown as JsonObject, ...(kind === "map" ? { inputFrom: "input.items" } : { inputFrom: "input.text" }), ...config } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.thread" } }
    ],
    edges: [
      { id: "input-thread", source: "input", target: "thread" },
      { id: "thread-final", source: "thread", target: "final" }
    ]
  };
}

function chatFixture() {
  const model = new RecordingEcho();
  const memory = new InMemoryMemoryStore();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), memory });
  const runner = new AgentWorkflowRunner({ runtime, agents: [assistant] });
  return { model, memory, runner };
}

/** Everything the model was shown in one request, as text. */
function shown(request: ModelRequest): string {
  return JSON.stringify(request.messages);
}

describe("persistence: per-thread", () => {
  it("MA14-PT-1: the child's agent sees its own turn from an earlier parent run that shared the sessionId", async () => {
    const { model, memory, runner } = chatFixture();
    const workflow = chatParent("workflow", { persistence: "per-thread" });

    const first = await runner.run(workflow, { input: { text: "my name is Ada" }, sessionId: "s-1" });
    expect(first.status).toBe("succeeded");
    const second = await runner.run(workflow, { input: { text: "what is my name?" }, sessionId: "s-1" });
    expect(second.status).toBe("succeeded");
    expect(shown(model.requests.at(-1)!)).toContain("my name is Ada");

    // The child keeps its own thread: a derived session, never the caller's.
    const thread = core.derivedChildSessionId("s-1", "chat", "thread");
    expect(thread).not.toBe("s-1");
    const sessions = new Set((await memory.list()).map((record) => record.sessionId));
    expect([...sessions]).toEqual([thread]);

    // Another caller session starts a fresh child thread.
    await runner.run(workflow, { input: { text: "who am I?" }, sessionId: "s-2" });
    expect(shown(model.requests.at(-1)!)).not.toContain("my name is Ada");
  });

  it("MA14-PT-2: each map item keeps its own thread across parent runs", async () => {
    const { model, runner } = chatFixture();
    const workflow = chatParent("map", { persistence: "per-thread", maxConcurrency: 1 });

    await runner.run(workflow, { input: { items: ["remember apple", "remember banana"] }, sessionId: "s-1" });
    const second = await runner.run(workflow, { input: { items: ["what did I remember?", "what did I remember?"] }, sessionId: "s-1" });
    expect(second.status).toBe("succeeded");
    const [itemZero, itemOne] = model.requests.slice(-2).map(shown);
    expect(itemZero).toContain("apple");
    expect(itemZero).not.toContain("banana");
    expect(itemOne).toContain("banana");
    expect(itemOne).not.toContain("apple");
  });

  it("MA14-PT-3: a per-thread child with no caller sessionId fails the step with a typed error", async () => {
    const { runner } = chatFixture();
    const run = await runner.run(chatParent("workflow", { persistence: "per-thread" }), { input: { text: "hello" } });
    expect(run.status).toBe("failed");
    expect((run.output as { error: string }).error).toMatch(/per-thread.*sessionId/);
    const error = new core.WorkflowChildPersistenceError("per_thread_needs_session", "thread");
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("per_thread_needs_session");
  });
});

interface Counters {
  readonly calls: Map<string, number>;
  readonly failNext: Set<string>;
}

function toolRuntime(counters: Counters): OmegaRuntime {
  const tools = new ToolRegistry();
  for (const name of ["fetch", "charge"]) {
    tools.register(defineTool({
      name,
      description: `The ${name} tool.`,
      inputSchema: { type: "object" },
      execute(input) {
        counters.calls.set(name, (counters.calls.get(name) ?? 0) + 1);
        if (counters.failNext.has(name)) {
          counters.failNext.delete(name);
          throw new Error(`${name} is down`);
        }
        return { tool: name, input };
      }
    }));
  }
  return new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools });
}

const fetchThenCharge: AgentWorkflow = {
  id: "pay",
  name: "Pay",
  entryNodeIds: ["in"],
  outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    { id: "fetch", kind: "tool", config: { tool: "fetch", arguments: { order: "{{input.order}}" } } },
    { id: "charge", kind: "tool", config: { tool: "charge", arguments: { order: "{{input.order}}" } } },
    { id: "out", kind: "output", config: { inputFrom: "nodes.charge.content" } }
  ],
  edges: [
    { id: "in-fetch", source: "in", target: "fetch" },
    { id: "fetch-charge", source: "fetch", target: "charge" },
    { id: "charge-out", source: "charge", target: "out" }
  ]
};

function payParent(child: AgentWorkflow, config: JsonObject = {}): AgentWorkflow {
  return {
    id: "checkout",
    name: "Checkout",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "payment", kind: "workflow", config: { workflow: child as unknown as JsonObject, input: { order: "{{input.orderId}}" }, ...config } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.payment" } }
    ],
    edges: [
      { id: "input-payment", source: "input", target: "payment" },
      { id: "payment-final", source: "payment", target: "final" }
    ]
  };
}

async function failedPayment(config: JsonObject) {
  const counters: Counters = { calls: new Map(), failNext: new Set(["charge"]) };
  const saved: { workflowId: string; checkpoint: AgentWorkflowCheckpoint }[] = [];
  const runner = new AgentWorkflowRunner({
    runtime: toolRuntime(counters),
    onCheckpoint: (checkpoint, context) => { saved.push({ workflowId: context.workflowId, checkpoint }); }
  });
  const run = await runner.run(payParent(fetchThenCharge, config), { input: { orderId: "A-1" } });
  return { run, saved, counters };
}

describe("persistence: stateless", () => {
  it("MA14-SL-1: no child checkpoint is stored, neither on the step's childRuns nor through onCheckpoint", async () => {
    const control = await failedPayment({});
    expect(control.run.status).toBe("failed");
    expect(control.run.steps.find((step) => step.nodeId === "payment")!.childRuns![0]!.checkpoint).toBeDefined();
    expect(control.saved.some((entry) => entry.workflowId === "pay")).toBe(true);

    const { run, saved } = await failedPayment({ persistence: "stateless" });
    expect(run.status).toBe("failed");
    const record = run.steps.find((step) => step.nodeId === "payment")!.childRuns![0]!;
    expect(record.status).toBe("failed");
    expect(record.checkpoint).toBeUndefined();
    expect(JSON.stringify(run.checkpoints)).not.toContain("\"completedNodeIds\":[\"in\",\"fetch\"]");
    expect(saved.some((entry) => entry.workflowId === "pay")).toBe(false);
  });

  it("MA14-SL-2: a retried stateless child starts again from its entry", async () => {
    const counters: Counters = { calls: new Map(), failNext: new Set(["charge"]) };
    const runner = new AgentWorkflowRunner({ runtime: toolRuntime(counters) });
    const run = await runner.run(payParent(fetchThenCharge, { persistence: "stateless", retry: { maxAttempts: 2 } }), { input: { orderId: "B-1" } });
    expect(run.status).toBe("succeeded");
    expect(counters.calls.get("fetch")).toBe(2);
    expect(counters.calls.get("charge")).toBe(2);
  });

  it("MA14-SL-3: validation refuses a wait or approval inside a stateless child, at any depth", async () => {
    const withApproval: AgentWorkflow = {
      ...fetchThenCharge,
      id: "pay-approved",
      nodes: [...fetchThenCharge.nodes, { id: "approve", kind: "approval", config: { reason: "Approve the charge." } }],
      edges: [
        { id: "in-fetch", source: "in", target: "fetch" },
        { id: "fetch-approve", source: "fetch", target: "approve" },
        { id: "approve-charge", source: "approve", target: "charge" },
        { id: "charge-out", source: "charge", target: "out" }
      ]
    };
    const issues = validateAgentWorkflow(payParent(withApproval, { persistence: "stateless" }));
    expect(issues).toContainEqual(expect.objectContaining({
      severity: "error", code: "stateless_child_pauses", nodeId: "payment", path: "$.nodes[1].config.persistence"
    }));
    const runner = new AgentWorkflowRunner({ runtime: toolRuntime({ calls: new Map(), failNext: new Set() }) });
    await expect(runner.run(payParent(withApproval, { persistence: "stateless" }), { input: { orderId: "C-1" } })).rejects.toThrow(/stateless/);

    const withWait: AgentWorkflow = {
      ...fetchThenCharge,
      id: "pay-waits",
      nodes: [{ id: "in", kind: "input" }, { id: "hold", kind: "wait", config: { reason: "Wait for the bank." } }, { id: "out", kind: "output" }],
      edges: [{ id: "in-hold", source: "in", target: "hold" }, { id: "hold-out", source: "hold", target: "out" }]
    };
    const deep = payParent(payParent(withWait), { persistence: "stateless" });
    expect(validateAgentWorkflow(deep)).toContainEqual(expect.objectContaining({ code: "stateless_child_pauses", nodeId: "payment" }));
    // The same child is fine when it may pause.
    expect(validateAgentWorkflow(payParent(withApproval)).filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("MA14-SL-4: validation refuses an unknown persistence value", () => {
    expect(validateAgentWorkflow(payParent(fetchThenCharge, { persistence: "forever" }))).toContainEqual(expect.objectContaining({
      severity: "error", code: "child_persistence_invalid", nodeId: "payment", path: "$.nodes[1].config.persistence"
    }));
  });
});

describe("persistence: per-invocation (default)", () => {
  it("MA14-PI-1: an explicit per-invocation step runs as the default does: the caller's session, a resumable checkpoint", async () => {
    const { memory, runner } = chatFixture();
    await runner.run(chatParent("workflow", { persistence: "per-invocation" }), { input: { text: "hi" }, sessionId: "s-1" });
    expect(new Set((await memory.list()).map((record) => record.sessionId))).toEqual(new Set(["s-1"]));
    const explicit = await failedPayment({ persistence: "per-invocation" });
    expect(explicit.run.steps.find((step) => step.nodeId === "payment")!.childRuns![0]!.checkpoint).toBeDefined();
    expect(validateAgentWorkflow(payParent(fetchThenCharge, { persistence: "per-invocation" })).filter((issue) => issue.severity === "error")).toEqual([]);
  });
});

describe("persistence: review follow-ups", () => {
  it("MA14-R-1: a stateless child that pauses at a handoff approval fails the step once, without a retry", async () => {
    const model = new RecordingEcho();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
    const a = { id: "a", name: "A", instructions: "Hand off.", model: "echo", handoffPolicies: [{ toAgentId: "b", requireApproval: true }] } as unknown as AgentSpec;
    const b = { id: "b", name: "B", instructions: "Finish.", model: "echo" } as AgentSpec;
    const child: AgentWorkflow = {
      id: "relay",
      name: "Relay",
      entryNodeIds: ["in"],
      outputNodeId: "out",
      nodes: [
        { id: "in", kind: "input" },
        { id: "first", kind: "agent", config: { agentId: "a" } },
        { id: "second", kind: "agent", config: { agentId: "b" } },
        { id: "out", kind: "output" }
      ],
      edges: [
        { id: "in-first", source: "in", target: "first" },
        { id: "first-second", source: "first", target: "second" },
        { id: "second-out", source: "second", target: "out" }
      ]
    };
    const parent = payParent(child, { persistence: "stateless", retry: { maxAttempts: 3 } });
    expect(validateAgentWorkflow(parent).filter((issue) => issue.severity === "error")).toEqual([]);
    const run = await new AgentWorkflowRunner({ runtime, agents: [a, b] }).run(parent, { input: { orderId: "D-1" } });
    expect(run.status).toBe("failed");
    expect((run.output as { error: string }).error).toMatch(/stateless.*cannot pause/);
    expect(model.requests).toHaveLength(1);
  });

  it("MA14-R-2: a persistence issue inside a nested child keeps its code", () => {
    const withWait: AgentWorkflow = {
      ...fetchThenCharge,
      id: "pay-waits",
      nodes: [{ id: "in", kind: "input" }, { id: "hold", kind: "wait", config: { reason: "Wait." } }, { id: "out", kind: "output" }],
      edges: [{ id: "in-hold", source: "in", target: "hold" }, { id: "hold-out", source: "hold", target: "out" }]
    };
    const nested = payParent(payParent(withWait, { persistence: "stateless" }));
    expect(validateAgentWorkflow(nested)).toContainEqual(expect.objectContaining({
      code: "stateless_child_pauses", nodeId: "payment", path: "$.nodes[1].config.workflow.nodes[1].config.persistence"
    }));
  });
});
