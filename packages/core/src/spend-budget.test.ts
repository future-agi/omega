import { describe, expect, it } from "vitest";
import {
  OMEGA_SPEND_BUDGET_PROTOCOL,
  OMEGA_KNOWN_MODEL_PRICES,
  OmegaSpendBudgetExceededError,
  ZERO_SPEND,
  accrueSpend,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  estimateHardRequestInputTokens,
  estimateRequestTokens,
  estimateSerializedInputTokensUpperBound,
  evaluateSpendBudget,
  knownModelPrice,
  planSpendBudgetCall,
  priceEstimateUsd,
  priceTokensUsd,
  settleSpendBudgetCall,
  type OmegaModelPrice,
  type OmegaSpendBudgetPolicy
} from "./spend-budget.js";
import { chatCompletionsModel } from "./framework.js";
import type { Message, ModelProvider, ModelRequest } from "./types.js";

const PRICE: Readonly<Record<string, OmegaModelPrice>> = {
  "gpt-x": { inputPerMillionUsd: 10, outputPerMillionUsd: 30 }
};

const msgs = (text: string): Message[] => [{ role: "user", content: text }];

describe("estimateRequestTokens", () => {
  it("estimates input via a char/4 heuristic + a reserved output allowance", () => {
    const e = estimateRequestTokens(msgs("a".repeat(40)), 100);
    expect(e.inputTokens).toBe(10); // 40 chars / 4
    expect(e.reservedOutputTokens).toBe(100);
    expect(e.totalTokens).toBe(110);
  });
  it("defaults the output reserve when omitted", () => {
    const e = estimateRequestTokens(msgs("hello"));
    expect(e.reservedOutputTokens).toBe(1024);
  });
  it("counts tool-call payloads in assistant messages", () => {
    const withTools: Message[] = [{ role: "assistant", content: "", toolCalls: [{ id: "t1", name: "run", arguments: { cmd: "ls -la /very/long/path" } }] }];
    expect(estimateRequestTokens(withTools, 0).inputTokens).toBeGreaterThan(0);
  });
  it("accounts for function declarations in input tokens", () => {
    const withoutTools = estimateRequestTokens(msgs("hi"), 0);
    const withTools = estimateRequestTokens(msgs("hi"), 0, [
      {
        name: "lookup",
        description: "Look up a record",
        inputSchema: { type: "object", properties: { query: { type: "string", description: "x".repeat(200) } } }
      }
    ]);
    expect(withTools.inputTokens).toBeGreaterThan(withoutTools.inputTokens);
  });
});

describe("priceTokensUsd / priceEstimateUsd", () => {
  it("prices input + output separately per million tokens", () => {
    // 1,000,000 input @ $10/M + 1,000,000 output @ $30/M = $40
    expect(priceTokensUsd(1_000_000, 1_000_000, "gpt-x", PRICE)).toBeCloseTo(40);
  });
  it("returns undefined for an unpriced model (honest: USD cannot be enforced)", () => {
    expect(priceTokensUsd(1000, 1000, "unknown", PRICE)).toBeUndefined();
    const e = priceEstimateUsd(estimateRequestTokens(msgs("hi"), 10), "unknown", PRICE);
    expect(e.usd).toBeUndefined();
  });
  it("attaches a USD figure to a priced estimate", () => {
    const e = priceEstimateUsd(estimateRequestTokens(msgs("a".repeat(40)), 0), "gpt-x", PRICE);
    expect(e.usd).toBeCloseTo((10 / 1_000_000) * 10); // 10 input tokens @ $10/M
  });
  it("prices canonical/global Gemini separately from an explicitly regional route", () => {
    expect(OMEGA_KNOWN_MODEL_PRICES["vertex:gemini-3.5-flash"]).toEqual({
      inputPerMillionUsd: 1.5,
      outputPerMillionUsd: 9,
      cacheReadPerMillionUsd: 0.15
    });
    expect(knownModelPrice("vertex:gemini-3.5-flash")).toEqual({
      inputPerMillionUsd: 1.5,
      outputPerMillionUsd: 9,
      cacheReadPerMillionUsd: 0.15
    });
    expect(knownModelPrice("vertex:gemini-3.5-flash@us-central1")).toEqual({
      inputPerMillionUsd: 1.65,
      outputPerMillionUsd: 9.9,
      cacheReadPerMillionUsd: 0.165
    });
    expect(knownModelPrice("vertex:gemini-3.5-flash@global")).toEqual({
      inputPerMillionUsd: 1.5,
      outputPerMillionUsd: 9,
      cacheReadPerMillionUsd: 0.15
    });
    expect(knownModelPrice("vertex:gemini-3.5-pro@us-central1")).toBeUndefined();
    expect(knownModelPrice("vertex:gemini-3.5-flash@us-central1/endpoint")).toBeUndefined();
    expect(priceTokensUsd(1_000_000, 1_000_000, "vertex:gemini-3.5-flash")).toBeCloseTo(10.5);
    expect(priceTokensUsd(1_000_000, 1_000_000, "vertex:gemini-3.5-flash@us-central1")).toBeCloseTo(11.55);
    // An explicit route table is authoritative, so deployment code can suppress a canonical
    // built-in when another provider on the same failover route is unpriced.
    expect(priceTokensUsd(1, 1, "vertex:gemini-3.5-flash", {})).toBeUndefined();
  });
  it("treats malformed rates as unpriced", () => {
    expect(priceTokensUsd(1, 1, "bad", { bad: { inputPerMillionUsd: Number.NaN, outputPerMillionUsd: 1 } })).toBeUndefined();
  });
});

