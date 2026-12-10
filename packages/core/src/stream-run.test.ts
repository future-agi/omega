import { describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner, createOmega, currentStreamWriterScope, defineWorkflow, getStreamWriter, InMemoryTraceSink, inputStep, mapStep, outputStep, reportToolProgress, streamRun, streamWorkflow,
  subworkflowStep, toolStep, withStreamWriterScope,
  type ModelProvider, type ModelStreamEvent, type OmegaAppOptions, type OmegaAppRunOptions,
  type AgentWorkflow, type RunStreamEvent, type ToolCall, type ToolDefinition, type WorkflowStepHooks
} from "./index.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const calls: ToolCall[] = [
  { id: "call-a", name: "first", arguments: {} },
  { id: "call-b", name: "second", arguments: {} }
];

function appFor(provider: ModelProvider, tools: ToolDefinition[] = [], options: Partial<OmegaAppOptions> = {}) {
  return createOmega({
    providers: [provider], tools, trace: new InMemoryTraceSink(),
    agents: [{ id: "worker", name: "Worker", instructions: "Use the fixture tools, then answer.",
      model: provider.id, tools: tools.map((tool) => tool.name), toolConcurrency: 1,
      sandbox: { mode: "none" }, learning: { mode: "off" } }],
    ...options
  });
}

function twoToolFixture(audit: string[] = [], approval = false, options: Partial<OmegaAppOptions> = {}) {
  const executed: string[] = [];
  const heard: boolean[] = [];
  const provider: ModelProvider = {
    id: "run-stream-fixture", supports: ["text"],
    async generate() { throw new Error("The streaming fixture must not call generate."); },
    async *stream(request) {
      if (!request.messages.some((message) => message.role === "tool")) {
        yield { kind: "model.stream.delta", content: "Checking." };
        for (const toolCall of calls) yield { kind: "model.stream.tool_call", toolCall };
        yield { kind: "model.stream.completed", response: { content: "Checking.", toolCalls: calls } };
      } else {
        yield { kind: "model.stream.delta", content: "All " };
        yield { kind: "model.stream.delta", content: "done." };
        yield { kind: "model.stream.completed", response: { content: "All done." } };
      }
    }
  };
  const tools: ToolDefinition[] = calls.map(({ name }) => ({
    name, description: "Deterministic fixture tool.", inputSchema: { type: "object", properties: {} },
    annotations: { readOnly: true, ...(approval ? { approval: { mode: "always" as const } } : {}) },
    execute() {
      executed.push(name);
      audit.push(`progress:${name}`);
      heard.push(reportToolProgress({ tool: name, done: 1, total: 1 }));
      return `${name} result`;
    }
  }));
  return { app: appFor(provider, tools, options), executed, heard };
}

function modelLabel(event: ModelStreamEvent) {
  return event.kind === "model.stream.tool_call" || event.kind === "model.stream.tool_call_delta"
    ? `stream:${event.toolCall?.id ?? "fragment"}`
    : `message:${event.kind}:${typeof event.content === "string" ? event.content : ""}`;
}

function label(event: RunStreamEvent): string {
  switch (event.channel) {
    case "message": return modelLabel(event.event);
    case "tool": return event.kind === "stream" ? modelLabel(event.event)
      : event.kind === "call" ? `call:${event.call.id}` : `result:${event.result.id}`;
    case "progress": return `progress:${(event.update as { tool: string }).tool}`;
    case "step": return `step:${event.turn.index}`;
    case "interrupt": return "interrupt";
    case "final": return "final";
  }
}

function hooks(audit: string[]): OmegaAppRunOptions {
  return {
    onModelStreamEvent(event) { audit.push(modelLabel(event)); },
    onToolPlan(plan) { for (const call of plan) audit.push(`call:${call.id}`); },
    onToolResult(result) { audit.push(`result:${result.id}`); },
    onTurnCommitted(turn) { audit.push(`step:${turn.index}`); }
  };
}

async function collect(events: AsyncIterable<RunStreamEvent>) {
  const output: RunStreamEvent[] = [];
  for await (const event of events) output.push(event);
  return output;
}

