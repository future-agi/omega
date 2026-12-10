// The context summarizer's model call streams, so a proxy header timeout cannot cut a long summary.
import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "@omega/core";
import { CompactionBudget } from "./compaction-budget.js";
import { budgetedSummarizer } from "./context.js";
import { ModelCallLedger } from "./budget.js";

const todos = () => ({ protocol: "omega-agent-todos/v1" as const, items: [] });

describe("the context summarizer streams", () => {
  it("calls stream(), not generate(), and keeps the bounded request and the summary text", async () => {
    const calls: { method: "generate" | "stream"; request: ModelRequest }[] = [];
    const provider: ModelProvider = {
      id: "summary-stream",
      supports: ["text"],
      async generate(request) {
        calls.push({ method: "generate", request });
        return { content: "the summary" };
      },
      async *stream(request): AsyncIterable<ModelStreamEvent> {
        calls.push({ method: "stream", request });
        yield { kind: "model.stream.completed", response: { content: "the summary" } };
      }
    };
    const ledger = new ModelCallLedger(4);
    const summarize = budgetedSummarizer({ provider, agent: { id: "summary", name: "Summary", model: provider.id, instructions: "" },
      signal: new AbortController().signal, ledger, budget: new CompactionBudget(1, 2), maxSummaryChars: 6_000, todos,
      approvalsPending: () => 0, onSkip: () => {} });
    const summary = await summarize({ goal: "goal", transcript: "older turns ".repeat(50) });
    expect(summary.startsWith("the summary")).toBe(true);
    expect(calls.map((call) => call.method)).toEqual(["stream"]);
    expect(calls[0]!.request.tools).toEqual([]);
    expect(calls[0]!.request.maxOutputTokens).toBeGreaterThan(0);
    expect(calls[0]!.request.metadata).toMatchObject({ purpose: "omega-agents-compaction" });
    expect(ledger.helpers).toBe(1);
  });
});