describe("accrueSpend", () => {
  it("folds usage and prices it", () => {
    const after = accrueSpend(ZERO_SPEND, { inputTokens: 1_000_000, outputTokens: 0 }, "gpt-x", PRICE);
    expect(after.inputTokens).toBe(1_000_000);
    expect(after.usd).toBeCloseTo(10);
  });
  it("is a no-op for undefined usage and 0 USD when unpriced", () => {
    expect(accrueSpend(ZERO_SPEND, undefined, "gpt-x", PRICE)).toEqual(ZERO_SPEND);
    expect(accrueSpend(ZERO_SPEND, { totalTokens: 50 }, "unknown", PRICE).usd).toBe(0);
  });
  // Thinking tokens are BILLED at the output rate. Discarding them would undercharge every run.
  it("bills reported reasoning tokens as generated output", () => {
    const after = accrueSpend(
      ZERO_SPEND,
      { inputTokens: 1_000_000, outputTokens: 500_000, reasoningTokens: 500_000, totalTokens: 2_000_000 },
      "gpt-x",
      PRICE
    );
    expect(after.inputTokens).toBe(1_000_000);
    expect(after.outputTokens).toBe(1_000_000); // 500k visible + 500k reasoning
    expect(after.totalTokens).toBe(2_000_000);
    // $10 input + $30 output — the reasoning half of the output is charged, not free.
    expect(after.usd).toBeCloseTo(40);
  });
});

describe("prompt-cache tokens", () => {
  const CACHED: Readonly<Record<string, OmegaModelPrice>> = {
    claude: { inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.3, cacheWritePerMillionUsd: 3.75 }
  };
  const usage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadInputTokens: 500_000, cacheWriteInputTokens: 250_000 };

  it("charges cached input at the cache rates when the price sets them", () => {
    // 250k uncached at $3 + 500k read at $0.30 + 250k written at $3.75.
    expect(accrueSpend(ZERO_SPEND, usage, "claude", CACHED).usd).toBeCloseTo(0.75 + 0.15 + 0.9375);
    const settled = settleSpendBudgetCall({
      policy: { maxRunUsd: 10, priceTable: CACHED },
      spent: ZERO_SPEND,
      estimate: { inputTokens: 10, reservedOutputTokens: 10, totalTokens: 20 },
      usage,
      modelId: "claude"
    });
    expect(settled.spend.inputTokens).toBe(1_000_000);
    expect(settled.spend.usd).toBeCloseTo(1.8375);
  });

  it("prices Vertex gemini-3.5-flash cached input at its 90% discount by default", () => {
    // 1M input of which 800k cached, global: 200k at $1.50 + 800k at $0.15; regional: $1.65 and $0.165.
    const cachedUsage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadInputTokens: 800_000 };
    expect(accrueSpend(ZERO_SPEND, cachedUsage, "vertex:gemini-3.5-flash").usd).toBeCloseTo(0.3 + 0.12);
    expect(accrueSpend(ZERO_SPEND, cachedUsage, "vertex:gemini-3.5-flash@us-central1").usd).toBeCloseTo(0.33 + 0.132);
    expect(accrueSpend(ZERO_SPEND, { inputTokens: 1_000_000, outputTokens: 0 }, "vertex:gemini-3.5-flash").usd).toBeCloseTo(1.5);
  });

  it("prices GLM-5 on Vertex MaaS (global) by default, cached input at its cache-hit rate", () => {
    const glm5 = { inputPerMillionUsd: 1, outputPerMillionUsd: 3.2, cacheReadPerMillionUsd: 0.1 };
    expect(OMEGA_KNOWN_MODEL_PRICES["vertex-maas:zai-org/glm-5-maas"]).toEqual(glm5);
    expect(knownModelPrice("vertex-maas:zai-org/glm-5-maas@global")).toEqual(glm5);
    // 1M input of which 800k cached, and 100k output: 200k at $1 + 800k at $0.10 + 100k at $3.20.
    const cachedUsage = { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadInputTokens: 800_000 };
    expect(accrueSpend(ZERO_SPEND, cachedUsage, "vertex-maas:zai-org/glm-5-maas").usd).toBeCloseTo(0.2 + 0.08 + 0.32);
    // Google publishes no regional GLM rates, so a region-qualified id stays unpriced, as does another MaaS model.
    expect(knownModelPrice("vertex-maas:zai-org/glm-5-maas@us-central1")).toBeUndefined();
    expect(knownModelPrice("vertex-maas:meta/llama-4-maverick-17b-128e-instruct-maas")).toBeUndefined();
  });

  it("charges cached input at the input rate when the price has no cache rates", () => {
    expect(accrueSpend(ZERO_SPEND, usage, "gpt-x", PRICE).usd).toBeCloseTo(10);
  });

  it("lets cached tokens push a run over its token cap", () => {
    const settled = settleSpendBudgetCall({
      policy: { maxRunTokens: 500 },
      spent: ZERO_SPEND,
      estimate: { inputTokens: 10, reservedOutputTokens: 10, totalTokens: 20 },
      usage: { inputTokens: 1_030, outputTokens: 8, cacheReadInputTokens: 900, cacheWriteInputTokens: 100 },
      modelId: "claude"
    });
    expect(settled.decision).toMatchObject({ status: "block", dimension: "tokens" });
  });

  it("settles a ledger reservation at the cache rates", async () => {
    const physical: ModelProvider = {
      id: "claude",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 10 },
      async generate() {
        return { content: "ok", usage };
      }
    };
    const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 10, priceTable: CACHED, reserveOutputTokens: 10 } });
    const provider = createSpendBudgetedModelProvider(physical, ledger);
    await provider.generate({
      agent: { id: "a", name: "A", instructions: "work", model: "claude" },
      messages: [{ role: "user", content: "go" }],
      tools: [],
      modalities: ["text"]
    });
    expect(ledger.snapshot().inputTokens).toBe(1_000_000);
    expect(ledger.snapshot().usd).toBeCloseTo(1.8375);
  });
});

