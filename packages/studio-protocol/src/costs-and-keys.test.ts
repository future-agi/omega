// Prices, a call's cost, run totals and model keys (lane L3's contracts): each shape round-trips through its JSON
// Schema and a broken one is refused; the parsers refuse what the server must never take; a call's cost is tokens ×
// price, generated tokens (reasoning included) at the output rate, and null whenever a count or a price is missing.

import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { STUDIO_OPERATIONS } from "./conformance/openapi.js";
import { StudioProtocolError } from "./errors.js";
import { parseStudioModelKeyRequest, STUDIO_SHAPE_SKIPPED_STATUSES, type StudioModelNeed } from "./model-keys.js";
import {
  parseStudioPriceModel, parseStudioPriceRates, studioCallCostPico, studioCallCostUsd, studioCostPico, studioGeneratedTokens,
  type StudioPriceTable
} from "./prices.js";
import type { StudioRunTotals } from "./run-totals.js";

const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const valid = (name: string, value: unknown) => validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, document);
const FLASH = { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9 };

function refusal(parse: () => unknown): StudioProtocolError {
  try { parse(); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe("a model call's cost", () => {
  it("is input tokens at the input rate plus generated tokens at the output rate, in whole picodollars", () => {
    // 1000 in at $1.50/M = $0.0015; 200 out at $9/M = $0.0018.
    const usage = { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 };
    expect(studioCallCostPico(usage, FLASH)).toBe(1000 * 1_500_000 + 200 * 9_000_000);
    expect(studioCallCostUsd(usage, FLASH)).toBeCloseTo(0.0033, 12);
    expect(studioCostPico(studioCallCostUsd(usage, FLASH)!)).toBe(3_300_000_000);
  });

  it("bills a thinking model's reasoning tokens (inside the total, outside the output) at the output rate", () => {
    const thinking = { inputTokens: 100, outputTokens: 20, totalTokens: 150 }; // 30 reasoning tokens
    expect(studioGeneratedTokens(thinking)).toBe(50);
    expect(studioCallCostPico(thinking, FLASH)).toBe(100 * 1_500_000 + 50 * 9_000_000);
  });

  it("is worked out from the parts a call shows when it names its thinking, as Gemini does (the S1 live call)", () => {
    // vertex:gemini-3.5-flash, read live: 46 in, 43 out, 439 thinking, 528 in all; the cost is every part at its rate.
    const live = { inputTokens: 46, outputTokens: 43, reasoningTokens: 439, totalTokens: 528 };
    expect(live.inputTokens + live.outputTokens + live.reasoningTokens).toBe(live.totalTokens);
    expect(studioGeneratedTokens(live)).toBe(live.outputTokens + live.reasoningTokens);
    expect(studioCallCostPico(live, FLASH)).toBe(46 * 1_500_000 + (43 + 439) * 9_000_000);
    expect(studioCallCostUsd(live, FLASH)).toBeCloseTo(0.004407, 12);
    // With no total reported, the named thinking is still billed as output.
    expect(studioGeneratedTokens({ inputTokens: 46, outputTokens: 43, reasoningTokens: 439, totalTokens: null })).toBe(482);
  });

  it("carries thinking tokens in a call's usage schema, and refuses a negative or fractional count", () => {
    const call = (usage: unknown) => ({
      callId: "model_r_0", model: "vertex:gemini-3.5-flash", turn: 0, startedAt: null, durationMs: null, usage, costUsd: 0.004407,
      toolCalls: [], content: null
    });
    expect(valid("StudioModelCall", call({ inputTokens: 46, outputTokens: 43, reasoningTokens: 439, totalTokens: 528 }))).toEqual([]);
    expect(valid("StudioModelCall", call({ inputTokens: 46, outputTokens: 43, totalTokens: 89 }))).toEqual([]);
    expect(valid("StudioModelCall", call({ inputTokens: 46, outputTokens: 43, reasoningTokens: -1, totalTokens: 88 }))).not.toEqual([]);
    expect(valid("StudioModelCall", call({ inputTokens: 46, outputTokens: 43, reasoningTokens: 1.5, totalTokens: 88 }))).not.toEqual([]);
  });

  it("uses the output count when the total is missing or smaller than the input, and is null when it cannot be priced", () => {
    expect(studioGeneratedTokens({ inputTokens: 10, outputTokens: 4, totalTokens: null })).toBe(4);
    expect(studioGeneratedTokens({ inputTokens: 10, outputTokens: 4, totalTokens: 3 })).toBe(4);
    expect(studioCallCostUsd(null, FLASH)).toBeNull();
    expect(studioCallCostUsd({ inputTokens: 10, outputTokens: 4, totalTokens: 14 }, undefined)).toBeNull();
    expect(studioCallCostUsd({ inputTokens: null, outputTokens: 4, totalTokens: 14 }, FLASH)).toBeNull();
    expect(studioCallCostUsd({ inputTokens: 10, outputTokens: null, totalTokens: null }, FLASH)).toBeNull();
    expect(studioCallCostUsd({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }, FLASH)).toBe(0);
  });

  it("adds up exactly: the sum of calls' picodollars is the run's, whatever the float rounding of each", () => {
    const calls = [{ inputTokens: 333, outputTokens: 77, totalTokens: 410 }, { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      { inputTokens: 98_765, outputTokens: 4_321, totalTokens: 103_086 }];
    const pico = calls.map((usage) => studioCallCostPico(usage, FLASH)!);
    const viaUsd = calls.map((usage) => studioCostPico(studioCallCostUsd(usage, FLASH)!));
    expect(viaUsd).toEqual(pico);
    expect(viaUsd.reduce((a, b) => a + b, 0)).toBe(pico.reduce((a, b) => a + b, 0));
  });
});

describe("the price table", () => {
  it("round-trips through its schema and refuses an unknown field or a negative rate", () => {
    const table: StudioPriceTable = {
      file: ".omega/studio/prices.json", problem: null,
      prices: [
        { model: "vertex:gemini-3.5-flash", ...FLASH, source: "built-in", asOf: "2026-09-14", url: "https://cloud.google.com/pricing" },
        { model: "openai:gpt-x", inputPerMillionUsd: 2, outputPerMillionUsd: 8, source: "you", asOf: "2026-10-16T12:00:00.000Z", url: null }
      ]
    };
    expect(valid("StudioPriceTable", table)).toEqual([]);
    expect(valid("StudioPriceTable", { ...table, prices: [{ ...table.prices[0], cost: 1 }] })).not.toEqual([]);
    expect(valid("StudioPriceTable", { ...table, prices: [{ ...table.prices[1], inputPerMillionUsd: -1 }] })).not.toEqual([]);
  });

  it("a price you set is two finite rates from 0 to the bound, and nothing else", () => {
    expect(parseStudioPriceRates({ inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 })).toEqual({ inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 });
    for (const bad of [null, [], { inputPerMillionUsd: 1 }, { inputPerMillionUsd: -1, outputPerMillionUsd: 1 },
      { inputPerMillionUsd: Number.NaN, outputPerMillionUsd: 1 }, { inputPerMillionUsd: "1", outputPerMillionUsd: 1 },
      { inputPerMillionUsd: 1, outputPerMillionUsd: 10_001 }, { inputPerMillionUsd: 1, outputPerMillionUsd: 1, currency: "EUR" }]) {
      const error = refusal(() => parseStudioPriceRates(bad));
      expect([error.code, error.status]).toEqual(["invalid_request", 400]);
    }
  });

  it("a model id is one line with no spaces, 1 to 200 characters", () => {
    expect(parseStudioPriceModel("vertex:gemini-3.5-flash@us-central1")).toBe("vertex:gemini-3.5-flash@us-central1");
    expect(parseStudioPriceModel("openrouter:meta/llama")).toBe("openrouter:meta/llama");
    for (const bad of ["", "two words", "a\nb", "x".repeat(201)]) expect(refusal(() => parseStudioPriceModel(bad)).status).toBe(400);
  });
});

describe("model keys", () => {
  it("a session key is a known provider id and a one-line key; a key is never echoed in a refusal", () => {
    expect(parseStudioModelKeyRequest({ provider: "google", key: "  AIza-example  " })).toEqual({ provider: "google", key: "AIza-example" });
    const secret = "sk-this-must-not-be-echoed";
    for (const bad of [{ provider: "google" }, { provider: "Google", key: secret }, { provider: "google", key: "" },
      { provider: "google", key: `${secret}\n2` }, { provider: "google", key: "x".repeat(4_097) }, { provider: "google", key: secret, keep: true }]) {
      const error = refusal(() => parseStudioModelKeyRequest(bad));
      expect(error.status).toBe(400);
      expect(JSON.stringify(error.toJSON())).not.toContain(secret);
    }
  });

  it("an entry's model need round-trips through its schema, and refuses a value field", () => {
    const need: StudioModelNeed = {
      entryId: "support", model: "vertex:gemini-3.5-flash", ready: false,
      provider: { id: "vertex", name: "Google Vertex AI", keyLabel: "service-account key file (its path on this machine)", credential: "service-account-file" },
      alternatives: [], setupCommand: "export GOOGLE_APPLICATION_CREDENTIALS=<path to a service-account key file>", setupNeedsRestart: true,
      models: [{ model: "vertex:gemini-3.5-flash", provider: "vertex", ready: false }]
    };
    expect(valid("StudioModelNeed", need)).toEqual([]);
    expect(valid("StudioModelNeed", { ...need, model: null, provider: null, ready: true, models: [] })).toEqual([]);
    expect(valid("StudioModelNeed", { ...need, key: "AIza" })).not.toEqual([]);
    const keys = {
      providers: [{ ...need.provider!, prefixes: ["vertex"], variables: [{ name: "GOOGLE_APPLICATION_CREDENTIALS", set: false }], source: null }]
    };
    expect(valid("StudioModelKeys", keys)).toEqual([]);
    expect(valid("StudioModelKeys", { providers: [{ ...keys.providers[0], variables: [{ name: "X", set: true, value: "v" }] }] })).not.toEqual([]);
  });

  it("the statuses the shape suite skips are declared ones (a skip can never hide an undeclared status)", () => {
    for (const pair of STUDIO_SHAPE_SKIPPED_STATUSES) {
      const [operationId, status] = pair.split(" ");
      expect(STUDIO_OPERATIONS.find((operation) => operation.operationId === operationId)?.responses[status!], pair).toBeDefined();
    }
  });
});

describe("run totals", () => {
  it("round-trip through their schema; a step row needs its counts", () => {
    const tokens = { input: 120, output: 30, reasoning: 0, total: 150, reportedCalls: 1 };
    const cost = { usd: 0.00045, pricedCalls: 1, unpriced: [{ model: "vertex:gemini-3.5-flash", calls: 1, reason: "no-price" as const, pricedNow: false }] };
    const totals: StudioRunTotals = {
      runId: "run_1", status: "succeeded", live: false, startedAt: "2026-10-16T10:00:00.000Z", endedAt: "2026-10-16T10:00:06.100Z",
      wallMs: 6100, agentMs: 2900, humanWaitMs: 3200, idleMs: 0, waits: 1, modelCalls: 2, toolCalls: 1, models: ["vertex:gemini-3.5-flash"],
      byModel: [{ model: "vertex:gemini-3.5-flash", calls: 2, tokens, cost }], tokens, cost,
      steps: [{
        nodeId: "draft", occurrence: 1, status: "succeeded", startedAt: "2026-10-16T10:00:00.100Z", endedAt: "2026-10-16T10:00:02.000Z",
        agentMs: 1900, humanWaitMs: 0, modelCalls: 2, toolCalls: 1, tokens, cost
      }]
    };
    expect(valid("StudioRunTotals", totals)).toEqual([]);
    const { tokens: _dropped, ...noTokens } = totals.steps[0]!;
    expect(valid("StudioRunTotals", { ...totals, steps: [noTokens] })).not.toEqual([]);
    expect(valid("StudioRunTotals", { ...totals, cost: { ...cost, usd: -1 } })).not.toEqual([]);
    const { reasoning: _thinking, ...noThinking } = tokens;
    expect(valid("StudioRunTotals", { ...totals, tokens: noThinking })).not.toEqual([]);
  });
});
