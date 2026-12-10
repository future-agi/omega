import { describe, expect, it, vi } from "vitest";
import {
  agentStep, approvalStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, mapStep,
  outputStep, reportToolProgress, streamRun, streamWorkflow, subworkflowStep, toolStep, workflowInterrupt,
  type AgentSpec, type AgentWorkflowStreamEvent, type ModelProvider, type RunStreamEvent,
  type ToolCall, type ToolDefinition, type WorkflowStreamEvent
} from "./index.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture(provider?: ModelProvider, tools: ToolDefinition[] = []) {
  const scripted: ModelProvider = provider ?? {
    id: "workflow-stream-fixture", supports: ["text"],
    async generate() { return { content: "scripted answer" }; },
    async *stream() {
      yield { kind: "model.stream.delta", content: "scripted answer" };
      yield { kind: "model.stream.completed", response: { content: "scripted answer" } };
    }
  };
  const worker: AgentSpec = {
    id: "worker", name: "Worker", instructions: "Answer with the scripted response.",
    model: scripted.id, tools: tools.map((tool) => tool.name),
    sandbox: { mode: "none" }, learning: { mode: "off" }
  };
  return {
    worker,
    app: createOmega({ providers: [scripted], agents: [worker], tools, trace: new InMemoryTraceSink() })
  };
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function label(event: WorkflowStreamEvent): string {
  switch (event.channel) {
    case "step": return `step:${event.nodeId}:${event.status}`;
    case "state": return `state:${event.nodeId}`;
    case "checkpoint": return `checkpoint:${event.superstep}`;
    case "interrupt": return "interrupt";
    case "final": return "final";
  }
}

function runLabel(event: RunStreamEvent): string {
  switch (event.channel) {
    case "message": return event.event.kind;
    case "tool": return `tool:${event.kind}`;
    case "progress": return "progress";
    case "step": return "step";
    case "interrupt": return "interrupt";
    case "final": return "final";
  }
}