describe("evaluateSpendBudget", () => {
  const estimate = { inputTokens: 100, reservedOutputTokens: 100, totalTokens: 200 };

  it("allows a call within the token budget", () => {
    const policy: OmegaSpendBudgetPolicy = { maxRunTokens: 1000 };
    expect(evaluateSpendBudget({ policy, spent: ZERO_SPEND, estimate }).status).toBe("ok");
  });

  it("blocks (default mode) when projected tokens exceed the budget", () => {
    const policy: OmegaSpendBudgetPolicy = { maxRunTokens: 150 };
    const d = evaluateSpendBudget({ policy, spent: ZERO_SPEND, estimate });
    expect(d.status).toBe("block");
    expect(d.dimension).toBe("tokens");
    expect(d.projected).toBe(200);
    expect(d.limit).toBe(150);
  });

  it("warns instead of blocking in warn mode", () => {
    const policy: OmegaSpendBudgetPolicy = { maxRunTokens: 150, mode: "warn" };
    expect(evaluateSpendBudget({ policy, spent: ZERO_SPEND, estimate }).status).toBe("warn");
  });

  it("accounts for already-accrued spend (projected = spent + estimate)", () => {
    const policy: OmegaSpendBudgetPolicy = { maxRunTokens: 250 };
    const spent = { inputTokens: 100, outputTokens: 0, totalTokens: 100, usd: 0 };
    // 100 spent + 200 estimate = 300 > 250 → block
    expect(evaluateSpendBudget({ policy, spent, estimate }).status).toBe("block");
  });

  it("enforces priced USD and fails closed when a configured USD cap is unpriced", () => {
    const policy: OmegaSpendBudgetPolicy = { maxRunUsd: 0.000001, priceTable: PRICE };
    const pricedEstimate = priceEstimateUsd(estimateRequestTokens(msgs("a".repeat(400)), 0), "gpt-x", PRICE);
    const d = evaluateSpendBudget({ policy, spent: ZERO_SPEND, estimate: pricedEstimate });
    expect(d.status).toBe("block");
    expect(d.dimension).toBe("usd");
    // An unpriced configured ceiling is not silently disabled.
    const unpriced = evaluateSpendBudget({ policy, spent: ZERO_SPEND, estimate });
    expect(unpriced.status).toBe("block");
    expect(unpriced.dimension).toBe("usd");
    expect(unpriced.reason).toContain("no valid price-table entry");
  });
});

