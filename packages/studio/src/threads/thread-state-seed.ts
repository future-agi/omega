// Opt-in thread state is data for a NEW workflow pass, never a continuation or an approval decision.
import { isJsonObject, refuseProviderFileId, StudioProtocolError, type JsonObject, type StudioRunRequest } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { busyRunsOf } from "../runs/multitask.js";
import { readRunView } from "./run-views.js";

/** Called under thread admission, before linking the new run. Destructive strategies capture AFTER
 * cancelling; busy enqueue starts defer this read until dispatch.
 * Only node outputs cross turns: not steps, execution bookkeeping, approvals, or the previous run's metadata.
 */
export async function withStudioThreadState(
  state: StudioServerState, threadId: string, request: StudioRunRequest,
  options: { runId?: string; afterMultitask?: readonly string[]; threadState?: JsonObject } = {}
): Promise<StudioRunRequest> {
  const cancelled = Object.hasOwn(options, "afterMultitask") ? options.afterMultitask ?? [] : [];
  if ((await busyRunsOf(state, threadId)).some((id) => !cancelled.includes(id))) {
    throw new StudioProtocolError("thread_busy", "fromThreadState needs an idle thread; wait for its running or queued turns to finish", 409, { threadId });
  }
  const captured = Object.hasOwn(options, "threadState") ? options.threadState : undefined;
  const runId = Object.hasOwn(options, "runId") ? options.runId : (await state.devStore.records.threads.runsOf(threadId)).at(-1);
  const threadState = captured ?? await readThreadStateSeed(state, threadId, runId);
  return { ...request, metadata: { ...request.metadata, threadState } };
}

/** What a destructive strategy seeds from, settled before anything is cancelled or removed. */
export type StudioThreadStateSeedPlan =
  | { readonly kind: "rollback"; readonly threadState: JsonObject }
  | { readonly kind: "interrupt"; readonly pinnedState: JsonObject };

/** Preflight under admission: validate the prospective source without cancelling or linking any run.
 * Rollback captures the surviving source's seed NOW (a finished run's checkpoint does not change), so a
 * concurrent explicit rollback of that source cannot fail the request after the busy run is deleted.
 * Interrupt validates the newest busy run and captures its seed NOW as the fallback; the seed itself is chosen
 * after cancellation (interruptSeed), so nothing read later can fail the request once runs were interrupted.
 */
export async function assertStudioThreadStateSeed(
  state: StudioServerState, threadId: string, strategy: "interrupt" | "rollback"
): Promise<StudioThreadStateSeedPlan> {
  const busy = await busyRunsOf(state, threadId);
  const runs = await state.devStore.records.threads.runsOf(threadId);
  if (strategy === "rollback") {
    return { kind: "rollback", threadState: await readThreadStateSeed(state, threadId, runs.filter((id) => !busy.includes(id)).at(-1)) };
  }
  return { kind: "interrupt", pinnedState: await readThreadStateSeed(state, threadId, busy.at(-1) ?? runs.at(-1)) };
}

/** The interrupt seed, read AFTER cancellation: the newest run actually interrupted whose final checkpoint can seed
 * (including a first checkpoint written by the interruption itself), else the seed captured at preflight. A source
 * deleted meanwhile (an explicit rollback) falls back instead of failing a request that already interrupted runs.
 */
export async function interruptSeed(
  state: StudioServerState, threadId: string, plan: StudioThreadStateSeedPlan & { kind: "interrupt" }, cancelled: readonly string[]
): Promise<JsonObject> {
  for (const id of [...cancelled].reverse()) {
    try { return await readThreadStateSeed(state, threadId, id); } catch { /* not a seed source now */ }
  }
  return plan.pinnedState;
}

/** `checkpointId` seeds from that checkpoint of the run instead of the run's last one. */
export async function readThreadStateSeed(state: StudioServerState, threadId: string, runId: string | undefined, checkpointId?: string): Promise<JsonObject> {
  let threadState: JsonObject = { runId: null, checkpointId: null, values: {} };
  if (runId !== undefined) {
    const source = await readRunView(state, runId, "seed");
    const checkpoint = checkpointId !== undefined ? source.checkpoints.find((item) => item.id === checkpointId)
      : source.checkpoints.find((item) => item.id === source.lastCheckpointId) ?? source.checkpoints.at(-1);
    const values = checkpoint !== undefined && Object.hasOwn(checkpoint.state, "nodes") ? checkpoint.state.nodes : undefined;
    if (checkpoint === undefined || !isJsonObject(values)) {
      throw new StudioProtocolError("invalid_run", "The thread's newest run has no checkpoint node state to seed from", 409, { threadId, runId });
    }
    threadState = { runId, checkpointId: checkpoint.id, values };
  }
  refuseProviderFileId(threadState);
  return threadState;
}
