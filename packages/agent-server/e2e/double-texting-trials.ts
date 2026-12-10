// Double-texting trials against a running agent server (in this process, or `omega deploy --local-docker`'s
// container): two clients, each on its own connection, start a run on one thread with the same multitask
// strategy, `trials` times per strategy. `together`: both send at the same instant on an idle thread (the race).
// `busy`: the second sends while the first run's hold step is executing (a person sending a second message while
// the first is still being answered). What each strategy must do, every time:
//   reject:    one run is admitted; the other gets 409 thread_busy and nothing starts for it.
//   enqueue:   both are admitted; the second waits queued and starts only after the first ended.
//   interrupt: both are admitted; the first is cancelled and kept (still readable, its steps intact), the second succeeds.
//   rollback:  both are admitted; the first is cancelled and deleted (404 with rolledBack, a tombstone), the second succeeds.
// The serve-runtime fixture's `hold` steps count, inside the worker, how many execute at once; after
// each strategy the `overlap-report` entry reads that count. Any count above 1 is an overlap.

import { StudioClient, StudioClientError, type StudioMultitaskStrategy, type StudioRunView } from "@omega/studio-protocol/client";

export const STRATEGIES: readonly StudioMultitaskStrategy[] = ["reject", "enqueue", "interrupt", "rollback"];

export interface WorkerCounts {
  readonly maxConcurrent: number;
  readonly started: number;
  readonly finished: number;
  readonly aborted: number;
  readonly executingNow: number;
  readonly pid: number;
}

export type TrialMode = "together" | "busy";

export interface StrategyReport {
  readonly strategy: StudioMultitaskStrategy;
  readonly mode: TrialMode;
  readonly trials: number;
  /** Trials whose outcome was exactly what the strategy promises. */
  readonly passed: number;
  /** The first few trials that were not, with what was seen. */
  readonly failures: readonly string[];
  readonly worker: WorkerCounts;
  /** Wall time of one trial, from the pair being sent to both runs ended (ms). */
  readonly trialMs: { readonly p50: number; readonly max: number };
}

export interface TrialTarget {
  readonly baseUrl: string;
  readonly token: string;
}

const ENDED = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function settled(client: StudioClient, runId: string, deadlineMs = 30_000): Promise<StudioRunView | "rolled_back"> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    try {
      const view = await client.getRun(runId);
      if (ENDED.has(view.status)) return view;
    } catch (error) {
      if (error instanceof StudioClientError && error.status === 404 && error.details?.rolledBack === true) return "rolled_back";
      throw error;
    }
    if (Date.now() > deadline) throw new Error(`run ${runId} did not end within ${deadlineMs} ms`);
    await sleep(15);
  }
}

/** Reads the worker's hold counts since the last read (and starts them afresh). */
export async function readWorkerCounts(client: StudioClient): Promise<WorkerCounts> {
  const run = await client.run({ entry: "overlap-report", input: {} });
  if (run.status !== "succeeded") throw new Error(`overlap-report ${run.status}`);
  const found = JSON.stringify(run.output).match(/\{[^{}]*"maxConcurrent"[^{}]*\}/);
  if (found === null) throw new Error(`overlap-report gave no counts: ${JSON.stringify(run.output).slice(0, 300)}`);
  return JSON.parse(found[0]) as WorkerCounts;
}

/** Waits until the run has finished its input step, so its hold step is the one executing. */
async function holding(client: StudioClient, runId: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const view = await client.getRun(runId);
    if (view.steps.some((step) => step.nodeId === "input") || ENDED.has(view.status)) return;
    await sleep(5);
  }
  throw new Error(`run ${runId} never reached its hold step`);
}

