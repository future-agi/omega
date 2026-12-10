import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  InMemoryTraceSink,
  InMemoryWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  continueWorkflowRunRecord,
  defineTool,
  validateAgentWorkflow,
  workflowApprovalQueue,
  workflowRunBreakpointPause,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough,
  workflowRunRecord,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type WorkflowRunRecord
} from "./index.js";

interface Counters {
  readonly calls: Map<string, number>;
  failNext: Set<string>;
}

function countingRuntime(counters: Counters, trace = new InMemoryTraceSink()): OmegaRuntime {
  const registry = new ToolRegistry();
  for (const name of ["fetch", "charge", "notify"]) {
    registry.register(
      defineTool({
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
      })
    );
  }
  return new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools: registry, trace });
}

function counters(): Counters {
  return { calls: new Map(), failNext: new Set() };
}

// The child: fetch, then an approval, then charge. Its output node returns the charge result.
const childWithApproval: AgentWorkflow = {
  id: "charge-order",
  name: "Charge an order",
  entryNodeIds: ["in"],
  outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    { id: "fetch", kind: "tool", config: { tool: "fetch", arguments: { order: "{{input.order}}" } } },
    { id: "approve", kind: "approval", config: { reason: "A person approves the charge." } },
    { id: "charge", kind: "tool", config: { tool: "charge", arguments: { order: "{{input.order}}" } } },
    { id: "out", kind: "output", config: { input: { charged: "{{nodes.charge.content.input.order}}" } } }
  ],
  edges: [
    { id: "in-fetch", source: "in", target: "fetch" },
    { id: "fetch-approve", source: "fetch", target: "approve" },
    { id: "approve-charge", source: "approve", target: "charge" },
    { id: "charge-out", source: "charge", target: "out" }
  ]
};

function parentOf(child: AgentWorkflow, config: JsonObject = {}): AgentWorkflow {
  return {
    id: "checkout",
    name: "Checkout",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "payment", kind: "workflow", config: { workflow: child as unknown as JsonObject, input: { order: "{{input.orderId}}" }, ...config } },
      { id: "notify", kind: "tool", config: { tool: "notify", arguments: { result: "{{nodes.payment}}" } } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.payment" } }
    ],
    edges: [
      { id: "input-payment", source: "input", target: "payment" },
      { id: "payment-notify", source: "payment", target: "notify" },
      { id: "notify-final", source: "notify", target: "final" }
    ]
  };
}

const childNoWait: AgentWorkflow = {
  id: "lookup",
  name: "Lookup",
  entryNodeIds: ["in"],
  outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    { id: "fetch", kind: "tool", config: { tool: "fetch", arguments: { order: "{{input.order}}" } } },
    { id: "out", kind: "output", config: { inputFrom: "nodes.fetch.content" } }
  ],
  edges: [
    { id: "in-fetch", source: "in", target: "fetch" },
    { id: "fetch-out", source: "fetch", target: "out" }
  ]
};

