import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-adaptation-promotion-gate/v0` is the model-learning rail's safety gate: a selective
 * adaptation (a new prompt, policy, tool, memory, or — eventually — model/adapter change) is
 * promoted ONLY if it improves on a HELD-OUT eval set without forgetting (no task that used to
 * pass may now fail). It consumes the held-out split (`weakTaskCohortHoldoutSplit`): you run the
 * baseline and the candidate on the holdout tasks, hand their pass/fail results here, and this
 * decides promote vs reject — never train-and-evaluate on the same data, never silently regress.
 *
 * Pure + deterministic: a function of the two result maps + thresholds, so the promote/reject
 * decision is auditable and reproducible. No model call, no training here — this is the GATE,
 * the foundations-first guardrail that must exist before any weight-update step is wired.
 */
export const OMEGA_ADAPTATION_PROMOTION_GATE_PROTOCOL = "omega-adaptation-promotion-gate/v0" as const;

export type OmegaAdaptationPromotionDecision = "promote" | "reject";

export interface OmegaHoldoutResult extends OmegaHoldoutRepeatScores {
  readonly passed: boolean;
  readonly score?: number; // from 0 to 1; a non-empty `scores` takes its place
}

export interface OmegaAdaptationPromotionGate extends OmegaAdaptationPromotionScoreEvidence, OmegaAdaptationPromotionInvalidScoreEvidence {
  readonly protocol: typeof OMEGA_ADAPTATION_PROMOTION_GATE_PROTOCOL;
  readonly gateId: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly candidateLabel?: string;
  readonly decision: OmegaAdaptationPromotionDecision;
  readonly comparedTasks: number;
  readonly improved: readonly string[];
  readonly regressed: readonly string[];
  readonly unchanged: readonly string[];
  /** Task ids present on only one side (holdout sets should match; surfaced for transparency). */
  readonly unmatched: readonly string[];
  readonly netImprovement: number;
  readonly maxRegressions: number;
  readonly minNetImprovement: number;
  readonly reasons: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateOmegaAdaptationPromotionGateInput extends OmegaAdaptationPromotionScoreThresholds {
  /** baseline (current) results on the holdout: taskId -> result. */
  readonly baseline: Record<string, OmegaHoldoutResult>;
  /** candidate (adapted) results on the SAME holdout: taskId -> result. */
  readonly candidate: Record<string, OmegaHoldoutResult>;
  /** Max tasks allowed to regress (passed→failed). Default 0 (strict anti-forgetting). */
  readonly maxRegressions?: number;
  /** Minimum net (improved − regressed) required to promote. Default 1. */
  readonly minNetImprovement?: number;
  readonly candidateLabel?: string;
  readonly at?: string;
  readonly gateId?: string;
  readonly metadata?: JsonObject;
}

/**
 * Decide whether to promote an adaptation candidate. On the tasks present in BOTH result maps:
 * improved = was failing, now passing; regressed = was passing, now failing (anti-forgetting
 * violation); unchanged = neither. Scores (0 to 1) are compared per task as `compareOmegaHoldoutTasks` describes; a score outside 0 to 1 rejects.
 * Promote iff at least one task was compared AND regressions ≤ maxRegressions AND net ≥ minNetImprovement.
 */
export function createOmegaAdaptationPromotionGate(
  input: CreateOmegaAdaptationPromotionGateInput
): OmegaAdaptationPromotionGate {
  for (const side of ["baseline", "candidate"] as const) {
    for (const [taskId, result] of Object.entries(input[side])) {
      if (result == null || !Object.hasOwn(result, "passed") || typeof result.passed !== "boolean") {
        throw new TypeError(`${side}: task ${taskId}: passed must be true or false`);
      }
    }
  }

  const maxRegressions = Math.max(0, input.maxRegressions ?? 0);
  const minNetImprovement = input.minNetImprovement ?? 1;

  const baselineIds = new Set(Object.keys(input.baseline));
  const candidateIds = new Set(Object.keys(input.candidate));
  const common = [...baselineIds].filter((id) => candidateIds.has(id)).sort();
  const unmatched = [...new Set([...baselineIds, ...candidateIds])].filter((id) => !(baselineIds.has(id) && candidateIds.has(id))).sort();

  // Each task on both sides: improved / regressed / unchanged by pass or fail. A task scored on both sides
  // also regresses on a mean that falls too far or runs that vary too much; a task scored on one side
  // only regresses unless allowOneSidedScores. A score that is not finite throws; one outside 0 to 1 rejects.
  const scoring = compareHoldoutTasksRejectingOutOfRangeScores(input, common);
  const improved: string[] = scoring.improved;
  const regressed: string[] = scoring.regressed;
  const unchanged: string[] = scoring.unchanged;
  // Pass to fail is a regression whatever the scores say. Unscored results add no score fields.
  const scoreEvidence = scoring.evidence;

  const netImprovement = improved.length - regressed.length;
  // With no task on both sides there is no evidence either way: never promote on an empty comparison.
  const decision: OmegaAdaptationPromotionDecision =
    common.length > 0 && regressed.length <= maxRegressions && netImprovement >= minNetImprovement && scoreEvidence.invalidScoreTasks === undefined ? "promote" : "reject";

  const reasons: string[] = [
    `${common.length} holdout tasks compared: ${improved.length} improved, ${regressed.length} regressed, ${unchanged.length} unchanged (net ${netImprovement})`
  ].concat(scoring.reasons);
  if (common.length === 0) {
    reasons.push("no holdout task is present on both sides, so nothing was compared");
  }
  if (decision === "reject") {
    if (regressed.length > maxRegressions) reasons.push(`${regressed.length} regressions exceed the ${maxRegressions} allowed (anti-forgetting)`);
    if (netImprovement < minNetImprovement) reasons.push(`net improvement ${netImprovement} < required ${minNetImprovement}`);
  }
  if (unmatched.length > 0) reasons.push(`${unmatched.length} task(s) present on only one side (holdout mismatch)`);

  const shape = cleanObject({
    protocol: OMEGA_ADAPTATION_PROMOTION_GATE_PROTOCOL,
    ...(input.candidateLabel !== undefined ? { candidateLabel: input.candidateLabel } : {}),
    decision,
    comparedTasks: common.length,
    improved,
    regressed,
    unchanged,
    unmatched,
    netImprovement,
    maxRegressions,
    minNetImprovement,
    ...scoreEvidence,
    reasons,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
  const fingerprint = stableFingerprint(shape as JsonValue);

  return cleanObject<OmegaAdaptationPromotionGate>({
    ...(shape as JsonObject),
    gateId: input.gateId ?? `adaptation-promotion-${fingerprint.slice(0, 16)}`,
    fingerprint,
    at: input.at ?? nowIso()
  });
}

export function omegaAdaptationPromotionGateToJson(gate: OmegaAdaptationPromotionGate): JsonObject {
  return cleanObject(gate);
}

export function summarizeOmegaAdaptationPromotionGate(gate: OmegaAdaptationPromotionGate): JsonObject {
  return cleanObject({
    protocol: gate.protocol,
    gateId: gate.gateId,
    decision: gate.decision,
    comparedTasks: gate.comparedTasks,
    improved: gate.improved.length,
    regressed: gate.regressed.length,
    netImprovement: gate.netImprovement
  });
}

export function isOmegaAdaptationPromotionGate(value: unknown): value is OmegaAdaptationPromotionGate {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_ADAPTATION_PROMOTION_GATE_PROTOCOL &&
    typeof value.fingerprint === "string" &&
    (value.decision === "promote" || value.decision === "reject")
  );
}

export function parseOmegaAdaptationPromotionGate(value: unknown): OmegaAdaptationPromotionGate {
  if (!isOmegaAdaptationPromotionGate(value)) {
    throw new Error("Value is not a valid omega-adaptation-promotion-gate/v0 artifact.");
  }
  return value;
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Score-aware comparison: per task, the mean score over repeated runs and its spread
// ---------------------------------------------------------------------------

/** Repeated runs of one held-out task, one score per run. */
export interface OmegaHoldoutRepeatScores {
  /**
   * One score per repeated run of the task, each from 0 to 1. When non-empty it is used instead of
   * `score`: the gate compares the mean over the runs and, with two runs or more, bounds the
   * candidate's variance across them.
   */
  readonly scores?: readonly number[];
}

/** The score options of {@link createOmegaAdaptationPromotionGate}. Scores are on 0 to 1. */
export interface OmegaAdaptationPromotionScoreThresholds {
  /**
   * How far the candidate's mean score on a task may fall below the baseline's before the task counts
   * as regressed. Absolute, on the 0 to 1 score scale. Default 0.05.
   */
  readonly scoreTolerance?: number;
  /**
   * The largest variance the candidate's scores on a task may have across two or more repeated runs;
   * above it the task counts as regressed. Default 0.05. The default applies only to runs that include
   * a score other than 0 or 1: for runs scored 0 or 1 the variance is p(1 - p), fixed by the mean the
   * gate already compares, so a default bound would only reject a flaky pass. A value you set applies
   * to every task with two runs or more.
   */
  readonly maxScoreVariance?: number;
  /**
   * A task scored on one side only counts as regressed by default, so dropping the scores cannot skip
   * the score check. Set true to compare such a task by pass or fail instead. Either way the task is
   * listed in `oneSidedScoreTasks` and named in the reasons.
   */
  readonly allowOneSidedScores?: boolean;
}

/** One task compared by score: the mean and population variance of each side's runs, and the outcome. */
export type OmegaHoldoutScoreComparison = {
  readonly taskId: string;
  readonly baselineMean: number;
  readonly candidateMean: number;
  readonly baselineVariance: number;
  readonly candidateVariance: number;
  readonly baselineRuns: number;
  readonly candidateRuns: number;
  /**
   * Whether the variance bound was applied: false when the candidate has one run, or when its runs are
   * all 0 or 1 and no `maxScoreVariance` was set.
   */
  readonly varianceAssessed: boolean;
  readonly outcome: "improved" | "regressed" | "unchanged";
};

/** The score part of a gate record. Present only when a task was compared by score or scored on one side. */
export interface OmegaAdaptationPromotionScoreEvidence {
  /** The tolerance the gate applied to the change in mean score. */
  readonly scoreTolerance?: number;
  /** The bound the gate applied to the candidate's score variance. */
  readonly maxScoreVariance?: number;
  /** Every task compared by score, in task-id order. */
  readonly scoreComparisons?: readonly OmegaHoldoutScoreComparison[];
  /** Tasks on both sides with a score on one side only, in task-id order. */
  readonly oneSidedScoreTasks?: readonly string[];
  /** Whether those tasks were compared by pass or fail (true) or counted as regressed (false). */
  readonly allowOneSidedScores?: boolean;
}

const DEFAULT_SCORE_TOLERANCE = 0.05;
const DEFAULT_MAX_SCORE_VARIANCE = 0.05;
/** Keeps a boundary value (a drop of exactly the tolerance) on the allowed side despite float rounding. */
const SCORE_EPSILON = 1e-9;

interface OmegaHoldoutTaskComparison {
  readonly improved: string[];
  readonly regressed: string[];
  readonly unchanged: string[];
  readonly reasons: string[];
  readonly evidence: OmegaAdaptationPromotionScoreEvidence;
}

/**
 * Classify each common task. Pass to fail is always a regression; fail to pass is an improvement
 * unless the scores make it a regression. A task with a score on both sides is also a regression when
 * the candidate's mean falls below the baseline's by more than `scoreTolerance`, or, over two runs or
 * more, its variance exceeds `maxScoreVariance`. A higher score alone never counts as an improvement:
 * scores are a condition on promotion, not a source of it. A task scored on one side only is a
 * regression unless `allowOneSidedScores`, which compares it by pass or fail. A task scored on neither
 * side is compared by pass or fail alone.
 */
function compareOmegaHoldoutTasks(
  input: CreateOmegaAdaptationPromotionGateInput,
  common: readonly string[]
): OmegaHoldoutTaskComparison {
  const samples = { baseline: new Map<string, readonly number[]>(), candidate: new Map<string, readonly number[]>() };
  for (const side of ["baseline", "candidate"] as const) {
    for (const [taskId, result] of Object.entries(input[side])) {
      const taskSamples = holdoutScoreSamples(side, taskId, result);
      if (taskSamples !== undefined) samples[side].set(taskId, taskSamples);
    }
  }
  const scoreTolerance = scoreThreshold(input.scoreTolerance, DEFAULT_SCORE_TOLERANCE);
  const maxScoreVariance = scoreThreshold(input.maxScoreVariance, DEFAULT_MAX_SCORE_VARIANCE);
  const varianceSet = typeof input.maxScoreVariance === "number" && !Number.isNaN(input.maxScoreVariance);
  const allowOneSidedScores = input.allowOneSidedScores === true;

  const improved: string[] = [];
  const regressed: string[] = [];
  const unchanged: string[] = [];
  const reasons: string[] = [];
  const scoreComparisons: OmegaHoldoutScoreComparison[] = [];
  const oneSidedScoreTasks: string[] = [];
  const singleRun: string[] = [];
  const zeroOrOneOnly: string[] = [];
  for (const id of common) {
    const before = input.baseline[id]!.passed;
    const after = input.candidate[id]!.passed;
    const passRegressed = before && !after;
    const passImproved = !before && after;
    const baselineSamples = samples.baseline.get(id);
    const candidateSamples = samples.candidate.get(id);
    if (baselineSamples === undefined || candidateSamples === undefined) {
      if (baselineSamples !== undefined || candidateSamples !== undefined) {
        // A score on one side only: never a silent fall back to pass or fail.
        oneSidedScoreTasks.push(id);
        const scoredSide = baselineSamples !== undefined ? "baseline" : "candidate";
        const handling = allowOneSidedScores ? "compared by pass or fail (allowOneSidedScores)" : "counted as regressed";
        reasons.push(`task ${id}: scored on the ${scoredSide} only, so its score was not compared; ${handling}`);
        if (!allowOneSidedScores) {
          regressed.push(id);
          continue;
        }
      }
      if (passImproved) improved.push(id);
      else if (passRegressed) regressed.push(id);
      else unchanged.push(id);
      continue;
    }
    const base = scoreStats(baselineSamples);
    const cand = scoreStats(candidateSamples);
    const delta = cand.mean - base.mean;
    const worse = delta < -scoreTolerance - SCORE_EPSILON;
    // One run has no spread to measure; runs scored 0 or 1 only meet an explicit bound (see maxScoreVariance).
    const varianceAssessed = candidateSamples.length >= 2 && (varianceSet || !candidateSamples.every(isZeroOrOne));
    if (candidateSamples.length < 2) singleRun.push(id);
    else if (!varianceAssessed) zeroOrOneOnly.push(id);
    const unstable = varianceAssessed && cand.variance > maxScoreVariance + SCORE_EPSILON;
    const outcome: OmegaHoldoutScoreComparison["outcome"] =
      passRegressed || worse || unstable ? "regressed" : passImproved ? "improved" : "unchanged";
    if (outcome === "improved") improved.push(id);
    else if (outcome === "regressed") regressed.push(id);
    else unchanged.push(id);
    scoreComparisons.push({
      taskId: id,
      baselineMean: roundScore(base.mean),
      candidateMean: roundScore(cand.mean),
      baselineVariance: roundScore(base.variance),
      candidateVariance: roundScore(cand.variance),
      baselineRuns: baselineSamples.length,
      candidateRuns: candidateSamples.length,
      varianceAssessed,
      outcome
    });
    if (worse) {
      reasons.push(
        `task ${id}: candidate mean score ${roundScore(cand.mean)} is below the baseline's ${roundScore(base.mean)} by more than the ${scoreTolerance} tolerance`
      );
    }
    if (unstable) {
      reasons.push(
        `task ${id}: candidate score variance ${roundScore(cand.variance)} over ${candidateSamples.length} run(s) exceeds the ${maxScoreVariance} allowed`
      );
    }
  }
  if (varianceSet && singleRun.length > 0) {
    reasons.push(`variance not assessed on ${singleRun.length} task(s) with one candidate run: ${singleRun.join(", ")}`);
  }
  if (zeroOrOneOnly.length > 0) {
    reasons.push(
      `variance not assessed on ${zeroOrOneOnly.length} task(s) scored only 0 or 1 (the default bound applies to other scores): ${zeroOrOneOnly.join(", ")}`
    );
  }
  const oneSidedEvidence: OmegaAdaptationPromotionScoreEvidence =
    oneSidedScoreTasks.length > 0 ? { oneSidedScoreTasks, allowOneSidedScores } : {};
  if (scoreComparisons.length === 0) return { improved, regressed, unchanged, reasons, evidence: oneSidedEvidence };
  reasons.unshift(
    `${scoreComparisons.length} task(s) compared by mean score (tolerance ${scoreTolerance}, max variance ${maxScoreVariance})`
  );
  return {
    improved,
    regressed,
    unchanged,
    reasons,
    evidence: { scoreTolerance, maxScoreVariance, scoreComparisons, ...oneSidedEvidence }
  };
}

