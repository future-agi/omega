import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry } from "./index.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { physicalProviderMap } from "./model-provider-physical-map.js";
import { createSocietyTokenBudget, tokenBudgetedModelProvider } from "./society-token-budget.js";
import { withCallBudget } from "./testing/call-budget.js";
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, type AgentSpec, type Message, type ModelProvider, type ModelRequest } from "./types.js";

/**
 * A hard spend budget places its ledger around each PHYSICAL attempt by following a composite's physical map
 * (the retry wrapper every `vendor:model` provider has had since the default retry, 2026-10-08). A layer built
 * with `Object.create(composite)` inherits that map, so the budget followed it, rebuilt the composite from its
 * physical child, and dropped the layer: its own `generate` never ran. Measured live at 881b05ba5 on every
 * billed vendor of production.live.test.ts: `withCallBudget` counted 0 calls for a run that called the vendor,
 * so a live test's call cap (its guard against a runaway loop) did not apply under a hard budget.
 */
function physical() {
  const seen: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "fake:paid",
    supports: ["text"],
    billing: "paid",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 50 },
    async generate(request) {
      seen.push(request);
      return { content: "hello", usage: { inputTokens: 40, outputTokens: 2, totalTokens: 42 } };
    }
  };
  return { provider, seen };
}

const spec: AgentSpec = { id: "budget", name: "Budget", instructions: "Answer in one word.", model: "fake:paid", tools: [], sandbox: { mode: "none" } };
const budgeted = (provider: ModelProvider) =>
  new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry(),
    trace: new InMemoryTraceSink(),
    maxTurns: 2,
    spendBudget: { maxRunTokens: 8_000, reserveOutputTokens: 1_024, priceTable: { "fake:paid": { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } } }
  });
const text = (messages: readonly Message[]) => JSON.stringify(messages.map((m) => m.content));

describe("a hard spend budget keeps a layer built over a retrying provider", () => {
  it("withCallBudget over the retry wrapper counts the budgeted run's call and still refuses the call over its cap", async () => {
    const { provider, seen } = physical();
    const model = withCallBudget(createRetryingModelProvider(provider), { maxCalls: 1 });
    const out = await budgeted(model).run(spec, { input: "Say hello.", sessionId: "one" });
    expect(out.content).toBe("hello");
    expect(seen).toHaveLength(1);
    expect(model.calls).toBe(1);
    expect(model.usage.inputTokens).toBe(40);
    // The cap is the guard against a runaway loop: a second run must be refused before the vendor sees it.
    await expect(budgeted(model).run(spec, { input: "Say hello again.", sessionId: "two" })).rejects.toThrow(/Live call budget/);
    expect(seen).toHaveLength(1);
  });

  it("a caller's own Object.create layer (here a redaction) still runs on every budgeted call", async () => {
    const { provider, seen } = physical();
    const retrying = createRetryingModelProvider(provider);
    const redacting = Object.create(retrying) as ModelProvider;
    Object.defineProperty(redacting, "generate", {
      value: (request: ModelRequest) =>
        retrying.generate({
          ...request,
          messages: request.messages.map((m) => (typeof m.content === "string" ? { ...m, content: m.content.replace(/sk-[a-z0-9]+/g, "[redacted]") } : m))
        })
    });
    await budgeted(redacting).run(spec, { input: "My key is sk-abc123; say hello.", sessionId: "redact" });
    expect(seen).toHaveLength(1);
    expect(text(seen[0]!.messages)).not.toContain("sk-abc123");
    expect(text(seen[0]!.messages)).toContain("[redacted]");
  });

  it("the budget still reaches each physical attempt of the composite itself (a retried 429 is reserved and released)", async () => {
    const { provider, seen } = physical();
    let refusals = 1;
    const flaky: ModelProvider = {
      ...provider,
      async generate(request) {
        if (refusals-- > 0) throw Object.assign(new Error("429 rate limit"), { status: 429, replaySafe: true });
        return provider.generate(request);
      }
    };
    const retrying = createRetryingModelProvider(flaky, { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {} });
    const out = await budgeted(retrying).run(spec, { input: "Say hello.", sessionId: "retry" });
    expect(out.content).toBe("hello");
    expect(seen).toHaveLength(1);
    expect(out.usage.inputTokens).toBe(40);
  });
});

describe("known residual outside this fix (follow-up)", () => {
  // `tokenBudgetedModelProvider` (society-token-budget.ts, and `modelProviderWithSignal` in society-runtime.ts, the
  // same pattern) copies `provider[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]` as read through the prototype onto its own
  // wrapper. Over a layer, that is the retry wrapper's map, so a hard spend budget around the society wrapper still
  // rebuilds the retry wrapper from its physical child and drops the layer. Found by the round-2 verifier; those files
  // are outside this lane. When they read the map with `physicalProviderMap`, change `it.fails` to `it`.
  it.fails("a society token budget over a withCallBudget layer, under a hard spend budget, keeps the layer", async () => {
    const { provider, seen } = physical();
    const model = withCallBudget(createRetryingModelProvider(provider), { maxCalls: 1 });
    await budgeted(tokenBudgetedModelProvider(model, createSocietyTokenBudget(100_000))).run(spec, { input: "Say hello.", sessionId: "society" });
    expect(seen).toHaveLength(1);
    expect(model.calls).toBe(1);
  });
});

describe("physicalProviderMap", () => {
  it("names the map of a composite that declares it, and of an instance that only inherits it unchanged", () => {
    const retrying = createRetryingModelProvider(physical().provider);
    expect(physicalProviderMap(retrying)).toBe(retrying[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]);
    // A plain derived object that overrides nothing is the composite, seen through its prototype.
    expect(physicalProviderMap(Object.create(retrying) as ModelProvider)).toBe(retrying[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]);
  });

  it("is undefined for a layer that overrides generate or stream above the composite, and for a physical provider", () => {
    const retrying = createRetryingModelProvider(physical().provider);
    const overGenerate = Object.create(retrying, { generate: { value: async () => ({ content: "x" }) } }) as ModelProvider;
    const hidingStream = Object.create(retrying, { stream: { value: undefined } }) as ModelProvider;
    expect(physicalProviderMap(overGenerate)).toBeUndefined();
    expect(physicalProviderMap(hidingStream)).toBeUndefined();
    expect(physicalProviderMap(physical().provider)).toBeUndefined();
  });
});
