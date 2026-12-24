import { describe, expect, it } from "vitest";
import { ChatSentinel, costBudgetUncountedNotice, type ChatTurnSignal } from "./chat-sentinel.js";

const UNKNOWN = "no list price known for some-model";
const PLAN = "billed by your plan, not per token";
const signal = (turn: number, cost: Partial<ChatTurnSignal> = {}): ChatTurnSignal =>
  ({ turn, actionSignature: "", progressed: true, tokens: 10, ...cost });

describe("FSENT: known dollars and an unpriced reason are independent", () => {
  it("announces a mixed settlement once per reason while counting every known dollar exactly once", () => {
    const sentinel = new ChatSentinel({ costBudgetUsd: 1 });
    const first = sentinel.observe(signal(1, { costUsd: 0.00177, costUnpricedReason: UNKNOWN }));
    expect(first.costBudgetNotice).toBe(costBudgetUncountedNotice(UNKNOWN));
    expect(first.level).toBe("notice");
    expect(first.totalCostUsd).toBeCloseTo(0.00177, 12);
    const second = sentinel.observe(signal(2, { costUsd: 0.0023, costUnpricedReason: UNKNOWN }));
    expect(second.costBudgetNotice).toBeUndefined();
    expect(second.totalCostUsd).toBeCloseTo(0.00407, 12);
    const third = sentinel.observe(signal(3, { costUsd: 0.003, costUnpricedReason: PLAN }));
    expect(third.costBudgetNotice).toBe(costBudgetUncountedNotice(PLAN));
    expect(third.totalCostUsd).toBeCloseTo(0.00707, 12);
    expect(sentinel.observe(signal(4, { costUnpricedReason: PLAN })).costBudgetNotice).toBeUndefined();
    expect(sentinel.status.totalCostUsd).toBeCloseTo(0.00707, 12);
    expect(sentinel.status.totalTokens).toBe(40);
  });

  it("all-priced controls have no unpriced notice, and known spend can still exceed the budget", () => {
    const sentinel = new ChatSentinel({ costBudgetUsd: 0.003 });
    expect(sentinel.observe(signal(1, { costUsd: 0.002 })).costBudgetNotice).toBeUndefined();
    const second = sentinel.observe(signal(2, { costUsd: 0.002 }));
    expect(second.totalCostUsd).toBe(0.004);
    expect(second.costBudgetNotice).toBeUndefined();
    expect(second.level).toBe("alert");
    expect(second.recommendation).toMatch(/budget/i);
  });

  it("wholly unpriced and zero-known-dollar settlements announce without inventing spend", () => {
    const sentinel = new ChatSentinel({ costBudgetUsd: 1 });
    const first = sentinel.observe(signal(1, { costUnpricedReason: UNKNOWN }));
    expect(first.totalCostUsd).toBe(0);
    expect(first.summary).not.toContain("$");
    expect(first.costBudgetNotice).toBe(costBudgetUncountedNotice(UNKNOWN));
    expect(sentinel.observe(signal(2, { costUnpricedReason: UNKNOWN })).costBudgetNotice).toBeUndefined();
    const zero = sentinel.observe(signal(3, { costUsd: 0, costUnpricedReason: PLAN }));
    expect(zero.totalCostUsd).toBe(0);
    expect(zero.costBudgetNotice).toBe(costBudgetUncountedNotice(PLAN));
  });

  it("without a USD budget the mixed settlement keeps its known dollars but announces no budget notice", () => {
    const sentinel = new ChatSentinel();
    const status = sentinel.observe(signal(1, { costUsd: 0.00177, costUnpricedReason: UNKNOWN }));
    expect(status.totalCostUsd).toBe(0.00177);
    expect(status.costBudgetNotice).toBeUndefined();
    expect(status.level).toBe("ok");
  });
});
