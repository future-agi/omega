import { describe, expect, it } from "vitest";
import {
  calibrationAdjust,
  buildCalibrationState,
  type CalibrationBin,
  type CalibrationState
} from "./metacognition-calibration.js";

/**
 * Reliability-diagram calibrator for calibrated metacognition / feeling-of-knowing.
 *
 * Falsifiable proof suite:
 *   - calibrationAdjust: over-confident raw (0.95, bin empirical=0.6) is discounted toward 0.6
 *   - calibrationAdjust: well-calibrated raw (0.65, bin empirical=0.65) is ~unchanged
 *   - calibrationAdjust: empty calibration → identity (no adjustment)
 *   - calibrationAdjust: low-sample bin → low pull toward empirical (raw-dominates)
 *   - calibrationAdjust: high-sample bin → high pull toward empirical
 *   - calibrationAdjust: raw at bin gap → passthrough (no match)
 *   - calibrationAdjust: raw clamped to [0,1]
 *   - deterministic: same (raw, bins) → same result on repeat
 *   - buildCalibrationState: sorts bins by lowerBound
 */
describe("metacognition-calibration", () => {
  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** A canonical two-bin reliability diagram: well-calibrated low band, over-confident high band. */
  const TWO_BIN_STATE: CalibrationState = buildCalibrationState([
    { lowerBound: 0.0, upperBound: 0.5, empiricalAccuracy: 0.25, sampleCount: 40 },
    { lowerBound: 0.5, upperBound: 1.0, empiricalAccuracy: 0.55, sampleCount: 60 }
  ]);

  /** A single high-confidence bin with empirical accuracy 0.6 and 50 samples. */
  const OVERCONFIDENT_BIN: CalibrationState = [
    { lowerBound: 0.8, upperBound: 1.0, empiricalAccuracy: 0.6, sampleCount: 50 }
  ];

  /** A single well-calibrated bin. */
  const CALIBRATED_BIN: CalibrationState = [
    { lowerBound: 0.6, upperBound: 0.8, empiricalAccuracy: 0.65, sampleCount: 100 }
  ];

  // ---------------------------------------------------------------------------
  // Core calibration behavior
  // ---------------------------------------------------------------------------

  describe("calibrationAdjust — discounts over-confident estimates", () => {
    it("over-confident raw (0.95 in bin empirical=0.6) is DISCOUNTED toward ~0.6", () => {
      const calibrated = calibrationAdjust(0.95, OVERCONFIDENT_BIN);
      // With 50 samples: w = 50/(50+10) ≈ 0.833
      // calibrated ≈ 0.833*0.6 + 0.167*0.95 ≈ 0.5 + 0.159 ≈ 0.659
      expect(calibrated).toBeLessThan(0.95); // discounted from raw
      expect(calibrated).toBeGreaterThan(0.55); // not collapsed all the way to empirical
      // Should be closer to empirical (0.6) than to raw (0.95)
      const distToRaw = Math.abs(calibrated - 0.95);
      const distToEmpirical = Math.abs(calibrated - 0.6);
      expect(distToEmpirical).toBeLessThan(distToRaw);
    });

    it("well-calibrated raw (0.65 in bin empirical=0.65) is ~unchanged", () => {
      const calibrated = calibrationAdjust(0.65, CALIBRATED_BIN);
      // empirical === raw → calibration is identity regardless of weight
      expect(calibrated).toBeCloseTo(0.65, 2);
    });

    it("empty calibration → identity (raw passes through unchanged)", () => {
      expect(calibrationAdjust(0.85, [])).toBeCloseTo(0.85, 10);
      expect(calibrationAdjust(0.2, [])).toBeCloseTo(0.2, 10);
      expect(calibrationAdjust(0.0, [])).toBeCloseTo(0.0, 10);
      expect(calibrationAdjust(1.0, [])).toBeCloseTo(1.0, 10);
    });

    it("low-sample bin (sampleCount=1) → raw dominates (minimal pull toward empirical)", () => {
      const sparseBin: CalibrationState = [
        { lowerBound: 0.8, upperBound: 1.0, empiricalAccuracy: 0.3, sampleCount: 1 }
      ];
      // w = 1/(1+10) ≈ 0.091 → calibrated ≈ 0.091*0.3 + 0.909*0.9 ≈ 0.027 + 0.818 ≈ 0.845
      const calibrated = calibrationAdjust(0.9, sparseBin);
      // Should remain close to raw (0.9), not pulled down to 0.3
      expect(calibrated).toBeGreaterThan(0.75);
    });

    it("high-sample bin (sampleCount=1000) → empirical accuracy dominates strongly", () => {
      const denseBin: CalibrationState = [
        { lowerBound: 0.8, upperBound: 1.0, empiricalAccuracy: 0.6, sampleCount: 1000 }
      ];
      // w = 1000/(1000+10) ≈ 0.99 → calibrated ≈ 0.99*0.6 + 0.01*0.9 ≈ 0.603
      const calibrated = calibrationAdjust(0.9, denseBin);
      // Should be very close to empirical accuracy (0.6)
      expect(calibrated).toBeCloseTo(0.6, 1);
    });

    it("raw in a gap between bins → passthrough (no bin match)", () => {
      const gapBins: CalibrationState = [
        { lowerBound: 0.0, upperBound: 0.4, empiricalAccuracy: 0.2, sampleCount: 30 },
        // gap: 0.4 to 0.7 — no bin covers this range
        { lowerBound: 0.7, upperBound: 1.0, empiricalAccuracy: 0.65, sampleCount: 30 }
      ];
      // raw=0.55 falls in the gap [0.4, 0.7) → passthrough
      const calibrated = calibrationAdjust(0.55, gapBins);
      expect(calibrated).toBeCloseTo(0.55, 10);
    });

    it("raw=1.0 exactly uses the top bin (inclusive upper boundary)", () => {
      const topBin: CalibrationState = [
        { lowerBound: 0.8, upperBound: 1.0, empiricalAccuracy: 0.6, sampleCount: 50 }
      ];
      const calibrated = calibrationAdjust(1.0, topBin);
      // Should be discounted from 1.0 toward 0.6
      expect(calibrated).toBeLessThan(1.0);
      expect(calibrated).toBeGreaterThan(0.5);
    });

    it("output is always clamped to [0, 1]", () => {
      // Even if empirical accuracy is extreme, output must stay in range
      const extremeBin: CalibrationState = [
        { lowerBound: 0.0, upperBound: 1.0, empiricalAccuracy: 0.0, sampleCount: 1000 }
      ];
      const low = calibrationAdjust(0.05, extremeBin);
      expect(low).toBeGreaterThanOrEqual(0);
      expect(low).toBeLessThanOrEqual(1);

      const highBin: CalibrationState = [
        { lowerBound: 0.0, upperBound: 1.0, empiricalAccuracy: 1.0, sampleCount: 1000 }
      ];
      const high = calibrationAdjust(0.95, highBin);
      expect(high).toBeGreaterThanOrEqual(0);
      expect(high).toBeLessThanOrEqual(1);
    });

    it("raw=0 in a bin covering [0,1) → stays near 0 even with empirical=1.0 at low sample", () => {
      const bin: CalibrationState = [
        { lowerBound: 0.0, upperBound: 1.0, empiricalAccuracy: 1.0, sampleCount: 5 }
      ];
      // w = 5/(5+10) ≈ 0.333 → calibrated ≈ 0.333*1.0 + 0.667*0.0 ≈ 0.333
      const calibrated = calibrationAdjust(0.0, bin);
      expect(calibrated).toBeGreaterThanOrEqual(0);
      expect(calibrated).toBeLessThanOrEqual(0.4); // pulled up but not to 1.0
    });
  });

  // ---------------------------------------------------------------------------
  // Multi-bin routing
  // ---------------------------------------------------------------------------

  describe("calibrationAdjust — multi-bin routing", () => {
    it("raw in low band selects low band's empirical accuracy", () => {
      // TWO_BIN_STATE: [0,0.5) → empirical=0.25; [0.5,1.0) → empirical=0.55
      const lowCalibrated = calibrationAdjust(0.2, TWO_BIN_STATE);
      const highCalibrated = calibrationAdjust(0.8, TWO_BIN_STATE);

      // Low band pulls toward 0.25; high band pulls toward 0.55
      // raw 0.2 should be pulled toward 0.25 (small adjustment; already close)
      expect(Math.abs(lowCalibrated - 0.2)).toBeLessThan(0.1);

      // raw 0.8 should be pulled toward 0.55 (larger adjustment)
      expect(highCalibrated).toBeLessThan(0.8);
      expect(highCalibrated).toBeGreaterThan(0.5);
    });

    it("the two bands give different calibrated values for the same raw distance from 0.5", () => {
      // raw 0.3 (in low band) vs raw 0.7 (in high band) — should not be symmetric
      const lowResult = calibrationAdjust(0.3, TWO_BIN_STATE);
      const highResult = calibrationAdjust(0.7, TWO_BIN_STATE);
      // They're different because empirical accuracies are different (0.25 vs 0.55)
      expect(lowResult).not.toBeCloseTo(highResult, 5);
    });
  });

  // ---------------------------------------------------------------------------
  // Determinism proofs
  // ---------------------------------------------------------------------------

  describe("determinism: same inputs → same output", () => {
    it("same (raw, bins) → identical calibrated value on repeat calls", () => {
      const raw = 0.87;
      const c1 = calibrationAdjust(raw, OVERCONFIDENT_BIN);
      const c2 = calibrationAdjust(raw, OVERCONFIDENT_BIN);
      expect(c1).toEqual(c2);
    });

    it("identity on empty bins is deterministic", () => {
      const c1 = calibrationAdjust(0.6, []);
      const c2 = calibrationAdjust(0.6, []);
      expect(c1).toEqual(c2);
      expect(c1).toBe(0.6);
    });
  });

  // ---------------------------------------------------------------------------
  // buildCalibrationState
  // ---------------------------------------------------------------------------

  describe("buildCalibrationState — sorts bins by lowerBound", () => {
    it("unsorted input → sorted CalibrationState", () => {
      const unsorted: CalibrationBin[] = [
        { lowerBound: 0.5, upperBound: 0.8, empiricalAccuracy: 0.55, sampleCount: 30 },
        { lowerBound: 0.0, upperBound: 0.3, empiricalAccuracy: 0.15, sampleCount: 20 },
        { lowerBound: 0.3, upperBound: 0.5, empiricalAccuracy: 0.35, sampleCount: 10 }
      ];
      const state = buildCalibrationState(unsorted);
      expect(state[0]!.lowerBound).toBe(0.0);
      expect(state[1]!.lowerBound).toBe(0.3);
      expect(state[2]!.lowerBound).toBe(0.5);
    });

    it("already sorted input → unchanged order", () => {
      const sorted: CalibrationBin[] = [
        { lowerBound: 0.0, upperBound: 0.5, empiricalAccuracy: 0.25, sampleCount: 40 },
        { lowerBound: 0.5, upperBound: 1.0, empiricalAccuracy: 0.6, sampleCount: 60 }
      ];
      const state = buildCalibrationState(sorted);
      expect(state[0]!.lowerBound).toBe(0.0);
      expect(state[1]!.lowerBound).toBe(0.5);
    });

    it("empty input → empty CalibrationState", () => {
      const state = buildCalibrationState([]);
      expect(state).toHaveLength(0);
    });

    it("single bin → single-element CalibrationState", () => {
      const bin: CalibrationBin = {
        lowerBound: 0.0,
        upperBound: 1.0,
        empiricalAccuracy: 0.5,
        sampleCount: 100
      };
      const state = buildCalibrationState([bin]);
      expect(state).toHaveLength(1);
      expect(state[0]).toEqual(bin);
    });

    it("deterministic: same unsorted input → same sorted state", () => {
      const bins: CalibrationBin[] = [
        { lowerBound: 0.7, upperBound: 1.0, empiricalAccuracy: 0.6, sampleCount: 50 },
        { lowerBound: 0.0, upperBound: 0.4, empiricalAccuracy: 0.2, sampleCount: 30 },
        { lowerBound: 0.4, upperBound: 0.7, empiricalAccuracy: 0.4, sampleCount: 40 }
      ];
      const s1 = buildCalibrationState(bins);
      const s2 = buildCalibrationState(bins);
      expect(s1).toEqual(s2);
    });
  });
});
