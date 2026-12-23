/**
 * The default model of every provider has a list price, or a reason why it has none; and each price has its own long-prompt
 * limit and its own dearer tier.
 */
import { describe, expect, it } from "vitest";
import {
  modelCallPrice,
  modelListPrice,
  OMEGA_MODEL_CALL_RATES,
  OMEGA_MODEL_LIST_PRICES,
} from "./model-list-prices.js";
import { BUILTIN_ENDPOINTS } from "./model-registry/builtin-providers.js";
import { PROVIDER_LIST_PRICES } from "./provider-list-prices.js";
import { knownModelPrice } from "./spend-budget.js";
/** The defaults with no list price, and why (read on 2026-12-23). A new default without a price has to be added here or priced. */
const NO_LIST_PRICE: Readonly<Record<string, string>> = {
  "ai21:jamba-mini": "the price page cannot be read signed out",
  "apertis:gpt-4o-mini": "the pages list plans, no price per token",
  "azure:azure-deployment": "the name of the person's own deployment",
  "clova:HCX-005": "priced in won",
  "doubleword:openai/gpt-oss-20b": "not on the price page",
  "featherless:meta-llama/Meta-Llama-3.1-8B-Instruct": "billed by plan",
  "github-copilot:gpt-4o": "billed by plan",
  "gitlab:duo-chat": "billed by plan",
  "huggingface:meta-llama/Llama-3.3-70B-Instruct":
    "the price is that of the provider which serves the call",
  "nebius:google/gemma-3-27b-it": "the price page cannot be read signed out",
  "nvidia:thinkingmachines/inkling-2-small": "no price per token is published",
  "opencode:big-pickle": "free for a limited time, with no regular price",
  "perplexity:sonar": "not on the price page",
  "sarvam:sarvam-105b": "priced in rupees",
  "snowflake-cortex:llama3.1-70b": "priced in credits",
};
const LOCAL = new Set(["ollama", "lmstudio"]);
describe("the default model of every provider", () => {
  // The Codex endpoint is billed by the ChatGPT plan.
  const defaults = BUILTIN_ENDPOINTS.filter(
    (endpoint) => !LOCAL.has(endpoint.providerId) && endpoint.id !== "codex",
  ).map(
    (endpoint) =>
      `${endpoint.id === "vertex" ? "vertex" : endpoint.providerId}:${endpoint.defaultModel}`,
  );
  it("reads the defaults of the whole registry", () => {
    expect(defaults.length).toBeGreaterThan(30);
    expect(defaults).toContain("xai:grok-4.3");
  });
  it("has a list price, or a reason why it has none, and never both", () => {
    const unpriced = [...new Set(defaults.filter((id) => modelListPrice(id) === undefined))].sort();
    expect(unpriced).toEqual(Object.keys(NO_LIST_PRICE).sort());
  });
});
describe("each price has its own long-prompt limit", () => {
  const rates = (id: string, inputTokens: number): number[] => {
    const price = modelCallPrice(modelListPrice(id)!, { inputTokens });
    return [price.inputPerMillionUsd, price.outputPerMillionUsd];
  };
  it.each([
    // "≥ 200k prompt tokens": a prompt of exactly 200,000 is long.
    ["xai:grok-4.3", 199_999, [1.25, 2.5]],
    ["xai:grok-4.3", 200_000, [2.5, 5]],
    ["xai:grok-4.3", 200_001, [2.5, 5]],
    // "for prompts over 100,000 tokens": a prompt of exactly 100,000 is short.
    ["anthropic:claude-haiku-5-5", 100_000, [0.1, 0.5]],
    ["anthropic:claude-haiku-5-5", 100_001, [0.5, 2.5]],
    // OpenAI: above 272,000. OpenRouter: from 272,000 on.
    ["openai:gpt-6.2-sol", 272_000, [2, 10]],
    ["openai:gpt-6.2-sol", 272_001, [4, 15]],
    ["openrouter:openai/gpt-6.2-sol", 271_999, [2, 10]],
    ["openrouter:openai/gpt-6.2-sol", 272_000, [4, 15]],
    ["openrouter:openai/gpt-6.2-sol", 272_001, [4, 15]],
    // No long-prompt price on the page.
    ["groq:openai/gpt-oss-120b", 1_000_000, [0.33, 0.71]],
  ] as const)("%s at %i input tokens", (id, inputTokens, expected) => {
    expect(rates(id, inputTokens)).toEqual(expected);
  });
  it("changes at that limit, and nowhere else, for every price that has one", () => {
    const long = Object.entries(OMEGA_MODEL_CALL_RATES).filter(
      ([, call]) => call.long !== undefined,
    );
    expect(long.length).toBeGreaterThan(15);
    for (const [id, call] of long) {
      const list = modelListPrice(id)!;
      const from = call.longFrom ?? 272_001;
      expect(modelCallPrice(list, { inputTokens: from - 1 }), id).toBe(list);
      expect(modelCallPrice(list, { inputTokens: from }), id).toBe(call.long);
      expect(modelCallPrice(list, { inputTokens: from + 1 }), id).toBe(call.long);
    }
  });
});
describe("a dearer service tier of these providers", () => {
  const input = (id: string, serviceTier: string, inputTokens = 0): number =>
    modelCallPrice(modelListPrice(id)!, { serviceTier, inputTokens }).inputPerMillionUsd;
  it("costs twice the rate of that prompt for Grok, and what Telnyx prints for its own", () => {
    expect(input("xai:grok-4.3", "priority")).toBe(2.5);
    expect(input("xai:grok-4.3", "priority", 200_000)).toBe(5);
    expect(input("xai:grok-4.3", "default")).toBe(1.25);
    expect(input("telnyx:zai-org/GLM-5.3-Flash", "priority")).toBe(1.35);
    expect(input("telnyx:zai-org/GLM-5.3-Flash", "flex")).toBe(0.135);
  });
  it("is not Groq's standard tier, which its answers call on_demand", () => {
    expect(input("groq:openai/gpt-oss-120b", "on_demand")).toBe(0.33);
    expect(input("groq:openai/gpt-oss-120b", "performance")).toBe(0.66);
  });
});
describe("a row of one provider", () => {
  it("is a price of that provider alone, never a built-in price of a spend budget, unless it says so", () => {
    const own = PROVIDER_LIST_PRICES.filter((listed) => !listed.builtIn);
    expect(own.length).toBeGreaterThan(60);
    for (const id of own.flatMap((listed) => listed.ids))
      expect(knownModelPrice(id), id).toBeUndefined();
    expect(
      PROVIDER_LIST_PRICES.filter((listed) => listed.builtIn).map((listed) => listed.ids[0]),
    ).toEqual([
      "openrouter:openai/gpt-6.2-sol",
      "openrouter:anthropic/claude-opus-5.6",
      "anthropic:claude-sonnet-5-6",
      "anthropic:claude-opus-4-7",
    ]);
    // A built-in price has no dearer long-prompt rate that a spend budget would miss, but for the OpenAI models listed before.
    for (const listed of PROVIDER_LIST_PRICES.filter(
      (candidate) => candidate.builtIn && !candidate.ids[0]!.includes("openai"),
    )) {
      expect(OMEGA_MODEL_CALL_RATES[listed.ids[0]!]?.long, listed.ids[0]).toBeUndefined();
    }
  });
  it("gives no price to the same model at another provider", () => {
    expect(modelListPrice("groq:openai/gpt-oss-120b")?.inputPerMillionUsd).toBe(0.33);
    expect(modelListPrice("baseten:openai/gpt-oss-120b")?.inputPerMillionUsd).toBe(0.1);
    for (const id of [
      "nvidia:openai/gpt-oss-120b",
      "apertis:gpt-4o-mini",
      "github-copilot:gpt-4o",
      "poe:gpt-4o",
      "openai/gpt-oss-120b",
    ])
      expect(modelListPrice(id), id).toBeUndefined();
    expect(OMEGA_MODEL_LIST_PRICES).toEqual(expect.arrayContaining([...PROVIDER_LIST_PRICES]));
  });
});
