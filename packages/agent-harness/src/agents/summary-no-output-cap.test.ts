import type { ModelProvider, ModelRequest } from "@omega/core";
import { describe, expect, it } from "vitest";
import { CompactionBudget } from "./compaction-budget.js";
import { budgetedSummarizer } from "./context.js";
import { ModelCallLedger } from "./budget.js";

// The summary that folds an agent's older turns has a cap of Omega's own. A route that takes none is asked without it.
async function summary(honorsMaxOutputTokens: boolean | undefined) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "route",
    supports: ["text"],
    limits: { inputTokens: { value: 64_000, source: "catalog" } },
    ...(honorsMaxOutputTokens === undefined ? {} : { honorsMaxOutputTokens }),
    generate: async (request) => {
      requests.push(request);
      if (honorsMaxOutputTokens === false && request.maxOutputTokens !== undefined)
        throw new Error("capped request refused before dispatch");
      return { content: "Two files were read." };
    },
  };
  const text = await budgetedSummarizer({
    provider,
    agent: { id: "summary", name: "Summary", model: "route", instructions: "" },
    signal: new AbortController().signal,
    ledger: new ModelCallLedger(10),
    budget: new CompactionBudget(8, 2),
    maxSummaryChars: 4_000,
    todos: () => ({ protocol: "omega-agent-todos/v1" as const, items: [] }),
    approvalsPending: () => 0,
    onSkip: () => {},
  })({ goal: "Read the files", transcript: "user: read both\nassistant: done" } as never);
  return { text, caps: requests.map((request) => request.maxOutputTokens) };
}

describe("the summary of an agent's older turns", () => {
  it("is asked once and without an output cap on a route that takes none", async () => {
    const { text, caps } = await summary(false);
    expect(text).toContain("Two files were read.");
    expect(caps).toEqual([undefined]);
  });

  it("keeps its cap on every other route", async () => {
    const { caps } = await summary(undefined);
    expect(caps).toHaveLength(1);
    expect(caps[0]).toBeGreaterThan(0);
  });
});
