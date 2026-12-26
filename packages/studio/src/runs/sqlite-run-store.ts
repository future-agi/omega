// The SQLite run store behind the async seam (runs/run-store.ts): today's StudioRunIndex and StudioEventLog, unchanged.
// Each method calls the SQLite class at once, so its statement runs at the same point, under the same fences and in the
// same order as before; only its result (or its error, such as StudioRunOwnershipLost) arrives as a promise.

import type { JsonObject, WorkflowBreakpoints } from "@omega/core";
import type { StudioRunStatus } from "@omega/studio-protocol";
import type { RevisionOwnership, RuntimeIdentity } from "../store/revision-ownership.js";
import { StudioEventLog, type StudioLoggedEvent } from "./event-log.js";
import { leavesBulkOut, listWithoutBulk } from "./event-read.js";
import {
  StudioRunIndex, type StudioRunAttachment, type StudioRunClaimOptions, type StudioRunIndexEntry, type StudioRunOwner,
  type StudioRunProgress, type StudioRunStart
} from "./run-index.js";
import { listOf, readOf, readRun, readRuns } from "./run-row.js";
import type { AdoptedRevisionWork, StudioRunEventStore, StudioRunIndexStore, StudioRunStore } from "./run-store.js";
import type { StudioRuntimeLeases } from "./runtime-leases.js";
import type { StudioRunNoticeInsert } from "./run-store-records.js";

/** Runs `body` now; its value or its throw is handed back as a promise. */
function now<T>(body: () => T): Promise<T> {
  try {
    return Promise.resolve(body());
  } catch (error) {
    return Promise.reject(error);
  }
}

export class SqliteStudioRunIndexStore implements StudioRunIndexStore {
  /** Present only with lease liveness on (StudioDevStore.open({ runtimeLeaseLiveness: true })). */
  readonly leases?: StudioRuntimeLeases;

  constructor(readonly sqlite: StudioRunIndex, leases?: StudioRuntimeLeases) {
    if (leases !== undefined) this.leases = leases;
  }

  get revisionOwnership(): RevisionOwnership { return this.sqlite.revisionOwnership; }
  get(id: string): Promise<StudioRunIndexEntry | undefined> { const read = readOf(arguments); return now(() => readRun(this.sqlite, id, read)); }
  list(): Promise<StudioRunIndexEntry[]> { const read = listOf(arguments); return now(() => readRuns(this.sqlite, "list", read)); }
  changeSignature(): Promise<string> { return now(() => this.sqlite.changeSignature()); }
  attempts(): Promise<Map<string, number>> { return now(() => this.sqlite.attempts()); }
  running(): Promise<StudioRunIndexEntry[]> { const read = listOf(arguments); return now(() => readRuns(this.sqlite, "running", read)); }
  start(start: StudioRunStart, owner: StudioRunOwner | undefined): Promise<void> { return now(() => this.sqlite.start(start, owner)); }
  publishRequestMetadata(id: string, owner: StudioRunOwner, requestMetadata: JsonObject | undefined): Promise<void> {
    return now(() => this.sqlite.publishRequestMetadata(id, owner, requestMetadata));
  }
  queue(run: Pick<StudioRunStart, "id" | "workflowId" | "createdAt" | "workflow" | "input" | "breakpoints">): Promise<void> {
    return now(() => this.sqlite.queue(run));
  }
  failQueued(id: string, at: string): Promise<boolean> { return now(() => this.sqlite.failQueued(id, at)); }
  claim(id: string, owner: StudioRunOwner, options: StudioRunClaimOptions): Promise<boolean> { return now(() => this.sqlite.claim(id, owner, options)); }
  release(id: string, owner: StudioRunOwner, status: StudioRunStatus, interruptedAt?: string, dropCoreClaim?: boolean): Promise<void> {
    return now(() => this.sqlite.release(id, owner, status, interruptedAt, dropCoreClaim));
  }
  attach(id: string, owner: StudioRunOwner, attachment: StudioRunAttachment): Promise<void> { return now(() => this.sqlite.attach(id, owner, attachment)); }
  checkpoint(id: string, owner: StudioRunOwner, progress: StudioRunProgress): Promise<void> { return now(() => this.sqlite.checkpoint(id, owner, progress)); }
  settle(id: string, owner: StudioRunOwner, status: StudioRunStatus, progress: StudioRunProgress, notice?: StudioRunNoticeInsert): Promise<void> {
    return now(() => this.sqlite.settle(id, owner, status, progress, notice));
  }
  cancelUnowned(id: string, from: readonly StudioRunStatus[], at: string, notice?: StudioRunNoticeInsert): Promise<boolean> {
    return now(() => this.sqlite.cancelUnowned(id, from, at, notice));
  }
  supersede(id: string, at: string): Promise<boolean> { return now(() => this.sqlite.supersede(id, at)); }
  cancelOwned(id: string, ownerAttempt: string, at: string): Promise<boolean> { return now(() => this.sqlite.cancelOwned(id, ownerAttempt, at)); }
  interrupt(id: string, ownerAttempt: string | undefined, at: string): Promise<boolean> { return now(() => this.sqlite.interrupt(id, ownerAttempt, at)); }
  endGone(id: string, ownerAttempt: string | undefined, at: string): Promise<StudioRunStatus | undefined> {
    return now(() => this.sqlite.endGone(id, ownerAttempt, at));
  }
  endOwnedRevision(id: string, owner: StudioRunOwner, at: string, cancelled: boolean): Promise<StudioRunStatus | undefined> {
    return now(() => this.sqlite.endOwnedRevision(id, owner, at, cancelled));
  }
  endExpiredRevision(id: string, owner: StudioRunOwner, at: string): Promise<StudioRunStatus | undefined> {
    return now(() => this.sqlite.endExpiredRevision(id, owner, at));
  }
  settleWork(runId: string, runtime: RuntimeIdentity, state: "terminal" | "cancelled"): Promise<boolean> { return now(() => this.sqlite.settleWork(runId, runtime, state)); }
  adoptRevisionQueue(runtime: RuntimeIdentity, revisionDigest: string, queuedBy: { readonly pid: number; readonly server: string }): Promise<AdoptedRevisionWork[]> {
    return now(() => this.sqlite.adoptRevisionQueue(runtime, revisionDigest, queuedBy));
  }
  discardBreakpoints(id: string, owner: StudioRunOwner, takeLive: () => WorkflowBreakpoints | undefined): Promise<string[]> {
    return now(() => this.sqlite.discardBreakpoints(id, owner, takeLive));
  }
}

