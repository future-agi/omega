import type { RunControlAffected, StudioRunView } from "@omega/studio-protocol";
import { listedRuns, runRow } from "./runs/run-row.js";
import type { StudioDeploymentStop } from "./deployment-stop.js";
import type { StudioServerState } from "./routes/route.js";
import { StudioRunCancelled } from "./runs/cancel.js"; import { studioRunRecordActor } from "./receipts/receipt-actor.js"; import { recordStudioRunStopper, type StudioRunStopper } from "./runs/run-stopper.js";
import { recordStudioStopCancel } from "./runs/run-control.js";
import { existingStudioScheduler, scheduleOrphanedQueueSweep } from "./runs/schedule.js";
import { randomUUID } from "node:crypto";
import { runtimeKey, type RuntimeIdentity } from "./store/revision-ownership.js"; import { endAllHelpers, endHelpersOfGoneRuns, HELPER_LOOK_MS } from "./subagents/running-helpers.js";

type CancelRun = (runId: string) => Promise<StudioRunView>;
export interface StudioStopCancellations {
  readonly cancelled: number; readonly incomplete: number;
  /** The runs this pass cancelled, each with its status before the cancel (not written to a receipt). */
  readonly affected?: readonly RunControlAffected[];
}
const cancellations = new WeakMap<StudioDeploymentStop, (by: string, replay?: boolean) => Promise<StudioStopCancellations>>();
const reconcilers = new WeakMap<StudioDeploymentStop, { run: () => Promise<number>; close: () => Promise<void> }>();
/** The longest a reconcile pass is awaited: past it the pass answers -1 (unknown) and the next call starts a new pass. */
const PASS_TIMEOUT_MS = 10_000;
const cancellable = new Set(["starting", "running", "queued", "waiting", "paused"]);
const terminal = new Set(["succeeded", "failed", "refused", "cancelled"]);
export function isStudioDeploymentStopped(error: unknown): boolean {
  return typeof error === "object" && error !== null && Object.hasOwn(error, "code") && Reflect.get(error, "code") === "deployment_stopped";
}
export function bindStudioDeploymentStop(state: StudioServerState, cancel: CancelRun): void {
  const registry = state.reads.registry, stop = state.controls.deploymentStop;
  const inFlight = new Map<string, { controller: AbortController | undefined; starting: boolean; work: Promise<boolean> }>();
  const handled = new WeakSet<AbortController>();
  // Overlap on, the run index is shared: a run whose owner is another runtime executes there and only that runtime can cancel
  // it (on its sweep tick, from the shared ledger). Without a binding every run is this process's to cancel.
  const shared = stop.sharedBinding(), own = shared === undefined ? null : runtimeKey(shared.runtime);
  const elsewhere = (owner: { readonly runtime?: RuntimeIdentity } | undefined): boolean =>
    own !== null && owner?.runtime !== undefined && runtimeKey(owner.runtime) !== own;
  const cancelOne = (id: string, by: string, fresh = false): Promise<boolean> => {
    const controller = registry.runControllers.get(id), prior = inFlight.get(id);
    // Scheduler cancellation already waits for this attempt's first-event registration.
    if (prior !== undefined && (prior.controller === controller || (prior.starting && prior.controller === undefined))) {
      if (fresh) { prior.controller = controller; registry.cancel(id, new StudioRunCancelled(id)); }
      return prior.work;
    }
    let target = stop.enrollCancellation(id, by, fresh);
    const starting = existingStudioScheduler(state)?.isStarting(id) ?? false;
    if (fresh) registry.cancel(id, new StudioRunCancelled(id));
    const work = (async () => {
      if (prior !== undefined) await prior.work.catch(() => undefined);
      let receipt = target.receipt;
      if (receipt === undefined) {
        try { const cancelled = await cancel(id); receipt = { threadId: cancelled.threadId ?? null, status: cancelled.status }; await recordStudioRunStopper(state, id, studioDeploymentStopper(target.by)); }
        catch (error) {
          // Both read at the same moment as before the run store seam: the controller check does not wait for the read.
          const indexed = runRow(state.devStore.runStore.index, id), controlled = registry.runControllers.has(id);
          const entry = await indexed, status = entry?.status ?? "";
          if (controlled) throw error;
          if (status === "cancelled") receipt = { threadId: null, status };
          // Ended, or (a queued run listed here that a peer started meanwhile) now executing under another runtime: not this
          // process's to cancel; the owner's sweep tick enrolls and cancels it from the shared ledger.
          else if (terminal.has(status) || (status === "running" && elsewhere(entry?.owner))) { stop.recordCancellation(target, undefined, true); return false; }
          else throw error;
        }
        target = stop.recordCancellation(target, receipt);
      }
      // A receipt acknowledges an audit append, never the settlement of a different attempt.
      if (await state.controls.receipts.get(target.receiptId) === undefined) await state.controls.receipts.append({
        id: target.receiptId, action: "run.cancel", operationId: "cancelRun", actor: target.by,
        runId: id, threadId: receipt.threadId, summary: "Cancelled the turn", detail: { status: receipt.status } });
      if (receipt.status === "cancelled") {
        // The run view's control: a stop by the stopper with the stop's reason (a cancel a user took first is kept).
        const stopped = stop.state().stopped;
        recordStudioStopCancel(state, id, target.by, stopped?.by === target.by ? stopped.reason : undefined);
      }
      stop.recordCancellation(target, receipt, true);
      return true;
    })();
    inFlight.set(id, { controller, starting, work });
    void work.finally(() => { if (inFlight.get(id)?.work === work) inFlight.delete(id); }).catch(() => undefined);
    return work;
  };
  // Overlap on: every process's running attempts go into the shared ledger. The runtime that last owned an
  // enrolled run cancels it (with its receipt) on its sweep tick while the deployment is in emergency; any live runtime settles
  // a row once its run has ended. A run executing under a peer is never cancelled from here; a row nobody can end stays pending.
  const foreign = async () => new Set(shared === undefined ? [] : await shared.ledger.stopRuns.runningUnderOtherRuntimes(shared.runtime));
  const superseded = Symbol("superseded deployment control observation");
  // Track the actual storage work, separate from the deadline result exposed to callers.
  const pendingWork = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>): Promise<T> => {
    pendingWork.add(work);
    const done = () => { pendingWork.delete(work); };
    void work.then(done, done);
    return work;
  };
  const reconcile = async (signal: AbortSignal): Promise<number> => {
    if (shared === undefined) return 0;
    const { ledger, runtime } = shared, key = runtimeKey(runtime);
    let rejected = false;
    // A newer observation invalidates the rest of this round; restart from the row rather than reusing its mode or run reads.
    for (;;) {
      signal.throwIfAborted();
      const control = await ledger.readDeploymentControl(runtime.deploymentId);
      signal.throwIfAborted();
      if (!stop.observeShared(control)) {
        // Retry a delayed read, but leave a persistent regression to the next sweep.
        if (rejected) return -1;
        rejected = true;
        continue;
      }
      rejected = false;
      const check = () => {
        signal.throwIfAborted();
        if (!stop.isCurrentSharedObservation(control)) throw superseded;
      };
      try {
        let unenrolled = false;
        if (control?.mode === "emergency") {
          // Running attempts the stopper's snapshot missed join the ledger so the loop below cancels them.
          try {
            const pending = await ledger.pendingStopCancellations(runtime.deploymentId);
            check();
            const enrolled = new Set(pending.map((row) => `${row.runId}\0${row.attemptId}`));
            const peers = await foreign();
            check();
            const attempts = await ledger.stopRuns.runningAttempts(runtime.deploymentId);
            check();
            for (const row of attempts) {
              if (peers.has(row.runId) || enrolled.has(`${row.runId}\0${row.attemptId}`)) continue;
              await ledger.enrollStopCancellation({ deploymentId: runtime.deploymentId, runtime, runId: row.runId, attemptId: row.attemptId, receiptId: randomUUID() });
              check();
            }
          } catch { check(); unenrolled = true; } // A lost lease leaves enrollment incomplete, but the pass can still reconcile existing rows.
        }
        // One read and one cancel per run in a round, however many attempts are pending.
        const runs = new Map<string, Promise<{ readonly status: string; readonly ownerRuntime: string | null } | undefined>>(), cancelling = new Set<string>();
        const obligations = await ledger.pendingStopCancellations(runtime.deploymentId);
        check();
        for (const row of obligations) {
          if (!runs.has(row.runId)) runs.set(row.runId, ledger.stopRuns.runState(row.runId));
          const run = await runs.get(row.runId);
          check();
          // An interrupted run can continue later, but the shutdown ended the attempt this obligation names.
          // A settle failure leaves this row pending; other rows still get a turn.
          if (run === undefined || terminal.has(run.status) || run.status === "interrupted") {
            await ledger.settleStopCancellation({ ...row, runtime }).catch(() => undefined);
            check();
          } else if (run.ownerRuntime === key && control?.mode === "emergency" && !cancelling.has(row.runId) && !inFlight.has(row.runId)) {
            // Leave a run with an in-flight cancel to a later pass rather than queue a dispatch behind an older attempt.
            cancelling.add(row.runId);
            track(cancelOne(row.runId, control.actor));
          }
        }
        // A failed enrollment may have missed a running attempt even with no pending rows. Report that count as unknown.
        const pending = (await ledger.pendingStopCancellations(runtime.deploymentId)).length;
        check();
        return pending === 0 && unenrolled ? -1 : pending;
      } catch (error) { if (error !== superseded) throw error; }
    }
  };
  // Single flight per process: a call during a pass gets one follow-up pass, whose reads can see the caller's enrollment.
  // Deadline or close expires the pass before releasing its caller with -1; parked reads cannot apply their results later.
  let closed = false, expire: (() => void) | undefined;
  const pass = async (): Promise<number> => {
    const lifetime = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<number>((resolve) => {
      expire = () => { lifetime.abort(); resolve(-1); };
      timer = setTimeout(expire, PASS_TIMEOUT_MS);
      timer.unref?.();
    });
    try { return await Promise.race([track(reconcile(lifetime.signal)).catch(() => -1), expired]); }
    finally { clearTimeout(timer); expire = undefined; }
  };
  let current: Promise<number> | undefined, next: Promise<number> | undefined;
  const guarded = (): Promise<number> => {
    if (closed) return Promise.resolve(-1);
    if (current === undefined) return current = pass().finally(() => { current = undefined; });
    return next ??= current.then(() => { next = undefined; return guarded(); });
  };
  // A helper is ended only by the server that runs it: this one looks now and then for what another server on the store decided.
  const stopLooking = scheduleOrphanedQueueSweep(() => endHelpersOfGoneRuns(state), HELPER_LOOK_MS);
  reconcilers.set(stop, { run: guarded, close: async () => {
    closed = true;
    void stopLooking();
    expire?.();
    // The abort checks fence the passes. The cancel map also includes issued work from startup replay or a stop call,
    // whose caller can finish with an incomplete result while its cancellation and receipt still use storage.
    const issuedCancellations = Array.from(inFlight.values(), ({ work }) => work);
    await Promise.allSettled([...pendingWork, ...issuedCancellations]);
  } });
  const cancelAll = async (by: string): Promise<StudioStopCancellations> => {
    const stopped = stop.state().stopped, peers = await foreign();
    let unenrolled = 0;
    // A shared row lifted (or downgraded to a plain stop) since this local emergency stop was taken, by a peer while this
    // process was down or between its publish and here, wins: replaying the stale local stop must not enroll and cancel work
    // admitted under the newer row. An unreadable or never-written row keeps the local stop's word.
    const sample = shared === undefined || !stopped?.cancelInFlight ? undefined : await shared.ledger.readDeploymentControl(shared.runtime.deploymentId)
      .then((control) => ({ control }), () => undefined);
    const trusted = sample === undefined ? stop.controlRegression() === undefined : stop.observeShared(sample.control);
    // Repair a partial snapshot before replay only if a trusted row does not supersede the local emergency.
    if (stopped?.cancelInFlight && trusted && (sample?.control === undefined || sample.control.mode === "emergency")) {
      if (shared !== undefined) {
        try {
          for (const row of await shared.ledger.stopRuns.runningAttempts(shared.runtime.deploymentId)) {
            await shared.ledger.enrollStopCancellation({ deploymentId: shared.runtime.deploymentId, runtime: shared.runtime, runId: row.runId, attemptId: row.attemptId, receiptId: randomUUID() });
          }
        } catch { unenrolled = 1; } // A lost lease cannot enroll peers; this process still cancels its own, and the stop says incomplete.
      }
      for (const run of await listedRuns(state.devStore.runStore.index)) if (cancellable.has(run.status) && !peers.has(run.id) && !elsewhere(run.owner)) stop.enrollCancellation(run.id, stopped.by);
      for (const id of registry.runControllers.keys()) stop.enrollCancellation(id, stopped.by);
    }
    const counts = await cancelRuns(state, (id) => cancelOne(id, by), stop.pendingCancellations().map((row) => row.runId).filter((id) => !peers.has(id)));
    if (shared === undefined || !stopped?.cancelInFlight) return counts;
    // The acknowledgement waits, bounded, for every process to settle; what stays pending is reported as incomplete, never complete.
    const deadline = Date.now() + 5_000;
    let left = await guarded();
    while (!closed && left !== 0 && Date.now() < deadline) { await new Promise((resolve) => setTimeout(resolve, 20)); left = await guarded(); }
    return { ...counts, incomplete: Math.max(counts.incomplete, Math.abs(left), unenrolled) };
  };
  // Helpers go on after a turn, so no run is left to cancel them by: they are ended at once, and again when the runs have been
  // cancelled, for one that a run started or left meanwhile.
  cancellations.set(stop, async (by) => {
    const ending = stop.state().stopped?.cancelInFlight ? endAllHelpers(state).catch(() => 0) : undefined;
    let counts: StudioStopCancellations;
    try { counts = await cancelAll(by); } finally { await ending; }
    return ending === undefined ? counts : { ...counts, incomplete: counts.incomplete + await endAllHelpers(state).catch(() => 0) };
  });
  // First-event registration touches synchronously after publishing the controller, for every execution path.
  registry.onTouch((id) => {
    const stopped = state.controls.deploymentStop.state().stopped, controller = registry.runControllers.get(id);
    if (!stopped?.cancelInFlight || controller === undefined || handled.has(controller)) return;
    handled.add(controller);
    const work = cancelOne(id, stopped.by, true);
    registry.track(work.then(async (cancelled) => {
      if (cancelled) await state.controls.receipts.append({ action: "deployment.stop", operationId: "stopDeployment", actor: stopped.by,
        runId: id, summary: "Cancelled late execution", detail: { cancelInFlight: true, stopAt: stopped.at, cancelledLate: 1 } });
    }));
  });
  if (stop.state().stopped?.cancelInFlight || stop.pendingCancellations().length > 0) registry.track(stop.recover());
}
/** One sweep tick of the shared cancellation ledger (overlap on): cancels this runtime's enrolled attempts, settles ended ones. */
export async function reconcileStudioStopCancellations(controller: StudioDeploymentStop): Promise<number> {
  return await reconcilers.get(controller)?.run() ?? 0;
}
/**
 * Stops new reconciliation passes and expires the active result. Resolves after issued passes and cancellations settle,
 * including work from expired passes and startup replay. The server can bound its wait without discarding obligations.
 */
