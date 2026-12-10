// A handoff route's wall-clock limit (budget maxDurationMs) against a workflow step's own limits (config.timeout and
// config.timeoutMs). The tighter run limit wins; a tie is the step's own timeout; a heartbeat resets only the idle
// limit; the node-cache write is bound by the step's limits without the route's. Scripted providers and tools only;
// every step settles within 300 ms, so a run that ignores a limit still ends.
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  InMemoryWorkflowNodeCache,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  WorkflowNodeTimeoutError,
  defineTool,
  reportToolProgress,
  type AgentSpec,
  type AgentWorkflow,
  type AgentWorkflowNode,
  type ModelProvider
} from "./index.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Billing = "slow" | "streaming" | "fast";

// The team rig of handoff-route-budget.test.ts, as a graph: triage -> billing, where triage's handoff policy to billing
// carries the route budget. The matched edge binds the billing step's run to the route's limits.
function teamRig(billing: Billing, maxDurationMs: number) {
  const model: ModelProvider = {
    id: "route-limit-model",
    supports: ["text"],
    async generate(request) {
      if (request.agent.id === "triage") return { content: "triaged" };
      if (billing === "slow" || billing === "streaming") await sleep(300);
      return { content: "billed" };
    },
    ...(billing === "streaming" ? {
      async *stream(request: Parameters<ModelProvider["generate"]>[0]) {
        yield { kind: "model.stream.started" as const };
        if (request.agent.id !== "triage") {
          // A delta every 10 ms for 300 ms: a heartbeat every 10 ms.
          for (let index = 0; index < 30; index += 1) { await sleep(10); yield { kind: "model.stream.delta" as const, content: "x" }; }
        }
        yield { kind: "model.stream.completed" as const, response: { content: request.agent.id === "triage" ? "triaged" : "billed" } };
      }
    } : {})
  };
  const triage: AgentSpec = {
    id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [],
    handoffs: ["billing"], handoffPolicies: [{ toAgentId: "billing", budget: { maxDurationMs } }]
  };
  const biller: AgentSpec = { id: "billing", name: "Billing", instructions: "Bill.", model: model.id, tools: [] };
  return { runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }), agents: [triage, biller] };
}

const teamFlow = (billingNode: Partial<AgentWorkflowNode> = {}, config: Record<string, unknown> = {}): AgentWorkflow => ({
  id: "route-limits", name: "Route limits", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "triage", kind: "agent", config: { agentId: "triage" } },
    { id: "billing", kind: "agent", ...billingNode, config: { agentId: "billing", ...config } as AgentWorkflowNode["config"] },
    { id: "final", kind: "output" }
  ],
  edges: [
    { id: "input-triage", source: "input", target: "triage" },
    { id: "triage-billing", source: "triage", target: "billing" },
    { id: "billing-final", source: "billing", target: "final" }
  ]
});

async function runTeam(billing: Billing, maxDurationMs: number, config: Record<string, unknown>) {
  const errors: unknown[] = [];
  const { runtime, agents } = teamRig(billing, maxDurationMs);
  // retryOn sees the attempt's error when a retry is possible; it declines, so the step runs once.
  const flow = teamFlow({ retryOn: (error: unknown) => { errors.push(error); return false; } }, { maxAttempts: 2, ...config });
  const run = await new AgentWorkflowRunner({ runtime, agents }).run(flow, { input: "An invoice question." });
  return { run, error: errors[0], step: run.steps.find((step) => step.nodeId === "billing") };
}

// The hangingRuntime / hangFlow rig of workflow.test.ts, with a tool that reports progress every 10 ms (a heartbeat).
function toolsRuntime(calls: string[]): OmegaRuntime {
  const chatty = defineTool({
    name: "chatty", description: "Reports progress every 10 ms.", inputSchema: { type: "object", properties: { ms: { type: "number" } } },
    async execute(input: { ms?: number }) {
      calls.push("chatty");
      const end = performance.now() + (input.ms ?? 300);
      for (let tick = 0; performance.now() < end; tick += 1) { reportToolProgress({ tick }); await sleep(10); }
      return { ok: true };
    }
  });
  return new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools: new ToolRegistry().register(chatty) });
}

const toolFlow = (config: Record<string, unknown>, retryOn?: (error: unknown) => boolean): AgentWorkflow => ({
  id: "step-limits", name: "Step limits", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "slow", kind: "tool", ...(retryOn === undefined ? {} : { retryOn }), config: { tool: "chatty", arguments: { ms: 300 }, ...config } as AgentWorkflowNode["config"] },
    { id: "final", kind: "output" }
  ],
  edges: [{ id: "input-slow", source: "input", target: "slow" }, { id: "slow-final", source: "slow", target: "final" }]
});