describe("a workflow step runs another workflow", () => {
  it("maps the parent's state into the child's input and the child's output back into the parent", async () => {
    const count = counters();
    const runner = new AgentWorkflowRunner({ runtime: countingRuntime(count) });
    const run = await runner.run(parentOf(childNoWait), { input: { orderId: "A-1" } });

    expect(run.status).toBe("succeeded");
    expect(run.output).toMatchObject({ tool: "fetch", input: { order: "A-1" } });
    const step = run.steps.find((item) => item.nodeId === "payment")!;
    expect(step.kind).toBe("workflow");
    expect(step.input).toEqual({ order: "A-1" });
    expect(step.childRuns).toHaveLength(1);
    expect(step.childRuns![0]).toMatchObject({ workflowId: "lookup", status: "succeeded" });
    expect(step.runtimeRunId).toBeUndefined();
  });

  it("outputFrom picks the parent step's output from the child's final state", async () => {
    const runner = new AgentWorkflowRunner({ runtime: countingRuntime(counters()) });
    const run = await runner.run(parentOf(childNoWait, { outputFrom: "nodes.fetch.content.input.order" }), { input: { orderId: "A-2" } });
    expect(run.status).toBe("succeeded");
    expect(run.output).toBe("A-2");
  });

  it("records the nesting in the trace: the child's start names its parent, the parent's step names the child", async () => {
    const trace = new InMemoryTraceSink();
    const runner = new AgentWorkflowRunner({ runtime: countingRuntime(counters(), trace) });
    const run = await runner.run(parentOf(childNoWait), { input: { orderId: "A-3" } });
    const childRun = run.steps.find((item) => item.nodeId === "payment")!.childRuns![0]!;

    const childStarted = trace.events.find((event) => event.kind === "workflow.started" && event.runId === childRun.runId)!;
    expect(childStarted.traceId).toBe(childRun.traceId);
    expect(childStarted.data).toMatchObject({
      workflowId: "lookup",
      parentWorkflowId: "checkout",
      parentWorkflowRunId: run.id,
      parentTraceId: run.traceId,
      parentNodeId: "payment"
    });
    const parentFinished = trace.events.find((event) => event.kind === "workflow.step.finished" && event.runId === run.id && event.data.nodeId === "payment")!;
    expect(parentFinished.data.childRuns).toEqual([
      { workflowId: "lookup", runId: childRun.runId, traceId: childRun.traceId, status: "succeeded" }
    ]);
  });

  it("with subgraphs: false, does not send the child's events to the parent's onEvent", async () => {
    const events: AgentWorkflowStreamEvent[] = [];
    const count = counters();
    const trace = new InMemoryTraceSink();
    const runner = new AgentWorkflowRunner({ runtime: countingRuntime(count, trace), subgraphs: false, onEvent: (event) => { events.push(event); } });
    const run = await runner.run(parentOf(childNoWait), { input: { orderId: "A-4" } });
    expect(run.status).toBe("succeeded");
    // The child really ran, and recorded its own step events, in its own trace.
    const childRuns = run.steps.find((item) => item.nodeId === "payment")!.childRuns;
    expect(childRuns).toEqual([expect.objectContaining({ workflowId: "lookup", status: "succeeded" })]);
    expect(count.calls.get("fetch")).toBe(1);
    const childRunId = childRuns![0]!.runId;
    expect(trace.events.some((event) => event.runId === childRunId && event.kind === "workflow.step.finished" && event.data.nodeId === "fetch")).toBe(true);
    // None of them reached the parent's handler.
    expect(new Set(events.map((event) => event.workflowRunId))).toEqual(new Set([run.id]));
  });
});

