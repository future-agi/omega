import { describe, expect, it } from "vitest";
import {
  ci95Overlaps,
  neighborOverlapAdvisory,
  passHatKEstimator,
  summarizeReliabilityAndCost,
  wilsonScoreInterval
} from "./official-reliability.js";
import type { TerminalBenchOfficialTrialEvidence } from "./types.js";

/**
 * Reliability + cost roll-up — what the public leaderboard hides (all-runs pass^k, wall-clock, tokens,
 * and a confidence interval so overlapping results aren't ranked as ordered). Deterministic: no RNG,
 * Wilson score interval, so the same evidence always yields the same numbers.
 */
describe("official reliability + cost roll-up", () => {
  const trial = (over: Partial<TerminalBenchOfficialTrialEvidence>): TerminalBenchOfficialTrialEvidence => ({
    trialName: "t",
    taskId: "task",
    isResolved: true,
    failureMode: "none",
    parserStatusCounts: {},
    integrityViolations: 0,
    ...over
  });

  it("returns undefined for an empty run", () => {
    expect(summarizeReliabilityAndCost([])).toBeUndefined();
  });

  it("computes pass^k (all-k-succeed), distinct from pass@k (at-least-one)", () => {
    // passHatKEstimator: C(c,k)/C(n,k)
    expect(passHatKEstimator(2, 2, 2)).toBe(1); // both resolved ⇒ any 2-subset all-pass
    expect(passHatKEstimator(2, 1, 2)).toBe(0); // only 1 of 2 ⇒ no 2-subset all-passes
    expect(passHatKEstimator(4, 2, 2)).toBeCloseTo(1 / 6, 10); // C(2,2)/C(4,2) = 1/6
    expect(passHatKEstimator(4, 3, 2)).toBeCloseTo(3 / 6, 10); // C(3,2)/C(4,2) = 1/2

    // task A: 2/2 resolved; task B: 1/2 resolved ⇒ pass^2 = (1 + 0)/2 = 0.5
    const trials = [
      trial({ taskId: "A", trialName: "A1", isResolved: true }),
      trial({ taskId: "A", trialName: "A2", isResolved: true }),
      trial({ taskId: "B", trialName: "B1", isResolved: true }),
      trial({ taskId: "B", trialName: "B2", isResolved: false })
    ];
    const r = summarizeReliabilityAndCost(trials)!;
    expect(r.tasks).toBe(2);
    expect(r.resolvedTasks).toBe(2); // both tasks resolved by >=1 trial (best-of)
    expect(r.passHatK["2"]).toBeCloseTo(0.5, 10); // all-runs reliability is lower than best-of
  });

  it("derives per-task wall-clock (median/p95/total + resolved median) from timestamps", () => {
    const trials = [
      trial({ taskId: "A", isResolved: true, trialStartedAt: "2026-06-05T00:00:00.000Z", trialEndedAt: "2026-06-05T00:00:10.000Z" }), // 10s
      trial({ taskId: "B", isResolved: false, trialStartedAt: "2026-06-05T00:00:00.000Z", trialEndedAt: "2026-06-05T00:00:30.000Z" }) // 30s
    ];
    const r = summarizeReliabilityAndCost(trials)!;
    expect(r.wallClockSeconds).toEqual({ median: 20, p95: 30, total: 40, resolvedMedian: 10 });
  });

  it("falls back to agent timestamps and omits wall-clock entirely when none are present", () => {
    const withAgent = summarizeReliabilityAndCost([
      trial({ taskId: "A", agentStartedAt: "2026-06-05T00:00:00.000Z", agentEndedAt: "2026-06-05T00:00:05.000Z" })
    ])!;
    expect(withAgent.wallClockSeconds?.total).toBe(5);
    const noTimestamps = summarizeReliabilityAndCost([trial({ taskId: "A" })])!;
    expect(noTimestamps.wallClockSeconds).toBeUndefined();
  });

  it("derives per-task token medians (and resolved-only medians) when tokens are present", () => {
    const trials = [
      trial({ taskId: "A", isResolved: true, totalInputTokens: 100, totalOutputTokens: 10 }),
      trial({ taskId: "B", isResolved: false, totalInputTokens: 300, totalOutputTokens: 30 })
    ];
    const r = summarizeReliabilityAndCost(trials)!;
    expect(r.tokensPerTask).toEqual({
      inputMedian: 200,
      outputMedian: 20,
      resolvedInputMedian: 100,
      resolvedOutputMedian: 10
    });
  });

  it("omits the token block when no tokens are reported", () => {
    expect(summarizeReliabilityAndCost([trial({ taskId: "A" })])!.tokensPerTask).toBeUndefined();
  });

  it("computes a deterministic Wilson 95% CI that never escapes [0,1]", () => {
    const ci = wilsonScoreInterval(1, 2);
    expect(ci.method).toBe("wilson");
    expect(ci.low).toBeGreaterThanOrEqual(0);
    expect(ci.high).toBeLessThanOrEqual(1);
    expect(ci.low).toBeLessThan(0.5);
    expect(ci.high).toBeGreaterThan(0.5);
    // n=0 ⇒ degenerate [0,0]
    expect(wilsonScoreInterval(0, 0)).toEqual({ low: 0, high: 0, method: "wilson" });
    // determinism: same inputs, same output
    expect(wilsonScoreInterval(47, 86)).toEqual(wilsonScoreInterval(47, 86));
  });

  it("flags overlapping CIs so near-ties are not ranked as ordered", () => {
    expect(ci95Overlaps({ low: 0.4, high: 0.6 }, { low: 0.55, high: 0.7 })).toBe(true);
    expect(ci95Overlaps({ low: 0.4, high: 0.5 }, { low: 0.55, high: 0.7 })).toBe(false);
    const ci = wilsonScoreInterval(47, 86); // ~0.547
    expect(neighborOverlapAdvisory(ci, 0.55)).toContain("not statistically supported");
    expect(neighborOverlapAdvisory(ci, 0.99)).toBeUndefined();
  });
});
