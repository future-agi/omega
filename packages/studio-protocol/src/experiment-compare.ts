// Comparing two experiments (Compare, the change-and-experiment loop): one concern, the shapes. Two experiments of one
// entry on one dataset, typically under two settings (presets), are compared the way Omega compares two workflow eval
// runs: core's `compareWorkflowEvalRuns` over each experiment as a workflow eval run record (one case per row, the
// experiment's evaluators as its judges). Its changes, direction and summary are core's; Studio adds the rows paired by
// row id and a verdict read only from the checks (pass status, cases, failures, judges and scores), so a slower run or a
// different path alone never reads Better or Worse.
//
// Browser-safe: types and pure helpers only.

import { STUDIO_EXPERIMENTS_PROTOCOL } from "./experiment.js";
import type { JsonValue } from "./json.js";
import type { StudioRunPreset } from "./presets.js";

/** Core's `WorkflowEvalRunComparisonDirection`. */
export type StudioCompareDirection = "improved" | "regressed" | "changed" | "unchanged";
/** Supported directions for individual metrics and whole-experiment comparisons. */
export const STUDIO_COMPARE_DIRECTIONS: readonly StudioCompareDirection[] = ["improved", "regressed", "changed", "unchanged"];

/** What the checks say: `mixed` when some got better and some worse. */
export type StudioCompareVerdict = "better" | "worse" | "mixed" | "changed" | "same";
/** Verdicts derived from evaluation checks rather than timing or path changes alone. */
export const STUDIO_COMPARE_VERDICTS: readonly StudioCompareVerdict[] = ["better", "worse", "mixed", "changed", "same"];

/** The words a verdict is said in. */
export const STUDIO_COMPARE_VERDICT_WORDS: Readonly<Record<StudioCompareVerdict, string>> = {
  better: "Better", worse: "Worse", mixed: "Mixed", changed: "Changed", same: "Same"
};

/** Core's comparison metrics; the first five are the checks a verdict reads. */
export const STUDIO_COMPARE_CHECK_METRICS: readonly string[] = ["status", "coverage", "failure", "judge", "score"];

/** Minimum practical score-delta floor on [0, 1] below which mean score changes are treated as within noise. */
export const STUDIO_COMPARE_MIN_NOISE_FLOOR = 0.02;

/** Aggregate resource metrics across an experiment's compared runs. */
export interface StudioCompareRunMetrics {
  /** Sum of priced runs' USD cost; null when no run reported a cost. */
  readonly costUsd: number | null;
  /** Sum of reported total tokens; null when no run reported token counts. */
  readonly totalTokens: number | null;
  /** Sum of run durations in milliseconds; null when no run reported duration. */
  readonly durationMs: number | null;
  /** How many compared runs carried a numeric USD cost. */
  readonly pricedRuns: number;
  /** How many compared runs existed on this side. */
  readonly totalRuns: number;
}

/** Candidate minus baseline deltas for cost, tokens and duration (null when either side is unavailable). */
export interface StudioCompareMetricDeltas {
  readonly costUsd: number | null;
  readonly totalTokens: number | null;
  readonly durationMs: number | null;
}

/** Per-side totals and candidate-minus-baseline deltas for cost, tokens and duration. */
export interface StudioCompareMetricsSummary {
  readonly baseline: StudioCompareRunMetrics;
  readonly candidate: StudioCompareRunMetrics;
  readonly delta: StudioCompareMetricDeltas;
}

/** Honest statistical noise assessment over paired per-row score deltas. */
export interface StudioCompareNoiseAssessment {
  readonly withinNoise: boolean;
  /** Mean paired score delta (candidate - baseline); null when no rows were scored on both sides. */
  readonly scoreDelta: number | null;
  /** Practical or 95% confidence margin (max of min floor and 1.96 * standardError). */
  readonly noiseFloor: number;
  /** Number of paired rows scored on both baseline and candidate. */
  readonly sampleSize: number;
  /** Paired standard error of per-row score deltas; null when sampleSize < 2. */
  readonly standardError: number | null;
  readonly reason: string;
}

/** One metric that differs (core's `WorkflowEvalRunComparisonChange`). */
export interface StudioCompareChange {
  readonly id: string;
  readonly metric: string;
  readonly label: string;
  readonly from: unknown;
  readonly to: unknown;
  readonly delta: number | null;
  readonly direction: StudioCompareDirection;
  readonly severity: "info" | "warning" | "critical";
  readonly summary: string;
}

