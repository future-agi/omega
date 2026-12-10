import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  DurableRunController,
  InMemoryDurableRunStore,
  InMemoryRealtimeEventSink,
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentWorkflowStreamEventToJson,
  defineTool,
  type AgentSpec,
  type AgentWorkflow,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type ModelProvider,
  type ModelResponse,
  type ModelStreamEvent
} from "./index.js";
import { createOmega, modelRouter } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";

// Core masks a configured key in model, step and stop-reason error text before the run event or record is built, so
// every sink that stores the event, the step record, a checkpoint or the run's result receives `[redacted]` in its place.
// Synthetic in-process fixtures only: no endpoint is contacted, every wait is zero.

const KEY_ENV = "OMEGA_TEST_PROVIDER_API_KEY";
const KEY = ["omtk", "synthetic", "7Qw2Lp9Zx4Rv8Nc3"].join("-");
const MASKED = "[redacted]";

const writer: AgentSpec = { id: "writer", name: "Writer", model: "errmask-model", instructions: "Answer.", memory: false };

/** One failing agent step; `loop` adds a loop edge so the run carries a `stopReason`. */
function graph(loop = false): AgentWorkflow {
  return {
    id: "errmask-flow",
    name: "Error text mask",
    nodes: [{ id: "call", kind: "agent", config: { agentId: writer.id, retry: { maxAttempts: 1, backoffMs: 0 } } }],
    edges: loop ? [{ id: "again", source: "call", target: "call", loop: { until: { path: "output.done", equals: true }, maxPasses: 2 } }] : [],
    entryNodeIds: ["call"],
    outputNodeId: "call"
  };
}

interface Captured {
  readonly run: AgentWorkflowRunOutput;
  readonly events: AgentWorkflowStreamEvent[];
  readonly trace: InMemoryTraceSink;
}

function stored(captured: Captured): string {
  return JSON.stringify({
    events: captured.events.map((event) => agentWorkflowStreamEventToJson(event, true)),
    trace: captured.trace.events,
    run: captured.run
  });
}

/** A runtime whose `run` throws `message` from the agent step: the runtime-to-step catcher seam. */
async function stepThrows(message: string, loop = false): Promise<Captured> {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry(), tools: new ToolRegistry(), trace });
  vi.spyOn(runtime, "run").mockImplementation(async () => { throw new Error(message); });
  const events: AgentWorkflowStreamEvent[] = [];
  const runner = new AgentWorkflowRunner({ runtime, agents: [writer], journal: false, onEvent: (event) => { events.push(event); } });
  const run = await runner.run(graph(loop), { input: "hello" });
  return { run, events, trace };
}

/** A streaming model provider whose stream fails with `message`. */
async function modelFails(message: string): Promise<Captured> {
  const provider: ModelProvider = {
    id: writer.model,
    supports: ["text"],
    async generate(): Promise<ModelResponse> { throw new Error(message); },
    // eslint-disable-next-line require-yield
    async *stream(): AsyncIterable<ModelStreamEvent> { throw new Error(message); }
  };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace });
  const events: AgentWorkflowStreamEvent[] = [];
  const runner = new AgentWorkflowRunner({ runtime, agents: [writer], journal: false, onEvent: (event) => { events.push(event); } });
  const run = await runner.run(graph(), { input: "hello" });
  return { run, events, trace };
}

/** A tool step whose tool throws `message`: the tool-error path. */
async function toolThrows(message: string): Promise<Captured> {
  const failing = defineTool({
    name: "errmask_lookup",
    description: "Fails with a fixture message.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (): Promise<never> => { throw new Error(message); }
  });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry(), tools: new ToolRegistry().register(failing), trace });
  const events: AgentWorkflowStreamEvent[] = [];
  const runner = new AgentWorkflowRunner({ runtime, journal: false, onEvent: (event) => { events.push(event); } });
  const workflow: AgentWorkflow = {
    id: "errmask-tool-flow", name: "Tool error mask",
    nodes: [{ id: "lookup", kind: "tool", config: { tool: failing.name, arguments: {} } }],
    edges: [], entryNodeIds: ["lookup"], outputNodeId: "lookup"
  };
  const run = await runner.run(workflow, { input: "hello" });
  return { run, events, trace };
}

function failedStep(captured: Captured, nodeId: string) {
  return captured.run.steps.find((step) => step.nodeId === nodeId && step.status === "failed");
}

function eventOf(captured: Captured, kind: AgentWorkflowStreamEvent["kind"]): AgentWorkflowStreamEvent | undefined {
  return captured.events.find((event) => event.kind === kind);
}

beforeEach(() => { vi.stubEnv(KEY_ENV, KEY); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); resetKnownSecretValuesSourcesForTests(); });

