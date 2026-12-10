import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import {
  OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY,
  OMEGA_SPEND_LEDGER_ID_METADATA_KEY,
  OmegaSpendBudgetExceededError,
  estimateHardRequestInputTokens
} from "./spend-budget.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./index.js";

// Counts how many times the provider is actually asked to generate — the proof that a blocked call
// NEVER reaches the model (execution changed, not just a logged warning).
class CountingProvider implements ModelProvider {
  readonly id = "count-model";
  readonly supports = ["text"] as const;
  readonly honorsMaxOutputTokens = true;
  readonly billing = "free" as const;
  readonly hardBudget = {
    estimateInputTokens: (request: ModelRequest) => estimateHardRequestInputTokens(request.messages, request.tools)
  };
  calls = 0;
  async generate(_request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    return { content: "done", usage: { inputTokens: 100, outputTokens: 100, totalTokens: 200 } };
  }
}

const agent: AgentSpec = {
  id: "spend-agent",
  name: "Spend Agent",
  instructions: "Do the task.",
  model: "count-model",
  tools: [],
  sandbox: { mode: "none" }
};

function newRuntime(provider: CountingProvider, trace: InMemoryTraceSink, spendBudget?: ConstructorParameters<typeof OmegaRuntime>[0]["spendBudget"]) {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry(),
    trace,
    maxTurns: 4,
    ...(spendBudget !== undefined ? { spendBudget } : {})
  });
}

