import { afterEach, describe, expect, it } from "vitest";
import * as models from "./models.js";
import { resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import {
  createRunCappedModelProvider,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  OmegaSpendBudgetExceededError,
  ZERO_SPEND,
  type OmegaModelPrice
} from "./spend-budget.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const primary = "openai/gpt-4o-mini";
const fallback = "mistralai/mistral-small";
const spec = `openrouter:${primary}`;
const methods = ["generate", "stream"] as const;
type Method = (typeof methods)[number];
const request: ModelRequest = {
  agent: { id: "routing-guards", name: "Routing guards", instructions: "Reply briefly.", model: spec },
  messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"]
};
const controls = { allowFallbacks: false, maxPrice: { prompt: 1 }, dataCollection: "deny", zdr: true } as const;
const gatewayRoot = "https://g4-routing.example.invalid/v1";
// Public synthetic credential; every transport is injected and makes no network request.
const gatewayEnv = { AGENTCC_API_KEY: "sk-agentcc-g4-public-fixture", AGENTCC_BASE_URL: gatewayRoot };
const gatewayModes = [{ name: "automatic", options: {} }, { name: "forced", options: { oneKey: true } }];

function recorder(method: Method, answered = fallback) {
  const calls: string[] = [];
  const bodies: JsonObject[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url === `${gatewayRoot}/models`) {
      return new Response(JSON.stringify({ data: [{ id: `openrouter/${primary}` }] }), {
        headers: { "content-type": "application/json" }
      });
    }
    bodies.push(JSON.parse(String(init?.body)) as JsonObject);
    const common = { model: answered, usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } };
    if (method === "stream") {
      const chunk = { ...common, choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({ ...common, choices: [{ message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }] }), {
      headers: { "content-type": "application/json" }
    });
  };
  return { calls, bodies, fetch };
}

function factory(fetch: typeof globalThis.fetch, openRouter: unknown): ModelProvider {
  // Structural cast preserves collection on BASE, which does not declare openRouter yet.
  const options = { fetch, apiKey: "fixture", env: {}, retry: false, oneKey: false, openRouter };
  return models.createProviderFromModel(spec, options as Parameters<typeof models.createProviderFromModel>[1]);
}

async function invoke(provider: ModelProvider, method: Method): Promise<ModelResponse | undefined> {
  if (method === "generate") return provider.generate(request);
  if (provider.stream === undefined) throw new Error("Expected a streaming provider");
  let response: ModelResponse | undefined;
  for await (const event of provider.stream(request)) {
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return response;
}

function ledger(expensiveFallback = false, onReserve?: () => void | Promise<void>) {
  const priceTable: Record<string, OmegaModelPrice> = {
    [spec]: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 }
  };
  if (expensiveFallback) {
    // Six returned tokens would cost $6 at this rate, exceeding the $1 run limit.
    priceTable[`openrouter:${fallback}`] = { inputPerMillionUsd: 1_000_000, outputPerMillionUsd: 1_000_000 };
  }
  return createSpendBudgetLedger({ policy: { maxRunUsd: 1, reserveOutputTokens: 16, priceTable }, ...(onReserve !== undefined ? { onReserve } : {}) });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => { resetOneKeyCatalogueCacheForTests(); });

