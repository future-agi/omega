// Step idle timeouts, the typed timeout error and the run input's `drain` signal. Deterministic tools and a
// scripted provider only; every tool settles within 300 ms so a run that ignores the new options still ends.
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createOmega,
  defineTool,
  reportToolProgress,
  validateAgentWorkflow,
  workflowRunBreakpointPause,
  workflowRunRecord,
  type AgentWorkflow,
  type ModelProvider
} from "./index.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface TimeoutErrorShape extends Error {
  readonly code: string;
  readonly nodeId: string;
  readonly kind: "run" | "idle";
  readonly elapsedMs: number;
  readonly timeoutMs: number;
}
type TimeoutErrorClass = new (nodeId: string, kind: "run" | "idle", elapsedMs: number, timeoutMs: number) => TimeoutErrorShape;

async function timeoutErrorClass(): Promise<TimeoutErrorClass> {
  const exported = await import(/* @vite-ignore */ "./index.js") as Record<string, unknown>;
  expect(typeof exported.WorkflowNodeTimeoutError).toBe("function");
  return exported.WorkflowNodeTimeoutError as TimeoutErrorClass;
}

const emptySchema = { type: "object", properties: {} } as const;

function toolsRuntime(events: { calls: string[]; aborted: Record<string, boolean>; onCall?: (name: string) => void }, providers = new ProviderRegistry().register(new EchoModelProvider())): OmegaRuntime {
  const quiet = defineTool({
    name: "quiet", description: "Sleeps, then returns.", inputSchema: { type: "object", properties: { ms: { type: "number" } } },
    async execute(input: { ms?: number }) { events.calls.push("quiet"); await sleep(input.ms ?? 200); return { ok: true }; }
  });
  const chatty = defineTool({
    name: "chatty", description: "Reports progress every 10 ms.", inputSchema: { type: "object", properties: { ms: { type: "number" } } },
    async execute(input: { ms?: number }) {
      events.calls.push("chatty");
      const until = performance.now() + (input.ms ?? 200);
      for (let tick = 0; performance.now() < until; tick += 1) { reportToolProgress({ tick }); await sleep(10); }
      return { ok: true };
    }
  });
  return new OmegaRuntime({ providers, tools: new ToolRegistry().register(quiet).register(chatty) });
}

const fresh = () => ({ calls: [] as string[], aborted: {} as Record<string, boolean> });

const stepFlow = (config: Record<string, unknown>, tool = "quiet", ms = 200): AgentWorkflow => ({
  id: "timeout-flow", name: "Timeout flow", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "slow", kind: "tool", config: { tool, arguments: { ms }, ...config } },
    { id: "final", kind: "output" }
  ],
  edges: [{ id: "input-slow", source: "input", target: "slow" }, { id: "slow-final", source: "slow", target: "final" }]
});

const slowStep = (run: { steps: readonly { nodeId: string }[] }) => run.steps.find((step) => step.nodeId === "slow");

describe("workflow step idle timeout", () => {
  it("idle timeout fails a silent step but not one that reports progress every 10ms", async () => {
    const silent = await new AgentWorkflowRunner({ runtime: toolsRuntime(fresh()) }).run(stepFlow({ timeout: { idleMs: 50 } }, "quiet", 200), { input: "x" });
    expect(silent.status).toBe("failed");
    expect(slowStep(silent)).toMatchObject({ status: "failed", error: "Workflow node slow made no progress for 50 ms." });
    const lively = await new AgentWorkflowRunner({ runtime: toolsRuntime(fresh()) }).run(stepFlow({ timeout: { idleMs: 50 } }, "chatty", 200), { input: "x" });
    expect(lively.status).toBe("succeeded");
  });

  it("run timeout still caps a step that reports progress", async () => {
    const run = await new AgentWorkflowRunner({ runtime: toolsRuntime(fresh()) }).run(stepFlow({ timeout: { runMs: 60, idleMs: 50 } }, "chatty", 250), { input: "x" });
    expect(run.status).toBe("failed");
    expect(slowStep(run)).toMatchObject({ status: "failed", error: "Workflow node slow timed out after 60 ms." });
  });

  it("an agent step's model stream events reset the idle timer", async () => {
    const provider = (gapMs: number, deltas: number): ModelProvider => ({
      id: "scripted-stream", supports: ["text"],
      async generate() { return { content: "done" }; },
      async *stream() {
        yield { kind: "model.stream.started" };
        for (let index = 0; index < deltas; index += 1) { await sleep(gapMs); yield { kind: "model.stream.delta", content: "x" }; }
        yield { kind: "model.stream.completed", response: { content: "done" } };
      }
    });
    const flow = (config: Record<string, unknown>): AgentWorkflow => ({
      id: "agent-timeout", name: "Agent timeout", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "slow", kind: "agent", config: { agentId: "streamer", ...config } }, { id: "final", kind: "output" }],
      edges: [{ id: "input-slow", source: "input", target: "slow" }, { id: "slow-final", source: "slow", target: "final" }]
    });
    const agent = { id: "streamer", name: "Streamer", instructions: "Stream.", model: "scripted-stream" };
    const runWith = (gapMs: number, deltas: number) => new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(provider(gapMs, deltas)) }), agents: [agent]
    }).run(flow({ timeout: { idleMs: 50 } }), { input: "go" });
    const steady = await runWith(10, 20);
    expect(steady.status).toBe("succeeded");
    const silent = await runWith(200, 1);
    expect(silent.status).toBe("failed");
    expect(slowStep(silent)).toMatchObject({ status: "failed", error: "Workflow node slow made no progress for 50 ms." });
  });
});

