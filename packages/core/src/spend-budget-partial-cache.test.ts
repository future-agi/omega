import { expect, it } from "vitest";
import { createSpendBudgetLedger, settleSpendBudgetCall, ZERO_SPEND } from "./spend-budget.js";
import type { ModelProvider, ModelRequest, ModelUsage } from "./types.js";

const price = { inputPerMillionUsd: 1, outputPerMillionUsd: 2, cacheReadPerMillionUsd: 20, cacheWritePerMillionUsd: 100 };
const provider: ModelProvider = { id: "partial-cache", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
  hardBudget: { estimateInputTokens: () => 10 }, async generate() { throw new Error("ledger-only fixture"); } };
const request: ModelRequest = { agent: { id: "a", name: "A", instructions: "Answer", model: provider.id },
  messages: [{ role: "user", content: "go" }], tools: [], modalities: ["text"], maxOutputTokens: 20 };
const cases: { name: string; usage: ModelUsage; floor: number; inputFloor: number }[] = [
  { name: "total plus read", usage: { totalTokens: 15, cacheReadInputTokens: 10 }, floor: 0.00021, inputFloor: 10 },
  { name: "total plus write", usage: { totalTokens: 15, cacheWriteInputTokens: 10 }, floor: 0.00101, inputFloor: 10 },
  { name: "mixed lower bounds", usage: { totalTokens: 15, cacheReadInputTokens: 4, cacheWriteInputTokens: 6 }, floor: 0.00069, inputFloor: 10 },
  { name: "unknown input class", usage: { totalTokens: 15, outputTokens: 5 }, floor: 0.00101, inputFloor: 10 },
  { name: "known read with unknown input remainder", usage: { totalTokens: 15, outputTokens: 5, cacheReadInputTokens: 4 }, floor: 0.00069, inputFloor: 10 },
  { name: "unknown split", usage: { totalTokens: 15 }, floor: 0.00101, inputFloor: 0 },
  { name: "unexplained total", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 15 }, floor: 0.000515, inputFloor: 5 }
];
for (const target of ["ledger", "settleSpendBudgetCall"] as const) {
  it.each(cases)(`${target} preserves $name without releasing the premium envelope`, async ({ usage, floor, inputFloor }) => {
    const policy = { maxRunUsd: 1, priceTable: { [provider.id]: price } };
    const ledger = createSpendBudgetLedger({ policy });
    const reservation = await ledger.reserve(provider, request);
    const result = target === "ledger"
      ? await ledger.settle(reservation, "completed", usage)
      : settleSpendBudgetCall({ policy, spent: ZERO_SPEND, estimate: reservation.estimate, usage, modelId: provider.id });
    const spend = "chargedSpend" in result ? result.chargedSpend : result.spend;
    expect(spend.usd).toBeGreaterThanOrEqual(floor - 1e-12);
    expect(spend.inputTokens).toBeGreaterThanOrEqual(inputFloor);
    expect(spend.totalTokens).toBe(15);
  });
}

it.each([
  { usage: { totalTokens: 15, reasoningTokens: 5, cacheReadInputTokens: 4 }, floor: 0.0026 },
  { usage: { inputTokens: 10, reasoningTokens: 5, cacheReadInputTokens: 10 }, floor: 0.003 }
])("does not treat a reasoning-only report as a complete generated-output count: $usage", async ({ usage, floor }) => {
  const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable: {
    [provider.id]: { ...price, outputPerMillionUsd: 200, cacheReadPerMillionUsd: 100 }
  } } });
  const reservation = await ledger.reserve(provider, request);
  const settled = await ledger.settle(reservation, "completed", usage);
  expect(settled.chargedSpend.usd).toBeGreaterThanOrEqual(floor - 1e-12);
});

it("settles exact mixed cache usage at its own rates rather than the reservation maximum", async () => {
  const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable: { [provider.id]: price } } });
  const reservation = await ledger.reserve(provider, request);
  const settled = await ledger.settle(reservation, "completed", {
    inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadInputTokens: 4, cacheWriteInputTokens: 3
  });
  expect(settled.chargedSpend.usd).toBeCloseTo(0.000393, 12);
  expect(settled.conservative).toBe(false);
});