/** One side of a row: the run the row became in that experiment and how it scored. */
export interface StudioCompareRowSide {
  readonly runId: string | null;
  readonly passed: boolean | null;
  readonly score: number | null;
  /** The run's output, as that experiment's result keeps it (absent when it keeps none). */
  readonly output?: JsonValue;
  /** Run USD cost when available; null when unpriced. */
  readonly costUsd?: number | null;
  /** Run total tokens when reported; null when unavailable. */
  readonly totalTokens?: number | null;
  /** Run wall-clock duration in milliseconds when available; null otherwise. */
  readonly durationMs?: number | null;
}

/** One dataset row in both experiments (`null`: the row is not in that experiment). */
export interface StudioCompareRow {
  readonly rowId: string;
  readonly baseline: StudioCompareRowSide | null;
  readonly candidate: StudioCompareRowSide | null;
  /** `improved` (now passes, or scores higher), `regressed`, `changed` (only on one side, or not scored on one), `unchanged`. */
  readonly direction: StudioCompareDirection;
  /** The row's reference output as the candidate ran it (else as the baseline did); absent when neither had one. */
  readonly reference?: JsonValue;
  /** The row's input when available from the stored runs. */
  readonly input?: JsonValue;
  /** Candidate score minus baseline score when both sides are scored; null otherwise. */
  readonly scoreDelta?: number | null;
}

/** `GET /studio/v1/experiments/{experimentId}/compare?baseline={baselineId}`. */
export interface StudioExperimentComparison {
  readonly protocol: typeof STUDIO_EXPERIMENTS_PROTOCOL;
  readonly baselineId: string;
  readonly candidateId: string;
  readonly entryId: string;
  readonly dataset: string;
  readonly baselinePreset: StudioRunPreset | null;
  readonly candidatePreset: StudioRunPreset | null;
  /** Core's direction over every change (a slower average run is a regression there). */
  readonly status: StudioCompareDirection;
  /** Read from the check metrics only. */
  readonly verdict: StudioCompareVerdict;
  /** Core's one-line summary. */
  readonly summary: string;
  readonly improvements: number;
  readonly regressions: number;
  readonly criticalRegressions: number;
  readonly changes: readonly StudioCompareChange[];
  readonly rows: readonly StudioCompareRow[];
  /** Aggregate cost, token and duration totals for baseline, candidate, and delta. */
  readonly metrics?: StudioCompareMetricsSummary;
  /** True when the observed score difference is within statistical noise / below practical floor. */
  readonly withinNoise?: boolean;
  /** Detailed paired score-delta noise assessment. */
  readonly noise?: StudioCompareNoiseAssessment;
  readonly generatedAt: string;
}

/** The verdict the checks give (pure): from the changes whose metric is a check. */
export function studioCompareVerdict(changes: readonly Pick<StudioCompareChange, "metric" | "direction">[]): StudioCompareVerdict {
  const checks = changes.filter((change) => STUDIO_COMPARE_CHECK_METRICS.includes(change.metric));
  const better = checks.some((change) => change.direction === "improved");
  const worse = checks.some((change) => change.direction === "regressed");
  if (better && worse) return "mixed";
  if (worse) return "worse";
  if (better) return "better";
  return checks.length > 0 ? "changed" : "same";
}

/** A row's direction (pure): pass status first, then score. */
export function studioCompareRowDirection(baseline: StudioCompareRowSide | null, candidate: StudioCompareRowSide | null): StudioCompareDirection {
  if (baseline === null || candidate === null || baseline.passed === null || candidate.passed === null) {
    return baseline?.passed === candidate?.passed && baseline?.score === candidate?.score ? "unchanged" : "changed";
  }
  if (baseline.passed !== candidate.passed) return candidate.passed ? "improved" : "regressed";
  const from = baseline.score ?? 0;
  const to = candidate.score ?? 0;
  return to > from ? "improved" : to < from ? "regressed" : "unchanged";
}

