/**
 * W1-10 — cancel that cancels (long-tasks GAP4 + task-loop G6 slice).
 *
 * One concern: honest cancellation bookkeeping. Two pure pieces:
 *  - a per-lane AbortController registry, so `/cancel-task` aborts the lane's in-flight
 *    `runtime.run` (the model fetch dies with the signal) instead of letting the run spend
 *    until it settles and then discarding the result;
 *  - the main-turn interrupt salvage note, built from real tool state — what settled before
 *    the Esc is kept, what was still in flight is discarded. The copy never claims more than
 *    what actually happened.
 */

export interface BackgroundLaneAbortRegistry {
  /**
   * Create a fresh AbortController for a lane launch and return its signal (thread it into the
   * lane's `runtime.run`). Re-registering an id (a resume) replaces the previous controller.
   */
  readonly register: (taskId: string) => AbortSignal;
  /**
   * Abort a lane's in-flight run. Returns true only when a live, not-yet-aborted controller was
   * actually aborted — false means there was nothing in flight (e.g. a stale lane), so receipts
   * can stay honest about what the cancel really did.
   */
  readonly abort: (taskId: string) => boolean;
  /** Drop a settled lane's controller (the run resolved or rejected on its own). */
  readonly release: (taskId: string) => void;
  /** Number of lanes currently holding a live controller (registered, not yet released). */
  readonly inFlightCount: () => number;
}

export function createBackgroundLaneAbortRegistry(): BackgroundLaneAbortRegistry {
  const lanes = new Map<string, AbortController>();
  return {
    register(taskId: string): AbortSignal {
      const controller = new AbortController();
      lanes.set(taskId, controller);
      return controller.signal;
    },
    abort(taskId: string): boolean {
      const controller = lanes.get(taskId);
      if (controller === undefined) {
        return false;
      }
      lanes.delete(taskId);
      if (controller.signal.aborted) {
        return false;
      }
      controller.abort();
      return true;
    },
    release(taskId: string): void {
      lanes.delete(taskId);
    },
    inFlightCount(): number {
      return lanes.size;
    },
  };
}

export interface InterruptSalvageCounts {
  /** Tool calls that finished (their results already settled into the transcript) this turn. */
  readonly keptToolResults: number;
  /** Tool calls still running when the interrupt landed — they die with the abort. */
  readonly discardedInFlightCalls: number;
  /** Tool bodies that finished, but whose ordered result had not reached the transcript boundary. */
  readonly discardedCompletedCalls?: number;
}

/**
 * The transcript line for a main-turn interrupt. Counts come from live tool state at the moment
 * of the Esc; segments with a zero count are omitted rather than printed as "kept 0" noise.
 */
export function formatInterruptSalvageNote(counts: InterruptSalvageCounts): string {
  const segments: string[] = [];
  if (counts.keptToolResults > 0) {
    segments.push(`kept ${counts.keptToolResults} finished tool result${counts.keptToolResults === 1 ? "" : "s"}`);
  }
  if (counts.discardedInFlightCalls > 0) {
    segments.push(`discarded ${counts.discardedInFlightCalls} in-flight call${counts.discardedInFlightCalls === 1 ? "" : "s"}`);
  }
  if ((counts.discardedCompletedCalls ?? 0) > 0) {
    const count = counts.discardedCompletedCalls ?? 0;
    segments.push(`discarded ${count} completed-but-uncommitted result${count === 1 ? "" : "s"}`);
  }
  segments.push("your next message steers from here.");
  return `⊘ interrupted — ${segments.join(" · ")}`;
}
