import { createId, nowIso } from "./id.js";
import type { JsonObject } from "./types.js";

/**
 * Experimentation component (`omega-experiment/v0`).
 *
 * The play/science instinct: when stuck, generate variant approaches, run them (in simulation by
 * default — no live risk), measure against a goal, and RETAIN the winner as a governed, reversible
 * update. Variation → selection → retention — the engine of evolution and learning, as a first-class
 * governed loop.
 *
 * Design constraints honored:
 *   - FAIL-CLOSED: an empty variant set is blocked immediately (nothing to experiment with).
 *   - No regression promoted: a winner is only proposed when its score beats the supplied baseline
 *     by MORE THAN `baselineMargin` (strict: a gain equal to the margin does not clear it, so the
 *     default margin 0 still requires a real gain). If no variant clears the bar, no retain proposal
 *     is emitted.
 *   - Reversible proposals: the retain proposal is `applied: false` and carries a `rollbackRef`
 *     (the baseline variant id) so a caller can always revert.
 *   - Pure orchestration: the evaluator is injected — the module is deterministic and testable
 *     without any model or runtime dependency.
 *   - Deterministic tie-break: when two variants share the highest score, the one with the lower
 *     lexicographic id wins (stable across re-runs).
 */

export const OMEGA_EXPERIMENT_PROTOCOL = "omega-experiment/v0" as const;

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

/**
 * An opaque candidate: a prompt, policy, or tool-strategy descriptor.
 * The content is intentionally untyped so the protocol is framework-agnostic.
 */
export interface ExperimentVariant {
  /** Stable identifier for this variant (used for tie-break + rollback ref). */
  readonly id: string;
  /** Human-readable label. */
  readonly name?: string;
  /** The descriptor the evaluator will receive. */
  readonly descriptor: JsonObject;
  /** Free-form data kept with the variant. The evaluator receives the whole variant, so it can read it; the experiment does not. */
  readonly metadata?: JsonObject;
}

/** Per-variant result produced by the injected evaluator. */
export interface ExperimentVariantResult {
  readonly variant: ExperimentVariant;
  /** Numeric score on any scale — the experiment only compares relative to baseline. */
  readonly score: number;
  /** Whether the variant passed any internal thresholds the evaluator enforces. */
  readonly passed: boolean;
  /** Free-form notes the evaluator wants to surface. */
  readonly notes?: string;
  readonly metadata?: JsonObject;
}

/**
 * A governed retain proposal: the winning variant packaged as a reversible, never-auto-applied
 * update recommendation.
 */
export interface ExperimentRetainProposal {
  readonly protocol: typeof OMEGA_EXPERIMENT_PROTOCOL;
  readonly id: string;
  /** The experiment that produced this proposal. */
  readonly experimentId: string;
  /** The winning variant. */
  readonly winner: ExperimentVariant;
  /** Score the winner achieved. */
  readonly winnerScore: number;
  /** Improvement over baseline (absolute). */
  readonly improvement: number;
  /**
   * Rollback reference: the id of the baseline variant. A caller that applies this proposal
   * can always revert by reinstating the variant with this id.
   */
  readonly rollbackRef: string;
  /** Always false — proposals are NEVER auto-applied. */
  readonly applied: false;
  readonly createdAt: string;
  readonly metadata?: JsonObject;
}

/** Full output of a `runExperiment` call. */
export interface ExperimentResult {
  readonly protocol: typeof OMEGA_EXPERIMENT_PROTOCOL;
  readonly id: string;
  readonly goal: string;
  /** All per-variant results in the order they were evaluated. */
  readonly variantResults: readonly ExperimentVariantResult[];
  /** The best-scoring variant (deterministic tie-break). */
  readonly winner: ExperimentVariant;
  readonly winnerScore: number;
  readonly baselineScore: number;
  /**
   * Retain proposal when the winner beats the baseline by more than `baselineMargin`
   * (`winnerScore - baselineScore > baselineMargin`). Absent when no variant clears the bar.
   */
  readonly retainProposal: ExperimentRetainProposal | undefined;
  readonly blockedReason: undefined;
  readonly createdAt: string;
  readonly metadata?: JsonObject;
}

