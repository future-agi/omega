import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, normalizeModelUsage } from "./models.js";
import { accrueSpend, settleSpendBudgetCall, ZERO_SPEND } from "./spend-budget.js";
import type { ModelRequest, ModelUsage } from "./types.js";

const WIRE_USAGE = {
  prompt_tokens: 10,
  completion_tokens: 8,
  total_tokens: 18,
  completion_tokens_details: { reasoning_tokens: 3 }
};
const SPLIT_USAGE = { inputTokens: 10, outputTokens: 5, reasoningTokens: 3, totalTokens: 18 };
const PRICE_TABLE = {
  "reasoning-detail": { inputPerMillionUsd: 2, outputPerMillionUsd: 8, cacheReadPerMillionUsd: 0.2 }
};
const REQUEST: ModelRequest = {
  agent: { id: "reasoning-detail", name: "Reasoning detail", instructions: "Answer briefly.", model: "reasoning-detail" },
  messages: [{ role: "user", content: "Say hello." }],
  tools: [],
  modalities: ["text"]
};

// The fetch seam supplies every byte; these providers never need credentials or real network access.
function provider(fetchImpl: typeof fetch): ChatCompletionsCompatibleProvider {
  return new ChatCompletionsCompatibleProvider({
    id: "reasoning-detail",
    model: "reasoning-detail",
    baseUrl: "https://reasoning-detail.invalid/v1",
    fetch: fetchImpl
  });
}

