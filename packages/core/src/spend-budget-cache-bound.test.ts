/**
 * Cached prompt tokens are a breakdown of the input count, so spend moves at most that many of them to the
 * cache rates. Before, cacheRateAdjustmentUsd was unbounded: one report claiming more cached tokens than
 * prompt tokens priced its call below zero, and a hard USD ceiling became a credit line (a $0.25 budget let
 * twenty $0.20 calls through after one such report, committing -$14.20).
 */
import { describe, expect, it } from "vitest";
import {
  OmegaSpendBudgetExceededError,
  ZERO_SPEND,
  accrueSpend,
  cacheRateAdjustmentUsd,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  settleSpendBudgetCall,
  type OmegaModelPrice,
  type OmegaSpend
} from "./spend-budget.js";
import type { ModelProvider, ModelUsage } from "./types.js";

const PRICE: OmegaModelPrice = { inputPerMillionUsd: 2, outputPerMillionUsd: 8, cacheReadPerMillionUsd: 0.2 };
const TABLE = { m: PRICE };
// A 100-token prompt and 1 output token, with a cached count far larger than the prompt.
const BAD: ModelUsage = { inputTokens: 100, outputTokens: 1, cacheReadInputTokens: 10_000_000 };
// An honest call: 100k uncached prompt tokens at $2/M = $0.20.
const HONEST: ModelUsage = { inputTokens: 100_000, outputTokens: 0 };

describe("cacheRateAdjustmentUsd moves at most the input count to the cache rates", () => {
  it("cuts a cached count larger than the input count to it, and moves nothing without a count", () => {
    // All 100 prompt tokens move from $2/M to $0.20/M: -$0.00018, not -$18.
    expect(cacheRateAdjustmentUsd(BAD, PRICE)).toBeCloseTo(-0.00018, 12);
    expect(cacheRateAdjustmentUsd(BAD, PRICE, 40)).toBeCloseTo(-0.000072, 12);
    expect(cacheRateAdjustmentUsd({ inputTokens: 100, cacheReadInputTokens: Number.POSITIVE_INFINITY }, PRICE)).toBeCloseTo(-0.00018, 12);
    for (const inputTokens of [undefined, Number.NaN, -5]) {
      expect(cacheRateAdjustmentUsd({ cacheReadInputTokens: 500 }, PRICE, inputTokens)).toBe(0);
    }
  });

  it("keeps the dearer class first when cache reads and writes together exceed the input count", () => {
    const claude: OmegaModelPrice = { inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.3, cacheWritePerMillionUsd: 3.75 };
    // 80 written and 80 read claimed inside 100 prompt tokens: the 80 writes (+$0.75/M) move, then 20 reads (-$2.70/M).
    expect(cacheRateAdjustmentUsd({ inputTokens: 100, cacheReadInputTokens: 80, cacheWriteInputTokens: 80 }, claude))
      .toBeCloseTo((80 * 0.75 - 20 * 2.7) / 1_000_000, 12);
    // A report that fits is unchanged: 500k read and 250k written inside 1M.
    expect(cacheRateAdjustmentUsd({ inputTokens: 1_000_000, cacheReadInputTokens: 500_000, cacheWriteInputTokens: 250_000 }, claude))
      .toBeCloseTo(0.5 * -2.7 + 0.25 * 0.75, 12);
  });
});

describe("spend never prices a call below zero", () => {
  it("accrueSpend, on a caller's table and on GLM-5's built-in price", () => {
    // 100 at $0.20/M + 1 at $8/M (before: -$17.999792).
    expect(accrueSpend(ZERO_SPEND, BAD, "m", TABLE).usd).toBeCloseTo(0.000028, 12);
    // 100 at $0.10/M + 1 at $3.20/M (before: -$8.9998968).
    expect(accrueSpend(ZERO_SPEND, BAD, "vertex-maas:zai-org/glm-5-maas").usd).toBeCloseTo(0.0000132, 12);
  });

  it("settleSpendBudgetCall bounds by the settled input count, and maxRunUsd still trips", () => {
    const policy = { maxRunUsd: 0.25, priceTable: TABLE };
    const estimate = { inputTokens: 10, reservedOutputTokens: 10, totalTokens: 20 };
    const settle = (spent: OmegaSpend, usage: ModelUsage) => settleSpendBudgetCall({ policy, spent, estimate, usage, modelId: "m" });
    const first = settle(ZERO_SPEND, BAD);
    expect(first.spend.usd).toBeCloseTo(0.000028, 12);
    // With no input count reported, the settled one (total minus output) is the bound.
    expect(settle(ZERO_SPEND, { outputTokens: 1, totalTokens: 101, cacheReadInputTokens: 10_000_000 }).spend.usd).toBeCloseTo(0.000028, 12);
    const second = settle(first.spend, HONEST);
    expect(second.decision.status).toBe("ok");
    expect(settle(second.spend, HONEST).decision).toMatchObject({ status: "block", dimension: "usd" });
  });

  it("a run's ledger is not credited: after the bad report, two honest $0.20 calls reach the $0.25 ceiling", async () => {
    let calls = 0;
    const physical: ModelProvider = {
      id: "m",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 10 },
      async generate() {
        calls += 1;
        return { content: "ok", usage: calls === 1 ? BAD : HONEST };
      }
    };
    const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 0.25, priceTable: TABLE, reserveOutputTokens: 10 } });
    const provider = createSpendBudgetedModelProvider(physical, ledger);
    const committed: number[] = [];
    let refusal: unknown;
    for (let attempt = 0; attempt < 20 && refusal === undefined; attempt += 1) {
      await provider.generate({
        agent: { id: "a", name: "A", instructions: "work", model: "m" },
        messages: [{ role: "user", content: "go" }],
        tools: [],
        modalities: ["text"]
      }).catch((error: unknown) => { refusal = error; });
      committed.push(ledger.snapshot().usd);
    }
    expect(committed[0]).toBeCloseTo(0.000028, 12);
    expect(Math.min(...committed)).toBeGreaterThanOrEqual(0);
    expect(refusal).toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect((refusal as OmegaSpendBudgetExceededError).dimension).toBe("usd");
    expect(calls).toBe(3);
  });
});