describe("handoff route limits against workflow step limits", () => {
  it("(a) a route limit tighter than the step's timeoutMs fails the step with the route message", async () => {
    const { run, error, step } = await runTeam("slow", 30, { timeoutMs: 200 });
    expect(run.status).toBe("failed");
    expect(step).toMatchObject({ status: "failed", error: "Workflow node billing exceeded its handoff route limit: budget maxDurationMs 30 ms." });
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(WorkflowNodeTimeoutError);
  });

  it("(b) a step timeoutMs tighter than the route limit fails with WorkflowNodeTimeoutError kind run", async () => {
    const { run, error, step } = await runTeam("slow", 200, { timeoutMs: 30 });
    expect(run.status).toBe("failed");
    expect(step).toMatchObject({ status: "failed", error: "Workflow node billing timed out after 30 ms." });
    expect(error).toBeInstanceOf(WorkflowNodeTimeoutError);
    expect(error).toMatchObject({ kind: "run", timeoutMs: 30, nodeId: "billing" });
  });

  it("(c) a tie between the route limit and the step timeoutMs is the step's own run timeout", async () => {
    const { run, error, step } = await runTeam("slow", 40, { timeoutMs: 40 });
    expect(run.status).toBe("failed");
    expect(step).toMatchObject({ status: "failed", error: "Workflow node billing timed out after 40 ms." });
    expect(error).toBeInstanceOf(WorkflowNodeTimeoutError);
    expect(error).toMatchObject({ kind: "run", timeoutMs: 40 });
  });

  it("(d) heartbeats every 10 ms do not extend the route limit", async () => {
    const startedAt = performance.now();
    const { run, error, step } = await runTeam("streaming", 60, { timeout: { idleMs: 30 } });
    expect(run.status).toBe("failed");
    expect(step).toMatchObject({ status: "failed", error: "Workflow node billing exceeded its handoff route limit: budget maxDurationMs 60 ms." });
    expect(error).not.toBeInstanceOf(WorkflowNodeTimeoutError);
    expect(performance.now() - startedAt).toBeLessThan(290);
  });

  it("(e) a step's idle limit fires under a looser route limit when the step is silent", async () => {
    const { run, error, step } = await runTeam("slow", 500, { timeout: { idleMs: 30 } });
    expect(run.status).toBe("failed");
    expect(step).toMatchObject({ status: "failed", error: "Workflow node billing made no progress for 30 ms." });
    expect(error).toBeInstanceOf(WorkflowNodeTimeoutError);
    expect(error).toMatchObject({ kind: "idle", timeoutMs: 30 });
  });

  it("(f) the node-cache write is not bound by the route limit", async () => {
    const written: string[] = [];
    class SlowCache extends InMemoryWorkflowNodeCache {
      override async set(key: string, value: Parameters<InMemoryWorkflowNodeCache["set"]>[1], ttlMs?: number): Promise<void> {
        await sleep(100);
        await super.set(key, value, ttlMs);
        written.push(key);
      }
    }
    const nodeCache = new SlowCache();
    const { runtime, agents } = teamRig("fast", 30);
    const run = await new AgentWorkflowRunner({ runtime, agents, nodeCache }).run(teamFlow({ cache: {} }), { input: "An invoice question." });
    expect(run.status).toBe("succeeded");
    // Bound by the 30 ms route limit, the run would return before the 100 ms write settles.
    expect(written).toHaveLength(1);
    expect(await nodeCache.get(written[0]!)).toBeDefined();
  });

  it("(g) timeoutMs sets the run limit when config.timeout sets only idleMs", async () => {
    const errors: unknown[] = [];
    const calls: string[] = [];
    const startedAt = performance.now();
    const run = await new AgentWorkflowRunner({ runtime: toolsRuntime(calls) })
      .run(toolFlow({ timeout: { idleMs: 50 }, timeoutMs: 100, maxAttempts: 2 }, (error) => { errors.push(error); return false; }), { input: "x" });
    const elapsed = performance.now() - startedAt;
    expect(run.status).toBe("failed");
    expect(run.steps.find((step) => step.nodeId === "slow")).toMatchObject({ status: "failed", error: "Workflow node slow timed out after 100 ms." });
    expect(errors[0]).toBeInstanceOf(WorkflowNodeTimeoutError);
    expect(errors[0]).toMatchObject({ kind: "run", timeoutMs: 100 });
    expect((errors[0] as WorkflowNodeTimeoutError).elapsedMs).toBeGreaterThanOrEqual(95);
    expect(elapsed).toBeLessThan(290);
  });

  // AgentWorkflowRunner.run validates the graph before it runs (runGraph), so an invalid timeout cannot reach the step
  // limits and drop its timeoutMs there.
  it("(h) an invalid config.timeout next to a valid timeoutMs is refused before any step runs", async () => {
    for (const timeout of [0, "100", {}]) {
      const calls: string[] = [];
      await expect(new AgentWorkflowRunner({ runtime: toolsRuntime(calls) }).run(toolFlow({ timeout, timeoutMs: 100 }), { input: "x" }))
        .rejects.toThrow(/Invalid AgentWorkflow:[\s\S]*config\.timeout/);
      expect(calls).toEqual([]);
    }
  });
});
