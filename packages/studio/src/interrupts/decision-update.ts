// A decision with a state write (`Command(resume=..., update=...)`), or with a goto (decision-goto.ts), or both: planned at
// the waiting run as `POST /threads/{id}/state` plans one (a goto alone: a replay of the same checkpoint), then, with a goto,
// that checkpoint under a new id whose next nodes are the goto's; ONE new run carries the decisions' control bags, so the
// write, the goto and the answers land together or not at all. Only a native run, its thread's
// newest, whose waiting step has no node that already finished (the new run would run it again), takes one. It is claimed at
// the checkpoint the decision was made at (a resume that landed meanwhile refuses it), and once the new run started (with the
// waiting run's webhook and policy) it ends `cancelled`, superseded by the new run; its webhook hears the new run's end instead.

import { claimWaitingWorkflowRun, releaseWorkflowRunClaim, type JsonObject, type JsonValue } from "@omega/core";
import { isJsonObject, StudioProtocolError, type RunRecordControl, type StudioResumeRequest } from "@omega/studio-protocol";
import { BRIDGE_ENTRY_KIND } from "@omega/studio-adapter-bridge";
import { planStudioFork } from "../fork/fork-plan.js";
import { planStateWrite, startStateWrite, type StudioStateWrite } from "../fork/thread-state.js";
import type { StudioExecution } from "../run-execution.js";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import { DECISION_UPDATE_CLAIM_SOURCE, holdForDecisionUpdate } from "../runs/cancel.js"; import { STUDIO_SYSTEM_STOPPER } from "../runs/run-stopper.js";
import { busyRunsOf } from "../runs/multitask.js";
import { admitOnThread } from "../threads/thread-admission.js";
import { threadFromRecords } from "../threads/thread-lookup.js";
import { plannedWithGoto, type StudioNativeGoto } from "./decision-goto.js";
import { serverRuntime } from "../runs/server-runtime.js";

/**
 * The new run a decision with an update or a goto started: its attempt, its id, and the write it carries (`asNode` only when
 * it writes values).
 */
export interface StudioDecisionUpdate {
  readonly execution: StudioExecution;
  readonly runId: string;
  readonly write: Omit<StudioStateWrite, "asNode"> & { readonly asNode?: string };
}

/** A decision's `update` in the order it was sent: a declared reducer channel may appear more than once. */
export type StudioDecisionPairs = ReadonlyArray<readonly [string, JsonValue]>;

/**
 * Writes `updates` at `runId`, and with `goto` runs its targets next, as one new run that takes `decisions`; resolves once it
 * has started. Each decision's update is an object, or its ordered pairs (a reducer channel repeated, each value reduced in
 * turn); no two decisions write one key.
 */
