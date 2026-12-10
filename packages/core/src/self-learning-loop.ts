import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import {
  createOmegaAdaptationPromotionGate,
  type OmegaAdaptationPromotionDecision,
  type OmegaHoldoutResult
} from "./adaptation-promotion-gate.js";
import {
  selectOmegaAdaptationMode,
  type OmegaAdaptationMode,
  type OmegaAdaptationSelection,
  type OmegaWeaknessCluster
} from "./adaptation-selector.js";
import { weakTaskDatasetRowsFromLearningExperiences } from "./learning-dataset.js";
import type { OmegaWeakTaskDatasetRow, OmegaWeakTaskDatasetRowOptions } from "./learning-dataset.js";
import type { LearningExperience } from "./learning.js";
import {
  buildSkillAdapter,
  composeSkillAdapters,
  createEchoAdapterTrainer,
  defineSkillAdapterSpec,
  type OmegaAdapterLoadablePort,
  type OmegaAdapterTarget,
  type OmegaAdapterTrainer,
  type OmegaTrainedSkillAdapter
} from "./skill-adapter.js";
import { EchoOmegaTrainer } from "./trainer.js";
import type { OmegaTrainer, OmegaTrainerResult } from "./trainer.js";
import {
  createOmegaWeakTaskTrainingCohort,
  weakTaskCohortHoldoutSplit,
  weakTaskCohortToTrainingExport,
  type OmegaWeakTaskTrainingCohort,
  type OmegaWeakTaskTrainingCohortPolicy
} from "./weak-task-training-cohort.js";
import {
  negativeLearningKey,
  negativeLearningRecordFromReceipt,
  type OmegaNegativeLearningStore
} from "./negative-learning-store.js";
import {
  runOmegaSelfLearningReplayGate,
  type OmegaReplayEvaluator,
  type OmegaReplayFixture,
  type OmegaSelfLearningReplayGate
} from "./self-learning-replay-gate.js";
import {
  deriveAgentSpecModificationSignalsFromTrace,
  selfImproveAgentSpec,
  type SelfImprovementOutcome
} from "./self-improving-agent.js";
import {
  createModelGradedEvaluator,
  type CreateModelGradedEvaluatorOptions
} from "./model-graded-evaluator.js";
import type {
  AgentSpecAvailableTool,
  AgentSpecModificationCriteria,
  AgentSpecModificationSignals
} from "./agent-self-modification.js";
import type { AgentSpec, JsonObject, JsonValue, TraceEvent } from "./types.js";

/**
 * `omega-self-learning-loop/v0` is the CLOSED, runnable form of Omega's model-learning spine.
 * The spine already had every piece as a pure primitive — weak-task rows, a curated training
 * cohort with a readiness gate, a held-out split, a JSONL training export, a pluggable trainer
 * seam, and an anti-forgetting promotion gate — but no single governed orchestrator that runs
 * them in order and emits one auditable receipt. This module is that orchestrator.
 *
 * The loop (each arrow is an existing primitive, not reinvented here):
 *   experiences/rows
 *     -> {@link createOmegaWeakTaskTrainingCohort} (curate + readiness verdict)
 *     -> readiness gate: if not `readyForTraining`, STOP early with a governed receipt (no train)
 *     -> {@link weakTaskCohortHoldoutSplit} (deterministic, capability-stratified train/holdout)
 *     -> {@link weakTaskCohortToTrainingExport} over the TRAIN rows only (never train on holdout)
 *     -> {@link OmegaTrainer}.train(JSONL, baseModel) -> a `candidateModelId`
 *     -> evaluate baseline (baseModel) AND candidate (candidateModelId) on the HELD-OUT rows via
 *        an INJECTED evaluator (so tests are deterministic with no real model)
 *     -> {@link createOmegaAdaptationPromotionGate} (promote iff improves without forgetting)
 *     -> a governed {@link OmegaSelfLearningLoopReceipt} with the decision, lineage + rollback ref.
 *
 * Deterministic given deterministic deps: pass `at` and an `EchoOmegaTrainer` + a pure evaluator
 * and the loop is reproducible end to end. Safety-first: every off-ramp (not ready, empty train
 * split, empty holdout) is a GOVERNED abort that still returns a receipt — never a silent throw —
 * and the loop never promotes without a held-out anti-forgetting comparison behind it.
 */
export const OMEGA_SELF_LEARNING_LOOP_PROTOCOL = "omega-self-learning-loop/v0" as const;

export const OMEGA_SELF_LEARNING_LOOP_DEFAULT_HOLDOUT_RATIO = 0.2;

/**
 * The stage the loop reached before it returned. Doubles as a progress marker for receipts that
 * stopped early: `not-ready`/`empty-train-split`/`empty-holdout` abort before the gate.
 * `mode-selected-lightweight` is emitted when `dispatchByAdaptationMode` is true and the selector
 * chose a cheapest-reversible rung (memory/prompt/policy, tool/workflow/communication, model-route)
 * — no weight trainer is called in that path.
 */
export type OmegaSelfLearningLoopStage =
  | "curated"
  | "not-ready"
  | "split"
  | "empty-train-split"
  | "empty-holdout"
  | "skipped"
  | "mode-selected-lightweight"
  | "trained"
  | "evaluated"
  | "gated";

/**
 * The terminal outcome of the loop. `promoted`/`rejected` come from the gate; the rest are
 * governed early aborts (the spine was not ready to safely train + promote).
 * `lightweight-mode-selected` is the governed outcome when `dispatchByAdaptationMode` is true and
 * the selector chose a reversible surface — the receipt records the selection as lineage but does
 * not attempt weight training.
 */
export type OmegaSelfLearningLoopOutcome =
  | "promoted"
  | "rejected"
  | "not-ready"
  | "empty-train-split"
  | "empty-holdout"
  | "skipped-known-bad"
  | "lightweight-mode-selected";

/**
 * Injected evaluator. Runs the supplied (held-out) rows against the given model id and returns a
 * pass/fail (+ optional score) per row keyed by `rowId`. Injected so tests are deterministic and
 * never call a real model; production supplies a real eval runner. The loop calls it TWICE — once
 * for the baseline (base model) and once for the candidate (trained model) — on the same holdout.
 */
export type OmegaSelfLearningLoopEvaluator = (
  rows: readonly OmegaWeakTaskDatasetRow[],
  modelId: string
) => Promise<Record<string, OmegaHoldoutResult>> | Record<string, OmegaHoldoutResult>;

export type OmegaSelfLearningLoopEchoEvalMode = "fixed" | "unfixed" | "stable-pass" | "regress";

/**
 * Deterministic dry-run evaluator for CLI/server control-plane tests and no-network operator
 * rehearsals. By construction a weak-task row is a task the base model failed and the correction
 * should fix, so the default mode is baseline fail -> candidate pass. Operators can pin alternate
 * outcomes per row via `row.metadata.echoEval`:
 *   - `fixed`: baseline fail, candidate pass
 *   - `unfixed`: baseline fail, candidate fail
 *   - `stable-pass`: baseline pass, candidate pass
 *   - `regress`: baseline pass, candidate fail
 */
export function createOmegaSelfLearningLoopEchoEvaluator(baseModel: string): OmegaSelfLearningLoopEvaluator {
  return (rows, modelId) => {
    const isBaseline = modelId === baseModel;
    const results: Record<string, OmegaHoldoutResult> = {};
    for (const row of rows) {
      const mode = omegaSelfLearningLoopEchoEvalMode(row);
      results[row.rowId] = {
        passed: isBaseline
          ? omegaSelfLearningLoopEchoBaselinePasses(mode)
          : omegaSelfLearningLoopEchoCandidatePasses(mode)
      };
    }
    return results;
  };
}

export function omegaSelfLearningLoopEchoEvalMode(row: OmegaWeakTaskDatasetRow): OmegaSelfLearningLoopEchoEvalMode {
  const raw = row.metadata?.echoEval;
  return raw === "unfixed" || raw === "stable-pass" || raw === "regress" || raw === "fixed" ? raw : "fixed";
}