describe("planSpendBudgetCall", () => {
  it("derives maxOutputTokens from a conservative Unicode + function-schema upper bound", () => {
    const messages = msgs("😀漢字".repeat(80));
    const tools = [
      {
        name: "unicode_lookup",
        description: "查询😀".repeat(30),
        inputSchema: {
          type: "object",
          properties: { query: { type: "string", description: "é🚀".repeat(100) } }
        }
      }
    ];
    const hardInput = estimateHardRequestInputTokens(messages, tools);
    const maxRunTokens = hardInput + 37;
    const plan = planSpendBudgetCall({
      policy: { maxRunTokens },
      spent: ZERO_SPEND,
      messages,
      tools,
      modelId: "gpt-x"
    });
    expect(hardInput).toBeGreaterThan(messages[0]!.content.length);
    expect(plan.decision.status).toBe("ok");
    expect(plan.maxOutputTokens).toBe(37);
    expect(plan.estimate.inputTokens + plan.maxOutputTokens!).toBeLessThanOrEqual(maxRunTokens);
  });

  it("subtracts actual accrued tokens before deriving the next provider cap", () => {
    const hardInput = estimateHardRequestInputTokens(msgs("next"));
    const spent = { inputTokens: 60, outputTokens: 40, totalTokens: 100, usd: 0 };
    const plan = planSpendBudgetCall({
      policy: { maxRunTokens: hardInput + 125 },
      spent,
      messages: msgs("next"),
      modelId: "gpt-x"
    });
    expect(plan.maxOutputTokens).toBe(25);
  });

  it("uses the per-call reserve as a provider-safe ceiling inside a large task envelope", () => {
    const messages = msgs("large task");
    const hardInput = estimateHardRequestInputTokens(messages);
    const plan = planSpendBudgetCall({
      policy: { maxRunTokens: hardInput + 100_000 },
      spent: ZERO_SPEND,
      messages,
      modelId: "gpt-x"
    });
    expect(plan.maxOutputTokens).toBe(1024);
  });

  it("uses the stricter token/USD-derived output bound", () => {
    const messages = msgs("priced");
    const hardInput = estimateHardRequestInputTokens(messages);
    const inputUsd = (hardInput / 1_000_000) * PRICE["gpt-x"]!.inputPerMillionUsd;
    const plan = planSpendBudgetCall({
      policy: {
        maxRunTokens: hardInput + 500,
        maxRunUsd: inputUsd + (11 / 1_000_000) * PRICE["gpt-x"]!.outputPerMillionUsd,
        priceTable: PRICE
      },
      spent: ZERO_SPEND,
      messages,
      modelId: "gpt-x"
    });
    expect(plan.decision.status).toBe("ok");
    expect(plan.maxOutputTokens).toBeLessThanOrEqual(11);
    expect(plan.maxOutputTokens).toBeGreaterThan(0);
    expect(plan.estimate.usd).toBeLessThanOrEqual(inputUsd + (11 / 1_000_000) * PRICE["gpt-x"]!.outputPerMillionUsd);
  });

  it("blocks before dispatch when USD is unpriced or no output token fits", () => {
    const unpriced = planSpendBudgetCall({
      policy: { maxRunUsd: 1 },
      spent: ZERO_SPEND,
      messages: msgs("hi"),
      modelId: "unknown"
    });
    expect(unpriced.decision.status).toBe("block");
    expect(unpriced.maxOutputTokens).toBeUndefined();
    const hardInput = estimateHardRequestInputTokens(msgs("hi"));
    const exhausted = planSpendBudgetCall({
      policy: { maxRunTokens: hardInput },
      spent: ZERO_SPEND,
      messages: msgs("hi"),
      modelId: "gpt-x"
    });
    expect(exhausted.decision.status).toBe("block");
    expect(exhausted.decision.reason).toBe(`Token limit too low (${hardInput}). The next call to gpt-x could use more than that. Raise the budget (maxRunTokens) to go on.`);
  });

  it("keeps warn mode advisory and uses the legacy heuristic", () => {
    const plan = planSpendBudgetCall({
      policy: { maxRunTokens: 1, reserveOutputTokens: 10, mode: "warn" },
      spent: ZERO_SPEND,
      messages: msgs("abcd"),
      modelId: "gpt-x"
    });
    expect(plan.maxOutputTokens).toBeUndefined();
    expect(plan.estimate.inputTokens).toBe(1);
    expect(plan.decision.status).toBe("warn");
  });
});

