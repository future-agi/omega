import { describe, expect, it } from "vitest";
import {
  CLI_MODEL_RATES,
  cliModelRatesForVendor,
  DEFAULT_COST_MODEL_ID,
  cheaperAlternative,
  estimateModelDailyCost,
  findModelRate,
  formatDailyCost,
  hasUsageVolume,
  projectedDailyCostUsd,
  resolveModelRate,
  usageWindowDays,
  type ModelRateTable,
  type UsageVolume
} from "./model-cost.js";
import { OMEGA_MODEL_LIST_PRICES } from "@omega/core";
import { chatModelPrice, estimateChatTurnCostUsd } from "./turn-cost.js";

// 70M input + 30M output over the default 7-day window.
const SPLIT_VOLUME: UsageVolume = { inputTokens: 70_000_000, outputTokens: 30_000_000 };
// 100M blended total over 7 days.
const BLENDED_VOLUME: UsageVolume = { totalTokens: 100_000_000 };

describe("CLI_MODEL_RATES holds vendor list prices only", () => {
  it("prices the house model at Vertex AI's list price, not the old provisional $0.15 / $0.60", () => {
    expect(findModelRate("gemini-3.5-flash")).toEqual({ inputPer1MUsd: 1.5, outputPer1MUsd: 9, provisional: false });
    expect(findModelRate("google/gemini-3.5-flash")).toEqual({ inputPer1MUsd: 1.5, outputPer1MUsd: 9, provisional: false });
    expect(findModelRate("claude-opus-4-8")).toEqual({ inputPer1MUsd: 5, outputPer1MUsd: 25, provisional: false });
  });

  it("every rate is a core list price, keyed by the bare model id, and nothing is invented", () => {
    for (const [model, rate] of Object.entries(CLI_MODEL_RATES)) {
      const price = chatModelPrice(model);
      expect(price, model).toBeDefined();
      expect(rate).toEqual({ inputPer1MUsd: price!.inputPerMillionUsd, outputPer1MUsd: price!.outputPerMillionUsd, provisional: false });
      expect(OMEGA_MODEL_LIST_PRICES.some((listed) => listed.ids.some((id) => id.endsWith(`:${model}`))), model).toBe(true);
    }
    // Gemini 3.5 Pro is on no Google price page: the old $1.25 / $5 entry was not a list price.
    expect(findModelRate("gemini-3.5-pro")).toBeUndefined();
  });

  it("findModelRate returns undefined for an unpriced model (no silent fallback)", () => {
    expect(findModelRate("gemini-3.5-pro")).toBeUndefined();
    expect(findModelRate("gpt-5.5")).toBeUndefined();
  });

  it("a vendor's picker rows take that vendor's own list prices only", () => {
    expect(cliModelRatesForVendor("google")["gemini-2.5-flash"]).toEqual({ inputPer1MUsd: 0.3, outputPer1MUsd: 2.5, provisional: false });
    expect(cliModelRatesForVendor("google")["gemini-3.5-flash"]).toBeUndefined();
    expect(cliModelRatesForVendor("openrouter")["google/gemini-3.5-flash"]?.inputPer1MUsd).toBe(1.5);
    expect(cliModelRatesForVendor("anthropic")["claude-sonnet-4-6"]?.outputPer1MUsd).toBe(15);
  });

  it("resolveModelRate falls back to the house model for pricing math", () => {
    expect(resolveModelRate("who-knows")).toEqual(CLI_MODEL_RATES[DEFAULT_COST_MODEL_ID]);
    expect(resolveModelRate(undefined)).toEqual(CLI_MODEL_RATES[DEFAULT_COST_MODEL_ID]);
  });

  it("a name is looked up exactly: no vendor/ or vendor: prefix is dropped, so no model takes another name's rate", () => {
    // OpenRouter's own rows are keyed by their own model ids; no arbitrary vendor/ prefix is dropped.
    expect(findModelRate("google/gemini-3.5-flash")).toEqual(CLI_MODEL_RATES["google/gemini-3.5-flash"]);
    expect(findModelRate("anthropic/claude-sonnet-4-6")).toEqual(CLI_MODEL_RATES["anthropic/claude-sonnet-4-6"]);
    expect(findModelRate("openrouter:google/gemini-3.5-flash")).toBeUndefined();
    expect(findModelRate("x/gpt-5")).toBeUndefined();
    expect(findModelRate("other-vendor/claude-sonnet-4-6")).toBeUndefined();
    expect(resolveModelRate("x/gpt-5")).toEqual(CLI_MODEL_RATES[DEFAULT_COST_MODEL_ID]);
    const table: ModelRateTable = { "google/gemini-3.5-flash": { inputPer1MUsd: 9, outputPer1MUsd: 9, provisional: false } };
    expect(findModelRate("google/gemini-3.5-flash", table)?.inputPer1MUsd).toBe(9);
    expect(findModelRate("gemini-3.5-flash", table)).toBeUndefined();
  });

  it("only the table's own entries are rates: a name that is an Object.prototype member is unpriced, bare or prefixed", () => {
    for (const name of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"]) {
      for (const modelId of [name, `x/${name}`, `openrouter:google/${name}`]) {
        expect(findModelRate(modelId), modelId).toBeUndefined();
        expect(resolveModelRate(modelId), modelId).toEqual(CLI_MODEL_RATES[DEFAULT_COST_MODEL_ID]);
      }
    }
  });
});