describe("runtime pre-inference spend budget", () => {
  it("blocks fail-closed before the model call when the estimate exceeds the token budget", async () => {
    const provider = new CountingProvider();
    const trace = new InMemoryTraceSink();
    const runtime = newRuntime(provider, trace, { maxRunTokens: 1, reserveOutputTokens: 1 });
    await expect(runtime.run(agent, { input: "go", sessionId: "s1" })).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    // The defining proof: the provider was NEVER called — the over-budget call did not fire.
    expect(provider.calls).toBe(0);
    const events = await trace.list();
    expect(events.some((e) => e.kind === "model.spend_budget.blocked")).toBe(true);
    expect(events.some((e) => e.kind === "model.requested")).toBe(true);
  });

  it("warn mode lets the call fire and only emits a warning trace", async () => {
    const provider = new CountingProvider();
    const trace = new InMemoryTraceSink();
    const runtime = newRuntime(provider, trace, { maxRunTokens: 1, reserveOutputTokens: 0, mode: "warn" });
    const output = await runtime.run(agent, { input: "go", sessionId: "s2" });
    expect(output.content).toBe("done");
    expect(provider.calls).toBe(1); // the call fired despite being over budget
    const events = await trace.list();
    expect(events.some((e) => e.kind === "model.spend_budget.warned")).toBe(true);
    expect(events.some((e) => e.kind === "model.spend_budget.blocked")).toBe(false);
  });

  it("allows a call comfortably within budget and reports usage", async () => {
    const provider = new CountingProvider();
    const trace = new InMemoryTraceSink();
    const runtime = newRuntime(provider, trace, { maxRunTokens: 1_000_000 });
    const output = await runtime.run(agent, { input: "go", sessionId: "s3" });
    expect(provider.calls).toBe(1);
    expect(output.usage?.totalTokens).toBe(200);
    const events = await trace.list();
    expect(events.some((e) => e.kind === "model.spend_budget.reserved")).toBe(true);
    expect(events.some((e) => e.kind === "model.spend_budget.settled")).toBe(true);
  });

  it("threads a hard remaining-token cap into the provider request", async () => {
    let captured: ModelRequest | undefined;
    let capturedHardInput = 0;
    const provider: ModelProvider = {
      id: "capped-model",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      billing: "free",
      hardBudget: { estimateInputTokens: (request) => estimateHardRequestInputTokens(request.messages, request.tools) },
      generate: async (request) => {
        captured = request;
        capturedHardInput = estimateHardRequestInputTokens(request.messages, request.tools);
        return { content: "done", usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } };
      }
    };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      maxTurns: 4,
      spendBudget: { maxRunTokens: 500 }
    });
    await runtime.run({ ...agent, model: provider.id }, { input: "go", sessionId: "cap" });
    expect(captured?.maxOutputTokens).toBeDefined();
    expect(capturedHardInput + captured!.maxOutputTokens!).toBeLessThanOrEqual(500);
  });

  it("refuses a provider that does not explicitly enforce the hard output cap", async () => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "silent-cap-model",
      supports: ["text"],
      generate: async () => {
        calls += 1;
        return { content: "must not run" };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      maxTurns: 4,
      spendBudget: { maxRunTokens: 1_000 }
    });
    await expect(runtime.run({ ...agent, model: provider.id }, { input: "go", sessionId: "unsupported-cap" }))
      .rejects.toThrow("does not declare provider-side maxOutputTokens enforcement");
    expect(calls).toBe(0);
  });

  it("fails closed when a capped provider has no provider-owned hard input estimator", async () => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "missing-hard-estimator",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      billing: "free",
      generate: async () => {
        calls += 1;
        return { content: "must not run" };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      spendBudget: { maxRunTokens: 1_000 }
    });
    await expect(runtime.run({ ...agent, model: provider.id }, { input: "go" }))
      .rejects.toThrow("provider-owned hard input-token estimator");
    expect(calls).toBe(0);
  });

  it("rejects a nested provider tool that cannot prove the task ledger before main dispatch", async () => {
    const provider = new CountingProvider();
    const tools = new ToolRegistry().register({
      name: "nested_model",
      description: "Calls a nested model.",
      inputSchema: { type: "object", properties: {} },
      annotations: {
        metadata: {
          [OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY]: true,
          [OMEGA_SPEND_LEDGER_ID_METADATA_KEY]: "another-task-ledger"
        }
      },
      execute: async () => ({ ok: true })
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools,
      spendBudget: { maxRunTokens: 10_000 }
    });

    await expect(runtime.run(
      { ...agent, tools: ["nested_model"] },
      { input: "go", sessionId: "nested-mismatch" }
    )).rejects.toThrow("not bound to this task's hard-budget ledger");
    expect(provider.calls).toBe(0);
  });

  it("an agent with tools: [] still runs under a spend budget when an unbound nested-provider tool is registered", async () => {
    const provider = new CountingProvider();
    const tools = new ToolRegistry().register({
      name: "nested_model",
      description: "Calls a nested model.",
      inputSchema: { type: "object", properties: {} },
      annotations: { metadata: { [OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY]: true, [OMEGA_SPEND_LEDGER_ID_METADATA_KEY]: "another-task-ledger" } },
      execute: async () => ({ ok: true })
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, spendBudget: { maxRunTokens: 10_000 } });
    await runtime.run({ ...agent, tools: [] }, { input: "go", sessionId: "nested-empty" });
    expect(provider.calls).toBe(1);
  });

  it("rejects a response whose actual usage exceeds the token cap", async () => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "over-token-model",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      billing: "free",
      hardBudget: { estimateInputTokens: (request) => estimateHardRequestInputTokens(request.messages, request.tools) },
      generate: async (request) => {
        calls += 1;
        const inputTokens = 1;
        const outputTokens = (request.maxOutputTokens ?? 0) + 1;
        return { content: "too much", usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } };
      }
    };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      maxTurns: 4,
      spendBudget: { maxRunTokens: 500 }
    });
    await expect(runtime.run({ ...agent, model: provider.id }, { input: "go", sessionId: "post-token" }))
      .rejects.toMatchObject({ name: "OmegaSpendBudgetExceededError", dimension: "tokens" });
    expect(calls).toBe(1);
    const events = await trace.list();
    expect(events.some((event) => event.kind === "model.spend_budget.blocked" && event.data.phase === "settlement")).toBe(true);
    expect(events.some((event) => event.kind === "model.responded")).toBe(false);
  });

  it("blocks an unpriced USD ceiling before provider dispatch", async () => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "unpriced-paid-model",
      supports: ["text"],
      billing: "paid",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: (request) => estimateHardRequestInputTokens(request.messages, request.tools) },
      generate: async () => {
        calls += 1;
        return { content: "must not run" };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      spendBudget: {
      maxRunUsd: 1,
      priceTable: { another: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } }
      }
    });
    await expect(runtime.run({ ...agent, model: provider.id }, { input: "go", sessionId: "unpriced" }))
      .rejects.toMatchObject({ name: "OmegaSpendBudgetExceededError", dimension: "usd" });
    expect(calls).toBe(0);
  });

  it("settles actual priced usage and rejects a USD overrun before accepting the response", async () => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "priced-model",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      billing: "paid",
      hardBudget: { estimateInputTokens: (request) => estimateHardRequestInputTokens(request.messages, request.tools) },
      generate: async (request) => {
        calls += 1;
        const outputTokens = Math.min(1, request.maxOutputTokens ?? 1);
        return { content: "expensive", usage: { inputTokens: 2_000, outputTokens, totalTokens: 2_000 + outputTokens } };
      }
    };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      maxTurns: 4,
      spendBudget: {
        maxRunUsd: 0.001,
        priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } }
      }
    });
    await expect(runtime.run({ ...agent, model: provider.id }, { input: "go", sessionId: "post-usd" }))
      .rejects.toMatchObject({ name: "OmegaSpendBudgetExceededError", dimension: "usd" });
    expect(calls).toBe(1);
    const events = await trace.list();
    expect(events.some((event) => event.kind === "model.responded")).toBe(false);
  });

  it("is byte-identical when no policy is set (no spend-budget traces)", async () => {
    const provider = new CountingProvider();
    const trace = new InMemoryTraceSink();
    const runtime = newRuntime(provider, trace);
    await runtime.run(agent, { input: "go", sessionId: "s4" });
    expect(provider.calls).toBe(1);
    const events = await trace.list();
    expect(events.some((e) => e.kind.startsWith("model.spend_budget"))).toBe(false);
  });

  it("enforces maxRunUsd and maxRunTokens out-of-the-box for mainstream OpenAI, Anthropic, Google, DeepSeek, and OpenRouter models without custom priceTable", async () => {
    const models = [
      "openrouter:openai/gpt-4o-mini",
      "openai:gpt-4o-mini",
      "openai:gpt-5.4",
      "anthropic:claude-sonnet-4-5",
      "google:gemini-2.5-flash",
      "deepseek:deepseek-chat"
    ] as const;
    for (const modelId of models) {
      const provider: ModelProvider = {
        id: modelId,
        supports: ["text"],
        billing: "paid",
        honorsMaxOutputTokens: true,
        hardBudget: { estimateInputTokens: (request) => estimateHardRequestInputTokens(request.messages, request.tools) },
        generate: async () => ({
          content: "ok",
          usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 }
        })
      };
      for (const spendBudget of [{ maxRunUsd: 0.05 }, { maxRunTokens: 50_000 }] as const) {
        const runtime = new OmegaRuntime({
          providers: new ProviderRegistry().register(provider),
          tools: new ToolRegistry(),
          maxTurns: 2,
          spendBudget
        });
        const result = await runtime.run({ ...agent, model: modelId }, { input: "ping", sessionId: `mainstream-${modelId}` });
        expect(result.content).toBe("ok");
      }
    }
  });
});
