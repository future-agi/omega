// Cancel: one concern. Cancelling is a decision, never a failure: the run ends `cancelled` in Studio's index
// and keeps every step and checkpoint it made (action `interrupt`, the default), or is then deleted whole with
// its checkpoints, leaving a tombstone (action `rollback`). A run executing in this server is aborted
// cooperatively (the step in flight gets the signal and no further node starts); a run nobody executes
// (interrupted, paused at a breakpoint, or waiting for an answer) is marked cancelled at once, and its waiting
// core record stays claimed by the cancel so nothing can resume it later; a queued run never starts.
// A waiting Omega Agents approval must instead be rejected in DECISION so the harness session can continue.

import { claimWaitingWorkflowRun, workflowRunClaimId, releaseWorkflowRunClaim, type WorkflowRunStore } from "@omega/core";
import { STUDIO_CANCEL_REASON, StudioProtocolError, type StudioCancelAction, type StudioRunStatus, type StudioRunView } from "@omega/studio-protocol";
import { runRow, type StudioRunRow } from "./run-row.js";
import type { StudioRunRegistry } from "../active-runs.js";
import type { StudioServerState } from "../routes/route.js";
import { readRunView } from "../threads/run-views.js";
import { recoverInterruptedRun } from "./interrupted-recovery.js";
import type { StudioRunIndexStore } from "./run-store.js";
import { oweRollback } from "./owed-rollback.js";
import { existingStudioScheduler } from "./schedule.js";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { studioLineage } from "../lineage/lineage-store.js";
import { BRIDGE_ROLLBACK_REASON, isBridgeRollbackWorkflow, isBridgeWorkflow } from "@omega/studio-adapter-bridge"; import { recordStudioRunStopper, type StudioRunStopper } from "./run-stopper.js";

const CANCEL_SOURCE = "omega-studio-cancel";
/** The claim a decision with a state update holds on the waiting run while the run that carries on starts. */
export const DECISION_UPDATE_CLAIM_SOURCE = "omega-studio-decision-update";
/**
 * Waiting runs a decision with a state update is resolving in this process, from before its claim until the run that
 * carries on has started (or failed to). Only these refuse a cancel: a claim a crashed update left behind does not.
 */
const updating = new Set<string>();
/** Marks `runId` as held by a decision update until the returned release runs. */
export function holdForDecisionUpdate(runId: string): () => void {
  updating.add(runId);
  return () => { updating.delete(runId); };
}
const busy = (runId: string) => refuse(`Run ${runId} is being resolved with a state update; retry the cancel once that settles.`,
  { refusal: "busy", retryable: true });
/** Statuses with no attempt executing that a cancel ends directly (a queued run another server holds too). */
const UNOWNED_CANCELLABLE: readonly StudioRunStatus[] = ["interrupted", "paused", "waiting", "queued"];
/** Where an attempt's runner stops without ending its run. */
const AT_REST: readonly StudioRunStatus[] = ["paused", "waiting"];

/**
 * The abort reason a cancel request gives, so execution can tell it from a shutdown. Its message is the
 * protocol's STUDIO_CANCEL_REASON: the step it stops records that reason, which marks the step as cancelled.
 */
export class StudioRunCancelled extends Error {
  constructor(readonly runId: string) {
    super(STUDIO_CANCEL_REASON);
    this.name = "StudioRunCancelled";
  }
}

/**
 * The abort reason of a cancel with action `rollback` of a native LangGraph bridge run: its agent's process rolls the
 * run back (restores the thread's checkpoints to before it) before the run ends. Its name crosses the worker boundary.
 */
export class StudioRunRollback extends StudioRunCancelled {
  constructor(runId: string) {
    super(runId);
    this.name = BRIDGE_ROLLBACK_REASON;
  }
}

export function isStudioCancellation(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason instanceof StudioRunCancelled;
}

