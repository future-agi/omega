// The Compare verdict is read from the checks only, and each row's direction from its pass status, then its score.
import { describe, expect, it } from "vitest";
import { studioCompareRowDirection, studioCompareVerdict, type StudioCompareChange } from "./experiment-compare.js";

const change = (metric: string, direction: StudioCompareChange["direction"]) => ({ metric, direction });

describe("Compare's verdict and rows", () => {
  it("reads only the checks: time and path length never make Better or Worse; both ways is Mixed; no change is Same", () => {
    expect(studioCompareVerdict([])).toBe("same");
    expect(studioCompareVerdict([change("duration", "regressed"), change("trajectory", "improved")])).toBe("same");
    expect(studioCompareVerdict([change("coverage", "improved"), change("duration", "regressed")])).toBe("better");
    expect(studioCompareVerdict([change("failure", "regressed")])).toBe("worse");
    expect(studioCompareVerdict([change("score", "improved"), change("judge", "regressed")])).toBe("mixed");
    expect(studioCompareVerdict([change("identity", "changed"), change("status", "changed")])).toBe("changed");
  });

  it("a row is better when it now passes or scores higher, worse the other way; one side only, or unscored, is changed", () => {
    const side = (passed: boolean | null, score: number | null) => ({ runId: "r", passed, score });
    expect(studioCompareRowDirection(side(false, 0), side(true, 1))).toBe("improved");
    expect(studioCompareRowDirection(side(true, 1), side(false, 0))).toBe("regressed");
    expect(studioCompareRowDirection(side(false, 0.25), side(false, 0.5))).toBe("improved");
    expect(studioCompareRowDirection(side(true, 1), side(true, 1))).toBe("unchanged");
    expect(studioCompareRowDirection(null, side(true, 1))).toBe("changed");
    expect(studioCompareRowDirection(side(null, null), side(true, 1))).toBe("changed");
  });
});
