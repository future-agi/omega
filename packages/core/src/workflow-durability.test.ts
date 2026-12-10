import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  EchoModelProvider,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool
} from "./index.js";
import {
  AgentWorkflowRunner,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowRunnerOptions
} from "./workflow.js";
import { InMemoryWorkflowRunStore, workflowRunCheckpoint, type WorkflowRunRecord } from "./workflow-runs.js";
import type { JsonObject } from "./types.js";

// RED bridge: the base accepts this structurally compatible options variable but
// ignores the two proposed fields. Failures must be behavioral, not import/type errors.
// The FIX adds these fields to AgentWorkflowRunnerOptions; no runtime shim is used.
type DurabilityOptions = AgentWorkflowRunnerOptions & {
  readonly durability?: "sync" | "async" | "exit";
  readonly onCheckpoint?: (checkpoint: AgentWorkflowCheckpoint) => Promise<void> | void;
};

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function label(checkpoint: AgentWorkflowCheckpoint): string {
  return `${checkpoint.phase}:${checkpoint.superstep}`;
}

function persistenceSink(
  order: string[],
  beforeWrite: (checkpoint: AgentWorkflowCheckpoint) => Promise<void> | void = () => undefined
) {
  const requested: AgentWorkflowCheckpoint[] = [];
  const persisted: AgentWorkflowCheckpoint[] = [];
  return {
    requested,
    persisted,
    async write(checkpoint: AgentWorkflowCheckpoint) {
      // Capture bytes at request time: a subsequent step must not mutate this snapshot.
      const snapshot = copy(checkpoint);
      requested.push(snapshot);
      order.push(`requested:${label(snapshot)}`);
      await beforeWrite(snapshot);
      persisted.push(snapshot);
      order.push(`persisted:${label(snapshot)}`);
    }
  };
}

function runtime(tools = new ToolRegistry().register(defineTool({
  name: "echo_input",
  description: "Return the deterministic workflow input.",
  inputSchema: { type: "object", properties: { input: { type: "string" } } },
  execute(input) { return { value: String(input.input ?? "") }; }
})), trace = new InMemoryTraceSink()): OmegaRuntime {
  return new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools, trace });
}

function runner(options: DurabilityOptions): AgentWorkflowRunner {
  return new AgentWorkflowRunner(options);
}

function flow(status: "succeeded" | "failed" | "waiting" = "succeeded"): AgentWorkflow {
  return {
    id: `durability-${status}`,
    name: "Checkpoint durability",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      status === "waiting"
        ? { id: "work", kind: "wait", config: { resumeKey: "answer" } }
        : { id: "work", kind: "tool", config: { tool: status === "failed" ? "missing_tool" : "echo_input" } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.work.content.value" } }
    ],
    edges: [
      { id: "input-work", source: "input", target: "work" },
      { id: "work-final", source: "work", target: "final" }
    ]
  };
}

function expectAllPersisted(sink: ReturnType<typeof persistenceSink>, run: AgentWorkflowRunOutput) {
  expect(sink.persisted).toEqual(run.checkpoints);
  expect(sink.requested.map((checkpoint) => checkpoint.id)).toEqual(run.checkpoints.map((checkpoint) => checkpoint.id));
}

function expectSuperstepBarriers(order: readonly string[], run: AgentWorkflowRunOutput) {
  for (const checkpoint of run.checkpoints) {
    if (checkpoint.phase !== "after_superstep" || checkpoint.nextNodeIds.length === 0) continue;
    const persisted = order.indexOf(`persisted:${label(checkpoint)}`);
    const next = order.indexOf(`started:${checkpoint.superstep + 1}`);
    expect(persisted).toBeGreaterThanOrEqual(0);
    expect(next).toBeGreaterThan(persisted);
  }
}

