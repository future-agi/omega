import { describe, expect, it } from "vitest";
import {
  OMEGA_CONTEXT_MANAGER_PROTOCOL,
  decideContextAction,
  computeFeelingOfKnowing,
  type ContextAction,
  type ContextDecision,
  type MonitorState,
  type MonitorThresholds,
  type FokSignals
} from "./context-manager-monitor.js";
import type { OmegaContextRotSignal } from "./types.js";

/**
 * Metacognitive context monitor — `omega-context-manager/v0`.
 *
 * Falsifiable proof suite:
 *   - Budget over the compact fraction → "compact" (and NOT when under it)
 *   - Episodic pressure over threshold → "consolidate"
 *   - Same tool repeated >= stuckRepeatCount → "freshStart" when freshStartsUsed < max;
 *                                             → "escalate"   when freshStartsUsed >= max
 *   - Stall (turnsSinceCoreProgress >= stallTurns) → "freshStart"
 *   - Healthy state (low tokens, progressing, no repeats) → "continue"
 *   - Ordered-ladder precedence: budget-compact fires BEFORE stuck-freshStart when both hold
 *   - Determinism: same inputs → toEqual decision
 *   - Severe rot signal triggers freshStart / escalate (with cap)
 *   - computeFeelingOfKnowing: low model confidence + zero recallCoverage → low fok
 *   - computeFeelingOfKnowing: high confidence + good coverage → high fok
 *   - Rule 5 (FOK): low fok + empty recallCoverage → "escalate"
 *   - Rule 5 (FOK): low fok + covered-but-unused → "freshStart"
 *   - Rule 5 (FOK): high fok → does NOT fire
 *   - Rule 1 still fires BEFORE Rule 5 (ladder precedence preserved)
 *   - Default-OFF: absent recallCoverage or absent lowConfidence → Rule 5 never fires
 */