export function omegaSelfLearningLoopEchoBaselinePasses(mode: OmegaSelfLearningLoopEchoEvalMode): boolean {
  return mode === "stable-pass" || mode === "regress";
}

export function omegaSelfLearningLoopEchoCandidatePasses(mode: OmegaSelfLearningLoopEchoEvalMode): boolean {
  return mode === "fixed" || mode === "stable-pass";
}

/**
 * Which scoring path the loop's injected evaluator uses. `model-graded` is the REAL pass-rate
 * grader ({@link createModelGradedEvaluator}): per-row score + measurable baseline-vs-candidate
 * delta. `echo` is the deterministic dry-run tag grader (no model, no spend) — the no-network
 * fallback used by CLI/server control-plane rehearsals. Surfaced so a receipt/caller can audit
 * WHICH grader scored a promotion.
 */
export type OmegaSelfLearningLoopScoringPath = "model-graded" | "echo";

/**
 * Recommended evaluator config. When ANY model-graded signal is supplied (a static `outputs`
 * map, a live `outputProvider`, or an injected LLM-judge `scorer`), the loop's recommended
 * scoring path is the REAL {@link createModelGradedEvaluator}. When NONE is supplied, the loop
 * falls back to the deterministic {@link createOmegaSelfLearningLoopEchoEvaluator} — byte-identical
 * to today's no-spend default. This is the seam that flips the recommended/default grader to the
 * real model-graded evaluator whenever a model (output source or judge) is actually available,
 * while keeping zero-spend determinism when it is not.
 */
export interface OmegaRecommendedEvaluatorConfig extends CreateModelGradedEvaluatorOptions {
  /** Base model id. REQUIRED for the echo fallback (echo keys baseline vs candidate by model id). */
  readonly baseModel: string;
}

/**
 * Resolve the RECOMMENDED held-out evaluator for the self-learning loop.
 *
 * Policy (the P0 self-improvement fix): prefer the REAL model-graded grader whenever a model is
 * available, fall back to echo (no spend) only when nothing model-graded is wired.
 *
 *   - A model is "available" when the config supplies a way to obtain real candidate output and/or
 *     a real judge: `outputs` (static map), `outputProvider` (live inference), or `scorer`
 *     (an injected LLM judge). Any one of those ⇒ {@link createModelGradedEvaluator} is returned.
 *   - When NONE of those is supplied, {@link createOmegaSelfLearningLoopEchoEvaluator}`(baseModel)`
 *     is returned — byte-identical to the pre-existing no-network default (no model spend).
 *
 * The two branches COMPOSE the two real modules (no reimplementation): the model-graded factory
 * for the real path, the echo evaluator factory for the fallback. Both satisfy
 * {@link OmegaSelfLearningLoopEvaluator} exactly, so the loop contract is unchanged either way.
 */
export function resolveOmegaSelfLearningLoopEvaluator(
  config: OmegaRecommendedEvaluatorConfig
): OmegaSelfLearningLoopEvaluator {
  if (omegaSelfLearningLoopModelGradedAvailable(config)) {
    const { baseModel: _baseModel, ...modelGradedOptions } = config;
    void _baseModel;
    return createModelGradedEvaluator(modelGradedOptions);
  }
  return createOmegaSelfLearningLoopEchoEvaluator(config.baseModel);
}

/**
 * Report WHICH scoring path {@link resolveOmegaSelfLearningLoopEvaluator} would pick for a config,
 * without constructing the evaluator. Lets a caller/receipt record that a promotion was scored by
 * the real model-graded grader vs the echo fallback.
 */
export function omegaSelfLearningLoopScoringPath(
  config: OmegaRecommendedEvaluatorConfig
): OmegaSelfLearningLoopScoringPath {
  return omegaSelfLearningLoopModelGradedAvailable(config) ? "model-graded" : "echo";
}

/**
 * True when a real model-graded signal is wired (static outputs, live provider, or LLM judge).
 * The echo fallback is used ONLY when all three are absent — so the default flips to the real
 * grader the moment a model becomes available.
 */
function omegaSelfLearningLoopModelGradedAvailable(config: OmegaRecommendedEvaluatorConfig): boolean {
  return (
    config.outputs !== undefined ||
    config.outputProvider !== undefined ||
    config.scorer !== undefined
  );
}

export interface OmegaSelfLearningLoopDeps {
  /** Trainer seam. Defaults to a deterministic {@link EchoOmegaTrainer} (no network). */
  readonly trainer?: OmegaTrainer;
  /** Held-out evaluator. REQUIRED — there is no safe default model to call. */
  readonly evaluate: OmegaSelfLearningLoopEvaluator;
  /**
   * Injected skill-adapter trainer (default: {@link createEchoAdapterTrainer} — deterministic,
   * no GPU, no spend). Only used when `dispatchByAdaptationMode` is true AND the selector chose a
   * WEIGHT rung (rank > LIGHTWEIGHT_MODE_MAX_RANK). When absent, `createEchoAdapterTrainer()` is
   * called for the build — byte-identical to the pre-adapter code in the lightweight path.
   */
  readonly adapterTrainer?: OmegaAdapterTrainer;
  /**
   * Optional provider-side adapter loader. When supplied, a promoted skill adapter is composed
   * into the base model and loaded into the provider so subsequent inference can change behavior.
   * Absent by default: no runtime mutation, preserving byte-identical no-provider behavior.
   */
  readonly adapterLoadableProvider?: OmegaAdapterLoadablePort;
}

export interface OmegaSelfLearningLoopGatePolicy {
  /** Max holdout tasks allowed to regress (passed -> failed). Default 0 (strict anti-forgetting). */
  readonly maxRegressions?: number;
  /** Minimum net (improved - regressed) required to promote. Default 1. */
  readonly minNetImprovement?: number;
}

export interface OmegaSelfLearningLoopAgentSpecSelfImprovementInput {
  /** The agent spec that produced the completed run trace. */
  readonly currentSpec: AgentSpec;
  /** Trace events from the completed run whose failures should drive self-modification signals. */
  readonly traceEvents: readonly TraceEvent[];
  /** Operator-declared criteria. Empty criteria keep this default-off even when the input is set. */
  readonly criteria: AgentSpecModificationCriteria;
  /** Optional override for the self-modification promotion gate; defaults to the loop gate policy. */
  readonly promotionGate?: OmegaSelfLearningLoopGatePolicy;
  /** Optional audit metadata recorded on the loop-side provenance wrapper. */
  readonly metadata?: JsonObject;
  /**
   * The tools registered with the app or runtime that runs `currentSpec`, forwarded to
   * `selfImproveAgentSpec` for live fallback selection (`criteria.fallbackSelection: "live"`).
   * Read only when `criteria.fallbackSelection` is `"live"`; ignored otherwise.
   */
  readonly availableTools?: readonly AgentSpecAvailableTool[];
}

export interface OmegaSelfLearningLoopAgentSpecSelfImprovement {
  readonly protocol: SelfImprovementOutcome["protocol"];
  readonly signals: AgentSpecModificationSignals;
  readonly outcome: SelfImprovementOutcome;
  readonly provenance: {
    readonly source: "completed-run-trace";
    readonly currentSpecId: string;
    readonly traceEventCount: number;
    readonly traceFingerprint: string;
    readonly proposalFingerprint: string;
    readonly appliedFingerprint?: string;
    readonly gateFingerprint?: string;
    readonly rollbackOpKind?: "restore_agent_spec";
  };
  readonly improvedSpec?: AgentSpec;
  readonly metadata?: JsonObject;
}

export interface RunPostRunAgentSpecSelfImprovementInput
  extends OmegaSelfLearningLoopAgentSpecSelfImprovementInput {
  readonly baselineResults: Record<string, OmegaHoldoutResult>;
  readonly candidateResults: Record<string, OmegaHoldoutResult>;
  readonly loopGate?: OmegaSelfLearningLoopGatePolicy;
  readonly at?: string;
}

