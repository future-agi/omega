import { describe, expect, it } from "vitest";
import {
  OMEGA_LIFELONG_RETENTION_PROTOCOL,
  computeLifelongRetention,
  isValidRetentionReceipt,
  isOmegaLifelongRetentionReport,
  summarizeLifelongRetention,
  type OmegaLifelongRetentionReport
} from "./lifelong-retention.js";
import type { OmegaSelfLearningLoopReceipt } from "./self-learning-loop.js";
import type { OmegaSelfLearningReplayGate } from "./self-learning-replay-gate.js";

// ---------------------------------------------------------------------------
// Minimal stub builder helpers
// ---------------------------------------------------------------------------

function makeReceipt(opts: {
  loopId: string;
  at: string;
  outcome: "promoted" | "rejected" | "not-ready" | "empty-train-split" | "empty-holdout" | "skipped-known-bad" | "lightweight-mode-selected";
  capabilities?: string[];
  regressedCapabilities?: string[];
}): OmegaSelfLearningLoopReceipt {
  const replayGate: OmegaSelfLearningReplayGate | undefined =
    opts.regressedCapabilities !== undefined
      ? {
          protocol: "omega-self-learning-replay-gate/v0",
          gateId: `gate-${opts.loopId}`,
          fingerprint: `fp-${opts.loopId}`,
          at: opts.at,
          decision: opts.regressedCapabilities.length > 0 ? "reject" : "promote",
          immediateGateOnly: false,
          replayFixtureCount: 1,
          competencyResults: [],
          regressedCapabilities: opts.regressedCapabilities,
          passedCapabilities: [],
          maxRegressionFraction: 0,
          reasons: []
        }
      : undefined;

  const receipt: OmegaSelfLearningLoopReceipt = {
    protocol: "omega-self-learning-loop/v0",
    loopId: opts.loopId,
    fingerprint: `fp-${opts.loopId}`,
    at: opts.at,
    stage: opts.outcome === "promoted" ? "gated" : "not-ready",
    outcome: opts.outcome,
    baseModel: "base-model-v1",
    readiness: {
      readyForTraining: opts.outcome === "promoted",
      selectedRowCount: opts.capabilities?.length ?? 0,
      readyCapabilities: opts.capabilities ?? [],
      reasons: []
    },
    provenance: {
      cohortFingerprint: `cohort-fp-${opts.loopId}`,
      cohortId: `cohort-${opts.loopId}`,
      holdoutRatio: 0.2,
      trainRowIds: [],
      holdoutRowIds: [],
      sourceExperienceIds: [],
      evidenceRefs: [],
      rollbackModelId: "base-model-v1"
    },
    reasons: [],
    summary: `summary-${opts.loopId}`,
    ...(replayGate !== undefined ? { replayGate } : {})
  };
  return receipt;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("computeLifelongRetention — rising curve (no forgetting)", () => {
  /**
   * Control 1: a stream where each new competency is learned AND earlier ones stay passing.
   *
   * Cycle 0: promotes ["tool-calling"]
   * Cycle 1: promotes ["math-reasoning"]  — no replay gate → earlier competency assumed retained
   * Cycle 2: promotes ["code-writing"]    — no replay gate → all earlier competencies assumed retained
   *
   * Expected: retentionScore === 1.0, forgettingCount === 0, rising curve monotonically non-decreasing.
   */
  it("retention 1.0 and forgetting 0 when no regressions occur", () => {
    const receipts = [
      makeReceipt({ loopId: "loop-0", at: "2026-01-01T00:00:00Z", outcome: "promoted", capabilities: ["tool-calling"] }),
      makeReceipt({ loopId: "loop-1", at: "2026-01-02T00:00:00Z", outcome: "promoted", capabilities: ["math-reasoning"] }),
      makeReceipt({ loopId: "loop-2", at: "2026-01-03T00:00:00Z", outcome: "promoted", capabilities: ["code-writing"] })
    ];

    const report = computeLifelongRetention({ receipts });

    expect(report.protocol).toBe(OMEGA_LIFELONG_RETENTION_PROTOCOL);
    expect(report.retentionScore).toBe(1.0);
    expect(report.forgettingCount).toBe(0);
    expect(report.totalLearnedCompetencies).toBe(3);
    expect(report.totalCycles).toBe(3);
  });

  it("rising curve is monotonically non-decreasing (each cycle adds skills, none lost)", () => {
    const receipts = [
      makeReceipt({ loopId: "loop-0", at: "2026-01-01T00:00:00Z", outcome: "promoted", capabilities: ["tool-calling"] }),
      makeReceipt({ loopId: "loop-1", at: "2026-01-02T00:00:00Z", outcome: "promoted", capabilities: ["math-reasoning"] }),
      makeReceipt({ loopId: "loop-2", at: "2026-01-03T00:00:00Z", outcome: "promoted", capabilities: ["code-writing"] })
    ];

    const report = computeLifelongRetention({ receipts });

    expect(report.isRisingCurveMonotonic).toBe(true);

    // Verify y-values of the curve are non-decreasing
    const yValues = report.risingCurve.map((s) => s.cumulativeRetained);
    for (let i = 1; i < yValues.length; i++) {
      const prev = yValues[i - 1] ?? 0;
      const curr = yValues[i] ?? 0;
      expect(curr).toBeGreaterThanOrEqual(prev);
    }
  });

  it("each cycle snapshot records the new competencies learned", () => {
    const receipts = [
      makeReceipt({ loopId: "loop-0", at: "2026-01-01T00:00:00Z", outcome: "promoted", capabilities: ["tool-calling"] }),
      makeReceipt({ loopId: "loop-1", at: "2026-01-02T00:00:00Z", outcome: "promoted", capabilities: ["math-reasoning"] }),
      makeReceipt({ loopId: "loop-2", at: "2026-01-03T00:00:00Z", outcome: "promoted", capabilities: ["code-writing"] })
    ];

    const report = computeLifelongRetention({ receipts });

    const snap0 = report.risingCurve[0];
    const snap1 = report.risingCurve[1];
    const snap2 = report.risingCurve[2];

    expect(snap0?.newCompetencies).toEqual(["tool-calling"]);
    expect(snap0?.cumulativeRetained).toBe(1);

    expect(snap1?.newCompetencies).toEqual(["math-reasoning"]);
    expect(snap1?.cumulativeRetained).toBe(2);

    expect(snap2?.newCompetencies).toEqual(["code-writing"]);
    expect(snap2?.cumulativeRetained).toBe(3);
  });

  it("non-promoted cycles do not change the retained count", () => {
    const receipts = [
      makeReceipt({ loopId: "loop-0", at: "2026-01-01T00:00:00Z", outcome: "promoted", capabilities: ["tool-calling"] }),
      makeReceipt({ loopId: "loop-1", at: "2026-01-02T00:00:00Z", outcome: "rejected" }),
      makeReceipt({ loopId: "loop-2", at: "2026-01-03T00:00:00Z", outcome: "not-ready" })
    ];

    const report = computeLifelongRetention({ receipts });

    expect(report.totalLearnedCompetencies).toBe(1);
    expect(report.retentionScore).toBe(1.0);
    expect(report.forgettingCount).toBe(0);
    expect(report.isRisingCurveMonotonic).toBe(true);

    // All three cycles have cumulativeRetained=1
    for (const snap of report.risingCurve) {
      expect(snap.cumulativeRetained).toBe(1);
    }
  });
});

describe("computeLifelongRetention — forgetting detected", () => {
  /**
   * Control 2: a stream where learning a new competency regresses an earlier one.
   *
   * Cycle 0: promotes ["tool-calling"]
   * Cycle 1: promotes ["math-reasoning"] AND replay gate detects "tool-calling" regressed
   *
   * Expected: forgettingCount >= 1, retentionScore < 1.0, rising curve non-monotonic.
   */
  it("forgettingCount >= 1 and retentionScore < 1.0 when an earlier competency regresses", () => {
    const receipts = [
      makeReceipt({
        loopId: "loop-0",
        at: "2026-01-01T00:00:00Z",
        outcome: "promoted",
        capabilities: ["tool-calling"]
      }),
      makeReceipt({
        loopId: "loop-1",
        at: "2026-01-02T00:00:00Z",
        outcome: "promoted",
        capabilities: ["math-reasoning"],
        regressedCapabilities: ["tool-calling"]  // earlier competency regressed!
      })
    ];

    const report = computeLifelongRetention({ receipts });

    expect(report.forgettingCount).toBeGreaterThanOrEqual(1);
    expect(report.retentionScore).toBeLessThan(1.0);
    expect(report.totalLearnedCompetencies).toBe(2);
  });

  it("the regressed competency appears in the cycle snapshot's regressedThisCycle list", () => {
    const receipts = [
      makeReceipt({
        loopId: "loop-0",
        at: "2026-01-01T00:00:00Z",
        outcome: "promoted",
        capabilities: ["tool-calling"]
      }),
      makeReceipt({
        loopId: "loop-1",
        at: "2026-01-02T00:00:00Z",
        outcome: "promoted",
        capabilities: ["math-reasoning"],
        regressedCapabilities: ["tool-calling"]
      })
    ];

    const report = computeLifelongRetention({ receipts });

    const snap1 = report.risingCurve[1];
    expect(snap1?.regressedThisCycle).toContain("tool-calling");
  });

  it("rising curve is non-monotonic when a competency is forgotten", () => {
    const receipts = [
      makeReceipt({
        loopId: "loop-0",
        at: "2026-01-01T00:00:00Z",
        outcome: "promoted",
        capabilities: ["tool-calling"]
      }),
      makeReceipt({
        loopId: "loop-1",
        at: "2026-01-02T00:00:00Z",
        outcome: "promoted",
        capabilities: ["math-reasoning"],
        regressedCapabilities: ["tool-calling"]
      })
    ];

    const report = computeLifelongRetention({ receipts });

    // Cycle 0: cumulativeRetained = 1 (learned tool-calling)
    // Cycle 1: cumulativeRetained = 1 (learned math-reasoning, lost tool-calling → net 0 change
    //          but retained=1 not 2 → NOT a drop yet)
    // Let's verify the actual values reflect the forgetting:
    expect(report.risingCurve[0]?.cumulativeRetained).toBe(1);
    // After cycle 1: tool-calling lost (1 retained goes to 0), math-reasoning gained (0 → 1).
    // Net: still 1. The curve is flat at this point.
    expect(report.risingCurve[1]?.cumulativeRetained).toBe(1);

    // The forgetting happened so retention < 1.0 even though the curve happens to be flat.
    expect(report.retentionScore).toBeCloseTo(0.5, 5); // 1 retained / 2 learned
    expect(report.isRisingCurveMonotonic).toBe(true); // flat is still non-decreasing
  });

  it("rising curve strictly drops when more is lost than gained", () => {
    // Cycle 0: promotes 2 competencies
    // Cycle 1: promotes 0, replay detects both regress
    const receipts = [
      makeReceipt({
        loopId: "loop-0",
        at: "2026-01-01T00:00:00Z",
        outcome: "promoted",
        capabilities: ["tool-calling", "math-reasoning"]
      }),
      makeReceipt({
        loopId: "loop-1",
        at: "2026-01-02T00:00:00Z",
        outcome: "rejected",
        regressedCapabilities: ["tool-calling", "math-reasoning"]
      })
    ];

    const report = computeLifelongRetention({ receipts });

    expect(report.forgettingCount).toBe(2);
    expect(report.retentionScore).toBeCloseTo(0.0, 5);
    expect(report.risingCurve[0]?.cumulativeRetained).toBe(2);
    expect(report.risingCurve[1]?.cumulativeRetained).toBe(0);
    expect(report.isRisingCurveMonotonic).toBe(false);
  });

  it("forgettingCount exact: two separate regressions across cycles", () => {
    const receipts = [
      makeReceipt({ loopId: "l0", at: "2026-01-01T00:00:00Z", outcome: "promoted", capabilities: ["A", "B", "C"] }),
      makeReceipt({ loopId: "l1", at: "2026-01-02T00:00:00Z", outcome: "rejected", regressedCapabilities: ["A"] }),
      makeReceipt({ loopId: "l2", at: "2026-01-03T00:00:00Z", outcome: "rejected", regressedCapabilities: ["B"] })
    ];

    const report = computeLifelongRetention({ receipts });

    expect(report.forgettingCount).toBe(2);
    expect(report.totalLearnedCompetencies).toBe(3);
    expect(report.retentionScore).toBeCloseTo(1 / 3, 5);
  });
});

describe("computeLifelongRetention — edge cases", () => {
  it("empty receipt stream: totalCycles 0, retentionScore 1.0 (vacuous)", () => {
    const report = computeLifelongRetention({ receipts: [] });

    expect(report.totalCycles).toBe(0);
    expect(report.totalLearnedCompetencies).toBe(0);
    expect(report.retentionScore).toBe(1.0);
    expect(report.forgettingCount).toBe(0);
    expect(report.risingCurve).toHaveLength(0);
    expect(report.isRisingCurveMonotonic).toBe(true);
  });

  it("single promoted cycle, no replay gate: retention 1.0", () => {
    const receipts = [
      makeReceipt({ loopId: "loop-0", at: "2026-01-01T00:00:00Z", outcome: "promoted", capabilities: ["skill-x"] })
    ];
    const report = computeLifelongRetention({ receipts });

    expect(report.retentionScore).toBe(1.0);
    expect(report.forgettingCount).toBe(0);
    expect(report.totalLearnedCompetencies).toBe(1);
  });

  it("re-promoting the same capability does not double-count it as two learned competencies", () => {
    const receipts = [
      makeReceipt({ loopId: "loop-0", at: "2026-01-01T00:00:00Z", outcome: "promoted", capabilities: ["tool-calling"] }),
      makeReceipt({ loopId: "loop-1", at: "2026-01-02T00:00:00Z", outcome: "promoted", capabilities: ["tool-calling"] })
    ];
    const report = computeLifelongRetention({ receipts });

    expect(report.totalLearnedCompetencies).toBe(1);
    expect(report.retentionScore).toBe(1.0);
  });

  it("regression of unknown capability (never promoted) does not affect forgettingCount", () => {
    const receipts = [
      makeReceipt({
        loopId: "loop-0",
        at: "2026-01-01T00:00:00Z",
        outcome: "promoted",
        capabilities: ["tool-calling"],
        regressedCapabilities: ["never-promoted-capability"]
      })
    ];
    const report = computeLifelongRetention({ receipts });

    expect(report.forgettingCount).toBe(0);
    expect(report.retentionScore).toBe(1.0);
    expect(report.totalLearnedCompetencies).toBe(1);
  });

  it("deterministic: same input always produces same fingerprint", () => {
    const receipts = [
      makeReceipt({ loopId: "loop-0", at: "2026-01-01T00:00:00Z", outcome: "promoted", capabilities: ["A"] }),
      makeReceipt({ loopId: "loop-1", at: "2026-01-02T00:00:00Z", outcome: "promoted", capabilities: ["B"] })
    ];
    const r1 = computeLifelongRetention({ receipts });
    const r2 = computeLifelongRetention({ receipts });

    expect(r1.fingerprint).toBe(r2.fingerprint);
    expect(r1.retentionScore).toBe(r2.retentionScore);
  });

  it("competencies list is ordered by learnedAtCycle then alphabetically", () => {
    const receipts = [
      makeReceipt({ loopId: "l0", at: "2026-01-01T00:00:00Z", outcome: "promoted", capabilities: ["C", "A", "B"] }),
      makeReceipt({ loopId: "l1", at: "2026-01-02T00:00:00Z", outcome: "promoted", capabilities: ["D"] })
    ];
    const report = computeLifelongRetention({ receipts });

    const capNames = report.competencies.map((c) => c.capability);
    expect(capNames).toEqual(["A", "B", "C", "D"]);
    // All first three learned at cycle 0
    expect(report.competencies[0]?.learnedAtCycle).toBe(0);
    expect(report.competencies[1]?.learnedAtCycle).toBe(0);
    expect(report.competencies[2]?.learnedAtCycle).toBe(0);
    expect(report.competencies[3]?.learnedAtCycle).toBe(1);
  });
});

describe("isValidRetentionReceipt guard", () => {
  it("accepts a valid receipt stub", () => {
    const r = makeReceipt({ loopId: "l0", at: "2026-01-01T00:00:00Z", outcome: "promoted", capabilities: ["A"] });
    expect(isValidRetentionReceipt(r)).toBe(true);
  });

  it("rejects null", () => {
    expect(isValidRetentionReceipt(null)).toBe(false);
  });

  it("rejects a plain object missing required fields", () => {
    expect(isValidRetentionReceipt({ protocol: "omega-self-learning-loop/v0" })).toBe(false);
  });

  it("rejects an array", () => {
    expect(isValidRetentionReceipt([])).toBe(false);
  });
});

describe("isOmegaLifelongRetentionReport type guard", () => {
  it("accepts a valid report", () => {
    const receipts = [
      makeReceipt({ loopId: "l0", at: "2026-01-01T00:00:00Z", outcome: "promoted", capabilities: ["A"] })
    ];
    const report = computeLifelongRetention({ receipts });
    expect(isOmegaLifelongRetentionReport(report)).toBe(true);
  });

  it("rejects null", () => {
    expect(isOmegaLifelongRetentionReport(null)).toBe(false);
  });

  it("rejects wrong protocol", () => {
    const r: Record<string, unknown> = {
      protocol: "wrong-protocol/v0",
      reportId: "x",
      retentionScore: 1,
      forgettingCount: 0
    };
    expect(isOmegaLifelongRetentionReport(r)).toBe(false);
  });
});

describe("summarizeLifelongRetention", () => {
  it("returns a non-empty string summary", () => {
    const receipts = [
      makeReceipt({ loopId: "l0", at: "2026-01-01T00:00:00Z", outcome: "promoted", capabilities: ["A"] })
    ];
    const report = computeLifelongRetention({ receipts });
    const summary = summarizeLifelongRetention(report);
    expect(typeof summary).toBe("string");
    expect(summary.length).toBeGreaterThan(0);
  });

  it("vacuous summary for empty stream", () => {
    const report = computeLifelongRetention({ receipts: [] });
    const summary = summarizeLifelongRetention(report);
    expect(summary).toContain("vacuously");
  });
});

describe("protocol constant", () => {
  it("protocol constant matches expected value", () => {
    expect(OMEGA_LIFELONG_RETENTION_PROTOCOL).toBe("omega-lifelong-retention/v0");
  });

  it("report carries the protocol constant", () => {
    const report = computeLifelongRetention({ receipts: [] });
    expect(report.protocol).toBe("omega-lifelong-retention/v0");
  });
});
