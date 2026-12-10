// Scoring — one concern: a finished BenchRunResult → the proven @omega/bench scorecard + a bench rollup.
//
// The heavy lifting (pass^k with Wilson CI, cost/task, time-to-completion, approval burden,
// regression extraction) is `runWorkAgentEvalSuite` — already tested in @omega/bench. This module
// only normalizes and adds the bench-level rollup the eval suite doesn't know about (per-task pass
// map, graded partial credit, infra-skip accounting, cost honesty flag).

import { runWorkAgentEvalSuite, type WorkAgentEvalScorecard, type WorkTaskRecord } from "@omega/bench";
import { normalizeAttempts } from "./normalize.js";
import type { AttemptRecord, BenchRunResult } from "./types.js";

export interface TaskRollup {
  readonly taskId: string;
  readonly trials: number;
  readonly passed: number;
  /** Mean graded score over trials (score ?? pass?1:0). */
  readonly meanScore: number;
}

export interface BenchRollup {
  readonly benchId: string;
  readonly profileId: string;
  readonly model: string;
  readonly tasks: number;
  readonly trials: number;
  readonly passed: number;
  /** Trial-level pass rate (passed / trials); NaN-free: null when no trials ran. */
  readonly passRate: number | null;
  /** Task-level any-pass rate. */
  readonly taskAnyPassRate: number | null;
  readonly totalTokens: number;
  /** True only when EVERY attempt carried a priced cost — otherwise cost aggregates are suppressed. */
  readonly costUsdKnown: boolean;
  readonly totalCostUsd: number | null;
  readonly meanDurationMs: number | null;
  readonly infraSkipped: number;
  readonly perTask: readonly TaskRollup[];
}

export interface ScoredRun {
  readonly scorecard: WorkAgentEvalScorecard;
  readonly rollup: BenchRollup;
  readonly records: readonly WorkTaskRecord[];
}

export async function scoreRun(run: BenchRunResult): Promise<ScoredRun> {
  const attempts = run.attempts.filter((a) => a.infra?.skipped !== true);
  const records = normalizeAttempts(run.attempts);
  const scorecard = await runWorkAgentEvalSuite(records);
  return { scorecard, rollup: rollup(run, attempts), records };
}

function rollup(run: BenchRunResult, attempts: readonly AttemptRecord[]): BenchRollup {
  const byTask = new Map<string, AttemptRecord[]>();
  for (const attempt of attempts) {
    const list = byTask.get(attempt.taskId) ?? [];
    list.push(attempt);
    byTask.set(attempt.taskId, list);
  }
  const perTask: TaskRollup[] = [...byTask.entries()].map(([taskId, group]) => {
    const passed = group.filter((a) => a.score.pass).length;
    const meanScore = group.reduce((sum, a) => sum + (a.score.score ?? (a.score.pass ? 1 : 0)), 0) / group.length;
    return { taskId, trials: group.length, passed, meanScore };
  });
  const passed = attempts.filter((a) => a.score.pass).length;
  const costUsdKnown = attempts.length > 0 && attempts.every((a) => a.result.usage?.costUsd !== undefined);
  const durations = attempts.map((a) => a.result.endedAtMs - a.result.startedAtMs);
  return {
    benchId: run.config.benchId,
    profileId: run.config.profileId,
    model: run.config.model,
    tasks: byTask.size,
    trials: attempts.length,
    passed,
    passRate: attempts.length > 0 ? passed / attempts.length : null,
    taskAnyPassRate: perTask.length > 0 ? perTask.filter((t) => t.passed > 0).length / perTask.length : null,
    totalTokens: attempts.reduce((sum, a) => sum + (a.result.usage?.totalTokens ?? 0), 0),
    costUsdKnown,
    totalCostUsd: costUsdKnown ? attempts.reduce((sum, a) => sum + (a.result.usage?.costUsd ?? 0), 0) : null,
    meanDurationMs: durations.length > 0 ? durations.reduce((s, d) => s + d, 0) / durations.length : null,
    infraSkipped: run.skipped.length + run.attempts.filter((a) => a.infra?.skipped === true).length,
    perTask
  };
}