describe("usageWindowDays / hasUsageVolume", () => {
  it("defaults to a 7-day window and clamps bogus values", () => {
    expect(usageWindowDays({})).toBe(7);
    expect(usageWindowDays({ windowDays: 0 })).toBe(7);
    expect(usageWindowDays({ windowDays: -3 })).toBe(7);
    expect(usageWindowDays({ windowDays: 30 })).toBe(30);
  });

  it("hasUsageVolume is true only with positive tokens", () => {
    expect(hasUsageVolume(undefined)).toBe(false);
    expect(hasUsageVolume({})).toBe(false);
    expect(hasUsageVolume({ totalTokens: 0 })).toBe(false);
    expect(hasUsageVolume({ inputTokens: 1 })).toBe(true);
    expect(hasUsageVolume({ totalTokens: 5 })).toBe(true);
  });
});

describe("projectedDailyCostUsd", () => {
  it("prices a split precisely against per-token rates", () => {
    // flash: (70M*1.50 + 30M*9.00)/1e6 = 105 + 270 = 375 over 7 days = 53.571.../day
    const daily = projectedDailyCostUsd("gemini-3.5-flash", SPLIT_VOLUME);
    expect(daily).toBeCloseTo(375 / 7, 6);
  });

  it("blends a total-only volume with the documented 0.8/0.2 mix", () => {
    // flash blended per 1M = 0.8*1.50 + 0.2*9.00 = 3.00 → 100M*3.00 = 300 over 7 = 42.857.../day
    const daily = projectedDailyCostUsd("gemini-3.5-flash", BLENDED_VOLUME);
    expect(daily).toBeCloseTo(300 / 7, 6);
  });

  it("a larger model is materially pricier than flash at the same volume", () => {
    const flash = projectedDailyCostUsd("gemini-3.5-flash", BLENDED_VOLUME);
    // Claude Fable 5: 0.8*10 + 0.2*50 = 18 per million blended, 6x flash.
    const fable = projectedDailyCostUsd("claude-fable-5", BLENDED_VOLUME);
    expect(fable).toBeCloseTo(flash * 6, 6);
  });

  it("respects an explicit window length", () => {
    const week = projectedDailyCostUsd("gemini-3.5-flash", BLENDED_VOLUME);
    const month = projectedDailyCostUsd("gemini-3.5-flash", { ...BLENDED_VOLUME, windowDays: 28 });
    expect(month).toBeCloseTo(week / 4, 6);
  });
});

describe("formatDailyCost", () => {
  it("renders cents with a ≈ prefix", () => {
    expect(formatDailyCost(3.1)).toBe("≈ $3.10/day");
    expect(formatDailyCost(12.4)).toBe("≈ $12.40/day");
  });
  it("marks sub-cent and zero honestly", () => {
    expect(formatDailyCost(0)).toBe("≈ $0.00/day");
    expect(formatDailyCost(-5)).toBe("≈ $0.00/day");
    expect(formatDailyCost(0.004)).toBe("≈ <$0.01/day");
  });
});

describe("estimateModelDailyCost (only honest, priced numbers)", () => {
  it("returns a labelled estimate for a priced model with volume", () => {
    const est = estimateModelDailyCost("gemini-3.5-flash", BLENDED_VOLUME);
    expect(est).toBeDefined();
    expect(est?.modelId).toBe("gemini-3.5-flash");
    expect(est?.label).toBe("≈ $42.86/day");
    expect(est?.provisional).toBe(false);
  });

  it("returns undefined with no metered volume (never invents a figure)", () => {
    expect(estimateModelDailyCost("gemini-3.5-flash", undefined)).toBeUndefined();
    expect(estimateModelDailyCost("gemini-3.5-flash", {})).toBeUndefined();
  });

  it("returns undefined for an unpriced model (no house-rate masquerade)", () => {
    expect(estimateModelDailyCost("gemini-3.5-pro", BLENDED_VOLUME)).toBeUndefined();
  });
});

