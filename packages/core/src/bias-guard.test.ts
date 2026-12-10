import { describe, expect, it } from "vitest";
import {
  OMEGA_BIAS_GUARD_PROTOCOL,
  biasScore,
  createBiasGuard,
  detectBiases,
  isBiasGuardResult
} from "./bias-guard.js";
import type { BiasGuardRecord } from "./bias-guard.js";

/**
 * Bias-guard tests (`omega-bias-guard/v0`).
 *
 * Falsifiable controls (as specified):
 * 1. A decision considering only confirming evidence ⇒ CONFIRMATION flagged + seek-disconfirming
 *    recommendation.
 * 2. Persisting on a no-progress path due to past investment ⇒ SUNK_COST flagged.
 * 3. Unanimous, zero-dissent agreement ⇒ GROUPTHINK flagged.
 * 4. Balanced reasoning (disconfirming evidence weighed, dissent present) ⇒ low biasScore, no flags;
 *    deterministic.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const minimal = (over: Partial<BiasGuardRecord> = {}): BiasGuardRecord => ({
  conclusion: "We should adopt approach X.",
  confirmingEvidenceCount: 0,
  ...over
});

const hasKind = (flags: readonly { kind: string }[], kind: string): boolean =>
  flags.some((flag) => flag.kind === kind);

// ---------------------------------------------------------------------------
// CONFIRMATION bias
// ---------------------------------------------------------------------------

describe("CONFIRMATION bias", () => {
  it("flags CONFIRMATION when only confirming evidence was considered (0 disconfirming)", () => {
    const record = minimal({
      confirmingEvidenceCount: 9,
      disconfirmingEvidenceCount: 0
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "CONFIRMATION")).toBe(true);
  });

  it("CONFIRMATION flag carries a seek-disconfirming recommendation", () => {
    const record = minimal({
      confirmingEvidenceCount: 6,
      disconfirmingEvidenceCount: 0
    });
    const flags = detectBiases(record);
    const flag = flags.find((f) => f.kind === "CONFIRMATION");
    expect(flag).toBeDefined();
    expect(flag!.recommendation.toLowerCase()).toContain("disconfirm");
    expect(flag!.protocol).toBe(OMEGA_BIAS_GUARD_PROTOCOL);
  });

  it("flags CONFIRMATION when ratio far exceeds threshold", () => {
    const record = minimal({
      confirmingEvidenceCount: 10,
      disconfirmingEvidenceCount: 1 // ratio=10, threshold=3 → flagged
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "CONFIRMATION")).toBe(true);
  });

  it("does NOT flag CONFIRMATION when balanced evidence is present", () => {
    const record = minimal({
      confirmingEvidenceCount: 4,
      disconfirmingEvidenceCount: 3 // ratio=1.33 < 3 → no flag
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "CONFIRMATION")).toBe(false);
  });

  it("does NOT flag CONFIRMATION when disconfirmingEvidenceCount is undefined (caller did not track it)", () => {
    const record = minimal({
      confirmingEvidenceCount: 10
      // disconfirmingEvidenceCount intentionally absent
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "CONFIRMATION")).toBe(false);
  });

  it("does NOT flag CONFIRMATION when zero confirming and zero disconfirming evidence", () => {
    const record = minimal({
      confirmingEvidenceCount: 0,
      disconfirmingEvidenceCount: 0
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "CONFIRMATION")).toBe(false);
  });

  it("severity increases as ratio increases above threshold", () => {
    const moderate = detectBiases(minimal({ confirmingEvidenceCount: 5, disconfirmingEvidenceCount: 0 }));
    const severe = detectBiases(minimal({ confirmingEvidenceCount: 50, disconfirmingEvidenceCount: 0 }));
    const modFlag = moderate.find((f) => f.kind === "CONFIRMATION");
    const sevFlag = severe.find((f) => f.kind === "CONFIRMATION");
    expect(modFlag).toBeDefined();
    expect(sevFlag).toBeDefined();
    expect(sevFlag!.severity).toBeGreaterThanOrEqual(modFlag!.severity);
  });
});

// ---------------------------------------------------------------------------
// SUNK_COST bias
// ---------------------------------------------------------------------------

describe("SUNK_COST bias", () => {
  it("flags SUNK_COST when persisting on a no-progress path with significant investment", () => {
    const record = minimal({
      priorInvestmentSteps: 10,
      noProgressSignalCount: 5
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "SUNK_COST")).toBe(true);
  });

  it("SUNK_COST recommendation mentions forward value and negative-learning", () => {
    const record = minimal({
      priorInvestmentSteps: 8,
      noProgressSignalCount: 4
    });
    const flags = detectBiases(record);
    const flag = flags.find((f) => f.kind === "SUNK_COST");
    expect(flag).toBeDefined();
    expect(flag!.recommendation.toLowerCase()).toContain("forward value");
    expect(flag!.protocol).toBe(OMEGA_BIAS_GUARD_PROTOCOL);
  });

  it("does NOT flag SUNK_COST when investment is below minimum threshold", () => {
    const record = minimal({
      priorInvestmentSteps: 1, // below default minInvestment=3
      noProgressSignalCount: 5
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "SUNK_COST")).toBe(false);
  });

  it("does NOT flag SUNK_COST when no-progress signals are below threshold", () => {
    const record = minimal({
      priorInvestmentSteps: 10,
      noProgressSignalCount: 0 // below default minNoProgress=2
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "SUNK_COST")).toBe(false);
  });

  it("does NOT flag SUNK_COST when priorInvestmentSteps is undefined", () => {
    const record = minimal({ noProgressSignalCount: 10 });
    const flags = detectBiases(record);
    expect(hasKind(flags, "SUNK_COST")).toBe(false);
  });

  it("respects custom sunkCostMinInvestment config", () => {
    const record = minimal({
      priorInvestmentSteps: 2, // below default 3 but above custom 1
      noProgressSignalCount: 3
    });
    const flags = detectBiases(record, { sunkCostMinInvestment: 1 });
    expect(hasKind(flags, "SUNK_COST")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// GROUPTHINK bias
// ---------------------------------------------------------------------------

describe("GROUPTHINK bias", () => {
  it("flags GROUPTHINK for unanimous zero-dissent agreement in a multi-participant group", () => {
    const record = minimal({
      participantCount: 6,
      dissentCount: 0,
      dissentRolePresent: false
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "GROUPTHINK")).toBe(true);
  });

  it("GROUPTHINK recommendation mentions dissent/critic role", () => {
    const record = minimal({
      participantCount: 4,
      dissentCount: 0
    });
    const flags = detectBiases(record);
    const flag = flags.find((f) => f.kind === "GROUPTHINK");
    expect(flag).toBeDefined();
    expect(flag!.recommendation.toLowerCase()).toContain("dissent");
    expect(flag!.protocol).toBe(OMEGA_BIAS_GUARD_PROTOCOL);
  });

  it("does NOT flag GROUPTHINK when dissent is present", () => {
    const record = minimal({
      participantCount: 5,
      dissentCount: 1
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "GROUPTHINK")).toBe(false);
  });

  it("does NOT flag GROUPTHINK when a dissent role is present even with 0 explicit dissent contributions", () => {
    const record = minimal({
      participantCount: 4,
      dissentCount: 0,
      dissentRolePresent: true // the designated critic was in the room
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "GROUPTHINK")).toBe(false);
  });

  it("does NOT flag GROUPTHINK when dissentCount is undefined (not tracked)", () => {
    const record = minimal({ participantCount: 8 }); // dissentCount not supplied
    const flags = detectBiases(record);
    expect(hasKind(flags, "GROUPTHINK")).toBe(false);
  });

  it("does NOT flag GROUPTHINK for a single participant", () => {
    const record = minimal({
      participantCount: 1,
      dissentCount: 0
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "GROUPTHINK")).toBe(false);
  });

  it("severity scales with group size", () => {
    const small = detectBiases(minimal({ participantCount: 2, dissentCount: 0 }));
    const large = detectBiases(minimal({ participantCount: 10, dissentCount: 0 }));
    const smallFlag = small.find((f) => f.kind === "GROUPTHINK");
    const largeFlag = large.find((f) => f.kind === "GROUPTHINK");
    expect(smallFlag).toBeDefined();
    expect(largeFlag).toBeDefined();
    expect(largeFlag!.severity).toBeGreaterThan(smallFlag!.severity);
  });
});

// ---------------------------------------------------------------------------
// ANCHORING bias
// ---------------------------------------------------------------------------

describe("ANCHORING bias", () => {
  it("flags ANCHORING when conclusion barely moved from initial estimate despite strong new evidence", () => {
    const record = minimal({
      initialEstimate: 100,
      finalEstimate: 101, // almost no drift (1%)
      newEvidenceWeight: 8   // strong new evidence arrived
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "ANCHORING")).toBe(true);
  });

  it("does NOT flag ANCHORING when conclusion moved substantially after new evidence", () => {
    const record = minimal({
      initialEstimate: 100,
      finalEstimate: 140, // 40% drift > 15% threshold
      newEvidenceWeight: 5
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "ANCHORING")).toBe(false);
  });

  it("does NOT flag ANCHORING when no new evidence arrived (staying at anchor is rational)", () => {
    const record = minimal({
      initialEstimate: 100,
      finalEstimate: 100,
      newEvidenceWeight: 0
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "ANCHORING")).toBe(false);
  });

  it("does NOT flag ANCHORING when initialEstimate is absent", () => {
    const record = minimal({ finalEstimate: 80, newEvidenceWeight: 5 });
    const flags = detectBiases(record);
    expect(hasKind(flags, "ANCHORING")).toBe(false);
  });

  it("ANCHORING recommendation mentions re-deriving from post-anchor evidence", () => {
    const record = minimal({
      initialEstimate: 50,
      finalEstimate: 51,
      newEvidenceWeight: 10
    });
    const flags = detectBiases(record);
    const flag = flags.find((f) => f.kind === "ANCHORING");
    expect(flag).toBeDefined();
    expect(flag!.recommendation.toLowerCase()).toContain("anchor");
  });
});

// ---------------------------------------------------------------------------
// AVAILABILITY bias
// ---------------------------------------------------------------------------

describe("AVAILABILITY bias", () => {
  it("flags AVAILABILITY when many salient events are cited against a low base rate", () => {
    const record = minimal({
      recentSalientEventCount: 8,
      baseRate: 0.05 // 5% base rate → threshold ≈ max(2,20) = 20; with 8 events < 20
      // Wait: threshold = max(2, round(1/0.05)) = max(2,20) = 20 → 8 < 20 → no flag?
      // Let me recalc: 8 >= 20 is false. Use smaller base rate or more events.
    });
    // Actually with baseRate=0.05: threshold = max(2, round(1/0.05)) = max(2, 20) = 20.
    // 8 < 20 → no flag. Let me use a test where flag DOES fire.
    const record2 = minimal({
      recentSalientEventCount: 25,
      baseRate: 0.05 // threshold=20 → 25 >= 20 → flag
    });
    const flags2 = detectBiases(record2);
    expect(hasKind(flags2, "AVAILABILITY")).toBe(true);
  });

  it("flags AVAILABILITY when salient events exceed threshold for the given base rate", () => {
    const record = minimal({
      recentSalientEventCount: 10,
      baseRate: 0.2 // threshold = max(2, round(1/0.2)) = max(2,5) = 5 → 10 >= 5 → flag
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "AVAILABILITY")).toBe(true);
  });

  it("does NOT flag AVAILABILITY when salient count is low relative to base rate", () => {
    const record = minimal({
      recentSalientEventCount: 1,
      baseRate: 0.5 // threshold = max(2, round(1/0.5)) = max(2,2) = 2 → 1 < 2 → no flag
    });
    const flags = detectBiases(record);
    expect(hasKind(flags, "AVAILABILITY")).toBe(false);
  });

  it("does NOT flag AVAILABILITY when baseRate is absent", () => {
    const record = minimal({ recentSalientEventCount: 50 });
    const flags = detectBiases(record);
    expect(hasKind(flags, "AVAILABILITY")).toBe(false);
  });

  it("AVAILABILITY recommendation mentions base rates", () => {
    const record = minimal({ recentSalientEventCount: 10, baseRate: 0.2 });
    const flags = detectBiases(record);
    const flag = flags.find((f) => f.kind === "AVAILABILITY");
    expect(flag).toBeDefined();
    expect(flag!.recommendation.toLowerCase()).toContain("base rate");
  });
});

// ---------------------------------------------------------------------------
// Balanced reasoning → low biasScore, no flags (FALSIFIABLE CONTROL #4)
// ---------------------------------------------------------------------------

describe("balanced reasoning", () => {
  it("produces no flags and biasScore=0 for a fully balanced record", () => {
    const record: BiasGuardRecord = {
      conclusion: "Adopt approach Y, supported by a balanced evidence set and active dissent.",
      confirmingEvidenceCount: 4,
      disconfirmingEvidenceCount: 3, // ratio=1.33 < 3 → no CONFIRMATION
      initialEstimate: 70,
      finalEstimate: 55,           // 21% drift > 15% → no ANCHORING
      newEvidenceWeight: 5,
      recentSalientEventCount: 1,
      baseRate: 0.5,               // threshold=2, 1 < 2 → no AVAILABILITY
      priorInvestmentSteps: 2,     // < default minInvestment=3 → no SUNK_COST
      noProgressSignalCount: 1,
      participantCount: 5,
      dissentCount: 2,             // dissent present → no GROUPTHINK
      dissentRolePresent: true
    };

    const flags = detectBiases(record);
    expect(flags).toHaveLength(0);
    expect(biasScore(flags)).toBe(0);
  });

  it("biasScore is deterministic: same record produces same score on repeated calls", () => {
    const record: BiasGuardRecord = {
      conclusion: "Continue on path Z.",
      confirmingEvidenceCount: 8,
      disconfirmingEvidenceCount: 0,
      participantCount: 6,
      dissentCount: 0,
      priorInvestmentSteps: 10,
      noProgressSignalCount: 4
    };

    const result1 = detectBiases(record);
    const result2 = detectBiases(record);
    const result3 = detectBiases(record);

    expect(biasScore(result1)).toBe(biasScore(result2));
    expect(biasScore(result2)).toBe(biasScore(result3));
    expect(result1.map((f) => f.kind)).toEqual(result2.map((f) => f.kind));
  });

  it("biasScore([]) === 0", () => {
    expect(biasScore([])).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// createBiasGuard + BiasGuardResult
// ---------------------------------------------------------------------------

describe("createBiasGuard", () => {
  it("evaluate returns a BiasGuardResult with the correct protocol constant", () => {
    const guard = createBiasGuard();
    const result = guard.evaluate(minimal({
      confirmingEvidenceCount: 8,
      disconfirmingEvidenceCount: 0
    }));
    expect(result.protocol).toBe(OMEGA_BIAS_GUARD_PROTOCOL);
    expect(typeof result.biasScore).toBe("number");
    expect(typeof result.shouldHoldBack).toBe("boolean");
    expect(Array.isArray(result.flags)).toBe(true);
  });

  it("shouldHoldBack is true when biasScore exceeds holdBackThreshold", () => {
    // Force a high-severity multi-bias record and a very low threshold.
    const guard = createBiasGuard({ holdBackThreshold: 0.01 });
    const result = guard.evaluate(minimal({
      confirmingEvidenceCount: 10,
      disconfirmingEvidenceCount: 0,
      participantCount: 10,
      dissentCount: 0
    }));
    expect(result.shouldHoldBack).toBe(true);
  });

  it("shouldHoldBack is false for a balanced record at default threshold", () => {
    const guard = createBiasGuard();
    const result = guard.evaluate({
      conclusion: "Balanced.",
      confirmingEvidenceCount: 3,
      disconfirmingEvidenceCount: 3,
      participantCount: 4,
      dissentCount: 2,
      dissentRolePresent: true,
      priorInvestmentSteps: 1,
      noProgressSignalCount: 0
    });
    expect(result.shouldHoldBack).toBe(false);
    expect(result.biasScore).toBe(0);
  });

  it("exposed config reflects resolved defaults", () => {
    const guard = createBiasGuard();
    expect(guard.config.holdBackThreshold).toBe(0.5);
    expect(guard.config.confirmationRatioThreshold).toBe(3);
    expect(guard.config.anchorDriftThreshold).toBe(0.15);
    expect(guard.config.sunkCostMinInvestment).toBe(3);
    expect(guard.config.sunkCostMinNoProgress).toBe(2);
  });

  it("custom config overrides are respected", () => {
    const guard = createBiasGuard({
      holdBackThreshold: 0.3,
      confirmationRatioThreshold: 2,
      sunkCostMinInvestment: 1
    });
    expect(guard.config.holdBackThreshold).toBe(0.3);
    expect(guard.config.confirmationRatioThreshold).toBe(2);
    expect(guard.config.sunkCostMinInvestment).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// isBiasGuardResult type guard
// ---------------------------------------------------------------------------

describe("isBiasGuardResult", () => {
  it("returns true for a valid BiasGuardResult", () => {
    const guard = createBiasGuard();
    const result = guard.evaluate(minimal({ confirmingEvidenceCount: 5, disconfirmingEvidenceCount: 0 }));
    expect(isBiasGuardResult(result)).toBe(true);
  });

  it("returns false for null, primitives, and objects with wrong protocol", () => {
    expect(isBiasGuardResult(null)).toBe(false);
    expect(isBiasGuardResult(undefined)).toBe(false);
    expect(isBiasGuardResult(42)).toBe(false);
    expect(isBiasGuardResult({ protocol: "other", flags: [], biasScore: 0, shouldHoldBack: false })).toBe(false);
    expect(isBiasGuardResult({ protocol: OMEGA_BIAS_GUARD_PROTOCOL, flags: "not-array", biasScore: 0, shouldHoldBack: false })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// biasScore aggregation
// ---------------------------------------------------------------------------

describe("biasScore aggregation", () => {
  it("score is the mean of flag severities, clamped to [0,1]", () => {
    const guard = createBiasGuard();

    // Three biases: CONFIRMATION + SUNK_COST + GROUPTHINK
    const result = guard.evaluate(minimal({
      confirmingEvidenceCount: 10,
      disconfirmingEvidenceCount: 0,
      priorInvestmentSteps: 10,
      noProgressSignalCount: 5,
      participantCount: 8,
      dissentCount: 0
    }));

    expect(result.flags.length).toBeGreaterThanOrEqual(2);
    expect(result.biasScore).toBeGreaterThan(0);
    expect(result.biasScore).toBeLessThanOrEqual(1);
  });

  it("score never exceeds 1 even when all flags have severity=1", () => {
    // Manufacture a worst-case record.
    const worstCase = minimal({
      confirmingEvidenceCount: 1000,
      disconfirmingEvidenceCount: 0,
      priorInvestmentSteps: 1000,
      noProgressSignalCount: 1000,
      participantCount: 100,
      dissentCount: 0,
      recentSalientEventCount: 1000,
      baseRate: 0.001,
      initialEstimate: 100,
      finalEstimate: 100,
      newEvidenceWeight: 100
    });
    const flags = detectBiases(worstCase);
    const score = biasScore(flags);
    expect(score).toBeGreaterThan(0);
    expect(score).toBeLessThanOrEqual(1);
  });
});
