// Phase 12D — real-work evaluations (offline/deterministic slice): the fixture contract + result types.
//
// The eval harness scores what a COMPLETED real task leaves behind. It binds to the REAL managed-task
// record shapes in `@omega/core` (managed/** via `@omega/core/harness-os-managed-agents`) rather than
// re-inventing them: a {@link WorkTaskRecord} is a thin, versioned eval envelope that EMBEDS the real
// `ManagedTaskRecord` (steps with statuses, receipts, artifacts-with-hashes, approvals, spend, and the
// createdAt/updatedAt timestamps) and adds only the eval metadata core does not carry — the task-spec
// id + trial index (for pass^k over repeated trials) and an optional deliverable pair (for the
// artifact-quality axis).
//
// WHAT IS BOUND vs DEFINED (reported with the packet):
//   - BOUND (imported from @omega/core/harness-os-managed-agents): ManagedTaskRecord, ManagedTaskStatus,
//     TaskStepResult, TaskSpend, ApprovalRecord (and, transitively, ArtifactRef / GroundTruthReceiptStatus).
//   - DEFINED here (core has no equivalent): the WorkTaskRecord eval envelope, the WorkCategory mirror
//     (core's `WorkCategory` in harness-os/work-agent/types.ts is NOT exposed on a public export subpath),
//     the per-metric result shapes, and the scorecard.

import type { ManagedTaskRecord, ManagedTaskStatus } from "@omega/core/harness-os-managed-agents";

/** Stable schema version stamped on every fixture record. */
export const WORK_TASK_RECORD_VERSION = "omega-work-task-record/v1";

/**
 * The seven work categories, MIRRORED from `@omega/core` (harness-os/work-agent/types.ts `WorkCategory`).
 * Core does not export this union on a public subpath, so the eval package mirrors it verbatim; if a
 * later phase publishes it, swap this for the import. (Reported to the lead as a "defined, not bound".)
 */
export type WorkCategory =
  | "research"
  | "code"
  | "documents"
  | "browser"
  | "operations"
  | "data"
  | "project";

/**
 * One completed real task, as the eval harness consumes it: the REAL managed task record plus the eval
 * metadata core does not carry. Trials of the SAME task spec share `taskSpecId` (the pass^k grouping key)
 * and differ by `trialIndex`. The optional deliverable pair feeds the artifact-quality axis; absent ⇒
 * that task contributes a null quality score (no basis), never a fabricated one.
 */
export interface WorkTaskRecord {
  readonly version: typeof WORK_TASK_RECORD_VERSION;
  /** The task SPEC id (not the run id): repeated trials of the same spec share it, for reliability pass^k. */
  readonly taskSpecId: string;
  /** The work category this task belongs to (mirrored `WorkCategory`). */
  readonly category: WorkCategory;
  /** 0-based trial index within this spec's trial group. */
  readonly trialIndex: number;
  /** The real, evidence-backed managed task record this trial produced (bound to @omega/core). */
  readonly task: ManagedTaskRecord;
  /** Reference deliverable (expected) for the artifact-quality axis; absent ⇒ null quality. */
  readonly expectedDeliverable?: string;
  /** Produced deliverable (actual) for the artifact-quality axis; absent ⇒ null quality. */
  readonly actualDeliverable?: string;
}

/** A distribution summary over a set of numbers. All fields are honest reads of the provided values. */
export interface DistributionSummary {
  readonly count: number;
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly median: number;
  readonly p95: number;
  readonly total: number;
}

/** Time-to-completion over the COMPLETED tasks (wall-clock = updatedAt − createdAt), or null when none. */
export interface TimeToCompletionResult {
  readonly completedTasks: number;
  readonly seconds: DistributionSummary;
}

/** Approval burden: approvals requested/granted per task and per category. */
export interface ApprovalBurdenResult {
  readonly tasks: number;
  readonly approvalsRequested: number;
  readonly approvalsGranted: number;
  readonly approvalsDenied: number;
  readonly requestedPerTaskMean: number;
  readonly requestedPerTaskMedian: number;
  /** Per-category rollup (only categories present in the records appear). */
  readonly byCategory: Readonly<Record<string, ApprovalBurdenCategory>>;
}

export interface ApprovalBurdenCategory {
  readonly tasks: number;
  readonly approvalsRequested: number;
  readonly approvalsGranted: number;
  readonly requestedPerTask: number;
}

/** Cost per task over the provided task runs, or null when there are no records. */
export interface CostPerTaskResult {
  readonly tasks: number;
  readonly costUsd: DistributionSummary;
  readonly tokens: DistributionSummary;
}

/** Reliability: pass^k (all-k-must-pass) over trial groups, plus a 95% accuracy CI. Never simulated. */
export interface ReliabilityResult {
  /** Number of distinct task specs (trial groups). */
  readonly taskSpecs: number;
  readonly trials: number;
  /** Task specs with at least one completed trial. */
  readonly specsWithAnyPass: number;
  /** pass^k keyed by k (string). k=1 is the mean single-trial pass rate. */
  readonly passHatK: Readonly<Record<string, number>>;
  /** 95% Wilson score interval on the per-spec any-pass rate. */
  readonly anyPassCi95: { readonly low: number; readonly high: number; readonly method: string };
}

/** A failed task turned into a regression fixture entry, for a later re-run pack. */
export interface RegressionFixture {
  readonly taskSpecId: string;
  readonly category: WorkCategory;
  readonly taskId: string;
  readonly status: ManagedTaskStatus;
  readonly failureReason?: string;
  readonly failureCode?: string;
  /** Indexes of the steps that failed (from the step results). */
  readonly failedStepIndexes: readonly number[];
}

/** Per-task artifact-quality score (null when the record carries no expected/actual deliverable pair). */
export interface ArtifactQualityPerTask {
  readonly taskSpecId: string;
  readonly trialIndex: number;
  readonly score: number | null;
}

export interface ArtifactQualityResult {
  /** How many records had a gradable expected+actual deliverable pair. */
  readonly scored: number;
  /** How many records lacked a basis (null score). */
  readonly ungradable: number;
  /** Mean score over the gradable records, or null when none were gradable. */
  readonly meanScore: number | null;
  readonly perTask: readonly ArtifactQualityPerTask[];
}

/** Stable schema version stamped on the suite scorecard. */
export const WORK_AGENT_EVAL_SCORECARD_VERSION = "omega-work-agent-eval/v1";

/**
 * The versioned suite scorecard. Every metric is nullable: a metric with no basis in the provided
 * records (e.g. no completed task for time-to-completion) is an honest `null`, never a zero-filled fake.
 */
export interface WorkAgentEvalScorecard {
  readonly version: typeof WORK_AGENT_EVAL_SCORECARD_VERSION;
  readonly records: number;
  readonly taskSpecs: number;
  readonly timeToCompletion: TimeToCompletionResult | null;
  readonly approvalBurden: ApprovalBurdenResult | null;
  readonly costPerTask: CostPerTaskResult | null;
  readonly reliability: ReliabilityResult | null;
  readonly artifactQuality: ArtifactQualityResult | null;
  readonly regressions: readonly RegressionFixture[];
}
