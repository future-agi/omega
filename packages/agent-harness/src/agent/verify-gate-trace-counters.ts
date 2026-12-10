// The strict verify gate's counters, as far as a trace shows them. Pure and dependency-free; not exported from any package index.

/** The fields of a trace event this reads. A core `TraceEvent` fits. */
export interface VerifyGateTraceEvent {
  readonly kind: string;
  readonly runId?: string;
  readonly data?: unknown;
}

/**
 * The counters a trace carries. Only `nudges` is derivable today: the runtime records one
 * `model.verify_before_finish.continued { turn, count }` event each time the gate sends the model back, and nothing else
 * about the gate. `verifyGateEvaluations`, `qualifyingChecks`, `overridden`, `fallback` and `graderPathsAbsent` leave no
 * trace event, so they are not here.
 */
export interface DerivedVerifyGateCounters {
  readonly nudges: number;
}

const CONTINUED = "model.verify_before_finish.continued";

/**
 * Derives the gate's trace-visible counters. With `runId`, only that run's events count, which is how to compare against a
 * result that carries one run's counters (a repair run, or a resumed turn, is its own run). The event's `count` is the
 * run's running total, so a run resumed from a turn that was already nudged still reports it. The reminder that
 * `verifyBeforeFinish` sends records the same event, so read this only for a run the gate was on for.
 */
export function deriveVerifyGateCounters(events: readonly VerifyGateTraceEvent[], runId?: string): DerivedVerifyGateCounters {
  let seen = 0;
  let counted = 0;
  for (const event of events) {
    if (event.kind !== CONTINUED || (runId !== undefined && event.runId !== runId)) continue;
    seen += 1;
    const count = typeof event.data === "object" && event.data !== null ? (event.data as { count?: unknown }).count : undefined;
    if (typeof count === "number" && Number.isInteger(count) && count > counted) counted = count;
  }
  return { nudges: Math.max(seen, counted) };
}
