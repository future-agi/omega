// The run store seam (A7 slice a0): the run index, the run event log and run claims behind an interface whose methods
// are async, so a store on a network database (Postgres, slice a1) can sit behind it. Today's only implementation is
// SQLite (runs/sqlite-run-store.ts): the same classes, SQL, fences, errors and order of writes as before, each method
// run at once and its result handed back as a promise.
//
// What stays synchronous, and why:
// - `revisionOwnership`: the SQLite store's managed-revision gates run their callbacks inside one SQLite write. An async
//   store gives its own gates as `revisionGates` instead (the Postgres store: one transaction per gate).
// - The attempt recorder (runs/checkpoint-persistence.ts) writes through the SQLite core (`sqliteRunCore`), at once:
//   every event must be stored, and an ownership loss thrown into the runner, before it is fanned out. Core's runner
//   awaits its event hook before the next step (workflow-event-hook-await.test.ts), and the attempt's
//   `onEvent` (run-execution.ts) accepts a recorder that answers with a promise, so what remains for a recorder on this
//   interface is an async StudioDevStore seam. Tool-progress events (`onToolNodeProgress`) are the one
//   runner hook that is not awaited: it returns nothing, and Studio records them best-effort.
// - Callbacks a method takes (`discardBreakpoints`'s takeLive, `completeUnsaved`'s alongside) run inside the store's
//   one write, so they are synchronous too.

import type { JsonObject, WorkflowBreakpoints } from "@omega/core";
import type { StudioRunStatus } from "@omega/studio-protocol";
import type { RevisionOwnership, RuntimeIdentity } from "../store/revision-ownership.js";
import type { QueuedRevisionRequest, ThreadAdmissionInput, ThreadAdmissionReservation } from "../store/revision-work.js";
import type { StudioLoggedEvent } from "./event-log.js";
import type { StudioRuntimeLeases } from "./runtime-leases.js";
import type { StudioRunNoticeInsert } from "./run-store-records.js";
import type { AdmittedRunRecord, QueuedRevisionWork } from "./postgres-run-revision.js";
import type {
  StudioRunAttachment, StudioRunClaimOptions, StudioRunIndexEntry, StudioRunIndexHead, StudioRunOwned, StudioRunOwner, StudioRunProgress, StudioRunStart
} from "./run-index.js";

/** Accepted work an adoption took over: the run and its replayable request. */
export interface AdoptedRevisionWork { readonly runId: string; readonly request: QueuedRevisionRequest }

/**
 * A managed owner's run writes, each run on one revision gate's transaction: the gate's ownership check and every write
 * here commit together or not at all.
 */
export interface StudioGatedRunWrites {
  /** `owner` undefined: a run no attempt owns yet (a stored paused record indexed by Continue). */
  start(start: StudioRunStart, owner: StudioRunOwner | undefined): Promise<void>;
  attach(id: string, owner: StudioRunOwner, attachment: StudioRunAttachment): Promise<void>;
  checkpoint(id: string, owner: StudioRunOwner, progress: StudioRunProgress): Promise<void>;
  /** The attempt's final state, and its run notice queued in the same transaction when the store queues notices. */
  settle(id: string, owner: StudioRunOwner, status: StudioRunStatus, progress: StudioRunProgress): Promise<void>;
  append(runId: string, ownerAttempt: string, event: JsonObject, approvalDispatch?: string): Promise<number>;
  completeUnsaved(runId: string, events: readonly StudioLoggedEvent[]): Promise<void>;
  /** The run's row as this transaction reads it. */
  get(id: string): Promise<StudioRunIndexEntry | undefined>;
  /** The Continue claim: true when this owner took the run. */
  claim(id: string, owner: StudioRunOwner, options: StudioRunClaimOptions): Promise<boolean>;
  /** `dropCoreClaim`: also forgets the core claim id the attempt recorded (it took that claim and has given it back). */
  release(id: string, owner: StudioRunOwner, status: StudioRunStatus, interruptedAt?: string, dropCoreClaim?: boolean): Promise<void>;
  catchUp(runId: string, recorded: readonly JsonObject[]): Promise<number>;
}

/**
 * The managed-revision gates of an async store (the Postgres store's, runs/postgres-revision-ownership.ts): each is ONE
 * transaction under the deployment's revision lock with the lease fence, and hands its callback the writes bound to that
 * transaction. A gate entered from inside another gate is refused. "Revision ownership lost" when the check fails.
 */
