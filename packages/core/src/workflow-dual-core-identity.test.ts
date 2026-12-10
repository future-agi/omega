import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentSpec, ModelProvider } from "./types.js";
import type { AgentWorkflow } from "./workflow.js";

type Core = typeof import("./index.js");
let installed: Core;
let bundled: Core;

// Model the installed project and Studio's bundle without building either package. Reset the
// whole module graph, not just the barrel URL: transitive registries and error classes must differ.
beforeAll(async () => {
  vi.resetModules();
  installed = await import("./index.js");
  vi.resetModules();
  bundled = await import("./index.js");
  expect(installed.agent).not.toBe(bundled.agent);
  expect(installed.AgentWorkflowRunner).not.toBe(bundled.AgentWorkflowRunner);
  expect(installed.OmegaRunLimitExceededError).not.toBe(bundled.OmegaRunLimitExceededError);
}, 60_000);

function answeringModel() {
  const generate = vi.fn(async () => ({ content: "Safe answer" }));
  const provider: ModelProvider = { id: "dual-core-model", supports: ["text"], generate };
  return { provider, generate };
}

function graphFor(spec: AgentSpec, inline = false): AgentWorkflow {
  return installed.defineWorkflow({
    name: "Carried checks",
    steps: [installed.agentStep("answer", spec, { inline })]
  }).workflow;
}