describe("WorkflowNodeTimeoutError", () => {
  it("WorkflowNodeTimeoutError carries nodeId, kind, elapsedMs and timeoutMs, retryOn sees it and a retry runs the step again", async () => {
    const Timeout = await timeoutErrorClass();
    const seen: unknown[] = [];
    const events = fresh();
    const flow = stepFlow({ timeout: { idleMs: 50 }, maxAttempts: 2 });
    const slow = flow.nodes[1]!;
    const withRetryOn = { ...flow, nodes: [flow.nodes[0]!, { ...slow, retryOn: (error: unknown) => { seen.push(error); return true; } }, flow.nodes[2]!] } as AgentWorkflow;
    const run = await new AgentWorkflowRunner({ runtime: toolsRuntime(events) }).run(withRetryOn, { input: "x" });
    expect(run.status).toBe("failed");
    expect(seen.length).toBeGreaterThanOrEqual(1);
    const error = seen[0] as TimeoutErrorShape;
    expect(error).toBeInstanceOf(Timeout);
    expect(error).toMatchObject({ name: "WorkflowNodeTimeoutError", code: "workflow_node_timeout", nodeId: "slow", kind: "idle", timeoutMs: 50 });
    expect(error.elapsedMs).toBeGreaterThanOrEqual(45);
    expect(events.calls.filter((call) => call === "quiet")).toHaveLength(2);
    expect(slowStep(run)).toMatchObject({ attempts: 2 });
  });

  it("config.timeoutMs stays an alias for timeout.runMs with the same message", async () => {
    const Timeout = await timeoutErrorClass();
    const seen: unknown[] = [];
    const flow = stepFlow({ timeoutMs: 40, maxAttempts: 2 });
    const slow = flow.nodes[1]!;
    const withRetryOn = { ...flow, nodes: [flow.nodes[0]!, { ...slow, retryOn: (error: unknown) => { seen.push(error); return true; } }, flow.nodes[2]!] } as AgentWorkflow;
    const run = await new AgentWorkflowRunner({ runtime: toolsRuntime(fresh()) }).run(withRetryOn, { input: "x" });
    expect(slowStep(run)).toMatchObject({ status: "failed", error: "Workflow node slow timed out after 40 ms." });
    expect(seen[0]).toBeInstanceOf(Timeout);
    expect(seen[0]).toMatchObject({ kind: "run", timeoutMs: 40 });
  });

  it("an invalid config.timeout is a validation error", () => {
    const message = "timeout must be a positive number of milliseconds or { runMs?, idleMs? } with positive numbers.";
    for (const timeout of [{ idleMs: 0 }, {}, { runMs: 10, extra: 1 }, -5]) {
      const issues = validateAgentWorkflow(stepFlow({ timeout })).filter((issue) => issue.severity === "error");
      expect(issues).toEqual([expect.objectContaining({ path: "$.nodes[1].config.timeout", message })]);
    }
    expect(validateAgentWorkflow(stepFlow({ timeout: { runMs: 10, idleMs: 5 } })).filter((issue) => issue.severity === "error")).toEqual([]);
    expect(validateAgentWorkflow(stepFlow({ timeout: 25 })).filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("a config.timeout above the 2147483647 ms timer limit is a validation error", () => {
    for (const timeout of [3_000_000_000, { idleMs: 2_147_483_648 }, { runMs: 10, idleMs: 3_000_000_000 }]) {
      const issues = validateAgentWorkflow(stepFlow({ timeout })).filter((issue) => issue.severity === "error");
      expect(issues).toEqual([expect.objectContaining({ path: "$.nodes[1].config.timeout" })]);
    }
    expect(validateAgentWorkflow(stepFlow({ timeout: { idleMs: 2_147_483_647 } })).filter((issue) => issue.severity === "error")).toEqual([]);
  });
});

function drainRuntime(drain: AbortController, events: { calls: string[]; aborted: Record<string, boolean> }): OmegaRuntime {
  const step = (name: string, fire: boolean) => defineTool({
    name, description: `Step ${name}.`, inputSchema: emptySchema,
    async execute(_input: unknown, context: { signal?: AbortSignal }) {
      events.calls.push(name);
      if (fire) drain.abort();
      await sleep(50);
      events.aborted[name] = context.signal?.aborted ?? false;
      return { ok: true, name };
    }
  });
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    tools: new ToolRegistry().register(step("a", true)).register(step("b", false)).register(step("c", false)).register(step("noop", false))
  });
}

const chainFlow = (firstTool = "a"): AgentWorkflow => ({
  id: "drain-flow", name: "Drain flow", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "a", kind: "tool", config: { tool: firstTool, arguments: {} } },
    { id: "b", kind: "tool", config: { tool: "b", arguments: {} } },
    { id: "final", kind: "output" }
  ],
  edges: [
    { id: "input-a", source: "input", target: "a" },
    { id: "a-b", source: "a", target: "b" },
    { id: "b-final", source: "b", target: "final" }
  ]
});