function expectDetached(
  add: { mock: { calls: readonly (readonly unknown[])[] } },
  remove: { mock: { calls: readonly (readonly unknown[])[] } }
) {
  const subscriptions = add.mock.calls.filter(([type]) => type === "abort");
  expect(subscriptions).toHaveLength(1);
  for (const [type, listener] of subscriptions) {
    expect(remove.mock.calls.some(([removedType, removed]) => removedType === type && removed === listener)).toBe(true);
  }
}

describe("streamRun", () => {
  it("yields two-tool message tokens, tool calls/results, steps and final in runtime order", async () => {
    const audit: string[] = [];
    const { app, executed } = twoToolFixture(audit);
    const external = new AbortController();
    const add = vi.spyOn(external.signal, "addEventListener");
    const remove = vi.spyOn(external.signal, "removeEventListener");
    const run = vi.spyOn(app, "run");
    const stream = streamRun(app, "worker", "go", { ...hooks(audit), signal: external.signal });
    expect(run).not.toHaveBeenCalled(); // Starting the iterator, not constructing it, starts the run.
    const events = await collect(stream);
    expect(run).toHaveBeenCalledTimes(1);
    expect(executed).toEqual(["first", "second"]);
    expect(events.map(label)).toEqual([...audit, "final"]);
    expect(events.filter((event) => event.channel === "message" && event.event.kind === "model.stream.delta")
      .map((event) => event.channel === "message" ? event.event.content : undefined)).toEqual(["Checking.", "All ", "done."]);
    expect(events.filter((event) => event.channel === "tool" && event.kind === "call")).toHaveLength(2);
    expect(events.filter((event) => event.channel === "tool" && event.kind === "result")).toHaveLength(2);
    expect(events.some((event) => event.channel === "step")).toBe(true);
    expect(events.at(-1)).toMatchObject({ channel: "final", output: { content: "All done." } });
    expectDetached(add, remove);
    expect(reportToolProgress("outside the completed run")).toBe(false);
  });

  it("places reported tool progress between its call and result", async () => {
    const { app, heard } = twoToolFixture();
    const events = await collect(streamRun(app, "worker", "go"));
    const timeline = events.map(label);
    for (const [index, call] of calls.entries()) {
      const progress = timeline.indexOf(`progress:${call.name}`);
      expect(progress).toBeGreaterThan(timeline.indexOf(`call:${call.id}`));
      expect(progress).toBeLessThan(timeline.indexOf(`result:${call.id}`));
      expect(events.filter((event) => event.channel === "progress")[index])
        .toEqual({ channel: "progress", update: { tool: call.name, done: 1, total: 1 } });
    }
    expect(heard).toEqual([true, true]);
  });

  it("ends cleanly with an interrupt and resumable checkpoint on an approval pause", async () => {
    const pause = new Error("Waiting for fixture approval.");
    let approved = false;
    const { app, executed } = twoToolFixture([], true, {
      approveTool() { if (!approved) throw pause; return { approved: true }; }
    });
    const checkpoint = vi.fn();
    const events = await collect(streamRun(app, "worker", "go", { onToolApprovalPending: checkpoint }));
    expect(executed).toEqual([]);
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.channel === "interrupt")).toHaveLength(1);
    expect(events.some((event) => event.channel === "final")).toBe(false);
    const interrupted = events.at(-1)!;
    expect(interrupted.channel).toBe("interrupt");
    if (interrupted.channel !== "interrupt") throw new Error("Missing interrupt.");
    expect(interrupted.error).toBe(pause);
    expect(interrupted.turn).toBe(checkpoint.mock.calls[0]![0]);
    expect(interrupted.context.agent.id).toBe("worker");
    approved = true;
    const resumed = await collect(streamRun(app, "worker", "go", {
      pendingToolTurn: interrupted.turn, receiptCarry: interrupted.turn.receiptCarry
    }));
    expect(executed).toEqual(["first", "second"]);
    expect(resumed.at(-1)).toMatchObject({ channel: "final", output: { content: "All done." } });
  });

  it.each(["options", "input"] as const)("aborts and detaches listeners when the consumer breaks early (%s signal)", async (location) => {
    const external = new AbortController();
    const ignored = new AbortController();
    const add = vi.spyOn(external.signal, "addEventListener");
    const remove = vi.spyOn(external.signal, "removeEventListener");
    const closed = deferred();
    let signal: AbortSignal | undefined;
    const provider: ModelProvider = {
      id: "cancel-fixture", supports: ["text"],
      async generate() { throw new Error("Unexpected generate."); },
      async *stream(request) {
        signal = request.signal;
        try {
          yield { kind: "model.stream.delta", content: "first" };
          if (!signal!.aborted) {
            await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
          }
          signal!.throwIfAborted();
        } finally { closed.resolve(); }
      }
    };
    const app = appFor(provider);
    const stream = location === "input"
      ? streamRun(app, "worker", { input: "go", signal: external.signal })
      : streamRun(app, "worker", { input: "go", signal: ignored.signal }, { signal: external.signal });
    for await (const event of stream) {
      if (event.channel === "message" && event.event.kind === "model.stream.delta") break;
    }
    expect(signal?.aborted).toBe(true);
    expect(external.signal.aborted).toBe(false);
    expect(ignored.signal.aborted).toBe(false);
    expectDetached(add, remove);
    await closed.promise;
    expect(await stream[Symbol.asyncIterator]().next()).toEqual({ done: true, value: undefined });
    expect(reportToolProgress("outside the cancelled run")).toBe(false);
  });

  it("throws the identical run error after yielding already emitted events", async () => {
    const failure = new Error("Fixture provider failed.");
    const provider: ModelProvider = {
      id: "throw-fixture", supports: ["text"],
      async generate() { throw failure; },
      async *stream() { yield { kind: "model.stream.delta", content: "before failure" }; throw failure; }
    };
    const external = new AbortController();
    const add = vi.spyOn(external.signal, "addEventListener");
    const remove = vi.spyOn(external.signal, "removeEventListener");
    const events: RunStreamEvent[] = [];
    const consume = async () => {
      for await (const event of streamRun(appFor(provider), "worker", "go", { signal: external.signal })) events.push(event);
    };
    await expect(consume()).rejects.toBe(failure);
    expect(events).toContainEqual(expect.objectContaining({ channel: "message",
      event: expect.objectContaining({ kind: "model.stream.delta", content: "before failure" }) }));
    expect(events.some((event) => event.channel === "final" || event.channel === "interrupt")).toBe(false);
    expectDetached(add, remove);
  });

  it("preserves the caller tool-result directive and injected messages", async () => {
    const { app } = twoToolFixture();
    const seen: string[] = [];
    const events = await collect(streamRun(app, "worker", "go", {
      onToolResult(result) {
        seen.push(result.id);
        return { action: "finalize", messages: { role: "user", content: `Keep ${result.id}` } };
      }
    }));
    expect(seen).toEqual(["call-a", "call-b"]);
    const final = events.at(-1)!;
    if (final.channel !== "final") throw new Error("Missing final output.");
    expect(final.output.messages).toContainEqual({ role: "user", content: "Keep call-a" });
    expect(final.output.messages).toContainEqual({ role: "user", content: "Keep call-b" });
  });

  it("propagates checkpoint-hook failures instead of converting them into interrupts", async () => {
    const failure = new Error("Checkpoint unavailable.");
    const { app } = twoToolFixture([], true, { approveTool() { throw new Error("Pause."); } });
    const events: RunStreamEvent[] = [];
    const consume = async () => {
      for await (const event of streamRun(app, "worker", "go", { onToolApprovalPending() { throw failure; } })) events.push(event);
    };
    await expect(consume()).rejects.toBe(failure);
    expect(events.some((event) => event.channel === "interrupt" || event.channel === "final")).toBe(false);
  });

  it("forwards external cancellation while waiting without leaking its abort listener", async () => {
    const entered = deferred();
    const external = new AbortController();
    const failure = new Error("Caller stopped.");
    const add = vi.spyOn(external.signal, "addEventListener");
    const remove = vi.spyOn(external.signal, "removeEventListener");
    const provider: ModelProvider = { id: "waiting-fixture", supports: ["text"],
      async generate() { entered.resolve(); return new Promise<never>(() => {}); } };
    const consuming = collect(streamRun(appFor(provider), "worker", "go", { signal: external.signal }));
    const rejection = expect(consuming).rejects.toBe(failure);
    await entered.promise;
    external.abort(failure);
    await rejection;
    expectDetached(add, remove);
  });

  it("isolates progress between concurrent runs of the same app", async () => {
    const bothEntered = deferred();
    let arrivals = 0;
    const provider: ModelProvider = { id: "concurrent-fixture", supports: ["text"],
      async generate(request) {
        return request.messages.some((message) => message.role === "tool")
          ? { content: "done" } : { content: "", toolCalls: [calls[0]!] };
      }
    };
    const tool: ToolDefinition = { name: "first", description: "Progress fixture.",
      inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true },
      async execute(_input, context) {
        if (++arrivals === 2) bothEntered.resolve();
        await bothEntered.promise;
        reportToolProgress({ owner: context.metadata?.owner ?? "missing" });
        return "done";
      }
    };
    const app = appFor(provider, [tool]);
    const [left, right] = await Promise.all(["left", "right"].map((owner) =>
      collect(streamRun(app, "worker", "go", { metadata: { owner } }))));
    expect(left!.filter((event) => event.channel === "progress"))
      .toEqual([{ channel: "progress", update: { owner: "left" } }]);
    expect(right!.filter((event) => event.channel === "progress"))
      .toEqual([{ channel: "progress", update: { owner: "right" } }]);
  });

  it("return() with a pending next() aborts a run whose provider waits for cancellation, and both settle", async () => {
    const entered = deferred();
    const closed = deferred();
    const external = new AbortController();
    const add = vi.spyOn(external.signal, "addEventListener");
    const remove = vi.spyOn(external.signal, "removeEventListener");
    let signal: AbortSignal | undefined;
    const provider: ModelProvider = {
      id: "pending-next-fixture", supports: ["text"],
      async generate() { throw new Error("Unexpected generate."); },
      async *stream(request) {
        signal = request.signal;
        try {
          entered.resolve();
          if (!signal!.aborted) {
            await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
          }
          signal!.throwIfAborted();
        } finally { closed.resolve(); }
      }
    };
    const stream = streamRun(appFor(provider), "worker", "go", { signal: external.signal });
    expect(await stream.next()).toMatchObject({ done: false,
      value: { channel: "message", event: { kind: "model.stream.started" } } });
    await entered.promise;
    const next = stream.next();
    const returned = stream.return(undefined);
    try {
      expect(signal?.aborted).toBe(true);
      expect(external.signal.aborted).toBe(false);
      expectDetached(add, remove);
      await expect(next).resolves.toEqual({ done: true, value: undefined });
      await expect(returned).resolves.toEqual({ done: true, value: undefined });
      await closed.promise;
    } finally {
      external.abort();
      await Promise.allSettled([next, returned, closed.promise]);
    }
  });
});