describe("T0A-R11-REASONING-DETAIL: chat-completions visible output", () => {
  it("separates the reported reasoning subset from visible completion tokens", () => {
    const usage = normalizeModelUsage(WIRE_USAGE);
    expect(usage).toEqual(SPLIT_USAGE);
    expect(usage!.inputTokens! + usage!.outputTokens! + usage!.reasoningTokens!).toBe(usage!.totalTokens);
  });

  it("keeps an absent total absent while splitting reported completion tokens", () => {
    expect(normalizeModelUsage({
      prompt_tokens: 10,
      completion_tokens: 8,
      completion_tokens_details: { reasoning_tokens: 3 }
    })).toEqual({ inputTokens: 10, outputTokens: 5, reasoningTokens: 3 });
  });

  it("does not invent input usage when only the completion split is reported", () => {
    expect(normalizeModelUsage({
      completion_tokens: 8,
      completion_tokens_details: { reasoning_tokens: 3 }
    })).toEqual({ outputTokens: 5, reasoningTokens: 3 });
  });

  it("reports zero visible output when all completion tokens are reasoning", () => {
    expect(normalizeModelUsage({
      ...WIRE_USAGE,
      completion_tokens_details: { reasoning_tokens: 8 }
    })).toEqual({ inputTokens: 10, outputTokens: 0, reasoningTokens: 8, totalTokens: 18 });
  });

  it("caps an oversized reasoning subset at completion tokens without changing the total", () => {
    expect(normalizeModelUsage({
      ...WIRE_USAGE,
      completion_tokens_details: { reasoning_tokens: 13 }
    })).toEqual({ inputTokens: 10, outputTokens: 0, reasoningTokens: 8, totalTokens: 18 });
    expect(normalizeModelUsage({
      prompt_tokens: 10,
      completion_tokens: 0,
      total_tokens: 10,
      completion_tokens_details: { reasoning_tokens: 3 }
    })).toEqual({ inputTokens: 10, outputTokens: 0, totalTokens: 10 });
  });

  it("preserves the cached-input breakdown while separating reasoning", () => {
    // The same positive reasoning fixture is present in cached-input-usage.test.ts:77.
    // Its legacy whole-completion expectation conflicts with R11; that existing file stays unchanged.
    expect(normalizeModelUsage({
      prompt_tokens: 7_000,
      completion_tokens: 20,
      total_tokens: 7_020,
      prompt_tokens_details: { cached_tokens: 5_000 },
      completion_tokens_details: { reasoning_tokens: 8 }
    })).toEqual({ inputTokens: 7_000, outputTokens: 12, reasoningTokens: 8, totalTokens: 7_020, cacheReadInputTokens: 5_000 });
  });

  it("preserves the legacy object shape for absent and explicitly zero reasoning", () => {
    const raw = { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 };
    const expected = { inputTokens: 10, outputTokens: 8, totalTokens: 18 };
    expect(normalizeModelUsage(raw)).toEqual(expected);
    expect(normalizeModelUsage({ ...raw, completion_tokens_details: {} })).toEqual(expected);
    expect(normalizeModelUsage({ ...raw, completion_tokens_details: { reasoning_tokens: 0 } })).toEqual(expected);
    expect(normalizeModelUsage({ ...raw, completion_tokens_details: { reasoning_tokens: -0 } })).toEqual(expected);
    expect(normalizeModelUsage({ inputTokens: 10, outputTokens: 8, totalTokens: 18 })).toEqual(expected);
  });

  it("ignores malformed reasoning counts instead of coercing them or changing output", () => {
    const invalid: readonly unknown[] = [
      undefined, null, true, false, "3", -1, 1.5,
      Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1, {}, []
    ];
    for (const reasoning_tokens of invalid) {
      expect(normalizeModelUsage({
        ...WIRE_USAGE,
        completion_tokens_details: { reasoning_tokens }
      })).toEqual({ inputTokens: 10, outputTokens: 8, totalTokens: 18 });
    }
  });

  it("ignores malformed detail containers", () => {
    for (const completion_tokens_details of [undefined, null, 3, true, "detail", [], [{ reasoning_tokens: 3 }]]) {
      expect(normalizeModelUsage({ ...WIRE_USAGE, completion_tokens_details }))
        .toEqual({ inputTokens: 10, outputTokens: 8, totalTokens: 18 });
    }
  });

  it("binds completion detail only to a usable completion_tokens count", () => {
    for (const completion_tokens of [undefined, null, "8", -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(normalizeModelUsage({
        prompt_tokens: 10,
        completion_tokens,
        output_tokens: 8,
        completion_tokens_details: { reasoning_tokens: 3 }
      })).toEqual({ inputTokens: 10, outputTokens: 8 });
      expect(normalizeModelUsage({
        prompt_tokens: 10,
        completion_tokens,
        outputTokens: 8,
        completion_tokens_details: { reasoning_tokens: 3 }
      })).toEqual({ inputTokens: 10, outputTokens: 8 });
    }
  });

  it("preserves completion_tokens precedence over fallback output aliases", () => {
    expect(normalizeModelUsage({ ...WIRE_USAGE, output_tokens: 80, outputTokens: 800 })).toEqual(SPLIT_USAGE);
    expect(normalizeModelUsage({
      prompt_tokens: 10,
      completion_tokens: 0,
      output_tokens: 80,
      completion_tokens_details: { reasoning_tokens: 3 }
    })).toEqual({ inputTokens: 10, outputTokens: 0 });
  });

  it("splits native Responses reasoning while preserving totals and cached input", () => {
    expect(normalizeModelUsage({
      input_tokens: 5_000,
      output_tokens: 120,
      total_tokens: 5_120,
      input_tokens_details: { cached_tokens: 4_096 },
      output_tokens_details: { reasoning_tokens: 64 }
    })).toEqual({ inputTokens: 5_000, outputTokens: 56, reasoningTokens: 64, totalTokens: 5_120, cacheReadInputTokens: 4_096 });
  });

  it("leaves native-style cache accounting and unrelated reasoning keys unchanged", () => {
    expect(normalizeModelUsage({
      input_tokens: 12,
      output_tokens: 5,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 30,
      completion_tokens_details: { reasoning_tokens: 3 }
    })).toEqual({ inputTokens: 942, outputTokens: 5, cacheReadInputTokens: 900, cacheWriteInputTokens: 30 });
    expect(normalizeModelUsage({ prompt_tokens: 10, completion_tokens: 8, reasoning_tokens: 3, reasoningTokens: 3 }))
      .toEqual({ inputTokens: 10, outputTokens: 8 });
  });

  it("does not manufacture usage from an unbound reasoning detail", () => {
    for (const raw of [undefined, null, {}, { completion_tokens_details: { reasoning_tokens: 3 } }]) {
      expect(normalizeModelUsage(raw)).toBeUndefined();
    }
    expect(normalizeModelUsage({ total_tokens: 18, completion_tokens_details: { reasoning_tokens: 3 } }))
      .toEqual({ totalTokens: 18 });
  });

  it("does not mutate the provider report or its nested detail", () => {
    const detail = Object.freeze({ reasoning_tokens: 3 });
    const raw = Object.freeze({ prompt_tokens: 10, completion_tokens: 8, total_tokens: 18, completion_tokens_details: detail });
    expect(normalizeModelUsage(raw)).toEqual(SPLIT_USAGE);
    expect(raw.completion_tokens).toBe(8);
    expect(raw.completion_tokens_details).toBe(detail);
    expect(detail.reasoning_tokens).toBe(3);
  });

  it("carries the split through the non-streamed chat provider", async () => {
    let calls = 0;
    const model = provider(async () => {
      calls += 1;
      return Response.json({
        choices: [{ index: 0, message: { role: "assistant", content: "Hello." }, finish_reason: "stop" }],
        usage: WIRE_USAGE
      });
    });
    const response = await model.generate(REQUEST);
    expect(calls).toBe(1);
    expect(response.content).toBe("Hello.");
    expect(response.usage).toEqual(SPLIT_USAGE);
  });

  it("carries the split from a final usage-only streaming chunk", async () => {
    let calls = 0;
    const model = provider(async () => {
      calls += 1;
      const chunks = [
        { choices: [{ index: 0, delta: { role: "assistant", content: "Hello." }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: WIRE_USAGE }
      ];
      const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    let completedUsage: ModelUsage | undefined;
    let completions = 0;
    let content = "";
    for await (const event of model.stream(REQUEST)) {
      if (event.kind === "model.stream.delta") content += event.content;
      if (event.kind === "model.stream.completed") {
        completions += 1;
        completedUsage = event.response.usage;
      }
    }
    expect(calls).toBe(1);
    expect(completions).toBe(1);
    expect(content).toBe("Hello.");
    expect(completedUsage).toEqual(SPLIT_USAGE);
  });

  it("conserves generated spend, cached-input pricing and totals with or without a reported total", () => {
    for (const total of [{ total_tokens: 18 }, {}]) {
      const raw = { prompt_tokens: 10, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 4 }, ...total };
      const baseline = accrueSpend(ZERO_SPEND, normalizeModelUsage(raw), "reasoning-detail", PRICE_TABLE);
      for (const reasoning_tokens of [0, 3, 8, 13]) {
        const usage = normalizeModelUsage({ ...raw, completion_tokens_details: { reasoning_tokens } });
        const spend = accrueSpend(ZERO_SPEND, usage, "reasoning-detail", PRICE_TABLE);
        expect(spend).toEqual(baseline);
        expect(spend).toMatchObject({ inputTokens: 10, outputTokens: 8, totalTokens: 18 });
        expect(spend.usd).toBeCloseTo((6 * 2 + 4 * 0.2 + 8 * 8) / 1_000_000, 12);
      }
    }
  });

  it("keeps reasoning inside hard output caps and settled generated spend", () => {
    const settlement = settleSpendBudgetCall({
      policy: { priceTable: PRICE_TABLE },
      spent: ZERO_SPEND,
      estimate: { inputTokens: 10, reservedOutputTokens: 8, totalTokens: 18 },
      usage: normalizeModelUsage(WIRE_USAGE),
      modelId: "reasoning-detail",
      maxOutputTokens: 7
    });
    expect(settlement.usedEstimate).toBe(false);
    expect(settlement.chargedUsage).toEqual({ inputTokens: 10, outputTokens: 8, totalTokens: 18 });
    expect(settlement.spend.usd).toBeCloseTo((10 * 2 + 8 * 8) / 1_000_000, 12);
    expect(settlement.decision).toMatchObject({ status: "block", dimension: "tokens", limit: 7, projected: 8 });
  });
});