describe("settleSpendBudgetCall", () => {
  const estimate = { inputTokens: 40, reservedOutputTokens: 60, totalTokens: 100, usd: 0.0022 };

  it("rejects provider output above the request cap even when the run total still fits", () => {
    const settled = settleSpendBudgetCall({
      policy: { maxRunTokens: 1_000 },
      spent: ZERO_SPEND,
      estimate,
      usage: { inputTokens: 5, outputTokens: 61, totalTokens: 66 },
      modelId: "gpt-x",
      maxOutputTokens: 60
    });
    expect(settled.spend.totalTokens).toBe(66);
    expect(settled.decision).toMatchObject({ status: "block", dimension: "tokens", limit: 60, projected: 61 });
  });

  it("treats total-only usage conservatively when validating the provider cap", () => {
    const settled = settleSpendBudgetCall({
      policy: { maxRunTokens: 1_000 },
      spent: ZERO_SPEND,
      estimate,
      usage: { totalTokens: 61 },
      modelId: "gpt-x",
      maxOutputTokens: 60
    });
    expect(settled.decision).toMatchObject({ status: "block", dimension: "tokens", limit: 60, projected: 61 });
  });

  it("rejects actual token usage above the declared cap", () => {
    const settled = settleSpendBudgetCall({
      policy: { maxRunTokens: 100 },
      spent: ZERO_SPEND,
      estimate,
      usage: { inputTokens: 50, outputTokens: 51, totalTokens: 101 },
      modelId: "gpt-x"
    });
    expect(settled.spend.totalTokens).toBe(101);
    expect(settled.decision).toMatchObject({ status: "block", dimension: "tokens", projected: 101 });
  });

  it("rejects actual priced usage above the USD ceiling", () => {
    const settled = settleSpendBudgetCall({
      policy: { maxRunUsd: 0.001, priceTable: PRICE },
      spent: ZERO_SPEND,
      estimate,
      usage: { inputTokens: 10, outputTokens: 100, totalTokens: 110 },
      modelId: "gpt-x"
    });
    expect(settled.spend.usd).toBeCloseTo(0.0031);
    expect(settled.decision).toMatchObject({ status: "block", dimension: "usd" });
  });

  it("charges the preflight estimate when usage is absent", () => {
    const settled = settleSpendBudgetCall({
      policy: { maxRunTokens: 100, maxRunUsd: 1, priceTable: PRICE },
      spent: ZERO_SPEND,
      estimate,
      usage: undefined,
      modelId: "gpt-x"
    });
    expect(settled.usedEstimate).toBe(true);
    expect(settled.chargedUsage).toEqual({ inputTokens: 40, outputTokens: 60, totalTokens: 100 });
    expect(settled.decision.status).toBe("ok");
  });

  it("prices total-only usage at the more expensive token rate", () => {
    const settled = settleSpendBudgetCall({
      policy: { maxRunUsd: 1, priceTable: PRICE },
      spent: ZERO_SPEND,
      estimate,
      usage: { totalTokens: 100 },
      modelId: "gpt-x"
    });
    expect(settled.chargedUsage).toEqual({ inputTokens: 0, outputTokens: 100, totalTokens: 100 });
    expect(settled.spend.usd).toBeCloseTo(0.003);
  });

  it("charges unexplained reported-total tokens at the more expensive rate", () => {
    const settled = settleSpendBudgetCall({
      policy: { maxRunUsd: 1, priceTable: PRICE },
      spent: ZERO_SPEND,
      estimate,
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 30 },
      modelId: "gpt-x"
    });
    expect(settled.chargedUsage).toEqual({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
    expect(settled.spend.usd).toBeCloseTo(0.0007);
  });

  it("fills a missing usage side from the estimate", () => {
    const settled = settleSpendBudgetCall({
      policy: { maxRunTokens: 200 },
      spent: ZERO_SPEND,
      estimate,
      usage: { outputTokens: 12 },
      modelId: "gpt-x"
    });
    expect(settled.usedEstimate).toBe(true);
    expect(settled.chargedUsage).toEqual({ inputTokens: 40, outputTokens: 12, totalTokens: 52 });
  });

  // A real Gemini 3.x thinking turn: thoughts sit inside totalTokenCount, outside candidatesTokenCount.
  it("charges Gemini reasoning tokens as output and reconciles the settled total", () => {
    const settled = settleSpendBudgetCall({
      policy: { maxRunUsd: 100, priceTable: PRICE },
      spent: ZERO_SPEND,
      estimate,
      usage: { inputTokens: 1200, outputTokens: 300, reasoningTokens: 450, totalTokens: 1950 },
      modelId: "gpt-x"
    });
    expect(settled.chargedUsage).toEqual({ inputTokens: 1200, outputTokens: 750, totalTokens: 1950 });
    expect(settled.usedEstimate).toBe(false);
    // 1200 in @ $10/M + 750 out @ $30/M — the 450 thinking tokens are paid for.
    expect(settled.spend.usd).toBeCloseTo(1200 * 10e-6 + 750 * 30e-6);
    expect(settled.decision.status).toBe("ok");
  });

  // The old unexplained-remainder heuristic routed the gap to the DEARER class, so an unpriced model
  // billed thinking at the cheap input rate. Naming reasoning explicitly makes it output regardless.
  it("still charges reasoning tokens as output when input is the dearer class", () => {
    const inputDearer: Readonly<Record<string, OmegaModelPrice>> = {
      "cheap-out": { inputPerMillionUsd: 30, outputPerMillionUsd: 10 }
    };
    const settled = settleSpendBudgetCall({
      policy: { maxRunUsd: 100, priceTable: inputDearer },
      spent: ZERO_SPEND,
      estimate,
      usage: { inputTokens: 1200, outputTokens: 300, reasoningTokens: 450, totalTokens: 1950 },
      modelId: "cheap-out"
    });
    expect(settled.chargedUsage).toEqual({ inputTokens: 1200, outputTokens: 750, totalTokens: 1950 });
  });

  // Thinking is generated against the provider-side output budget, so a hard cap must see it.
  it("counts reasoning tokens against the provider maxOutputTokens cap", () => {
    const settled = settleSpendBudgetCall({
      policy: { maxRunTokens: 100_000 },
      spent: ZERO_SPEND,
      estimate,
      usage: { inputTokens: 5, outputTokens: 40, reasoningTokens: 30, totalTokens: 75 },
      modelId: "gpt-x",
      maxOutputTokens: 60
    });
    expect(settled.decision).toMatchObject({ status: "block", dimension: "tokens", limit: 60, projected: 70 });
  });
});

describe("OmegaSpendBudgetExceededError", () => {
  it("carries the structured decision fields", () => {
    const err = new OmegaSpendBudgetExceededError({ status: "block", dimension: "usd", limit: 5, projected: 6, reason: "over" });
    expect(err).toBeInstanceOf(Error);
    expect(err.protocol).toBe(OMEGA_SPEND_BUDGET_PROTOCOL);
    expect(err.dimension).toBe("usd");
    expect(err.limit).toBe(5);
    expect(err.projected).toBe(6);
    expect(err.message).toBe("over");
  });
});

describe("physical-attempt spend ledger", () => {
  const request = (text = "go"): ModelRequest => ({
    agent: { id: "a", name: "A", instructions: "work", model: "physical" },
    messages: [{ role: "user", content: text }],
    tools: [],
    modalities: ["text"]
  });

  it("re-projects after the reservation hook when the physical provider downgrades", async () => {
    let capable = true;
    let physicalRequest: ModelRequest | undefined;
    const physical: ModelProvider = {
      id: "dynamic-spend-media",
      supports: ["text", "image"],
      get toolResultMedia() { return capable ? ["image"] as const : undefined; },
      billing: "free",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 5 },
      async generate(seen) {
        physicalRequest = seen;
        return { content: "safe", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } };
      }
    };
    const ledger = createSpendBudgetLedger({
      policy: { maxRunTokens: 20, reserveOutputTokens: 5 },
      onReserve: async () => { capable = false; }
    });
    const provider = createSpendBudgetedModelProvider(physical, ledger);

    await provider.generate({
      agent: { id: "spend-media", name: "Spend media", instructions: "Continue.", model: provider.id },
      messages: [{
        role: "tool",
        name: "view_image",
        toolCallId: "spend-media-view",
        content: [
          { type: "text", text: "{\"attached\":true}" },
          { type: "image", url: "data:image/png;base64,SPEND_RACE_SECRET", mimeType: "image/png" }
        ]
      }],
      tools: [{
        name: "view_image",
        description: "View an image.",
        inputSchema: { type: "object" },
        metadata: { annotations: { resultMedia: ["image"] } }
      }],
      modalities: ["text", "image"]
    });

    expect(physicalRequest?.messages[0]).toMatchObject({
      role: "tool",
      toolCallId: "spend-media-view",
      content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]"
    });
    expect(physicalRequest?.tools).toEqual([]);
    expect(JSON.stringify(physicalRequest)).not.toContain("SPEND_RACE_SECRET");
  });

  it("charges a failed physical attempt conservatively and blocks a retry that cannot fit", async () => {
    let calls = 0;
    const physical: ModelProvider = {
      id: "physical",
      supports: ["text"],
      billing: "free",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 10 },
      generate: async () => {
        calls += 1;
        throw new Error("503 Service Unavailable");
      }
    };
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 20, reserveOutputTokens: 10 } });
    const provider = createSpendBudgetedModelProvider(physical, ledger);
    await expect(provider.generate(request())).rejects.toThrow("503");
    expect(ledger.snapshot()).toMatchObject({ inputTokens: 10, outputTokens: 10, totalTokens: 20 });
    await expect(provider.generate(request("retry"))).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(calls).toBe(1);
  });

  it("reserves concurrently so two society members cannot spend the same remaining envelope", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const physical: ModelProvider = {
      id: "concurrent-free",
      supports: ["text"],
      billing: "free",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 5 },
      generate: async () => {
        calls += 1;
        await gate;
        return { content: "ok", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
      }
    };
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 10, reserveOutputTokens: 5 } });
    const provider = createSpendBudgetedModelProvider(physical, ledger);
    const first = provider.generate(request("member one"));
    await Promise.resolve();
    await expect(provider.generate(request("member two"))).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    release();
    await expect(first).resolves.toMatchObject({ content: "ok" });
    expect(calls).toBe(1);
  });

  it("preserves both charges when admitted reservations settle concurrently", async () => {
    let releaseFirstSettlement!: () => void;
    const firstSettlementGate = new Promise<void>((resolve) => {
      releaseFirstSettlement = resolve;
    });
    let firstHookStarted!: () => void;
    const firstHookStart = new Promise<void>((resolve) => {
      firstHookStarted = resolve;
    });
    const durableSpends: number[] = [];
    const physical: ModelProvider = {
      id: "overlapping-settlements-free",
      supports: ["text"],
      billing: "free",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 5 },
      generate: async () => ({ content: "unused" })
    };
    const ledger = createSpendBudgetLedger({
      policy: { maxRunTokens: 20, reserveOutputTokens: 5 },
      onSettle: async (settlement) => {
        durableSpends.push(settlement.spend.totalTokens);
        if (durableSpends.length === 1) {
          firstHookStarted();
          await firstSettlementGate;
        }
      }
    });
    const firstReservation = await ledger.reserve(physical, request("member one"));
    const secondReservation = await ledger.reserve(physical, request("member two"));

    const first = ledger.settle(firstReservation, "completed", {
      inputTokens: 5,
      outputTokens: 3,
      totalTokens: 8
    });
    const second = ledger.settle(secondReservation, "completed", {
      inputTokens: 5,
      outputTokens: 4,
      totalTokens: 9
    });
    await firstHookStart;
    expect(durableSpends).toEqual([8]);

    releaseFirstSettlement();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult.spend.totalTokens).toBe(8);
    expect(secondResult.spend.totalTokens).toBe(17);
    expect(durableSpends).toEqual([8, 17]);
    expect(ledger.snapshot()).toEqual({ inputTokens: 10, outputTokens: 7, totalTokens: 17, usd: 0 });
  });

  it("uses the full reservation when a completed response omits or malforms native usage", async () => {
    for (const usage of [undefined, { inputTokens: "12", outputTokens: true, totalTokens: "13" } as unknown]) {
      const physical: ModelProvider = {
        id: "unknown-usage-free",
        supports: ["text"],
        billing: "free",
        honorsMaxOutputTokens: true,
        hardBudget: { estimateInputTokens: () => 7 },
        generate: async () => ({ content: "ok", ...(usage !== undefined ? { usage: usage as never } : {}) })
      };
      const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 20, reserveOutputTokens: 9 } });
      const response = await createSpendBudgetedModelProvider(physical, ledger).generate(request());
      expect(response.usage).toMatchObject({ inputTokens: 7, outputTokens: 9, totalTokens: 16 });
      expect(ledger.snapshot().totalTokens).toBe(16);
    }
  });

  it("rejects zero and malformed custom paid-route prices before dispatch", () => {
    for (const price of [
      { inputPerMillionUsd: 0, outputPerMillionUsd: 1 },
      { inputPerMillionUsd: 1, outputPerMillionUsd: 0 },
      { inputPerMillionUsd: Number.NaN, outputPerMillionUsd: 1 }
    ]) {
      expect(() => createSpendBudgetLedger({
        policy: { maxRunTokens: 100, priceTable: { paid: price } }
      })).toThrow("positive finite");
    }
  });

  it("bounds Unicode, many content parts, replayed function calls, arguments, and tool declarations", () => {
    const messages: Message[] = [{
      role: "assistant",
      content: Array.from({ length: 40 }, (_, index) => ({ type: "text" as const, text: `段落😀-${index}` })),
      toolCalls: Array.from({ length: 30 }, (_, index) => ({
        id: `call-${index}`,
        name: "lookup",
        arguments: { query: `漢字🚀-${index}`, nested: { value: "é".repeat(20) } }
      }))
    }];
    const tools = Array.from({ length: 25 }, (_, index) => ({
      name: `tool_${index}`,
      description: `説明😀 ${index}`,
      inputSchema: { type: "object", properties: { query: { type: "string", description: "λ".repeat(50) } } }
    }));
    const native = { system: { wrapper: "provider-added" }, messages, tools };
    const bytes = new TextEncoder().encode(JSON.stringify(native)).byteLength;
    const estimate = estimateSerializedInputTokensUpperBound(native, 777);
    expect(estimate).toBe(bytes + 777);
    expect(estimate).toBeGreaterThan(5_000);
  });
});