describe("cheaperAlternative (did-you-mean)", () => {
  const candidates = ["gemini-3.5-flash", "claude-opus-4-8"];

  it("suggests the cheapest candidate that clears the 40% margin", () => {
    const cheaper = cheaperAlternative("claude-opus-4-8", candidates, BLENDED_VOLUME);
    expect(cheaper?.modelId).toBe("gemini-3.5-flash");
    const proDaily = projectedDailyCostUsd("claude-opus-4-8", BLENDED_VOLUME);
    const flashDaily = projectedDailyCostUsd("gemini-3.5-flash", BLENDED_VOLUME);
    expect(cheaper?.dailyUsd).toBeCloseTo(flashDaily, 6);
    expect(cheaper?.savingUsd).toBeCloseTo(proDaily - flashDaily, 6);
  });

  it("returns undefined when nothing is meaningfully cheaper than the target", () => {
    expect(cheaperAlternative("gemini-3.5-flash", candidates, BLENDED_VOLUME)).toBeUndefined();
  });

  it("ignores unpriced candidates so a fallback-priced model can't masquerade as cheaper", () => {
    const withUnknown = ["gemini-3.5-pro", "gpt-5.5"];
    expect(cheaperAlternative("claude-opus-4-8", withUnknown, BLENDED_VOLUME)).toBeUndefined();
  });

  it("returns undefined with no volume", () => {
    expect(cheaperAlternative("claude-opus-4-8", candidates, undefined)).toBeUndefined();
  });

  it("honours an injected rate table (a caller's own negotiated rates)", () => {
    const table: ModelRateTable = {
      "gemini-3.5-flash": { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6, provisional: false },
      "cheap-1": { inputPer1MUsd: 0.01, outputPer1MUsd: 0.02, provisional: false }
    };
    const cheaper = cheaperAlternative("gemini-3.5-flash", ["cheap-1"], BLENDED_VOLUME, table);
    expect(cheaper?.modelId).toBe("cheap-1");
  });
});

describe("the chat's price matches a model id exactly, never a family or a prefix of it (EO-B09, F-L03-04)", () => {
  const MILLION_EACH = { inputTokens: 1_000_000, outputTokens: 1_000_000 };

  it("leaves a different model that merely starts with a priced id unpriced", () => {
    // Pre-fix `m.includes("gpt-5")` priced these at the gpt-5 row ($11.25 per 1M/1M).
    expect(estimateChatTurnCostUsd("gpt-5.5", MILLION_EACH)).toBeUndefined();
    expect(estimateChatTurnCostUsd("gpt-5-mini-custom-finetune", MILLION_EACH)).toBeUndefined();
    // gpt-5-mini and gpt-4.1-mini have their own list prices, not the gpt-5 row's rate.
    expect(estimateChatTurnCostUsd("gpt-5-mini", MILLION_EACH)).toBeCloseTo(2.25, 9);
    expect(estimateChatTurnCostUsd("gpt-4.1-mini", MILLION_EACH)).toBeCloseTo(2, 9);
  });

  it("prices each listed id at its own vendor's list price", () => {
    expect(estimateChatTurnCostUsd("gpt-5", MILLION_EACH)).toBeCloseTo(11.25, 9);
    expect(estimateChatTurnCostUsd("claude-sonnet-4-6", MILLION_EACH)).toBeCloseTo(18, 9);
    expect(estimateChatTurnCostUsd("gpt-4o-mini", MILLION_EACH)).toBeCloseTo(0.75, 9);
    expect(estimateChatTurnCostUsd("gpt-4o", MILLION_EACH)).toBeCloseTo(12.5, 9);
    expect(estimateChatTurnCostUsd("o4-mini", MILLION_EACH)).toBeCloseTo(5.5, 9);
  });

  it("leaves dated snapshots and other vendors' spellings unpriced unless a vendor page lists them", () => {
    // The family rule priced gpt-4o-2024-05-13 at gpt-4o's $2.50 / $10; OpenAI lists it at $5 / $15.
    // OpenRouter rows explicitly list openai/gpt-5 and anthropic/claude-sonnet-4-6, while arbitrary
    // unlisted vendor prefixes and dated snapshots stay unpriced.
    for (const id of ["gpt-4o-2024-05-13", "gpt-4o-2024-08-06", "gpt-5-2025-08-07", "other/gpt-5", "other/claude-sonnet-4-6", "claude-3-5-sonnet-20241022"]) {
      expect(estimateChatTurnCostUsd(id, MILLION_EACH), id).toBeUndefined();
    }
  });
});