/**
 * A task's score samples: `scores` when non-empty, else `score`, else none. Throws on a value that is not
 * a finite number. A value outside 0 to 1 gives none: the caller rejects the gate on it instead.
 */
function holdoutScoreSamples(
  side: "baseline" | "candidate",
  taskId: string,
  result: OmegaHoldoutResult
): readonly number[] | undefined {
  const score: unknown = result.score;
  if (score != null && !isFiniteNumber(score)) {
    throw new TypeError(`${side}: task ${taskId}: score must be a finite number`);
  }
  const scores: unknown = result.scores;
  if (scores != null && !(Array.isArray(scores) && scores.every(isFiniteNumber))) {
    throw new TypeError(`${side}: task ${taskId}: scores must be an array of finite numbers`);
  }
  if (isFiniteNumber(score) && !isUnitScore(score)) {
    return undefined; // see compareHoldoutTasksRejectingOutOfRangeScores
  }
  if (Array.isArray(scores) && !scores.every(isUnitScore)) {
    return undefined;
  }
  if (Array.isArray(scores) && scores.length > 0) return scores as number[];
  return isFiniteNumber(score) ? [score] : undefined;
}

function scoreStats(samples: readonly number[]): { readonly mean: number; readonly variance: number } {
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  const variance = samples.reduce((sum, value) => sum + (value - mean) ** 2, 0) / samples.length;
  return { mean, variance };
}

