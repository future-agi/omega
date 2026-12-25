// K3b: a stateless delete-after-run run that ended at interrupt() kept its pause as the child's durable thread named by the
// run's own id (the terminal frame says `kept: "paused"` and Studio saved it as `keptThreadId` on the run's bridge state).
// From then on the thread routes address that pause unchanged, so Studio gives it a thread row and moves the run onto it.
// K3-A1: the row carries the same authorization stamp the run's creation passed, so only that scope may read, answer or
// cancel it (others get the ordinary 404); the id is the server-generated run id, never client-chosen. The child has no
// principals and cannot enforce this.
import { claimWaitingWorkflowRun, continueWorkflowRunRecord, saveClaimedWorkflowRun } from "@omega/core";
import { isBridgeWorkflow, type BridgeThreadCopyApp } from "@omega/studio-adapter-bridge";
import { runRowSync } from "../runs/run-row.js";
import { sqliteWrite } from "../store/sqlite.js";
import type { StudioServerState } from "../routes/route.js";
import { stampedMetadata } from "./thread-stamp.js";

/** The thread id a stateless run's kept pause lives on, only when it is the run's own id or its execution's server-generated id; else undefined. */
export function keptPauseThreadOf(state: StudioServerState, runId: string): string | undefined {
  const row = runRowSync(state.devStore.index, runId);
  if (row === undefined || !isBridgeWorkflow(row.workflow)) return undefined; // only a bridge's child keeps a pause
  const entry = state.devStore.index.get(runId);
  const bridge = entry?.checkpoints.at(-1)?.state.bridge;
  const kept = bridge !== null && typeof bridge === "object" && !Array.isArray(bridge) && Object.hasOwn(bridge, "keptThreadId") ? bridge.keptThreadId : undefined;
  // A queued run keeps the id it was accepted under; the child's pause is named by the server-generated id of the execution that ran it.
  return typeof kept === "string" && (kept === runId || (entry?.executionId !== undefined && kept === entry.executionId)) ? kept : undefined;
}

/** The fixed status a run ends with when its kept pause could not be given a scoped thread (K3e); the child's text is never shown. */
export const KEPT_PAUSE_UNSCOPED = "refused: kept_pause_unscoped";

/**
 * K3e: a kept pause Studio refuses to link is forgotten in the child now (the entry's bridge app forget, the same child forget the
 * thread-delete route uses, but not its quarantine/fence path), and the run ends failed with the fixed status. Writes no thread row.
 */
async function refuseKeptPause(state: StudioServerState, runId: string, threadId: string): Promise<void> {
  const entryId = runRowSync(state.devStore.index, runId)?.workflowId ?? state.devStore.threads.linkOf(runId)?.entryId;
  const app = entryId === undefined || entryId === null ? undefined : state.executions.get(entryId)?.fixture.app as unknown as BridgeThreadCopyApp | undefined;
  try { await app?.forgetBridgeThread?.(threadId); } catch { /* The pause then expires with its TTL. */ }
  const store = state.devStore.runs;
  const record = await store.get(runId);
  if (record === undefined || record.status !== "waiting") return;
  const claim = await claimWaitingWorkflowRun(store, runId, { source: "omega-studio-kept-pause-unscoped" });
  const run = { ...claim.record.run, status: "failed" as const, output: { error: KEPT_PAUSE_UNSCOPED } };
  await saveClaimedWorkflowRun(store, continueWorkflowRunRecord({
    record: claim.record, workflow: claim.record.workflow, input: claim.record.input, run, streamEvents: [],
    checkpointId: claim.record.run.checkpoints.at(-1)?.id ?? "", source: "omega-studio"
  }), claim.claimId);
  state.devStore.index.failWaiting(runId, new Date().toISOString());
}

/**
 * Creates the stamped thread for a kept pause and relinks the run to it. A run with no kept pause, or already linked, is left as it
 * was. The stamp is the caller's or else the one stored with the run's policy at accept (so a restart keeps it). Without a stamp
 * under serve authorization handlers no thread is made (K3d); the pause is forgotten and the run ends refused (K3e).
 */
export function linkKeptPauseThread(state: StudioServerState, runId: string, stamp: Readonly<Record<string, string>> | undefined): boolean {
  const scope = stamp ?? state.devStore.policies.get(runId)?.keptStamp;
  const threadId = keptPauseThreadOf(state, runId);
  const link = state.devStore.threads.linkOf(runId);
  if (threadId === undefined || link === undefined || link.threadId !== null || state.devStore.threads.get(threadId) !== undefined) return false;
  if (scope === undefined && state.identity?.mode === "serve" && state.identity.authHandlers) {
    void refuseKeptPause(state, runId, threadId).catch(() => undefined);
    return false;
  }
  const at = new Date().toISOString();
  sqliteWrite(state.devStore.sqlite, () => {
    state.devStore.threads.create({ id: threadId, entryId: link.entryId, name: threadId, metadata: stampedMetadata({}, scope), model: null, createdAt: at, updatedAt: at });
    state.devStore.threads.relink(runId, threadId);
  });
  return true;
}
