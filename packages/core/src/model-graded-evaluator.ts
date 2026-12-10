import { createHash } from "node:crypto";
import type { OmegaWeakTaskDatasetRow } from "./learning-dataset.js";
import type { OmegaHoldoutResult } from "./adaptation-promotion-gate.js";
import type { OmegaSelfLearningLoopEvaluator } from "./self-learning-loop.js";

/**
 * `omega-model-graded-evaluator/v0` replaces the echo tag (`metadata.echoEval`) used as a
 * grader in the self-learning loop with a REAL, deterministic holdout evaluator that produces
 * an actual pass-rate, per-row scores, and a measurable baseline-vs-candidate delta.
 *
 * Design:
 *   - Deterministic string grader (exact-match + normalized similarity) is the DEFAULT scorer:
 *     no model call, no spend, reproducible.
 *   - A real LLM-judge port is injectable (one-line swap) so the owner can opt into model spend
 *     without changing the loop contract.
 *   - The evaluator satisfies `OmegaSelfLearningLoopEvaluator` exactly: the loop calls it twice
 *     (baseline model + candidate model) on the same held-out rows and feeds the results into
 *     `createOmegaAdaptationPromotionGate`.
 *
 * Pass-rate semantics:
 *   Blank answers always fail with score 0. Otherwise a row passes when `score >= passThreshold`
 *   (default 0.8). Score is the maximum of:
 *     1. Exact-match (1.0 or 0.0)
 *     2. Normalized-token-overlap similarity (Jaccard on whitespace-split lowercased tokens)
 *   Near-matches (e.g. punctuation/whitespace differences, minor paraphrase) therefore pass
 *   without requiring a perfect string match.
 *
 * The injected grader port:
 *   `ModelGradedEvaluatorScorer` receives `(expected, actual)` and returns a score in [0,1].
 *   Swap the default deterministic scorer for an LLM judge by injecting one at construction time.
 */
export const OMEGA_MODEL_GRADED_EVALUATOR_PROTOCOL = "omega-model-graded-evaluator/v0" as const;

// ---------------------------------------------------------------------------
// Scorer port
// ---------------------------------------------------------------------------

/**
 * Injectable scorer: given the expected (correction) and actual (candidate) text, return a
 * score in [0, 1]. Default = deterministic string similarity; inject an LLM judge for model spend.
 */
export type ModelGradedEvaluatorScorer = (
  expected: string,
  actual: string
) => number | Promise<number>;

// ---------------------------------------------------------------------------
// Output provider
// ---------------------------------------------------------------------------

/**
 * How the evaluator obtains the candidate's actual output for a given row + modelId.
 *
 * Supply either:
 *   - `outputs`: a pre-built map of `rowId -> actual output string` (for deterministic tests), OR
 *   - `outputProvider`: an async function called per-row (for live model inference).
 *
 * When both are absent, the evaluator treats every row as an empty output (score 0.0), which
 * produces a reliable all-fail baseline useful for testing the gate math without model spend.
 */
export type ModelGradedOutputProvider = (
  row: OmegaWeakTaskDatasetRow,
  modelId: string
) => string | Promise<string>;

// ---------------------------------------------------------------------------
// Per-row result (richer than OmegaHoldoutResult, converted at return time)
// ---------------------------------------------------------------------------

/** Full per-row evaluation result including the raw score before the pass threshold. */
export interface ModelGradedRowResult {
  /** The held-out row this result is for. */
  readonly rowId: string;
  /** The candidate's actual output (as obtained from the output map or provider). */
  readonly actualOutput: string;
  /** The expected output (row.correction). */
  readonly expectedOutput: string;
  /** Raw score in [0, 1] from the scorer (exact-match or LLM judge). */
  readonly score: number;
  /** True when the answer is nonblank and score >= passThreshold. */
  readonly passed: boolean;
  /** Why an answer could not be scored, with the next step. */
  readonly reason?: string;
}

// ---------------------------------------------------------------------------
// Aggregate evaluation result
// ---------------------------------------------------------------------------