/** Returned when the experiment cannot run (fail-closed). */
export interface ExperimentBlocked {
  readonly protocol: typeof OMEGA_EXPERIMENT_PROTOCOL;
  readonly id: string;
  readonly goal: string;
  readonly blockedReason: string;
  readonly variantResults: undefined;
  readonly winner: undefined;
  readonly winnerScore: undefined;
  readonly baselineScore: undefined;
  readonly retainProposal: undefined;
  readonly createdAt: string;
}

export type ExperimentOutcome = ExperimentResult | ExperimentBlocked;

// ---------------------------------------------------------------------------
// Injected evaluator contract
// ---------------------------------------------------------------------------

/**
 * An evaluator that scores a single variant against a goal.
 * Inject a deterministic/simulation one for tests; inject a real model call for production.
 */
export type VariantEvaluator = (
  variant: ExperimentVariant,
  goal: string
) => ExperimentVariantResult | Promise<ExperimentVariantResult>;

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export interface RunExperimentInput {
  /** What success looks like — passed to the evaluator and embedded in the result. */
  readonly goal: string;
  /** The set of candidate approaches to compare. Must be non-empty (fail-closed). */
  readonly variants: readonly ExperimentVariant[];
  /** The evaluator that runs and scores each variant. */
  readonly evaluator: VariantEvaluator;
  /**
   * A baseline variant to compare the winner against.
   * If omitted, a synthetic zero-score baseline is used (so a winner clears the margin when its
   * score is greater than `baselineMargin`: with the default 0, any positive score).
   */
  readonly baseline?: ExperimentVariant;
  /**
   * The improvement over baseline a retain proposal must EXCEED (strict `>`): a winner that beats
   * the baseline by exactly this margin gets no proposal. Defaults to 0 (any positive improvement
   * triggers a proposal; a tie with the baseline does not).
   */
  readonly baselineMargin?: number;
  /** Free-form data copied onto the `ExperimentResult` and onto its retain proposal. A blocked experiment does not carry it. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Core function
// ---------------------------------------------------------------------------

/**
 * Run an experiment: evaluate each variant, select the best-scoring winner
 * (deterministic tie-break), and return a governed retain proposal when the winner
 * beats the baseline by more than `baselineMargin`.
 *
 * FAIL-CLOSED: returns an `ExperimentBlocked` when `variants` is empty.
 *
 * With `input.repeats` above 1, the evaluator scores each variant, and the baseline, that many times; each
 * result is the mean of its runs (see `ExperimentVariantResult.repeats` and `samples`), and the winner and
 * the margin are judged on those means.
 *
 * @throws Error - When `repeats` is not a positive integer.
 */
export async function runExperiment(input: RunExperimentInput): Promise<ExperimentOutcome> {
  const repeats = experimentRepeats(input.repeats);
  const experimentId = createId("exp");
  const createdAt = nowIso();
  const { goal, variants, evaluator, metadata } = input;
  const baselineMargin = input.baselineMargin ?? 0;
  if (typeof baselineMargin !== "number" || !Number.isFinite(baselineMargin)) {
    throw new Error(`Experiment baselineMargin must be a finite number; got ${String(baselineMargin)}.`);
  }

  // Fail-closed guard — nothing to experiment with.
  if (variants.length === 0) {
    const blocked: ExperimentBlocked = {
      protocol: OMEGA_EXPERIMENT_PROTOCOL,
      id: experimentId,
      goal,
      blockedReason: "No variants supplied — cannot run an experiment with an empty variant set.",
      variantResults: undefined,
      winner: undefined,
      winnerScore: undefined,
      baselineScore: undefined,
      retainProposal: undefined,
      createdAt
    };
    return blocked;
  }

  // Evaluate all variants (sequentially to keep results deterministic by arrival order).
  const variantResults: ExperimentVariantResult[] = [];
  for (const variant of variants) {
    const result = await evaluateVariant(evaluator, variant, goal, repeats);
    variantResults.push(result);
  }

  // Evaluate the baseline (if supplied) to get its score; otherwise treat it as zero.
  let baselineScore = 0;
  let baselineRepeats: EvalCaseRepeatStats | undefined;
  let baselineId: string;
  if (input.baseline) {
    const baselineResult = await evaluateVariant(evaluator, input.baseline, goal, repeats);
    baselineScore = baselineResult.score;
    baselineRepeats = baselineResult.repeats;
    baselineId = input.baseline.id;
  } else {
    // Synthetic baseline: use a stable sentinel id for the rollback ref.
    baselineId = "baseline_synthetic";
  }

  // Select winner: highest score, deterministic tie-break = lower lexicographic id.
  let winner: ExperimentVariantResult = variantResults[0]!;
  for (let i = 1; i < variantResults.length; i++) {
    const candidate = variantResults[i]!;
    if (
      candidate.score > winner.score ||
      (candidate.score === winner.score && candidate.variant.id < winner.variant.id)
    ) {
      winner = candidate;
    }
  }

  const improvement = winner.score - baselineScore;
  if (!Number.isFinite(improvement)) {
    throw new Error(`Experiment improvement over baseline must be a finite number; got ${String(improvement)}.`);
  }

  // Retain proposal: only when the winner clears the baseline margin with finite scores.
  let retainProposal: ExperimentRetainProposal | undefined;
  if (Number.isFinite(winner.score) && Number.isFinite(baselineScore) && improvement > baselineMargin) {
    retainProposal = {
      protocol: OMEGA_EXPERIMENT_PROTOCOL,
      id: createId("retain"),
      experimentId,
      winner: winner.variant,
      winnerScore: winner.score,
      improvement,
      rollbackRef: baselineId,
      applied: false,
      createdAt,
      ...(metadata !== undefined ? { metadata } : {})
    };
  }

  const result: ExperimentResult = {
    protocol: OMEGA_EXPERIMENT_PROTOCOL,
    id: experimentId,
    goal,
    variantResults,
    winner: winner.variant,
    winnerScore: winner.score,
    baselineScore,
    ...(baselineRepeats !== undefined ? { baselineRepeats } : {}),
    retainProposal,
    blockedReason: undefined,
    createdAt,
    ...(metadata !== undefined ? { metadata } : {})
  };
  return result;
}

// ---------------------------------------------------------------------------
// Guard helpers
// ---------------------------------------------------------------------------

/** Type-guard: outcome was blocked (empty variants). */
export function isExperimentBlocked(outcome: ExperimentOutcome): outcome is ExperimentBlocked {
  return outcome.blockedReason !== undefined;
}

/** Type-guard: outcome has a retain proposal. */
export function hasRetainProposal(outcome: ExperimentOutcome): outcome is ExperimentResult & {
  retainProposal: ExperimentRetainProposal;
} {
  return !isExperimentBlocked(outcome) && outcome.retainProposal !== undefined;
}

// ---------------------------------------------------------------------------
// Summarizer
// ---------------------------------------------------------------------------

export interface ExperimentSummary {
  readonly protocol: typeof OMEGA_EXPERIMENT_PROTOCOL;
  readonly experimentId: string;
  readonly goal: string;
  readonly variantCount: number;
  readonly winnerId: string;
  readonly winnerName: string | undefined;
  readonly winnerScore: number;
  readonly baselineScore: number;
  readonly improvement: number;
  readonly retained: boolean;
  readonly blocked: boolean;
  readonly blockedReason: string | undefined;
}

/**
 * Produce a concise summary of an experiment outcome for logs and audit surfaces.
 */
export function summarizeExperiment(outcome: ExperimentOutcome): ExperimentSummary {
  if (isExperimentBlocked(outcome)) {
    return {
      protocol: OMEGA_EXPERIMENT_PROTOCOL,
      experimentId: outcome.id,
      goal: outcome.goal,
      variantCount: 0,
      winnerId: "",
      winnerName: undefined,
      winnerScore: 0,
      baselineScore: 0,
      improvement: 0,
      retained: false,
      blocked: true,
      blockedReason: outcome.blockedReason
    };
  }

  const repeats = outcome.variantResults[0]?.repeats?.runs;
  return {
    protocol: OMEGA_EXPERIMENT_PROTOCOL,
    experimentId: outcome.id,
    goal: outcome.goal,
    variantCount: outcome.variantResults.length,
    winnerId: outcome.winner.id,
    winnerName: outcome.winner.name,
    winnerScore: outcome.winnerScore,
    baselineScore: outcome.baselineScore,
    improvement: outcome.winnerScore - outcome.baselineScore,
    retained: outcome.retainProposal !== undefined,
    blocked: false,
    blockedReason: undefined,
    ...(repeats !== undefined ? { repeats } : {})
  };
}

// ---------------------------------------------------------------------------
// Repeats
// ---------------------------------------------------------------------------

// The fields repeats add, merged into the interfaces above.
export interface RunExperimentInput {
  /**
   * How many times the evaluator scores each variant and the baseline. Above 1, each result's `score` is
   * the mean of its runs, it passes only when every run passed, and it carries `repeats` (pass rate, mean
   * and standard deviation of the score, as `EvalRunner.runSuite` records them) and `samples` (one result
   * per run). Use it with an evaluator whose scores vary, such as a model call, before you trust a small
   * difference.
   *
   * @default 1
   */
  readonly repeats?: number;
}

export interface ExperimentVariantResult {
  /** Set when the experiment ran with `repeats` above 1: the pass rate and score spread over the runs. */
  readonly repeats?: EvalCaseRepeatStats;
  /**
   * Set when the experiment ran with `repeats` above 1: one result per run, in run order. The result's
   * own notes and metadata are those of its first failing run, else its first run.
   */
  readonly samples?: readonly ExperimentVariantResult[];
  /** On a sample of a repeated variant: which run it is, from 1. */
  readonly repeat?: number;
}

export interface ExperimentResult {
  /** Set when the experiment ran with `repeats` above 1 and a baseline: its pass rate and score spread. */
  readonly baselineRepeats?: EvalCaseRepeatStats;
}

export interface ExperimentSummary {
  /** Set when the experiment ran with `repeats` above 1: how many times each variant was scored. */
  readonly repeats?: number;
}

function experimentRepeats(value: number | undefined): number {
  const repeats = value ?? 1;
  if (!Number.isInteger(repeats) || repeats < 1) {
    throw new Error(`Experiment repeats must be a positive integer; got ${String(repeats)}.`);
  }
  return repeats;
}

function assertFiniteScore(variant: ExperimentVariant, score: unknown): void {
  if (typeof score !== "number" || !Number.isFinite(score)) {
    throw new Error(`Evaluator returned a non-finite score (${String(score)}) for variant ${JSON.stringify(variant.id)}.`);
  }
}

/** Scores one variant once, or `repeats` times in a row and aggregates the runs. */
async function evaluateVariant(
  evaluator: VariantEvaluator,
  variant: ExperimentVariant,
  goal: string,
  repeats: number
): Promise<ExperimentVariantResult> {
  if (repeats === 1) {
    const result = await evaluator(variant, goal);
    assertFiniteScore(variant, result.score);
    return result;
  }
  const samples: ExperimentVariantResult[] = [];
  for (let repeat = 1; repeat <= repeats; repeat += 1) {
    const sample = await evaluator(variant, goal);
    assertFiniteScore(variant, sample.score);
    samples.push({ ...sample, repeat });
  }
  const aggregated = aggregateRepeatedRuns(samples);
  assertFiniteScore(variant, aggregated.score);
  return aggregated;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { aggregateRepeatedRuns, type EvalCaseRepeatStats } from "./eval-repeats.js";
