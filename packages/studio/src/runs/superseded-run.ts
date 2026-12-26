// A waiting run that another run of its thread carries on for ends `cancelled`, superseded by that run (its policy names it),
// and queues no notice of its own: a decision with a state write (interrupts/decision-update.ts), and a LangGraph run without
// an input, which goes on from where the thread's last run stopped.
import { releaseWorkflowRunClaim } from "@omega/core";
import type { RunRecordControl } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { holdWaitingRecord } from "./cancel.js";
import { STUDIO_SYSTEM_STOPPER } from "./run-stopper.js";
import { serverRuntime } from "./server-runtime.js";

/** Ends the waiting run `runId`, for which `by` carries on; false when it moved on meanwhile. The caller holds its core record. */
export async function supersedeWaitingRun(
  state: StudioServerState,
  runId: string,
  by: string,
): Promise<boolean> {
  const { devStore } = state;
  const at = new Date().toISOString();
  if (!(await devStore.runStore.index.supersede(runId, at))) return false;
  const stopper: RunRecordControl = {
    action: "cancel",
    actor: STUDIO_SYSTEM_STOPPER,
    reason: "superseded",
    at,
  };
  devStore.policies.markSuperseded(runId, by, at);
  devStore.policies.markStopped(runId, stopper);
  if (devStore.runStoreExternal) {
    await devStore.records.policies?.markSuperseded(runId, by, at, serverRuntime(state));
    await devStore.records.policies?.markStopped(runId, stopper, serverRuntime(state));
  }
  return true;
}

/**
 * After the run `by`, which has no input, started on the thread of a Python LangGraph graph: the run it goes on from ends here.
 * That is the last run before `by` that started and is not an edit of the state. It would wait for ever, as nothing can carry it
 * on any more (newest-run.ts): `by` took over its breakpoint, or asks its question again.
 */
export async function endRunGoneOnFrom(
  state: StudioServerState,
  threadId: string,
  by: string,
): Promise<void> {
  const { records, runs, runStore } = state.devStore;
  const ids = await records.threads.runsOf(threadId);
  for (const id of ids.slice(0, Math.max(0, ids.indexOf(by))).reverse()) {
    const run = await runStore.index.get(id);
    if (run === undefined || run.attempt === 0) continue;
    if (run.input.metadata?.studioBridgeStateEdit !== undefined) continue;
    if (run.status !== "waiting" || run.workflow.metadata?.bridgeFramework !== "langgraph") return;
    const claim = await holdWaitingRecord(runs, id);
    if (!(await supersedeWaitingRun(state, id, by)) && claim !== undefined) {
      await releaseWorkflowRunClaim(runs, id, claim);
    }
    return;
  }
}