/** Full evaluation result for a batch of held-out rows against one model. */
export interface ModelGradedEvalResult {
  /** Protocol id of the evaluator. */
  readonly protocol: typeof OMEGA_MODEL_GRADED_EVALUATOR_PROTOCOL;
  /** The model id that was evaluated. */
  readonly modelId: string;
  /** Per-row results keyed by rowId (satisfies OmegaSelfLearningLoopEvaluator's return shape). */
  readonly results: Record<string, OmegaHoldoutResult>;
  /** Per-row full results (includes actualOutput, expectedOutput, raw score). */
  readonly rowResults: readonly ModelGradedRowResult[];
  /** Fraction of rows that passed: passed / total. In [0, 1]. */
  readonly passRate: number;
  /** Count of passed rows. */
  readonly passCount: number;
  /** Total rows evaluated. */
  readonly totalCount: number;
  /** Deterministic fingerprint of (modelId, all rowId+score pairs). */
  readonly fingerprint: string;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Options for `createModelGradedEvaluator`. Where each row's output comes from (`outputs`, then
 * `outputProvider`), how it is scored, and the pass threshold.
 */
export interface CreateModelGradedEvaluatorOptions {
  /**
   * Pre-built map of modelId -> (rowId -> actual output).
   * Use this for deterministic tests without any model call.
   *
   * For each `evaluate(rows, modelId)` call, the evaluator looks up `outputs[modelId][rowId]`.
   * A missing entry is treated as an empty string (score 0.0 → fail).
   */
  readonly outputs?: Record<string, Record<string, string>>;

  /**
   * Dynamic output provider: called per-row when `outputs` does not have an entry for the
   * current modelId (or when `outputs` is omitted entirely). Use this to wire live model
   * inference without changing the loop contract.
   */
  readonly outputProvider?: ModelGradedOutputProvider;

  /**
   * Injectable scorer. Default = {@link deterministicStringSimilarityScorer}.
   * Inject an LLM judge here (one-line swap) to opt into model spend.
   *
   * @example
   * ```ts
   * createModelGradedEvaluator({
   *   outputs: { ... },
   *   scorer: async (expected, actual) => await myLlmJudge(expected, actual),
   * });
   * ```
   */
  readonly scorer?: ModelGradedEvaluatorScorer;

  /**
   * A nonblank answer "passes" when score >= passThreshold. Default 0.8.
   * Lower this to be more lenient (e.g. 0.5 for fuzzy matching tasks);
   * set to 1.0 to require a full scorer score, not necessarily text equality.
   */
  readonly passThreshold?: number;
}

// ---------------------------------------------------------------------------
// Default deterministic scorer
// ---------------------------------------------------------------------------

/**
 * Deterministic string-similarity scorer. Empty or whitespace-only answers score 0.
 * Otherwise returns the MAXIMUM of:
 *   1. Exact-match: 1.0 when normalized(expected) === normalized(actual), else 0.0.
 *   2. Token-Jaccard: |intersection| / |union| over whitespace-split lowercased tokens.
 *
 * "Normalized" means: trim + collapse whitespace + lowercase.
 * This is pure, fast, and has no external deps — it is the default grader so the loop
 * produces a real number without any model spend.
 */
export function deterministicStringSimilarityScorer(expected: string, actual: string): number {
  const normExpected = normalizeText(expected);
  const normActual = normalizeText(actual);

  // Empty text cannot earn credit, even when both sides are empty.
  if (normExpected.length === 0 || normActual.length === 0) {
    return 0.0;
  }

  // 1. Exact match (on normalized form)
  if (normExpected === normActual) {
    return 1.0;
  }

  // 2. Token-Jaccard similarity
  const expectedTokens = new Set(normExpected.split(/\s+/).filter(Boolean));
  const actualTokens = new Set(normActual.split(/\s+/).filter(Boolean));

  let intersectionSize = 0;
  for (const token of expectedTokens) {
    if (actualTokens.has(token)) {
      intersectionSize += 1;
    }
  }
  const unionSize = expectedTokens.size + actualTokens.size - intersectionSize;
  if (unionSize === 0) {
    return 0.0;
  }

  return intersectionSize / unionSize;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a real, injectable holdout evaluator that satisfies `OmegaSelfLearningLoopEvaluator`.
 *
 * The returned function:
 *   1. For each held-out row, resolves the candidate's actual output (from `outputs` map or
 *      `outputProvider` — empty string if neither has an entry).
 *   2. Fails blank answers with score 0 and a reason; otherwise scores
 *      `(row.correction, actualOutput)` via the scorer (default = deterministic string similarity).
 *   3. Passes a nonblank answer when `score >= passThreshold` (default 0.8).
 *   4. Returns `Record<rowId, OmegaHoldoutResult>` (with the `.score` field populated) —
 *      the exact shape `createOmegaAdaptationPromotionGate` consumes.
 *
 * Drop-in to the loop:
 * ```ts
 * const evaluate = createModelGradedEvaluator({
 *   outputs: {
 *     "base-model-v1": { "wtd-abc": "Paris", "wtd-def": "42" },
 *     "candidate-v2":  { "wtd-abc": "Paris", "wtd-def": "43" },
 *   },
 * });
 * await runOmegaSelfLearningLoop({ ..., deps: { evaluate } });
 * ```
 */