export function closeStudioStopReconciler(controller: StudioDeploymentStop): Promise<void> {
  return reconcilers.get(controller)?.close() ?? Promise.resolve();
}
export async function cancelStoppedStudioRuns(controller: StudioDeploymentStop, by: string, replay = false): Promise<StudioStopCancellations> {
  return cancellations.get(controller)?.(by, replay) ?? { cancelled: 0, incomplete: 0 };
}
async function bounded<T>(work: Promise<T>, expired: () => void = () => undefined): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<undefined>((resolve) => {
      timer = setTimeout(() => { expired(); resolve(undefined); }, 5_000);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
async function cancelRuns(state: StudioServerState, cancelOne: (id: string) => Promise<boolean>, ids: readonly string[]): Promise<StudioStopCancellations> {
  // Read the index first: from the controller snapshot to the onTouch listeners below nothing may yield.
  const listed = await listedRuns(state.devStore.runStore.index);
  const registry = state.reads.registry, scheduler = existingStudioScheduler(state), known = new Set(registry.runControllers.values());
  const pending = state.controls.deploymentStop.state().stopped?.cancelInFlight
    ? [...registry.controllers].filter((controller) => !known.has(controller) && !scheduler?.startingControllers.has(controller)) : [];
  const runs = listed.filter((run) => cancellable.has(run.status));
  const deferred = new Set(runs.filter((run) => pending.length > 0 && run.status === "running" && !registry.runControllers.has(run.id) &&
    [...state.executions.values()].some((ctx) => ctx.server === run.owner?.server)).map((run) => run.id));
  const cancelById = async (id: string) => await cancelOne(id) ? id : false;
  const work = ids.filter((id) => !deferred.has(id)).map((id) => bounded(cancelById(id)));
  for (const controller of pending) {
    let unlisten: () => void = () => undefined;
    const identified = new Promise<string>((resolve) => {
      unlisten = registry.onTouch((id) => { if (registry.runControllers.get(id) === controller) resolve(id); });
    });
    work.push(bounded(identified.then(cancelById), () => controller.abort(new StudioRunCancelled("deployment-stop"))).finally(() => unlisten()));
  }
  const outcomes = await Promise.allSettled(work);
  const failures = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason] : []);
  if (failures.length > 0) throw new AggregateError(failures, "Deployment stopped, but some runs could not be cancelled");
  const cancelled = new Set(outcomes.flatMap((outcome) => outcome.status === "fulfilled" && typeof outcome.value === "string" ? [outcome.value] : []));
  const before = new Map(listed.map((run) => [run.id, run.status]));
  return { cancelled: cancelled.size, affected: [...cancelled].map((runId) => ({ runId, from: before.get(runId) ?? "running", to: "cancelled" })),
    incomplete: Math.max(state.controls.deploymentStop.pendingCancellations().length,
      outcomes.filter((outcome) => outcome.status === "fulfilled" && outcome.value === undefined).length) };
}

/**
 * The stopper of a run the deployment's emergency stop cancelled: a `stop` for `deployment_emergency_stop` by the actor its
 * enrollment names (the one who stopped the deployment). The stop's free-text reason is not carried.
 */
export function studioDeploymentStopper(by: string): StudioRunStopper {
  return { action: "stop", actor: studioRunRecordActor(by), reason: "deployment_emergency_stop" };
}