export interface StudioRevisionGates {
  /** A new run with no durable id: the runtime must be its deployment's current admission. */
  withCurrentAdmission<T>(runtime: RuntimeIdentity, write: (writes: StudioGatedRunWrites) => Promise<T>): Promise<T>;
  /** A run this attempt owns: the run's row must name the owner's attempt and runtime. */
  withAttempt<T>(runId: string, owner: StudioRunOwner, write: (writes: StudioGatedRunWrites) => Promise<T>): Promise<T>;
  /** A queued run this boot accepted: `policyJson` is the run's stored policy, whose `queuedBy` names that boot. */
  withQueuedRun<T>(runId: string, runtime: RuntimeIdentity, policyJson: string | undefined, write: (writes: StudioGatedRunWrites) => Promise<T>): Promise<T>;
}

/** The run index and run claims: one row per durable run, its owner, and its last durable checkpoint. */
export interface StudioRunIndexStore {
  /** Managed-revision gates over the index's own SQLite file (synchronous: see the header). */
  readonly revisionOwnership: RevisionOwnership;
  /** An async store's managed-revision gates (the Postgres store); absent on the SQLite store, whose gates are `revisionOwnership`. */
  readonly revisionGates?: StudioRevisionGates;
  /**
   * The runtime lease seam, present when the store has lease liveness on (A7 slice a1: the SQLite flag, or the Postgres
   * store). Recovery then asks it whether a legacy owner's incarnation is alive (runs/interrupted-recovery.ts).
   */
  readonly leases?: StudioRuntimeLeases;
  get(id: string): Promise<StudioRunIndexEntry | undefined>;
  /** Every indexed run, newest first. */
  list(): Promise<StudioRunIndexEntry[]>;
  /** Equal strings mean no run started, moved, settled or went away in between. */
  changeSignature(): Promise<string>;
  /** Every indexed run's execution attempts so far, by id. */
  attempts(): Promise<Map<string, number>>;
  /** Every indexed run (or the ones named), without steps and checkpoints: what a list of runs reads, whatever the length of a run. Newest first (named ones: any order). */
  heads(ids?: readonly string[]): Promise<StudioRunIndexHead[]>;
  /** Runs some process says it is executing right now. */
  running(): Promise<StudioRunOwned[]>;
  /** Records that `owner` executes the run from now on (a new run, or a resume under a core claim). */
  start(start: StudioRunStart, owner: StudioRunOwner | undefined): Promise<void>;
  /** Publishes only a new request's projection at its first event; fenced on the owner. */
  publishRequestMetadata(id: string, owner: StudioRunOwner, requestMetadata: JsonObject | undefined): Promise<void>;
  /** A run that waits to start: no owner, no attempt yet. */
  queue(run: Pick<StudioRunStart, "id" | "workflowId" | "createdAt" | "workflow" | "input" | "breakpoints">): Promise<void>;
  /** A queued run that could not start: failed; false otherwise. */
  failQueued(id: string, at: string): Promise<boolean>;
  /** The atomic Continue claim: of two concurrent callers on one store, exactly one gets true. */
  claim(id: string, owner: StudioRunOwner, options: StudioRunClaimOptions): Promise<boolean>;
  /** Gives back a claim that never executed. Rejects with StudioRunOwnershipLost when another attempt owns the run. */
  release(id: string, owner: StudioRunOwner, status: StudioRunStatus, interruptedAt?: string, dropCoreClaim?: boolean): Promise<void>;
  /** Fenced on the owner (StudioRunOwnershipLost). */
  attach(id: string, owner: StudioRunOwner, attachment: StudioRunAttachment): Promise<void>;
  /** Fenced on the owner (StudioRunOwnershipLost). */
  checkpoint(id: string, owner: StudioRunOwner, progress: StudioRunProgress): Promise<void>;
  /**
   * Fenced on the owner (StudioRunOwnershipLost). `notice`, when given, is queued in the same write (it must be for the
   * run's current attempt): both commit, or neither does. Also for cancelUnowned, when it cancels the run.
   */
  settle(id: string, owner: StudioRunOwner, status: StudioRunStatus, progress: StudioRunProgress, notice?: StudioRunNoticeInsert): Promise<void>;
  cancelUnowned(id: string, from: readonly StudioRunStatus[], at: string, notice?: StudioRunNoticeInsert): Promise<boolean>;
  /** Ends a waiting run a decision's state update superseded, queuing no notice; false when it moved on meanwhile. */
  supersede(id: string, at: string): Promise<boolean>;
  cancelOwned(id: string, ownerAttempt: string, at: string): Promise<boolean>;
  interrupt(id: string, ownerAttempt: string | undefined, at: string): Promise<boolean>;
  /** Ends a running attempt whose owner is gone; the status written, or undefined when the run moved on. */
  endGone(id: string, ownerAttempt: string | undefined, at: string): Promise<StudioRunStatus | undefined>;
  endOwnedRevision(id: string, owner: StudioRunOwner, at: string, cancelled: boolean): Promise<StudioRunStatus | undefined>;
  endExpiredRevision(id: string, owner: StudioRunOwner, at: string): Promise<StudioRunStatus | undefined>;
  /**
   * Settles the accepted-work row of a run that ended (revision overlap), and frees its thread reservation. On the Postgres store
   * it runs in the work module's gate, under the deployment's revision lock; throws `Revision ownership lost` without a live lease.
   */
  settleWork(runId: string, runtime: RuntimeIdentity, state: "terminal" | "cancelled"): Promise<boolean>;
  /**
   * Old-code reconstruction: takes over the queued work this code accepted whose owner's lease ended. The SQLite store also writes
   * the runs' `queuedBy` in the same write. The Postgres store moves the work row's owner in its gate and writes no `queuedBy`
   * (it lives in the SQLite policy file): the caller writes it after the commit, as advice.
   */
  adoptRevisionQueue(runtime: RuntimeIdentity, revisionDigest: string, queuedBy: { readonly pid: number; readonly server: string }): Promise<AdoptedRevisionWork[]>;
  // The next methods are the Postgres store's run-coupled ledger writes: each commits its ledger rows with the run rows in one
  // transaction that takes the deployment's revision lock first. On SQLite the same writes are the caller's one IMMEDIATE
  // transaction over the store's file (runs/schedule.ts, threads/thread-admission.ts, threads/run-start.ts), so the SQLite
  // store has no method for them.
  /** The queue row of a managed run and its accepted work (given a digest), under the runtime's current admission. */
  queueRevision?(run: Pick<StudioRunStart, "id" | "workflowId" | "createdAt" | "workflow" | "input" | "breakpoints">, runtime: RuntimeIdentity, work?: QueuedRevisionWork): Promise<void>;
  /** A managed queued run's end, its notice and the end of its accepted work; false when it is no longer queued. */
  endQueuedRevision?(runId: string, runtime: RuntimeIdentity, status: "failed" | "cancelled", at: string): Promise<boolean>;
  /** A managed queued run whose owner's lease ended and that has no accepted work left to adopt: revoked lease, cancelled run and notice in one transaction. */
  cancelExpiredQueue?(runId: string, runtime: RuntimeIdentity, at: string): Promise<boolean>;
  /** Whether the run still has accepted work waiting to start that some code can adopt (work recorded with no code digest has none). */
  hasQueuedWork?(runId: string): Promise<boolean>;
  reserveThreadAdmission?(given: ThreadAdmissionInput): Promise<ThreadAdmissionReservation>;
  bindThreadAdmission?(deploymentId: string, threadId: string, attemptId: string, runId: string): Promise<boolean>;
  releaseThreadAdmission?(deploymentId: string, threadId: string, attemptId: string): Promise<boolean>;
  /** A managed run start's thread link, reservation rename and ticket acceptance in one transaction. */
  recordAdmittedRun?(given: AdmittedRunRecord): Promise<boolean>;
  /** `takeLive` runs inside the store's one write. */
  discardBreakpoints(id: string, owner: StudioRunOwner, takeLive: () => WorkflowBreakpoints | undefined): Promise<string[]>;
}