describe("workflow checkpoint durability", () => {
  it("sync persists every superstep checkpoint before the next superstep starts", async () => {
    const order: string[] = [];
    const entered = deferred();
    const release = deferred();
    const next = deferred();
    const sink = persistenceSink(order, async (checkpoint) => {
      if (checkpoint.superstep === 0) {
        entered.resolve();
        await release.promise;
      }
    });
    const execution = runner({
      runtime: runtime(),
      durability: "sync",
      onCheckpoint: sink.write,
      onEvent(event) {
        if (event.kind === "workflow.superstep.started") {
          order.push(`started:${event.superstep}`);
          if (event.superstep === 1) next.resolve();
        }
      }
    }).run(flow(), { input: "hello" });
    let result: AgentWorkflowRunOutput;
    try {
      // The base has no hook: the next superstep wins immediately, not a timeout.
      expect(await Promise.race([
        entered.promise.then(() => "persistence"),
        next.promise.then(() => "next superstep"),
        execution.then(() => "returned")
      ])).toBe("persistence");
      expect(sink.persisted).toHaveLength(0);
      expect(order).not.toContain("started:1");
    } finally {
      release.resolve();
      result = await execution;
    }
    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("hello");
    expectAllPersisted(sink, result);
    expectSuperstepBarriers(order, result);
  });

  it("async persists every checkpoint but does not block the next superstep", async () => {
    const order: string[] = [];
    const next = deferred();
    const terminalEntered = deferred();
    const terminalRelease = deferred();
    let returned = false;
    const sink = persistenceSink(order, async (checkpoint) => {
      // A genuinely asynchronous saver permits the next superstep to release this write.
      if (checkpoint.superstep === 0) await next.promise;
      if (checkpoint.phase === "finished") {
        terminalEntered.resolve();
        await terminalRelease.promise;
      }
    });
    const execution = runner({
      runtime: runtime(),
      durability: "async",
      onCheckpoint: sink.write,
      onEvent(event) {
        if (event.kind === "workflow.superstep.started") {
          order.push(`started:${event.superstep}`);
          if (event.superstep === 1) next.resolve();
        }
      }
    }).run(flow(), { input: "hello" }).then((result) => { returned = true; return result; });
    let result: AgentWorkflowRunOutput;
    try {
      expect(await Promise.race([
        terminalEntered.promise.then(() => "terminal write"),
        execution.then(() => "returned")
      ])).toBe("terminal write");
      expect(returned).toBe(false);
      const requested = order.indexOf("requested:after_superstep:0");
      const started = order.indexOf("started:1");
      const persisted = order.indexOf("persisted:after_superstep:0");
      expect(requested).toBeGreaterThanOrEqual(0);
      expect(started).toBeGreaterThan(requested);
      expect(persisted).toBeGreaterThan(started);
      expect(sink.persisted.some((checkpoint) => checkpoint.phase === "finished")).toBe(false);
    } finally {
      next.resolve();
      terminalRelease.resolve();
      result = await execution;
    }
    expect(result.status).toBe("succeeded");
    expectAllPersisted(sink, result);
  });

  it.each([
    ["succeeded", "finished"],
    ["failed", "failed"],
    ["waiting", "waiting"]
  ] as const)("exit persists only the final, failed or waiting checkpoint (%s)", async (status, phase) => {
    const order: string[] = [];
    const trace = new InMemoryTraceSink();
    const terminalEntered = deferred();
    const terminalRelease = deferred();
    const terminalKinds = ["workflow.finished", "workflow.failed", "workflow.waiting"];
    const terminalEvents: string[] = [];
    let settled = false;
    const sink = persistenceSink(order, async (checkpoint) => {
      if (checkpoint.phase === phase) {
        terminalEntered.resolve();
        await terminalRelease.promise;
      }
    });
    const observed: AgentWorkflowCheckpoint[] = [];
    const writesAtStepStarts: number[] = [];
    const execution = runner({
      runtime: runtime(undefined, trace),
      durability: "exit",
      onCheckpoint: sink.write,
      onEvent(event) {
        if (event.kind === "workflow.step.started") writesAtStepStarts.push(sink.persisted.length);
        if (event.kind === "workflow.checkpointed" && event.checkpoint) observed.push(copy(event.checkpoint));
        if (terminalKinds.includes(event.kind)) terminalEvents.push(event.kind);
      }
    }).run(flow(status), { input: "hello" }).finally(() => { settled = true; });
    let result: AgentWorkflowRunOutput;
    try {
      // A missing hook must fail by assertion, not hang waiting for callback entry.
      expect(await Promise.race([
        terminalEntered.promise.then(() => "terminal write"),
        execution.then(() => "returned", () => "rejected")
      ])).toBe("terminal write");
      // Drain runnable promise continuations through an event-loop turn. A single
      // microtask could miss fire-and-forget writes followed by awaited telemetry.
      await nextTurn();
      expect(settled).toBe(false);
      expect(terminalEvents).toEqual([]);
      expect(trace.events.filter((event) => terminalKinds.includes(event.kind))).toEqual([]);
      expect(sink.requested).toHaveLength(1);
      expect(sink.requested[0]?.phase).toBe(phase);
      expect(sink.persisted).toHaveLength(0);
    } finally {
      terminalRelease.resolve();
      result = await execution;
    }
    expect(result.status).toBe(status);
    expect(settled).toBe(true);
    expect(terminalEvents).toEqual([`workflow.${phase}`]);
    expect(result.checkpoints.length).toBeGreaterThan(1);
    expect(writesAtStepStarts.every((count) => count === 0)).toBe(true);
    expect(sink.requested).toHaveLength(1);
    expect(sink.persisted).toEqual([result.checkpoints.at(-1)]);
    expect(sink.persisted[0]?.phase).toBe(phase);
    // Durability controls persistence, not observable events or in-memory checkpoint history.
    expect(observed).toEqual(result.checkpoints);
  });

  it("a completed sibling's output survives a failed sibling and resume does not re-run it", async () => {
    // Existing behavior control: use today's awaited event-to-store adapter, not the new hook.
    const order: string[] = [];
    const sink = persistenceSink(order);
    const successfulSibling = deferred();
    let completedCalls = 0;
    let flakyCalls = 0;
    const tools = new ToolRegistry()
      .register(defineTool({
        name: "complete_once",
        description: "Record a synthetic side effect.",
        inputSchema: { type: "object", properties: { input: { type: "string" } } },
        execute() { completedCalls += 1; return { receipt: `receipt-${completedCalls}` }; }
      }))
      .register(defineTool({
        name: "fail_once",
        description: "Fail after the sibling completes, then succeed on resume.",
        inputSchema: { type: "object", properties: { input: { type: "string" } } },
        async execute(input) {
          await successfulSibling.promise;
          flakyCalls += 1;
          if (flakyCalls === 1) throw new Error("synthetic sibling failure");
          return { value: String(input.input ?? "") };
        }
      }));
    const workflow: AgentWorkflow = {
      id: "durability-pending-sibling",
      name: "Pending sibling output",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "complete", kind: "tool", config: { tool: "complete_once" } },
        { id: "flaky", kind: "tool", config: { tool: "fail_once" } },
        { id: "final", kind: "output", config: { input: { receipt: "{{nodes.complete.content.receipt}}", value: "{{nodes.flaky.content.value}}" } } }
      ],
      edges: [
        { id: "input-complete", source: "input", target: "complete" },
        { id: "input-flaky", source: "input", target: "flaky" },
        { id: "complete-final", source: "complete", target: "final" },
        { id: "flaky-final", source: "flaky", target: "final" }
      ]
    };
    const input = { input: "hello" };
    const first = await new AgentWorkflowRunner({
      runtime: runtime(tools),
      async onEvent(event) {
        if (event.kind === "workflow.step.finished" && event.nodeId === "complete") successfulSibling.resolve();
        if (event.kind === "workflow.checkpointed" && event.checkpoint) await sink.write(event.checkpoint);
      }
    }).run(workflow, input);
    expect(first.status).toBe("failed");
    const store = new InMemoryWorkflowRunStore();
    await store.save({ workflow, input, run: first });
    // Round-trip the full record and use a fresh runner; do not rescue state from the old runner.
    const record = copy((await store.get(first.id))!) as WorkflowRunRecord;
    const checkpoint = workflowRunCheckpoint(record, "latest");
    expect(checkpoint).toEqual(sink.persisted.at(-1));
    expect(checkpoint.phase).toBe("failed");
    expect(checkpoint.nextNodeIds).toEqual([]);
    expect(checkpoint.completedNodeIds).toContain("complete");
    expect(checkpoint.completedNodeIds).not.toContain("flaky");
    expect(checkpoint.state.nodes).toMatchObject({ complete: { content: { receipt: "receipt-1" } } });
    const resumed = await new AgentWorkflowRunner({ runtime: runtime(tools) }).resume(record.workflow, record.input, { checkpoint });
    expect(resumed.status).toBe("succeeded");
    expect(completedCalls).toBe(1);
    expect(flakyCalls).toBe(2);
    expect(resumed.output).toEqual({ receipt: "receipt-1", value: "hello" });
    expect(resumed.steps.filter((step) => step.nodeId === "complete")).toHaveLength(1);
  });

  it("the default durability is unchanged", async () => {
    // Existing behavior control: omitted durability preserves synchronous onEvent backpressure.
    const order: string[] = [];
    const trace = new InMemoryTraceSink();
    const entered = deferred();
    const release = deferred();
    const next = deferred();
    const sink = persistenceSink(order, async (checkpoint) => {
      if (checkpoint.superstep === 0) { entered.resolve(); await release.promise; }
    });
    const execution = new AgentWorkflowRunner({
      runtime: runtime(undefined, trace),
      async onEvent(event) {
        if (event.kind === "workflow.superstep.started") {
          order.push(`started:${event.superstep}`);
          if (event.superstep === 1) next.resolve();
        }
        if (event.kind === "workflow.checkpointed" && event.checkpoint) await sink.write(event.checkpoint);
      }
    }).run(flow(), { input: "hello" });
    let result: AgentWorkflowRunOutput;
    try {
      expect(await Promise.race([
        entered.promise.then(() => "persistence"),
        next.promise.then(() => "next superstep"),
        execution.then(() => "returned")
      ])).toBe("persistence");
      expect(order).not.toContain("started:1");
      expect(sink.persisted).toHaveLength(0);
    } finally {
      release.resolve();
      result = await execution;
    }
    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("hello");
    expect(result.checkpoints.map(label)).toEqual([
      "after_superstep:0", "after_superstep:1", "after_superstep:2", "finished:2"
    ]);
    expectAllPersisted(sink, result);
    expectSuperstepBarriers(order, result);
    expect(trace.events.filter((event) => event.kind === "workflow.checkpointed").map((event) => event.data.phase))
      .toEqual(result.checkpoints.map((checkpoint) => checkpoint.phase));
  });
});

