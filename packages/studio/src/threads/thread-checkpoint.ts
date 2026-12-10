// A checkpoint of ONE thread, found only in that thread's own run links. Two readers share it: the thread state
// route (`?checkpointId`) and a run start that names a checkpoint (`checkpointId`).
import { StudioProtocolError, type StudioRunView } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { readRunView } from "./run-views.js";
import { isRefusedNativeEdit } from "./thread-head.js";

/** A checkpoint of a thread: the run that holds it, that run's view, and whether it is the thread's head. */
export interface ThreadCheckpoint {
  readonly runId: string;
  readonly view: StudioRunView;
  readonly checkpoint: StudioRunView["checkpoints"][number];
  readonly isHead: boolean;
}

/**
 * Looks `checkpointId` up in this thread's run links only, newest run first, never in the global run or checkpoint stores:
 * a checkpoint of another thread answers exactly like an unknown id (404 `checkpoint_not_found`, details `{checkpointId}`).
 */
export async function threadCheckpointOf(
  state: StudioServerState, threadId: string, checkpointId: string, mode: "public" | "seed" = "public"
): Promise<ThreadCheckpoint> {
  let head: string | undefined;
  for (const runId of [...await state.devStore.records.threads.runsOf(threadId)].reverse()) {
    const raw = await readRunView(state, runId, "seed");
    if (head === undefined && !isRefusedNativeEdit(raw)) head = runId;
    const index = raw.checkpoints.findIndex((item) => item.id === checkpointId);
    if (index < 0) continue;
    const isHead = head === runId && index === raw.checkpoints.length - 1;
    // Only a display read needs the selected run's provenance. Candidate reads are for selection, not rendering.
    const view = mode === "public" && state.calls.contentLane === "off" ? await readRunView(state, runId) : raw;
    const checkpoint = view.checkpoints.find((item) => item.id === checkpointId);
    if (checkpoint !== undefined) return { runId, view, checkpoint, isHead };
  }
  throw new StudioProtocolError("checkpoint_not_found", `Thread ${threadId} has no checkpoint ${checkpointId}`, 404, { checkpointId });
}
