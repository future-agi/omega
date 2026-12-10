import { describe, expect, it } from "vitest";
import { createTurnToolCallBudget } from "./turn-tool-call-budget.js";

describe("turn tool-call budget", () => {
  it("atomically shares unused capacity without allowing a later turn to replenish the old ledger", async () => {
    const oldTurn = createTurnToolCallBudget(7);
    const capturedByChild = oldTurn;
    expect(oldTurn.claim(2)).toEqual({ admitted: 2, remaining: 5 });

    const claims = await Promise.all([
      Promise.resolve().then(() => capturedByChild.claim(1)),
      Promise.resolve().then(() => capturedByChild.claim(4)),
    ]);
    expect(claims).toEqual([
      { admitted: 1, remaining: 4 },
      { admitted: 4, remaining: 0 },
    ]);
    expect(oldTurn.snapshot()).toEqual({ limit: 7, admitted: 7, remaining: 0, deniedResultCount: 0 });

    // A controller reset replaces its pointer; the captured old object stays exhausted.
    const nextTurn = createTurnToolCallBudget(7);
    expect(nextTurn.snapshot()).toEqual({ limit: 7, admitted: 0, remaining: 7, deniedResultCount: 0 });
    expect(capturedByChild.claim(3)).toEqual({ admitted: 0, remaining: 0 });
    expect(capturedByChild.snapshot()).toEqual({
      limit: 7,
      admitted: 7,
      remaining: 0,
      deniedResultCount: 3,
    });
  });

  it("reserves finalization capacity while counting member denials on the same strict witness", () => {
    const turn = createTurnToolCallBudget(10);
    const members = turn.withReservedRemaining(3);

    expect(members.claim(9)).toEqual({ admitted: 7, remaining: 0 });
    expect(turn.snapshot()).toEqual({
      limit: 10,
      admitted: 7,
      remaining: 3,
      deniedResultCount: 2,
    });
    expect(turn.claim(3)).toEqual({ admitted: 3, remaining: 0 });
    expect(members.claim(1)).toEqual({ admitted: 0, remaining: 0 });
    expect(turn.snapshot()).toEqual({
      limit: 10,
      admitted: 10,
      remaining: 0,
      deniedResultCount: 3,
    });
  });

  it("gives child consumers bounded admission without creating or resetting a second ledger", () => {
    const turn = createTurnToolCallBudget(12);
    const primary = turn.withReservedRemainingAndAdmissionLimit(3, 6);
    const corroborator = turn.withReservedRemainingAndAdmissionLimit(3, 3);

    expect(corroborator.claim(5)).toEqual({ admitted: 3, remaining: 0 });
    expect(primary.claim(8)).toEqual({ admitted: 6, remaining: 0 });
    expect(turn.snapshot()).toEqual({
      limit: 12,
      admitted: 9,
      remaining: 3,
      deniedResultCount: 4,
    });

    expect(turn.claim(3)).toEqual({ admitted: 3, remaining: 0 });
    expect(primary.claim(1)).toEqual({ admitted: 0, remaining: 0 });
    expect(turn.snapshot()).toEqual({
      limit: 12,
      admitted: 12,
      remaining: 0,
      deniedResultCount: 5,
    });
  });
});
