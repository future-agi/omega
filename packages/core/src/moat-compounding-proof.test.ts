/**
 * Self-test for the moat compounding scorer. The load-bearing case is "variance is NOT learning" (C3 ablation) —
 * if that guard were removed, the FAIL-CLOSED-on-matched-lift test would go green wrongly. Pure + deterministic.
 */
import { describe, expect, it } from "vitest";
import { moatLiftPosterior, scoreMoatCompounding, type MoatArm, type MoatRoundResult } from "./moat-compounding-proof.js";

function mkRound(round: number, arm: MoatArm, passed: number, total: number, modeFails: number): MoatRoundResult {
  const tasks: Array<{ taskId: string; passed: boolean; failureMode?: string }> = [];
  for (let i = 0; i < passed; i++) tasks.push({ taskId: `${arm}-r${round}-p${i}`, passed: true });
  for (let i = 0; i < total - passed; i++) tasks.push({ taskId: `${arm}-r${round}-f${i}`, passed: false, ...(i < modeFails ? { failureMode: "MODE" } : {}) });
  return { round, arm, tasks };
}
const highPosterior = { posterior: () => 0.99 };

describe("moat-compounding-proof — the honest 'did it actually learn?' scorer", () => {
  it("PROVEN: memory-on lifts, mistake declines, lift beats the ablation, posterior clears the bar", () => {
    const v = scoreMoatCompounding(
      {
        rounds: [
          mkRound(1, "memory-on", 2, 5, 3),
          mkRound(3, "memory-on", 4, 5, 1),
          mkRound(1, "memory-off", 2, 5, 3),
          mkRound(3, "memory-off", 2, 5, 3) // control flat ⇒ the lift is attributable to learning
        ],
        recurringFailureMode: "MODE"
      },
      highPosterior
    );
    expect(v.proven).toBe(true);
    expect(v.c1.pass && v.c2.dropped && v.c3.attributable && v.c4.pass).toBe(true);
  });

  it("FAIL-CLOSED on VARIANCE (the anti-self-deception guard): same lift in the memory-OFF control ⇒ NOT learning", () => {
    const v = scoreMoatCompounding(
      {
        rounds: [
          mkRound(1, "memory-on", 2, 5, 3),
          mkRound(3, "memory-on", 4, 5, 1), // memory-on improved...
          mkRound(1, "memory-off", 2, 5, 3),
          mkRound(3, "memory-off", 4, 5, 1) // ...but so did the control by the SAME amount ⇒ variance, not learning
        ],
        recurringFailureMode: "MODE"
      },
      highPosterior // even with a high posterior, C3 must block it
    );
    expect(v.proven).toBe(false);
    expect(v.c3.attributable).toBe(false);
    expect(v.reason).toContain("attributable");
  });

  it("FAIL-CLOSED: no pass-rate lift (static) ⇒ not proven", () => {
    const v = scoreMoatCompounding(
      {
        rounds: [
          mkRound(1, "memory-on", 2, 5, 3),
          mkRound(3, "memory-on", 2, 5, 3),
          mkRound(1, "memory-off", 2, 5, 3),
          mkRound(3, "memory-off", 2, 5, 3)
        ],
        recurringFailureMode: "MODE"
      },
      highPosterior
    );
    expect(v.proven).toBe(false);
    expect(v.c1.pass).toBe(false);
  });

  it("FAIL-CLOSED: lift is real + attributable but posterior below the bar (stochastic noise) ⇒ not proven", () => {
    const v = scoreMoatCompounding(
      {
        rounds: [
          mkRound(1, "memory-on", 2, 5, 3),
          mkRound(3, "memory-on", 4, 5, 1),
          mkRound(1, "memory-off", 2, 5, 3),
          mkRound(3, "memory-off", 2, 5, 3)
        ],
        recurringFailureMode: "MODE"
      },
      { posterior: () => 0.6 } // below 0.95
    );
    expect(v.proven).toBe(false);
    expect(v.c4.pass).toBe(false);
  });

  it("FAIL-CLOSED: missing the memory-off ablation arm ⇒ cannot attribute ⇒ not proven", () => {
    const v = scoreMoatCompounding(
      { rounds: [mkRound(1, "memory-on", 2, 5, 3), mkRound(3, "memory-on", 4, 5, 1)], recurringFailureMode: "MODE" },
      highPosterior
    );
    expect(v.proven).toBe(false);
    expect(v.reason).toContain("ablation");
  });

  describe("default Bayesian posterior (no deps)", () => {
    it("PROVEN on a large, clean lift over a flat control, with no injected posterior", () => {
      const v = scoreMoatCompounding({
        rounds: [
          mkRound(1, "memory-on", 10, 40, 20),
          mkRound(3, "memory-on", 36, 40, 2),
          mkRound(1, "memory-off", 10, 40, 20),
          mkRound(3, "memory-off", 11, 40, 19)
        ],
        recurringFailureMode: "MODE"
      });
      expect(v.c4.posterior).toBeGreaterThanOrEqual(0.95);
      expect(v.proven).toBe(true);
    });

    it("NOT proven on a small sample: the same direction of lift does not clear 0.95", () => {
      const v = scoreMoatCompounding({
        rounds: [
          mkRound(1, "memory-on", 2, 5, 3),
          mkRound(3, "memory-on", 4, 5, 1),
          mkRound(1, "memory-off", 2, 5, 3),
          mkRound(3, "memory-off", 2, 5, 3)
        ],
        recurringFailureMode: "MODE"
      });
      expect(v.c3.attributable).toBe(true);
      expect(v.c4.posterior).toBeLessThan(0.95);
      expect(v.proven).toBe(false);
    });

    it("is deterministic and symmetric", () => {
      const counts = { onR1: { passed: 3, total: 10 }, onRN: { passed: 7, total: 10 }, offR1: { passed: 3, total: 10 }, offRN: { passed: 4, total: 10 } };
      const p = moatLiftPosterior(counts);
      expect(moatLiftPosterior(counts)).toBe(p);
      const swapped = moatLiftPosterior({ onR1: counts.offR1, onRN: counts.offRN, offR1: counts.onR1, offRN: counts.onRN });
      expect(p + swapped).toBeCloseTo(1, 1);
    });
  });
});