export class SqliteStudioRunEventStore implements StudioRunEventStore {
  constructor(readonly sqlite: StudioEventLog) {}

  append(runId: string, ownerAttempt: string, event: JsonObject, approvalDispatch?: string): Promise<number> {
    return now(() => this.sqlite.append(runId, ownerAttempt, event, approvalDispatch));
  }
  completeUnsaved(runId: string, events: readonly StudioLoggedEvent[], alongside: () => void): Promise<void> {
    return now(() => this.sqlite.completeUnsaved(runId, events, alongside));
  }
  list(runId: string, afterSeq?: number): Promise<StudioLoggedEvent[]> {
    const withoutBulk = leavesBulkOut(arguments);
    return now(() => withoutBulk ? listWithoutBulk(this.sqlite, runId) : this.sqlite.list(runId, afterSeq));
  }
  workflowRunOfAgent(agentRunId: string): Promise<string | undefined> { return now(() => this.sqlite.workflowRunOfAgent(agentRunId)); }
  count(runId: string): Promise<number> { return now(() => this.sqlite.count(runId)); }
  catchUp(runId: string, recorded: readonly JsonObject[]): Promise<number> { return now(() => this.sqlite.catchUp(runId, recorded)); }
}

export class SqliteStudioRunStore implements StudioRunStore {
  readonly index: SqliteStudioRunIndexStore;
  readonly events: SqliteStudioRunEventStore;

  constructor(index: StudioRunIndex, events: StudioEventLog, options: { readonly leases?: StudioRuntimeLeases } = {}) {
    this.index = new SqliteStudioRunIndexStore(index, options.leases);
    this.events = new SqliteStudioRunEventStore(events);
  }
}

/** Whether {@link sqliteRunCore} has a SQLite core to answer with: both halves are the SQLite store's. */
export function hasSqliteRunCore(index: StudioRunIndexStore | StudioRunIndex, events: StudioRunEventStore | StudioEventLog): boolean {
  return (index instanceof StudioRunIndex || index instanceof SqliteStudioRunIndexStore)
    && (events instanceof StudioEventLog || events instanceof SqliteStudioRunEventStore);
}

/**
 * The synchronous SQLite core under a run index or event store, for reads and writes inside one SQLite transaction and for
 * the SQLite attempt recorder (runs/run-store.ts). Accepts the SQLite classes too. Throws for any other store: a store without
 * one records attempts through its own promises, which core's runner awaits (runs/async-checkpoint-persistence.ts).
 */
export function sqliteRunCore(index: StudioRunIndexStore | StudioRunIndex, events: StudioRunEventStore | StudioEventLog): {
  readonly index: StudioRunIndex; readonly events: StudioEventLog;
} {
  const sqliteIndex = index instanceof StudioRunIndex ? index : index instanceof SqliteStudioRunIndexStore ? index.sqlite : undefined;
  const sqliteEvents = events instanceof StudioEventLog ? events : events instanceof SqliteStudioRunEventStore ? events.sqlite : undefined;
  if (sqliteIndex === undefined || sqliteEvents === undefined) {
    throw new Error("This run store has no SQLite core: Studio's attempt recorder writes synchronously and runs only on a SQLite store this release.");
  }
  return { index: sqliteIndex, events: sqliteEvents };
}
