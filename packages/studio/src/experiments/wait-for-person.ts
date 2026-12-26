// An experiment row whose run stopped for a person: one concern. A run that stops at an approval or for an
// answer has not ended, so it is not scored yet: the row reads `waiting` (linked to its run, which the
// developer opens and answers), and the experiment waits until that run ends, however it is resumed (this
// page, another client, a peer process sharing the dev store), then scores it. A run Studio ends without it
// finishing (cancelled, or interrupted when its process went) is not scored. The run index is read every
// quarter second, as `GET /runs/{id}/join` reads a peer's run; it is settled only after the run's record is
// saved. Studio closing stops the wait: the run itself stays waiting in the store and can still be answered.

import type { StudioRunStatus } from "@omega/studio-protocol";
import { runRow } from "../runs/run-row.js";
import type { StudioServerState } from "../routes/route.js";
import { recoverInterruptedRun } from "../runs/interrupted-recovery.js";

const POLL_MS = 250;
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
  const status = (await runRow(state.devStore.runStore.index, runId))?.status;
  return status !== undefined && STOPPED_FOR_A_PERSON.has(status) ? status : undefined;
}

/** Waits until the run has ended, or until Studio is closing. */
export async function waitForRunToEnd(state: StudioServerState, runId: string): Promise<StudioRunWaitEnd> {
  for (;;) {
    if (state.reads.registry.closing) return { kind: "closing" };
    const entry = await runRow(state.devStore.runStore.index, runId);
    if (entry === undefined) return { kind: "ended", status: undefined, finished: true };
    // A resumed run executes; one whose process is gone is marked interrupted, which ends it.
    const ended = entry.status === "running" ? await recoverInterruptedRun(state.devStore.runStore.index, entry) : !STOPPED_FOR_A_PERSON.has(entry.status);
    if (ended) {
      const status = (await runRow(state.devStore.runStore.index, runId))?.status ?? entry.status;
      return { kind: "ended", status, finished: !NOT_FINISHED.has(status) };
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
