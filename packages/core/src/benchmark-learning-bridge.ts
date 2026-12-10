import type { JsonObject } from "./types.js";
import type { LearningExperience, LearningExperienceOutcome } from "./learning.js";

/**
 * Benchmark → learning bridge: turn a benchmark task OUTCOME (e.g. a Terminal-Bench task that resolved
 * or failed, with a generalizable lesson) into a `LearningExperience` the `ContinualLearningEngine`
 * can capture — so the framework actually "learns" from how its agents do on benchmarks (the mandated
 * Track-C → Track-A feeder).
 *
 * SAFE BY CONSTRUCTION (fail-closed against benchmark contamination):
 *   - It learns GENERALIZABLE lessons, never raw task content. An outcome with no `lesson` (or one a
 *     supplied `isRedacted` predicate rejects) produces NO experience — the agent never memorizes a
 *     specific task's solution/inputs (which would be overfitting / leaderboard contamination).
 *   - Every produced experience carries `metadata.benchmarkPrivate = true`, which the learning engine's
 *     `isPromotionBlocked` already treats as "route to REVIEW, never auto-promote" — so a benchmark
 *     lesson informs the agent only after governance approves it, it can never silently auto-apply.
 *
 * Core-owned (no dependency on `@omega/bench`): the bench package maps its `failure-taxonomy` /
 * `official-failure-feedback` signals into `BenchmarkTaskOutcome` and calls this.
 */

export interface BenchmarkTaskOutcome {
  /** Benchmark name, e.g. "terminal-bench". */
  readonly benchmark: string;
  /** Task identifier, e.g. "swe-bench-fsspec". */
  readonly taskId: string;
  /** Did the agent resolve the task? */
  readonly resolved: boolean;
  /** Harness failure mode for an unresolved task, e.g. "agent_timeout" | "unknown_agent_error" | "unset". */
  readonly failureMode?: string;
  /** Model used (for provenance only — not a lesson). */
  readonly model?: string;
  /**
   * The GENERALIZABLE, redacted lesson — a transferable insight ("prefer absolute paths for file
   * deliverables", "mirror sibling method signatures"), NOT the task's specific solution/inputs.
   * Required: an outcome without a lesson yields no experience (nothing safe to learn).
   */
  readonly lesson?: string;
  /** Audit-only references (run ids, artifact ids) — never task content. */
  readonly evidenceRefs?: readonly string[];
  /** Extra tags to attach (always joined with benchmark/task tags). */
  readonly tags?: readonly string[];
  /** Confidence in the lesson (0..1). Defaults by outcome. */
  readonly confidence?: number;
}

export interface BenchmarkLearningBridgeOptions {
  /**
   * Stricter redaction gate: return `true` if the lesson is safe (generalizable, no task-private
   * content). When provided and it returns false, the outcome is dropped. The benchmarkPrivate
   * review-gate is ALWAYS applied regardless; this is an additional fail-closed filter.
   */
  readonly isRedacted?: (lesson: string) => boolean;
  /** Source label for provenance (default the benchmark name). */
  readonly source?: string;
}

const OUTCOME: Record<"resolved" | "failed", LearningExperienceOutcome> = {
  resolved: "succeeded",
  failed: "failed"
};

/**
 * Map one benchmark outcome to a review-gated `LearningExperience`, or `undefined` when there is
 * nothing safe to learn (no generalizable lesson, or the redaction gate rejects it).
 */
export function benchmarkOutcomeToLearningExperience(
  outcome: BenchmarkTaskOutcome,
  options: BenchmarkLearningBridgeOptions = {}
): LearningExperience | undefined {
  const lesson = (outcome.lesson ?? "").trim();
  if (lesson.length === 0) {
    return undefined; // nothing generalizable to learn — never memorize the raw task
  }
  if (options.isRedacted && !options.isRedacted(lesson)) {
    return undefined; // fail-closed: the supplied gate flagged it as not safely redacted
  }
  const result = outcome.resolved ? OUTCOME.resolved : OUTCOME.failed;
  const summary = outcome.resolved
    ? `${outcome.benchmark} task '${outcome.taskId}' resolved`
    : `${outcome.benchmark} task '${outcome.taskId}' failed${outcome.failureMode ? ` (${outcome.failureMode})` : ""}`;
  const metadata: JsonObject = {
    // The review-gate: the engine's isPromotionBlocked routes this to candidate/review, never auto-promote.
    benchmarkPrivate: true,
    benchmark: outcome.benchmark,
    taskId: outcome.taskId,
    resolved: outcome.resolved,
    ...(outcome.failureMode !== undefined ? { failureMode: outcome.failureMode } : {}),
    ...(outcome.model !== undefined ? { model: outcome.model } : {})
  };
  return {
    kind: "evaluation",
    summary,
    outcome: result,
    // A resolved task's lesson is a reinforcement; a failed task's lesson is a correction.
    ...(outcome.resolved ? { lesson } : { correction: lesson, lesson }),
    source: options.source ?? outcome.benchmark,
    confidence: clamp01(outcome.confidence ?? (outcome.resolved ? 0.6 : 0.75)),
    ...(outcome.evidenceRefs && outcome.evidenceRefs.length ? { evidenceRefs: [...outcome.evidenceRefs] } : {}),
    tags: uniqueTags(["benchmark", outcome.benchmark, outcome.taskId, outcome.resolved ? "resolved" : "failed", ...(outcome.tags ?? [])]),
    metadata
  };
}

/** Batch map — drops outcomes with nothing safe to learn. */
export function benchmarkOutcomesToLearningExperiences(
  outcomes: readonly BenchmarkTaskOutcome[],
  options: BenchmarkLearningBridgeOptions = {}
): LearningExperience[] {
  const out: LearningExperience[] = [];
  for (const outcome of outcomes) {
    const experience = benchmarkOutcomeToLearningExperience(outcome, options);
    if (experience) out.push(experience);
  }
  return out;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function uniqueTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const trimmed = tag.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}