describe("known keys in model, step and stop-reason error text are masked before Core stores the event", () => {
  it("masks a key in a model call's failure text in every event and the stored step and run records", async () => {
    const captured = await modelFails(`upstream 401: key ${KEY} is not valid for this route`);
    expect(captured.run.status).toBe("failed");
    const all = stored(captured);
    expect(all).not.toContain(KEY);
    expect(all).toContain(`key ${MASKED} is not valid for this route`);
    const streamFailed = captured.events.find((event) => event.kind === "workflow.model.stream"
      && (event.modelStream as JsonObject | undefined)?.kind === "model.stream.failed");
    expect(streamFailed, "the failed model stream is emitted").toBeDefined();
    expect(String((streamFailed!.modelStream as JsonObject).error)).toContain(`key ${MASKED} is not valid`);
    expect(failedStep(captured, "call")?.error).toContain(`key ${MASKED} is not valid`);
    const traced = captured.trace.events.filter((event) => event.kind === "model.stream.failed" || event.kind === "workflow.model.stream");
    expect(traced.length).toBeGreaterThan(0);
    expect(JSON.stringify(traced)).toContain(MASKED);
  });

  it("masks a key in a failing agent step's thrown text in step.failed, the step record, checkpoints, workflow.failed and the run output", async () => {
    const captured = await stepThrows(`step could not reach ${KEY} at the gateway`);
    expect(captured.run.status).toBe("failed");
    expect(stored(captured)).not.toContain(KEY);
    const expected = `step could not reach ${MASKED} at the gateway`;
    expect(failedStep(captured, "call")?.error).toBe(expected);
    expect(eventOf(captured, "workflow.step.failed")?.error).toBe(expected);
    expect(eventOf(captured, "workflow.failed")?.error).toBe(expected);
    expect(captured.run.output).toEqual({ error: expected });
    const checkpoint = captured.run.checkpoints.find((item) => item.phase === "failed")!;
    expect(JSON.stringify(checkpoint)).toContain(expected);
    const traced = captured.trace.events.filter((event) => event.kind === "workflow.step.failed" || event.kind === "workflow.failed");
    expect(traced.map((event) => (event.data as JsonObject).error)).toEqual([expected, expected]);
  });

  it("masks a key in a stop reason built from the failure", async () => {
    const captured = await stepThrows(`loop step failed with ${KEY} in the body`, true);
    expect(captured.run.status).toBe("failed");
    expect(captured.run.stopReason?.kind).toBe("failed");
    expect(captured.run.stopReason?.message).toContain(`loop step failed with ${MASKED} in the body`);
    expect(captured.run.stopReason?.message).not.toContain(KEY);
    expect(stored(captured)).not.toContain(KEY);
  });

  it("masks a key in a step retry event's text", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry(), tools: new ToolRegistry(), trace });
    vi.spyOn(runtime, "run").mockImplementation(async () => { throw new Error(`transient ${KEY} failure`); });
    const events: AgentWorkflowStreamEvent[] = [];
    const runner = new AgentWorkflowRunner({ runtime, agents: [writer], journal: false, onEvent: (event) => { events.push(event); } });
    const workflow = graph();
    const retried: AgentWorkflow = { ...workflow, nodes: [{ ...workflow.nodes[0]!, config: { agentId: writer.id, retry: { maxAttempts: 2, backoffMs: 0 } } }] };
    const run = await runner.run(retried, { input: "hello" });
    const retry = events.find((event) => event.kind === "workflow.step.retrying");
    expect(retry?.error).toBe(`transient ${MASKED} failure`);
    expect(JSON.stringify({ events: events.map((event) => agentWorkflowStreamEventToJson(event, true)), trace: trace.events, run })).not.toContain(KEY);
  });

  it("keeps the tool-error path as it is: a tool error with the key is masked in the tool step's records", async () => {
    const captured = await toolThrows(`tool saw ${KEY} in its config`);
    expect(captured.run.status).toBe("failed");
    expect(stored(captured)).not.toContain(KEY);
    expect(failedStep(captured, "lookup")?.error).toContain(`tool saw ${MASKED} in its config`);
    const finished = captured.trace.events.find((event) => event.kind === "tool.finished");
    expect(String((finished?.data as JsonObject | undefined)?.error)).toContain(`tool saw ${MASKED} in its config`);
  });

  it("passes error text with no key through byte for byte", async () => {
    const text = "plain failure: café 💥 \"quoted\" %2F path\\with\\slashes";
    const captured = await stepThrows(text, true);
    expect(failedStep(captured, "call")?.error).toBe(text);
    expect(eventOf(captured, "workflow.step.failed")?.error).toBe(text);
    expect(eventOf(captured, "workflow.failed")?.error).toBe(text);
    expect(captured.run.output).toEqual({ error: text });
    expect(captured.run.stopReason?.message).toContain(`Failed: ${text}`);
  });

  it("withholds the whole error text when a credential value source is incomplete, as the tool path does", async () => {
    registerKnownSecretValuesSource(() => ({ values: [], complete: false }));
    const captured = await stepThrows("a failure whose sources cannot be checked", true);
    expect(captured.run.status).toBe("failed");
    expect(stored(captured)).not.toContain("a failure whose sources cannot be checked");
    expect(failedStep(captured, "call")?.error).toBe(MASKED);
    expect(eventOf(captured, "workflow.step.failed")?.error).toBe(MASKED);
    expect(eventOf(captured, "workflow.failed")?.error).toBe(MASKED);
    expect(captured.run.output).toEqual({ error: MASKED });
    const tool = await toolThrows("a tool failure whose sources cannot be checked");
    expect(failedStep(tool, "lookup")?.error).toBe(MASKED);
  });

  it("keeps the thrown error a caller catches as it was raised", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry(), tools: new ToolRegistry(), trace });
    const raised = new Error(`raw ${KEY} text`);
    vi.spyOn(runtime, "run").mockImplementation(async () => { throw raised; });
    const runner = new AgentWorkflowRunner({ runtime, agents: [writer], journal: false });
    await runner.run(graph(), { input: "hello" });
    expect(raised.message).toBe(`raw ${KEY} text`);
  });
});

