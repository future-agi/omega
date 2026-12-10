import { describe, expect, it } from "vitest";
import { backgroundToolCallBudget } from "./background-tool-call-budget.js";
import { createTurnToolCallBudget } from "./turn-tool-call-budget.js";

describe("background finalization capacity", () => {
  it("keeps one shared reserve across fan-out without replenishing spent calls", () => {
    const turn = createTurnToolCallBudget(32);
    turn.claim(4); // parent planning and dispatch
    const first = backgroundToolCallBudget(turn)!;
    const second = backgroundToolCallBudget(turn)!;
    expect(first.claim(15).admitted).toBe(15);
    expect(second.claim(15).admitted).toBe(5);
    expect(backgroundToolCallBudget(turn)!.claim(1).admitted).toBe(0);
    expect(turn.snapshot()).toEqual({ limit: 32, admitted: 24, remaining: 8, deniedResultCount: 11 });
    expect(turn.claim(8).admitted).toBe(8);
    expect(first.claim(1).admitted).toBe(0);
    expect(turn.snapshot().admitted).toBe(32);
  });

  it.each([0, 1, 2, 3, 256])("respects small and large outer caps (%i)", (limit) => {
    const turn = createTurnToolCallBudget(limit);
    const lane = backgroundToolCallBudget(turn)!;
    const admitted = lane.claim(256).admitted;
    const remaining = turn.snapshot().remaining;
    expect(admitted + remaining).toBe(limit);
    expect(remaining).toBeLessThanOrEqual(8);
    if (limit > 0) expect(remaining).toBeGreaterThan(0);
    expect(turn.claim(256).admitted).toBe(remaining);
    expect(turn.snapshot().admitted).toBe(limit);
  });

  it("leaves an uncapped runtime uncapped", () => {
    expect(backgroundToolCallBudget(undefined)).toBeUndefined();
  });
});
