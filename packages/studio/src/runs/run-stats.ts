// Stats and analytics start from the same authorized run listing.
import * as protocol from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { readStudioRunTotals } from "../summary/routes.js";
import { listRunItems } from "../threads/run-views.js";
import { runFeedbackStore } from "./feedback-store.js";
import { existingStudioScheduler } from "./schedule.js";

export const studioRunInstant = (value: unknown): number => protocol.isStudioIsoInstant(value) ? Date.parse(value) : NaN;

/**
 * Counts `runs` by status. Succeeded, failed, refused and cancelled runs with a valid createdAt <= updatedAt interval feed the
 * lifecycle count and sum (queueing and pauses included; not execution latency). `workers` is left to the caller.
 */
export function aggregateRunStats(runs: readonly Pick<protocol.StudioRunListItem, "status" | "createdAt" | "updatedAt">[]): Omit<protocol.StudioRunStats, "workers"> {
  const counts = protocol.countStudioRunStatuses(runs);
  let count = 0, sumSeconds = 0;
  for (const run of runs) {
    if (run.status === "succeeded" || run.status === "failed" || run.status === "refused" || run.status === "cancelled") {
      const seconds = (studioRunInstant(run.updatedAt) - studioRunInstant(run.createdAt)) / 1000;
      if (Number.isFinite(seconds) && seconds >= 0) { count++; sumSeconds += seconds; }
    }
  }
  return { runs: counts, lifecycle: { count, sumSeconds }, queue: { pending: counts.queued, running: counts.running } };
}

/** Test seam: lower the cut, the time budget or the read fan-out without having to start thousands of runs. */
export const runAnalyticsLimit = { maxRuns: protocol.STUDIO_RUN_ANALYTICS_MAX_RUNS, budgetMs: 10_000, concurrency: 8 };

/** Map totals with bounded reads in list order. Missing runs map from null, and a deadline may leave out a suffix. */
export async function mapStudioRunTotals<T>(state: StudioServerState, runs: readonly Pick<protocol.StudioRunListItem, "id">[],
  select: (totals: protocol.StudioRunTotals | null) => T, at: number, signal?: AbortSignal, deadline?: number): Promise<T[]> {
  const results: T[] = [];
  let next = 0, failed = false;
  const lane = async (): Promise<void> => {
    while (!failed && next < runs.length && (deadline === undefined || Date.now() < deadline)) {
      signal?.throwIfAborted();
      const i = next++;
      let totals: protocol.StudioRunTotals | null;
      try { totals = (await readStudioRunTotals(state, runs[i]!.id, at)).totals; }
      catch (error) {
        if (error instanceof protocol.StudioProtocolError && error.status === 404) totals = null;
        else { failed = true; throw error; }
      }
      results[i] = select(totals);
    }
  };
  await Promise.all(Array.from({ length: Math.min(runAnalyticsLimit.concurrency, runs.length) }, lane));
  signal?.throwIfAborted();
  return results;
}

/**
 * Scope and window precede the cut and all feedback and event-log reads. Totals are read newest first, `concurrency` at a
 * time. An abort (the client left) issues no further read and rejects. Past `budgetMs` no further read starts and the answer
 * covers the newest runs read so far, marked `truncated`.
 */
export async function readStudioRunAnalytics(state: StudioServerState, query: protocol.StudioRunAnalyticsQuery,
  scope: Readonly<Record<string, string>> | undefined, now: number, signal?: AbortSignal): Promise<protocol.StudioRunAnalytics> {
  const since = Date.parse(query.since), until = Date.parse(query.until);
  const { maxRuns, budgetMs } = runAnalyticsLimit;
  const deadline = Date.now() + budgetMs;
  const matching = (await listRunItems(state, undefined, scope)).map(run => ({ run, time: studioRunInstant(run.createdAt) }))
    .filter(({ time }) => time >= since && time < until)
    // Stable sort: when instants tie, keep the scoped public list's order at the cut.
    .sort((a, b) => b.time - a.time);
  const newest = matching.slice(0, maxRuns);
  const totals = await mapStudioRunTotals(state, newest.map(({ run }) => run), totals => totals, now, signal, deadline);
  const read = newest.slice(0, totals.length);
  const feedback = await runFeedbackStore(state.devStore).scoresFor(read.map(({ run }) => run.id));
  const rows = read.map(({ run }, i) => ({ run, totals: totals[i] ?? null, feedback: feedback.get(run.id) ?? [] }));
  return protocol.aggregateStudioRunAnalytics(rows, query, { maxRuns, truncated: matching.length > read.length });
}

/** This server's worker capacity: the scheduler's limit and executing runs, or the running registry before any scheduler exists. */
export function workerCapacity(state: StudioServerState): protocol.StudioRunWorkers {
  const scheduler = existingStudioScheduler(state);
  const max = scheduler?.maxConcurrentRuns ?? null;
  const active = scheduler?.executing() ?? state.reads.registry.active.size;
  return { max, active, available: max === null ? null : Math.max(0, max - active) };
}
