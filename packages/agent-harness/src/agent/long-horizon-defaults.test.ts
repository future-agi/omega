// Long tasks are not limited by small default turn caps: the full profile allows 10,000 turns and lean 1,000; both
// stay settable, the long-horizon and alpha-parity caps are unchanged, and there is still no default spend ceiling.
import { describe, expect, it } from "vitest";
import { alphaParityProfile, fullProfile, leanProfile, longHorizonProfile, resolveProfile } from "./profiles.js";

describe("long-horizon profile defaults", () => {
  it("defaults the full profile to 10,000 turns", () => {
    expect(fullProfile().maxTurns).toBe(10_000);
    expect(resolveProfile("full").maxTurns).toBe(10_000);
  });

  it("defaults the lean profile to 1,000 turns", () => {
    expect(leanProfile().maxTurns).toBe(1_000);
  });

  it("keeps every cap settable and the long-horizon caps unchanged, with no default spend ceiling", () => {
    expect(fullProfile({ maxTurns: 7 }).maxTurns).toBe(7);
    expect(leanProfile({ maxTurns: 7 }).maxTurns).toBe(7);
    expect(longHorizonProfile().maxTurns).toBe(100_000);
    expect(alphaParityProfile().maxTurns).toBe(Number.MAX_SAFE_INTEGER);
    expect(fullProfile().governance.spendBudget).toBeUndefined();
    expect(leanProfile().governance.spendBudget).toBeUndefined();
  });
});
