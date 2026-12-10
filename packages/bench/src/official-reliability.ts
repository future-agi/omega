import type {
  ConfidenceInterval95,
  TerminalBenchOfficialTrialEvidence,
  TerminalBenchReliabilityAndCost,
  TerminalBenchTokensPerTask,
  TerminalBenchWallClockSeconds
} from "./types.js";

/**
 * Reliability + cost roll-up for an official Terminal-Bench run.
 *
 * The published leaderboard reports ONLY a per-run resolve rate — never all-runs reliability, never
 * tokens, never wall-clock, and it ranks overlapping confidence intervals as if they were strictly
 * ordered. A credible "#1" claim has to report what the board hides, or it is not defensible. This
 * module derives, deterministically from the already-imported per-trial evidence:
 *   - pass^k (all-k-must-succeed) — the production-relevant reliability, distinct from the existing
 *     pass@k at-least-one estimator: for a task with n>=k trials and c resolved, the probability a
 *     random k-subset ALL pass is C(c,k)/C(n,k); averaged across tasks.
 *   - per-task wall-clock (median / p95 / total, plus a resolved-task median).
 *   - per-task token cost (input/output medians, plus resolved-task medians).
 *   - a 95% confidence interval on accuracy via the Wilson score interval — chosen over a bootstrap
 *     because it needs no RNG (so the roll-up is fully deterministic + reproducible) and is the
 *     statistically correct interval for a binomial proportion at the small n of a benchmark suite.
 *
 * Everything is optional/additive: wall-clock + token blocks appear only when the underlying
 * timestamps/tokens are present, so a run that lacks them produces the same shape as before plus the
 * always-computable reliability (pass^k + accuracy CI from `isResolved` alone).
 */

/**
 * Compute the reliability + cost block from per-trial evidence, or `undefined` when there are no
 * trials (nothing to summarize). Pure + deterministic.
 */
export function summarizeReliabilityAndCost(
  trials: readonly TerminalBenchOfficialTrialEvidence[]
): TerminalBenchReliabilityAndCost | undefined {
  if (trials.length === 0) {
    return undefined;
  }
  const byTask = new Map<string, TerminalBenchOfficialTrialEvidence[]>();
  for (const trial of trials) {
    const list = byTask.get(trial.taskId) ?? [];
    list.push(trial);
    byTask.set(trial.taskId, list);
  }
  const taskGroups = Array.from(byTask.values());
  const tasks = taskGroups.length;
  const resolvedFlags = taskGroups.map((group) => group.some((t) => t.isResolved === true));
  const resolvedTasks = resolvedFlags.filter(Boolean).length;

  // pass^k over the same k-grid the pass@k estimator uses.
  const attemptsPerTask = taskGroups.map((g) => g.length);
  const minAttempts = Math.min(...attemptsPerTask);
  const kValues = new Set<number>();
  for (let power = 1; 2 ** power <= minAttempts; power += 1) kValues.add(2 ** power);
  if (minAttempts >= 5) kValues.add(5);
  if (minAttempts >= 10) kValues.add(10);
  const passHatK: Record<string, number> = {};
  for (const k of Array.from(kValues).sort((a, b) => a - b)) {
    const scores = taskGroups
      .filter((g) => g.length >= k)
      .map((g) => passHatKEstimator(g.length, g.filter((t) => t.isResolved === true).length, k));
    if (scores.length > 0) {
      passHatK[String(k)] = sum(scores) / scores.length;
    }
  }

  // Per-task wall-clock (sum of each task's trial durations), when timestamps allow it.
  const taskDurations = taskGroups.map((g) => ({
    resolved: g.some((t) => t.isResolved === true),
    seconds: sum(g.map(trialDurationSeconds).filter((s): s is number => s !== undefined))
  }));
  const durationsKnown = taskGroups.some((g) => g.some((t) => trialDurationSeconds(t) !== undefined));
  const wallClockSeconds: TerminalBenchWallClockSeconds | undefined = durationsKnown
    ? {
        median: median(taskDurations.map((d) => d.seconds)),
        p95: percentile(taskDurations.map((d) => d.seconds), 95),
        total: sum(taskDurations.map((d) => d.seconds)),
        resolvedMedian: medianOrNull(taskDurations.filter((d) => d.resolved).map((d) => d.seconds))
      }
    : undefined;

  // Per-task tokens, when any are reported.
  const tokensKnown = trials.some((t) => t.totalInputTokens !== undefined || t.totalOutputTokens !== undefined);
  const taskTokens = taskGroups.map((g) => ({
    resolved: g.some((t) => t.isResolved === true),
    input: sum(g.map((t) => t.totalInputTokens ?? 0)),
    output: sum(g.map((t) => t.totalOutputTokens ?? 0))
  }));
  const tokensPerTask: TerminalBenchTokensPerTask | undefined = tokensKnown
    ? {
        inputMedian: median(taskTokens.map((t) => t.input)),
        outputMedian: median(taskTokens.map((t) => t.output)),
        resolvedInputMedian: medianOrNull(taskTokens.filter((t) => t.resolved).map((t) => t.input)),
        resolvedOutputMedian: medianOrNull(taskTokens.filter((t) => t.resolved).map((t) => t.output))
      }
    : undefined;

  return {
    tasks,
    resolvedTasks,
    passHatK,
    accuracyCi95: wilsonScoreInterval(resolvedTasks, tasks),
    ...(wallClockSeconds ? { wallClockSeconds } : {}),
    ...(tokensPerTask ? { tokensPerTask } : {})
  };
}

