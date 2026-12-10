import { describe, expect, it } from "vitest";
import { normalizeModelUsage } from "./models.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { createSpendBudgetedModelProvider } from "./spend-budget.js";
import { completed, ledger, physical, REQUEST, USAGE } from "./t0-replay.fixture.js";

// R11 core accounting probes. Historical relay receipt import/dedup and canonical role joins are
// T1TRIAGE integration work, not an API that exists in the core portable replay executor.
describe("T0 R11 physical-call accounting", () => {
  it("R11 canary/batch/final snapshots of one terminal attempt charge once", async () => {
    const { value, events } = ledger();
    const reservation = await value.reserve(physical(async () => completed()), REQUEST);
    const snapshots = Array.from({ length: 3 }, () => JSON.parse(JSON.stringify(reservation)));
    const outcomes = [];
    for (const snapshot of snapshots) {
      outcomes.push(await value.settle(snapshot, "completed", USAGE).then(() => "settled", () => "duplicate-rejected"));
    }
    expect(outcomes).toEqual(["settled", "duplicate-rejected", "duplicate-rejected"]);
    expect(events.filter((event) => event.kind === "settled")).toHaveLength(1);
    expect(value.snapshot().totalTokens).toBe(15);
  });

  it("R11 identical response content from two physical calls is not deduplicated", async () => {
    const { value, events } = ledger();
    const provider = createSpendBudgetedModelProvider(physical(async () => completed()), value);
    await provider.generate(REQUEST);
    await provider.generate(REQUEST);
    const ids = events.flatMap((event) => event.kind === "reserved" ? [event.reservation.id] : []);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(value.snapshot().totalTokens).toBe(30);
  });

  it("R11 every charged physical retry is included, not only the delivered response", async () => {
    let calls = 0;
    const { value, events } = ledger();
    const raw = physical(async () => {
      if (++calls === 1) throw Object.assign(new Error("fixture explicitly replayable failure"), { code: "ECONNRESET", replaySafe: true });
      return completed();
    });
    const provider = createSpendBudgetedModelProvider(createRetryingModelProvider(raw, { maxRetries: 1, sleep: async () => {} }), value);
    await provider.generate(REQUEST);
    expect(calls).toBe(2);
    expect(events.filter((event) => event.kind === "settled")).toHaveLength(2);
    expect(value.snapshot().totalTokens).toBe(45);
    expect(value.snapshot().usd).toBeCloseTo(70 / 1_000_000, 12);
  });

  it("R11 completion reasoning and cached input are not charged twice", async () => {
    const usage = normalizeModelUsage({ prompt_tokens: 10, completion_tokens: 8, total_tokens: 18,
      prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 3 } });
    const { value } = ledger();
    const provider = createSpendBudgetedModelProvider(physical(async () => ({ content: "same", usage })), value);
    await provider.generate(REQUEST);
    expect(value.snapshot().totalTokens).toBe(18);
    expect(value.snapshot().usd).toBeCloseTo((6 + 4 * 0.25 + 8 * 2) / 1_000_000, 12);
  });

  it("R11 reasoning detail survives normalization under the visible-output contract", () => {
    const usage = normalizeModelUsage({ prompt_tokens: 10, completion_tokens: 8, total_tokens: 18,
      completion_tokens_details: { reasoning_tokens: 3 } });
    // ModelUsage documents visible-only output plus separate reasoning; the native completion count includes both.
    expect(usage).toMatchObject({ inputTokens: 10, outputTokens: 5, reasoningTokens: 3, totalTokens: 18 });
  });

  it("R11 delivered response with missing usage never becomes a zero-cost call", async () => {
    const { value, events } = ledger();
    const provider = createSpendBudgetedModelProvider(physical(async () => ({ content: "delivered" })), value);
    const response = await provider.generate(REQUEST);
    expect(response.usage?.costUsd).toBeGreaterThan(0);
    expect(value.snapshot().totalTokens).toBe(30);
    const settled = events.find((event) => event.kind === "settled");
    expect(settled?.kind === "settled" && settled.settlement.conservative).toBe(true);
  });

  it("R11 answer and judge sharing a ledger each consume a distinct attempt", async () => {
    const roles: unknown[] = [];
    const { value, events } = ledger();
    const provider = createSpendBudgetedModelProvider(physical(async (request) => {
      roles.push(request.metadata?.role);
      return completed();
    }), value);
    await provider.generate({ ...REQUEST, metadata: { requestId: "answer-1", role: "answer" } });
    await provider.generate({ ...REQUEST, metadata: { requestId: "judge-1", role: "judge" } });
    expect(roles).toEqual(["answer", "judge"]);
    expect(events.filter((event) => event.kind === "reserved")).toHaveLength(2);
    expect(value.snapshot().totalTokens).toBe(30);
  });
});