describe("streamWorkflow", () => {
  it("streams step, state and checkpoint events in runner order for a two-node workflow", async () => {
    const { app, worker } = fixture();
    // Explicit boundaries keep every emitted node and checkpoint visible in the expectations.
    const workflow = defineWorkflow({ name: "Two nodes", steps: [
      inputStep("input"), agentStep("first", worker), agentStep("second", worker), outputStep("output")
    ] });
    const observed: AgentWorkflowStreamEvent[] = [];
    const run = vi.spyOn(app, "runWorkflow");
    const stream = streamWorkflow(app, workflow, "go", { onEvent(event) { observed.push(event); } });
    expect(run).not.toHaveBeenCalled();
    const events = await collect(stream);
    expect(run).toHaveBeenCalledTimes(1);
    expect(events.map(label)).toEqual([
      "step:input:started", "step:input:succeeded", "state:input", "checkpoint:0",
      "step:first:started", "step:first:succeeded", "state:first", "checkpoint:1",
      "step:second:started", "step:second:succeeded", "state:second", "checkpoint:2",
      "step:output:started", "step:output:succeeded", "state:output", "checkpoint:3",
      "checkpoint:3", "final"
    ]);
    expect(events.every((event) => event.path.length === 0)).toBe(true);
    const finished = observed.filter((event) => event.kind === "workflow.step.finished");
    expect(finished).toHaveLength(4);
    expect(events.filter((event) => event.channel === "state")).toEqual(finished.map((event) => ({
      channel: "state", path: [], nodeId: event.nodeId, output: event.step!.output
    })));
    expect(events.filter((event) => event.channel === "checkpoint")).toEqual(
      observed.filter((event) => event.kind === "workflow.checkpointed").map(({ checkpoint }) => ({
        channel: "checkpoint", path: [], superstep: checkpoint!.superstep,
        completedNodeIds: checkpoint!.completedNodeIds, nextNodeIds: checkpoint!.nextNodeIds
      }))
    );
    expect(events.at(-1)).toMatchObject({ channel: "final", path: [], output: { status: "succeeded" } });
  });

  it("streams a nested workflow's events with their path", async () => {
    const { app, worker } = fixture();
    const leaf = defineWorkflow({ name: "Leaf", steps: [
      inputStep("input"), agentStep("answer", worker), outputStep("output")
    ] });
    const middle = defineWorkflow({ name: "Middle", steps: [
      inputStep("input"), subworkflowStep("inner", leaf), outputStep("output")
    ] });
    const workflow = defineWorkflow({ name: "Root", steps: [
      inputStep("input"), mapStep("items", middle, { maxConcurrency: 2 }), outputStep("output")
    ] });
    const events = await collect(streamWorkflow(app, workflow, ["one", "two"]));
    const leaves = events.filter((event) => event.channel === "state" && event.nodeId === "answer");
    expect(leaves).toHaveLength(2);
    expect(leaves.map((event) => event.path)).toEqual([["items", "inner"], ["items", "inner"]]);
    expect(events.filter((event) => event.channel === "state" && event.nodeId === "inner")
      .map((event) => event.path)).toEqual([["items"], ["items"]]);
    expect(events.find((event) => event.channel === "state" && event.nodeId === "items")?.path).toEqual([]);
    // Each leaf emits three node checkpoints plus its finished checkpoint, for each of two items.
    expect(events.filter((event) => event.channel === "checkpoint" && event.path.join("/") === "items/inner")).toHaveLength(8);
    expect(events.filter((event) => event.channel === "final")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ channel: "final", path: [], output: { status: "succeeded" } });
    const originalEvents: AgentWorkflowStreamEvent[] = [];
    await app.runWorkflow(workflow, ["one"], { onEvent(event) { originalEvents.push(event); } });
    // The app's own onEvent gets the child events too (subgraphs is on by default); path tells them apart.
    const rootEvents = originalEvents.filter((event) => event.path?.length === 0);
    expect(rootEvents.length).toBeGreaterThan(0);
    expect(rootEvents.every((event) => event.workflowId === workflow.workflow.id)).toBe(true);
    expect(originalEvents.filter((event) => (event.path?.length ?? 0) > 0).every((event) => event.workflowId !== workflow.workflow.id)).toBe(true);
    expect(originalEvents.length).toBeGreaterThan(rootEvents.length);
  });

  it("stops at an approval-paused node with an interrupt event", async () => {
    const { app, worker } = fixture();
    const workflow = defineWorkflow({ name: "Approval", steps: [
      inputStep("input"), approvalStep("approve"), agentStep("later", worker), outputStep("output")
    ] });
    const events = await collect(streamWorkflow(app, workflow, "go"));
    expect(events.map(label)).toEqual([
      "step:input:started", "step:input:succeeded", "state:input", "checkpoint:0",
      "step:approve:started", "interrupt", "checkpoint:1", "final"
    ]);
    expect(events.find((event) => event.channel === "interrupt")).toMatchObject({
      channel: "interrupt", path: [], nodeId: "approve", event: { kind: "workflow.step.waiting", step: { status: "waiting" } }
    });
    expect(events.some((event) => "nodeId" in event && event.nodeId === "later")).toBe(false);
    expect(events.at(-1)).toMatchObject({ channel: "final", output: { status: "waiting" } });
    const breakpointWorkflow = defineWorkflow({ name: "Breakpoint", steps: [inputStep("first"), outputStep("later")] });
    const paused = await collect(streamWorkflow(app, breakpointWorkflow, "go", { breakpoints: { after: ["first"] } }));
    expect(paused.filter((event) => event.channel === "interrupt")).toHaveLength(1);
    expect(paused.at(-1)).toMatchObject({ channel: "final", output: { status: "waiting" } });
  });

  it("an interrupting tool step emits an interrupt channel event with kind workflow.step.waiting", async () => {
    const ask: ToolDefinition = {
      name: "ask_person", description: "Ask a person before going on.", inputSchema: { type: "object", properties: {} },
      execute: () => ({ answer: workflowInterrupt({ ask: "Go on?" }) })
    };
    const { app, worker } = fixture(undefined, [ask]);
    const workflow = defineWorkflow({ name: "Tool interrupt", steps: [
      inputStep("input"), toolStep("ask", "ask_person"), agentStep("later", worker), outputStep("output")
    ] });
    const events = await collect(streamWorkflow(app, workflow, "go"));
    expect(events.find((event) => event.channel === "interrupt")).toMatchObject({
      channel: "interrupt", nodeId: "ask", event: { kind: "workflow.step.waiting", step: { status: "waiting", waiting: { interrupt: true, input: { ask: "Go on?" } } } }
    });
    expect(events.some((event) => "nodeId" in event && event.nodeId === "later")).toBe(false);
    expect(events.at(-1)).toMatchObject({ channel: "final", output: { status: "waiting" } });
  });

  it("channels filters to the requested channels only", async () => {
    const { app, worker } = fixture();
    const workflow = defineWorkflow({ name: "Filtered", steps: [
      inputStep("input"), agentStep("answer", worker), outputStep("output")
    ] });
    const hook = vi.fn();
    const workflowEvents = await collect(streamWorkflow(app, workflow, "go", { channels: ["state"], onEvent: hook }));
    expect(workflowEvents).toHaveLength(3);
    expect(workflowEvents).toMatchObject([
      { channel: "state", path: [], nodeId: "input" },
      { channel: "state", path: [], nodeId: "answer" },
      { channel: "state", path: [], nodeId: "output" }
    ]);
    expect(hook.mock.calls.some(([event]) => event.kind === "workflow.checkpointed")).toBe(true);
    const modelHook = vi.fn();
    const runEvents = await collect(streamRun(app, "worker", "go", { channels: ["final"], onModelStreamEvent: modelHook }));
    expect(runEvents).toHaveLength(1);
    expect(runEvents[0]).toMatchObject({ channel: "final", output: { content: "scripted answer" } });
    expect(modelHook).toHaveBeenCalled();
    expect(await collect(streamWorkflow(app, workflow, "go", { channels: [] }))).toEqual([]);
    expect(await collect(streamRun(app, "worker", "go", { channels: [] }))).toEqual([]);
  });

  it("return() with a pending next() aborts the workflow run", async () => {
    const started = deferred(), settled = deferred();
    let signal: AbortSignal | undefined;
    const provider: ModelProvider = {
      id: "workflow-cancel-fixture", supports: ["text"],
      async generate() { throw new Error("Expected the streaming provider."); },
      async *stream(request) {
        signal = request.signal;
        started.resolve();
        try {
          if (!signal!.aborted) await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
          signal!.throwIfAborted();
          yield { kind: "model.stream.completed", response: { content: "unreachable" } };
        } finally { settled.resolve(); }
      }
    };
    const { app, worker } = fixture(provider);
    const workflow = defineWorkflow({ name: "Cancelled", steps: [agentStep("slow", worker)] });
    const external = new AbortController();
    const add = vi.spyOn(external.signal, "addEventListener"), remove = vi.spyOn(external.signal, "removeEventListener");
    const stream = streamWorkflow(app, workflow, "go", { signal: external.signal, channels: ["final"] });
    const pending = stream.next();
    await started.promise;
    const returned = stream.return(undefined);
    expect(signal?.aborted).toBe(true);
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(await returned).toEqual({ done: true, value: undefined });
    await settled.promise;
    expect(external.signal.aborted).toBe(false);
    const listeners = add.mock.calls.filter(([type]) => type === "abort");
    expect(listeners).toHaveLength(1);
    expect(remove.mock.calls.some(([type, listener]) => type === "abort" && listener === listeners[0]![1])).toBe(true);
  });

  it("streamRun keeps its existing channel sequence (regression)", async () => {
    const call: ToolCall = { id: "call", name: "progress", arguments: {} };
    const provider: ModelProvider = {
      id: "workflow-agent-regression", supports: ["text"],
      async generate() { throw new Error("Expected the streaming provider."); },
      async *stream(request) {
        if (!request.messages.some((message) => message.role === "tool")) {
          yield { kind: "model.stream.delta", content: "working" };
          yield { kind: "model.stream.tool_call", toolCall: call };
          yield { kind: "model.stream.completed", response: { content: "working", toolCalls: [call] } };
        } else {
          yield { kind: "model.stream.delta", content: "done" };
          yield { kind: "model.stream.completed", response: { content: "done" } };
        }
      }
    };
    const tool: ToolDefinition = {
      name: call.name, description: "Reports deterministic progress.", inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true }, execute() { reportToolProgress({ done: 1 }); return "result"; }
    };
    const { app } = fixture(provider, [tool]);
    const audit: string[] = [];
    const events = await collect(streamRun(app, "worker", "go", {
      onModelStreamEvent(event) { audit.push(event.kind === "model.stream.tool_call" ? "tool:stream" : event.kind); },
      onToolPlan() { audit.push("tool:call"); },
      onToolResult() { audit.push("progress", "tool:result"); },
      onTurnCommitted() { audit.push("step"); }
    }));
    expect(events.map(runLabel)).toEqual([...audit, "final"]);
    expect(events.filter((event) => event.channel === "progress")).toEqual([{ channel: "progress", update: { done: 1 } }]);
    expect(events.at(-1)).toMatchObject({ channel: "final", output: { content: "done" } });
  });
});
