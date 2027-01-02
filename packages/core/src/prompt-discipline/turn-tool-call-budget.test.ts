import { describe, expect, it } from "vitest";
import { createTurnToolCallBudget } from "./turn-tool-call-budget.js";

describe("prompt-discipline turn-tool-call-budget", () => {
  it("atomically shares unused capacity and keeps exhausted ledgers isolated", async () => {
    const budget = createTurnToolCallBudget(7);
    expect(budget.claim(2)).toEqual({ admitted: 2, remaining: 5 });

    const claims = await Promise.all([
      Promise.resolve().then(() => budget.claim(1)),
      Promise.resolve().then(() => budget.claim(4)),
    ]);
    expect(claims).toEqual([
      { admitted: 1, remaining: 4 },
      { admitted: 4, remaining: 0 },
    ]);
    expect(budget.claim(3)).toEqual({ admitted: 0, remaining: 0 });
    expect(budget.snapshot()).toEqual({
      limit: 7,
      admitted: 7,
      remaining: 0,
      deniedResultCount: 3,
    });
  });

  it("enforces reserved capacity and bounded child admission on one shared witness", () => {
    const turn = createTurnToolCallBudget(12);
    const reserved = turn.withReservedRemaining(3);
    expect(reserved.claim(2)).toEqual({ admitted: 2, remaining: 7 });

    const childA = turn.withReservedRemainingAndAdmissionLimit(3, 5);
    const childB = turn.withReservedRemainingAndAdmissionLimit(3, 4);
    expect(childA.claim(6)).toEqual({ admitted: 5, remaining: 0 });
    expect(childB.claim(4)).toEqual({ admitted: 2, remaining: 0 });
    expect(turn.snapshot()).toEqual({
      limit: 12,
      admitted: 9,
      remaining: 3,
      deniedResultCount: 3,
    });
    expect(turn.claim(3)).toEqual({ admitted: 3, remaining: 0 });
    expect(turn.snapshot()).toEqual({
      limit: 12,
      admitted: 12,
      remaining: 0,
      deniedResultCount: 3,
    });
  });

  it("rejects invalid non-integer or out-of-range inputs with RangeError", () => {
    expect(() => createTurnToolCallBudget(-1)).toThrow(RangeError);
    expect(() => createTurnToolCallBudget(1.5)).toThrow(RangeError);
    expect(() => createTurnToolCallBudget(Number.NaN)).toThrow(RangeError);

    const budget = createTurnToolCallBudget(5);
    expect(() => budget.claim(-1)).toThrow(RangeError);
    expect(() => budget.claim(1.2)).toThrow(RangeError);
    expect(() => budget.withReservedRemaining(6)).toThrow(RangeError);
    expect(() => budget.withReservedRemaining(-1)).toThrow(RangeError);
    expect(() => budget.withReservedRemainingAndAdmissionLimit(2, 6)).toThrow(RangeError);
    expect(() => budget.withReservedRemainingAndAdmissionLimit(2, -1)).toThrow(RangeError);
    const child = budget.withReservedRemainingAndAdmissionLimit(1, 3);
    expect(() => child.claim(-1)).toThrow(RangeError);
  });
});
