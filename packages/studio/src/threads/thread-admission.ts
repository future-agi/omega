// One run start at a time per thread: one concern. A thread's multitask strategy reads which of its runs are
// busy, then the new run starts; the new run becomes visible as busy only at its first event (or when it is
// queued), after an await on the worker. Two starts on one thread in that gap would both read the thread idle:
// two `reject` starts would both run, an `enqueue` start would run beside the run it should wait for. So a start
// holds its thread's admission from the busy check until the new run is linked to the thread (queued, or at its
// first event), or until the start fails; the next start on that thread waits for it. Runs on other threads and
// stateless runs never wait here, and nothing waits for a run to finish.

import { BridgeThreadConflict, BridgeThreadStore, bridgeDataRoot } from "@omega/studio-adapter-bridge";
import { StudioProtocolError } from "@omega/studio-protocol";
import { randomUUID } from "node:crypto";
import type { StudioDevStore } from "../store/dev-store.js";
import { bindThreadAdmission, releaseThreadAdmission, reserveThreadAdmission, revisionOverlapEnabled } from "../store/revision-work.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import type { StudioRunIndexStore } from "../runs/run-store.js";

/** Call under thread admission, before queueing, cancellation or any continuation claim. */
export function assertBridgeThreadActive(projectRoot: string, entryId: string, threadId: string): void {
  try { new BridgeThreadStore(bridgeDataRoot(projectRoot, process.env), entryId).assertActive(threadId); }
  catch (error) {
    if (error instanceof BridgeThreadConflict) {
      throw new StudioProtocolError("thread_busy", "Bridge thread deletion is pending; retry DELETE before running or continuing it", 409, { threadId });
    }
    throw error;
  }
}

const admissions = new WeakMap<StudioDevStore, Map<string, Promise<void>>>();
const waiting = new WeakMap<StudioDevStore, Map<string, number>>();

/**
 * Waits until no other start holds the thread, then holds it. The returned release may be called more than once.
 * With revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off) and a runtime identity the hold is also durable, in the store's SQLite file, so a
 * start in another process cannot admit the same thread: it is refused with `thread_busy`, not queued. Otherwise it is
 * the process-local hold alone.
 */
export type ThreadRelease = (() => void) & {
  /** Names the durable row after the run this start created (a no-op for a process-local hold); the release then frees that row. On a run store URL it is a no-op too: see `held`. */
  bind(runId: string): void;
  /**
   * On a run store URL, the durable reservation this start holds, for the run start's own transaction to rename to its run
   * (PostgresRunRevision.recordAdmittedRun) with the lock held; `bound` then records that it did. Undefined for any other hold.
   */
  held(): { readonly threadId: string; readonly attemptId: string } | undefined;
  /** The run start's transaction renamed the reservation to `runId`: the release frees that row. */
  bound(runId: string): void;
};
export async function admitOnThread(store: StudioDevStore, threadId: string, runtime?: RuntimeIdentity): Promise<ThreadRelease> {
  let held = admissions.get(store);
  if (held === undefined) { held = new Map(); admissions.set(store, held); }
  const ahead = held.get(threadId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const tail = ahead.then(() => mine);
  held.set(threadId, tail);
  let queued = waiting.get(store);
  if (queued === undefined) { queued = new Map(); waiting.set(store, queued); }
  queued.set(threadId, (queued.get(threadId) ?? 0) + 1);
  try { await ahead; }
  finally {
    const left = (queued.get(threadId) ?? 1) - 1;
    if (left === 0) queued.delete(threadId); else queued.set(threadId, left);
  }
  let released = false;
  let attemptId: string = randomUUID();
  const durable = runtime !== undefined && revisionOverlapEnabled();
  // A run store URL: the reservation is a Postgres row, written through the run store under the deployment's revision lock.
  const index = store.runStoreExternal ? store.runStore.index : undefined;
  const forget = () => { release(); if (held!.get(threadId) === tail) held!.delete(threadId); };
  if (durable) {
    try {
      const given = { deploymentId: runtime.deploymentId, threadId, runId: attemptId, attemptId, runtime };
      const reserved = index === undefined ? reserveThreadAdmission(store.sqlite, given) : await externalAdmission(index).reserveThreadAdmission(given);
      if (!reserved.reserved) throw new StudioProtocolError("thread_busy", "Another server process is starting a run on this thread; retry shortly", 409, { threadId });
    } catch (error) { forget(); throw error; }
  }
  const release_ = () => {
    if (released) return;
    released = true;
    // The queue always moves on, even when the durable release fails; the failure is reported, value-free, never swallowed.
    const warn = () => process.emitWarning("A durable thread admission release failed; the reservation stays until its holder is proven dead", { code: "OMEGA_THREAD_ADMISSION_RELEASE" });
    if (durable && index !== undefined) {
      // The next start on the thread waits for the row to be freed, so it never meets its own process's stale hold.
      void externalAdmission(index).releaseThreadAdmission(runtime.deploymentId, threadId, attemptId).catch(warn).finally(forget);
      return;
    }
    try { if (durable) releaseThreadAdmission(store.sqlite, runtime.deploymentId, threadId, attemptId); }
    catch { warn(); }
    finally { forget(); } // The last start on the thread leaves no entry behind.
  };
  return Object.assign(release_, {
    bind: (runId: string) => {
      if (durable && index === undefined && !released && bindThreadAdmission(store.sqlite, runtime.deploymentId, threadId, attemptId, runId)) attemptId = runId;
    },
    held: () => durable && index !== undefined && !released ? { threadId, attemptId } : undefined,
    bound: (runId: string) => { if (durable && index !== undefined && !released) attemptId = runId; }
  });
}

/** The run store's thread admission writes (the Postgres store's; the SQLite store has none: its writes are the caller's own). */
function externalAdmission(index: StudioRunIndexStore): Required<Pick<StudioRunIndexStore, "reserveThreadAdmission" | "releaseThreadAdmission">> {
  if (index.reserveThreadAdmission === undefined || index.releaseThreadAdmission === undefined) throw new Error("Durable thread admission is not available on this run store");
  return { reserveThreadAdmission: index.reserveThreadAdmission.bind(index), releaseThreadAdmission: index.releaseThreadAdmission.bind(index) };
}

/** How many threads have a start holding or waiting for their admission (tests). */
export function threadsBeingAdmitted(store: StudioDevStore): number {
  return admissions.get(store)?.size ?? 0;
}

/** How many starts are waiting for (not holding) one thread's admission (tests). */
export function startsWaitingOn(store: StudioDevStore, threadId: string): number {
  return waiting.get(store)?.get(threadId) ?? 0;
}
