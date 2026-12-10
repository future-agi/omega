import { describe, expect, it } from "vitest";
import { assertCostCeiling, estimateJudgeCost, priceFor, renderCostEstimate, totalCost } from "./jscore-cost.js";

const price = priceFor("custom-model", { inputUsdPerMillion: 1, outputUsdPerMillion: 2 });

describe("J-score cost estimate (hand-computed)", () => {
  it("2 prompts x 400 chars + 40-char system, 2 runs, 1/2 USD per M = 440 in-tok, 256 out-tok, $0.000952, 1/30 min", () => {
    const e = estimateJudgeCost({ prompts: ["a".repeat(400), "b".repeat(400)], runs: 2, price, systemPrompt: "s".repeat(40), concurrency: 4, perCallSeconds: 2 });
    expect(e.calls).toBe(4);
    expect(e.inputTokens).toBe(440);
    expect(e.outputTokens).toBe(256);
    expect(e.usd).toBeCloseTo(0.000952, 12);
    expect(e.estimatedMinutes).toBeCloseTo(1 / 30, 12);
  });
  it("unknown models are refused rather than reported as $0; overrides must carry both rates", () => {
    expect(() => priceFor("mystery")).toThrow(/No price is known/);
    expect(() => priceFor("mystery", { inputUsdPerMillion: 1 })).toThrow(/No price is known/);
    expect(price).toMatchObject({ model: "custom-model", kind: "list-price", asOf: "unknown" });
    expect(priceFor("gemini-2.5-flash").inputUsdPerMillion).toBe(0.3);
  });
  it("a subscription route is flagged UNPRICED, not free", () => {
    const e = estimateJudgeCost({ prompts: ["x"], runs: 1, price: priceFor("gpt-5.6-terra") });
    expect(e.usd).toBe(0);
    expect(e.assumptions.join(" ")).toMatch(/UNPRICED, NOT FREE/);
  });
  it("runs < 1 is refused; totals add up; ceiling refuses BEFORE spending", () => {
    expect(() => estimateJudgeCost({ prompts: ["x"], runs: 0, price })).toThrow(/at least 1/);
    const a = estimateJudgeCost({ prompts: ["a".repeat(400)], runs: 1, price });
    const b = estimateJudgeCost({ prompts: ["a".repeat(800)], runs: 1, price });
    const t = totalCost([a, b]);
    expect(t.calls).toBe(2);
    expect(t.inputTokens).toBe(300);
    expect(t.usd).toBeCloseTo(a.usd + b.usd, 15);
    expect(() => totalCost([])).toThrow();
    expect(() => assertCostCeiling({ ...t, usd: 5 }, 4.99)).toThrow(/exceeds the ceiling \$4\.99/);
    expect(assertCostCeiling({ ...t, usd: 5 }, 5)).toBeDefined();
  });
  it("renders a labelled block", () => {
    const e = estimateJudgeCost({ prompts: ["a".repeat(400)], runs: 1, price });
    const text = renderCostEstimate("locomo", e);
    expect(text).toContain("[cost] locomo: 1 calls on custom-model");
    expect(text).toContain("ESTIMATE $0.00");
    expect(text.endsWith("\n")).toBe(true);
  });
});