// Each assertion also has a single-copy control. No test imports a newly introduced export, so
// the product base reaches the behavior assertion rather than failing to import the regression.
describe.each(["single", "dual"] as const)("%s core identity", (copies) => {
  const runnerCore = () => copies === "single" ? installed : bundled;

  describe.each(["workflow", "map"] as const)("isolated %s session admission", (kind) => {
    it.each(["direct", "async-wrapper"] as const)("accepts one opaque admission through a %s installed runtime", async (forwarding) => {
      const core = runnerCore();
      const { provider, generate } = answeringModel();
      const spec: AgentSpec = { id: "isolated", name: "Isolated", instructions: "Answer", model: provider.id, tools: [] };
      const runtime = new installed.OmegaRuntime({ providers: new installed.ProviderRegistry().register(provider) });
      const run = runtime.run.bind(runtime);
      const captured: Parameters<typeof runtime.run>[1][] = [];
      const replays: Promise<unknown>[] = [];
      vi.spyOn(runtime, "run").mockImplementation(async (agent, input, options) => {
        captured.push(input);
        if (forwarding === "async-wrapper") await Promise.resolve();
        const admitted = run(agent, input, options);
        // Consumption must be synchronous, even while the first model call is still pending.
        replays.push(run(agent, input, options).catch((error: unknown) => error));
        return admitted;
      });
      const child: AgentWorkflow = { id: "isolated-child", name: "Isolated child", nodes: [
        { id: "answer", kind: "agent", config: { agentId: spec.id } }
      ], edges: [] };
      const workflow: AgentWorkflow = { id: "isolated-parent", name: "Isolated parent", nodes: [
        { id: "each", kind, config: { workflow: child as unknown as import("./types.js").JsonObject, childSession: "isolated" } }
      ], edges: [] };
      const result = await new core.AgentWorkflowRunner({ runtime, agents: [spec] })
        .run(workflow, { input: kind === "map" ? ["one", "two"] : "one", sessionId: "parent" });
      expect(result.status).toBe("succeeded");
      expect(generate).toHaveBeenCalledTimes(kind === "map" ? 2 : 1);
      expect(new Set(captured.map((input) => input.sessionId)).size).toBe(captured.length);
      for (const replay of await Promise.all(replays)) expect(replay).toMatchObject({ name: "ReservedSessionIdError" });
      for (const input of captured) {
        expect(input.sessionId).toMatch(/^workflow_child_session_/);
        for (const attempt of [input, { ...input }, JSON.parse(JSON.stringify(input)) as typeof input,
          { ...input, internalWorkflowSession: true, metadata: { internalWorkflowSession: true } }]) {
          await expect(run(spec, attempt)).rejects.toMatchObject({ name: "ReservedSessionIdError" });
        }
      }
      expect(generate).toHaveBeenCalledTimes(kind === "map" ? 2 : 1);
    });
  });

  describe.each([false, true])("carried checks (inline=%s)", (inline) => {
    it.each(["safe", "unsafe"])("enforces the attached blocking check on %s input", async (input) => {
      const core = runnerCore();
      const { provider, generate } = answeringModel();
      const checked: string[] = [];
      const keeper = installed.agent({
        id: "keeper", name: "Keeper", instructions: "Help", model: provider.id,
        guardrails: [{
          id: "policy", description: "Reject unsafe input", severity: "block", stages: ["input"],
          check: ({ text }) => {
            checked.push(text);
            return text === "unsafe" ? { action: "block", reason: "policy refused unsafe input" } : { action: "pass" };
          }
        }]
      });
      const runtime = new core.OmegaRuntime({ providers: new core.ProviderRegistry().register(provider) });
      const result = await new core.AgentWorkflowRunner({ runtime, agents: inline ? [] : [keeper.spec] })
        .run(graphFor(keeper.spec, inline), { input });

      expect(checked).toEqual([input]); // Base dual-copy: [], even for safe input (guardrail_unenforced).
      expect(result.status).toBe(input === "safe" ? "succeeded" : "refused");
      expect(generate).toHaveBeenCalledTimes(input === "safe" ? 1 : 0);
      if (input === "unsafe") {
        expect(result.steps.find((step) => step.nodeId === "answer")?.error).toContain("policy refused unsafe input");
      }
    });
  });

  it.each(["warn", "info"] as const)("runs carried %s checks rather than reporting them unenforced", async (severity) => {
    const core = runnerCore();
    const { provider, generate } = answeringModel();
    const check = vi.fn(() => ({ action: "block" as const, reason: "review this input" }));
    const keeper = installed.agent({
      id: "keeper", name: "Keeper", instructions: "Help", model: provider.id,
      guardrails: [{ id: "review", description: "Review", severity, stages: ["input"], check }]
    });
    const runtime = new core.OmegaRuntime({ providers: new core.ProviderRegistry().register(provider) });
    const result = await new core.AgentWorkflowRunner({ runtime, agents: [keeper.spec] })
      .run(graphFor(keeper.spec), { input: "review me" });

    expect(check).toHaveBeenCalledTimes(1); // Base dual-copy silently skips the callback.
    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("succeeded");
    expect(result.steps.find((step) => step.nodeId === "answer")?.output).toMatchObject({
      guardrails: [{ guardrailId: "review", stage: "input", severity, action: "flagged", reason: "review this input" }]
    });
  });

  it("does not transfer executable checks through JSON or another spec with the same id", async () => {
    const core = runnerCore();
    const { provider, generate } = answeringModel();
    const originalCheck = vi.fn(() => ({ action: "block" as const, reason: "original policy" }));
    const otherCheck = vi.fn(() => ({ action: "pass" as const }));
    const options = { id: "same-id", name: "Keeper", instructions: "Help", model: provider.id };
    const original = installed.agent({ ...options, guardrails: [
      { id: "policy", description: "Original", severity: "block", stages: ["input"], check: originalCheck }
    ] });
    const other = core.agent({ ...options, guardrails: [
      { id: "policy", description: "Other", severity: "block", stages: ["input"], check: otherCheck }
    ] });
    async function run(spec: AgentSpec) {
      const runtime = new core.OmegaRuntime({ providers: new core.ProviderRegistry().register(provider) });
      return new core.AgentWorkflowRunner({ runtime, agents: [spec] }).run(graphFor(spec), { input: "hello" });
    }
    const originalResult = await run(original.spec);
    expect(originalResult.steps.find((step) => step.nodeId === "answer")?.error).toContain("original policy");
    expect(originalCheck).toHaveBeenCalledTimes(1);
    expect(otherCheck).not.toHaveBeenCalled();
    expect((await run(other.spec)).status).toBe("succeeded");
    expect(otherCheck).toHaveBeenCalledTimes(1);

    const serialized = JSON.parse(JSON.stringify(original.spec)) as AgentSpec;
    const clonedResult = await run(serialized);
    expect(clonedResult.status).toBe("refused");
    expect(clonedResult.steps.find((step) => step.nodeId === "answer")?.error).toContain("with no check");
    expect(originalCheck).toHaveBeenCalledTimes(1);
    expect(otherCheck).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("retains an app's explicit check selection when another runner reuses its runtime", async () => {
    const core = runnerCore();
    const { provider, generate } = answeringModel();
    const originalCheck = vi.fn(() => ({ action: "pass" as const }));
    const selectedCheck = vi.fn(() => ({ action: "block" as const, reason: "explicit selection" }));
    const keeper = installed.agent({
      id: "keeper", name: "Keeper", instructions: "Help", model: provider.id,
      guardrails: [{ id: "policy", description: "Policy", severity: "block", stages: ["input"], check: originalCheck }]
    });
    const selected = { ...keeper, guardrailChecks: [{ id: "policy", stages: ["input" as const], check: selectedCheck }] };
    const app = installed.createOmega({ providers: [provider] });
    const graph = installed.defineWorkflow({ name: "Explicit selection", steps: [installed.agentStep("answer", selected)] });
    expect((await app.runWorkflow(graph, "hello")).status).toBe("refused");
    const result = await new core.AgentWorkflowRunner({ runtime: app.runtime, agents: [keeper.spec] })
      .run(graph.workflow, { input: "hello again" });

    expect(result.status).toBe("refused");
    expect(result.steps.find((step) => step.nodeId === "answer")?.error).toContain("explicit selection");
    expect(selectedCheck).toHaveBeenCalledTimes(2);
    expect(originalCheck).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it.each(["model", "named-tool", "all-tools"] as const)("never retries or resets an installed runtime's %s call limit", async (kind) => {
    const core = runnerCore();
    let modelCalls = 0;
    const execute = vi.fn(async () => ({ ok: true }));
    const provider: ModelProvider = {
      id: "loop-model", supports: ["text"],
      async generate() {
        modelCalls += 1;
        return { content: "", toolCalls: [{ id: `call-${modelCalls}`, name: "lookup", arguments: {} }] };
      }
    };
    const runtime = new installed.OmegaRuntime({
      providers: new installed.ProviderRegistry().register(provider),
      tools: new installed.ToolRegistry().register(installed.defineTool({
        name: "lookup", description: "Local fixture", inputSchema: { type: "object", properties: {} }, execute
      })),
      ...(kind === "model" ? { maxModelCalls: 1 } : { toolCallLimits: { [kind === "named-tool" ? "lookup" : "*"]: 1 } })
    });
    const run = vi.spyOn(runtime, "run");
    const keeper = installed.agent({
      id: "keeper", name: "Keeper", instructions: "Use lookup", model: provider.id,
      tools: ["lookup"], sandbox: { mode: "none" }
    });
    const workflow: AgentWorkflow = {
      id: "limited", name: "Limited workflow",
      nodes: [{ id: "answer", kind: "agent", config: { agentId: keeper.spec.id, retry: { maxAttempts: 3, backoffMs: 0 } } }],
      edges: []
    };
    const events: string[] = [];
    const result = await new core.AgentWorkflowRunner({ runtime, agents: [keeper.spec], onEvent: (event) => { events.push(event.kind); } })
      .run(workflow, { input: "Look up again" });

    expect(result.status).toBe("failed");
    expect(result.steps.find((step) => step.nodeId === "answer")).toMatchObject({ status: "failed", attempts: 1 });
    expect(run).toHaveBeenCalledTimes(1); // Base dual-copy: three runtime runs, each with fresh counters.
    expect(modelCalls).toBe(kind === "model" ? 1 : 2);
    expect(execute).toHaveBeenCalledTimes(1); // No repeated side effect under a reset tool budget.
    expect(events).not.toContain("workflow.step.retrying");
    const error: unknown = await run.mock.results[0]!.value.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(installed.OmegaRunLimitExceededError);
    if (copies === "dual") expect(error).not.toBeInstanceOf(bundled.OmegaRunLimitExceededError);
    expect(error).toMatchObject({
      code: kind === "model" ? "OMEGA_MODEL_CALL_LIMIT" : "OMEGA_TOOL_CALL_LIMIT", limit: 1, attempted: 2
    });
  });

  it.each([
    new Error("transient"),
    Object.assign(new Error("code alone"), { code: "OMEGA_MODEL_CALL_LIMIT" }),
    Object.assign(new Error("name alone"), { name: "OmegaRunLimitExceededError" }),
    Object.assign(new Error("wrong counter shape"), { code: "OMEGA_TOOL_CALL_LIMIT", limit: "1", attempted: 2, turn: 0 }),
    Object.assign(new Error("unrelated code"), { code: "OTHER_LIMIT", limit: 1, attempted: 2, turn: 0 }),
    // Complete shapes (including the genuine name) are not constructor-created limit failures.
    ...["OMEGA_MODEL_CALL_LIMIT", "OMEGA_TOOL_CALL_LIMIT"].flatMap((code) => {
      const shape = { name: "OmegaRunLimitExceededError", code, limit: 1, attempted: 2, turn: 0 };
      return [
        { ...shape, message: `unrelated full-shape object ${code}` },
        Object.assign(new Error(`unrelated full-shape Error ${code}`), shape)
      ];
    }),
    Object.defineProperty(new Error("throwing code getter"), "code", { get() { throw new Error("not readable"); } })
  ])("keeps ordinary retries for $message", async (error) => {
    const core = runnerCore();
    const { provider, generate } = answeringModel();
    const keeper = installed.agent({ id: "keeper", name: "Keeper", instructions: "Help", model: provider.id });
    const runtime = new core.OmegaRuntime({ providers: new core.ProviderRegistry().register(provider) });
    let attempts = 0;
    const result = await new core.AgentWorkflowRunner({
      runtime, agents: [keeper.spec], stepHooks: {
        agentRunOptions: () => { if (++attempts === 1) throw error; return {}; }
      }
    }).run({
      id: "retry", name: "Ordinary retries",
      nodes: [{ id: "answer", kind: "agent", config: { agentId: keeper.spec.id, retry: { maxAttempts: 2, backoffMs: 0 } } }],
      edges: []
    }, { input: "hello" });

    expect(result.status).toBe("succeeded");
    expect(result.steps.find((step) => step.nodeId === "answer")).toMatchObject({ status: "succeeded", attempts: 2 });
    expect(attempts).toBe(2);
    expect(generate).toHaveBeenCalledTimes(1);
  });
});