describe("a wait or approval inside a child workflow", () => {
  it("parks the parent; the approval queue lists it under a scoped id; resuming the parent from only its checkpoint resumes the child", async () => {
    const count = counters();
    const runner = new AgentWorkflowRunner({ runtime: countingRuntime(count) });
    const workflow = parentOf(childWithApproval);
    const parked = await runner.run(workflow, { input: { orderId: "A-5" } });

    expect(parked.status).toBe("waiting");
    const waiting = (parked.output as { waiting: JsonObject }).waiting;
    expect(waiting).toMatchObject({ kind: "approval", nodeId: "payment", approvalId: "payment/approve", path: ["payment", "approve"] });
    expect(count.calls.get("fetch")).toBe(1);

    const record = workflowRunRecord({ workflow, input: { input: { orderId: "A-5" } }, run: parked });
    const queue = workflowApprovalQueue([record]);
    expect(queue.map((request) => [request.nodeId, request.approvalId])).toEqual([["payment", "payment/approve"]]);

    const resumed = await runner.resume(
      workflow,
      { input: { orderId: "A-5" }, metadata: { workflowApprovals: { [queue[0]!.approvalId]: true } } },
      { checkpoint: parked.checkpoints.at(-1)! }
    );
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ charged: "A-5" });
    expect(count.calls.get("fetch")).toBe(1);
    expect(count.calls.get("charge")).toBe(1);
    expect(count.calls.get("notify")).toBe(1);
  });

  it("resumes the child from a stored record with previousSteps, and continues the record in place", async () => {
    const count = counters();
    const runner = new AgentWorkflowRunner({ runtime: countingRuntime(count) });
    const workflow = parentOf(childWithApproval);
    const store = new InMemoryWorkflowRunStore();
    const input = { input: { orderId: "A-6" } };
    const parked = await runner.run(workflow, input);
    await store.save({ workflow, input, run: parked });

    // A JSON round trip, as a file store would do.
    const stored = JSON.parse(JSON.stringify(await store.get(parked.id))) as WorkflowRunRecord;
    const checkpoint = workflowRunCheckpoint(stored, "latest");
    const answer = { ...stored.input, metadata: { workflowApprovals: { "payment/approve": { approved: true, reason: "ok" } } } };
    const resumed = await runner.resume(stored.workflow, answer, {
      checkpoint,
      previousSteps: stored.run.steps.filter((step) => step.superstep <= checkpoint.superstep),
      previousCheckpoints: workflowRunCheckpointsThrough(stored, checkpoint)
    });
    await store.save(continueWorkflowRunRecord({ record: stored, workflow: stored.workflow, input: answer, run: resumed, checkpointId: checkpoint.id, source: "test" }));

    expect(resumed.status).toBe("succeeded");
    expect(count.calls.get("fetch")).toBe(1);
    expect(count.calls.get("charge")).toBe(1);
    expect(workflowApprovalQueue(await store.list())).toEqual([]);
  });

  it("an unscoped decision in the parent's metadata does not answer the child's approval", async () => {
    const runner = new AgentWorkflowRunner({ runtime: countingRuntime(counters()) });
    const workflow = parentOf(childWithApproval);
    const parked = await runner.run(workflow, { input: { orderId: "A-7" } });
    const again = await runner.resume(
      workflow,
      { input: { orderId: "A-7" }, metadata: { workflowApprovals: { approve: true } } },
      { checkpoint: parked.checkpoints.at(-1)! }
    );
    expect(again.status).toBe("waiting");
    expect((again.output as { waiting: JsonObject }).waiting.approvalId).toBe("payment/approve");
  });

  it("a wait inside the child reports a scoped resumeKey and resumes with the value", async () => {
    const count = counters();
    const runner = new AgentWorkflowRunner({ runtime: countingRuntime(count) });
    const child: AgentWorkflow = {
      id: "ask",
      name: "Ask",
      entryNodeIds: ["in"],
      outputNodeId: "out",
      nodes: [
        { id: "in", kind: "input" },
        { id: "fetch", kind: "tool", config: { tool: "fetch", arguments: { order: "{{input.order}}" } } },
        { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } },
        { id: "out", kind: "output", config: { inputFrom: "nodes.reply.value" } }
      ],
      edges: [
        { id: "a", source: "in", target: "fetch" },
        { id: "b", source: "fetch", target: "reply" },
        { id: "c", source: "reply", target: "out" }
      ]
    };
    const workflow = parentOf(child);
    const parked = await runner.run(workflow, { input: { orderId: "A-8" } });
    const waiting = (parked.output as { waiting: JsonObject }).waiting;
    expect(waiting).toMatchObject({ kind: "wait", nodeId: "payment", resumeKey: "payment/customer-reply", path: ["payment", "reply"] });

    const resumed = await runner.resume(
      workflow,
      { input: { orderId: "A-8" }, metadata: { workflowResumes: { "payment/customer-reply": "Order A-8, please." } } },
      { checkpoint: parked.checkpoints.at(-1)! }
    );
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toBe("Order A-8, please.");
    expect(count.calls.get("fetch")).toBe(1);
  });

  it("nests two levels deep: the id carries both scopes", async () => {
    const count = counters();
    const runner = new AgentWorkflowRunner({ runtime: countingRuntime(count) });
    const middle: AgentWorkflow = {
      id: "middle",
      name: "Middle",
      entryNodeIds: ["in"],
      outputNodeId: "out",
      nodes: [
        { id: "in", kind: "input" },
        { id: "inner", kind: "workflow", config: { workflow: childWithApproval as unknown as JsonObject } },
        { id: "out", kind: "output", config: { inputFrom: "nodes.inner" } }
      ],
      edges: [
        { id: "a", source: "in", target: "inner" },
        { id: "b", source: "inner", target: "out" }
      ]
    };
    const workflow = parentOf(middle);
    const parked = await runner.run(workflow, { input: { orderId: "A-9" } });
    const waiting = (parked.output as { waiting: JsonObject }).waiting;
    expect(waiting).toMatchObject({ nodeId: "payment", approvalId: "payment/inner/approve", path: ["payment", "inner", "approve"] });
    const record = workflowRunRecord({ workflow, input: { input: { orderId: "A-9" } }, run: parked });
    expect(workflowApprovalQueue([record]).map((request) => request.approvalId)).toEqual(["payment/inner/approve"]);

    const resumed = await runner.resume(
      workflow,
      { input: { orderId: "A-9" }, metadata: { workflowApprovals: { "payment/inner/approve": true } } },
      { checkpoint: parked.checkpoints.at(-1)! }
    );
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ charged: "A-9" });
    expect(count.calls.get("fetch")).toBe(1);
  });
});