export async function startDecisionUpdate(
  state: StudioServerState, runId: string, updates: ReadonlyArray<JsonObject | StudioDecisionPairs>, decisions: readonly StudioResumeRequest[], decidedCheckpointId: string,
  route: StudioRouteContext | undefined, goto?: StudioNativeGoto
): Promise<StudioDecisionUpdate> {
  const carries = goto !== undefined && updates.length === 0 ? "a goto" : "an update";
  const unsupported = (why: string) => new StudioProtocolError("invalid_decision", `This decision cannot carry ${carries}: ${why}`, 422,
    { field: goto !== undefined && updates.length === 0 ? "goto" : "update", runId });
  const threads = state.devStore.records.threads;
  const link = await threads.linkOf(runId);
  if (link?.threadId == null) throw unsupported(`run ${runId} is not on a thread, so it has no thread state to write`);
  if ((await threads.runsOf(link.threadId)).at(-1) !== runId) throw unsupported(`run ${runId} is not its thread's newest run`);
  const kind = link.entryId === null ? undefined : state.entries.get(link.entryId)?.kind;
  if (kind === undefined || kind === BRIDGE_ENTRY_KIND || kind === "omega-agent") throw unsupported("only a native workflow run's state is written here");
  const { runs } = state.devStore;
  const moved = () => new StudioProtocolError("invalid_run", `Run ${runId} moved on before the update could be written; nothing was decided`, 409, { runId });
  const waiting = (await runs.get(runId))?.run;
  const at = waiting?.checkpoints.at(-1);
  if (at?.id !== decidedCheckpointId) throw moved();
  // A goto alone writes no state, so it re-runs nothing the checkpoint before the step would: it can also be planned at the waiting
  // checkpoint itself, as LangGraph adds a goto's targets to the step it is waiting in (a second goto, a wait that asks again inside
  // a step it resumed, a node that finished beside the wait). The first goto of a plain wait keeps the checkpoint before the step.
  const before = waiting!.checkpoints.at(-2);
  const finishedBeside = waiting!.steps.some((step) => step.superstep === at.superstep && step.status === "succeeded");
  const noCheckpointBefore = at.phase !== "waiting" || before === undefined || before.phase !== "after_superstep" || before.superstep !== at.superstep - 1;
  const gotoAlone = goto !== undefined && updates.length === 0;
  const planAtWait = gotoAlone && at.phase === "waiting" && (finishedBeside || noCheckpointBefore);
  if (!planAtWait) {
    if (finishedBeside) throw unsupported("another node already finished in the step that waits, and writing the state would run it again");
    // The write is planned at exactly the checkpoint right before the step that waits, so the new run re-runs nothing: a run that
    // waits again inside a step it resumed has no such checkpoint, and planning further back would re-run finished work.
    if (noCheckpointBefore) {
      throw unsupported(before === undefined ? "the run waits in its first step, so no checkpoint sits before the wait"
        : "the run waits again inside a step it resumed, so no checkpoint sits right before the wait");
    }
  }
  // Only a top-level wait: the new run would restart a subworkflow or map child from scratch, re-running its finished nodes.
  if (waiting!.steps.some((step) => step.superstep === at.superstep && step.status === "waiting" && (step.kind === "workflow" || step.kind === "map"))) {
    throw unsupported("the wait is inside a subworkflow or map step, whose finished inner nodes would run again");
  }
  const written = updates.map((update): Array<readonly [string, JsonValue]> => Array.isArray(update) ? [...update as StudioDecisionPairs] : Object.entries(update as JsonObject));
  const entries = written.flat();
  if (entries.length > 100) throw unsupported("together the decisions write more than 100 keys");
  const keysOf = written.map((pairs) => new Set(pairs.map(([key]) => key)));
  const twice = keysOf.flatMap((keys, i) => [...keys].filter((key) => keysOf.some((other, j) => j !== i && other.has(key))))[0];
  if (twice !== undefined) throw unsupported(`two decisions write ${JSON.stringify(twice)}`);
  // fromEntries keeps `__proto__` a key (the write refuses it); a refusal asking for a field a decision lacks is ours to refuse.
  // A key repeated within one decision (a reducer channel) goes down as the ordered pairs, so each value is reduced in turn.
  const ordered = entries.length === new Set(entries.map(([key]) => key)).size ? undefined : entries;
  const request = { values: Object.fromEntries(entries) as JsonObject, checkpointId: planAtWait ? at.id : before!.id };
  const refusal = (error: unknown): never => {
    const code = error instanceof StudioProtocolError ? error.code : undefined;
    throw code === "as_node_required" || code === "drift_not_acknowledged" ? unsupported(`the state write needs what a decision cannot name (${code})`) : error;
  };
  // A goto alone writes nothing: the same checkpoint replayed (no node needs naming, so a step that finished several, or the
  // run's first boundary, plans too).
  const planned: StudioDecisionUpdate["write"] = entries.length > 0 || goto === undefined
    ? await planStateWrite(state, runId, request, [runId], ordered).catch(refusal)
    : { runId, request, planned: await planStudioFork(state, runId, { checkpointId: request.checkpointId, patch: [] }).catch(refusal) };
  const write = goto === undefined ? planned : { ...planned, planned: plannedWithGoto(planned.planned, goto) };
  const metadata: Record<string, JsonObject> = {};
  for (const [bag, decided] of decisions.flatMap((decision) => Object.entries(decision.metadata ?? {}))) {
    const previous = metadata[bag] ?? write.planned.core.input.metadata?.[bag];
    metadata[bag] = { ...(isJsonObject(previous) ? previous : {}), ...(decided as JsonObject) };
  }
  // As for every start on a thread, hold its admission from the busy check until the new run has started (or failed to):
  // until its first event the new run is neither linked nor active, so a DELETE or another start would find the thread idle.
  // Planning (a read of the waiting run) stays outside it: a resume takes the same admission, and the claim below refuses
  // the update if one landed meanwhile.
  const releaseThread = await admitOnThread(state.devStore, link.threadId);
  try {
    await threadFromRecords(state, link.threadId); // The thread may have been deleted while admission waited.
    if ((await threads.runsOf(link.threadId)).at(-1) !== runId) throw moved();
    const busy = await busyRunsOf(state, link.threadId);
    if (busy.length > 0) throw new StudioProtocolError("thread_busy", `Thread ${link.threadId} has a run executing (${busy.join(", ")})`, 409, { threadId: link.threadId, runIds: busy });
    // The claim names the checkpoint the decision was made at: a resume that landed while the update was planned refuses it.
    // A cancel of the waiting run is refused (retryable) from before the claim until the run that carries on has started.
    const unhold = holdForDecisionUpdate(runId);
    try {
      const claim = await claimWaitingWorkflowRun(runs, runId, { source: DECISION_UPDATE_CLAIM_SOURCE, expectedCheckpointId: decidedCheckpointId })
        .catch(() => { throw moved(); });
      let execution: StudioExecution, started: { readonly id: string };
      try {
        execution = await startStateWrite(state, write, route, { metadata, inheritFrom: runId });
        execution.completed.catch(() => undefined); // Whoever follows the run handles its end.
        started = await execution.started;
      } catch (error) {
        // Any failed start, synchronous or not, leaves the waiting run resumable.
        await releaseWorkflowRunClaim(runs, runId, claim.claimId).catch(() => undefined);
        throw error;
      }
      const supersededAt = new Date().toISOString();
      // A cancel is refused while this run is held, so the waiting run is still waiting here.
      if (await state.devStore.runStore.index.supersede(runId, supersededAt)) {
        state.devStore.policies.markSuperseded(runId, started.id, supersededAt); state.devStore.policies.markStopped(runId, studioSupersededStopper(supersededAt));
        if (state.devStore.runStoreExternal) { await state.devStore.records.policies?.markSuperseded(runId, started.id, supersededAt, serverRuntime(state)); await state.devStore.records.policies?.markStopped(runId, studioSupersededStopper(supersededAt), serverRuntime(state)); }
      }
      return { execution, runId: started.id, write };
    } finally { unhold(); }
  } finally { releaseThread(); }
}

/** Studio as the stopper of a waiting run a decision's state update superseded. */
function studioSupersededStopper(at: string): RunRecordControl {
  return { action: "cancel", actor: STUDIO_SYSTEM_STOPPER, reason: "superseded", at };
}