function roundFinite(value: number, decimals = 6): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Aggregates per-run cost, tokens and duration across baseline and candidate sides and computes deltas (pure). */
export function summarizeStudioCompareMetrics(rows: readonly Pick<StudioCompareRow, "baseline" | "candidate">[]): StudioCompareMetricsSummary {
  const aggregate = (sides: readonly (StudioCompareRowSide | null)[]): StudioCompareRunMetrics => {
    let costSum = 0;
    let pricedRuns = 0;
    let tokenSum = 0;
    let tokenRuns = 0;
    let durationSum = 0;
    let durationRuns = 0;
    let totalRuns = 0;
    for (const side of sides) {
      if (side === null) continue;
      totalRuns += 1;
      if (typeof side.costUsd === "number" && Number.isFinite(side.costUsd)) {
        costSum += side.costUsd;
        pricedRuns += 1;
      }
      if (typeof side.totalTokens === "number" && Number.isFinite(side.totalTokens)) {
        tokenSum += side.totalTokens;
        tokenRuns += 1;
      }
      if (typeof side.durationMs === "number" && Number.isFinite(side.durationMs)) {
        durationSum += side.durationMs;
        durationRuns += 1;
      }
    }
    return {
      costUsd: pricedRuns > 0 ? roundFinite(costSum, 9) : null,
      totalTokens: tokenRuns > 0 ? Math.round(tokenSum) : null,
      durationMs: durationRuns > 0 ? roundFinite(durationSum, 3) : null,
      pricedRuns,
      totalRuns
    };
  };
  const baseline = aggregate(rows.map((row) => row.baseline));
  const candidate = aggregate(rows.map((row) => row.candidate));
  return {
    baseline,
    candidate,
    delta: {
      costUsd: baseline.costUsd !== null && candidate.costUsd !== null ? roundFinite(candidate.costUsd - baseline.costUsd, 9) : null,
      totalTokens: baseline.totalTokens !== null && candidate.totalTokens !== null ? candidate.totalTokens - baseline.totalTokens : null,
      durationMs: baseline.durationMs !== null && candidate.durationMs !== null ? roundFinite(candidate.durationMs - baseline.durationMs, 3) : null
    }
  };
}

/**
 * Classifies whether the paired score delta across compared rows is within statistical noise (pure).
 * Uses paired per-row differences `d_i = candidate.score - baseline.score`, comparing `|mean(d)|` against
 * `max(minNoiseFloor, zScore * SE(d))`.
 */
export function assessStudioCompareNoise(
  rows: readonly Pick<StudioCompareRow, "baseline" | "candidate">[],
  options: { readonly minNoiseFloor?: number; readonly zScore?: number } = {}
): StudioCompareNoiseAssessment {
  const minFloor = typeof options.minNoiseFloor === "number" && Number.isFinite(options.minNoiseFloor) && options.minNoiseFloor >= 0
    ? options.minNoiseFloor
    : STUDIO_COMPARE_MIN_NOISE_FLOOR;
  const zScore = typeof options.zScore === "number" && Number.isFinite(options.zScore) && options.zScore > 0 ? options.zScore : 1.96;
  const deltas: number[] = [];
  for (const row of rows) {
    if (row.baseline !== null && row.candidate !== null && typeof row.baseline.score === "number" && Number.isFinite(row.baseline.score)
      && typeof row.candidate.score === "number" && Number.isFinite(row.candidate.score)) {
      deltas.push(row.candidate.score - row.baseline.score);
    }
  }
  const n = deltas.length;
  if (n === 0) {
    return {
      withinNoise: true,
      scoreDelta: null,
      noiseFloor: roundFinite(minFloor, 6),
      sampleSize: 0,
      standardError: null,
      reason: "No paired scored rows to distinguish signal from noise."
    };
  }
  const mean = deltas.reduce((sum, delta) => sum + delta, 0) / n;
  const scoreDelta = roundFinite(mean, 6);
  if (n === 1) {
    const noiseFloor = roundFinite(minFloor, 6);
    const withinNoise = Math.abs(mean) <= minFloor + 1e-12;
    return {
      withinNoise,
      scoreDelta,
      noiseFloor,
      sampleSize: 1,
      standardError: null,
      reason: withinNoise
        ? `Score delta ${formatSigned(scoreDelta)} is within the ±${noiseFloor.toFixed(2)} noise floor across 1 row.`
        : `Score delta ${formatSigned(scoreDelta)} exceeds the ±${noiseFloor.toFixed(2)} floor on 1 row.`
    };
  }
  const variance = deltas.reduce((sum, delta) => sum + (delta - mean) ** 2, 0) / (n - 1);
  const se = Math.sqrt(variance / n);
  const margin = Math.max(minFloor, zScore * se);
  const noiseFloor = roundFinite(margin, 6);
  const standardError = roundFinite(se, 6);
  const withinNoise = Math.abs(mean) <= margin + 1e-12;
  return {
    withinNoise,
    scoreDelta,
    noiseFloor,
    sampleSize: n,
    standardError,
    reason: withinNoise
      ? `Score delta ${formatSigned(scoreDelta)} is within noise (±${noiseFloor.toFixed(3)} across ${n} rows, SE ${standardError.toFixed(3)}).`
      : `Score delta ${formatSigned(scoreDelta)} exceeds noise (±${noiseFloor.toFixed(3)} across ${n} rows, SE ${standardError.toFixed(3)}).`
  };
}

function formatSigned(value: number): string {
  const fixed = value.toFixed(3);
  return value >= 0 ? `+${fixed}` : fixed;
}
