import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import {
  OmegaSpendBudgetExceededError,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  estimateHardRequestInputTokens
} from "./spend-budget.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./index.js";
import { runSpendCapPolicy } from "./runtime-spend-run-cap.js";

class CountingProvider implements ModelProvider {
  readonly id = "count-model";
  readonly supports = ["text"] as const;
  readonly honorsMaxOutputTokens = true;
  readonly billing = "free" as const;
  readonly hardBudget = {
    estimateInputTokens: (request: ModelRequest) => estimateHardRequestInputTokens(request.messages, request.tools)
  };
  calls = 0;
  async generate(): Promise<ModelResponse> {
    this.calls += 1;
    return { content: "done", usage: { inputTokens: 100, outputTokens: 100, totalTokens: 200 } };
  }
}

const agent: AgentSpec = { id: "spend-agent", name: "Spend Agent", instructions: "Do the task.", model: "count-model", tools: [] };

function runtimeOn(provider: ModelProvider, trace: InMemoryTraceSink, maxRunTokens: number) {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry(),
    trace,
    spendBudget: { maxRunTokens, reserveOutputTokens: 1_000 }
  });
}

describe("a per-run spendBudget on a provider bound to a shared ledger", () => {
  it("blocks the run at the per-run cap although the shared ledger has room", async () => {
    const inner = new CountingProvider();
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000 } });
    const bound = createSpendBudgetedModelProvider(inner, shared);
    const trace = new InMemoryTraceSink();

    await expect(runtimeOn(bound, trace, 1).run(agent, { input: "go" })).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);

    expect(inner.calls).toBe(0);
    expect(trace.events.find((event) => event.kind === "model.spend_budget.blocked")?.data).toMatchObject({ ledger: "run" });
    expect(shared.snapshot().totalTokens).toBe(0);
  });

  it("counts an allowed call once on each ledger", async () => {
    const inner = new CountingProvider();
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000 } });
    const bound = createSpendBudgetedModelProvider(inner, shared);

    const output = await runtimeOn(bound, new InMemoryTraceSink(), 1_000_000).run(agent, { input: "go" });

    expect(output.content).toBe("done");
    expect(inner.calls).toBe(1);
    expect(shared.snapshot().totalTokens).toBe(200);
  });

  it("each run gets a fresh per-run cap while the shared ledger keeps counting", async () => {
    const inner = new CountingProvider();
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000 } });
    const runtime = runtimeOn(createSpendBudgetedModelProvider(inner, shared), new InMemoryTraceSink(), 1_150);

    await runtime.run(agent, { input: "go" });
    await runtime.run(agent, { input: "go" });

    expect(inner.calls).toBe(2);
    expect(shared.snapshot().totalTokens).toBe(400);
  });
});

/** A paid provider (no `billing`), so every ledger that prices it needs a price-table entry for it. */
class PaidProvider extends CountingProvider {
  override readonly id = "paid-model";
  override readonly billing = undefined;
}

const paidAgent: AgentSpec = { ...agent, id: "paid-agent", model: "paid-model" };
const prices = { "paid-model": { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } };

describe("the per-run cap over a bound ledger that carries the prices", () => {
  it("adds no per-run ledger when the run's budget is no stricter than the bound ledger's", async () => {
    const inner = new PaidProvider();
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100_000, priceTable: prices, mode: "block" } });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(createSpendBudgetedModelProvider(inner, shared)),
      tools: new ToolRegistry(),
      trace,
      spendBudget: { maxRunTokens: 100_000, mode: "block" }
    });

    const output = await runtime.run(paidAgent, { input: "go" });

    expect(output.content).toBe("done");
    expect(shared.snapshot().totalTokens).toBe(200);
    expect(trace.events.some((event) => event.kind === "model.spend_budget.blocked")).toBe(false);
  });

  it("prices a stricter per-run cap with the bound ledger's table when the run's budget has none", async () => {
    const inner = new PaidProvider();
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000, priceTable: prices } });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(createSpendBudgetedModelProvider(inner, shared)),
      tools: new ToolRegistry(),
      trace: new InMemoryTraceSink(),
      spendBudget: { maxRunTokens: 100_000 }
    });

    const output = await runtime.run(paidAgent, { input: "go" });

    expect(output.content).toBe("done");
    expect(inner.calls).toBe(1);
  });
});

describe("runSpendCapPolicy", () => {
  const shared = { maxRunTokens: 1_000, maxRunUsd: 1, priceTable: prices };

  it("is undefined for the bound ledger's own policy, or one no stricter on any limit", () => {
    expect(runSpendCapPolicy(shared, shared)).toBeUndefined();
    expect(runSpendCapPolicy({ maxRunTokens: 1_000 }, shared)).toBeUndefined();
    expect(runSpendCapPolicy({ maxRunTokens: 5_000, maxRunUsd: 2, priceTable: prices }, shared)).toBeUndefined();
  });

  it("is the run's policy, with the bound ledger's prices when it has none, once a limit is stricter or new", () => {
    expect(runSpendCapPolicy({ maxRunTokens: 500 }, shared)).toEqual({ maxRunTokens: 500, priceTable: prices });
    expect(runSpendCapPolicy({ maxRunUsd: 1 }, { maxRunTokens: 1_000 })).toEqual({ maxRunUsd: 1 });
    expect(runSpendCapPolicy({ maxRunTokens: 1_000, reserveOutputTokens: 4_096 }, shared)).toEqual({
      maxRunTokens: 1_000,
      reserveOutputTokens: 4_096,
      priceTable: prices
    });
  });

  it("keeps a run's own price table, and compares nothing it cannot compare", () => {
    const other = { "paid-model": { inputPerMillionUsd: 9, outputPerMillionUsd: 9 } };
    expect(runSpendCapPolicy({ maxRunUsd: 5, priceTable: other }, shared)).toEqual({ maxRunUsd: 5, priceTable: other });
  });
});