// F-114: a hard budget fails closed on a provider that lacks a declaration it needs. The refusal must
// say which declaration is missing, and must not report a token or USD limit that was never crossed.
describe("hard-budget capability refusals name the missing declaration", () => {
  const request = (): ModelRequest => ({
    agent: { id: "a", name: "A", instructions: "work", model: "undeclared" },
    messages: [{ role: "user", content: "go" }],
    tools: [],
    modalities: ["text"]
  });

  async function refusal(provider: ModelProvider, policy: OmegaSpendBudgetPolicy) {
    const ledger = createSpendBudgetLedger({ policy });
    const blocked: unknown[] = [];
    ledger.subscribe((event) => {
      if (event.kind === "blocked") blocked.push(event.decision);
    });
    const error = await createSpendBudgetedModelProvider(provider, ledger).generate(request()).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(blocked).toHaveLength(1);
    return { error: error as OmegaSpendBudgetExceededError, decision: blocked[0] as Record<string, unknown> };
  }

  function provider(declarations: Partial<ModelProvider>, calls: { count: number }): ModelProvider {
    return {
      id: "undeclared",
      supports: ["text"],
      ...declarations,
      generate: async () => {
        calls.count += 1;
        return { content: "must not run" };
      }
    };
  }

  it("reports a missing honorsMaxOutputTokens as a capability, with no invented limit", async () => {
    const calls = { count: 0 };
    const { error, decision } = await refusal(
      provider({ billing: "free", hardBudget: { estimateInputTokens: () => 5 } }, calls),
      { maxRunTokens: 100_000 }
    );
    expect(error.dimension).toBe("capability");
    expect(error.message).toContain("does not declare provider-side maxOutputTokens enforcement");
    expect(error.message).toContain("honorsMaxOutputTokens: true");
    expect(decision).toMatchObject({ status: "block", dimension: "capability" });
    expect(decision).not.toHaveProperty("limit");
    expect(decision).not.toHaveProperty("projected");
    expect(calls.count).toBe(0);
  });

  it("reports a missing hardBudget estimator as a capability, with no invented limit", async () => {
    const calls = { count: 0 };
    const { error, decision } = await refusal(
      provider({ billing: "free", honorsMaxOutputTokens: true }, calls),
      { maxRunTokens: 100_000 }
    );
    expect(error.dimension).toBe("capability");
    expect(error.message).toContain("provider-owned hard input-token estimator");
    expect(error.message).toContain("hardBudget.estimateInputTokens");
    expect(decision).toMatchObject({ status: "block", dimension: "capability" });
    expect(decision).not.toHaveProperty("limit");
    expect(decision).not.toHaveProperty("projected");
    expect(calls.count).toBe(0);
  });

  it("allows an unpriced paid provider under a token-only policy without faking $0 estimate while enforcing token ceilings", async () => {
    const calls = { count: 0 };
    const observedEstimates: Array<number | undefined> = [];
    const ledger = createSpendBudgetLedger({
      policy: {
        maxRunTokens: 100_000,
        priceTable: { "another-model": { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } }
      },
      onReserve(reservation) {
        observedEstimates.push(reservation.estimate.usd);
      }
    });
    const gated = createSpendBudgetedModelProvider(
      provider({ billing: "paid", honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 5 } }, calls),
      ledger
    );
    const response = await gated.generate({
      agent: { id: "a", name: "a", model: "undeclared", instructions: "", tools: [], modalities: ["text"] },
      messages: msgs("hi"),
      tools: [],
      modalities: ["text"]
    });
    expect(String(response.content).length).toBeGreaterThan(0);
    expect(calls.count).toBe(1);
    expect(observedEstimates).toEqual([undefined]);

    // A USD-capped policy STILL refuses an unpriced paid provider fail-closed.
    const usdCalls = { count: 0 };
    const { error, decision } = await refusal(
      provider({ billing: "paid", honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 5 } }, usdCalls),
      { maxRunUsd: 1, priceTable: { "another-model": { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }
    );
    expect(error.dimension).toBe("usd");
    expect(error.message).toContain("no price for undeclared");
    expect(error.message).toContain("priceTable[\"undeclared\"]");
    expect(decision).toMatchObject({ status: "block", dimension: "usd" });
    expect(usdCalls.count).toBe(0);
  });

  // W-044: the refusal used to end "or declare billing: \"free\"", but the built-in chat-completions
  // provider hard-codes billing "paid" and has no option to change it, so that advice could not be followed.
  it("tells a chatCompletionsModel user to add a positive price, since built-in providers are always paid", async () => {
    const fetchCalls = { count: 0 };
    const endpoint = chatCompletionsModel({
      id: "my-endpoint",
      model: "local-model",
      baseUrl: "http://127.0.0.1:9/v1",
      fetch: (async () => {
        fetchCalls.count += 1;
        throw new Error("must not dispatch");
      }) as typeof fetch
    });
    expect(endpoint.billing).toBe("paid");
    const { error, decision } = await refusal(endpoint, { maxRunUsd: 1 });
    expect(error.dimension).toBe("usd");
    expect(error.message).toContain("no price for my-endpoint; add priceTable[\"my-endpoint\"]");
    expect(error.message).toContain("positive input/output rates");
    expect(error.message).toContain("the built-in chat-completions, Responses, Anthropic and Vertex Gemini providers are always billed as paid");
    expect(error.message).not.toContain("or declare billing: \"free\"");
    expect(decision).toMatchObject({ status: "block", dimension: "usd" });
    expect(fetchCalls.count).toBe(0);
  });

  it("keeps the usd dimension and the real USD limit when the policy sets maxRunUsd", async () => {
    const calls = { count: 0 };
    const { error, decision } = await refusal(
      provider({ honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 5 } }, calls),
      { maxRunUsd: 2, priceTable: { "another-model": { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }
    );
    expect(error.dimension).toBe("usd");
    expect(error.limit).toBe(2);
    expect(error.message).toContain("priceTable[\"undeclared\"]");
    expect(decision).toMatchObject({ status: "block", dimension: "usd", limit: 2 });
    expect(calls.count).toBe(0);
  });
});
