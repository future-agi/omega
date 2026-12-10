// Tests-first qualification revision; NOT_RUN at creation. Scripted providers only.
import { describe, expect, it } from "vitest";
import { estimateContextTokens, type ModelProvider, type ModelRequest } from "@omega/core";
import { CompactionBudget, OmegaAgentCompactionError } from "./compaction-budget.js";
import { AgentContextManager, budgetedSummarizer, resolveContextOptions } from "./context.js";
import { ModelCallLedger } from "./budget.js";
const todos = () => ({ protocol: "omega-agent-todos/v1" as const, items: [] });

describe("DX2 bounded helper request and sticky refusal", () => {
  it("bounds the request by the selected input/output limits and reserves a later primary call", async () => {
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = { id: "small-dx2", supports: ["text"], limits: {
      inputTokens: { value: 8_192, source: "catalog" }, outputTokens: { value: 512, source: "catalog" }
    }, generate: async (r) => { requests.push(r); return { content: "summary" }; } };
    const ledger = new ModelCallLedger(2); const budget = new CompactionBudget(1, 2);
    const summarize = budgetedSummarizer({ provider, agent: { id: "summary", name: "Summary", model: provider.id, instructions: "" },
      signal: new AbortController().signal, ledger, budget, maxSummaryChars: 6_000, todos, approvalsPending: () => 0, onSkip: () => {} });
    await summarize({ goal: "g".repeat(10_000), transcript: "old".repeat(3_000) });
    expect(requests).toHaveLength(1); expect(requests[0]!.tools).toEqual([]);
    expect(requests[0]!.maxOutputTokens).toBe(512);
    expect(estimateContextTokens(requests[0]!.messages) + requests[0]!.maxOutputTokens!).toBeLessThanOrEqual(8_192);
    expect(ledger.helpers).toBe(1); ledger.claimRuntime(1); expect(ledger.used).toBe(2);
  });

  it("surfaces a too-small request refusal outside core's fail-soft catch without spending a helper", async () => {
    let calls = 0;
    const provider: ModelProvider = { id: "tiny-dx2", supports: ["text"], limits: { inputTokens: { value: 512, source: "catalog" } },
      generate: async () => { calls++; return { content: "should not run" }; } };
    const policy = resolveContextOptions({ compaction: { atMessages: 6, keepRecentMessages: 2 } }, 400).compaction!();
    const ledger = new ModelCallLedger(10); const budget = new CompactionBudget(8, 2);
    const signal = new AbortController().signal;
    const summarizer = budgetedSummarizer({ provider, agent: { id: "summary", name: "Summary", model: provider.id, instructions: "" }, signal,
      ledger, budget, maxSummaryChars: policy.maxSummaryChars, todos, approvalsPending: () => 0, onSkip: () => {} });
    const manager = new AgentContextManager(policy, { onCompacted: async () => { throw new Error("must not adopt"); }, emit: () => {} }, summarizer, undefined, budget);
    const history = Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? "assistant" as const : "user" as const, content: "old facts ".repeat(200) }));
    await expect(manager.compactBeforeRun("instructions", "goal".repeat(1_000), history, signal)).rejects.toBeInstanceOf(OmegaAgentCompactionError);
    expect(manager.refusal).toMatchObject({ reason: "summary_input_limit", summaryCalls: 0 });
    expect(calls).toBe(0); expect(ledger.helpers).toBe(0);
  });

  it("resets only the failure streak on adoption and never refunds helper calls", () => {
    const budget = new CompactionBudget(3, 2);
    budget.claim(); budget.settle(0, false);
    budget.claim(); budget.settle(1, true);
    budget.claim(); budget.settle(2, false);
    expect(() => budget.assertAvailable()).toThrow(OmegaAgentCompactionError);
    expect(budget.refusal).toMatchObject({ reason: "summary_call_limit", summaryCalls: 3, consecutiveFailures: 1 });
    expect(() => budget.claim()).toThrow(OmegaAgentCompactionError);
    expect(budget.calls).toBe(3);
  });
});