/** One trial: the verdict, or what was wrong. */
async function trial(target: TrialTarget, strategy: StudioMultitaskStrategy, mode: TrialMode): Promise<string | undefined> {
  const [a, b] = [new StudioClient(target), new StudioClient(target)];
  const thread = await a.createThread({ entryId: "hold" });
  const ask = (client: StudioClient, input: string) => client.runOnThread(thread.id, { input, multitaskStrategy: strategy }, { background: true });
  let results: PromiseSettledResult<StudioRunView>[];
  if (mode === "together") results = await Promise.allSettled([ask(a, "a"), ask(b, "b")]);
  else {
    const first = await ask(a, "a");
    await holding(a, first.id);
    results = [{ status: "fulfilled", value: first }, ...(await Promise.allSettled([ask(b, "b")]))];
  }
  const admitted = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const refused = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  if (strategy === "reject") {
    const busy = refused.filter((error) => error instanceof StudioClientError && error.status === 409 && error.code === "thread_busy");
    if (admitted.length !== 1 || busy.length !== 1) return `admitted ${admitted.length}, thread_busy ${busy.length}, other ${refused.length - busy.length}`;
    const only = await settled(a, admitted[0]!.id);
    const listed = (await a.threadRuns(thread.id)).runs.length;
    if (only !== "rolled_back" && only.status === "succeeded" && listed === 1) return undefined;
    return `run ${only === "rolled_back" ? only : only.status}, thread lists ${listed}`;
  }
  if (admitted.length !== 2) return `admitted ${admitted.length}: ${refused.map(String).join("; ")}`;
  const ended = await Promise.all(admitted.map((run) => settled(a, run.id)));
  const listed = (await a.threadRuns(thread.id)).runs.map((run) => run.id);
  const kept = ended.filter((view): view is StudioRunView => view !== "rolled_back");
  const succeeded = kept.filter((view) => view.status === "succeeded");
  const describe = () => ended.map((view) => (view === "rolled_back" ? view : view.status)).join(", ");
  if (strategy === "enqueue") {
    if (succeeded.length !== 2) return `ended ${describe()}`;
    const [first, second] = [...succeeded].sort((x, y) => Date.parse(x.startedAt) - Date.parse(y.startedAt));
    if (first!.endedAt === null || Date.parse(second!.startedAt) < Date.parse(first!.endedAt)) {
      return `second started ${second!.startedAt} before the first ended ${first!.endedAt}`;
    }
    return listed.length === 2 ? undefined : `thread lists ${listed.length} runs`;
  }
  if (succeeded.length !== 1) return `ended ${describe()}`;
  const winner = succeeded[0]!;
  if (strategy === "interrupt") {
    const loser = kept.find((view) => view.id !== winner.id);
    if (loser === undefined || loser.status !== "cancelled") return `ended ${describe()}: the first is not cancelled and kept`;
    if (Date.parse(loser.startedAt) > Date.parse(winner.startedAt)) return "the cancelled run started after the one that cancelled it";
    return listed.length === 2 ? undefined : `thread lists ${listed.length} runs, not both`;
  }
  if (!ended.includes("rolled_back")) return `ended ${describe()}: nothing was rolled back`;
  return listed.length === 1 && listed[0] === winner.id ? undefined : `thread lists ${listed.join(", ")}, not only the run that rolled the first back`;
}

/** Runs `trials` trials of each strategy, one at a time, and reports each strategy with the worker's counts. */
export async function runDoubleTextingTrials(
  target: TrialTarget, trials: number, strategies: readonly StudioMultitaskStrategy[] = STRATEGIES, mode: TrialMode = "together"
): Promise<StrategyReport[]> {
  const reader = new StudioClient(target);
  await readWorkerCounts(reader); // start every strategy's count afresh
  const reports: StrategyReport[] = [];
  for (const strategy of strategies) {
    const failures: string[] = [];
    const times: number[] = [];
    let passed = 0;
    for (let index = 0; index < trials; index += 1) {
      const started = performance.now();
      let verdict: string | undefined;
      try { verdict = await trial(target, strategy, mode); } catch (error) { verdict = `threw: ${error instanceof Error ? error.message : String(error)}`; }
      times.push(performance.now() - started);
      if (verdict === undefined) passed += 1;
      else if (failures.length < 5) failures.push(`trial ${index}: ${verdict}`);
    }
    const sorted = [...times].sort((x, y) => x - y);
    reports.push({
      strategy, mode, trials, passed, failures, worker: await readWorkerCounts(reader),
      trialMs: { p50: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0), max: Math.round(sorted.at(-1) ?? 0) }
    });
  }
  return reports;
}

/**
 * The holds that should have run to the end: one per trial, two for enqueue. (How many started depends on how
 * far the first run got before the second cancelled it, so only the finished count is exact.)
 */
export function expectedFinishedHolds(report: StrategyReport): number {
  return report.strategy === "enqueue" ? report.trials * 2 : report.trials;
}