describe("context-manager-monitor (omega-context-manager/v0)", () => {
  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  const DEFAULT_THRESHOLDS: MonitorThresholds = {
    compactAtTokenFraction: 0.7,
    consolidateAtEpisodicPressure: 10,
    stuckRepeatCount: 3,
    stallTurns: 5,
    maxFreshStarts: 3,
    escalateRotSeverity: "halt_needs_review"
    // lowConfidence intentionally absent → Rule 5 does NOT fire (default-OFF)
  };

  /** A healthy state: well under budget, progressing, no repeats, no rot. */
  const HEALTHY_STATE: MonitorState = {
    estTokens: 10_000,
    windowMax: 200_000,
    rotSignals: [],
    repeatedToolKey: undefined,
    repeatCount: 0,
    turnsSinceCoreProgress: 0,
    freshStartsUsed: 0,
    episodicPressure: 0
    // recallCoverage intentionally absent → Rule 5 does NOT fire (default-OFF)
    // dualProcessAgreement intentionally absent
  };

  const rotSignal = (disposition: OmegaContextRotSignal["disposition"] = "halt_needs_review"): OmegaContextRotSignal => ({
    protocol: "omega-context-rot-signal/v0",
    kind: "empty_result_consumed",
    toolCallId: "call_1",
    toolName: "read_file",
    turn: 3,
    disposition,
    detail: "Tool returned empty result",
    evidence: { emptiness: "empty_string" }
  });

  function decide(
    stateOverrides: Partial<MonitorState> = {},
    thresholdOverrides: Partial<MonitorThresholds> = {},
    fok?: number
  ): ContextDecision {
    const state: MonitorState = { ...HEALTHY_STATE, ...stateOverrides };
    const thresholds: MonitorThresholds = { ...DEFAULT_THRESHOLDS, ...thresholdOverrides };
    return decideContextAction(state, thresholds, fok);
  }

  // ---------------------------------------------------------------------------
  // Protocol export
  // ---------------------------------------------------------------------------

  it("exports the protocol constant", () => {
    expect(OMEGA_CONTEXT_MANAGER_PROTOCOL).toBe("omega-context-manager/v0");
  });

  // ---------------------------------------------------------------------------
  // Rule 1: Budget → compact
  // ---------------------------------------------------------------------------

  describe("Rule 1: budget → compact", () => {
    it("returns 'compact' when estTokens/windowMax equals the compactAtTokenFraction exactly", () => {
      // 140_000 / 200_000 = 0.70 exactly
      const result = decide({ estTokens: 140_000, windowMax: 200_000 });
      expect(result.action).toBe("compact" satisfies ContextAction);
      expect(result.reason).toMatch(/compact/i);
    });

    it("returns 'compact' when over the fraction (85% > 70%)", () => {
      const result = decide({ estTokens: 170_000, windowMax: 200_000 });
      expect(result.action).toBe("compact");
    });

    it("does NOT compact when under the fraction (50% < 70%)", () => {
      const result = decide({ estTokens: 100_000, windowMax: 200_000 });
      expect(result.action).not.toBe("compact");
    });

    it("does NOT compact at 69.9% (just under the threshold)", () => {
      const result = decide({ estTokens: 139_000, windowMax: 200_000 });
      expect(result.action).not.toBe("compact");
    });

    it("reason string mentions the token counts", () => {
      const result = decide({ estTokens: 150_000, windowMax: 200_000 });
      expect(result.reason).toContain("150000");
      expect(result.reason).toContain("200000");
    });
  });

  // ---------------------------------------------------------------------------
  // Rule 2: Episodic pressure → consolidate
  // ---------------------------------------------------------------------------

  describe("Rule 2: episodic pressure → consolidate", () => {
    it("returns 'consolidate' when episodicPressure equals threshold exactly (10)", () => {
      const result = decide({ episodicPressure: 10 });
      expect(result.action).toBe("consolidate" satisfies ContextAction);
    });

    it("returns 'consolidate' when episodicPressure exceeds threshold (15 > 10)", () => {
      const result = decide({ episodicPressure: 15 });
      expect(result.action).toBe("consolidate");
    });

    it("does NOT consolidate when episodicPressure is below threshold (9 < 10)", () => {
      const result = decide({ episodicPressure: 9 });
      expect(result.action).not.toBe("consolidate");
    });

    it("does NOT consolidate when episodicPressure is 0", () => {
      const result = decide({ episodicPressure: 0 });
      expect(result.action).not.toBe("consolidate");
    });

    it("does NOT consolidate when episodicPressure is undefined", () => {
      const result = decide({ episodicPressure: undefined });
      expect(result.action).not.toBe("consolidate");
    });

    it("reason string mentions the pressure count and threshold", () => {
      const result = decide({ episodicPressure: 12 });
      expect(result.reason).toContain("12");
      expect(result.reason).toContain("10");
    });
  });

  // ---------------------------------------------------------------------------
  // Rule 3a: Stuck (repeated tool) → freshStart or escalate
  // ---------------------------------------------------------------------------

  describe("Rule 3a: stuck (repeated tool) → freshStart / escalate", () => {
    it("returns 'freshStart' when same tool repeated >= stuckRepeatCount and freshStartsUsed < max", () => {
      const result = decide({
        repeatedToolKey: "bash",
        repeatCount: 3,
        freshStartsUsed: 0
      });
      expect(result.action).toBe("freshStart" satisfies ContextAction);
      expect(result.reason).toContain("bash");
    });

    it("freshStart also fires with repeatCount well over threshold (5 >= 3)", () => {
      const result = decide({
        repeatedToolKey: "read_file",
        repeatCount: 5,
        freshStartsUsed: 1
      });
      expect(result.action).toBe("freshStart");
    });

    it("does NOT fire when repeatCount is below stuckRepeatCount (2 < 3)", () => {
      const result = decide({
        repeatedToolKey: "bash",
        repeatCount: 2
      });
      expect(result.action).not.toBe("freshStart");
    });

    it("does NOT fire when repeatedToolKey is undefined even if repeatCount is high", () => {
      const result = decide({
        repeatedToolKey: undefined,
        repeatCount: 10
      });
      // No tool key means the repeat is not attributable — should not trigger stuck
      expect(result.action).not.toBe("freshStart");
    });

    it("returns 'escalate' when stuck AND freshStartsUsed >= maxFreshStarts (cap exhausted)", () => {
      const result = decide({
        repeatedToolKey: "bash",
        repeatCount: 3,
        freshStartsUsed: 3 // equals maxFreshStarts=3
      });
      expect(result.action).toBe("escalate" satisfies ContextAction);
      expect(result.reason).toMatch(/cap exhausted|fresh-start cap/i);
    });

    it("escalates even when freshStartsUsed exceeds max (4 > 3)", () => {
      const result = decide({
        repeatedToolKey: "bash",
        repeatCount: 4,
        freshStartsUsed: 4
      });
      expect(result.action).toBe("escalate");
    });

    it("freshStart → escalate transition at exact cap boundary: 2 = fresh, 3 = escalate", () => {
      const atBoundaryFreshStart = decide({
        repeatedToolKey: "tool",
        repeatCount: 3,
        freshStartsUsed: 2
      });
      expect(atBoundaryFreshStart.action).toBe("freshStart");

      const atBoundaryEscalate = decide({
        repeatedToolKey: "tool",
        repeatCount: 3,
        freshStartsUsed: 3
      });
      expect(atBoundaryEscalate.action).toBe("escalate");
    });

    it("reason mentions the tool key and repetition count", () => {
      const result = decide({
        repeatedToolKey: "write_file",
        repeatCount: 3
      });
      expect(result.reason).toContain("write_file");
      expect(result.reason).toContain("3");
    });
  });

  // ---------------------------------------------------------------------------
  // Rule 3b: Stall (no progress) → freshStart or escalate
  // ---------------------------------------------------------------------------

  describe("Rule 3b: stall (no progress) → freshStart / escalate", () => {
    it("returns 'freshStart' when turnsSinceCoreProgress >= stallTurns and freshStartsUsed < max", () => {
      const result = decide({
        turnsSinceCoreProgress: 5,
        freshStartsUsed: 0
      });
      expect(result.action).toBe("freshStart");
      expect(result.reason).toMatch(/turns?.*progress|progress.*turns?/i);
    });

    it("freshStart fires at exactly stallTurns (5 = threshold)", () => {
      const result = decide({
        turnsSinceCoreProgress: 5
      });
      expect(result.action).toBe("freshStart");
    });

    it("freshStart fires well above stallTurns (10 > 5)", () => {
      const result = decide({
        turnsSinceCoreProgress: 10,
        freshStartsUsed: 0
      });
      expect(result.action).toBe("freshStart");
    });

    it("does NOT fire when turnsSinceCoreProgress is below stallTurns (4 < 5)", () => {
      const result = decide({
        turnsSinceCoreProgress: 4
      });
      expect(result.action).not.toBe("freshStart");
    });

    it("returns 'escalate' when stalled AND freshStartsUsed >= maxFreshStarts", () => {
      const result = decide({
        turnsSinceCoreProgress: 5,
        freshStartsUsed: 3
      });
      expect(result.action).toBe("escalate");
    });

    it("reason mentions turn count when stall fires", () => {
      const result = decide({
        turnsSinceCoreProgress: 7
      });
      expect(result.reason).toContain("7");
    });
  });

  // ---------------------------------------------------------------------------
  // Rule 4: Severe rot signal → freshStart or escalate
  // ---------------------------------------------------------------------------

  describe("Rule 4: severe rot signal → freshStart / escalate", () => {
    it("returns 'freshStart' when a halt_needs_review rot signal is present and freshStartsUsed < max", () => {
      const result = decide({
        rotSignals: [rotSignal("halt_needs_review")],
        freshStartsUsed: 0
      });
      expect(result.action).toBe("freshStart");
    });

    it("returns 'escalate' when a halt_needs_review rot signal is present and freshStartsUsed >= max", () => {
      const result = decide({
        rotSignals: [rotSignal("halt_needs_review")],
        freshStartsUsed: 3
      });
      expect(result.action).toBe("escalate");
    });

    it("does NOT trigger on a continue_logged signal (below threshold halt_needs_review)", () => {
      const result = decide({
        rotSignals: [rotSignal("continue_logged")]
      });
      // continue_logged is below halt_needs_review; should not trigger Rule 4
      expect(result.action).toBe("continue");
    });

    it("does NOT trigger on a pause signal when threshold is halt_needs_review", () => {
      const result = decide({
        rotSignals: [rotSignal("pause")]
      });
      // pause < halt_needs_review — should not trigger Rule 4 with default threshold
      expect(result.action).toBe("continue");
    });

    it("triggers on a pause signal when escalateRotSeverity is set to 'pause'", () => {
      const result = decide(
        { rotSignals: [rotSignal("pause")], freshStartsUsed: 0 },
        { escalateRotSeverity: "pause" }
      );
      expect(result.action).toBe("freshStart");
    });

    it("reason mentions the tool name and kind from the rot signal", () => {
      const result = decide({
        rotSignals: [rotSignal("halt_needs_review")],
        freshStartsUsed: 0
      });
      expect(result.reason).toContain("read_file");
      expect(result.reason).toContain("empty_result_consumed");
    });

    it("only the FIRST severe signal needs to match (multiple signals, one severe)", () => {
      const loggedSignal: OmegaContextRotSignal = {
        ...rotSignal("continue_logged"),
        toolCallId: "call_0",
        kind: "shape_mismatch"
      };
      const severeSignal: OmegaContextRotSignal = {
        ...rotSignal("halt_needs_review"),
        toolCallId: "call_2"
      };
      const result = decide({
        rotSignals: [loggedSignal, severeSignal],
        freshStartsUsed: 0
      });
      expect(result.action).toBe("freshStart");
    });
  });

  // ---------------------------------------------------------------------------
  // Rule 5: Healthy state → continue (now the default / Rule 6 in the ladder)
  // ---------------------------------------------------------------------------

  describe("Rule 5 (default): healthy state → continue", () => {
    it("returns 'continue' when all signals are below threshold", () => {
      const result = decideContextAction(HEALTHY_STATE, DEFAULT_THRESHOLDS);
      expect(result.action).toBe("continue" satisfies ContextAction);
    });

    it("returns 'continue' for the canonical healthy state", () => {
      const result = decide();
      expect(result.action).toBe("continue");
    });

    it("returns 'continue' with high freshStartsUsed but no triggers", () => {
      const result = decide({ freshStartsUsed: 5 });
      expect(result.action).toBe("continue");
    });

    it("returns 'continue' with a low-severity rot signal and no other triggers", () => {
      const result = decide({ rotSignals: [rotSignal("continue_logged")] });
      expect(result.action).toBe("continue");
    });

    it("continue reason is non-empty", () => {
      const result = decide();
      expect(result.reason.length).toBeGreaterThan(0);
    });
  });

  // ---------------------------------------------------------------------------
  // computeFeelingOfKnowing — pure FOK computation
  // ---------------------------------------------------------------------------

  describe("computeFeelingOfKnowing — calibrated FOK computation", () => {
    it("low model confidence + zero recallCoverage → low fok", () => {
      const signals: FokSignals = {
        modelConfidence: 0.1,
        recallCoverage: 0.0
      };
      const fok = computeFeelingOfKnowing(signals);
      // Average of 0.1 and 0.0 = 0.05 → well below 0.3
      expect(fok).toBeLessThan(0.3);
    });

    it("high model confidence + good recall coverage → high fok", () => {
      const signals: FokSignals = {
        modelConfidence: 0.9,
        recallCoverage: 0.8
      };
      const fok = computeFeelingOfKnowing(signals);
      // Average of 0.9 and 0.8 = 0.85
      expect(fok).toBeGreaterThan(0.7);
    });

    it("deterministic: same inputs → identical output on repeat", () => {
      const signals: FokSignals = {
        modelConfidence: 0.6,
        recallCoverage: 0.4,
        dualProcessAgreement: 0.8
      };
      const fok1 = computeFeelingOfKnowing(signals);
      const fok2 = computeFeelingOfKnowing(signals);
      expect(fok1).toEqual(fok2);
    });

    it("three sources: averages all three present signals", () => {
      const signals: FokSignals = {
        modelConfidence: 0.6,
        recallCoverage: 0.6,
        dualProcessAgreement: 0.6
      };
      const fok = computeFeelingOfKnowing(signals);
      // Average of 0.6, 0.6, 0.6 = 0.6
      expect(fok).toBeCloseTo(0.6, 5);
    });

    it("only recallCoverage present → fok equals recallCoverage", () => {
      const signals: FokSignals = { recallCoverage: 0.4 };
      const fok = computeFeelingOfKnowing(signals);
      expect(fok).toBeCloseTo(0.4, 5);
    });

    it("only dualProcessAgreement present → fok equals dualProcessAgreement", () => {
      const signals: FokSignals = { dualProcessAgreement: 0.75 };
      const fok = computeFeelingOfKnowing(signals);
      expect(fok).toBeCloseTo(0.75, 5);
    });

    it("no signals present → returns neutral 0.5 (does not trigger Rule 5)", () => {
      const fok = computeFeelingOfKnowing({});
      expect(fok).toBe(0.5);
    });

    it("high dualProcessAgreement pulls fok up even with no model report", () => {
      const signals: FokSignals = {
        recallCoverage: 0.2,
        dualProcessAgreement: 0.9
      };
      const fok = computeFeelingOfKnowing(signals);
      // Average of 0.2 and 0.9 = 0.55
      expect(fok).toBeCloseTo(0.55, 5);
    });

    it("calibrationBins provided → over-confident model estimate is discounted", () => {
      // Raw model confidence 0.95, but empirical accuracy in [0.8, 1.0) bin is only 0.6
      const signals: FokSignals = {
        modelConfidence: 0.95,
        calibrationBins: [
          { lowerBound: 0.8, upperBound: 1.0, empiricalAccuracy: 0.6, sampleCount: 50 }
        ]
      };
      const fok = computeFeelingOfKnowing(signals);
      // calibrated confidence should be < 0.95 (discounted toward 0.6)
      expect(fok).toBeLessThan(0.95);
      expect(fok).toBeGreaterThan(0.5); // but not zero
    });

    it("well-calibrated raw → calibration produces ~unchanged value", () => {
      // Raw 0.65 matches empirical accuracy 0.65 in its bin — no discounting
      const signals: FokSignals = {
        modelConfidence: 0.65,
        calibrationBins: [
          { lowerBound: 0.6, upperBound: 0.8, empiricalAccuracy: 0.65, sampleCount: 100 }
        ]
      };
      const fok = computeFeelingOfKnowing(signals);
      // Should remain close to 0.65
      expect(fok).toBeCloseTo(0.65, 1);
    });
  });

  // ---------------------------------------------------------------------------
  // Rule 5 (FOK): low FOK decisions
  // ---------------------------------------------------------------------------

  describe("Rule 5 (FOK): low fok drives escalate / freshStart", () => {
    // FOK thresholds engaged: provide lowConfidence=0.3 AND recallCoverage in state

    it("low fok + empty recallCoverage → 'escalate' (don't push blindly)", () => {
      const result = decide(
        { recallCoverage: 0 },
        { lowConfidence: 0.3 },
        0.1 // pre-computed low fok
      );
      expect(result.action).toBe("escalate");
      expect(result.reason).toMatch(/feeling-of-knowing|fok/i);
      expect(result.reason).toMatch(/recallCoverage.*0|0.*recallCoverage/i);
    });

    it("low fok + covered-but-unused recall → 'freshStart' (info exists; reframe)", () => {
      const result = decide(
        { recallCoverage: 0.6, freshStartsUsed: 0 },
        { lowConfidence: 0.3 },
        0.2 // low fok
      );
      expect(result.action).toBe("freshStart");
      expect(result.reason).toMatch(/feeling-of-knowing|fok/i);
      expect(result.reason).toMatch(/recallCoverage/i);
    });

    it("high fok → Rule 5 does NOT fire (falls through to 'continue')", () => {
      const result = decide(
        { recallCoverage: 0 }, // zero coverage but high fok
        { lowConfidence: 0.3 },
        0.9 // high fok
      );
      // Rule 5 should NOT fire; high fok means the agent is confident
      expect(result.action).toBe("continue");
    });

    it("fok exactly at lowConfidence threshold → NOT below threshold → 'continue'", () => {
      const result = decide(
        { recallCoverage: 0 },
        { lowConfidence: 0.3 },
        0.3 // equals threshold, not strictly less
      );
      expect(result.action).toBe("continue");
    });

    it("low fok + covered-but-unused + cap exhausted → 'escalate'", () => {
      const result = decide(
        { recallCoverage: 0.5, freshStartsUsed: 3 },
        { lowConfidence: 0.3 },
        0.1
      );
      expect(result.action).toBe("escalate");
      expect(result.reason).toMatch(/cap exhausted|fresh-start cap|escalating/i);
    });

    it("freshStart→escalate cap applies within Rule 5 exactly as in Rule 3 (boundary: 2=fresh, 3=escalate)", () => {
      const atBoundaryFresh = decide(
        { recallCoverage: 0.5, freshStartsUsed: 2 },
        { lowConfidence: 0.3 },
        0.1
      );
      expect(atBoundaryFresh.action).toBe("freshStart");

      const atBoundaryEscalate = decide(
        { recallCoverage: 0.5, freshStartsUsed: 3 },
        { lowConfidence: 0.3 },
        0.1
      );
      expect(atBoundaryEscalate.action).toBe("escalate");
    });

    it("reason string mentions fok value when Rule 5 fires on empty recallCoverage", () => {
      const result = decide(
        { recallCoverage: 0 },
        { lowConfidence: 0.3 },
        0.15
      );
      expect(result.action).toBe("escalate");
      expect(result.reason).toContain("0.150");
    });

    it("reason string mentions recallCoverage value when Rule 5 fires on covered-but-unused", () => {
      const result = decide(
        { recallCoverage: 0.7, freshStartsUsed: 0 },
        { lowConfidence: 0.3 },
        0.2
      );
      expect(result.action).toBe("freshStart");
      expect(result.reason).toContain("0.700");
    });
  });

  // ---------------------------------------------------------------------------
  // DEFAULT-OFF: Rule 5 must NOT fire without explicit opt-in
  // ---------------------------------------------------------------------------

  describe("default-OFF: Rule 5 does not fire without lowConfidence or recallCoverage", () => {
    it("absent lowConfidence threshold → Rule 5 never fires even with zero recallCoverage and low fok", () => {
      // No lowConfidence in thresholds → Rule 5 is off
      const result = decideContextAction(
        { ...HEALTHY_STATE, recallCoverage: 0 },
        DEFAULT_THRESHOLDS, // no lowConfidence field
        0.05 // very low fok passed in
      );
      expect(result.action).toBe("continue");
    });

    it("absent recallCoverage in state → Rule 5 never fires even with lowConfidence set", () => {
      // recallCoverage not in state → Rule 5 is off
      const result = decideContextAction(
        { ...HEALTHY_STATE /* no recallCoverage */ },
        { ...DEFAULT_THRESHOLDS, lowConfidence: 0.3 },
        0.05 // very low fok
      );
      expect(result.action).toBe("continue");
    });

    it("HEALTHY_STATE without recallCoverage is byte-identical to prior behavior (existing tests pass)", () => {
      const r1 = decideContextAction(HEALTHY_STATE, DEFAULT_THRESHOLDS);
      const r2 = decideContextAction(HEALTHY_STATE, DEFAULT_THRESHOLDS);
      expect(r1).toEqual(r2);
      expect(r1.action).toBe("continue");
    });

    it("all existing Rules fire identically when recallCoverage and lowConfidence are absent", () => {
      // Stuck state: Rule 3 must fire as before
      const stuck = decideContextAction(
        { ...HEALTHY_STATE, repeatedToolKey: "bash", repeatCount: 3 },
        DEFAULT_THRESHOLDS
      );
      expect(stuck.action).toBe("freshStart");
    });
  });

  // ---------------------------------------------------------------------------
  // Ordered-ladder precedence proofs
  // ---------------------------------------------------------------------------

  describe("ordered-ladder precedence (first-match wins)", () => {
    it("Rule 1 (compact) fires BEFORE Rule 3 (freshStart) when both conditions hold", () => {
      // Budget is over threshold AND tool is stuck
      const result = decide({
        estTokens: 150_000,   // 75% > 70% → Rule 1
        windowMax: 200_000,
        repeatedToolKey: "bash",
        repeatCount: 5,       // >= stuckRepeatCount=3 → Rule 3 would also fire
        freshStartsUsed: 0
      });
      // Rule 1 must win
      expect(result.action).toBe("compact");
      expect(result.reason).not.toMatch(/freshStart|fresh-start/i);
    });

    it("Rule 1 (compact) fires BEFORE Rule 3 (stall) when both conditions hold", () => {
      const result = decide({
        estTokens: 160_000,       // over budget
        windowMax: 200_000,
        turnsSinceCoreProgress: 8 // >= stallTurns=5
      });
      expect(result.action).toBe("compact");
    });

    it("Rule 2 (consolidate) fires BEFORE Rule 3 (stuck) when both conditions hold", () => {
      const result = decide({
        estTokens: 1_000,         // well under budget → Rule 1 won't fire
        episodicPressure: 10,     // at threshold → Rule 2 fires
        repeatedToolKey: "bash",
        repeatCount: 5            // stuck — Rule 3 would fire
      });
      expect(result.action).toBe("consolidate");
    });

    it("Rule 3 (stuck/stall) fires BEFORE Rule 4 (rot) when both conditions hold", () => {
      const result = decide({
        estTokens: 1_000,                            // under budget
        episodicPressure: 0,                          // no consolidation
        repeatedToolKey: "bash",
        repeatCount: 3,                               // stuck → Rule 3
        rotSignals: [rotSignal("halt_needs_review")], // rot → Rule 4 would fire
        freshStartsUsed: 0
      });
      expect(result.action).toBe("freshStart"); // Rule 3 fired, but reason must mention tool
      expect(result.reason).toContain("bash");
    });

    it("Rule 1 fires BEFORE Rule 4 (rot) when both conditions hold", () => {
      const result = decide({
        estTokens: 150_000,
        windowMax: 200_000,
        rotSignals: [rotSignal("halt_needs_review")],
        freshStartsUsed: 0
      });
      expect(result.action).toBe("compact"); // budget wins over rot
    });

    it("Rule 1 (budget-compact) fires BEFORE Rule 5 (FOK) when both conditions hold", () => {
      // Budget is blown AND fok is very low with zero recallCoverage
      const result = decide(
        {
          estTokens: 150_000,
          windowMax: 200_000,
          recallCoverage: 0
        },
        { lowConfidence: 0.3 },
        0.05 // very low fok → would trigger Rule 5 if Rule 1 didn't fire first
      );
      // Rule 1 must win
      expect(result.action).toBe("compact");
    });

    it("Rule 3 fires BEFORE Rule 5 (FOK) when both conditions hold", () => {
      const result = decide(
        {
          repeatedToolKey: "bash",
          repeatCount: 3,    // stuck → Rule 3
          recallCoverage: 0,
          freshStartsUsed: 0
        },
        { lowConfidence: 0.3 },
        0.05 // low fok → would trigger Rule 5 if Rule 3 didn't fire first
      );
      expect(result.action).toBe("freshStart");
      expect(result.reason).toContain("bash"); // Rule 3's reason
    });
  });

  // ---------------------------------------------------------------------------
  // Determinism proofs
  // ---------------------------------------------------------------------------

  describe("determinism: same inputs produce identical outputs", () => {
    it("budget-over state is deterministic across multiple calls", () => {
      const state: MonitorState = { ...HEALTHY_STATE, estTokens: 150_000 };
      const t = DEFAULT_THRESHOLDS;
      const r1 = decideContextAction(state, t);
      const r2 = decideContextAction(state, t);
      expect(r1).toEqual(r2);
    });

    it("freshStart state is deterministic", () => {
      const state: MonitorState = {
        ...HEALTHY_STATE,
        repeatedToolKey: "bash",
        repeatCount: 3,
        freshStartsUsed: 1
      };
      const r1 = decideContextAction(state, DEFAULT_THRESHOLDS);
      const r2 = decideContextAction(state, DEFAULT_THRESHOLDS);
      expect(r1).toEqual(r2);
    });

    it("escalate state is deterministic", () => {
      const state: MonitorState = {
        ...HEALTHY_STATE,
        repeatedToolKey: "bash",
        repeatCount: 5,
        freshStartsUsed: 3
      };
      const r1 = decideContextAction(state, DEFAULT_THRESHOLDS);
      const r2 = decideContextAction(state, DEFAULT_THRESHOLDS);
      expect(r1).toEqual(r2);
    });

    it("continue state is deterministic", () => {
      const r1 = decideContextAction(HEALTHY_STATE, DEFAULT_THRESHOLDS);
      const r2 = decideContextAction(HEALTHY_STATE, DEFAULT_THRESHOLDS);
      expect(r1).toEqual(r2);
    });

    it("Rule 5 FOK decision is deterministic with same fok + same state", () => {
      const state: MonitorState = { ...HEALTHY_STATE, recallCoverage: 0 };
      const thresholds: MonitorThresholds = { ...DEFAULT_THRESHOLDS, lowConfidence: 0.3 };
      const r1 = decideContextAction(state, thresholds, 0.1);
      const r2 = decideContextAction(state, thresholds, 0.1);
      expect(r1).toEqual(r2);
      expect(r1.action).toBe("escalate");
    });
  });

  // ---------------------------------------------------------------------------
  // Edge cases + boundary conditions
  // ---------------------------------------------------------------------------

  describe("edge cases", () => {
    it("windowMax=0 does not divide-by-zero; still returns continue for zero tokens", () => {
      const result = decide({ estTokens: 0, windowMax: 0 });
      // windowMax=0 → guard skips Rule 1 → falls through to continue
      expect(result.action).toBe("continue");
    });

    it("zero repeatCount and no repeatedToolKey → never triggers stuck", () => {
      const result = decide({ repeatCount: 0, repeatedToolKey: undefined });
      expect(result.action).toBe("continue");
    });

    it("empty rotSignals array → Rule 4 never fires", () => {
      const result = decide({ rotSignals: [] });
      expect(result.action).toBe("continue");
    });

    it("budget AT exactly compactAtTokenFraction fires compact (boundary inclusive)", () => {
      // 0.7 * 200_000 = 140_000 exactly
      const result = decide({ estTokens: 140_000, windowMax: 200_000 });
      expect(result.action).toBe("compact");
    });

    it("custom thresholds are respected (lower compactAtTokenFraction = 0.5)", () => {
      const result = decide(
        { estTokens: 110_000, windowMax: 200_000 }, // 55% > 50%
        { compactAtTokenFraction: 0.5 }
      );
      expect(result.action).toBe("compact");
    });

    it("custom thresholds: higher stuckRepeatCount (10) means 3 repeats does not fire", () => {
      const result = decide(
        { repeatedToolKey: "bash", repeatCount: 3 },
        { stuckRepeatCount: 10 }
      );
      expect(result.action).not.toBe("freshStart");
    });

    it("every ContextDecision has a non-empty string reason", () => {
      const scenarios: Partial<MonitorState>[] = [
        { estTokens: 150_000, windowMax: 200_000 },
        { episodicPressure: 10 },
        { repeatedToolKey: "bash", repeatCount: 3 },
        { turnsSinceCoreProgress: 5 },
        { rotSignals: [rotSignal("halt_needs_review")] },
        {}
      ];
      for (const overrides of scenarios) {
        const { reason } = decide(overrides);
        expect(typeof reason).toBe("string");
        expect(reason.length).toBeGreaterThan(0);
      }
    });

    it("Rule 5 reason has non-empty string", () => {
      const result = decide(
        { recallCoverage: 0 },
        { lowConfidence: 0.3 },
        0.05
      );
      expect(typeof result.reason).toBe("string");
      expect(result.reason.length).toBeGreaterThan(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Full freshStart → escalate cap proof
  // ---------------------------------------------------------------------------

  describe("freshStart → escalate cap (no infinite loop)", () => {
    it("simulates a sequence of fresh-starts until cap is hit", () => {
      const base: MonitorState = {
        ...HEALTHY_STATE,
        repeatedToolKey: "bash",
        repeatCount: 3,
        freshStartsUsed: 0
      };

      // Attempt 0, 1, 2 → freshStart (cap = 3, so 0,1,2 < 3)
      for (let used = 0; used < 3; used++) {
        const result = decideContextAction({ ...base, freshStartsUsed: used }, DEFAULT_THRESHOLDS);
        expect(result.action).toBe("freshStart");
      }

      // Attempt 3 → escalate (freshStartsUsed === maxFreshStarts)
      const result = decideContextAction({ ...base, freshStartsUsed: 3 }, DEFAULT_THRESHOLDS);
      expect(result.action).toBe("escalate");
    });

    it("escalate reason mentions the cap", () => {
      const result = decide({
        repeatedToolKey: "bash",
        repeatCount: 3,
        freshStartsUsed: 3
      });
      expect(result.action).toBe("escalate");
      expect(result.reason).toMatch(/3\/3|cap exhausted|fresh-start cap/i);
    });
  });
});
