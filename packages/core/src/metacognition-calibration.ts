/**
 * metacognition-calibration.ts
 *
 * PURE + DETERMINISTIC reliability-diagram calibrator for the feeling-of-knowing (FOK)
 * metacognitive signal used by context-manager-monitor.
 *
 * A reliability diagram tracks predicted-confidence vs realized-outcome bins
 * (e.g. "when the model said 0.9 confident, it was actually right only 60% of the time").
 * calibrationAdjust maps a raw model self-report confidence through the learned reliability
 * curve so an over-confident model is discounted toward empirical accuracy.
 *
 * PURE: No I/O, no clock, no Math.random. Same inputs → same output.
 * DEFAULT-SAFE: An empty or absent calibration produces ~identity mapping (no adjustment).
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A single bin in the reliability diagram.
 *
 *   lowerBound  — inclusive lower bound of the raw confidence range (e.g. 0.8)
 *   upperBound  — exclusive upper bound of the raw confidence range (e.g. 1.0)
 *   empiricalAccuracy — measured fraction of times the agent was correct when it
 *                       reported confidence in [lowerBound, upperBound) (e.g. 0.6)
 *   sampleCount — number of samples in this bin (used for reliability weighting;
 *                 low-sample bins receive less pull toward empirical accuracy)
 */
export interface CalibrationBin {
  readonly lowerBound: number;
  readonly upperBound: number;
  readonly empiricalAccuracy: number;
  readonly sampleCount: number;
}

/**
 * The full calibration state: an ordered array of non-overlapping bins that
 * together cover [0, 1]. Gaps are interpolated; empty array → identity mapping.
 *
 * Persisted by the caller; the calibration module is stateless (pure functions only).
 */
export type CalibrationState = readonly CalibrationBin[];

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Clamp a value into [0, 1]. */
function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/**
 * Find the calibration bin that contains rawConfidence, or return undefined if
 * none matches (out of range or gap).
 */
function findBin(bins: CalibrationState, rawConfidence: number): CalibrationBin | undefined {
  for (const bin of bins) {
    if (rawConfidence >= bin.lowerBound && rawConfidence < bin.upperBound) {
      return bin;
    }
  }
  // Check inclusive upper boundary for the top bin (raw === 1.0 exactly)
  const topBin = bins[bins.length - 1];
  if (topBin !== undefined && rawConfidence === 1.0 && topBin.upperBound === 1.0) {
    return topBin;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Core calibration function
// ---------------------------------------------------------------------------

/**
 * Map a raw model self-report confidence through the reliability diagram,
 * discounting over-confident estimates toward empirical accuracy.
 *
 * Algorithm:
 *   1. Find the bin containing rawConfidence.
 *   2. Compute a reliability weight w = sampleCount / (sampleCount + PRIOR_STRENGTH).
 *      - High sample count → w near 1 (trust empirical accuracy fully).
 *      - Low sample count → w near 0 (stay close to rawConfidence; don't over-fit).
 *   3. calibrated = w * empiricalAccuracy + (1 - w) * rawConfidence.
 *
 *   If no bin matches (empty calibration or gap): return rawConfidence unchanged.
 *   All outputs are clamped to [0, 1].
 *
 * PRIOR_STRENGTH = 10 — the number of "virtual" samples pulling toward raw confidence
 * when the bin is sparsely populated. Prevents thrashing on tiny sample counts.
 *
 * @param rawConfidence   Raw confidence from the model self-report, in [0, 1].
 * @param calibrationBins Reliability diagram bins. Empty array → identity.
 * @returns               Calibrated confidence in [0, 1].
 *
 * Deterministic: same (rawConfidence, calibrationBins) → same result.
 */
export function calibrationAdjust(
  rawConfidence: number,
  calibrationBins: CalibrationState
): number {
  const raw = clamp01(rawConfidence);

  if (calibrationBins.length === 0) {
    return raw; // no calibration data → identity
  }

  const bin = findBin(calibrationBins, raw);
  if (bin === undefined) {
    return raw; // gap in calibration → passthrough
  }

  // Reliability weight: how much we trust the empirical accuracy vs the raw report.
  // PRIOR_STRENGTH = 10 virtual samples anchoring toward the raw confidence.
  const PRIOR_STRENGTH = 10;
  const w = bin.sampleCount / (bin.sampleCount + PRIOR_STRENGTH);

  const calibrated = w * bin.empiricalAccuracy + (1 - w) * raw;
  return clamp01(calibrated);
}

// ---------------------------------------------------------------------------
// Convenience builder
// ---------------------------------------------------------------------------

/**
 * Build a CalibrationState from a flat array of (lowerBound, upperBound, empiricalAccuracy, sampleCount)
 * tuples. Sorts by lowerBound so callers do not need to pre-sort.
 *
 * Deterministic: same input tuples → same sorted CalibrationState.
 */
export function buildCalibrationState(
  bins: ReadonlyArray<{
    lowerBound: number;
    upperBound: number;
    empiricalAccuracy: number;
    sampleCount: number;
  }>
): CalibrationState {
  return [...bins].sort((a, b) => a.lowerBound - b.lowerBound);
}