export function createModelGradedEvaluator(
  options: CreateModelGradedEvaluatorOptions = {}
): OmegaSelfLearningLoopEvaluator {
  const scorer: ModelGradedEvaluatorScorer = options.scorer ?? deterministicStringSimilarityScorer;
  const passThreshold = options.passThreshold ?? 0.8;

  return async (
    rows: readonly OmegaWeakTaskDatasetRow[],
    modelId: string
  ): Promise<Record<string, OmegaHoldoutResult>> => {
    const results: Record<string, OmegaHoldoutResult> = {};
    for (const row of rows) {
      const actualOutput = await resolveOutput(row, modelId, options);
      results[row.rowId] = await scoreOutput(row.correction, actualOutput, scorer, passThreshold);
    }
    return results;
  };
}

// ---------------------------------------------------------------------------
// Full-result variant (for metrics / audit — not required by the loop seam)
// ---------------------------------------------------------------------------

/**
 * Run the evaluator and return the full {@link ModelGradedEvalResult} with per-row details +
 * aggregate pass-rate. Use this when you need the measured pass-rate delta (e.g. in an
 * operator dashboard or benchmark harness). The loop itself only consumes the inner `results`
 * map, but this gives the richer picture for observability.
 */
export async function runModelGradedEval(
  rows: readonly OmegaWeakTaskDatasetRow[],
  modelId: string,
  options: CreateModelGradedEvaluatorOptions = {}
): Promise<ModelGradedEvalResult> {
  const scorer: ModelGradedEvaluatorScorer = options.scorer ?? deterministicStringSimilarityScorer;
  const passThreshold = options.passThreshold ?? 0.8;

  const rowResults: ModelGradedRowResult[] = [];
  const results: Record<string, OmegaHoldoutResult> = {};

  for (const row of rows) {
    const actualOutput = await resolveOutput(row, modelId, options);
    const result = await scoreOutput(row.correction, actualOutput, scorer, passThreshold);
    rowResults.push({
      rowId: row.rowId,
      actualOutput,
      expectedOutput: row.correction,
      ...result
    });
    results[row.rowId] = result;
  }

  const passCount = rowResults.filter((r) => r.passed).length;
  const totalCount = rowResults.length;
  const passRate = totalCount === 0 ? 0 : passCount / totalCount;

  const fingerprint = computeEvalFingerprint(modelId, rowResults);

  return {
    protocol: OMEGA_MODEL_GRADED_EVALUATOR_PROTOCOL,
    modelId,
    results,
    rowResults,
    passRate,
    passCount,
    totalCount,
    fingerprint
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function scoreOutput(
  expected: string,
  actual: string,
  scorer: ModelGradedEvaluatorScorer,
  passThreshold: number
): Promise<Pick<ModelGradedRowResult, "passed" | "score" | "reason">> {
  if (actual.trim().length === 0) {
    return {
      passed: false,
      score: 0,
      reason: "No answer was provided. Supply a non-empty answer."
    };
  }
  const rawScore = await scorer(expected, actual);
  const score = clampScore(rawScore);
  return { passed: score >= passThreshold, score };
}

async function resolveOutput(
  row: OmegaWeakTaskDatasetRow,
  modelId: string,
  options: CreateModelGradedEvaluatorOptions
): Promise<string> {
  // 1. Static outputs map (test fixture path — zero async cost)
  const modelOutputs = options.outputs?.[modelId];
  if (modelOutputs !== undefined) {
    const entry = modelOutputs[row.rowId];
    if (entry !== undefined) {
      return entry;
    }
  }
  // 2. Dynamic provider (live inference path)
  if (options.outputProvider !== undefined) {
    return options.outputProvider(row, modelId);
  }
  // 3. Nothing wired → empty string (row fails; useful for baseline that produces nothing)
  return "";
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function computeEvalFingerprint(modelId: string, rowResults: readonly ModelGradedRowResult[]): string {
  const stable = JSON.stringify({
    modelId,
    rows: rowResults
      .slice()
      .sort((a, b) => a.rowId.localeCompare(b.rowId))
      .map((r) => ({ rowId: r.rowId, score: r.score }))
  });
  return createHash("sha256").update(stable).digest("hex");
}