describe("getStreamWriter in streamWorkflow's custom mode", () => {
  // Synthetic nodes: `report` writes through the writer, in the root graph and inside a child graph.
  const writing: ToolDefinition = {
    name: "writer_tool", description: "Writes two chunks through the stream writer.", inputSchema: { type: "object", properties: {} },
    annotations: { readOnly: true },
    execute() { const write = getStreamWriter(); const first = write({ step: 1 }); const second = write("two"); return { first, second }; }
  };
  const root = () => defineWorkflow({ name: "Root", steps: [inputStep("input"), toolStep("report", writing, { arguments: {} }), outputStep("output")] });
  const nested = () => defineWorkflow({ name: "Outer", steps: [
    inputStep("input"),
    subworkflowStep("inner", defineWorkflow({ name: "Inner", steps: [inputStep("start"), toolStep("deep", writing, { arguments: {} }), outputStep("end")] })),
    outputStep("output")
  ] });
  const app = () => createOmega({ providers: [], agents: [], tools: [], trace: new InMemoryTraceSink() });
  const gather = async <T>(stream: AsyncIterable<T>) => { const out: T[] = []; for await (const item of stream) out.push(item); return out; };

  it("is exported from the package root", () => {
    expect(typeof getStreamWriter).toBe("function");
    expect(getStreamWriter()({ a: 1 })).toBe(false);
  });

  it("feeds custom mode from a tool node, as reportToolProgress does", async () => {
    const chunks = await gather(streamWorkflow(app(), root(), "go", { streamMode: "custom" }));
    expect(chunks).toEqual([{ step: 1 }, "two"]);
  });

  it("names the emitting node and its path on a listed mode's chunk", async () => {
    const chunks = await gather(streamWorkflow(app(), root(), "go", { streamMode: ["custom"] }));
    expect(chunks).toEqual([
      { mode: "custom", chunk: { step: 1 }, path: [], nodeId: "report" },
      { mode: "custom", chunk: "two", path: [], nodeId: "report" }
    ]);
  });

  it("names the enclosing graphs of a nested graph's node", async () => {
    const chunks = await gather(streamWorkflow(app(), nested(), "go", { streamMode: ["custom"] }));
    expect(chunks.map(({ chunk, path, nodeId }) => ({ chunk, path, nodeId }))).toEqual([
      { chunk: { step: 1 }, path: ["inner"], nodeId: "deep" },
      { chunk: "two", path: ["inner"], nodeId: "deep" }
    ]);
  });

  it("attributes reportToolProgress the same way", async () => {
    const reporter: ToolDefinition = { name: "rep", description: "Reports.", inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true },
      execute() { reportToolProgress("half"); return "ok"; } };
    const wf = defineWorkflow({ name: "Rep", steps: [inputStep("input"), toolStep("r", reporter, { arguments: {} }), outputStep("output")] });
    const chunks = await gather(streamWorkflow(app(), wf, "go", { streamMode: ["custom"] }));
    expect(chunks).toEqual([{ mode: "custom", chunk: "half", path: [], nodeId: "r" }]);
  });

  it("keeps the caller's stepHooks, inherited ones included, and still calls its onToolNodeProgress", async () => {
    const heard: unknown[] = [], seen: string[] = [];
    const base = { beforeNode(ctx: { node: { id: string } }) { seen.push(ctx.node.id); } };
    const stepHooks = Object.assign(Object.create(base) as typeof base, { onToolNodeProgress(_ctx: unknown, update: unknown) { heard.push(update); } });
    const chunks = await gather(streamWorkflow(app(), root(), "go", { streamMode: ["custom"], stepHooks }));
    expect(chunks.map((chunk) => chunk.chunk)).toEqual([{ step: 1 }, "two"]);
    expect(heard).toEqual([{ step: 1 }, "two"]);
    expect(seen).toContain("report");
  });

  it("streams only the root run's custom chunks with subgraphs: false, and the caller's hook still hears the nested ones", async () => {
    const heard: unknown[] = [];
    const stepHooks = { onToolNodeProgress(_ctx: unknown, update: unknown) { heard.push(update); } };
    expect(await gather(streamWorkflow(app(), nested(), "go", { streamMode: ["custom"], subgraphs: false, stepHooks }))).toEqual([]);
    expect(await gather(streamWorkflow(app(), nested(), "go", { streamMode: "custom", subgraphs: false }))).toEqual([]);
    expect(heard).toEqual([{ step: 1 }, "two"]);
    // A map step's item runs are nested runs too.
    const mapped = defineWorkflow({ name: "Mapped", steps: [inputStep("input"), mapStep("items", defineWorkflow({ name: "Item", steps: [inputStep("start"), toolStep("deep", writing, { arguments: {} }), outputStep("end")] })), outputStep("output")] });
    expect(await gather(streamWorkflow(app(), mapped, ["a", "b"], { streamMode: ["custom"], subgraphs: false }))).toEqual([]);
    expect((await gather(streamWorkflow(app(), mapped, ["a", "b"], { streamMode: ["custom"] }))).map(({ path, nodeId }) => ({ path, nodeId })))
      .toEqual(Array.from({ length: 4 }, () => ({ path: ["items"], nodeId: "deep" })));
    // The root graph's own tool node still streams.
    expect(await gather(streamWorkflow(app(), root(), "go", { streamMode: ["custom"], subgraphs: false }))).toEqual([
      { mode: "custom", chunk: { step: 1 }, path: [], nodeId: "report" },
      { mode: "custom", chunk: "two", path: [], nodeId: "report" }
    ]);
  });

  it("runs with frozen stepHooks that define onToolNodeProgress", async () => {
    const heard: unknown[] = [];
    const stepHooks = Object.freeze({ onToolNodeProgress(_ctx: unknown, update: unknown) { heard.push(update); } });
    const chunks = await gather(streamWorkflow(app(), root(), "go", { streamMode: ["custom"], stepHooks }));
    expect(chunks.map((chunk) => chunk.chunk)).toEqual([{ step: 1 }, "two"]);
    expect(heard).toEqual([{ step: 1 }, "two"]);
  });

  it("calls the caller's hook methods on the caller's own object", async () => {
    class Hooks {
      readonly #seen: string[] = [];
      beforeToolNode(ctx: { node: { id: string } }) { this.#seen.push(`before:${ctx.node.id}`); }
      afterToolNode(ctx: { node: { id: string } }) { this.#seen.push(`after:${ctx.node.id}`); }
      get seen(): readonly string[] { return this.#seen; }
    }
    const stepHooks = new Hooks();
    const chunks = await gather(streamWorkflow(app(), root(), "go", { streamMode: ["custom"], stepHooks: stepHooks as unknown as WorkflowStepHooks }));
    expect(chunks.map((chunk) => chunk.chunk)).toEqual([{ step: 1 }, "two"]);
    expect(stepHooks.seen).toEqual(["before:report", "after:report"]);
  });

  it("reads the scope a host installs with withStreamWriterScope", () => {
    expect(currentStreamWriterScope()).toBeUndefined();
    withStreamWriterScope({ nodeId: "n", path: ["g"] }, () => expect(currentStreamWriterScope()).toEqual({ nodeId: "n", path: ["g"] }));
  });
});

describe("getStreamWriter while a Studio attempt takes its writes", () => {
  const HOOK = Symbol.for("omega.studio.custom");
  const hosts = globalThis as unknown as Record<symbol, unknown>;
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  // Writes every 10 ms for 400 ms, the only sign of life a step with a 150 ms idle limit gives.
  const ticking: ToolDefinition = {
    name: "ticking", description: "Writes a tick every 10 ms.", inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true },
    async execute() { const write = getStreamWriter(); const until = performance.now() + 400; for (let tick = 0; performance.now() < until; tick += 1) { write({ tick }); await sleep(10); } return { ok: true }; }
  };
  const flow: AgentWorkflow = {
    id: "ticking-flow", name: "Ticking flow", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, { id: "slow", kind: "tool", config: { tool: "ticking", arguments: {}, timeout: { idleMs: 150 } } }, { id: "final", kind: "output" }],
    edges: [{ id: "input-slow", source: "input", target: "slow" }, { id: "slow-final", source: "slow", target: "final" }]
  };

  it("still restarts the step's idle time and reaches the caller's onToolNodeProgress", async () => {
    const taken: unknown[] = [], heard: unknown[] = [];
    const had = Object.hasOwn(hosts, HOOK), previous = hosts[HOOK];
    hosts[HOOK] = (_name: string, data: unknown) => { taken.push(data); return true; };
    try {
      const app = createOmega({ providers: [], agents: [], tools: [ticking], trace: new InMemoryTraceSink() });
      const runner = new AgentWorkflowRunner({ runtime: app.runtime, stepHooks: { onToolNodeProgress(_ctx, update) { heard.push(update); } } });
      const run = await runner.run(flow, { input: "x" });
      expect(run.steps.find((step) => step.nodeId === "slow")).toMatchObject({ status: "succeeded" });
      expect(run.status).toBe("succeeded");
      expect(taken.length).toBeGreaterThan(5);
      expect(heard).toEqual(taken);
    } finally {
      if (had) hosts[HOOK] = previous; else Reflect.deleteProperty(hosts, HOOK);
    }
  });
});
