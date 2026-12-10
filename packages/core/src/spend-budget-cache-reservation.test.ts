import { describe, expect, it } from "vitest";
import { createSpendBudgetLedger, OmegaSpendBudgetExceededError, type OmegaModelPrice } from "./spend-budget.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const price = { inputPerMillionUsd: 1, outputPerMillionUsd: 1, cacheReadPerMillionUsd: 20, cacheWritePerMillionUsd: 100 };
const provider: ModelProvider = { id: "cache-meter", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
  hardBudget: { estimateInputTokens: () => 10 }, async generate() { throw new Error("ledger-only fixture"); } };
const request: ModelRequest = { agent: { id: "a", name: "A", instructions: "Answer", model: provider.id },
  messages: [{ role: "user", content: "go" }], tools: [], modalities: ["text"], maxOutputTokens: 5 };
function ledger(maxRunUsd = 0.002, rate: OmegaModelPrice = price) {
  return createSpendBudgetLedger({ policy: { maxRunUsd, priceTable: { [provider.id]: rate } } });
}

describe("canonical hard-budget cache tariffs", () => {
  it.each(["cacheReadPerMillionUsd", "cacheWritePerMillionUsd"] as const)("reserves the highest %s input rate", async (field) => {
    const l = ledger(0.00002, { inputPerMillionUsd: 1, outputPerMillionUsd: 1, [field]: 100 });
    await expect(l.reserve(provider, request)).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(l.reservedSnapshot().usd).toBe(0);
  });

  it("holds the full premium input envelope against concurrent reservations", async () => {
    const l = ledger(0.0015);
    const first = await l.reserve(provider, request);
    expect(first.reservedSpend.usd).toBeCloseTo(0.001005, 12);
    expect(first.estimate.usd).toBeCloseTo(0.001005, 12);
    await expect(l.reserve(provider, request)).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    // Known mixed usage settles at the actual rates, never at the maximum reservation rate.
    const settled = await l.settle(first, "completed", { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 4, cacheWriteInputTokens: 3 });
    expect(settled.chargedSpend.usd).toBeCloseTo(0.000388, 12);
    expect(settled.reservationAdjustment.usd).toBeCloseTo(-0.000617, 12);
    expect(l.reservedSnapshot().usd).toBe(0);
    expect((await l.reserve(provider, request)).reservedSpend.usd).toBeCloseTo(0.001005, 12);
  });

  it.each(["failed", "completed"] as const)("keeps the premium reservation on %s without usage", async (outcome) => {
    const l = ledger();
    const hold = await l.reserve(provider, request);
    const result = await l.settle(hold, outcome);
    expect(result.conservative).toBe(true);
    expect(result.chargedSpend.usd).toBeCloseTo(0.001005, 12);
    expect(l.snapshot().usd).toBeCloseTo(0.001005, 12);
    await expect(l.reserve(provider, request)).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
  });

  it("uses the premium rate for an estimated input portion of partial usage", async () => {
    const l = ledger();
    const hold = await l.reserve(provider, request);
    const result = await l.settle(hold, "completed", { outputTokens: 3 });
    expect(result.conservative).toBe(true);
    expect(result.chargedSpend.usd).toBeCloseTo(0.001003, 12);
  });

  it("releases a not-dispatched premium reservation and accepts zero cache rates", async () => {
    const l = ledger(0.002, { ...price, cacheReadPerMillionUsd: 0 });
    const hold = await l.reserve(provider, request);
    expect(hold.reservedSpend.usd).toBeCloseTo(0.001005, 12);
    const result = await l.settle(hold, "not_dispatched");
    expect(result.chargedSpend.usd).toBe(0);
    const next = await l.reserve(provider, request);
    const cached = await l.settle(next, "completed", { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 10 });
    expect(cached.chargedSpend.usd).toBeCloseTo(0.000005, 12);
  });

  for (const field of ["cacheReadPerMillionUsd", "cacheWritePerMillionUsd"] as const) {
    it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, null, "1"])(
      `refuses invalid authoritative ${field}=%s`, (rate) => {
        expect(() => ledger(1, { ...price, [field]: rate } as OmegaModelPrice)).toThrow(/price|cache|finite/i);
      });
  }
});
