// Phase 12D — deterministic metric evaluators over a set of {@link WorkTaskRecord}s.
//
// Every evaluator is pure and deterministic (no clock, no RNG): the same records always produce the
// same numbers, so a scorecard is reproducible and diffable. Reliability reuses the ALREADY-PROVEN
// pass^k + Wilson-CI math from `../official-reliability.ts` rather than re-deriving it. A metric with no
// basis in the records returns `null` (the caller renders an honest null), never a zero-filled fake.

import { passHatKEstimator, wilsonScoreInterval } from "../official-reliability.js";
import type {
  ApprovalBurdenCategory,
  ApprovalBurdenResult,
  CostPerTaskResult,
  DistributionSummary,
  RegressionFixture,
  ReliabilityResult,
  TimeToCompletionResult,
  WorkTaskRecord
} from "./types.js";

// --- distribution helpers (pure) ------------------------------------------------------------------

function sum(values: readonly number[]): number {
  return values.reduce((total, v) => total + v, 0);
}

function median(sorted: readonly number[]): number {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/** Nearest-rank percentile (p in 0..100), matching the official reliability roll-up's convention. */
function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

/** Summarize a non-empty list of numbers. Callers guard emptiness (an empty metric is a null, above). */
export function summarizeDistribution(values: readonly number[]): DistributionSummary {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    min: sorted.length > 0 ? sorted[0]! : 0,
    max: sorted.length > 0 ? sorted[sorted.length - 1]! : 0,
    mean: sorted.length > 0 ? sum(sorted) / sorted.length : 0,
    median: median(sorted),
    p95: percentile(sorted, 95),
    total: sum(sorted)
  };
}

// --- task-status predicates (bound to the real ManagedTaskStatus) ---------------------------------

/** A trial "passes" for reliability iff its managed task reached the terminal `completed` state. */
export function isCompleted(record: WorkTaskRecord): boolean {
  return record.task.status === "completed";
}

/** A trial is a failure (regression candidate) iff its managed task ended `failed` or `denied`. */
export function isFailure(record: WorkTaskRecord): boolean {
  return record.task.status === "failed" || record.task.status === "denied";
}

// --- metric 1: time-to-completion -----------------------------------------------------------------