export interface RunOmegaSelfLearningLoopInput {
  /** Pre-built weak-task rows. Provide these OR `experiences` (or both — they are concatenated). */
  readonly rows?: readonly OmegaWeakTaskDatasetRow[];
  /** Raw learning experiences (e.g. from a failed eval run); mapped to weak-task rows internally. */
  readonly experiences?: readonly LearningExperience[];
  /** Options for the experiences -> rows mapping (createdAt, source, metadata). */
  readonly rowOptions?: OmegaWeakTaskDatasetRowOptions;
  /** Base model the candidate is adapted from. Recorded as the loop's rollback reference. */
  readonly baseModel: string;
  /** Injected trainer + held-out evaluator (so tests are deterministic with no real model). */
  readonly deps: OmegaSelfLearningLoopDeps;
  /**
   * Optional negative-learning memory (loop step 8). When provided, the loop (a) SKIPS re-training
   * a (cohort, base model) combination that was already rejected — no wasted compute — and (b)
   * records every gate REJECT so future loops skip it. Absent ⇒ unchanged behavior.
   */
  readonly negativeLearningStore?: OmegaNegativeLearningStore;
  /** Cohort curation policy (readiness thresholds, per-capability cap). Injectable for tests. */
  readonly policy?: OmegaWeakTaskTrainingCohortPolicy;
  /** Held-out fraction in [0,1]. Default 0.2. Size it so the holdout has >= 1 row. */
  readonly holdoutRatio?: number;
  /** Promotion-gate thresholds. */
  readonly gate?: OmegaSelfLearningLoopGatePolicy;
  /** Optional system prompt forwarded into the openai-chat training export. */
  readonly trainingSystemPrompt?: string;
  /** Deterministic timestamp threaded through every sub-step. Defaults to {@link nowIso}. */
  readonly at?: string;
  /** Optional explicit loop id; otherwise derived from the receipt fingerprint. */
  readonly loopId?: string;
  /** Free-form provenance forwarded into the receipt metadata. */
  readonly metadata?: JsonObject;
  /**
   * Opt-in dispatch gate (default: false / byte-identical to the original path).
   *
   * When true the loop feeds the curated cohort's weakness signals into
   * `selectOmegaAdaptationMode` and dispatches keyed by the result:
   *   - cheapest-reversible rungs (memory/prompt/policy, tool/workflow/communication, model-route):
   *     return a governed receipt with `outcome:"lightweight-mode-selected"` — no trainer call.
   *   - heavier rungs (adapter/sparse, distillation, reinforcement-candidate, full-retrain):
   *     proceed to the weight trainer as normal.
   *
   * When false (the default) the selector still runs and its result is recorded on the receipt as
   * governed lineage (`selectedAdaptationMode` + `adaptationModeJustification`), but the trainer
   * is always called — byte-identical to the pre-4B behavior so all existing tests pass unchanged.
   */
  readonly dispatchByAdaptationMode?: boolean;
  /**
   * Opt-in DELAYED-REPLAY anti-forgetting gate (default: absent / byte-identical to the original path).
   *
   * When provided, the loop runs {@link runOmegaSelfLearningReplayGate} AFTER the immediate
   * `createOmegaAdaptationPromotionGate` PASSES.  A candidate that would have been promoted by
   * the immediate gate alone is REJECTED when the replay gate detects that an EARLIER-promoted
   * competency has regressed beyond the allowed threshold.
   *
   * The rolling set of earlier-promoted-cohort fixtures.  Assembled via `assembleReplaySet` from
   * prior loop promotions' held-out rows and regression suites.  When absent (or empty) the
   * replay gate is NOT run and the loop behaves identically to the current behavior — all
   * existing tests pass unchanged.
   */
  readonly replaySet?: readonly OmegaReplayFixture[];
  /**
   * Injected deterministic evaluator for the replay gate.  Required when `replaySet` is supplied
   * and non-empty.  Must be pure: the same fixture must always return the same result under the
   * candidate being evaluated.  Kept separate from `deps.evaluate` (which scores held-out rows)
   * so the two evaluators can be independently injected for unit tests.
   *
   * When `replaySet` is absent or empty this field is ignored.
   */
  readonly replayEvaluate?: OmegaReplayEvaluator;
  /**
   * Opt-in post-run agent SPEC self-improvement (default absent / byte-identical).
   *
   * When supplied and the loop reaches the gated post-run stage, the loop derives
   * `AgentSpecModificationSignals` from these real trace events, calls `selfImproveAgentSpec`,
   * and returns the governed/reversible outcome plus `improvedAgentSpec` when promoted. Callers can
   * adopt that spec explicitly; the loop never mutates runtime state in-place.
   */
  readonly agentSpecSelfImprovement?: OmegaSelfLearningLoopAgentSpecSelfImprovementInput;
}

/**
 * Post-run bridge from an actual completed run trace into the governed self-modification rail.
 * This is intentionally pure: it derives measured signals, calls `selfImproveAgentSpec`, and
 * returns the reversible outcome for a caller/receipt to adopt. No runtime spec is mutated here.
 */