function nestedDurabilityFlow(kind: "workflow" | "map", config: JsonObject = {}) {
  const child: AgentWorkflow = {
    id: "descendant-durability", name: "Descendant durability",
    nodes: [{ id: "effect", kind: "tool", config: { tool: "echo_input" } }], edges: []
  };
  const parent: AgentWorkflow = {
    id: "ancestor-durability", name: "Ancestor durability", outputNodeId: "child",
    nodes: [{ id: "child", kind, config: { workflow: child as unknown as JsonObject, ...config } }], edges: []
  };
  return { child, parent };
}

// These regressions are committed separately from the descendant durability repair.
describe.each(["sync", "async", "exit"] as const)("%s descendant durability failures", (durability) => {
  describe.each(["workflow", "map"] as const)("%s node", (kind) => {
    it.each(["error", "undefined"] as const)("a child's first checkpoint write failing rejects the parent despite retries and runs its side effect once (%s)", async (failure) => {
      const { child, parent } = nestedDurabilityFlow(kind, { retry: { maxAttempts: 2 } });
      const reason = failure === "undefined" ? undefined : new Error("first child write failed");
      let effects = 0, childWrites = 0;
      const retried: string[] = [], terminal: string[] = [];
      const tools = new ToolRegistry().register(defineTool({
        name: "echo_input", description: "Count the child side effect.", inputSchema: { type: "object" },
        execute() { effects += 1; return { receipt: effects }; }
      }));
      const instance = new AgentWorkflowRunner({
        runtime: runtime(tools), durability,
        onCheckpoint(_checkpoint, context) {
          if (context.workflowId === child.id && ++childWrites === 1) return Promise.reject(reason);
        },
        onEvent(event) {
          if (event.kind === "workflow.step.retrying") retried.push(event.nodeId!);
          if (["workflow.finished", "workflow.waiting"].includes(event.kind)) terminal.push(event.kind);
        }
      });
      await expect(instance.run(parent, { input: kind === "map" ? ["a"] : "a" })).rejects.toBe(reason);
      await nextTurn();
      expect(effects).toBe(1);
      expect(childWrites).toBe(1);
      expect(retried).toEqual([]);
      expect(terminal).toEqual([]);
      // The same runner must not carry this execution's fatal state into another run.
      const healthy = await instance.run(parent, { input: kind === "map" ? ["b"] : "b" });
      expect(healthy.status).toBe("succeeded");
      expect(effects).toBe(2);
    });

    describe.each(["abort", "timeout"] as const)("parent %s", (stop) => {
      it.each(["resolve", "error", "undefined"] as const)("keeps terminal delivery and settlement pending until every child write drains (%s)", async (failure) => {
        const { child, parent } = nestedDurabilityFlow(kind, stop === "timeout" ? { timeoutMs: 10 } : {});
        const controller = new AbortController();
        const reason = failure === "undefined" ? undefined : new Error("gated child write failed");
        const entered = deferred(), limited = deferred();
        const releases = Array.from({ length: kind === "map" ? 2 : 1 }, () => deferred());
        const childRuns = new Map<string, number>();
        const requested: { id: string; runId: string }[] = [], persisted: typeof requested = [];
        const terminal: string[] = [];
        const trace = new InMemoryTraceSink();
        let settled = false;
        if (stop === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const execution = new AgentWorkflowRunner({
          runtime: runtime(undefined, trace), durability,
          async onCheckpoint(checkpoint, context) {
            if (context.workflowId !== child.id) return;
            const write = { id: checkpoint.id, runId: context.workflowRunId };
            requested.push(write);
            if (!childRuns.has(context.workflowRunId)) {
              const index = childRuns.size;
              childRuns.set(context.workflowRunId, index);
              if (childRuns.size === releases.length) entered.resolve();
              await releases[index]!.promise;
              if (failure !== "resolve" && index === releases.length - 1) throw reason;
            }
            persisted.push(write);
          },
          onEvent(event) {
            if (event.workflowId !== parent.id) return;
            if (event.kind === "workflow.step.failed" && event.nodeId === "child") limited.resolve();
            if (["workflow.finished", "workflow.failed", "workflow.waiting"].includes(event.kind)) terminal.push(event.kind);
          }
        }).run(parent, { input: kind === "map" ? ["a", "b"] : "a", signal: controller.signal })
          .then((result) => ({ status: "fulfilled" as const, result }), (error: unknown) => ({ status: "rejected" as const, error }))
          .finally(() => { settled = true; });
        let outcome: Awaited<typeof execution>;
        try {
          expect(await Promise.race([entered.promise.then(() => "entered"), execution.then(() => "settled")])).toBe("entered");
          if (stop === "abort") controller.abort();
          else await vi.advanceTimersByTimeAsync(10);
          expect(await Promise.race([limited.promise.then(() => "limited"), execution.then(() => "settled")])).toBe("limited");
          await nextTurn();
          expect(settled).toBe(false);
          expect(terminal).toEqual([]);
          expect(trace.events.filter((event) => event.data.workflowId === parent.id
            && ["workflow.finished", "workflow.failed", "workflow.waiting"].includes(event.kind))).toEqual([]);
          expect(persisted).toEqual([]);
          if (kind === "map") {
            releases[0]!.resolve();
            await nextTurn();
            expect(persisted.length).toBeGreaterThan(0);
            expect(settled).toBe(false);
            expect(terminal).toEqual([]);
          }
        } finally {
          releases.forEach((release) => release.resolve());
          outcome = await execution;
          await nextTurn(); // Let losing abort/timeout race continuations finish as well.
          if (stop === "timeout") vi.useRealTimers();
        }
        expect(settled).toBe(true);
        expect(childRuns.size).toBe(releases.length);
        expect(new Set(requested.map((write) => write.id)).size).toBe(requested.length);
        if (failure === "resolve") {
          expect(outcome.status).toBe("fulfilled");
          if (outcome.status === "fulfilled") expect(outcome.result.status).toBe("failed");
          expect(terminal).toEqual(["workflow.failed"]);
          for (const runId of childRuns.keys()) {
            expect(persisted.filter((write) => write.runId === runId)).toEqual(requested.filter((write) => write.runId === runId));
          }
        } else {
          expect(outcome.status).toBe("rejected");
          if (outcome.status === "rejected") expect(outcome.error).toBe(reason);
          expect(terminal).toEqual([]);
          expect(persisted.length).toBeLessThan(requested.length);
        }
      });
    });
  });
});

it("a descendant persistence failure stays isolated from an overlapping run on the same runner", async () => {
  const { child, parent } = nestedDurabilityFlow("workflow", { retry: { maxAttempts: 2 } });
  const entered = deferred(), release = deferred();
  const reason = new Error("only the slow child's write fails");
  const instance = new AgentWorkflowRunner({
    runtime: runtime(), durability: "async",
    async onCheckpoint(checkpoint, context) {
      if (context.workflowId === child.id && checkpoint.state.input === "slow") {
        entered.resolve();
        await release.promise;
        throw reason;
      }
    }
  });
  const slow = instance.run(parent, { input: "slow" })
    .then((result) => ({ status: "fulfilled" as const, result }), (error: unknown) => ({ status: "rejected" as const, error }));
  let outcome: Awaited<typeof slow>;
  try {
    expect(await Promise.race([entered.promise.then(() => "entered"), slow.then(() => "settled")])).toBe("entered");
    const fast = await instance.run(parent, { input: "fast" });
    expect(fast.status).toBe("succeeded");
  } finally {
    release.resolve();
    outcome = await slow;
  }
  expect(outcome.status).toBe("rejected");
  if (outcome.status === "rejected") expect(outcome.error).toBe(reason);
  expect((await instance.run(parent, { input: "after" })).status).toBe("succeeded");
});

function waitingBoundedMapFlow() {
  const child: AgentWorkflow = {
    id: "bounded-wait-child", name: "Waiting map child",
    nodes: [{ id: "answer", kind: "wait", config: { resumeKey: "answer" } }], edges: []
  };
  const parent: AgentWorkflow = {
    id: "bounded-wait-parent", name: "Bounded waiting map", outputNodeId: "items",
    nodes: [{ id: "items", kind: "map", config: { workflow: child as unknown as JsonObject, maxConcurrency: 1, timeoutMs: 10 } }], edges: []
  };
  return { child, parent };
}

describe("bounded map durability producer barrier", () => {
  it.each(["resolve", "error", "undefined"] as const)("exit-mode resume of a maxConcurrency 1 map with two waiting items, a gated first-child write and an enclosing-node timeout keeps terminal delivery and settlement pending until every child write drains (%s late write)", async (failure) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { child, parent } = waitingBoundedMapFlow();
      const input = { input: ["first", "second"] };
      const initial = await new AgentWorkflowRunner({ runtime: runtime() }).run(parent, input);
      expect(initial.status).toBe("waiting");
      const previous = initial.steps.at(-1)!.childRuns!;
      expect(previous.map((run) => [run.index, run.status])).toEqual([[0, "waiting"], [1, "waiting"]]);
      const firstEntered = deferred(), firstRelease = deferred(), limited = deferred();
      const secondEntered = deferred(), secondRelease = deferred();
      const parentEntered = deferred(), parentRelease = deferred();
      const reason = failure === "undefined" ? undefined : new Error("late inherited checkpoint write failed");
      const requested: AgentWorkflowCheckpoint[] = [], persisted: AgentWorkflowCheckpoint[] = [];
      const terminalKinds = ["workflow.finished", "workflow.failed", "workflow.waiting"];
      const terminal: string[] = [];
      const trace = new InMemoryTraceSink();
      let settled = false, childStarts = 0;
      const execution = new AgentWorkflowRunner({
        runtime: runtime(undefined, trace), durability: "exit", subgraphs: true,
        async onCheckpoint(checkpoint, context) {
          if (context.workflowId === parent.id) {
            parentEntered.resolve();
            await parentRelease.promise;
            return;
          }
          if (context.workflowId !== child.id) return;
          requested.push(copy(checkpoint));
          if (checkpoint.state.input === "first") {
            firstEntered.resolve();
            await firstRelease.promise;
          } else {
            secondEntered.resolve();
            await secondRelease.promise;
            if (failure !== "resolve") throw reason;
          }
          persisted.push(copy(checkpoint));
        },
        onEvent(event) {
          if (event.workflowId === child.id && event.kind === "workflow.started") childStarts += 1;
          if (event.workflowId !== parent.id) return;
          if (event.kind === "workflow.step.failed" && event.nodeId === "items") limited.resolve();
          if (terminalKinds.includes(event.kind)) terminal.push(event.kind);
        }
      }).resume(parent, input, { checkpoint: copy(initial.checkpoints.at(-1)!) })
        .then((result) => ({ status: "fulfilled" as const, result }), (error: unknown) => ({ status: "rejected" as const, error }))
        .finally(() => { settled = true; });
      let outcome: Awaited<typeof execution>;
      try {
        expect(await Promise.race([firstEntered.promise.then(() => "entered"), execution.then(() => "settled")])).toBe("entered");
        expect(childStarts).toBe(1);
        await vi.advanceTimersByTimeAsync(10);
        expect(await Promise.race([limited.promise.then(() => "limited"), execution.then(() => "settled")])).toBe("limited");
        await nextTurn();
        expect(settled).toBe(false);
        expect(terminal).toEqual([]);
        expect(persisted).toEqual([]);
        expect(trace.events.filter((event) => event.data.workflowId === parent.id && terminalKinds.includes(event.kind))).toEqual([]);
        firstRelease.resolve();
        expect(await Promise.race([
          parentEntered.promise.then(() => "parent write"),
          secondEntered.promise.then(() => "late child write"),
          execution.then(() => "settled")
        ])).not.toBe("settled");
        // On RED the parent write enters first. Keep it blocked through the later
        // map continuations so item 1 enters its inherited-checkpoint write.
        // On FIX no second child starts; the event-loop turn also completes.
        await nextTurn();
        if (requested.length > 1) expect(requested[1]?.id).toBe(previous[1]?.checkpoint?.id);
        parentRelease.resolve();
        await nextTurn();
        if (requested.length > persisted.length) {
          expect(settled).toBe(false);
          expect(terminal).toEqual([]);
          expect(trace.events.filter((event) => event.data.workflowId === parent.id && terminalKinds.includes(event.kind))).toEqual([]);
        }
        // Closing must stop the bounded producer, not merely wait for the late child.
        expect(childStarts).toBe(1);
      } finally {
        firstRelease.resolve();
        secondRelease.resolve();
        parentRelease.resolve();
        outcome = await execution;
        await nextTurn();
      }
      expect(outcome.status).toBe("fulfilled");
      if (outcome.status === "fulfilled") {
        expect(outcome.result.status).toBe("failed");
        expect(outcome.result.output).toMatchObject({ error: expect.stringContaining("timed out") });
      }
      expect(requested).toHaveLength(1);
      expect(persisted).toEqual(requested);
      expect(requested[0]?.id).not.toBe(previous[0]?.checkpoint?.id);
      expect(terminal).toEqual(["workflow.failed"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["error", "undefined"] as const)("preserves a gated first-child write rejection while closing a resumed bounded map (%s)", async (failure) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { child, parent } = waitingBoundedMapFlow();
      const input = { input: ["first", "second"] };
      const initial = await new AgentWorkflowRunner({ runtime: runtime() }).run(parent, input);
      expect(initial.status).toBe("waiting");
      expect(initial.steps.at(-1)!.childRuns).toHaveLength(2);
      const entered = deferred(), release = deferred(), limited = deferred();
      const reason = failure === "undefined" ? undefined : new Error("first resumed child write failed");
      const terminal: string[] = [];
      let writes = 0, settled = false;
      const instance = new AgentWorkflowRunner({
        runtime: runtime(), durability: "exit",
        async onCheckpoint(_checkpoint, context) {
          if (context.workflowId !== child.id || ++writes !== 1) return;
          entered.resolve();
          await release.promise;
          throw reason;
        },
        onEvent(event) {
          if (event.workflowId !== parent.id) return;
          if (event.kind === "workflow.step.failed" && event.nodeId === "items") limited.resolve();
          if (["workflow.finished", "workflow.failed", "workflow.waiting"].includes(event.kind)) terminal.push(event.kind);
        }
      });
      const execution = instance.resume(parent, input, { checkpoint: copy(initial.checkpoints.at(-1)!) })
        .then((result) => ({ status: "fulfilled" as const, result }), (error: unknown) => ({ status: "rejected" as const, error }))
        .finally(() => { settled = true; });
      let outcome: Awaited<typeof execution>;
      try {
        expect(await Promise.race([entered.promise.then(() => "entered"), execution.then(() => "settled")])).toBe("entered");
        await vi.advanceTimersByTimeAsync(10);
        expect(await Promise.race([limited.promise.then(() => "limited"), execution.then(() => "settled")])).toBe("limited");
        await nextTurn();
        expect(settled).toBe(false);
        expect(terminal).toEqual([]);
      } finally {
        release.resolve();
        outcome = await execution;
        await nextTurn();
      }
      expect(outcome.status).toBe("rejected");
      if (outcome.status === "rejected") expect(outcome.error).toBe(reason);
      expect(writes).toBe(1);
      expect(terminal).toEqual([]);
      // Closing and the retained rejection belong to the execution, not the runner.
      expect((await instance.resume(parent, input, { checkpoint: copy(initial.checkpoints.at(-1)!) })).status).toBe("waiting");
    } finally {
      vi.useRealTimers();
    }
  });
});

// Follow-up coverage on the Send-aware FIX, in addition to the seven original RED/control cases.
describe("workflow durability exit paths and isolation", () => {
  it("omitted durability defaults the new persistence hook to sync", async () => {
    const order: string[] = [];
    const entered = deferred(), release = deferred();
    const sink = persistenceSink(order, async (checkpoint) => {
      if (checkpoint.superstep === 0) { entered.resolve(); await release.promise; }
    });
    const execution = new AgentWorkflowRunner({
      runtime: runtime(), onCheckpoint: sink.write,
      onEvent(event) {
        if (event.kind === "workflow.superstep.started") order.push(`started:${event.superstep}`);
      }
    }).run(flow(), { input: "hello" });
    let result: AgentWorkflowRunOutput;
    try {
      expect(await Promise.race([entered.promise.then(() => "entered"), execution.then(() => "returned")])).toBe("entered");
      await nextTurn();
      expect(order).not.toContain("started:1");
    } finally {
      release.resolve();
      result = await execution;
    }
    expectAllPersisted(sink, result);
    expectSuperstepBarriers(order, result);
  });

  it.each(["invalid", null, 0])("rejects unsupported durability before execution (%s)", (durability) => {
    expect(() => new AgentWorkflowRunner({
      runtime: runtime(), durability: durability as NonNullable<AgentWorkflowRunnerOptions["durability"]>
    })).toThrow("durability must be sync, async or exit");
  });

  describe.each(["sync", "async", "exit"] as const)("%s persistence failures", (durability) => {
    it.each(["throw", "reject", "undefined"] as const)("rejects once without terminal success or retry (%s)", async (failure) => {
      const reason = failure === "undefined" ? undefined : new Error("synthetic persistence failure");
      const terminal: string[] = [];
      let calls = 0;
      const execution = new AgentWorkflowRunner({
        runtime: runtime(), durability,
        onCheckpoint() {
          calls += 1;
          if (failure === "throw") throw reason;
          return Promise.reject(reason);
        },
        onEvent(event) {
          if (["workflow.finished", "workflow.waiting"].includes(event.kind)) terminal.push(event.kind);
        }
      }).run(flow(), { input: "hello" });
      await expect(execution).rejects.toBe(reason);
      await nextTurn(); // An unhandled background rejection also fails the suite.
      expect(calls).toBe(1);
      expect(terminal).toEqual([]);
    });
  });

  it("async serializes delayed writes while later supersteps finish", async () => {
    const reached = deferred(), release = deferred();
    const sink = persistenceSink([], async (checkpoint) => {
      if (checkpoint.superstep === 0) await release.promise;
    });
    let settled = false;
    const execution = new AgentWorkflowRunner({
      runtime: runtime(), durability: "async", onCheckpoint: sink.write,
      onEvent(event) {
        if (event.kind === "workflow.checkpointed" && event.checkpoint?.phase === "finished") reached.resolve();
      }
    }).run(flow(), { input: "hello" }).finally(() => { settled = true; });
    let result: AgentWorkflowRunOutput;
    try {
      expect(await Promise.race([reached.promise.then(() => "finished steps"), execution.then(() => "returned")])).toBe("finished steps");
      await nextTurn();
      expect(settled).toBe(false);
      expect(sink.requested).toHaveLength(1);
      expect(sink.persisted).toHaveLength(0);
    } finally {
      release.resolve();
      result = await execution;
    }
    expectAllPersisted(sink, result);
  });

  it.each(["sync", "async"] as const)("resume persists only new checkpoints (%s)", async (durability) => {
    const first = await new AgentWorkflowRunner({ runtime: runtime() }).run(flow(), { input: "hello" });
    const checkpoint = copy(first.checkpoints[0]!);
    const sink = persistenceSink([]);
    const resumed = await new AgentWorkflowRunner({ runtime: runtime(), durability, onCheckpoint: sink.write })
      .resume(flow(), { input: "hello" }, { checkpoint });
    expect(resumed.status).toBe("succeeded");
    expect(sink.persisted).toEqual(resumed.checkpoints.slice(1));
    expect(sink.requested.some((item) => item.id === checkpoint.id)).toBe(false);
  });

  it.each(["before", "after", "pauseAtStart"] as const)("exit awaits the latest checkpoint at a breakpoint (%s)", async (position) => {
    const first = await new AgentWorkflowRunner({ runtime: runtime() }).run(flow(), { input: "hello" });
    const entered = deferred(), release = deferred();
    const trace = new InMemoryTraceSink();
    const terminal: string[] = [];
    const sink = persistenceSink([], async () => { entered.resolve(); await release.promise; });
    const instance = new AgentWorkflowRunner({
      runtime: runtime(undefined, trace), durability: "exit", onCheckpoint: sink.write,
      ...(position === "pauseAtStart" ? {} : { breakpoints: position === "before" ? { before: ["work"] } : { after: ["input"] } }),
      onEvent(event) {
        if (["workflow.waiting", "workflow.finished", "workflow.failed"].includes(event.kind)) terminal.push(event.kind);
      }
    });
    let settled = false;
    const execution = (position === "pauseAtStart"
      ? instance.resume(flow(), { input: "hello" }, { checkpoint: copy(first.checkpoints[0]!), pauseAtStart: true })
      : instance.run(flow(), { input: "hello" })).finally(() => { settled = true; });
    let result: AgentWorkflowRunOutput;
    try {
      expect(await Promise.race([entered.promise.then(() => "entered"), execution.then(() => "returned")])).toBe("entered");
      await nextTurn();
      expect(settled).toBe(false);
      expect(terminal).toEqual([]);
      expect(trace.events.filter((event) => event.kind === "workflow.waiting")).toEqual([]);
    } finally {
      release.resolve();
      result = await execution;
    }
    expect(result.status).toBe("waiting");
    expect(result.checkpoints.at(-1)?.phase).toBe("after_superstep");
    expect(sink.persisted).toEqual([result.checkpoints.at(-1)]);
    expect(sink.requested).toHaveLength(1);
    expect(terminal).toEqual(["workflow.waiting"]);
    if (position === "pauseAtStart") expect(result.checkpoints).toEqual([first.checkpoints[0]]);
  });

  it.each(["limit", "abort", "observer", "before-checkpoint"] as const)("exit drains available state on an outer failure (%s)", async (stop) => {
    const controller = new AbortController();
    const sink = persistenceSink([], async () => { await nextTurn(); });
    let writesAtFailure = -1;
    const result = await new AgentWorkflowRunner({
      runtime: runtime(), durability: "exit", onCheckpoint: sink.write,
      maxSupersteps: stop === "limit" ? 1 : 64,
      onEvent(event) {
        if (stop === "before-checkpoint" && event.kind === "workflow.started") throw new Error("early observer failure");
        if (stop === "observer" && event.kind === "workflow.superstep.started" && event.superstep === 1) throw new Error("observer failure");
        if (stop === "abort" && event.kind === "workflow.checkpointed") controller.abort();
        if (event.kind === "workflow.failed") writesAtFailure = sink.persisted.length;
      }
    }).run(flow(), { input: "hello", signal: controller.signal });
    expect(result.status).toBe("failed");
    expect(sink.persisted).toEqual(stop === "before-checkpoint" ? [] : [result.checkpoints.at(-1)]);
    expect(writesAtFailure).toBe(stop === "before-checkpoint" ? 0 : 1);
    if (stop !== "before-checkpoint") expect(result.checkpoints.at(-1)?.phase).toBe("after_superstep");
  });

  it("exit does not repeat a terminal write when terminal event delivery fails", async () => {
    const sink = persistenceSink([]);
    const result = await new AgentWorkflowRunner({
      runtime: runtime(), durability: "exit", onCheckpoint: sink.write,
      onEvent(event) { if (event.kind === "workflow.finished") throw new Error("terminal observer failure"); }
    }).run(flow(), { input: "hello" });
    expect(result.status).toBe("failed");
    expect(sink.requested).toHaveLength(1);
    expect(sink.persisted).toEqual([result.checkpoints.at(-1)]);
  });

  it("overlapping runs on one runner have independent async write queues and identities", async () => {
    const entered = deferred(), release = deferred();
    const writes = new Map<string, AgentWorkflowCheckpoint[]>();
    const graph: AgentWorkflow = {
      id: "concurrent-durability", name: "Concurrent durability", nodes: [{ id: "only", kind: "input" }], edges: []
    };
    const instance = new AgentWorkflowRunner({
      runtime: runtime(), durability: "async",
      async onCheckpoint(checkpoint, context) {
        expect(context.workflowId).toBe(graph.id);
        if (checkpoint.state.input === "slow" && checkpoint.phase === "after_superstep") {
          entered.resolve(); await release.promise;
        }
        const list = writes.get(context.workflowRunId) ?? [];
        list.push(copy(checkpoint));
        writes.set(context.workflowRunId, list);
      }
    });
    const slow = instance.run(graph, { input: "slow" });
    let fast: Promise<AgentWorkflowRunOutput> | undefined;
    let fastSettled = false;
    try {
      expect(await Promise.race([entered.promise.then(() => "entered"), slow.then(() => "returned")])).toBe("entered");
      fast = instance.run(graph, { input: "fast" }).then((result) => { fastSettled = true; return result; });
      await nextTurn(); // Only in-memory input nodes and trace sinks; no I/O remains runnable.
      expect(fastSettled).toBe(true);
    } finally {
      release.resolve();
      const slowResult = await slow;
      expect(writes.get(slowResult.id)).toEqual(slowResult.checkpoints);
      if (fast !== undefined) {
        const fastResult = await fast;
        expect(writes.get(fastResult.id)).toEqual(fastResult.checkpoints);
        expect(fastResult.id).not.toBe(slowResult.id);
      }
    }
  });

  describe.each(["sync", "async", "exit"] as const)("%s nested persistence", (durability) => {
    it.each(["workflow", "map"] as const)("inherits the hook without subgraph events (%s)", async (kind) => {
      const child: AgentWorkflow = {
        id: "child-durability", name: "Child durability", nodes: [{ id: "only", kind: "input" }], edges: []
      };
      const graph: AgentWorkflow = {
        id: "parent-durability", name: "Parent durability", outputNodeId: "child",
        nodes: [{ id: "child", kind, config: { workflow: child as unknown as JsonObject } }], edges: []
      };
      const writes: { checkpoint: AgentWorkflowCheckpoint; workflowId: string; workflowRunId: string; traceId: string }[] = [];
      const eventWorkflows = new Set<string>();
      const result = await new AgentWorkflowRunner({
        runtime: runtime(), durability, subgraphs: false,
        onCheckpoint(checkpoint, context) { writes.push({ checkpoint: copy(checkpoint), ...context }); },
        onEvent(event) { eventWorkflows.add(event.workflowId); }
      }).run(graph, { input: kind === "map" ? ["a", "b"] : "a" });
      expect(result.status).toBe("succeeded");
      expect(eventWorkflows).toEqual(new Set([graph.id]));
      const children = result.steps[0]!.childRuns!;
      expect(children).toHaveLength(kind === "map" ? 2 : 1);
      for (const childRun of children) {
        const saved = writes.filter((entry) => entry.workflowRunId === childRun.runId);
        expect(saved.map((entry) => entry.checkpoint.phase)).toEqual(durability === "exit" ? ["finished"] : ["after_superstep", "finished"]);
        expect(saved.every((entry) => entry.workflowId === child.id && entry.traceId === childRun.traceId)).toBe(true);
      }
      const parent = writes.filter((entry) => entry.workflowRunId === result.id);
      // The copies stored while the children ran hold their child runs (`inFlightChildRuns`); the others are the run's own.
      const boundaries = parent.filter((entry) => !Object.hasOwn(entry.checkpoint.state, "inFlightChildRuns"));
      expect(boundaries.map((entry) => entry.checkpoint)).toEqual(durability === "exit" ? [result.checkpoints.at(-1)] : result.checkpoints);
      expect(parent.length > boundaries.length).toBe(durability !== "exit");
      expect(new Set(writes.map((entry) => entry.checkpoint.id)).size).toBe(writes.length);
    });
  });

  it.each(["sync", "async", "exit"] as const)("persists Send instances and keeps successful siblings on resume (%s)", async (durability) => {
    let fail = true, routerCalls = 0;
    const calls: string[] = [];
    const tools = new ToolRegistry()
      .register(defineTool({ returnsCommand: true,
        name: "send_items", description: "Send two deterministic items.", inputSchema: { type: "object" },
        execute() {
          routerCalls += 1;
          return { omegaCommand: { send: ["a", "b"].map((item) => ({ node: "worker", input: { item } })) } };
        }
      }))
      .register(defineTool({ returnsCommand: true,
        name: "process_item", description: "Fail the second item once.",
        inputSchema: { type: "object", properties: { item: { type: "string" } }, required: ["item"] },
        execute(input) {
          const item = String(input.item);
          calls.push(item);
          if (item === "b" && fail) throw new Error("synthetic Send failure");
          return { omegaCommand: { goto: "join", update: { items: [item] } } };
        }
      }));
    const graph: AgentWorkflow = {
      id: "send-durability", name: "Send durability", entryNodeIds: ["router"], outputNodeId: "join",
      nodes: [
        { id: "router", kind: "tool", config: { tool: "send_items" } },
        { id: "worker", kind: "tool", config: { tool: "process_item" } },
        { id: "join", kind: "output", reduce: { items: "append" } }
      ],
      edges: [{ id: "send", source: "router", target: "worker" }, { id: "join", source: "worker", target: "join" }]
    };
    const sink = persistenceSink([]);
    const first = await new AgentWorkflowRunner({ runtime: runtime(tools), durability, onCheckpoint: sink.write, maxConcurrency: 1 })
      .run(graph, { input: null });
    expect(first.status).toBe("failed");
    expect(sink.persisted).toEqual(durability === "exit" ? [first.checkpoints.at(-1)] : first.checkpoints);
    const checkpoint = copy(sink.persisted.at(-1)!);
    expect(Object.keys(checkpoint.state.sendInstances as JsonObject)).toHaveLength(2);
    const completed = checkpoint.completedNodeIds.filter((id) => id.startsWith("send:"));
    expect(completed).toHaveLength(1);
    expect(checkpoint.state.nodes).toMatchObject({ [completed[0]!]: { items: ["a"] } });
    fail = false;
    const resumedSink = persistenceSink([]);
    const resumed = await new AgentWorkflowRunner({ runtime: runtime(tools), durability, onCheckpoint: resumedSink.write })
      .resume(graph, { input: "different" }, { checkpoint });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ items: ["a", "b"] });
    expect(routerCalls).toBe(1);
    expect(calls).toEqual(["a", "b", "b"]);
    expect(resumed.steps.filter((step) => step.nodeId === completed[0])).toHaveLength(1);
    expect(resumedSink.persisted).toEqual(durability === "exit" ? [resumed.checkpoints.at(-1)] : resumed.checkpoints.slice(1));
  });
});
