import {
  benchmarkOutcomesToLearningExperiences,
  type AgentSpec,
  type BenchmarkLearningBridgeOptions,
  type BenchmarkTaskOutcome,
  type ContinualLearningEngine,
  type LearningExperience,
  type LearningItem
} from "@omega/core";
import type {
  TerminalBenchOfficialFailureFeedback,
  TerminalBenchOfficialFailureFeedbackTrialSignal
} from "./official-failure-feedback.js";

/**
 * Terminal-Bench → continual-learning feed: turn the REDACTED, review-gated failure feedback emitted
 * by an official Terminal-Bench run into `LearningExperience`s the framework's `ContinualLearningEngine`
 * can capture — the in-product "give the benchmark learning back to the arch layer" loop.
 *
 * This is the bench-side adapter for core's `benchmark-learning-bridge`. It deliberately carries NO
 * raw task content across the boundary: it consumes only the failure feedback's GENERALIZABLE,
 * category-keyed `lesson` per trial plus audit-only `omega://` evidence refs. It is fail-closed three
 * times over:
 *   1. Feedback-level integrity gate — a feedback not certified `instructionsRedacted`, with
 *      `promotionAllowed:false` and `rawTrialInstructionImported:false`, yields NOTHING.
 *   2. Per-signal gate — only signals that are themselves `reviewRequired` + `promotionAllowed:false`
 *      are mapped.
 *   3. Core bridge gate — every produced experience is `metadata.benchmarkPrivate:true`, which the
 *      learning engine routes to REVIEW and never auto-promotes; an empty lesson yields no experience.
 */

export const TERMINAL_BENCH_LEARNING_BENCHMARK = "terminal-bench" as const;

/** Map a single redacted trial signal to a core `BenchmarkTaskOutcome`. */
export function terminalBenchTrialSignalToBenchmarkOutcome(
  signal: TerminalBenchOfficialFailureFeedbackTrialSignal,
  feedback: Pick<TerminalBenchOfficialFailureFeedback, "modelName">
): BenchmarkTaskOutcome {
  return {
    benchmark: TERMINAL_BENCH_LEARNING_BENCHMARK,
    taskId: signal.taskId,
    // Unknown resolution (null) is treated as not-resolved, so the lesson lands as a correction.
    resolved: signal.isResolved === true,
    failureMode: signal.failureMode,
    ...(feedback.modelName !== undefined ? { model: feedback.modelName } : {}),
    lesson: signal.lesson,
    evidenceRefs: signal.evidenceRefs,
    // Provenance tags only — these are the same tags the engine blocks from promotion.
    tags: [signal.category, signal.severity, ...signal.blockedPromotionTags]
  };
}

/**
 * Whether a feedback is certified safe to learn from. Fail-closed: anything other than a fully
 * redacted, non-promotable, no-raw-instruction feedback is refused.
 */
export function isTerminalBenchFeedbackLearnable(feedback: TerminalBenchOfficialFailureFeedback): boolean {
  const integrity = feedback.integrity;
  return (
    integrity?.benchmarkPrivate === true &&
    integrity?.instructionsRedacted === true &&
    integrity?.rawTrialInstructionImported === false &&
    integrity?.promotionAllowed === false
  );
}

/**
 * Map a whole official failure feedback to core `BenchmarkTaskOutcome`s. Returns `[]` when the
 * feedback is not certified redacted/non-promotable (fail-closed). Only per-signal entries that are
 * themselves review-required and promotion-blocked are mapped.
 */
export function terminalBenchFeedbackToBenchmarkOutcomes(
  feedback: TerminalBenchOfficialFailureFeedback
): BenchmarkTaskOutcome[] {
  if (!isTerminalBenchFeedbackLearnable(feedback)) {
    return [];
  }
  return feedback.trialSignals
    .filter((signal) => signal.reviewRequired === true && signal.promotionAllowed === false)
    .map((signal) => terminalBenchTrialSignalToBenchmarkOutcome(signal, feedback));
}

/**
 * Map an official failure feedback directly to review-gated `LearningExperience`s. A `BenchmarkLearningBridgeOptions`
 * may add a STRICTER per-lesson redaction gate; the feedback-level integrity gate is always applied first.
 */
export function terminalBenchFeedbackToLearningExperiences(
  feedback: TerminalBenchOfficialFailureFeedback,
  options: BenchmarkLearningBridgeOptions = {}
): LearningExperience[] {
  const outcomes = terminalBenchFeedbackToBenchmarkOutcomes(feedback);
  if (outcomes.length === 0) {
    return [];
  }
  return benchmarkOutcomesToLearningExperiences(outcomes, {
    source: options.source ?? `terminal-bench/official/${feedback.runId}`,
    ...(options.isRedacted ? { isRedacted: options.isRedacted } : {})
  });
}

/**
 * Close the loop in-product: capture an official Terminal-Bench failure feedback into the supplied
 * `ContinualLearningEngine` as review-gated learning for `agent`. Returns the captured items (each
 * lands as a candidate/review item — never auto-promoted — because of the benchmarkPrivate gate).
 */
export async function captureTerminalBenchFeedbackToLearning(
  engine: ContinualLearningEngine,
  agent: AgentSpec,
  feedback: TerminalBenchOfficialFailureFeedback,
  options: BenchmarkLearningBridgeOptions = {}
): Promise<LearningItem[]> {
  const experiences = terminalBenchFeedbackToLearningExperiences(feedback, options);
  const captured: LearningItem[] = [];
  for (const experience of experiences) {
    captured.push(...(await engine.captureExperience(agent, experience)));
  }
  return captured;
}