/** Wall-clock seconds for a completed task, from the real record timestamps, or undefined when invalid. */
function completionSeconds(record: WorkTaskRecord): number | undefined {
  const start = Date.parse(record.task.createdAt);
  const end = Date.parse(record.task.updatedAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return undefined;
  return (end - start) / 1000;
}

/** Time-to-completion distribution over the COMPLETED tasks, or null when none completed with valid times. */
export function timeToCompletion(records: readonly WorkTaskRecord[]): TimeToCompletionResult | null {
  const seconds = records
    .filter(isCompleted)
    .map(completionSeconds)
    .filter((s): s is number => s !== undefined);
  if (seconds.length === 0) return null;
  return { completedTasks: seconds.length, seconds: summarizeDistribution(seconds) };
}

// --- metric 2: approval burden --------------------------------------------------------------------

/** Approvals REQUESTED on a task = resolved approval records + an unresolved pending request, if any. */
function requestedCount(record: WorkTaskRecord): number {
  return record.task.approvals.length + (record.task.pendingApproval !== undefined ? 1 : 0);
}

function grantedCount(record: WorkTaskRecord): number {
  return record.task.approvals.filter((a) => a.status === "approved").length;
}

function deniedCount(record: WorkTaskRecord): number {
  return record.task.approvals.filter((a) => a.status === "denied").length;
}

/** Approval burden (approvals per task, and per category), or null when there are no records. */
export function approvalBurden(records: readonly WorkTaskRecord[]): ApprovalBurdenResult | null {
  if (records.length === 0) return null;
  const requested = records.map(requestedCount);
  const requestedSorted = [...requested].sort((a, b) => a - b);
  const byCategoryAcc = new Map<string, { tasks: number; requested: number; granted: number }>();
  for (const record of records) {
    const acc = byCategoryAcc.get(record.category) ?? { tasks: 0, requested: 0, granted: 0 };
    acc.tasks += 1;
    acc.requested += requestedCount(record);
    acc.granted += grantedCount(record);
    byCategoryAcc.set(record.category, acc);
  }
  const byCategory: Record<string, ApprovalBurdenCategory> = {};
  for (const [category, acc] of byCategoryAcc) {
    byCategory[category] = {
      tasks: acc.tasks,
      approvalsRequested: acc.requested,
      approvalsGranted: acc.granted,
      requestedPerTask: acc.requested / acc.tasks
    };
  }
  return {
    tasks: records.length,
    approvalsRequested: sum(requested),
    approvalsGranted: sum(records.map(grantedCount)),
    approvalsDenied: sum(records.map(deniedCount)),
    requestedPerTaskMean: sum(requested) / records.length,
    requestedPerTaskMedian: median(requestedSorted),
    byCategory
  };
}

// --- metric 3: cost per task ----------------------------------------------------------------------

/** Cost + token distributions over the provided task runs, or null when there are no records. */
export function costPerTask(records: readonly WorkTaskRecord[]): CostPerTaskResult | null {
  if (records.length === 0) return null;
  return {
    tasks: records.length,
    costUsd: summarizeDistribution(records.map((r) => r.task.spend.costUsd)),
    tokens: summarizeDistribution(records.map((r) => r.task.spend.tokens))
  };
}

// --- metric 4: reliability pass^k -----------------------------------------------------------------

/** The k-grid the reliability roll-up reports over, derived from the smallest trial group. */
function passKGrid(minTrials: number): number[] {
  const ks = new Set<number>([1]);
  for (let power = 1; 2 ** power <= minTrials; power += 1) ks.add(2 ** power);
  if (minTrials >= 5) ks.add(5);
  if (minTrials >= 10) ks.add(10);
  return Array.from(ks).sort((a, b) => a - b);
}

/**
 * Reliability pass^k over the provided trial groups (grouped by `taskSpecId`) — the all-k-must-pass
 * rate, NEVER simulated: `passHatK[k]` is the average over specs with ≥k trials of C(c,k)/C(n,k), where
 * n = trials and c = completed trials. Reuses `passHatKEstimator` from the official reliability module.
 * Returns null when there are no records.
 */
export function reliabilityPassHatK(records: readonly WorkTaskRecord[]): ReliabilityResult | null {
  if (records.length === 0) return null;
  const groups = new Map<string, WorkTaskRecord[]>();
  for (const record of records) {
    const list = groups.get(record.taskSpecId) ?? [];
    list.push(record);
    groups.set(record.taskSpecId, list);
  }
  const groupList = Array.from(groups.values());
  const sizes = groupList.map((g) => g.length);
  const minTrials = Math.min(...sizes);
  const completedCounts = groupList.map((g) => g.filter(isCompleted).length);

  const passHatK: Record<string, number> = {};
  for (const k of passKGrid(minTrials)) {
    const scores: number[] = [];
    groupList.forEach((group, i) => {
      if (group.length >= k) scores.push(passHatKEstimator(group.length, completedCounts[i]!, k));
    });
    if (scores.length > 0) passHatK[String(k)] = sum(scores) / scores.length;
  }
  const specsWithAnyPass = completedCounts.filter((c) => c > 0).length;
  return {
    taskSpecs: groupList.length,
    trials: records.length,
    specsWithAnyPass,
    passHatK,
    anyPassCi95: wilsonScoreInterval(specsWithAnyPass, groupList.length)
  };
}

// --- metric 5: failure-regression extraction ------------------------------------------------------

/** Extract a regression fixture list from the failed/denied tasks (a re-run pack), stable-ordered. */
export function extractRegressions(records: readonly WorkTaskRecord[]): RegressionFixture[] {
  const out: RegressionFixture[] = [];
  for (const record of records) {
    if (!isFailure(record)) continue;
    const failedStepIndexes = record.task.stepResults.filter((s) => s.status === "failed").map((s) => s.index);
    const result = record.task.result;
    out.push({
      taskSpecId: record.taskSpecId,
      category: record.category,
      taskId: record.task.id,
      status: record.task.status,
      ...(result?.failureReason !== undefined ? { failureReason: result.failureReason } : {}),
      ...(result?.failureCode !== undefined ? { failureCode: result.failureCode } : {}),
      failedStepIndexes
    });
  }
  return out;
}
