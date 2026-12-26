// The queued and delayed runs that an earlier omega dev left, and what this start makes of each: the server takes them over by
// itself (or cancels them, with --queued-runs-on-restart cancel) a moment after it listens. One concern: which ones it decided.
import type { StudioDevStore } from "@omega/studio";

export interface QueuedRunsFound {
  /** `startsAt`: when a delayed run starts whose time has not come; else null, at once or as soon as there is room. */
  readonly resumed: readonly { readonly runId: string; readonly startsAt: string | null }[];
  readonly cancelledRunIds: readonly string[];
}

const LOOK_MS = 50;
/** A run of another omega dev that is still up stays that one's: it is not waited for. */
const WAIT_MS = 3_000;

/** A run that ended before it started (a person stopped it, an earlier start cancelled it) keeps its note in the store. */
const waits = (store: Pick<StudioDevStore, "index">, runId: string): boolean => {
  const status = store.index.get(runId)?.status;
  return status === undefined || status === "queued";
};

/**
 * Called before the server starts. Tells `found` once each run that waits now has been decided, or after a while of those that
 * have; never of none. Returns what stops it.
 */
export function watchQueuedRuns(
  store: Pick<StudioDevStore, "policies" | "index">,
  found: (found: QueuedRunsFound) => void,
): () => void {
  const undecided = new Set(
    store.policies
      .queued()
      .map((policy) => policy.runId)
      .filter((runId) => waits(store, runId)),
  );
  if (undecided.size === 0) return () => undefined;
  const resumed: { readonly runId: string; readonly startsAt: string | null }[] = [],
    cancelledRunIds: string[] = [];
  const until = Date.now() + WAIT_MS;
  const look = () => {
    for (const runId of undecided) {
      const policy = store.policies.get(runId);
      const owner =
        policy !== undefined && Object.hasOwn(policy, "queuedBy") ? policy.queuedBy : undefined;
      if (owner?.pid === process.pid) {
        const at =
          policy !== undefined && Object.hasOwn(policy, "startAfter")
            ? policy.startAfter
            : undefined;
        resumed.push({
          runId,
          startsAt: at !== undefined && Date.parse(at) > Date.now() ? at : null,
        });
      } else if (store.index.get(runId)?.status === "cancelled") cancelledRunIds.push(runId);
      else continue;
      undecided.delete(runId);
    }
    if (undecided.size > 0 && Date.now() < until) return;
    clearInterval(timer);
    if (resumed.length + cancelledRunIds.length > 0) found({ resumed, cancelledRunIds });
  };
  const timer = setInterval(() => {
    // A store that closes meanwhile ends it: omega dev is stopping.
    try {
      look();
    } catch {
      clearInterval(timer);
    }
  }, LOOK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