/** The durable per-run event log: contiguous seqs from 1, appended only by the attempt that owns the run. */
export interface StudioRunEventStore {
  /** The owner-fenced event's seq. `approvalDispatch` is the execution id whose pending approvals are consumed in this write. */
  append(runId: string, ownerAttempt: string, event: JsonObject, approvalDispatch?: string): Promise<number>;
  /** `alongside` runs inside the same write. */
  completeUnsaved(runId: string, events: readonly StudioLoggedEvent[], alongside: () => void): Promise<void>;
  /** The run's events after `afterSeq` (only those of `kinds`, when given: the others are not read), in seq order. */
  list(runId: string, afterSeq?: number, kinds?: readonly string[]): Promise<StudioLoggedEvent[]>;
  /** The indexed workflow containing a recorded agent run, when the evidence identifies exactly one. */
  workflowRunOfAgent?(agentRunId: string): Promise<string | undefined>;
  count(runId: string): Promise<number>;
  /** Brings the log up to a stored record's events; returns the run's event count. */
  catchUp(runId: string, recorded: readonly JsonObject[]): Promise<number>;
}

/** The run index, its claims and the run event log of one store. */
export interface StudioRunStore {
  readonly index: StudioRunIndexStore;
  readonly events: StudioRunEventStore;
}
