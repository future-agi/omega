// OpenRouter routing variants read the base model's limits.
//
// OpenRouter documents two kinds of model-id suffix (https://openrouter.ai/docs/guides/routing/model-variants/overview):
// routing variants (`:nitro`, `:floor`, `:exacto`, `:online`) are accepted on any model, change only provider
// ordering or eligibility, and the model's metadata is the base model's; catalog variants (`:free`, `:batch`,
// `:thinking`, `:extended`) are separate catalog entries whose context length and pricing can differ. Only the
// suffixes on that page are variants. A route with no declared output limit makes a hard spend budget reserve,
// and send as `max_tokens`, a flat 1,024, which a thinking model spends on reasoning before it answers.
import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, createProviderFromModel } from "../models.js";
import { MAX_DERIVED_OUTPUT_RESERVE_TOKENS } from "../model-output-reserve.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider, type OmegaSpendBudgetPolicy } from "../spend-budget.js";
import type { ModelRequest } from "../types.js";
import { routeModelLimits } from "./route-limits.js";

const BASE = "openai/gpt-5.5";
const ROUTING_VARIANT_IDS = [
  `${BASE}:nitro`,
  `${BASE}:floor`,
  `${BASE}:exacto`,
  `${BASE}:online`,
  `${BASE}:nitro:exacto`,
  `${BASE}:exacto:floor:nitro`
];
const CATALOG_VARIANT_IDS = [
  `${BASE}:free`,
  `${BASE}:batch`,
  `${BASE}:thinking`,
  `${BASE}:extended`,
  `${BASE}:free:nitro`,
  `${BASE}:nitro:free`
];

function baseLimits() {
  const limits = routeModelLimits({ providerId: "openrouter", modelId: BASE });
  expect(limits?.outputTokens?.value).toBe(128_000);
  return limits;
}

describe("routeModelLimits for OpenRouter routing variants", () => {
  for (const modelId of ROUTING_VARIANT_IDS) {
    it(`${modelId} on the openrouter route reads the limits of ${BASE}`, () => {
      expect(routeModelLimits({ providerId: "openrouter", modelId })).toEqual(baseLimits());
    });
  }

  it("a Chat Completions provider pointed at OpenRouter reads the base model's limits for a routing variant", () => {
    const direct = new ChatCompletionsCompatibleProvider({ model: `${BASE}:nitro`, baseUrl: "https://openrouter.ai/api/v1/", apiKey: "k" });
    expect(direct.limits).toEqual(baseLimits());
    const gemini = new ChatCompletionsCompatibleProvider({ model: "google/gemini-3.5-flash:exacto", baseUrl: "https://openrouter.ai/api/v1", apiKey: "k" });
    expect(gemini.limits).toEqual(routeModelLimits({ modelId: "google/gemini-3.5-flash" }));
  });

  it("a route that names no provider does not strip OpenRouter suffixes (control)", () => {
    expect(routeModelLimits({ modelId: `${BASE}:nitro` })).toBeUndefined();
  });

  it("a Chat Completions provider on another host does not strip OpenRouter suffixes (control)", () => {
    const other = new ChatCompletionsCompatibleProvider({ model: `${BASE}:nitro`, baseUrl: "https://llm.example.test/v1", apiKey: "k" });
    expect(other.limits).toBeUndefined();
  });

  for (const spec of [`groq:${BASE}:nitro`, `deepseek:${BASE}:online`]) {
    it(`vendor route ${spec} does not strip OpenRouter suffixes (control)`, () => {
      expect(createProviderFromModel(spec, { apiKey: "k", env: { OMEGA_MODEL_RETRY: "off" } }).limits).toBeUndefined();
    });
  }

  it("a provider built from openrouter:<model>:nitro declares the base model's limits", () => {
    const provider = createProviderFromModel(`openrouter:${BASE}:nitro`, { apiKey: "k", env: { OMEGA_MODEL_RETRY: "off" } });
    expect(provider.limits).toEqual(baseLimits());
  });

  for (const modelId of CATALOG_VARIANT_IDS) {
    it(`${modelId} is a separate catalog entry and declares no limits (control)`, () => {
      expect(routeModelLimits({ providerId: "openrouter", modelId })).toBeUndefined();
      expect(routeModelLimits({ modelId })).toBeUndefined();
    });
  }

  for (const modelId of ["@preset/my-preset", `${BASE}@preset/my-preset`, `@preset/my-preset:nitro`]) {
    it(`preset id ${modelId} declares no limits (control)`, () => {
      expect(routeModelLimits({ providerId: "openrouter", modelId })).toBeUndefined();
      expect(routeModelLimits({ modelId })).toBeUndefined();
    });
  }

  for (const modelId of [`${BASE}:turbo`, `${BASE}:NITRO`, `${BASE}:nitro-fast`, `${BASE}:turbo:nitro`, `${BASE}:`]) {
    it(`unknown suffix in ${modelId} is not stripped (control)`, () => {
      expect(routeModelLimits({ providerId: "openrouter", modelId })).toBeUndefined();
    });
  }

  it("a direct vendor route does not strip OpenRouter suffixes (control)", () => {
    expect(routeModelLimits({ providerId: "openai", modelId: "gpt-5.5:nitro" })).toBeUndefined();
  });

  it("an id without a suffix keeps its limits (control)", () => {
    expect(routeModelLimits({ providerId: "openrouter", modelId: BASE })?.outputTokens?.value).toBe(128_000);
  });
});