export function runPostRunAgentSpecSelfImprovement(
  input: RunPostRunAgentSpecSelfImprovementInput
): OmegaSelfLearningLoopAgentSpecSelfImprovement {
  const traceFingerprint = stableFingerprint(cleanObject(input.traceEvents) as JsonValue);
  const signals = deriveAgentSpecModificationSignalsFromTrace(input.traceEvents);
  const gatePolicy = input.promotionGate ?? input.loopGate;
  const availableTools =
    input.criteria.fallbackSelection === "live"
      ? normalizeAvailableTools(input.availableTools)
      : undefined;
  const outcome = selfImproveAgentSpec({
    spec: input.currentSpec,
    signals,
    criteria: input.criteria,
    gateInput: {
      baseline: input.baselineResults,
      candidate: input.candidateResults,
      ...(gatePolicy?.maxRegressions !== undefined ? { maxRegressions: gatePolicy.maxRegressions } : {}),
      ...(gatePolicy?.minNetImprovement !== undefined ? { minNetImprovement: gatePolicy.minNetImprovement } : {}),
      ...(input.at !== undefined ? { at: input.at } : {}),
      metadata: cleanObject({
        loop: OMEGA_SELF_LEARNING_LOOP_PROTOCOL,
        source: "completed-run-trace",
        traceFingerprint,
        currentSpecId: input.currentSpec.id
      })
    },
    ...(input.at !== undefined ? { proposedAt: input.at } : {}),
    ...(availableTools !== undefined ? { availableTools } : {})
  });

  return cleanObject<OmegaSelfLearningLoopAgentSpecSelfImprovement>({
    protocol: outcome.protocol,
    signals,
    outcome,
    provenance: {
      source: "completed-run-trace",
      currentSpecId: input.currentSpec.id,
      traceEventCount: input.traceEvents.length,
      traceFingerprint,
      proposalFingerprint: outcome.proposal.fingerprint,
      appliedFingerprint: outcome.applied?.fingerprint,
      gateFingerprint: outcome.applied?.gate.fingerprint,
      rollbackOpKind: outcome.applied?.rollback.opKind
    },
    improvedSpec: outcome.improvedSpec,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
}

/** Provenance + rollback references for an auditable, reversible promotion decision. */
export interface OmegaSelfLearningLoopProvenance {
  /** The fingerprint of the curated cohort the candidate was trained from. */
  readonly cohortFingerprint: string;
  readonly cohortId: string;
  /** The deterministic train/holdout split (row ids on each side). */
  readonly holdoutRatio: number;
  readonly trainRowIds: readonly string[];
  readonly holdoutRowIds: readonly string[];
  /** Distinct dataset lineage: the source experience ids behind the curated rows. */
  readonly sourceExperienceIds: readonly string[];
  /** Distinct evidence refs (e.g. `eval:<runId>`) carried by the curated rows. */
  readonly evidenceRefs: readonly string[];
  /** Rollback target: the model to revert to if a promoted candidate misbehaves. */
  readonly rollbackModelId: string;
  /** The gate fingerprint backing a promote/reject decision (undefined for early aborts). */
  readonly gateFingerprint?: string;
}

export interface OmegaSelfLearningLoopReadiness {
  readonly readyForTraining: boolean;
  readonly selectedRowCount: number;
  readonly readyCapabilities: readonly string[];
  readonly reasons: readonly string[];
}

export interface OmegaSelfLearningLoopGateSummary {
  readonly decision: OmegaAdaptationPromotionDecision;
  readonly comparedTasks: number;
  readonly improved: readonly string[];
  readonly regressed: readonly string[];
  readonly unchanged: readonly string[];
  readonly netImprovement: number;
  readonly reasons: readonly string[];
}

/**
 * Governed lineage record for a skill adapter built by the weight-rung path. Captured on the
 * loop receipt so every weight change is auditable, reversible, and carries its gate decision.
 * Only present when `dispatchByAdaptationMode` is true AND the selector chose a weight rung
 * (rank > LIGHTWEIGHT_MODE_MAX_RANK). Absent on lightweight-mode early returns and all other
 * off-ramps (byte-identical to the pre-adapter code for every other path).
 */
export interface OmegaSelfLearningLoopSkillAdapterLineage {
  /** The skill name derived from the dominant cohort capability. */
  readonly skillName: string;
  /** Which layers/modules were targeted (method + targetModules). */
  readonly target: OmegaAdapterTarget;
  /**
   * The governance status the adapter reached. `"promoted"` means it passed the loop's existing
   * held-out + replay gate bar (the same bar the candidate model must clear); `"trained"` means
   * it was built but the gate did not pass so it is NOT promoted; `"blocked"` means the build was
   * blocked before training (e.g. empty dataset). The adapter is NEVER promoted when the gate
   * rejected the candidate.
   */
  readonly status: "promoted" | "trained" | "blocked";
  /** Opaque ref to the adapter weights (e.g. `echo-adapter://<skill>/<fp>` for the echo trainer). */
  readonly weightsRef?: string;
  /**
   * Rollback ref: how to revert this adapter (`restore-base://<baseModel>` — the base model is
   * always the rollback target for a governed adapter). Mirrors the loop's own rollback ref.
   */
  readonly rollbackRef?: string;
  /** The reason the adapter was blocked (present only when `status === "blocked"`). */
  readonly blockedReason?: string;
  /** Whether the echo (no-spend, deterministic) adapter trainer was used for this build. */
  readonly echoTrainer: boolean;
}

export interface OmegaSelfLearningLoopReceipt {
  readonly protocol: typeof OMEGA_SELF_LEARNING_LOOP_PROTOCOL;
  readonly loopId: string;
  readonly fingerprint: string;
  readonly at: string;
  /** Where the loop stopped. */
  readonly stage: OmegaSelfLearningLoopStage;
  /** Terminal outcome (gate decision or a governed early abort). */
  readonly outcome: OmegaSelfLearningLoopOutcome;
  /** Promote/reject — present only when the gate ran. */
  readonly decision?: OmegaAdaptationPromotionDecision;
  readonly baseModel: string;
  /** The trained candidate id — present once training ran. */
  readonly candidateModelId?: string;
  /** Cohort readiness verdict + curation counts. */
  readonly readiness: OmegaSelfLearningLoopReadiness;
  /** The trainer result (provenance + status) — present once training ran. */
  readonly trainerResult?: OmegaTrainerResult;
  /** Gate decision detail (compared/improved/regressed/reasons) — present once the gate ran. */
  readonly gate?: OmegaSelfLearningLoopGateSummary;
  /**
   * Delayed-replay anti-forgetting gate receipt — present when `replaySet` + `replayEvaluate`
   * were supplied AND the immediate gate passed (i.e. the replay gate had an opportunity to run).
   * When `replayGate.decision === "reject"` the loop outcome is `"rejected"` even though the
   * immediate gate said "promote" — the earlier competency regression overrides it.
   * Absent on early aborts and when no `replaySet` was supplied.
   */
  readonly replayGate?: OmegaSelfLearningReplayGate;
  /**
   * Governed skill-adapter lineage. Present ONLY when:
   *   1. `dispatchByAdaptationMode` is true, AND
   *   2. the selector chose a WEIGHT rung (rank > LIGHTWEIGHT_MODE_MAX_RANK, i.e. adapter/sparse
   *      or heavier), AND
   *   3. the loop reached the gate stage (training ran).
   * Absent on every other path (lightweight-mode early return, all off-ramps, default path) —
   * byte-identical to the pre-adapter code for those paths.
   *
   * The adapter is `promoted` only when the loop's existing held-out + replay gate bar passed —
   * the same anti-forgetting bar the candidate model must clear. A gate reject means `trained`
   * (the adapter was built but NOT promoted). A build failure is `blocked`.
   */
  readonly skillAdapter?: OmegaSelfLearningLoopSkillAdapterLineage;
  /**
   * Governed post-run self-modification lineage for the agent spec that produced the supplied
   * trace. Present only when `agentSpecSelfImprovement` is explicitly provided and the loop reaches
   * the gated post-run stage.
   */
  readonly agentSpecSelfImprovement?: OmegaSelfLearningLoopAgentSpecSelfImprovement;
  /**
   * The promoted improved spec a caller may adopt. Present only when
   * `agentSpecSelfImprovement.outcome.applied.decision === "promote"`.
   */
  readonly improvedAgentSpec?: AgentSpec;
  readonly provenance: OmegaSelfLearningLoopProvenance;
  /**
   * Governed lineage: the adaptation mode chosen by `selectOmegaAdaptationMode` for the curated
   * cohort's weakness signal. Present on every receipt that reached the post-readiness stage
   * (absent only on early `not-ready` / `skipped` / empty-split aborts). Records the cheapest
   * sufficient update surface so the receipt is fully auditable even when `dispatchByAdaptationMode`
   * is false (the selector ran, the trainer still ran — but the selection is captured here for
   * lineage, not just discarded).
   */
  readonly selectedAdaptationMode?: OmegaAdaptationMode;
  /**
   * Short justification from the selector's rationale (first sentence of the ranked rationale
   * that named the chosen mode). Helps operators audit why the selector picked its rung without
   * requiring them to re-run the selector.
   */
  readonly adaptationModeJustification?: string;
  /** Human-readable trace of what happened at each stage. */
  readonly reasons: readonly string[];
  /** One-line outcome summary. */
  readonly summary: string;
  readonly metadata?: JsonObject;
}

/**
 * Run the closed, governed self-learning loop end to end and return a single auditable receipt.
 * Every off-ramp (not ready, empty train split, empty holdout) returns a receipt rather than
 * throwing, so a caller can always gate on `outcome`/`decision`. Promotion never happens without
 * a held-out, anti-forgetting comparison behind it.
 */
export async function runOmegaSelfLearningLoop(
  input: RunOmegaSelfLearningLoopInput
): Promise<OmegaSelfLearningLoopReceipt> {
  const baseModel = input.baseModel;
  if (typeof baseModel !== "string" || baseModel.trim().length === 0) {
    throw new Error("runOmegaSelfLearningLoop: `baseModel` is required.");
  }
  if (input.deps === undefined || typeof input.deps.evaluate !== "function") {
    throw new Error("runOmegaSelfLearningLoop: `deps.evaluate` is required (inject it so the loop is deterministic).");
  }

  const at = input.at ?? nowIso();
  const trainer = input.deps.trainer ?? new EchoOmegaTrainer({ at });
  const holdoutRatio = clampRatio(input.holdoutRatio ?? OMEGA_SELF_LEARNING_LOOP_DEFAULT_HOLDOUT_RATIO);

  // 1) experiences/rows -> the source rows for this loop.
  const mappedRows = input.experiences !== undefined && input.experiences.length > 0
    ? weakTaskDatasetRowsFromLearningExperiences(input.experiences, input.rowOptions ?? {})
    : [];
  const rows: OmegaWeakTaskDatasetRow[] = [...(input.rows ?? []), ...mappedRows];

  // 2) curate -> training cohort + readiness verdict. Cohort identity stays a pure function of
  // rows + policy (no loop-internal metadata folded in), so its fingerprint is reproducible.
  const cohort = createOmegaWeakTaskTrainingCohort({ rows, ...(input.policy !== undefined ? { policy: input.policy } : {}), at });
  const readiness: OmegaSelfLearningLoopReadiness = {
    readyForTraining: cohort.readyForTraining,
    selectedRowCount: cohort.selectedRowCount,
    readyCapabilities: cohort.readyCapabilities,
    reasons: cohort.reasons
  };

  // Lineage + rollback refs that are known once the cohort exists.
  const selectedRows = cohort.selectedRowIds
    .map((id) => rows.find((row) => row.rowId === id))
    .filter((row): row is OmegaWeakTaskDatasetRow => row !== undefined);
  const sourceExperienceIds = uniqueStrings(selectedRows.map((row) => row.sourceExperienceId));
  const evidenceRefs = uniqueStrings(selectedRows.flatMap((row) => row.evidenceRefs));

  // 3) readiness gate — STOP early with a governed receipt (no training) if not ready.
  if (!cohort.readyForTraining) {
    const provenance: OmegaSelfLearningLoopProvenance = {
      cohortFingerprint: cohort.fingerprint,
      cohortId: cohort.cohortId,
      holdoutRatio,
      trainRowIds: [],
      holdoutRowIds: [],
      sourceExperienceIds,
      evidenceRefs,
      rollbackModelId: baseModel
    };
    return finalizeReceipt(input, {
      at,
      stage: "not-ready",
      outcome: "not-ready",
      baseModel,
      readiness,
      provenance,
      reasons: [
        "cohort not ready for training; loop stopped before any model change",
        ...cohort.reasons
      ],
      summary: `Not ready: ${cohort.selectedRowCount} curated rows, ${cohort.readyCapabilities.length} ready capabilities — no training, no promotion.`
    });
  }

  // 3b) negative-learning skip (loop step 8): if this exact (cohort, base model) was already
  // rejected, do NOT spend compute re-training a known-bad update — stop early with a governed
  // receipt. The skip-key is symmetric with negativeLearningKeyFromReceipt (cohort fingerprint +
  // base model), so a prior reject recorded below matches this prospective check.
  if (input.negativeLearningStore !== undefined) {
    const skip = await input.negativeLearningStore.shouldSkip({ cohortFingerprint: cohort.fingerprint, baseModel });
    if (skip) {
      const provenance: OmegaSelfLearningLoopProvenance = {
        cohortFingerprint: cohort.fingerprint,
        cohortId: cohort.cohortId,
        holdoutRatio,
        trainRowIds: [],
        holdoutRowIds: [],
        sourceExperienceIds,
        evidenceRefs,
        rollbackModelId: baseModel
      };
      return finalizeReceipt(input, {
        at,
        stage: "skipped",
        outcome: "skipped-known-bad",
        baseModel,
        readiness,
        provenance,
        reasons: [
          "negative-learning memory holds a prior rejection for this cohort + base model; skipped re-training a known-bad update",
          `skip-key: ${negativeLearningKey({ cohortFingerprint: cohort.fingerprint, baseModel })}`
        ],
        summary: `Skipped: this cohort + ${baseModel} was already rejected — no re-training, no promotion.`
      });
    }
  }

  // 3c) adaptation-mode SELECT — feed the curated cohort's weakness signals into the selector and
  // record the chosen mode as governed lineage on the receipt. The selector is a pure function of
  // the cohort shape (capabilities + row counts + policy-level readiness), so it is deterministic
  // given deterministic deps. This runs on EVERY ready cohort regardless of `dispatchByAdaptationMode`.
  const adaptationSelection = selectAdaptationModeFromCohort(cohort, selectedRows, input.at);
  const selectedAdaptationMode: OmegaAdaptationMode = adaptationSelection.mode;
  const adaptationModeJustification: string = adaptationSelection.rationale[0] ?? adaptationSelection.mode;

  // 3d) fail-closed dispatch gate (opt-in via `dispatchByAdaptationMode`).
  // When enabled: cheapest-reversible rungs (rank 0–2: memory/prompt/policy, tool/workflow, model-route)
  // return a governed receipt WITHOUT calling the weight trainer — smallest-sufficient surface first.
  // Heavier rungs (rank 3+: adapter/sparse, distillation, RL, full-retrain) proceed to training.
  // When disabled (default, byte-identical): the trainer is always called regardless of the mode.
  if (input.dispatchByAdaptationMode === true && adaptationSelection.rank <= LIGHTWEIGHT_MODE_MAX_RANK) {
    const provenance: OmegaSelfLearningLoopProvenance = {
      cohortFingerprint: cohort.fingerprint,
      cohortId: cohort.cohortId,
      holdoutRatio,
      trainRowIds: [],
      holdoutRowIds: [],
      sourceExperienceIds,
      evidenceRefs,
      rollbackModelId: baseModel
    };
    return finalizeReceipt(input, {
      at,
      stage: "mode-selected-lightweight",
      outcome: "lightweight-mode-selected",
      baseModel,
      readiness,
      provenance,
      selectedAdaptationMode,
      adaptationModeJustification,
      reasons: [
        `adaptation-mode SELECT chose a cheapest-reversible rung: "${selectedAdaptationMode}" (rank ${adaptationSelection.rank}) — no weight trainer called (dispatchByAdaptationMode=true)`,
        adaptationModeJustification,
        `escalation guard: ${adaptationSelection.escalationGuard}`
      ],
      summary: `Lightweight mode selected: "${selectedAdaptationMode}" for cohort ${cohort.cohortId} — no training, no promotion. Apply a memory/prompt/policy/workflow fix for capability "${adaptationSelection.capability}" then re-run the loop.`
    });
  }

  // 4) deterministic, capability-stratified held-out split (never train + eval on the same rows).
  const split = weakTaskCohortHoldoutSplit(cohort, rows, { holdoutRatio });
  const baseProvenance: OmegaSelfLearningLoopProvenance = {
    cohortFingerprint: cohort.fingerprint,
    cohortId: cohort.cohortId,
    holdoutRatio: split.holdoutRatio,
    trainRowIds: split.trainRowIds,
    holdoutRowIds: split.holdoutRowIds,
    sourceExperienceIds,
    evidenceRefs,
    rollbackModelId: baseModel
  };

  if (split.trainRowIds.length === 0) {
    return finalizeReceipt(input, {
      at,
      stage: "empty-train-split",
      outcome: "empty-train-split",
      baseModel,
      readiness,
      provenance: baseProvenance,
      selectedAdaptationMode,
      adaptationModeJustification,
      reasons: [
        "held-out split left no training rows; loop aborted before training (cannot produce a candidate)",
        `holdoutRatio ${split.holdoutRatio} over ${cohort.selectedRowCount} curated rows`
      ],
      summary: "Empty train split — no candidate produced, no promotion."
    });
  }
  if (split.holdoutRowIds.length === 0) {
    return finalizeReceipt(input, {
      at,
      stage: "empty-holdout",
      outcome: "empty-holdout",
      baseModel,
      readiness,
      provenance: baseProvenance,
      selectedAdaptationMode,
      adaptationModeJustification,
      reasons: [
        "held-out split left no holdout rows; loop aborted before training (cannot prove no-forgetting)",
        `holdoutRatio ${split.holdoutRatio} over ${cohort.selectedRowCount} curated rows`
      ],
      summary: "Empty holdout — cannot evaluate anti-forgetting, no promotion."
    });
  }

  // 5) materialize the TRAIN-only JSONL and train -> candidate model id.
  const trainingExport = weakTaskCohortToTrainingExport(cohort, rows, {
    rowIds: split.trainRowIds,
    ...(input.trainingSystemPrompt !== undefined ? { systemPrompt: input.trainingSystemPrompt } : {})
  });
  const trainerResult = await trainer.train({
    jsonl: trainingExport.jsonl,
    baseModel,
    cohort,
    metadata: { loop: OMEGA_SELF_LEARNING_LOOP_PROTOCOL, trainRowCount: trainingExport.rowCount }
  });
  const candidateModelId = trainerResult.candidateModelId;

  // 6) evaluate baseline AND candidate on the SAME held-out rows via the injected evaluator.
  const holdoutRows = split.holdoutRowIds
    .map((id) => rows.find((row) => row.rowId === id))
    .filter((row): row is OmegaWeakTaskDatasetRow => row !== undefined);
  const baselineResults = await input.deps.evaluate(holdoutRows, baseModel);
  const candidateResults = await input.deps.evaluate(holdoutRows, candidateModelId);

  // 7) anti-forgetting promotion gate (promote iff improves without forgetting).
  const gate = createOmegaAdaptationPromotionGate({
    baseline: baselineResults,
    candidate: candidateResults,
    candidateLabel: candidateModelId,
    ...(input.gate?.maxRegressions !== undefined ? { maxRegressions: input.gate.maxRegressions } : {}),
    ...(input.gate?.minNetImprovement !== undefined ? { minNetImprovement: input.gate.minNetImprovement } : {}),
    at,
    metadata: {
      loop: OMEGA_SELF_LEARNING_LOOP_PROTOCOL,
      cohortFingerprint: cohort.fingerprint,
      baseModel,
      candidateModelId
    }
  });

  const provenance: OmegaSelfLearningLoopProvenance = {
    ...baseProvenance,
    gateFingerprint: gate.fingerprint
  };
  const gateSummary: OmegaSelfLearningLoopGateSummary = {
    decision: gate.decision,
    comparedTasks: gate.comparedTasks,
    improved: gate.improved,
    regressed: gate.regressed,
    unchanged: gate.unchanged,
    netImprovement: gate.netImprovement,
    reasons: gate.reasons
  };

  // 7b) DELAYED-REPLAY anti-forgetting gate (opt-in via `replaySet` + `replayEvaluate`).
  // Only runs when the immediate gate PASSED ("promote") — no wasted replay evaluation on
  // already-rejected candidates.  When the replay gate rejects, the loop outcome becomes
  // "rejected" with the replay gate's per-competency evidence recorded on the receipt.
  // DEFAULT BYTE-IDENTICAL: when `replaySet` is absent or empty, this block is skipped
  // entirely and the loop behaves identically to the pre-replay-gate code path.
  let replayGateResult: OmegaSelfLearningReplayGate | undefined;
  if (
    gate.decision === "promote" &&
    input.replaySet !== undefined &&
    input.replaySet.length > 0 &&
    input.replayEvaluate !== undefined
  ) {
    replayGateResult = runOmegaSelfLearningReplayGate({
      replaySet: input.replaySet,
      evaluate: input.replayEvaluate,
      candidateLabel: candidateModelId,
      at
    });
  }

  // The final outcome: if the replay gate ran and rejected, override "promoted" -> "rejected".
  const immediateOutcome: OmegaSelfLearningLoopOutcome = gate.decision === "promote" ? "promoted" : "rejected";
  const outcome: OmegaSelfLearningLoopOutcome =
    replayGateResult?.decision === "reject" ? "rejected" : immediateOutcome;

  // 7c) SKILL-ADAPTER BUILD (opt-in via `dispatchByAdaptationMode`, WEIGHT rung only).
  //
  // When `dispatchByAdaptationMode` is true AND the selected mode is a WEIGHT rung (rank >
  // LIGHTWEIGHT_MODE_MAX_RANK, i.e. adapter/sparse or heavier), the loop builds a GOVERNED
  // skill adapter from the curated cohort using the injected `adapterTrainer` (default: echo,
  // no GPU, no spend). The adapter is promoted ONLY when the loop's existing gate bar passed
  // (immediate + replay), so no weight change is ever promoted without the anti-forgetting
  // comparison behind it. The lineage is recorded on the receipt regardless of gate outcome.
  //
  // DEFAULT BYTE-IDENTICAL: when `dispatchByAdaptationMode` is false (every existing test path)
  // OR a cheap rung was selected (lightweight early return above), this block is NEVER reached —
  // the loop reached here only in the weight-rung dispatch path.
  let skillAdapterLineage: OmegaSelfLearningLoopSkillAdapterLineage | undefined;
  if (input.dispatchByAdaptationMode === true && adaptationSelection.rank > LIGHTWEIGHT_MODE_MAX_RANK) {
    const gateDidPass = outcome === "promoted";
    // Derive the skill name from the dominant cohort capability (same derivation used above).
    const skillName = adaptationSelection.capability;
    // Default adapter target: attention query + value projection with rank 8 — a conservative,
    // selective LoRA target that is attachable/retirable/rollback-able. Owner can inject a
    // narrower target by subclassing or wrapping the loop input.
    const adapterTarget: OmegaAdapterTarget = OMEGA_DEFAULT_ADAPTER_TARGET;
    // The dataset ref and fingerprint come from the cohort (not the training export) so the
    // spec is stable across trainer re-runs with the same echo trainer.
    const datasetRef = `cohort:${cohort.cohortId}`;
    const datasetFingerprint = cohort.fingerprint;
    const spec = defineSkillAdapterSpec(skillName, baseModel, adapterTarget, datasetRef, datasetFingerprint);
    // The training dataset for the adapter is the SAME train-only rows used by the weight trainer
    // (never the holdout rows — same anti-forgetting invariant as the loop itself).
    const adapterDataset = split.trainRowIds
      .map((id) => rows.find((row) => row.rowId === id))
      .filter((row): row is OmegaWeakTaskDatasetRow => row !== undefined);
    const useEchoTrainer = input.deps.adapterTrainer === undefined;
    const adapterTrainer = input.deps.adapterTrainer ?? createEchoAdapterTrainer();
    const adapterResult = await buildSkillAdapter({
      spec,
      dataset: adapterDataset,
      trainer: adapterTrainer,
      // promoteIf defers to the loop's gate decision — the adapter is promoted ONLY when
      // the candidate model cleared the same anti-forgetting bar (immediate + replay).
      promoteIf: () => gateDidPass
    });
    if (adapterResult.ok && adapterResult.adapter !== undefined) {
      const built: OmegaTrainedSkillAdapter = adapterResult.adapter;
      if (built.spec.status === "promoted" && input.deps.adapterLoadableProvider !== undefined) {
        const composed = composeSkillAdapters(baseModel, [built]);
        input.deps.adapterLoadableProvider.loadAdapters(composed);
      }
      skillAdapterLineage = {
        skillName,
        target: built.spec.target,
        status: built.spec.status === "promoted" ? "promoted" : "trained",
        weightsRef: built.weightsRef,
        rollbackRef: built.rollbackRef,
        echoTrainer: useEchoTrainer
      };
    } else {
      skillAdapterLineage = {
        skillName,
        target: adapterTarget,
        status: "blocked",
        blockedReason: adapterResult.blockedReason ?? "buildSkillAdapter returned ok:false without a reason",
        echoTrainer: useEchoTrainer
      };
    }
  }

  const agentSpecSelfImprovement =
    input.agentSpecSelfImprovement !== undefined
      ? runPostRunAgentSpecSelfImprovement({
          ...input.agentSpecSelfImprovement,
          baselineResults,
          candidateResults,
          ...(input.gate !== undefined ? { loopGate: input.gate } : {}),
          at
        })
      : undefined;

  const reasons = [
    candidateReason(cohort.selectedRowCount, candidateModelId, trainingExport.rowCount, trainerResult),
    `evaluated ${gate.comparedTasks} held-out tasks: ${gate.improved.length} improved, ${gate.regressed.length} regressed`,
    `gate decision: ${gate.decision}`,
    ...gate.reasons,
    ...(replayGateResult !== undefined
      ? [
          `replay-gate decision: ${replayGateResult.decision} (${replayGateResult.replayFixtureCount} fixture(s) across ${replayGateResult.competencyResults.length} earlier competency cluster(s))`,
          ...replayGateResult.reasons
        ]
      : []),
    ...(skillAdapterLineage !== undefined
      ? [
          `skill-adapter built for "${skillAdapterLineage.skillName}" (method: ${skillAdapterLineage.target.method}, status: ${skillAdapterLineage.status})${skillAdapterLineage.echoTrainer ? " [echo trainer — no real weights]" : ""}`
        ]
      : []),
    ...(agentSpecSelfImprovement !== undefined
      ? [
          `agent-spec self-improvement from completed-run trace ${agentSpecSelfImprovement.provenance.traceFingerprint.slice(0, 16)} proposed ${agentSpecSelfImprovement.outcome.proposal.changes.length} change(s); decision: ${agentSpecSelfImprovement.outcome.applied?.decision ?? "not-applied"}`
        ]
      : [])
  ];
  const summary =
    replayGateResult?.decision === "reject"
      ? `Rejected ${candidateModelId} (replay gate): ${replayGateResult.regressedCapabilities.join(", ")} regressed across earlier promoted competencies — kept ${baseModel}.`
      : gate.decision === "promote"
        ? `Promoted ${candidateModelId}: +${gate.improved.length}/-${gate.regressed.length} on held-out (rollback -> ${baseModel}).`
        : `Rejected ${candidateModelId}: net ${gate.netImprovement} on held-out (${gate.regressed.length} regressed) — kept ${baseModel}.`;

  const receipt = finalizeReceipt(input, {
    at,
    stage: "gated",
    outcome,
    decision: gate.decision,
    baseModel,
    candidateModelId,
    readiness,
    trainerResult,
    gate: gateSummary,
    ...(replayGateResult !== undefined ? { replayGate: replayGateResult } : {}),
    ...(skillAdapterLineage !== undefined ? { skillAdapter: skillAdapterLineage } : {}),
    ...(agentSpecSelfImprovement !== undefined ? { agentSpecSelfImprovement } : {}),
    ...(agentSpecSelfImprovement?.improvedSpec !== undefined ? { improvedAgentSpec: agentSpecSelfImprovement.improvedSpec } : {}),
    provenance,
    selectedAdaptationMode,
    adaptationModeJustification,
    reasons,
    summary
  });

  // Loop step 8: archive a REJECTED candidate so a future loop with the same evidence skips it
  // (above). Only rejects are recorded — governed early aborts produced no candidate and stay
  // retryable; a promote is, by definition, not known-bad.
  if (input.negativeLearningStore !== undefined && receipt.outcome === "rejected") {
    await input.negativeLearningStore.record(negativeLearningRecordFromReceipt(receipt, { recordedAt: at }));
  }

  return receipt;
}

interface ReceiptDraft {
  readonly at: string;
  readonly stage: OmegaSelfLearningLoopStage;
  readonly outcome: OmegaSelfLearningLoopOutcome;
  readonly decision?: OmegaAdaptationPromotionDecision;
  readonly baseModel: string;
  readonly candidateModelId?: string;
  readonly readiness: OmegaSelfLearningLoopReadiness;
  readonly trainerResult?: OmegaTrainerResult;
  readonly gate?: OmegaSelfLearningLoopGateSummary;
  readonly replayGate?: OmegaSelfLearningReplayGate;
  readonly skillAdapter?: OmegaSelfLearningLoopSkillAdapterLineage;
  readonly agentSpecSelfImprovement?: OmegaSelfLearningLoopAgentSpecSelfImprovement;
  readonly improvedAgentSpec?: AgentSpec;
  readonly provenance: OmegaSelfLearningLoopProvenance;
  readonly selectedAdaptationMode?: OmegaAdaptationMode;
  readonly adaptationModeJustification?: string;
  readonly reasons: readonly string[];
  readonly summary: string;
}

/**
 * Assemble the final receipt. The fingerprint is computed over a STABLE shape that excludes the
 * volatile fields (`at`, `loopId`, `fingerprint`) and references the sub-artifacts by their own
 * stable identity (cohort fingerprint, candidate model id, gate fingerprint) rather than their
 * timestamped bodies — so two runs with the same inputs + deps yield the same fingerprint.
 */
function finalizeReceipt(
  input: RunOmegaSelfLearningLoopInput,
  draft: ReceiptDraft
): OmegaSelfLearningLoopReceipt {
  const fingerprintShape = cleanObject({
    protocol: OMEGA_SELF_LEARNING_LOOP_PROTOCOL,
    stage: draft.stage,
    outcome: draft.outcome,
    decision: draft.decision,
    baseModel: draft.baseModel,
    candidateModelId: draft.candidateModelId,
    readiness: draft.readiness,
    provenance: draft.provenance,
    gate: draft.gate,
    // Include only the replay gate's stable identity fields (gateId + fingerprint) so the loop
    // receipt fingerprint is reproducible without re-running the replay evaluator.
    ...(draft.replayGate !== undefined
      ? { replayGateId: draft.replayGate.gateId, replayGateFingerprint: draft.replayGate.fingerprint, replayGateDecision: draft.replayGate.decision }
      : {}),
    // Skill-adapter lineage: include stable identity fields only (status + weightsRef + rollbackRef)
    // so the fingerprint is reproducible across trainer re-runs with the same echo trainer.
    ...(draft.skillAdapter !== undefined
      ? { skillAdapterSkillName: draft.skillAdapter.skillName, skillAdapterStatus: draft.skillAdapter.status, skillAdapterWeightsRef: draft.skillAdapter.weightsRef }
      : {}),
    ...(draft.agentSpecSelfImprovement !== undefined
      ? {
          agentSpecSelfImprovementTraceFingerprint: draft.agentSpecSelfImprovement.provenance.traceFingerprint,
          agentSpecSelfImprovementProposalFingerprint: draft.agentSpecSelfImprovement.provenance.proposalFingerprint,
          agentSpecSelfImprovementAppliedFingerprint: draft.agentSpecSelfImprovement.provenance.appliedFingerprint,
          agentSpecSelfImprovementDecision: draft.agentSpecSelfImprovement.outcome.applied?.decision,
          improvedAgentSpec: draft.improvedAgentSpec
        }
      : {}),
    selectedAdaptationMode: draft.selectedAdaptationMode,
    adaptationModeJustification: draft.adaptationModeJustification,
    reasons: draft.reasons,
    summary: draft.summary,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
  const fingerprint = stableFingerprint(fingerprintShape as JsonValue);

  return cleanObject<OmegaSelfLearningLoopReceipt>({
    protocol: OMEGA_SELF_LEARNING_LOOP_PROTOCOL,
    loopId: input.loopId ?? `self-learning-loop-${fingerprint.slice(0, 16)}`,
    fingerprint,
    at: draft.at,
    stage: draft.stage,
    outcome: draft.outcome,
    decision: draft.decision,
    baseModel: draft.baseModel,
    candidateModelId: draft.candidateModelId,
    readiness: draft.readiness,
    trainerResult: draft.trainerResult,
    gate: draft.gate,
    replayGate: draft.replayGate,
    skillAdapter: draft.skillAdapter,
    agentSpecSelfImprovement: draft.agentSpecSelfImprovement,
    improvedAgentSpec: draft.improvedAgentSpec,
    provenance: draft.provenance,
    selectedAdaptationMode: draft.selectedAdaptationMode,
    adaptationModeJustification: draft.adaptationModeJustification,
    reasons: draft.reasons,
    summary: draft.summary,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
}

export function omegaSelfLearningLoopReceiptToJson(receipt: OmegaSelfLearningLoopReceipt): JsonObject {
  return cleanObject(receipt);
}

export function summarizeOmegaSelfLearningLoopReceipt(receipt: OmegaSelfLearningLoopReceipt): JsonObject {
  return cleanObject({
    protocol: receipt.protocol,
    loopId: receipt.loopId,
    stage: receipt.stage,
    outcome: receipt.outcome,
    decision: receipt.decision,
    candidateModelId: receipt.candidateModelId,
    comparedTasks: receipt.gate?.comparedTasks,
    netImprovement: receipt.gate?.netImprovement,
    rollbackModelId: receipt.provenance.rollbackModelId
  });
}

export function isOmegaSelfLearningLoopReceipt(value: unknown): value is OmegaSelfLearningLoopReceipt {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_SELF_LEARNING_LOOP_PROTOCOL &&
    typeof value.fingerprint === "string" &&
    typeof value.loopId === "string" &&
    typeof value.outcome === "string"
  );
}

export function parseOmegaSelfLearningLoopReceipt(value: unknown): OmegaSelfLearningLoopReceipt {
  if (!isOmegaSelfLearningLoopReceipt(value)) {
    throw new Error("Value is not a valid omega-self-learning-loop/v0 receipt artifact.");
  }
  return value;
}

/**
 * The maximum ladder rank (inclusive) that is considered "lightweight/reversible" for the
 * dispatch gate. Ranks 0–2 are:
 *   0: memory/prompt/policy
 *   1: tool/workflow/communication
 *   2: model-route
 * Rank 3+ (adapter/sparse and heavier) require weight updates and are treated as "heavy".
 * This constant is the fail-closed guard: heavier rungs are only reachable when the cohort
 * readiness + held-out size (already verified above) justify them AND `dispatchByAdaptationMode`
 * is explicitly opted in.
 */
const LIGHTWEIGHT_MODE_MAX_RANK = 2;

/**
 * Conservative default adapter target: LoRA on the attention query + value projection layers,
 * rank 8, alpha 16. This is the smallest weight-level surface that can specialize a reasoning
 * behavior without touching MLP weights or all attention heads. Owners can inject a tighter or
 * broader target via `BuildSkillAdapterInput.spec` by providing their own `defineSkillAdapterSpec`
 * before calling the loop; this constant is used ONLY when the loop builds the adapter internally
 * in the weight-rung path (dispatchByAdaptationMode=true, rank > LIGHTWEIGHT_MODE_MAX_RANK).
 */
const OMEGA_DEFAULT_ADAPTER_TARGET: OmegaAdapterTarget = {
  method: "lora",
  targetModules: ["q_proj", "v_proj"],
  rank: 8,
  alpha: 16
};

/**
 * Derive a {@link OmegaWeaknessCluster} from the curated cohort and its selected rows.
 *
 * The cluster descriptor maps the cohort's observable shape into the signals the selector
 * understands. Signal derivation is conservative by construction:
 *   - `isKnowledgeGap` is inferred from judge kinds: a "output.contains" or "contains" failure
 *     is typically a missing-knowledge pattern (the model generated output but lacked the right
 *     information). We set it when at least one row has that judge kind.
 *   - `isReasoningPattern` is inferred from "correctness" / "reasoning" judge kinds that suggest
 *     a systematic behavioral pattern rather than a one-off routing error.
 *   - `evidenceVolume` = selectedRowCount (the curated, usable task evidence count).
 *   - `failureCount` = selectedRowCount (each selected row IS a failure the loop detected).
 *   - `capability` = the MOST POPULATED ready capability (the largest single failure cluster).
 *   - `hasReviewerCorrections` = any selected row carries a non-empty correction (all do, by
 *     cohort construction — `requireCorrection: true` is the default).
 *
 * The cluster is intentionally single-capability (the dominant one) because the selector is
 * a per-cluster planner. Multi-capability dispatch is future work (4C/4D).
 */
function selectAdaptationModeFromCohort(
  cohort: OmegaWeakTaskTrainingCohort,
  selectedRows: readonly OmegaWeakTaskDatasetRow[],
  at?: string
): OmegaAdaptationSelection {
  // Pick the most-populated ready capability as the representative cluster.
  const dominant = cohort.capabilities
    .slice()
    .sort((a, b) => b.rows - a.rows)[0];

  const capability = dominant?.capability ?? cohort.capabilities[0]?.capability ?? "unknown";
  const evidenceVolume = cohort.selectedRowCount;
  const failureCount = cohort.selectedRowCount;

  // Infer signals from judge kinds across the selected rows (conservative booleans).
  const allJudgeKinds = new Set(selectedRows.map((r) => r.judgeKind));
  const knowledgeJudges = new Set(["output.contains", "contains", "output_contains"]);
  const reasoningJudges = new Set(["correctness", "reasoning", "code_correctness", "code.correctness", "logic"]);

  const isKnowledgeGap = [...allJudgeKinds].some((k) => knowledgeJudges.has(k));
  const isReasoningPattern = !isKnowledgeGap && [...allJudgeKinds].some((k) => reasoningJudges.has(k));
  // Any selected row has a correction (cohort's requireCorrection default), so reviewer-quality
  // data is present.
  const hasReviewerCorrections = selectedRows.length > 0;

  const cluster: OmegaWeaknessCluster = {
    capability,
    failureCount,
    evidenceVolume,
    ...(isKnowledgeGap ? { isKnowledgeGap: true } : {}),
    ...(isReasoningPattern ? { isReasoningPattern: true } : {}),
    hasReviewerCorrections,
    // Default regression risk: medium (fail-closed; escalate only with more evidence).
    regressionRiskTier: "medium"
  };

  return selectOmegaAdaptationMode({ cluster, at: at ?? nowIso() });
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) {
    return OMEGA_SELF_LEARNING_LOOP_DEFAULT_HOLDOUT_RATIO;
  }
  return Math.min(1, Math.max(0, value));
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean))).sort();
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

/**
 * The receipt's first reason. A trainer that hands the loop a candidate trained elsewhere, as
 * `omega learn loop` does, marks its result `metadata.status: "supplied"`; the receipt then says the
 * loop trained nothing instead of "trained candidate".
 */
function candidateReason(curatedRows: number, candidateModelId: string, trainRows: number, trainerResult: OmegaTrainerResult): string {
  return trainerResult.metadata?.status === "supplied"
    ? `curated ${curatedRows} rows; candidate ${candidateModelId} was supplied, not trained by the loop (train split: ${trainRows} rows)`
    : `curated ${curatedRows} rows; trained candidate ${candidateModelId} on ${trainRows} rows`;
}

function normalizeAvailableTools(
  tools: readonly AgentSpecAvailableTool[] | undefined
): AgentSpecAvailableTool[] | undefined {
  if (tools === undefined) return undefined;
  const seen = new Set<string>();
  const result: AgentSpecAvailableTool[] = [];
  for (const tool of tools) {
    if (typeof tool?.name !== "string" || tool.name.length === 0 || seen.has(tool.name)) continue;
    seen.add(tool.name);
    const readOnly = typeof tool.annotations?.readOnly === "boolean" ? tool.annotations.readOnly : undefined;
    const destructive = typeof tool.annotations?.destructive === "boolean" ? tool.annotations.destructive : undefined;
    const annotations =
      readOnly !== undefined || destructive !== undefined
        ? {
            ...(readOnly !== undefined ? { readOnly } : {}),
            ...(destructive !== undefined ? { destructive } : {})
          }
        : undefined;
    const inputSchema =
      tool.inputSchema !== undefined &&
      tool.inputSchema !== null &&
      typeof tool.inputSchema === "object" &&
      !Array.isArray(tool.inputSchema)
        ? tool.inputSchema
        : undefined;
    result.push({
      name: tool.name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
      ...(annotations !== undefined ? { annotations } : {}),
      ...(typeof tool.mutating === "boolean" ? { mutating: tool.mutating } : {})
    });
  }
  return result;
}
