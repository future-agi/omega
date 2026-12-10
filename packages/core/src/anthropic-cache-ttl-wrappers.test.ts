import { describe, expect, it } from "vitest";
import { createSpendBudgetLedger, type OmegaModelPrice } from "./spend-budget.js";
import { InMemoryModelResponseCache, withModelResponseCache } from "./model-response-cache.js";
import { withModelFallbacks } from "./model-fallbacks.js";
import { createModelRateLimiter, withModelRateLimit } from "./model-rate-limiter.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { modelProviderDeclaration } from "./model-provider-declaration.js";
import { withModelFallback } from "./prebuilt-retry.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { summarizeDocuments } from "./response-synthesis.js";
import { functionModel } from "./testing/scripted-model.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// A provider that writes one-hour prompt-cache entries declares `cacheWriteTtl: "1h"`. A wrapper must carry it,
// or a hard budget reserves that provider's input at the five-minute write rate.

const claude: OmegaModelPrice = { inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.3, cacheWritePerMillionUsd: 3.75 };
const model = (ttl?: "5m" | "1h"): ModelProvider => ({ id: "claude", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
  ...(ttl === undefined ? {} : { cacheWriteTtl: ttl }),
  hardBudget: { estimateInputTokens: () => 1_000_000 }, async generate() { throw new Error("ledger-only fixture"); } });
const request: ModelRequest = { agent: { id: "a", name: "A", instructions: "Answer", model: "claude" },
  messages: [{ role: "user", content: "go" }], tools: [], modalities: ["text"], maxOutputTokens: 1 };
const reserved = async (provider: ModelProvider): Promise<number> =>
  (await createSpendBudgetLedger({ policy: { maxRunUsd: 100, priceTable: { claude } } }).reserve(provider, request)).reservedSpend.usd;
const ONE_HOUR = 6 + 15 / 1_000_000;
const FIVE_MIN = 3.75 + 15 / 1_000_000;
const limiter = () => createModelRateLimiter({ requestsPerSecond: 1000, burst: 1000 });

describe("provider wrappers carry the cache-write lifetime", () => {
  it("reserves the one-hour rate on the raw provider (control)", async () => {
    expect(await reserved(model("1h"))).toBeCloseTo(ONE_HOUR, 9);
  });
  it("reserves the one-hour rate through withModelFallbacks", async () => {
    expect(await reserved(withModelFallbacks(model("1h"), []))).toBeCloseTo(ONE_HOUR, 9);
  });
  it("reserves the one-hour rate through withModelRateLimit", async () => {
    expect(await reserved(withModelRateLimit(model("1h"), limiter()))).toBeCloseTo(ONE_HOUR, 9);
  });
  it("reserves the one-hour rate through withModelResponseCache", async () => {
    expect(await reserved(withModelResponseCache(model("1h"), new InMemoryModelResponseCache()))).toBeCloseTo(ONE_HOUR, 9);
  });
  it("reserves the one-hour rate through the retrying provider", async () => {
    expect(await reserved(createRetryingModelProvider(model("1h")))).toBeCloseTo(ONE_HOUR, 9);
  });
  it("projects the lifetime in the shared declaration", () => {
    expect(modelProviderDeclaration(model("1h")).cacheWriteTtl).toBe("1h");
  });
  it("keeps the five-minute reservation through wrappers for a five-minute or unset provider (control)", async () => {
    for (const ttl of ["5m", undefined] as const) {
      expect(await reserved(withModelFallbacks(model(ttl), []))).toBeCloseTo(FIVE_MIN, 9);
      expect(await reserved(withModelRateLimit(model(ttl), limiter()))).toBeCloseTo(FIVE_MIN, 9);
      expect(await reserved(withModelResponseCache(model(ttl), new InMemoryModelResponseCache()))).toBeCloseTo(FIVE_MIN, 9);
    }
  });
  it("declares the costliest lifetime of a fallback chain: one-hour if any member writes one-hour entries", async () => {
    expect(await reserved(withModelFallbacks(model("5m"), [model("1h")]))).toBeCloseTo(ONE_HOUR, 9);
    expect(await reserved(withModelFallbacks(model("1h"), [model("5m")]))).toBeCloseTo(ONE_HOUR, 9);
    expect(await reserved(withModelFallbacks(model("5m"), [model(undefined)]))).toBeCloseTo(FIVE_MIN, 9);
  });
});

describe("the other fallback wrappers declare the costliest cache-write lifetime", () => {
  // `withModelFallback` does not forward `hardBudget` itself (the ledger reserves per physical member), so its
  // declaration is asserted directly; the failover composite is reserved through as well.
  const wrappers: Array<[string, (primary: ModelProvider, rest: ModelProvider[]) => ModelProvider]> = [
    ["withModelFallback (prebuilt-retry)", (primary, rest) => withModelFallback([primary, ...rest])],
    ["createProviderFailover", (primary, rest) => createProviderFailover({ providers: [primary, ...rest] })]
  ];
  for (const [name, wrap] of wrappers) {
    it(`${name}: declares "1h" when the fallback writes one-hour entries (5m + 1h)`, () => {
      expect(wrap(model("5m"), [model("1h")]).cacheWriteTtl).toBe("1h");
    });
    it(`${name}: declares "1h" when the primary does (1h + 5m)`, () => {
      expect(wrap(model("1h"), [model("5m")]).cacheWriteTtl).toBe("1h");
    });
    it(`${name}: keeps the primary's five-minute declaration (control)`, () => {
      expect(wrap(model("5m"), [model("5m")]).cacheWriteTtl).toBe("5m");
    });
    it(`${name}: leaves cacheWriteTtl absent when no member declares one (control)`, () => {
      expect("cacheWriteTtl" in wrap(model(undefined), [model(undefined)])).toBe(false);
    });
  }
  it("createProviderFailover reserves the one-hour rate for 5m + 1h and 1h + 5m", async () => {
    expect(await reserved(createProviderFailover({ providers: [model("5m"), model("1h")] }))).toBeCloseTo(ONE_HOUR, 9);
    expect(await reserved(createProviderFailover({ providers: [model("1h"), model("5m")] }))).toBeCloseTo(ONE_HOUR, 9);
  });
  it("createProviderFailover reserves the five-minute rate for unset + unset (control)", async () => {
    expect(await reserved(createProviderFailover({ providers: [model(undefined), model(undefined)] }))).toBeCloseTo(FIVE_MIN, 9);
  });
});

describe("response synthesis sums the one-hour split", () => {
  it("keeps cacheWrite1hInputTokens in the summed usage", async () => {
    const m = functionModel({ respond: () => "ok" });
    const original = m.generate.bind(m);
    const withUsage: ModelProvider = { ...m, id: m.id, supports: m.supports, generate: async (r) => ({ ...(await original(r)), usage: { inputTokens: 10, cacheWriteInputTokens: 5, cacheWrite1hInputTokens: 3 } }) };
    const result = await summarizeDocuments([{ pageContent: "aa", metadata: {} }, { pageContent: "bb", metadata: {} }],
      { model: withUsage, maxInputTokens: 1000, strategy: "map_reduce" });
    expect(result.calls).toBeGreaterThan(0);
    expect(result.usage.cacheWriteInputTokens).toBe(5 * result.calls);
    expect(result.usage.cacheWrite1hInputTokens).toBe(3 * result.calls);
  });
});