const MODEL = `openrouter:${BASE}:nitro`;
const POLICY: OmegaSpendBudgetPolicy = {
  mode: "block",
  maxRunTokens: 500_000,
  maxRunUsd: 2,
  priceTable: { [MODEL]: { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10 } }
};
const request: ModelRequest = {
  agent: { id: "variant-limits", name: "Variant", instructions: "Answer.", model: MODEL, tools: [] },
  messages: [{ role: "user", content: "Say hi." }],
  tools: [],
  modalities: ["text"]
};

function wire() {
  const caps: (number | undefined)[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { max_tokens?: number; model?: string };
    caps.push(body.max_tokens);
    expect(body.model).toBe(`${BASE}:nitro`);
    return new Response(
      JSON.stringify({
        choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 }
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as unknown as typeof fetch;
  return { caps, provider: createProviderFromModel(MODEL, { apiKey: "k", env: { OMEGA_MODEL_RETRY: "off" }, fetch: fetchImpl }) };
}

describe("hard spend budget on an OpenRouter routing variant", () => {
  it("reserve() gives the base model's derived output reserve, not the flat 1,024", async () => {
    const { provider } = wire();
    const reservation = await createSpendBudgetLedger({ policy: POLICY }).reserve(provider, request);
    expect(reservation.maxOutputTokens).toBe(MAX_DERIVED_OUTPUT_RESERVE_TOKENS);
  });

  it("the budgeted call sends that reserve as max_tokens and keeps the suffix on the wire", async () => {
    const { caps, provider } = wire();
    const budgeted = createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy: POLICY }));
    await budgeted.generate(request);
    expect(caps).toEqual([MAX_DERIVED_OUTPUT_RESERVE_TOKENS]);
  });

  it("a catalog variant keeps the flat 1,024 (control)", async () => {
    const free = `openrouter:${BASE}:free`;
    const provider = createProviderFromModel(free, { apiKey: "k", env: { OMEGA_MODEL_RETRY: "off" } });
    const policy: OmegaSpendBudgetPolicy = { ...POLICY, priceTable: { [free]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } };
    const reservation = await createSpendBudgetLedger({ policy }).reserve(provider, { ...request, agent: { ...request.agent, model: free } });
    expect(reservation.maxOutputTokens).toBe(1_024);
  });
});