export interface StudioCancelContext {
  readonly registry: StudioRunRegistry;
  readonly index: StudioRunIndexStore;
  readonly runs: WorkflowRunStore;
}

const refuse = (message: string, details?: Record<string, unknown>) => new StudioProtocolError("run_not_cancellable", message, 409, details);

function refuseWaitingOmegaAgent(entry: StudioRunRow | undefined): void {
  if (entry?.status === "waiting" && isOmegaAgentWorkflow(entry.workflow)) {
    throw refuse("This Omega Agents run is waiting for approval. Reject the request in the DECISION panel instead of cancelling to keep the conversation usable.",
      { runId: entry.id, status: entry.status });
  }
}

/**
 * Cancels a run and resolves once it is no longer executing here. The caller reads the run afterwards:
 * a run that finished before the cancel reached it keeps its own status.
 */
/** How long a cancel waits for its attempt to stop before it answers 503 run_failed. */
const CANCEL_DEADLINE_MS = 30_000;

export interface StudioCancelOptions {
  /** How long to wait for the attempt to stop before answering 503 run_failed (default 30 s). */
  readonly timeoutMs?: number;
  readonly assertRunning?: () => void;
  /** Called once the abort has been signalled to the attempt. */
  readonly onSignalled?: () => void;
  /** Called at the deadline with the promise of the attempt's late end; the caller then owns the continuation. */
  /** The abort reason signalled to the attempt (a bridge rollback carries its own). */
  readonly reason?: StudioRunCancelled;
  readonly onDeadline?: (finished: Promise<void>) => void;
}

export async function cancelStudioRun(ctx: StudioCancelContext, runId: string, options: StudioCancelOptions = {}): Promise<void> {
  const { timeoutMs = CANCEL_DEADLINE_MS, assertRunning, onSignalled, onDeadline, reason = new StudioRunCancelled(runId) } = options;
  assertRunning?.();
  const active = ctx.registry.active.get(runId);
  if (active !== undefined) {
    let unsubscribe: unknown;
    const finished = new Promise<void>((resolve) => { unsubscribe = active.listen({ event: () => undefined, finish: () => resolve() }); });
    const release = (): void => { if (typeof unsubscribe === "function") (unsubscribe as () => void)(); };
    ctx.registry.cancel(runId, reason);
    onSignalled?.();
    // The same deadline bounds a cancel that already answered 202 (onSignalled): a step that ignores the abort ends it
    // with run_failed (the caller logs it) and releases the cancellation hold, instead of holding it for ever. A repeated
    // cancel is independent: it signals again and is answered like the first (a run already cancelled in the index answers
    // 200 at once; one still stopping is bounded by its own deadline).
    try { await bounded(finished, timeoutMs); } catch (error) {
      if (onDeadline === undefined) release();
      else {
        // A rollback the client was promised outlives the deadline: the caller keeps a continuation on the attempt's end, and the
        // finish listener must stay until the attempt ends (the run's finish() calls only the listeners still registered), so it is
        // released then, not now.
        onDeadline(finished);
        void finished.then(release);
      }
      throw error;
    }
    release();
    // The attempt's own bookkeeping (registry, index) completes right after its listeners hear the end.
    await new Promise((resolve) => setImmediate(resolve));
    // A runner that stopped to wait or pause before the cancel reached it ended its attempt, not its run: the run
    // now rests with no attempt executing, so the cancel ends it below, as it would have a moment later.
    const after = (await runRow(ctx.index, runId))?.status;
    if (after === undefined || !AT_REST.includes(after)) return;
  }
  let entry = await runRow(ctx.index, runId);
  if (entry !== undefined && await recoverInterruptedRun(ctx.index, entry)) entry = await runRow(ctx.index, runId);
  if (entry === undefined) {
    const record = await ctx.runs.get(runId);
    if (record === undefined) throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
    throw refuse(`Run ${runId} is ${record.status} and was not started by Studio; there is nothing to cancel.`, { status: record.status });
  }
  if (entry.status === "cancelled") return;
  if (entry.status === "running") {
    throw refuse(`Run ${runId} is executing in another omega dev process (pid ${entry.owner?.pid ?? "unknown"}); cancel it there.`,
      { status: entry.status });
  }
  if (!UNOWNED_CANCELLABLE.includes(entry.status)) throw refuse(`Run ${runId} already ended (${entry.status}).`, { status: entry.status });
  // The attempt may have reached an approval while an active cancel was awaiting its result.
  // Never claim that continuation: only a decision can release the harness's suspended session.
  refuseWaitingOmegaAgent(entry);
  const claim = await holdWaitingRecord(ctx.runs, runId);
  try {
    if (!await ctx.index.cancelUnowned(runId, [entry.status], new Date().toISOString())) {
      throw refuse(`Run ${runId} changed while it was being cancelled; read it again.`, { refusal: "changed" });
    }
  } catch (error) {
    if (claim !== undefined) await releaseWorkflowRunClaim(ctx.runs, runId, claim).catch(() => undefined);
    throw error;
  }
}

