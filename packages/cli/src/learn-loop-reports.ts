// What `omega learn loop` prints: the evaluation beside the receipt, the dry run, and the default receipt report.
import {
  createOmegaWeakTaskTrainingCohort,
  weakTaskCohortHoldoutSplit,
  type OmegaSelfLearningLoopReceipt,
  type OmegaWeakTaskDatasetRow,
  type OmegaWeakTaskTrainingCohortPolicy
} from "@omega/core";
import {
  LEARN_LOOP_OVERLAP_WARNING,
  LEARN_LOOP_SCORER,
  learnLoopGraderScorer,
  learnLoopRowScores,
  type LearnLoopAnswerSource,
  type LearnLoopEvaluation,
  type LearnLoopTrainFile
} from "./learn-loop-evaluation.js";

/** The evaluation flags `omega learn loop` was given, once they are known to be complete. */
export interface LearnLoopEvaluationPlan {
  readonly baseModel: string;
  readonly candidateModel: string;
  readonly trainFile: string;
  readonly outputs?: string;
  readonly passThreshold: number;
  /** The `<provider>:<model>` that scores by meaning; absent only with `--overlap-scoring`. */
  readonly graderModel?: string;
  /** `--overlap-scoring` was given: score by shared words, with a warning. */
  readonly overlapScoring: boolean;
}

/** What was evaluated and how, beside the receipt: the answer source, the scorer and each held-out row's two scores. */
export function learnLoopEvaluationReport(
  receipt: OmegaSelfLearningLoopReceipt,
  plan: LearnLoopEvaluationPlan,
  source: LearnLoopAnswerSource,
  trainFile: LearnLoopTrainFile,
  scored: LearnLoopEvaluation["scored"],
  graderCalls?: number
): Record<string, unknown> {
  const evaluated = scored.has(plan.baseModel) && scored.has(plan.candidateModel);
  const rows = learnLoopRowScores(receipt.provenance.holdoutRowIds, scored, plan.baseModel, plan.candidateModel);
  const passed = (side: "baseline" | "candidate"): number => rows.filter((row) => row[side]?.passed === true).length;
  return {
    evaluated,
    answers: source.kind === "models" ? "model calls" : `recorded answers in ${source.path}`,
    scorer: plan.graderModel !== undefined ? learnLoopGraderScorer(plan.graderModel) : LEARN_LOOP_SCORER,
    ...(plan.graderModel !== undefined && graderCalls !== undefined ? { graderCalls } : {}),
    ...(plan.graderModel === undefined ? { warning: LEARN_LOOP_OVERLAP_WARNING } : {}),
    passThreshold: plan.passThreshold,
    trainFile: { path: trainFile.path, examples: trainFile.examples, sha256: trainFile.sha256 },
    // The training-file check runs on the held-out rows before their first answer is fetched.
    heldOutChecked: evaluated,
    ...(evaluated
      ? {
          baseline: { model: plan.baseModel, passed: passed("baseline"), of: rows.length },
          candidate: { model: plan.candidateModel, passed: passed("candidate"), of: rows.length },
          rows
        }
      : {})
  };
}

/**
 * `--dry-run`: curate and split as the loop would, and report it. Nothing is trained or evaluated,
 * no gate runs, and the outcome is `dry-run`, never a promotion.
 */
export function learnLoopDryRunReport(
  rows: readonly OmegaWeakTaskDatasetRow[],
  policy: OmegaWeakTaskTrainingCohortPolicy,
  holdoutRatio: number | undefined,
  at: string | undefined
): Record<string, unknown> {
  const cohort = createOmegaWeakTaskTrainingCohort({
    rows,
    ...(Object.keys(policy).length > 0 ? { policy } : {}),
    ...(at !== undefined ? { at } : {})
  });
  const ratio = holdoutRatio === undefined || !Number.isFinite(holdoutRatio) ? 0.2 : Math.min(1, Math.max(0, holdoutRatio));
  const split = weakTaskCohortHoldoutSplit(cohort, rows, { holdoutRatio: ratio });
  return {
    mode: "dry-run",
    outcome: "dry-run",
    promoted: false,
    readiness: {
      readyForTraining: cohort.readyForTraining,
      selectedRowCount: cohort.selectedRowCount,
      readyCapabilities: cohort.readyCapabilities,
      reasons: cohort.reasons
    },
    split: {
      holdoutRatio: split.holdoutRatio,
      trainRowIds: split.trainRowIds,
      holdoutRowIds: split.holdoutRowIds,
      byCapability: split.byCapability
    },
    summary:
      `Dry run: nothing was trained or evaluated, and nothing is promoted. ${split.trainRowIds.length} train rows, ` +
      `${split.holdoutRowIds.length} held-out rows${cohort.readyForTraining ? "" : "; the cohort is not ready for training"}. ` +
      "To evaluate a candidate, train it on the --out file of learn export --holdout-out, then pass " +
      "--candidate-model, --base-model and --train-file."
  };
}

/**
 * Default (non-`--json`) operator report: the governed loop's outcome + readiness + gate summary
 * + lineage, the four things an operator/CI needs to act on. Unlike the thin core summary this
 * keeps the full readiness verdict (critical on early aborts), the gate detail (improved/regressed/
 * reasons), and the provenance/rollback lineage. `rollbackModelId` is mirrored to the top level so
 * the loop's headline rollback target is visible without reading into `lineage`. Use `--json` for
 * the complete receipt artifact.
 */
export function learnLoopReceiptReport(receipt: OmegaSelfLearningLoopReceipt): Record<string, unknown> {
  return {
    loopId: receipt.loopId,
    stage: receipt.stage,
    outcome: receipt.outcome,
    decision: receipt.decision,
    candidateModelId: receipt.candidateModelId,
    rollbackModelId: receipt.provenance.rollbackModelId,
    readiness: receipt.readiness,
    gate: receipt.gate,
    lineage: {
      cohortId: receipt.provenance.cohortId,
      cohortFingerprint: receipt.provenance.cohortFingerprint,
      holdoutRatio: receipt.provenance.holdoutRatio,
      trainRowIds: receipt.provenance.trainRowIds,
      holdoutRowIds: receipt.provenance.holdoutRowIds,
      sourceExperienceIds: receipt.provenance.sourceExperienceIds,
      evidenceRefs: receipt.provenance.evidenceRefs,
      ...(receipt.provenance.gateFingerprint !== undefined ? { gateFingerprint: receipt.provenance.gateFingerprint } : {})
    },
    summary: receipt.summary
  };
}
