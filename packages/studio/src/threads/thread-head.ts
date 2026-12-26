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

/** The namespace that a committed native bridge state edit wrote, "" for the thread's own state; undefined for any other run. */
function committedEditNamespace(view: StudioRunView): string | undefined {
  const bridge = view.checkpoints.at(-1)?.state.bridge;
  if (bridge === null || typeof bridge !== "object" || Array.isArray(bridge)
    || bridge.stateEdit !== "native-update-only-v1" || bridge.stateEditOutcome !== "committed") return undefined;
  const sdk = bridge.sdkCheckpoint;
  return sdk !== null && typeof sdk === "object" && !Array.isArray(sdk) && typeof sdk.checkpointNs === "string" ? sdk.checkpointNs : "";
}

/**
 * What a run is in the history of its thread's own state: `edit` of a native bridge thread, `beside` it (an edit that was refused, or
 * wrote only a subgraph's state), or `run`.
 */
export function threadHistoryPlace(view: StudioRunView): "run" | "edit" | "beside" {
  const namespace = committedEditNamespace(view);
  return namespace === "" ? "edit" : namespace !== undefined || isRefusedNativeEdit(view) ? "beside" : "run";
}

/** Whether `run`, older than the edit, went on after it: a question that waited then was answered. */
function wentOnAfter(run: StudioRunView, edit: StudioRunView): boolean {
  if (run.status === "running" || run.status === "queued") return true;
  const last = run.checkpoints.at(-1)?.createdAt, edited = edit.checkpoints.at(-1)?.createdAt;
  return last !== undefined && edited !== undefined && Date.parse(last) > Date.parse(edited);
}

/**
 * The thread's state head: its newest run, past runs that only refused a native bridge state edit, with the run's
 * view; undefined before any run. `skip` lets a caller pass over a run it cannot read (it returns true to skip).
 * A committed native edit is the head until the run that waited then is answered. An edit of a subgraph's state never is:
 * the thread's own state stays where it was.
 */
export async function threadHead(
  state: StudioServerState, threadId: string, skip?: (error: unknown) => boolean
): Promise<{ readonly runId: string; readonly view: StudioRunView } | undefined> {
  let edit: { readonly runId: string; readonly view: StudioRunView } | undefined;
  for (const runId of [...await state.devStore.records.threads.runsOf(threadId)].reverse()) {
    let view: StudioRunView;
    try { view = await readRunView(state, runId); } catch (error) {
      if (skip?.(error) === true) continue;
      throw error;
    }
    if (isRefusedNativeEdit(view)) continue;
    const namespace = committedEditNamespace(view);
    if (namespace === undefined) return edit === undefined || wentOnAfter(view, edit.view) ? { runId, view } : edit;
    if (namespace === "") edit ??= { runId, view };
  }
  return edit;
}