describe("known keys in model failure text kept by a model router, a durable run and a realtime session", () => {
  it("masks a key in a model router's fallback failure text in the model.responded event", async () => {
    const brittle: ModelProvider = {
      id: "errmask-brittle",
      supports: ["text"],
      async generate(): Promise<ModelResponse> { throw new Error(`gateway rejected ${KEY} for this route`); }
    };
    const fallback: ModelProvider = {
      id: "errmask-fallback",
      supports: ["text"],
      async generate(): Promise<ModelResponse> { return { content: "fallback answer" }; }
    };
    const routed = modelRouter({ id: "errmask-router", providers: [brittle, fallback] });
    const trace = new InMemoryTraceSink();
    const app = createOmega({
      providers: [routed],
      agents: [{ id: "routed", name: "Routed", instructions: "Answer.", model: "errmask-router", memory: false }],
      trace
    });
    const output = await app.run("hello");
    expect(output.content).toBe("fallback answer");
    const responded = trace.events.filter((event) => event.kind === "model.responded");
    expect(responded.map((event) => (event.data.modelRouter as JsonObject).fallbackFailures)).toEqual([
      [`errmask-brittle: gateway rejected ${MASKED} for this route`]
    ]);
    expect(JSON.stringify(trace.events)).not.toContain(KEY);
  });

  it("masks a key in a durable run's stored error and its run.failed event", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry(), tools: new ToolRegistry(), autoTracing: false });
    const raised = new Error(`model call failed with ${KEY} in the body`);
    vi.spyOn(runtime, "run").mockImplementation(async () => { throw raised; });
    const store = new InMemoryDurableRunStore();
    const runs = new DurableRunController({ runtime, store, trace });
    const record = await runs.start(writer, { input: "hello" });
    expect(record.status).toBe("failed");
    expect(record.error).toBe(`model call failed with ${MASKED} in the body`);
    expect((await store.get(record.id))?.error).toBe(`model call failed with ${MASKED} in the body`);
    const failed = trace.events.find((event) => event.kind === "run.failed");
    expect(failed?.data.error).toBe(`model call failed with ${MASKED} in the body`);
    expect(JSON.stringify({ record, trace: trace.events })).not.toContain(KEY);
    expect(raised.message).toBe(`model call failed with ${KEY} in the body`);
  });

  it("masks a key in a realtime turn's failure text in the stored realtime.response.failed event", async () => {
    const provider: ModelProvider = {
      id: writer.model,
      supports: ["text"],
      async generate(): Promise<ModelResponse> { throw new Error(`realtime model refused ${KEY} as a credential`); }
    };
    const eventSink = new InMemoryRealtimeEventSink();
    const session = new OmegaRealtimeSession({
      agent: writer,
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry() }),
      sessionId: "errmask_realtime",
      turnHandling: { turnDetection: { mode: "manual" }, endpointing: { mode: "manual" }, interruption: { enabled: true, mode: "manual" } },
      eventSink
    });
    await session.appendInput("hello");
    const thrown = await session.commitTurn().then(() => undefined, (error: unknown) => error);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain(KEY);
    const stored = await eventSink.list("errmask_realtime");
    const failed = stored.find((event) => event.kind === "realtime.response.failed");
    expect(String((failed?.data as JsonObject | undefined)?.error)).toContain(`realtime model refused ${MASKED} as a credential`);
    expect(JSON.stringify(stored)).not.toContain(KEY);
  });
});