describe("a parent barrier interrupted inside a child", () => {
  const input = { input: "order" };
  const points = ["first:in", "first:fetch"];

  function fixture(withDecisions = false) {
    const count = counters();
    const runtime = countingRuntime(count);
    runtime.tools.register(defineTool({ returnsCommand: true,
      name: "append", description: "Append a contribution.", inputSchema: { type: "object" },
      execute() {
        count.calls.set("append", (count.calls.get("append") ?? 0) + 1);
        return { omegaCommand: { update: { order: ["second"] } } };
      }
    }));
    const workflow: AgentWorkflow = {
      id: "ordered", name: "Ordered", state: { channels: { order: { reducer: "append", default: [] } } },
      nodes: [
        { id: "first", kind: "workflow", config: { workflow: childNoWait as unknown as JsonObject,
          input: { order: "A", contribution: { omegaCommand: { update: { order: ["first"] } } } }, outputFrom: "input.contribution" } },
        { id: "second", kind: "tool", config: { tool: "append", arguments: {} } },
        ...(withDecisions ? [{ id: "approve", kind: "approval" as const }, { id: "reply", kind: "wait" as const }] : []),
        { id: "end", kind: "output", config: { inputFrom: "state.order" } }
      ],
      edges: [{ id: "second-end", source: "second", target: "end" }], outputNodeId: "end"
    };
    return { runtime, workflow, count };
  }

  it("commits siblings in declaration order across child stops, an approval and a reply", async () => {
    const { runtime, workflow, count } = fixture(true);
    const events: AgentWorkflowStreamEvent[] = [];
    const runner = new AgentWorkflowRunner({ runtime, breakpoints: { before: points }, onEvent(event) { events.push(event); } });
    const first = await runner.run(workflow, input);
    expect(first.output).toMatchObject({ waiting: [{ kind: "breakpoint" }, { approvalId: "approve" }, { resumeKey: "reply" }] });
    expect(first.state?.order).toEqual([]);
    const second = await runner.resume(workflow, { ...input, metadata: { workflowApprovals: { approve: true } } },
      { checkpoint: first.checkpoints.at(-1)! });
    expect(second.output).toMatchObject({ waiting: [{ before: ["first:fetch"] }, { resumeKey: "reply" }] });
    expect(second.state?.order).toEqual([]);
    const third = await runner.resume(workflow, input, { checkpoint: second.checkpoints.at(-1)! });
    expect(third.output).toMatchObject({ waiting: { resumeKey: "reply" } });
    expect(third.state?.order).toEqual(["first", "second"]);
    const done = await runner.resume(workflow, { ...input, metadata: { workflowResumes: { reply: "yes" } } },
      { checkpoint: third.checkpoints.at(-1)! });
    expect(done).toMatchObject({ status: "succeeded", output: ["first", "second"] });
    expect(events.filter(event => event.kind === "workflow.step.finished" && event.nodeId === "approve")).toHaveLength(1);
    expect(Object.fromEntries(count.calls)).toEqual({ append: 1, fetch: 1 });
  });

  it("reports retained parent after points only when their effects commit", async () => {
    const { runtime, workflow } = fixture();
    const runner = new AgentWorkflowRunner({ runtime, breakpoints: { before: points, after: ["second"] } });
    const first = await runner.run(workflow, input);
    expect(workflowRunBreakpointPause(first)).toMatchObject({ before: ["first:in"], after: [] });
    const second = await runner.resume(workflow, input, { checkpoint: first.checkpoints.at(-1)! });
    expect(workflowRunBreakpointPause(second)).toMatchObject({ before: ["first:fetch"], after: [] });
    const committed = await runner.resume(workflow, input, { checkpoint: second.checkpoints.at(-1)! });
    expect(workflowRunBreakpointPause(committed)).toMatchObject({ before: [], after: ["second"], nextNodeIds: ["end"] });
    expect(committed.state?.order).toEqual(["first", "second"]);
    expect((await runner.resume(workflow, input, { checkpoint: committed.checkpoints.at(-1)! })).status).toBe("succeeded");
  });

  it("preserves full settled results throughout live child continuation", async () => {
    const { runtime, workflow } = fixture();
    const media = [{ type: "text" as const, text: "receipt" }];
    const runner = new AgentWorkflowRunner({ runtime, breakpoints: { before: points }, stepHooks: {
      beforeToolNode(ctx) {
        if (ctx.node.id === "second") return { result: { id: "receipt", name: "append", ok: true, content: "saved", media } };
      }
    } });
    let run = await runner.run(workflow, input);
    const settled = run.steps.find(step => step.nodeId === "second")!;
    expect(settled.toolResult?.media).toEqual(media);
    for (const expectedStatus of ["waiting", "succeeded"]) {
      run = await runner.resume(workflow, input, { checkpoint: run.checkpoints.at(-1)!, previousSteps: [...run.steps].reverse() });
      expect(run.status).toBe(expectedStatus);
      expect(run.steps.slice(0, 2).map(step => step.nodeId)).toEqual(["first", "second"]);
      expect(run.steps[1]).toEqual(settled);
    }
  });
});

