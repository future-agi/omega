// A run start on a busy thread: one concern. A thread is busy while one of its runs executes or waits to start.
// The request's `multitaskStrategy` decides: `reject` refuses with 409 `thread_busy`; `enqueue` lets the new
// run wait (runs/schedule.ts) until no run of the thread runs or waits ahead of it; `interrupt` cancels the busy
// runs (kept, every checkpoint with them) and `rollback` cancels and deletes them, before the new run starts.
// Without a strategy the new run runs beside the busy one, as every run start did before strategies existed.

import { StudioProtocolError, type RunRecordControl, type StudioMultitaskStrategy } from "@omega/studio-protocol";
import { runRow } from "./run-row.js";
import type { StudioServerState } from "../routes/route.js";
import { readToolWaitingRunIds } from "../calls/tool-waits.js";
import { cancelStudioRunWith } from "./cancel.js"; import { STUDIO_SYSTEM_STOPPER } from "./run-stopper.js";
import { rollbackOwed } from "./owed-rollback.js";
import { existingStudioScheduler } from "./schedule.js";
import { serverRuntime } from "./server-runtime.js";

const ENDED_ON_ITS_OWN: ReadonlySet<string> = new Set(["succeeded", "failed", "refused", "waiting", "paused", "interrupted"]);

/** The thread's runs that execute, wait to start, or are cancelled with a rollback still owed, in start order. */
export async function busyRunsOf(state: StudioServerState, threadId: string): Promise<string[]> {
  const busy: string[] = [];
  for (const runId of await state.devStore.records.threads.runsOf(threadId)) {
    if (state.reads.registry.active.has(runId) || existingStudioScheduler(state)?.isCancelling(runId) || rollbackOwed(state.reads.registry, runId)) { busy.push(runId); continue; }
    const status = (await runRow(state.devStore.runStore.index, runId))?.status;
    if (status === "running" || status === "queued") busy.push(runId);
  }
  return busy;
}

/** The thread's runs that wait to start (queued, none of them executing yet), in start order. */
export async function waitingRunsOf(state: StudioServerState, threadId: string): Promise<string[]> {
  const waiting: string[] = [];
  for (const runId of await busyRunsOf(state, threadId)) {
    if (!state.reads.registry.active.has(runId) && (await runRow(state.devStore.runStore.index, runId))?.status === "queued") waiting.push(runId);
  }
  return waiting;
}

/**
 * The 409 `thread_busy` a write or a fork on a busy thread is refused with. Its details name the runs (`runIds`) and
 * say how they hold the thread (`busy`): "running" while one of them executes, else "waiting" (each waits to start), so
 * a page can say which in words without showing an id.
 */
export async function threadBusyRefusal(state: StudioServerState, threadId: string, busy: readonly string[]): Promise<StudioProtocolError> {
  const waiting = await waitingRunsOf(state, threadId);
  const kind = busy.every((runId) => waiting.includes(runId)) ? "waiting" : "running";
  return new StudioProtocolError("thread_busy", `Thread ${threadId} has a run executing or waiting to start (${busy.join(", ")})`, 409,
    { threadId, runIds: [...busy], busy: kind });
}

/** What the new run does after the strategy ran: wait for the thread (`enqueue`), or start as usual. */
export interface StudioMultitaskOutcome {
  readonly afterThread: boolean;
  /** Runs the strategy cancelled (interrupt) or rolled back. */
  readonly cancelled: readonly string[];
}

/**
 * `besideToolWaits`: an enqueued run does not wait for runs that only wait for a person's decision on a tool call, as it does
 * not wait for one stopped at an approval step. For a chat channel's runs: the chat would hear nothing until the decision.
 */
export async function applyMultitaskStrategy(
  state: StudioServerState, threadId: string, strategy: StudioMultitaskStrategy | undefined, assertRunning?: () => void, besideToolWaits = false
): Promise<StudioMultitaskOutcome> {
  const busy = await busyRunsOf(state, threadId);
  if (busy.length === 0 || strategy === undefined) return { afterThread: false, cancelled: [] };
  if (strategy === "reject") {
    throw new StudioProtocolError("thread_busy", `Thread ${threadId} has a run executing or waiting to start (${busy.join(", ")})`, 409,
      { threadId, runIds: busy, multitaskStrategy: strategy });
  }
  if (strategy === "enqueue") {
    const waiting = besideToolWaits ? await readToolWaitingRunIds(state.controls.interrupts) : undefined;
    return { afterThread: waiting === undefined || !busy.every((runId) => waiting.has(runId)), cancelled: [] };
  }
  const action = strategy === "rollback" ? "rollback" : "interrupt";
  const cancelled: string[] = [];
  const scheduler = existingStudioScheduler(state);
  const release = scheduler?.holdThreadDispatch(threadId);
  try {
  for (const runId of busy) {
    // Explicit cancel routes do not take thread admission; let their rollback settle before rereading.
    while (scheduler?.isCancelling(runId)) await scheduler.waitForCancellation(runId);
    if (await runRow(state.devStore.runStore.index, runId) === undefined) continue;
    assertRunning?.();
    try {
      await (assertRunning === undefined ? cancelStudioRunWith(state, runId, action) : cancelStudioRunWith(state, runId, action, assertRunning));
      if (action === "interrupt") {
        state.devStore.policies.markInterrupted(runId); state.devStore.policies.markStopped(runId, studioInterruptStopper());
        // On a run store URL the mark is a row of the run store too, so the run's other servers report why it was cancelled.
        if (state.devStore.runStoreExternal) { await state.devStore.records.policies?.markInterrupted(runId, serverRuntime(state)); await state.devStore.records.policies?.markStopped(runId, studioInterruptStopper(), serverRuntime(state)); }
      }
      cancelled.push(runId);
    } catch (error) {
      // A busy run that ended on its own meanwhile no longer holds the thread; anything else stops the start.
      const status = error instanceof StudioProtocolError && error.code === "run_not_cancellable" ? error.details?.status : undefined;
      if (typeof status !== "string" || !ENDED_ON_ITS_OWN.has(status)) throw error;
    }
  }
  return { afterThread: false, cancelled };
  } finally { release?.(); }
}

/** Studio as the stopper of a run a multitask interrupt cancelled, with the cancellation word its policy records. */
function studioInterruptStopper(): RunRecordControl {
  return { action: "cancel", actor: STUDIO_SYSTEM_STOPPER, reason: "interrupted", at: new Date().toISOString() };
}
