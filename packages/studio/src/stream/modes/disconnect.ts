// Cancel on disconnect: one concern. A run started with `onDisconnect: cancel` is cancelled when the last client
// following it goes away before it ends: a request that waits for it (the one that started it, a Continue or a
// resume: threads/run-start.ts), and every stream of it (raw or in modes). A run nobody has followed yet is never
// cancelled for that; `continue` (the default) lets the run finish whoever leaves. Counts are per server and live
// only while clients are connected.

import { runRow, runRowSync } from "../../runs/run-row.js";
import type { StudioServerState } from "../../routes/route.js";
import { cancelStudioRunWith } from "../../runs/cancel.js"; import { recordStudioRunStopper, STUDIO_SYSTEM_STOPPER } from "../../runs/run-stopper.js";
import { sqliteRunCore } from "../../runs/sqlite-run-store.js";

const followers = new WeakMap<object, Map<string, number>>();

/** Counts one client following `runId`. Releasing it after a stream error drops its count without cancelling the producer. */
export function followStudioRunClient(state: StudioServerState, runId: string): (reason?: "stream-error") => void {
  if (servingVisitor()) return () => undefined; // A visitor looks on: whether they come or leave, the run goes on as it would.
  const counts = followers.get(state.reads.registry) ?? new Map<string, number>();
  followers.set(state.reads.registry, counts);
  counts.set(runId, (counts.get(runId) ?? 0) + 1);
  let released = false;
  return (reason) => {
    if (released) return;
    released = true;
    const left = (counts.get(runId) ?? 1) - 1;
    if (left > 0) { counts.set(runId, left); return; }
    counts.delete(runId);
    if (reason === "stream-error" || state.devStore.policies.get(runId)?.onDisconnect !== "cancel") return;
    cancelStudioRunIfLive(state, runId);
  };
}

/**
 * Cancels a run that is still executing or queued (a run that ended, or a server that is closing, is left alone). It is called
 * by a release that is a plain `() => void` (writer.onEnd, run-start.ts). On the local file the decision is made on the spot
 * from the SQLite core; on a run store URL the run's row is read from the store the URL opens (it may run on another server),
 * then decided.
 */
export function cancelStudioRunIfLive(state: StudioServerState, runId: string): void {
  if (state.reads.registry.closing) return;
  const cancel = () => { void cancelStudioRunWith(state, runId, "interrupt").then(() => recordStudioRunStopper(state, runId, { actor: STUDIO_SYSTEM_STOPPER })).catch(() => undefined); };
  if (state.reads.registry.active.has(runId)) { cancel(); return; }
  const live = (status: string | undefined) => status === "running" || status === "queued";
  if (state.devStore.runStoreExternal) {
    void runRow(state.devStore.runStore.index, runId).then((row) => {
      if (!state.reads.registry.closing && live(row?.status)) cancel();
    }, () => undefined);
    return;
  }
  if (live(runRowSync(sqliteRunCore(state.devStore.runStore.index, state.devStore.runStore.events).index, runId)?.status)) cancel();
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { servingVisitor } from "../../auth/visitors.js";