// A waiting core record (a breakpoint pause or an open approval) is claimed for good, so no resume can
// take it after the cancel. A record already claimed by a dead attempt of this run stays as it is.
export async function holdWaitingRecord(runs: WorkflowRunStore, runId: string): Promise<string | undefined> {
  const record = await runs.get(runId);
  if (record === undefined || record.status !== "waiting") return undefined;
  // A decision with an update holds the run while the run carrying it on starts: cancelling now would leave that run live.
  if (updating.has(runId)) throw busy(runId);
  if (workflowRunClaimId(record) !== undefined) return undefined;
  if (typeof runs.saveIf !== "function") throw refuse("Cancelling a waiting run needs a run store with atomic saveIf claims");
  try {
    const claim = await claimWaitingWorkflowRun(runs, runId, { source: CANCEL_SOURCE, expectedCheckpointId: record.run.checkpoints.at(-1)?.id ?? "" });
    return claim.claimId;
  } catch (error) {
    // A decision update that claimed between the read above and this claim is the same retryable hold.
    if (updating.has(runId)) throw busy(runId);
    throw refuse(`Run ${runId} is being resumed by another caller: ${error instanceof Error ? error.message : String(error)}`, { refusal: "claimed" });
  }
}

function bounded(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<void>((_, reject) => {
      timer = setTimeout(() => reject(new StudioProtocolError("run_failed",
        "The run did not stop within the cancel deadline; its step may ignore cancellation. It will be cancelled when that step returns.", 503)), ms);
    })
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

/**
 * The cancel `/studio/v1` and the multitask strategies use: a queued run is taken out of the queue, any other
 * run is cancelled as above, and with `rollback` it is then deleted (its record, index row, event log, thread
 * link and policy) and a tombstone left. Returns the run as it was once cancelled; 409 when it ended first.
 */
export async function cancelStudioRunWith(state: StudioServerState, runId: string, action: StudioCancelAction, assertRunning?: () => void,
  onSignalled?: () => void, options: { readonly timeoutMs?: number; readonly stoppedBy?: StudioRunStopper } = {}): Promise<StudioRunView> {
  let late: Promise<void> | undefined;
  // Only admission supplies this guard; explicit user cancels remain available while stopped.
  assertRunning?.();
  const row = await runRow(state.devStore.runStore.index, runId);
  if (action === "rollback" && row !== undefined && isOmegaAgentWorkflow(row.workflow)) {
    throw refuse("Omega Agents sessions are append-only; cancel with interrupt to keep the turn", { runId });
  }
  refuseWaitingOmegaAgent(row);
  if (action === "rollback" && row !== undefined && isBridgeWorkflow(row.workflow) && !isBridgeRollbackWorkflow(row.workflow)) {
    throw refuse("This agent's threads are append-only: its thread state lives with its own process. Cancel with interrupt to keep the turn", { runId });
  }
  // A native LangGraph bridge run is rolled back by its own process, as LangGraph Platform does: only while it executes.
  const bridgeRollback = action === "rollback" && row !== undefined && isBridgeRollbackWorkflow(row.workflow);
  if (bridgeRollback) assertBridgeRollbackable(state, row);
  const scheduler = existingStudioScheduler(state);
  const release = scheduler?.holdCancellation(runId);
  try {
    // Reading a run can recover a dead owner; even that must follow the append-only refusal.
    await readRunView(state, runId, "public", "row");
    const queued = await scheduler?.cancel(runId, new Date().toISOString());
    if (queued !== "cancelled") {
      // A rollback waits longer than the process's own 30 s settlement and its client's 35 s answer, so Studio
      // always hears whether the process restored the thread before it decides the run's fate.
      const timeoutMs = options.timeoutMs ?? (bridgeRollback ? BRIDGE_ROLLBACK_DEADLINE_MS : undefined);
      await cancelStudioRun({ registry: state.reads.registry, index: state.devStore.runStore.index, runs: state.devStore.runs }, runId, {
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(assertRunning === undefined ? {} : { assertRunning }), ...(onSignalled === undefined ? {} : { onSignalled }),
        ...(bridgeRollback ? { reason: new StudioRunRollback(runId) } : {}),
        ...(action === "rollback" ? { onDeadline: (finished: Promise<void>) => { late = finished; } } : {})
      });
    }
    const view = await readRunView(state, runId);
    if (view.status !== "cancelled") {
      throw new StudioProtocolError("run_not_cancellable", `Run ${runId} ended (${view.status}) before the cancel reached it.`, 409, { status: view.status });
    }
    // A queued run never reached its process; a run that did is deleted only once its process confirmed the rollback.
    if (bridgeRollback && queued !== "cancelled") await assertBridgeRolledBack(state, view);
    if (action === "rollback") rollbackStudioRun(state, view); else if (options.stoppedBy !== undefined) await recordStudioRunStopper(state, runId, options.stoppedBy);
    return view;
  } catch (error) {
    // Past the deadline the cancellation hold is released below, but the rollback is still owed once the step returns. The run is marked
    // owed from here (before the attempt can end, so there is no gap) and stays busy for thread starts (busyRunsOf, the scheduler's
    // enqueue order) until the rollback has been applied, found nothing to delete (409, swallowed), or failed to read: then it is released.
    // Nothing else is promised: a run whose step never returns stays registered as executing, which keeps its thread busy by itself.
    if (late !== undefined && error instanceof StudioProtocolError && error.code === "run_failed") {
      const settled = oweRollback(state.reads.registry, runId);
      void late.then(() => new Promise((resolve) => setImmediate(resolve))).then(async () => {
        const view = await readRunView(state, runId);
        if (view.status !== "cancelled") return;
        if (bridgeRollback) await assertBridgeRolledBack(state, view);
        rollbackStudioRun(state, view);
      }).catch(() => undefined).finally(() => { settled(); existingStudioScheduler(state)?.wake(); });
    }
    throw error;
  } finally { release?.(); }
}

/** Statuses of a run that already ended: LangGraph refuses to cancel those, and so to roll them back. */
const ENDED: readonly StudioRunStatus[] = ["succeeded", "failed", "refused", "cancelled"];
/** runs/cancel.ts waits this long for a bridge rollback: above the client's 35 s rollback request (studio-adapter-bridge client.ts). */
const BRIDGE_ROLLBACK_DEADLINE_MS = 45_000;

/**
 * A native LangGraph bridge run can be rolled back while it waits to start, or while it executes its FIRST attempt in
 * this server on a thread: its process then restores the thread's checkpoints to before the run. A run at rest
 * (waiting at an interrupt, paused) or resumed has no executing attempt whose checkpoints its process can restore
 * whole, so it is refused and kept (cancel it with interrupt instead).
 */
function assertBridgeRollbackable(state: StudioServerState, row: StudioRunRow): void {
  if (ENDED.includes(row.status)) {
    throw refuse(`Run ${row.id} already ended (${row.status}); only a run that is running or queued can be rolled back.`, { runId: row.id, status: row.status });
  }
  // Studio must be able to delete the run once its process restored the thread; refuse before anything changes.
  if (!state.devStore.ownsCoreRecords) {
    throw refuse(`Run ${row.id} cannot be rolled back: its record lives in the module's own store, which Studio does not delete from.`,
      { runId: row.id, status: row.status, rolledBack: false });
  }
  if (row.status === "queued") return;
  // A fork, replay or state edit starts from a checkpoint: its process does not roll it back (studio-adapter-bridge events.ts).
  const metadata = Object.hasOwn(row.input, "metadata") ? row.input.metadata : undefined;
  if (studioLineage(state.devStore).get(row.id) !== undefined || (metadata !== undefined && Object.hasOwn(metadata, "studioBridgeStateEdit"))) {
    throw refuse(`Run ${row.id} started from a checkpoint; this agent's process rolls back only an ordinary thread run. Cancel with interrupt to keep its checkpoints`,
      { runId: row.id, status: row.status, refusal: "bridge_rollback_not_executing" });
  }
  const sessionId = Object.hasOwn(row.input, "sessionId") ? row.input.sessionId : undefined;
  const executing = row.status === "running" && state.reads.registry.active.has(row.id) && row.attempt === 1;
  if (!executing || typeof sessionId !== "string" || sessionId === "") {
    throw refuse(`Run ${row.id} is ${row.status}: this agent's process rolls back only a thread run executing its first attempt here. ` +
      "Cancel with interrupt to keep its checkpoints", { runId: row.id, status: row.status, refusal: "bridge_rollback_not_executing" });
  }
}

/**
 * The cancelled run's own record says whether its process restored the thread; without that, nothing is deleted.
 * `rolledBack: "unknown"` (the process answered thread_busy, or no answer came) is never reported as a refusal.
 */
async function assertBridgeRolledBack(state: StudioServerState, view: StudioRunView): Promise<void> {
  const output = (await state.devStore.runs.get(view.id))?.run.output;
  const rolledBack = output !== null && typeof output === "object" && !Array.isArray(output) && Object.hasOwn(output, "rolledBack") ? output.rolledBack : undefined;
  if (rolledBack === true) return;
  if (rolledBack === "unknown") {
    throw new StudioProtocolError("run_not_cancellable",
      `Run ${view.id} was cancelled, but its agent's process did not confirm the rollback: the run did not settle within 30 s, ` +
      "its answer was lost, or its restore failed part-way. The process may still restore the thread (when the node stops, or on its " +
      "next rollback, replay or copy of the thread). The run is kept as cancelled.",
      409, { status: view.status, rolledBack: "unknown" });
  }
  throw new StudioProtocolError("run_not_cancellable",
    `Run ${view.id} was cancelled, but its agent's process did not roll back its checkpoints; the run is kept as cancelled.`,
    409, { status: view.status, rolledBack: false });
}

/** Deletes a cancelled run whole and leaves its tombstone; refused when its record lives in a store Studio cannot delete from. */
function rollbackStudioRun(state: StudioServerState, view: StudioRunView): void {
  const { deleted } = state.devStore.deleteRuns([view.id]);
  if (deleted.length === 0) {
    throw new StudioProtocolError("run_not_cancellable",
      `Run ${view.id} was cancelled but cannot be rolled back: its record lives in the module's own store, which Studio does not delete from.`,
      409, { status: view.status, rolledBack: false });
  }
  state.devStore.policies.delete(view.id);
  state.devStore.policies.tombstone({ runId: view.id, threadId: view.threadId, rolledBackAt: new Date().toISOString() });
}
