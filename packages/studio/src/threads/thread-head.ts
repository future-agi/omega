// The one rule for which run holds a thread's state head. GET /studio/v1/threads/{threadId}/state and listThreads
// `values` / `extract` both choose the head through here; `values` / `extract` also pass over a run with no records.

import type { StudioRunView } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { readRunView } from "./run-views.js";

/** Whether the run's last checkpoint records a confirmed refusal of a native bridge state edit. */
export function isRefusedNativeEdit(view: StudioRunView): boolean {
  const bridge = view.checkpoints.at(-1)?.state.bridge;
  // Confirmed native validation/admission refusals are audit attempts, not state heads. Unknown failures
  // deliberately remain visible; only the adapter's persisted no-write outcome can leave the head unchanged.
  return bridge !== null && typeof bridge === "object" && !Array.isArray(bridge)
    && bridge.stateEdit === "native-update-only-v1" && bridge.stateEditOutcome === "refused";
}

/**
 * The thread's state head: its newest run, past runs that only refused a native bridge state edit, with the run's
 * view; undefined before any run. `skip` lets a caller pass over a run it cannot read (it returns true to skip).
 */
export async function threadHead(
  state: StudioServerState, threadId: string, skip?: (error: unknown) => boolean
): Promise<{ readonly runId: string; readonly view: StudioRunView } | undefined> {
  for (const runId of [...await state.devStore.records.threads.runsOf(threadId)].reverse()) {
    let view: StudioRunView;
    try { view = await readRunView(state, runId); } catch (error) {
      if (skip?.(error) === true) continue;
      throw error;
    }
    if (isRefusedNativeEdit(view)) continue;
    return { runId, view };
  }
  return undefined;
}
