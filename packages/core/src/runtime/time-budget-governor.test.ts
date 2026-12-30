import { describe, expect, it } from "vitest";
import {
  TimeBudgetGovernor,
  createTimeBudgetGovernor,
  type TimeBudgetEvent,
} from "./time-budget-governor.js";

describe("TimeBudgetGovernor", () => {
  it("transitions phases across explore -> implement -> verify -> finalize and emits budget:phase_shift", () => {
    let clock = 1_000;
    const events: TimeBudgetEvent[] = [];
    const gov = createTimeBudgetGovernor({
      wallClockBudgetMs: 1_000,
      maxEffort: "max",
      now: () => clock,
    });
    const unsub = gov.subscribe((ev) => events.push(ev));

    expect(gov.getSnapshot().phase).toBe("explore");
    expect(gov.shouldRunOptionalPasses()).toBe(true);

    // 20% elapsed + first edit -> implement
    clock = 1_200;
    expect(gov.markFirstEdit().phase).toBe("implement");

    // 72% elapsed -> verify (disables optional falsifier, steps effort ceiling down to high)
    clock = 1_720;
    const verifySnap = gov.evaluate();
    expect(verifySnap.phase).toBe("verify");
    expect(verifySnap.allowOptionalFalsifier).toBe(false);
    expect(verifySnap.recommendedMaxEffort).toBe("high");

    // 88% elapsed -> finalize (steps effort ceiling down to medium)
    clock = 1_880;
    const finalSnap = gov.evaluate();
    expect(finalSnap.phase).toBe("finalize");
    expect(finalSnap.recommendedMaxEffort).toBe("medium");

    const phaseShifts = events.filter((e) => e.type === "budget:phase_shift");
    expect(phaseShifts.map((e) => `${e.previousPhase}->${e.nextPhase}`)).toEqual([
      "explore->implement",
      "implement->verify",
      "verify->finalize",
    ]);

    unsub();
  });

  it("schedules routine inspect/search turns below max effort and steps down in verify/finalize", () => {
    let clock = 0;
    const gov = new TimeBudgetGovernor({
      wallClockBudgetMs: 10_000,
      maxEffort: "max",
      minEffort: "low",
      now: () => clock,
    });

    // Explore phase: routine inspect/search step down from max -> high, while edit/debug keep max.
    expect(gov.recommendEffort("inspect")).toBe("high");
    expect(gov.recommendEffort("search")).toBe("high");
    expect(gov.recommendEffort("edit")).toBe("max");
    expect(gov.recommendEffort("debug")).toBe("max");

    // Verify phase (75%): ceiling is high, routine inspect/search step down to medium.
    clock = 7_500;
    expect(gov.recommendEffort("edit")).toBe("high");
    expect(gov.recommendEffort("inspect")).toBe("medium");
    expect(gov.recommendEffort("verify")).toBe("medium");

    // Finalize phase (90%): capped at medium.
    clock = 9_000;
    expect(gov.recommendEffort("edit")).toBe("medium");
    expect(gov.recommendEffort("finalize")).toBe("medium");
  });

  it("emits budget:edit_nudge once when >=40% budget elapses with no edits and builds prompt directives", () => {
    let clock = 0;
    const events: TimeBudgetEvent[] = [];
    const gov = createTimeBudgetGovernor({
      wallClockBudgetMs: 100_000,
      now: () => clock,
    });
    gov.subscribe((ev) => events.push(ev));

    expect(gov.buildPromptDirective()).toBeNull();

    clock = 45_000;
    const nudgeDirective = gov.buildPromptDirective();
    expect(nudgeDirective).toContain("no edits recorded yet");
    // Evaluating again should not duplicate the edit_nudge event.
    gov.evaluate();
    expect(events.filter((e) => e.type === "budget:edit_nudge")).toHaveLength(1);

    clock = 75_000;
    expect(gov.buildPromptDirective()).toContain("VERIFY phase");

    clock = 90_000;
    expect(gov.buildPromptDirective()).toContain("FINALIZE phase");
  });

  it("honors turn budget alongside wall-clock budget", () => {
    const gov = createTimeBudgetGovernor({
      wallClockBudgetMs: 600_000,
      maxTurns: 10,
      now: () => 0,
    });
    for (let i = 0; i < 7; i += 1) {
      gov.recordTurn("inspect");
    }
    expect(gov.getSnapshot().phase).toBe("verify");
    gov.recordTurn("verify");
    gov.recordTurn("verify");
    expect(gov.getSnapshot().phase).toBe("finalize");
  });

  it("validates invalid constructor parameters", () => {
    expect(() => new TimeBudgetGovernor({ wallClockBudgetMs: 0 })).toThrow(RangeError);
    expect(() => new TimeBudgetGovernor({ maxTurns: 0 })).toThrow(RangeError);
    expect(() => new TimeBudgetGovernor({ verifyThreshold: 0.9, finalizeThreshold: 0.8 })).toThrow(RangeError);
    expect(() => new TimeBudgetGovernor({ minEffort: "max", maxEffort: "medium" })).toThrow(RangeError);
  });
});
