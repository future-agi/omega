import type {
  AgentSpec,
  BenchmarkLearningBridgeOptions,
  ContinualLearningEngine,
  LearningItem
} from "@omega/core";
import type { TerminalBenchOfficialFailureFeedback } from "./official-failure-feedback.js";
import { captureTerminalBenchFeedbackToLearning, isTerminalBenchFeedbackLearnable } from "./official-learning-feed.js";

/**
 * Phase 4D — weak-task feeder hook: opt-in function that routes a COMPLETED benchmark run's
 * redacted, review-gated outcomes through `captureTerminalBenchFeedbackToLearning` into the
 * weak-task learning dataset.
 *
 * DEFAULT OFF: when `enabled` is absent or `false`, the function is a no-op and returns `[]`,
 * making the call path byte-identical to not calling it at all. No run auto-invokes this feeder
 * unless the caller explicitly sets `enabled: true`.
 *
 * FAIL-CLOSED: only certified-redacted feedback flows. If the feedback is not certified
 * (`instructionsRedacted`, `benchmarkPrivate`, `promotionAllowed:false`,
 * `rawTrialInstructionImported:false`), the feeder refuses and returns `[]`. The existing
 * `captureTerminalBenchFeedbackToLearning` / `isTerminalBenchFeedbackLearnable` contracts are
 * the enforcement layer — this wrapper respects them and adds NO bypass path.
 */

export interface WeakTaskFeederOptions {
  /**
   * Must be explicitly `true` to enable the feeder. When absent or `false`, the hook is a no-op
   * and the run is byte-identical to not calling the feeder at all.
   */
  readonly enabled?: boolean;
  /**
   * Optional extra learning bridge options forwarded verbatim to
   * `captureTerminalBenchFeedbackToLearning` (e.g. a stricter `isRedacted` predicate).
   */
  readonly bridgeOptions?: BenchmarkLearningBridgeOptions;
}

export interface WeakTaskFeederResult {
  /** Whether the feeder was active (enabled + certified feedback). */
  readonly fed: boolean;
  /** Items captured into the engine (empty when the feeder is OFF or feedback is uncertified). */
  readonly items: readonly LearningItem[];
  /**
   * Reason the feeder declined to feed, when `fed` is `false`:
   *   - `"disabled"` — `enabled` was absent or `false`.
   *   - `"uncertified"` — feedback did not pass the redaction/integrity gate.
   */
  readonly declineReason?: "disabled" | "uncertified";
}

/**
 * Opt-in feeder hook: when `options.enabled === true`, feeds a completed run's redacted,
 * review-gated outcomes into the learning engine as weak-task candidates.
 *
 * Safety invariants:
 *   1. Default OFF — returns `{ fed: false, items: [], declineReason: "disabled" }` unless
 *      `options.enabled` is explicitly `true`.
 *   2. Fail-closed — uncertified feedback (not fully redacted/non-promotable) returns
 *      `{ fed: false, items: [], declineReason: "uncertified" }` with no side-effects.
 *   3. No core/CLI imports modified — consumes `@omega/core` barrel only.
 */
export async function feedWeakTaskOutcomesToLearning(
  engine: ContinualLearningEngine,
  agent: AgentSpec,
  feedback: TerminalBenchOfficialFailureFeedback,
  options: WeakTaskFeederOptions = {}
): Promise<WeakTaskFeederResult> {
  // Gate 1 — default OFF.
  if (options.enabled !== true) {
    return { fed: false, items: [], declineReason: "disabled" };
  }

  // Gate 2 — fail-closed redaction/integrity check (delegates to existing contract).
  if (!isTerminalBenchFeedbackLearnable(feedback)) {
    return { fed: false, items: [], declineReason: "uncertified" };
  }

  // Feed path — certified and enabled.
  const items = await captureTerminalBenchFeedbackToLearning(
    engine,
    agent,
    feedback,
    options.bridgeOptions ?? {}
  );

  return { fed: true, items };
}
