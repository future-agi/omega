import { describe, expect, it } from "vitest";
import { turnLimitGuidance } from "./runtime-tool-guidance.js";

/** What a run of `maxTurns` is told, by turn, when it uses them all. */
function told(maxTurns: number | undefined, turns = maxTurns ?? 100): Record<number, string> {
  const said: Record<number, string> = {};
  let noticed = 0;
  for (let turn = 0; turn < turns; turn += 1) {
    const notice = turnLimitGuidance({ turn, maxTurns, noticed });
    if (notice === undefined) continue;
    noticed = notice.noticed;
    said[turn] = notice.message;
  }
  return said;
}

describe("the notices of a turn limit", () => {
  it("come once at 75% and once at 90%, with the turns that are left", () => {
    const said = told(40);
    expect(Object.keys(said)).toEqual(["30", "36"]);
    expect(said[30]).toMatch(/^\[BUDGET\] 30 of 40 turns are used, 10 are left\. Keep going/u);
    expect(said[36]).toMatch(
      /^\[BUDGET\] 36 of 40 turns are used, 4 are left\. Start nothing new/u,
    );
  });

  it("do not ask the model to stop, and leave the last two turns to the runtime's own words", () => {
    for (let maxTurns = 1; maxTurns <= 120; maxTurns += 1) {
      const said = told(maxTurns);
      expect(Object.keys(said).length).toBeLessThanOrEqual(2);
      for (const [turn, message] of Object.entries(said)) {
        expect(maxTurns - Number(turn)).toBeGreaterThan(2);
        expect(message).not.toMatch(/CONCLUDE|STOP/u);
      }
    }
    expect(told(8)).toEqual({});
    expect(Object.keys(told(12))).toEqual(["9"]);
  });

  it("say only the later one when a run goes on behind both", () => {
    expect(turnLimitGuidance({ turn: 37, maxTurns: 40, noticed: 0 })).toMatchObject({
      noticed: 0.9,
      turnsLeft: 3,
    });
    expect(turnLimitGuidance({ turn: 37, maxTurns: 40, noticed: 0.9 })).toBeUndefined();
  });

  it("say nothing to a run without a limit", () => {
    expect(told(undefined)).toEqual({});
    expect(told(Number.POSITIVE_INFINITY, 50)).toEqual({});
  });
});
