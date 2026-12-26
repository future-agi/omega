import { describe, expect, it } from "vitest";
import { evaluateJudgeAsync, summarizeEvalSuiteResult } from "./evals.js";
import { OmegaSpendBudgetLedger, ZERO_SPEND, settleSpendBudgetCall } from "./spend-budget.js";
import type { ModelProvider, ModelUsage, RunOutput } from "./types.js";

function unpricedPaidProvider(id: string): ModelProvider {
  return {
    id,
    billing: "paid",
    honorsMaxOutputTokens: true,
    hardBudget: {
      estimateInputTokens: () => 100
    },
    async generate() {
      return {
        content: JSON.stringify({ score: 1, passed: true, reason: "ok" }),
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        raw: { model: id }
      };
    }
  };
}

describe("token-only spend budget tracks unpriced paid calls separately from free $0 models", () => {
  it("marks unpriced paid reservations and settlements as unpriced with unpricedCalls count on hard ledger", async () => {
    const ledger = new OmegaSpendBudgetLedger({
      policy: { mode: "block", maxRunTokens: 10_000 }
    });
    const provider = unpricedPaidProvider("custom-paid:mystery-model-99");
    const reservation = await ledger.reserve(provider, {
      messages: [{ role: "user", content: "hello" }],
      tools: [],
      modalities: ["text"]
    });
    expect(reservation.unpriced).toBe(true);
    expect(reservation.estimate.usd).toBeUndefined();
    expect(reservation.reservedSpend.unpricedCalls).toBe(1);

    const settlement = await ledger.settle(reservation, "completed", {
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150
    });
    expect(settlement.unpriced).toBe(true);
    expect(settlement.chargedSpend.unpricedCalls).toBe(1);
    expect(settlement.spend.unpricedCalls).toBe(1);
  });

  it("marks unpriced paid calls in warn-mode settleSpendBudgetCall without misreporting free models as unpriced", () => {
    const paidSettlement = settleSpendBudgetCall({
      policy: { mode: "warn", maxRunTokens: 10_000 },
      spent: ZERO_SPEND,
      estimate: { inputTokens: 100, reservedOutputTokens: 50, totalTokens: 150 },
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      modelId: "custom-paid:mystery-model-99",
      billing: "paid"
    });
    expect(paidSettlement.unpriced).toBe(true);
    expect(paidSettlement.spend.unpricedCalls).toBe(1);
    expect(paidSettlement.decision.status).toBe("ok");

    const freeSettlement = settleSpendBudgetCall({
      policy: { mode: "warn", maxRunTokens: 10_000 },
      spent: ZERO_SPEND,
      estimate: { inputTokens: 100, reservedOutputTokens: 50, totalTokens: 150 },
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      modelId: "local:echo",
      billing: "free"
    });
    expect(freeSettlement.unpriced).toBeUndefined();
    expect(freeSettlement.spend.unpricedCalls).toBeUndefined();
    expect(freeSettlement.spend.usd).toBe(0);
  });
});

describe("model.judge pricing uses returned model in provider namespace and flags partial pricing", () => {
  it("prices returned gpt-4o instead of requested gpt-4o-mini and flags unpriced judge calls", async () => {
    const pricedJudge: ModelProvider = {
      id: "openai:gpt-4o-mini",
      async generate() {
        return {
          content: JSON.stringify({ score: 1, passed: true, reason: "great" }),
          usage: { inputTokens: 1_000, outputTokens: 200, totalTokens: 1_200 },
          raw: { model: "gpt-4o" }
        };
      }
    };
    const unpricedJudge = unpricedPaidProvider("custom:unpriced-judge-v1");
    const sampleOutput: RunOutput = {
      runId: "r1",
      traceId: "t1",
      agentId: "a",
      status: "completed",
      content: "answer",
      finalOutput: "answer",
      finalMessage: { role: "assistant", content: "answer" },
      messages: [],
      toolCalls: [],
      toolResults: [],
      durationMs: 1
    };

    const j1 = await evaluateJudgeAsync(
      { id: "j1", kind: "model.judge", params: { rubric: "ok" } },
      sampleOutput,
      [],
      { defaultProvider: pricedJudge }
    );
    const j2 = await evaluateJudgeAsync(
      { id: "j2", kind: "model.judge", params: { rubric: "ok" } },
      sampleOutput,
      [],
      { defaultProvider: unpricedJudge }
    );

    const j1Meta = j1.metadata as Record<string, unknown>;
    expect(j1Meta.model).toBe("gpt-4o");
    expect(j1Meta.estimatedCostUsd).toBeCloseTo(0.0045, 5);

    const j2Meta = j2.metadata as Record<string, unknown>;
    expect(j2Meta.unpriced).toBe(true);
    expect(j2Meta.estimatedCostUsd).toBeUndefined();

    const summary = summarizeEvalSuiteResult({
      id: "judge-pricing-suite",
      passed: true,
      score: 1,
      passedCases: 2,
      failedCases: 0,
      caseResults: [
        { id: "c1", input: "q1", output: sampleOutput, passed: true, score: 1, durationMs: 1, judgeResults: [j1] },
        { id: "c2", input: "q2", output: sampleOutput, passed: true, score: 1, durationMs: 1, judgeResults: [j2] }
      ]
    }) as unknown as {
      judgeUsage?: { unpricedCalls?: number; partialPricing?: boolean; estimatedCostUsd?: number };
    };
    expect(summary.judgeUsage?.unpricedCalls).toBe(1);
    expect(summary.judgeUsage?.partialPricing).toBe(true);
    expect(summary.judgeUsage?.estimatedCostUsd).toBeCloseTo(0.0045, 5);
  });
});

describe("model.judge pricing counts what the vendor bills for the judge's own call", () => {
  const output = {
    runId: "r1", traceId: "t1", agentId: "a", status: "completed", content: "answer", finalOutput: "answer",
    finalMessage: { role: "assistant", content: "answer" }, messages: [], toolCalls: [], toolResults: [], durationMs: 1
  } as RunOutput;
  // gpt-5.4: $2.50 in, $0.25 cached and $15 out; twice that on the priority tier; $5 and $22.50 above 272,000 input tokens.
  it.each<[string, string, ModelUsage, object, number]>([
    ["the priority tier", "gpt-5.4", { inputTokens: 100_000, outputTokens: 1_000 }, { service_tier: "priority" }, 0.53],
    ["the default tier", "gpt-5.4", { inputTokens: 100_000, outputTokens: 1_000 }, { service_tier: "default" }, 0.265],
    ["a long prompt", "gpt-5.4", { inputTokens: 300_000, outputTokens: 1_000 }, { service_tier: "default" }, 1.5225],
    ["reasoning tokens, at the output rate", "gpt-5.4", { inputTokens: 100_000, outputTokens: 1_000, reasoningTokens: 9_000 }, {}, 0.4],
    ["cached input, at the cache rate", "gpt-5.4", { inputTokens: 100_000, outputTokens: 1_000, cacheReadInputTokens: 90_000 }, {}, 0.0625]
  ])("prices %s", async (_name, model, usage, raw, usd) => {
    const judge: ModelProvider = {
      id: `openai:${model}`,
      generate: async () => ({ content: JSON.stringify({ score: 1, passed: true, reason: "ok" }), usage, raw: { model, ...raw } })
    };
    const result = await evaluateJudgeAsync({ id: "j", kind: "model.judge", params: { rubric: "ok" } }, output, [], { defaultProvider: judge });
    expect((result.metadata as { estimatedCostUsd?: number }).estimatedCostUsd).toBeCloseTo(usd, 8);
  });
});