describe("a child workflow that fails", () => {
  it("fails the parent step, and resuming the parent from its failed checkpoint re-runs only the child's failed step", async () => {
    const count = counters();
    count.failNext.add("charge");
    const runner = new AgentWorkflowRunner({ runtime: countingRuntime(count) });
    const child: AgentWorkflow = {
      ...childWithApproval,
      nodes: childWithApproval.nodes.map((node) => (node.id === "approve" ? { ...node, config: { required: false } } : node))
    };
    const workflow = parentOf(child);
    const failed = await runner.run(workflow, { input: { orderId: "B-1" } });

    expect(failed.status).toBe("failed");
    expect((failed.output as { error: string }).error).toMatch(/payment.*charge is down/);
    const step = failed.steps.find((item) => item.nodeId === "payment")!;
    expect(step.status).toBe("failed");
    expect(step.childRuns![0]).toMatchObject({ workflowId: "charge-order", status: "failed" });
    expect(step.childRuns![0]!.checkpoint?.phase).toBe("failed");
    expect(count.calls.get("fetch")).toBe(1);
    expect(count.calls.get("charge")).toBe(1);

    const resumed = await runner.resume(workflow, { input: { orderId: "B-1" } }, { checkpoint: failed.checkpoints.at(-1)! });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ charged: "B-1" });
    expect(count.calls.get("fetch")).toBe(1);
    expect(count.calls.get("charge")).toBe(2);
  });

  it("a retry on the workflow step resumes the child instead of starting it again", async () => {
    const count = counters();
    count.failNext.add("charge");
    const runner = new AgentWorkflowRunner({ runtime: countingRuntime(count) });
    const child: AgentWorkflow = {
      ...childWithApproval,
      nodes: childWithApproval.nodes.map((node) => (node.id === "approve" ? { ...node, config: { required: false } } : node))
    };
    const run = await runner.run(parentOf(child, { retry: { maxAttempts: 2 } }), { input: { orderId: "B-2" } });
    expect(run.status).toBe("succeeded");
    expect(count.calls.get("fetch")).toBe(1);
    expect(count.calls.get("charge")).toBe(2);
  });

  /** A child that fetches, then makes one slow call (150 ms): a cancel or a timeout lands inside the slow call. */
  function slowSetup(count: Counters) {
    const slow = { active: 0, peak: 0, slowCalls: 1, onStart: () => {} };
    const runtime = countingRuntime(count);
    runtime.tools.register(defineTool({
      name: "slow",
      description: "A slow tool.",
      inputSchema: { type: "object" },
      async execute() {
        count.calls.set("slow", (count.calls.get("slow") ?? 0) + 1);
        const first = (count.calls.get("slow") ?? 0) <= slow.slowCalls; // only the first calls are slow: a second copy or a resume is quick
        slow.active += 1;
        slow.peak = Math.max(slow.peak, slow.active);
        slow.onStart();
        await new Promise((resolve) => setTimeout(resolve, first ? 150 : 5));
        slow.active -= 1;
        return { ok: true };
      }
    }));
    const slowChild: AgentWorkflow = {
      ...childNoWait,
      id: "slow-lookup",
      nodes: [
        ...childNoWait.nodes.filter((node) => node.id !== "out"),
        { id: "slow", kind: "tool", config: { tool: "slow", arguments: {} } },
        { id: "out", kind: "output", config: { inputFrom: "nodes.fetch.content" } }
      ],
      edges: [childNoWait.edges[0]!, { id: "fetch-slow", source: "fetch", target: "slow" }, { id: "slow-out", source: "slow", target: "out" }]
    };
    return { runtime, slow, slowChild };
  }

  it("a workflow step that is cancelled keeps the child's checkpoint, so a resume does not run the child's finished steps again", async () => {
    const count = counters();
    const { runtime, slow, slowChild } = slowSetup(count);
    const runner = new AgentWorkflowRunner({ runtime });
    const workflow = parentOf(slowChild);
    const cancel = new AbortController();
    slow.onStart = () => cancel.abort(new Error("stopped by the caller")); // the child's fetch has finished by now
    const failed = await runner.run(workflow, { input: { orderId: "B-3" }, signal: cancel.signal });
    expect(failed.status).toBe("failed");
    const record = failed.steps.find((item) => item.nodeId === "payment")!.childRuns?.[0];
    expect(record).toMatchObject({ workflowId: "slow-lookup", status: "failed" });
    expect(record?.checkpoint).toBeDefined();
    expect(count.calls.get("fetch")).toBe(1);

    slow.onStart = () => {};
    await new Promise((resolve) => setTimeout(resolve, 200)); // the cancelled child's slow call ends
    const resumed = await runner.resume(workflow, { input: { orderId: "B-3" } }, { checkpoint: failed.checkpoints.at(-1)! });
    expect(resumed.status).toBe("succeeded");
    expect(count.calls.get("fetch")).toBe(1); // the child resumed: its finished fetch did not run again
  });

  it("a map step that times out keeps each item's checkpoint, so a resume does not run the items' finished steps again", async () => {
    const count = counters();
    const { runtime, slow, slowChild } = slowSetup(count);
    slow.slowCalls = 2; // both items are caught in their slow call
    const runner = new AgentWorkflowRunner({ runtime });
    const map: AgentWorkflow = {
      ...parentOf(slowChild),
      nodes: parentOf(slowChild).nodes.map((node) => (node.id === "payment"
        ? { id: "payment", kind: "map", config: { workflow: slowChild as unknown as JsonObject, input: [{ order: "M-1" }, { order: "M-2" }], timeoutMs: 60 } }
        : node))
    };
    const failed = await runner.run(map, { input: {} });
    expect(failed.status).toBe("failed");
    const step = failed.steps.find((item) => item.nodeId === "payment")!;
    expect(step.error).toMatch(/timed out/);
    expect(step.childRuns?.map((run) => run.index)).toEqual([0, 1]);
    expect(step.childRuns?.every((run) => run.checkpoint !== undefined)).toBe(true);
    expect(count.calls.get("fetch")).toBe(2);

    await new Promise((resolve) => setTimeout(resolve, 200));
    const resumed = await runner.resume(map, { input: {} }, { checkpoint: failed.checkpoints.at(-1)! });
    expect(resumed.status).toBe("succeeded");
    expect(count.calls.get("fetch")).toBe(2);
  });

  it("a retry after a timeout resumes the child from its last checkpoint instead of starting it over", async () => {
    const count = counters();
    const { runtime, slowChild } = slowSetup(count);
    const runner = new AgentWorkflowRunner({ runtime });
    const run = await runner.run(parentOf(slowChild, { timeoutMs: 60, retry: { maxAttempts: 2 } }), { input: { orderId: "B-4" } });
    expect(run.status).toBe("succeeded");
    expect(count.calls.get("fetch")).toBe(1); // the retry resumed the child
  });

  /** A workflow whose only work is a `workflow` step running `inner`: a child that runs a grandchild. */
  function middleOf(inner: AgentWorkflow): AgentWorkflow {
    return {
      id: "middle",
      name: "Middle",
      entryNodeIds: ["in"],
      outputNodeId: "out",
      nodes: [
        { id: "in", kind: "input" },
        { id: "inner", kind: "workflow", config: { workflow: inner as unknown as JsonObject, input: { order: "{{input.order}}" } } },
        { id: "out", kind: "output", config: { inputFrom: "nodes.inner" } }
      ],
      edges: [{ id: "in-inner", source: "in", target: "inner" }, { id: "inner-out", source: "inner", target: "out" }]
    };
  }

  /**
   * A store of the parent's checkpoints, as a saver keeps them: each `workflow.checkpointed` event the parent emits, and
   * each `onCheckpoint` write for the parent, copied as JSON. A crash is a resume from what was stored at that moment.
   */
  function parentStore(parentId: string) {
    const events: AgentWorkflowCheckpoint[] = [];
    const writes: AgentWorkflowCheckpoint[] = [];
    return {
      events,
      writes,
      onEvent: (event: AgentWorkflowStreamEvent) => {
        if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined && event.workflowId === parentId) {
          events.push(JSON.parse(JSON.stringify(event.checkpoint)) as AgentWorkflowCheckpoint);
        }
      },
      onCheckpoint: (checkpoint: AgentWorkflowCheckpoint, context: { readonly workflowId: string }) => {
        if (context.workflowId === parentId) writes.push(JSON.parse(JSON.stringify(checkpoint)) as AgentWorkflowCheckpoint);
      }
    };
  }

  /** Runs `workflow` until the slow call starts, then stops it there: returns what the store held at that moment. */
  async function crashInSlowCall(runtime: OmegaRuntime, slow: { onStart: () => void }, workflow: AgentWorkflow, input: JsonObject) {
    const store = parentStore(workflow.id);
    const cancel = new AbortController();
    let stored: { event: AgentWorkflowCheckpoint | undefined; write: AgentWorkflowCheckpoint | undefined } = { event: undefined, write: undefined };
    slow.onStart = () => {
      stored = { event: store.events.at(-1), write: store.writes.at(-1) };
      cancel.abort(new Error("the process died"));
    };
    const runner = new AgentWorkflowRunner({ runtime, onEvent: store.onEvent, onCheckpoint: store.onCheckpoint });
    await runner.run(workflow, { input, signal: cancel.signal });
    slow.onStart = () => {};
    await new Promise((resolve) => setTimeout(resolve, 200)); // the stopped slow call ends
    return stored;
  }

  it("a process that dies while a workflow step's child runs leaves a stored checkpoint that resumes the child where it stopped", async () => {
    const count = counters();
    const { runtime, slow, slowChild } = slowSetup(count);
    const workflow = parentOf(slowChild);
    const stored = await crashInSlowCall(runtime, slow, workflow, { orderId: "C-1" });
    expect(count.calls.get("fetch")).toBe(1);
    expect(stored.event).toBeDefined();
    expect(stored.write?.id).toBe(stored.event?.id); // the onCheckpoint saver holds the same checkpoint as the event
    const resumed = await new AgentWorkflowRunner({ runtime }).resume(workflow, { input: { orderId: "C-1" } }, { checkpoint: stored.event! });
    expect(resumed.status).toBe("succeeded");
    expect(count.calls.get("fetch")).toBe(1); // the child continued after its fetch step
  });

  it("a process that dies while a map step's items run leaves a stored checkpoint that resumes each item where it stopped", async () => {
    const count = counters();
    const { runtime, slow, slowChild } = slowSetup(count);
    slow.slowCalls = 2;
    const map: AgentWorkflow = {
      ...parentOf(slowChild),
      nodes: parentOf(slowChild).nodes.map((node) => (node.id === "payment"
        ? { id: "payment", kind: "map", config: { workflow: slowChild as unknown as JsonObject, input: [{ order: "M-1" }, { order: "M-2" }], maxConcurrency: 1 } }
        : node))
    };
    // One item at a time: the first item's slow call is the crash, so the store holds that item's checkpoint after its fetch.
    const stored = await crashInSlowCall(runtime, slow, map, {});
    expect(count.calls.get("fetch")).toBe(1);
    const resumed = await new AgentWorkflowRunner({ runtime }).resume(map, { input: {} }, { checkpoint: stored.event! });
    expect(resumed.status).toBe("succeeded");
    expect(count.calls.get("fetch")).toBe(2); // the first item continued after its fetch; only the second item fetched
  });

  it("a workflow step that times out keeps the checkpoint of a workflow nested in its child, so a resume does not start the grandchild over", async () => {
    const count = counters();
    const { runtime, slowChild } = slowSetup(count);
    const runner = new AgentWorkflowRunner({ runtime });
    const workflow = parentOf(middleOf(slowChild), { timeoutMs: 60 });
    const failed = await runner.run(workflow, { input: { orderId: "G-1" } });
    expect(failed.status).toBe("failed");
    expect(failed.steps.find((item) => item.nodeId === "payment")!.error).toMatch(/timed out/);
    expect(count.calls.get("fetch")).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 200));
    const resumed = await runner.resume(workflow, { input: { orderId: "G-1" } }, { checkpoint: failed.checkpoints.at(-1)! });
    expect(resumed.status).toBe("succeeded");
    expect(count.calls.get("fetch")).toBe(1); // the grandchild continued after its fetch step
  });

  it("a process that dies while a grandchild workflow runs leaves a stored checkpoint that resumes the grandchild where it stopped", async () => {
    const count = counters();
    const { runtime, slow, slowChild } = slowSetup(count);
    const workflow = parentOf(middleOf(slowChild));
    const stored = await crashInSlowCall(runtime, slow, workflow, { orderId: "G-2" });
    expect(count.calls.get("fetch")).toBe(1);
    const resumed = await new AgentWorkflowRunner({ runtime }).resume(workflow, { input: { orderId: "G-2" } }, { checkpoint: stored.event! });
    expect(resumed.status).toBe("succeeded");
    expect(count.calls.get("fetch")).toBe(1);
  });
});

describe("validation of workflow steps", () => {
  it("requires config.workflow and reports the child's errors under its path", () => {
    const missing = parentOf(childNoWait, { workflow: "nope" });
    expect(validateAgentWorkflow(missing).filter((issue) => issue.severity === "error").map((issue) => issue.path)).toContain("$.nodes[1].config.workflow");

    const brokenChild: AgentWorkflow = { ...childNoWait, edges: [...childNoWait.edges, { id: "bad", source: "fetch", target: "ghost" }] };
    const issues = validateAgentWorkflow(parentOf(brokenChild)).filter((issue) => issue.severity === "error");
    expect(issues.map((issue) => issue.path)).toContain("$.nodes[1].config.workflow.edges[2].target");
  });

  it("refuses a child that contains itself instead of overflowing the stack", () => {
    const loop = { id: "loop", name: "Loop", nodes: [] as unknown[], edges: [] } as unknown as { nodes: unknown[] } & AgentWorkflow;
    loop.nodes.push({ id: "self", kind: "workflow", config: { workflow: loop } });
    const issues = validateAgentWorkflow(loop).filter((issue) => issue.severity === "error");
    expect(issues.some((issue) => /nested more than/.test(issue.message))).toBe(true);
  });
});