describe("OpenRouter routing guardrails", () => {
  for (const method of methods) {
    it.each(["unpriced", "more expensive"])(`P1 ${method}: rejects a %s native fallback before reservation or fetch`, async (kind) => {
      const r = recorder(method);
      const budget = ledger(kind === "more expensive");
      const provider = createSpendBudgetedModelProvider(factory(r.fetch, { models: [primary, fallback] }), budget);
      const error = await invoke(provider, method).then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(OmegaSpendBudgetExceededError);
      expect(error).toMatchObject({ dimension: "capability" });
      expect((error as Error).message).toContain("openRouter.models");
      expect((error as Error).message).toContain("modelRouter");
      expect(r.calls).toHaveLength(0);
      expect(budget.snapshot()).toEqual(ZERO_SPEND);
      expect(budget.reservedSnapshot()).toEqual(ZERO_SPEND);
    });

    it(`P1 ${method}: guards direct compatible construction too`, async () => {
      const r = recorder(method);
      const options = {
        id: spec, model: primary, baseUrl: "https://openrouter.ai/api/v1/", fetch: r.fetch,
        openRouter: { models: [fallback] }
      };
      const physical = new models.ChatCompletionsCompatibleProvider(options as ConstructorParameters<typeof models.ChatCompletionsCompatibleProvider>[0]);
      await expect(invoke(createSpendBudgetedModelProvider(physical, ledger()), method)).rejects.toThrow("modelRouter");
      expect(r.calls).toHaveLength(0);
    });

    it(`P1 ${method}: rechecks native models mutated before a later reservation`, async () => {
      const r = recorder(method, primary);
      const routing = { models: [primary] };
      const budget = ledger();
      const provider = createSpendBudgetedModelProvider(factory(r.fetch, routing), budget);
      await invoke(provider, method);
      const spent = budget.snapshot();
      routing.models.push(fallback);
      await expect(invoke(provider, method)).rejects.toThrow("openRouter.models");
      expect(r.calls).toHaveLength(1);
      expect(budget.snapshot()).toEqual(spent);
      expect(budget.reservedSnapshot()).toEqual(ZERO_SPEND);
    });

    it.each(["unpriced", "more expensive"])(`P1 repair2 ${method}: snapshots routing before onReserve appends a %s fallback`, async (kind) => {
      const r = recorder(method, primary);
      const routing = { models: [primary], provider: { order: ["Allowed"], maxPrice: { prompt: 1 } } };
      const budget = ledger(kind === "more expensive", () => {
        routing.models.push(fallback);
        routing.provider.order.push("Changed");
        routing.provider.maxPrice.prompt = 99;
      });
      const provider = createSpendBudgetedModelProvider(factory(r.fetch, routing), budget);
      await expect(invoke(provider, method)).resolves.toMatchObject({ content: "Hello" });
      expect(routing.models).toEqual([primary, fallback]);
      expect(r.bodies).toHaveLength(1);
      expect(r.bodies[0]).toMatchObject({ models: [primary], provider: { order: ["Allowed"], max_price: { prompt: 1 } }, max_tokens: 16 });
      expect(budget.snapshot().usd).toBeCloseTo(0.000008, 12);
      expect(budget.reservedSnapshot()).toEqual(ZERO_SPEND);
      // A fresh attempt validates fresh options, rather than retaining the preceding attempt's snapshot.
      await expect(invoke(provider, method)).rejects.toThrow("openRouter.models");
      expect(r.calls).toHaveLength(1);
    });

    it(`P1 repair2 ${method}: keeps overlapping reservations isolated for the same request and provider`, async () => {
      const r = recorder(method, primary);
      const routing = { models: [primary], provider: { order: ["First"] } };
      const reserved = deferred();
      const release = deferred();
      let reservations = 0;
      const budget = ledger(false, async () => {
        if (++reservations === 1) {
          routing.provider.order = ["Second"];
          reserved.resolve();
          await release.promise;
        } else {
          routing.models.push(fallback);
        }
      });
      const provider = createSpendBudgetedModelProvider(factory(r.fetch, routing), budget);
      const first = invoke(provider, method);
      await reserved.promise;
      try {
        await invoke(provider, method);
      } finally {
        release.resolve();
        await first;
      }
      expect(reservations).toBe(2);
      expect(r.bodies).toHaveLength(2);
      expect(r.bodies[0]).toMatchObject({ models: [primary], provider: { order: ["Second"] } });
      expect(r.bodies[1]).toMatchObject({ models: [primary], provider: { order: ["First"] } });
      expect(budget.snapshot().usd).toBeCloseTo(0.000016, 12);
      expect(budget.reservedSnapshot()).toEqual(ZERO_SPEND);
    });

    it(`P1 repair2 ${method}: preserves the snapshot across nested run and shared ledgers`, async () => {
      const r = recorder(method, primary);
      const routing = { models: [primary] };
      const shared = ledger();
      const run = ledger(false, () => { routing.models.push(fallback); });
      const provider = createRunCappedModelProvider(createSpendBudgetedModelProvider(factory(r.fetch, routing), shared), run);
      await expect(invoke(provider, method)).resolves.toMatchObject({ content: "Hello" });
      expect(routing.models).toEqual([primary, fallback]);
      expect(r.bodies).toHaveLength(1);
      expect(r.bodies[0]?.models).toEqual([primary]);
      expect(shared.snapshot().usd).toBeCloseTo(0.000008, 12);
      expect(run.snapshot().usd).toBeCloseTo(0.000008, 12);
      expect(shared.reservedSnapshot()).toEqual(ZERO_SPEND);
      expect(run.reservedSnapshot()).toEqual(ZERO_SPEND);
    });

    it(`CONTROL ${method}: budgets an unchanged native model with provider controls`, async () => {
      const r = recorder(method, primary);
      const budget = ledger();
      const provider = createSpendBudgetedModelProvider(factory(r.fetch, { models: [primary, primary], provider: controls }), budget);
      expect((await invoke(provider, method))?.content).toBe("Hello");
      expect(r.calls).toHaveLength(1);
      expect(r.bodies[0]?.max_tokens).toBe(16);
      expect(budget.snapshot()).toMatchObject({ inputTokens: 4, outputTokens: 2, totalTokens: 6 });
      expect(budget.snapshot().usd).toBeCloseTo(0.000008, 12);
    });

    it(`CONTROL ${method}: leaves non-OpenRouter budgeted endpoints unchanged`, async () => {
      const r = recorder(method, primary);
      const options = { id: spec, model: primary, baseUrl: "https://compatible.example/v1", fetch: r.fetch, openRouter: { models: [fallback] } };
      const physical = new models.ChatCompletionsCompatibleProvider(options as ConstructorParameters<typeof models.ChatCompletionsCompatibleProvider>[0]);
      expect((await invoke(createSpendBudgetedModelProvider(physical, ledger()), method))?.content).toBe("Hello");
      expect(r.bodies[0]).not.toHaveProperty("models");
      expect(r.bodies[0]).not.toHaveProperty("provider");
    });
  }

  it.each(gatewayModes)("P2 rejects explicit controls on $name gateway selection before any fetch", ({ options }) => {
    const r = recorder("generate");
    const config = { env: gatewayEnv, fetch: r.fetch, retry: false, ...options, openRouter: { provider: controls, models: [primary, fallback] } };
    expect(() => models.createProviderFromModel(spec, config)).toThrow(/openRouter.*direct OpenRouter route.*one-key gateway/);
    expect(r.calls).toHaveLength(0);
  });

  it.each(gatewayModes)("CONTROL: $name gateway selection remains unchanged without native options", async ({ options }) => {
    const r = recorder("generate");
    const provider = models.createProviderFromModel(spec, { env: gatewayEnv, fetch: r.fetch, retry: false, ...options });
    await provider.generate(request);
    expect(r.calls).toEqual([`${gatewayRoot}/models`, `${gatewayRoot}/chat/completions`]);
    expect(r.bodies[0]?.model).toBe(`openrouter/${primary}`);
    expect(r.bodies[0]).not.toHaveProperty("provider");
    expect(r.bodies[0]).not.toHaveProperty("models");
  });

  it("retains native controls when an own vendor key wins over automatic gateway routing", async () => {
    const r = recorder("generate");
    const config = { env: { ...gatewayEnv, OPENROUTER_API_KEY: "fixture" }, fetch: r.fetch, retry: false, openRouter: { provider: controls } };
    await models.createProviderFromModel(spec, config).generate(request);
    expect(r.calls).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);
    expect(r.bodies[0]?.provider).toEqual({ allow_fallbacks: false, max_price: { prompt: 1 }, data_collection: "deny", zdr: true });
  });
});
