import type { EvalCaseResult } from "./evals.js";
import type { JsonObject, ModelProvider } from "./types.js";

/** Options for one `EvalRunner.runSuite` call. */
export interface EvalRunOptions {
  /**
   * How many times each case runs. Above 1, each case result carries `repeats` (pass rate, mean and
   * standard deviation of the score) and `samples` (one result per run), its `score` is the mean, and it
   * passes only when every run passed.
   *
   * @default 1
   */
  readonly repeats?: number;
  /**
   * How many runs may be in flight at once, across cases and repeats. Results keep suite order whatever
   * order the runs finish in.
   *
   * @default 1
   */
  readonly concurrency?: number;
  /**
   * Optional default model provider used to execute `model.judge` / `model-judge` evaluators when a
   * judge does not name a specific registered `params.provider`.
   */
  readonly judgeProvider?: ModelProvider;
}

/** What the runs of one repeated case add up to. */
export interface EvalCaseRepeatStats {
  /** How many times the case ran. */
  readonly runs: number;
  /** How many of those runs passed. */
  readonly passedRuns: number;
  /** `passedRuns / runs`. */
  readonly passRate: number;
  /** Mean of the runs' scores. */
  readonly meanScore: number;
  /** Population standard deviation of the runs' scores. */
  readonly stddevScore: number;
  /** Lowest run score. */
  readonly minScore: number;
  /** Highest run score. */
  readonly maxScore: number;
}

/** The validated run options. */
export interface ResolvedEvalRunOptions {
  readonly repeats: number;
  readonly concurrency: number;
}

/**
 * Validates `EvalRunOptions` and applies the defaults.
 *
 * @throws Error - When `repeats` or `concurrency` is not a positive integer.
 */
export function resolveEvalRunOptions(options: EvalRunOptions = {}): ResolvedEvalRunOptions {
  return {
    repeats: positiveInteger(options.repeats ?? 1, "repeats"),
    concurrency: positiveInteger(options.concurrency ?? 1, "concurrency")
  };
}

/**
 * Runs the tasks with at most `concurrency` in flight, and resolves with their results in task order.
 *
 * When a task throws, no further task starts: the runs already in flight finish, then the promise
 * rejects with the first error. So nothing keeps running after the caller has the error.
 */
export async function runBounded<T>(tasks: readonly (() => Promise<T>)[], concurrency: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;
  let failure: { readonly error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (failure === undefined && next < tasks.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await tasks[index]!();
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.allSettled(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  if (failure !== undefined) {
    throw failure.error;
  }
  return results;
}

/**
 * One case result from the runs of a repeated case. The output, judge results, ids and error are those of
 * its first failing run, else its first run; `score` is the mean of the runs, and `passed` holds only when
 * every run passed.
 */
export function aggregateRepeatedCase(samples: readonly EvalCaseResult[]): EvalCaseResult {
  // `repeat` belongs to a sample, not to the case its runs add up to.
  const { repeat: _repeat, ...representative } = samples.find((sample) => !sample.passed) ?? samples[0]!;
  const stats = repeatStats(samples);
  return {
    ...representative,
    passed: stats.passedRuns === stats.runs,
    score: stats.meanScore,
    repeats: stats,
    samples: [...samples]
  };
}

/** The per-case stats of a repeated case, as JSON for `summarizeEvalSuiteResult`. */
export function repeatStatsToJson(stats: EvalCaseRepeatStats): JsonObject {
  return { ...stats };
}

export function repeatStats(samples: readonly RepeatedRun[]): EvalCaseRepeatStats {
  const scores = samples.map((sample) => sample.score);
  const runs = scores.length;
  const meanScore = scores.reduce((sum, score) => sum + score, 0) / runs;
  const variance = scores.reduce((sum, score) => sum + (score - meanScore) ** 2, 0) / runs;
  const passedRuns = samples.filter((sample) => sample.passed).length;
  return {
    runs,
    passedRuns,
    passRate: passedRuns / runs,
    meanScore,
    stddevScore: Math.sqrt(variance),
    minScore: Math.min(...scores),
    maxScore: Math.max(...scores)
  };
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Eval ${name} must be a positive integer; got ${String(value)}.`);
  }
  return value;
}

/** One run of a repeated case, as `repeatStats` reads it. */
export interface RepeatedRun {
  readonly score: number;
  readonly passed: boolean;
}

/**
 * The runs of a repeated case or variant as one result: the first failing run (else the first), without
 * its `repeat`, with `score` the mean, `passed` only when every run passed, `repeats` and `samples`.
 * `aggregateRepeatedCase` does the same for agent eval cases.
 */
export function aggregateRepeatedRuns<T extends RepeatedRun & { readonly repeat?: number }>(
  samples: readonly T[]
): T & { readonly repeats: EvalCaseRepeatStats; readonly samples: T[] } {
  const { repeat: _repeat, ...representative } = samples.find((sample) => !sample.passed) ?? samples[0]!;
  const stats = repeatStats(samples);
  return {
    ...(representative as unknown as T),
    passed: stats.passedRuns === stats.runs,
    score: stats.meanScore,
    repeats: stats,
    samples: [...samples]
  };
}

/**
 * Per case, the repeat stats of a suite result whose cases ran more than once, as JSON for the optimizer
 * summaries: `{ cases: [{ id, repeats }] }`, or `{}` when no case repeated.
 */
export function repeatedCasesToJson(
  caseResults: readonly { readonly id: string; readonly repeats?: EvalCaseRepeatStats }[]
): JsonObject {
  const repeated = caseResults.filter((caseResult) => caseResult.repeats !== undefined);
  return repeated.length === 0
    ? {}
    : { cases: repeated.map((caseResult) => ({ id: caseResult.id, repeats: repeatStatsToJson(caseResult.repeats!) })) };
}

/** The run options each candidate's eval suites run with. */
export function optimizerEvalRunOptions(repeats: number | undefined): EvalRunOptions {
  return repeats === undefined ? {} : { repeats };
}

/**
 * `{ repeats: n }` when the candidates' eval cases ran `n` times (n above 1), else `{}`: the top-level
 * field the optimizer summaries carry next to each suite's per-case `cases`.
 */
export function optimizationRepeatsToJson(
  candidates: readonly { readonly evalResults: readonly { readonly caseResults: readonly { readonly repeats?: EvalCaseRepeatStats }[] }[] }[]
): JsonObject {
  const runs = candidates
    .flatMap((candidate) => candidate.evalResults)
    .flatMap((evalResult) => evalResult.caseResults)
    .map((caseResult) => caseResult.repeats?.runs ?? 1);
  const repeats = Math.max(1, ...runs);
  return repeats > 1 ? { repeats } : {};
}

/**
 * Refuses an optimizer's `repeats` that is not a positive integer, as `resolveEvalRunOptions` does, when the
 * optimizer is built: before any candidate's runtime, eval suite or simulation scenario runs, so a bad value
 * is refused even when the optimizer has no eval suites.
 *
 * @throws Error - When `repeats` is set and is not a positive integer.
 */
export function assertOptimizerRepeats(repeats: number | undefined): void {
  if (repeats !== undefined) {
    resolveEvalRunOptions({ repeats });
  }
}
