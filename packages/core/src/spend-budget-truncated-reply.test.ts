import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, OmegaSpendBudgetExceededError, ProviderRegistry, ToolRegistry } from "./index.js";
import type { AgentSpec, ModelProvider, ModelRequest } from "./types.js";

/**
 * CLOSEOUT item 15 / ruling 605 regression. A token budget can leave only a few output tokens. A
 * provider that obeys the cap and reports length must not look like a complete answer: either refuse
 * the unaffordable call, or return outputTruncated on both the result and the terminal trace receipt.
 * This was an expected failure at bd8c67c; all original assertions remain enabled below.
 */
const CUT = "I'll start by looking up all";

function cappedVendor() {
  const caps: Array<number | undefined> = [];
  const provider: ModelProvider = {
    id: "fake:paid",
    supports: ["text"],
    billing: "paid",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 60 },
    async generate(request: ModelRequest) {
      caps.push(request.maxOutputTokens);
      // A vendor that honours the cap: it stops at it and reports why, as Chat Completions and Anthropic do.
      return {
        content: CUT,
        usage: { inputTokens: 60, outputTokens: request.maxOutputTokens ?? 7, totalTokens: 60 + (request.maxOutputTokens ?? 7) },
        raw: { finishReasons: ["length"], stopReason: "max_tokens" }
      };
    }
  };
  return { provider, caps };
}

const spec: AgentSpec = { id: "tiny", name: "Tiny", instructions: "Look up every order, then summarise them.", model: "fake:paid", tools: [], sandbox: { mode: "none" } };

describe("a tiny token budget", () => {
  it("caps the request at what the budget leaves (the precondition of the bug)", async () => {
    const { provider, caps } = cappedVendor();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace: new InMemoryTraceSink(),
      maxTurns: 2,
      spendBudget: { maxRunTokens: 67, priceTable: { "fake:paid": { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } } }
    });
    await runtime.run(spec, { input: "Summarise my orders.", sessionId: "tiny-cap" }).catch(() => undefined);
    expect(caps[0]).toBeGreaterThan(0);
    expect(caps[0]).toBeLessThanOrEqual(7);
  });

  it("does not report a reply the cap cut off as a plain completed answer", async () => {
    const { provider } = cappedVendor();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      maxTurns: 2,
      spendBudget: { maxRunTokens: 67, priceTable: { "fake:paid": { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } } }
    });
    const outcome = await runtime.run(spec, { input: "Summarise my orders.", sessionId: "tiny" }).then(
      (result) => ({ result }),
      (error: unknown) => ({ error })
    );
    if ("error" in outcome) {
      expect(outcome.error).toBeInstanceOf(OmegaSpendBudgetExceededError);
      return;
    }
    // Keep the exact partial answer, but qualify it in both result and terminal receipt.
    expect(outcome.result.content).toBe(CUT);
    expect((outcome.result.metadata as Record<string, unknown> | undefined)?.["outputTruncated"]).toBe(true);
    const finished = trace.events.find((event) => event.kind === "run.finished");
    expect(finished?.data?.["outputTruncated"]).toBe(true);
  });
});
