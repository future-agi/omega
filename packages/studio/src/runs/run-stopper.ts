// Who stopped a run: one concern. A cancel stores its stopper on the run's policy row (runs/durability.ts markStopped, and the
// Postgres run store's on a run store URL), and the run's record names it (summary/run-record.ts). The first stopper is kept.

import type { RunRecordActor, RunRecordControl } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { serverRuntime } from "./server-runtime.js";

/** Who stops a run (runs/cancel.ts cancelStudioRunWith, the deployment's emergency stop, a disconnect cancel): the control action its record shows (`cancel` unless given), its actor and a closed word. */
export interface StudioRunStopper {
  readonly action?: "cancel" | "stop";
  readonly actor: RunRecordActor;
  readonly reason?: string;
}

/** Studio itself, as the stopper of a run it cancels (a client gone from an onDisconnect cancel run, a multitask interrupt). */
export const STUDIO_SYSTEM_STOPPER: RunRecordActor = { kind: "system", display: "studio" };

/**
 * Stores who stopped a cancelled run on its policy, where the run's view reads the policy (the run store's rows on a run store
 * URL, else the SQLite file). The first stopper stays. A rolled-back run is not marked: its policy is deleted with it. A write
 * that fails leaves the cancel as it was: the run's record then names the stopper as it does for a run with none stored.
 */
export async function recordStudioRunStopper(state: StudioServerState, runId: string, stopper: StudioRunStopper): Promise<void> {
  const control: RunRecordControl = { action: stopper.action ?? "cancel", actor: stopper.actor,
    ...(stopper.reason === undefined ? {} : { reason: stopper.reason }), at: new Date().toISOString() };
  try {
    const remote = state.devStore.runStoreExternal ? state.devStore.records.policies : undefined;
    if (remote === undefined) state.devStore.policies.markStopped(runId, control);
    else await remote.markStopped(runId, control, serverRuntime(state));
  } catch { /* The record falls back to the stopper it shows for a run with none stored. */ }
}