describe("workflow drain", () => {
  it("drain during a superstep lets the running step finish and returns a resumable waiting run marked drained", async () => {
    const drain = new AbortController();
    const events = fresh();
    const run = await new AgentWorkflowRunner({ runtime: drainRuntime(drain, events) }).run(chainFlow(), { input: "x", drain: drain.signal });
    expect(run.status).toBe("waiting");
    expect(run.steps.find((step) => step.nodeId === "a")).toMatchObject({ status: "succeeded" });
    expect(events.aborted.a).toBe(false);
    expect(events.calls).toEqual(["a"]);
    expect(run.steps.some((step) => step.nodeId === "b")).toBe(false);
    expect(run.checkpoints.at(-1)?.phase).toBe("after_superstep");
    expect(run.output).toMatchObject({ waiting: { kind: "breakpoint", drained: true, nextNodeIds: ["b"] } });
    expect(workflowRunBreakpointPause(run)).toBeDefined();
  });

  it("resume after a drain completes without rerunning finished steps", async () => {
    const drain = new AbortController();
    const events = fresh();
    const runner = new AgentWorkflowRunner({ runtime: drainRuntime(drain, events) });
    const first = await runner.run(chainFlow(), { input: "x", drain: drain.signal });
    expect(first.status).toBe("waiting");
    const resumed = await runner.resume(chainFlow(), { input: "x" }, { checkpoint: first.checkpoints.at(-1)! });
    expect(resumed.status).toBe("succeeded");
    expect(events.calls.filter((call) => call === "a")).toHaveLength(1);
    expect(events.calls).toContain("b");
  });

  it("a saved record of a drained run keeps no drain signal and resuming with its input completes", async () => {
    const drain = new AbortController();
    const events = fresh();
    const runner = new AgentWorkflowRunner({ runtime: drainRuntime(drain, events) });
    const input = { input: "x", drain: drain.signal };
    const first = await runner.run(chainFlow(), input);
    expect(first.status).toBe("waiting");
    const record = workflowRunRecord({ workflow: chainFlow(), input, run: first });
    expect(Object.hasOwn(record.input, "drain")).toBe(false);
    const resumed = await runner.resume(chainFlow(), { ...record.input }, { checkpoint: first.checkpoints.at(-1)! });
    expect(resumed.status).toBe("succeeded");
    expect(events.calls.filter((call) => call === "a")).toHaveLength(1);
    expect(events.calls).toContain("b");
  });

  it("a signal that fires with a drain at a superstep boundary ends the run failed", async () => {
    const drain = new AbortController();
    const signal = new AbortController();
    const events = fresh();
    const runner = new AgentWorkflowRunner({
      runtime: drainRuntime(new AbortController(), events),
      onEvent: (event) => {
        if (event.kind === "workflow.checkpointed") { drain.abort(); signal.abort(); }
      }
    });
    const run = await runner.run(chainFlow("noop"), { input: "x", drain: drain.signal, signal: signal.signal });
    expect(run.status).toBe("failed");
    expect(events.calls).toEqual([]);
  });

  it("a drain that fired before the run starts returns waiting with no step run", async () => {
    const drained = new AbortController();
    drained.abort();
    const events = fresh();
    const runner = new AgentWorkflowRunner({ runtime: drainRuntime(new AbortController(), events) });
    const run = await runner.run(chainFlow(), { input: "x", drain: drained.signal });
    expect(run.status).toBe("waiting");
    expect(run.output).toMatchObject({ waiting: { kind: "breakpoint", drained: true } });
    expect(run.steps.filter((step) => step.nodeId !== "input")).toEqual([]);
    expect(events.calls).toEqual([]);

    // A resume from a checkpoint with work left stops before it runs, too.
    const live = new AbortController();
    const prior = await new AgentWorkflowRunner({ runtime: drainRuntime(live, fresh()) }).run(chainFlow(), { input: "x", drain: live.signal });
    expect(prior.status).toBe("waiting");
    const resumeEvents = fresh();
    const resumed = await new AgentWorkflowRunner({ runtime: drainRuntime(new AbortController(), resumeEvents) })
      .resume(chainFlow(), { input: "x", drain: drained.signal }, { checkpoint: prior.checkpoints.at(-1)! });
    expect(resumed.status).toBe("waiting");
    expect(resumed.output).toMatchObject({ waiting: { kind: "breakpoint", drained: true, nextNodeIds: ["b"] } });
    expect(resumeEvents.calls).toEqual([]);

    // The app path forwards drain as well.
    const appEvents = fresh();
    const omega = createOmega({ runtime: drainRuntime(new AbortController(), appEvents) });
    const viaApp = await omega.runWorkflow(chainFlow(), { input: "x" }, { drain: drained.signal });
    expect(viaApp.status).toBe("waiting");
    expect(viaApp.output).toMatchObject({ waiting: { drained: true } });
    expect(appEvents.calls).toEqual([]);
  });

  it("a drain leaves a child workflow step in flight to finish, and the child run does not drain", async () => {
    const drain = new AbortController();
    const events = fresh();
    const child: AgentWorkflow = {
      id: "child-flow", name: "Child flow", entryNodeIds: ["cinput"], outputNodeId: "cfinal",
      nodes: [
        { id: "cinput", kind: "input" },
        { id: "ca", kind: "tool", config: { tool: "a", arguments: {} } },
        { id: "cb", kind: "tool", config: { tool: "c", arguments: {} } },
        { id: "cfinal", kind: "output" }
      ],
      edges: [
        { id: "ci-ca", source: "cinput", target: "ca" },
        { id: "ca-cb", source: "ca", target: "cb" },
        { id: "cb-cf", source: "cb", target: "cfinal" }
      ]
    };
    const parent: AgentWorkflow = {
      id: "parent-flow", name: "Parent flow", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "nested", kind: "workflow", config: { workflow: child as never } },
        { id: "after", kind: "tool", config: { tool: "noop", arguments: {} } },
        { id: "final", kind: "output" }
      ],
      edges: [
        { id: "i-n", source: "input", target: "nested" },
        { id: "n-a", source: "nested", target: "after" },
        { id: "a-f", source: "after", target: "final" }
      ]
    };
    const run = await new AgentWorkflowRunner({ runtime: drainRuntime(drain, events) }).run(parent, { input: "x", drain: drain.signal });
    expect(run.status).toBe("waiting");
    expect(events.calls).toEqual(["a", "c"]);
    expect(run.steps.find((step) => step.nodeId === "nested")).toMatchObject({ status: "succeeded", childRuns: [{ status: "succeeded" }] });
    expect(run.output).toMatchObject({ waiting: { kind: "breakpoint", drained: true, nextNodeIds: ["after"] } });
  });
});
