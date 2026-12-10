// The retention schedule of a server on a run store URL: one concern, scheduleStudioRetention for a store whose passes are
// asynchronous (they run in Postgres). Same rules: a pass at start, then every interval until stopped, and while a pass deleted
// runs and more are due, further passes one turn of the event loop apart. A pass that fails is reported to `onFailure` and the
// next interval tries again: a managed server whose revision is not yet its deployment's current admission deletes nothing
// until it is. Several servers may run it at once; each aged run is deleted by one of them (runs/postgres-run-retention.ts).

import type { RuntimeIdentity } from "./revision-ownership.js";
import type { StudioDevStore } from "./dev-store.js";
import { assertStudioRetentionInterval, DEFAULT_RETENTION_INTERVAL_MS, type StudioRetentionReport } from "./retention.js";

/** What a pass that could not run reports: nothing was applied. */
function notApplied(at: Date): StudioRetentionReport {
  return {
    at: at.toISOString(), applied: false, deletedRunIds: [], skippedRunIds: [], graceKeptRunIds: [], overBudget: false, remaining: 0,
    bytesBefore: 0, bytesAfter: 0, liveBytes: 0, fileBytes: 0, reclaimableBytes: 0
  };
}

/**
 * Applies retention to the run store URL's database now, then every `intervalMs` (default hourly) until stopped. Resolves once the
 * first pass has finished. `stop()` prevents later passes and resolves once the pass in flight has ended, so the store can then close.
 */
export async function scheduleStudioRetentionOnUrl(
  store: Pick<StudioDevStore, "applyRetentionOnUrl" | "clock">, intervalMs = DEFAULT_RETENTION_INTERVAL_MS,
  options: { readonly onFailure?: (error: unknown) => void; readonly runtime?: RuntimeIdentity } = {}
): Promise<{ readonly first: StudioRetentionReport; stop(): Promise<void> }> {
  assertStudioRetentionInterval(intervalMs);
  let stopped = false;
  let running: Promise<void> | undefined;
  const fail = (error: unknown) => { try { options.onFailure?.(error); } catch { /* a listener's own failure never stops retention */ } };
  const apply = () => store.applyRetentionOnUrl(undefined, options.runtime);
  // One loop at a time: an interval tick while the last loop still has runs due leaves it to finish them.
  const passes = async (start: StudioRetentionReport | undefined): Promise<StudioRetentionReport | undefined> => {
    let last: StudioRetentionReport | undefined;
    try {
      let report = start ?? await apply();
      last = report;
      // A pass that deleted nothing would only repeat itself: the rest waits for the next interval.
      while (!stopped && report.remaining > 0 && report.deletedRunIds.length > 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (stopped) break;
        report = await apply();
        last = report;
      }
    } catch (error) { fail(error); }
    return last;
  };
  const loop = (start: StudioRetentionReport | undefined): Promise<StudioRetentionReport | undefined> => {
    const run = passes(start);
    running = run.then(() => undefined).finally(() => { running = undefined; });
    return run;
  };
  const first = (await loop(undefined)) ?? notApplied(store.clock());
  const timer = setInterval(() => { if (running === undefined && !stopped) void loop(undefined); }, intervalMs);
  timer.unref();
  return { first, stop: async () => { stopped = true; clearInterval(timer); await running; } };
}