/** P(a random k-subset of n trials all resolved) = C(c,k)/C(n,k), computed multiplicatively. 0 if c<k. */
export function passHatKEstimator(n: number, c: number, k: number): number {
  if (k <= 0 || n < k || c < k) return c >= k ? 1 : 0;
  let ratio = 1;
  for (let i = 0; i < k; i += 1) {
    ratio *= (c - i) / (n - i);
  }
  return ratio;
}

/**
 * Wilson score interval for a binomial proportion (95% by default, z = 1.96). Deterministic, correct
 * at small n, and never escapes [0, 1]. Returns [0,0] for n = 0.
 */
export function wilsonScoreInterval(successes: number, n: number, z = 1.96): ConfidenceInterval95 {
  if (n <= 0) return { low: 0, high: 0, method: "wilson" };
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return {
    low: clamp01(center - margin),
    high: clamp01(center + margin),
    method: "wilson"
  };
}

/** True when two 95% CIs overlap — i.e. their point estimates are NOT statistically separable. */
export function ci95Overlaps(a: { low: number; high: number }, b: { low: number; high: number }): boolean {
  return a.low <= b.high && b.low <= a.high;
}

/** Advisory string when a neighbor's point estimate falls inside our CI (so a rank claim is not safe). */
export function neighborOverlapAdvisory(ci: ConfidenceInterval95, neighborEstimate: number): string | undefined {
  if (neighborEstimate >= ci.low && neighborEstimate <= ci.high) {
    return `A neighbor estimate of ${neighborEstimate.toFixed(4)} falls within our 95% CI [${ci.low.toFixed(4)}, ${ci.high.toFixed(4)}]; the ordering is not statistically supported.`;
  }
  return undefined;
}

function trialDurationSeconds(trial: TerminalBenchOfficialTrialEvidence): number | undefined {
  const span = (start?: string, end?: string): number | undefined => {
    if (!start || !end) return undefined;
    const a = Date.parse(start);
    const b = Date.parse(end);
    if (Number.isNaN(a) || Number.isNaN(b) || b < a) return undefined;
    return (b - a) / 1000;
  };
  return span(trial.trialStartedAt, trial.trialEndedAt) ?? span(trial.agentStartedAt, trial.agentEndedAt);
}

function sum(values: readonly number[]): number {
  return values.reduce((total, v) => total + v, 0);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function medianOrNull(values: readonly number[]): number | null {
  return values.length === 0 ? null : median(values);
}

/** Nearest-rank percentile (p in 0..100). */
function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}
