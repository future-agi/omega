import { describe, expect, it } from "vitest";
import { accrueSpend, createSpendBudgetLedger, OmegaSpendBudgetExceededError, ZERO_SPEND, type OmegaModelPrice } from "./spend-budget.js";
import { AnthropicMessagesProvider, normalizeModelUsage } from "./index.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// A prompt-cache write that lives one hour is billed at twice the input rate; a five-minute write at 1.25x.
// Anthropic reports the split in `usage.cache_creation`. Spend counts the one-hour part at its own rate, and a
// hard budget reserves for it when the provider is set to `promptCacheTtl: "1h"`.

const claude: OmegaModelPrice = { inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.3, cacheWritePerMillionUsd: 3.75 };
const usd = (value: number): number => value / 1_000_000;

describe("usage carries the one-hour cache-write split", () => {
  const wire = (extra: Record<string, unknown>) => ({ input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 300, ...extra });

  it("reports the one-hour part of the cache writes", () => {
    const usage = normalizeModelUsage(wire({ cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } }));
    expect(usage?.cacheWriteInputTokens).toBe(300);
    expect(usage?.cacheWrite1hInputTokens).toBe(200);
  });

  it("leaves the field out when the split is absent, and keeps a reported zero", () => {
    expect(normalizeModelUsage(wire({}))?.cacheWrite1hInputTokens).toBeUndefined();
    expect(normalizeModelUsage(wire({ cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 0 } }))?.cacheWrite1hInputTokens).toBe(0);
  });

  it("never reports more one-hour tokens than cache writes", () => {
    expect(normalizeModelUsage(wire({ cache_creation: { ephemeral_1h_input_tokens: 9000 } }))?.cacheWrite1hInputTokens).toBe(300);
  });

  it("ignores a malformed split (control)", () => {
    expect(normalizeModelUsage(wire({ cache_creation: { ephemeral_1h_input_tokens: -4 } }))?.cacheWrite1hInputTokens).toBeUndefined();
    expect(normalizeModelUsage(wire({ cache_creation: "x" }))?.cacheWrite1hInputTokens).toBeUndefined();
  });

  it("does not read a split held only on Object.prototype (control)", () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.cache_creation = { ephemeral_1h_input_tokens: 200 };
    try {
      expect(normalizeModelUsage(wire({}))?.cacheWrite1hInputTokens).toBeUndefined();
    } finally {
      delete proto.cache_creation;
    }
  });
});

describe("spend prices one-hour cache writes at 2x input", () => {
  const base = { inputTokens: 310, outputTokens: 0, cacheWriteInputTokens: 300 };
  const spent = (extra: Record<string, number>, price: OmegaModelPrice = claude) =>
    accrueSpend(ZERO_SPEND, { ...base, ...extra }, "claude", { claude: price }).usd;

  it("charges one-hour writes at twice the input rate and the rest at the five-minute rate", () => {
    expect(spent({ cacheWrite1hInputTokens: 200 })).toBeCloseTo(usd(930 + 100 * 0.75 + 200 * 3), 12);
  });

  it("uses an explicit one-hour rate when the price sets one", () => {
    expect(spent({ cacheWrite1hInputTokens: 200 }, { ...claude, cacheWrite1hPerMillionUsd: 7 })).toBeCloseTo(usd(930 + 100 * 0.75 + 200 * 4), 12);
  });

  it("prices unsplit writes at the five-minute rate (control)", () => {
    expect(spent({})).toBeCloseTo(usd(930 + 300 * 0.75), 12);
  });

  it("prices all-five-minute usage unchanged (control)", () => {
    expect(spent({ cacheWrite1hInputTokens: 0 })).toBeCloseTo(usd(930 + 300 * 0.75), 12);
  });

  it("settles a call with one-hour writes at the one-hour rate", async () => {
    const provider: ModelProvider = { id: "claude", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 10 }, async generate() { throw new Error("ledger-only fixture"); } };
    const request: ModelRequest = { agent: { id: "a", name: "A", instructions: "Answer", model: "claude" },
      messages: [{ role: "user", content: "go" }], tools: [], modalities: ["text"], maxOutputTokens: 5 };
    const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable: { claude } } });
    const hold = await ledger.reserve(provider, request);
    const settled = await ledger.settle(hold, "completed", { inputTokens: 310, outputTokens: 0, cacheWriteInputTokens: 300, cacheWrite1hInputTokens: 200 });
    expect(settled.chargedSpend.usd).toBeCloseTo(usd(10 * 3 + 100 * 3.75 + 200 * 6), 12);
  });
});

describe("a hard budget reserves for one-hour cache writes", () => {
  const model = (ttl?: "5m" | "1h"): ModelProvider => ({ id: "claude", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
    ...(ttl === undefined ? {} : { cacheWriteTtl: ttl }),
    hardBudget: { estimateInputTokens: () => 1_000_000 }, async generate() { throw new Error("ledger-only fixture"); } });
  const request: ModelRequest = { agent: { id: "a", name: "A", instructions: "Answer", model: "claude" },
    messages: [{ role: "user", content: "go" }], tools: [], modalities: ["text"], maxOutputTokens: 1 };
  const ledger = (maxRunUsd: number) => createSpendBudgetLedger({ policy: { maxRunUsd, priceTable: { claude } } });

  it("refuses a call whose one-hour write rate (2x input) would not fit", async () => {
    // 1M input tokens: 5m worst case $3.75, 1h worst case $6.00.
    await expect(ledger(5).reserve(model("1h"), request)).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
  });

  it("reserves the one-hour rate for the input when the provider writes one-hour entries", async () => {
    const hold = await ledger(10).reserve(model("1h"), request);
    expect(hold.reservedSpend.usd).toBeCloseTo(6 + 15 / 1_000_000, 9);
  });

  it("keeps the five-minute reservation for a five-minute or unset provider (control)", async () => {
    for (const ttl of ["5m", undefined] as const) {
      const hold = await ledger(10).reserve(model(ttl), request);
      expect(hold.reservedSpend.usd).toBeCloseTo(3.75 + 15 / 1_000_000, 9);
    }
  });
});

describe("the Anthropic provider reports its cache lifetime", () => {
  const options = { id: "claude", model: "claude-x", token: () => "k" } as const;
  const noTtl = { promptCacheTtl: false } as never;
  it("exposes promptCacheTtl as cacheWriteTtl", () => {
    expect(new AnthropicMessagesProvider({ ...options, promptCacheTtl: "1h" }).cacheWriteTtl).toBe("1h");
    expect(new AnthropicMessagesProvider({ ...options, promptCacheTtl: "5m" }).cacheWriteTtl).toBe("5m");
  });
  it("leaves it unset without the option (control)", () => {
    expect(new AnthropicMessagesProvider({ ...options, ...(noTtl as object) }).cacheWriteTtl).toBeUndefined();
  });
});
