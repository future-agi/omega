// An experiment row whose run stopped for a person: one concern. A run that stops at an approval or for an
// answer has not ended, so it is not scored yet: the row reads `waiting` (linked to its run, which the
// developer opens and answers), and the experiment waits until that run ends, however it is resumed (this
// page, another client, a peer process sharing the dev store), then scores it; the rows behind it run meanwhile
// (runner.ts). A run Studio ends without it finishing (cancelled, or interrupted when its process went) is not
// scored. The run index is read every quarter second, as `GET /runs/{id}/join` reads a peer's run, and less often
// when many rows wait at once; it is settled only after the run's record is saved. Studio closing stops the wait:
// the run itself stays waiting in the store and can still be answered.

import type { StudioRunStatus } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { recoverInterruptedRun } from "../runs/interrupted-recovery.js";

const POLL_MS = 250;
/** Per waiting row: however many wait at once, their experiment reads the index about 100 times a second at most. */
const POLL_SHARE_MS = 10;
/** A run in one of these has stopped for a person (an approval, an answer, a breakpoint) rather than ended. */
const STOPPED_FOR_A_PERSON: ReadonlySet<StudioRunStatus> = new Set<StudioRunStatus>(["waiting", "paused"]);
/** Ends Studio gives a run that never finished: core's record of it still says where it stopped. */
const NOT_FINISHED: ReadonlySet<StudioRunStatus> = new Set<StudioRunStatus>(["cancelled", "interrupted"]);

/** How the wait ended: Studio is closing, or the run ended (its status in Studio's index, if it is still there). */
export type StudioRunWaitEnd =
  | { readonly kind: "closing" }
  | { readonly kind: "ended"; readonly status: StudioRunStatus | undefined; readonly finished: boolean };

/** The run's status when it has stopped for a person; undefined when it has ended. */
export async function stoppedForAPerson(state: StudioServerState, runId: string): Promise<StudioRunStatus | undefined> {
  const status = (await state.devStore.runStore.index.get(runId))?.status;
  return status !== undefined && STOPPED_FOR_A_PERSON.has(status) ? status : undefined;
}

/**
 * Waits until the run has ended, or until Studio is closing. `waiting` says how many rows of the experiment wait now; once
 * `signal` aborts (the experiment was stopped, which cancels the run) the index is read every quarter second again.
 */
export async function waitForRunToEnd(
  state: StudioServerState, runId: string, { signal, waiting }: { readonly signal: AbortSignal; readonly waiting: () => number }
): Promise<StudioRunWaitEnd> {
  for (;;) {
    if (state.reads.registry.closing) return { kind: "closing" };
    const entry = await state.devStore.runStore.index.get(runId);
    if (entry === undefined) return { kind: "ended", status: undefined, finished: true };
    // A resumed run executes; one whose process is gone is marked interrupted, which ends it.
    const ended = entry.status === "running" ? await recoverInterruptedRun(state.devStore.runStore.index, entry) : !STOPPED_FOR_A_PERSON.has(entry.status);
    if (ended) {
      const status = (await state.devStore.runStore.index.get(runId))?.status ?? entry.status;
      return { kind: "ended", status, finished: !NOT_FINISHED.has(status) };
    }
    let waited = 0;
    do {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      waited += POLL_MS;
    } while (waited < waiting() * POLL_SHARE_MS && !signal.aborted && !state.reads.registry.closing);
  }
}