/** A threshold from the gate input: below 0 counts as 0, absent or NaN takes the default. */
function scoreThreshold(value: number | undefined, fallback: number): number {
  return typeof value === "number" && !Number.isNaN(value) ? Math.max(0, value) : fallback;
}

/** Rounds away float noise (0.7000000000000001) in the recorded values; comparisons use the exact ones. */
function roundScore(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A score on the gate's scale: a finite number from 0 to 1. */
function isUnitScore(value: unknown): boolean {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function isZeroOrOne(value: number): boolean {
  return value === 0 || value === 1;
}

// ---------------------------------------------------------------------------
// A score outside 0 to 1: a rejection with a record, not a throw
// ---------------------------------------------------------------------------

/** The out-of-range part of a gate record. Present only when a score was outside 0 to 1. */
export interface OmegaAdaptationPromotionInvalidScoreEvidence {
  /**
   * Tasks with a finite `score`, or a `scores` value, outside 0 to 1 on either side, in task-id order. Any
   * such task rejects the candidate. It is not compared by score; a task on both sides counts as regressed.
   * The reasons name each task and side.
   */
  readonly invalidScoreTasks?: readonly string[];
}

/**
 * {@link compareOmegaHoldoutTasks}, with a finite score outside 0 to 1 turned into a rejection instead of a
 * throw, so results on another scale (an evaluator scoring 0 to 100, say) still leave a gate record. A value
 * that is not a finite number, or a `scores` that is not a list of them, still throws.
 */
function compareHoldoutTasksRejectingOutOfRangeScores(
  input: CreateOmegaAdaptationPromotionGateInput,
  common: readonly string[]
): OmegaHoldoutTaskComparison & {
  readonly evidence: OmegaAdaptationPromotionScoreEvidence & OmegaAdaptationPromotionInvalidScoreEvidence;
} {
  // taskId -> one reason per side and field, baseline first, then candidate; `score` before `scores`.
  const invalid = new Map<string, string[]>();
  for (const side of ["baseline", "candidate"] as const) {
    for (const [taskId, result] of Object.entries(input[side])) {
      for (const field of ["score", "scores"] as const) {
        const raw: unknown = result[field];
        const values = (Array.isArray(raw) ? (raw as unknown[]) : [raw]).filter((value) => isFiniteNumber(value) && !isUnitScore(value));
        if (values.length === 0) continue;
        const what = field === "score" ? "score is" : "scores include a value";
        const taskReasons = invalid.get(taskId) ?? [];
        taskReasons.push(`task ${taskId}: ${side} ${what} outside 0 to 1 (${values.join(", ")}); the gate rejects`);
        invalid.set(taskId, taskReasons);
      }
    }
  }
  if (invalid.size === 0) return compareOmegaHoldoutTasks(input, common);
  // Throws first on any value that is not a finite number, whichever task it is on.
  const scoring = compareOmegaHoldoutTasks(input, common.filter((id) => !invalid.has(id)));
  const invalidScoreTasks = [...invalid.keys()].sort();
  return {
    ...scoring,
    regressed: [...scoring.regressed, ...common.filter((id) => invalid.has(id))].sort(),
    reasons: [...scoring.reasons, ...invalidScoreTasks.flatMap((id) => invalid.get(id) ?? [])],
    evidence: { ...scoring.evidence, invalidScoreTasks }
  };
}
