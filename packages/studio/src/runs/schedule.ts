// Runs that wait to start: one concern. A run waits, `queued`, while its delay (`afterSeconds`) has not passed,
// while its thread is busy when it was enqueued there (`multitaskStrategy: enqueue`: it starts once no other run
// of the thread runs or waits ahead of it), while the server already executes `--max-concurrent-runs` runs, or, under
// `omega dev`, while a saved change is not loaded yet: it starts on the new code.
// A queued run is real from the moment it is accepted: it has its id, its index row, its thread link and its
// policy, so it is listed, streamed (from its first event once it starts), joined and cancelled like any run.
// Its first event takes the row over with that same id. A server that stops leaves its queued runs to the next
// start, or to a running server's periodic sweep, which adopts them: it takes the queue over and starts them, as a
// platform's persistent queue does. Only a run that cannot start again (an experiment row, or an entry that no
// longer loads) ends cancelled, and with `queuedRunsOnRestart: "cancel"` every one does.

import { linkKeptPauseThread } from "../threads/kept-pause-thread.js";
import type { JsonObject } from "@omega/core";
import { StudioProtocolError, STUDIO_EXPERIMENT_METADATA_KEY, type StudioDurability, type StudioRunRequest } from "@omega/studio-protocol";
import { ambientBridgeConfigurable, withBridgeConfigurable, withoutBridgeConfigurable } from "@omega/studio-adapter-bridge/ambient-configurable";
import { readThreadStateSeed } from "../threads/thread-state-seed.js";
import type { StudioExecution, StudioExecutionContext, StudioExecutionHooks, StudioExecutionRequest } from "../run-execution.js";
import type { StudioServerState } from "../routes/route.js";
import type { StudioDevStore } from "../store/dev-store.js";
import type { StudioStoredRunPolicy } from "./durability.js";
import { restoreStudioAskHandleBinding, studioAskPrincipalOfPolicy } from "./ask-handle-scope.js";
import { keepReplicaIncarnation } from "./replica-lease.js";
import { entryExecution } from "./entry-execution.js";
import type { StudioRunRegistry } from "../active-runs.js";
import { studioRunOwnerAliveSync } from "./interrupted-recovery.js";
import { rollbackOwed } from "./owed-rollback.js";
import { isStudioDeploymentStopped } from "../deployment-stop-effects.js";
import { copyRuntimeIdentity, type RuntimeIdentity } from "../store/revision-ownership.js";
import { changes, sqliteTransaction } from "../store/sqlite.js";
import { endQueuedRevisionWork, recordQueuedRevisionWork, revisionOverlapEnabled, UNRECORDED_REVISION_DIGEST } from "../store/revision-work.js";
import { studioRunOwnerAlive, studioRunOwnerLease } from "./interrupted-recovery.js";
import type { RunRecordControl, StudioRunStatus } from "@omega/studio-protocol";

const PUMP_MS = 100;

/** One run waiting to start. */
export interface StudioQueuedRun {
  readonly runId: string;
  readonly threadId: string | null;
  readonly createdAt: string;
  readonly execution: StudioExecutionContext;
  /** The run request it starts with (its thread id as its session, as a direct start would have). */
  readonly request: StudioRunRequest;
  readonly durability?: StudioDurability;
  /** Epoch ms before which it does not start. */
  readonly startAfter?: number;
  /** Enqueued on a busy thread: it starts once no other run of the thread runs or waits ahead of it. */
  readonly afterThread: boolean;
  /**
   * The request's langgraph.json `http.configurable_headers` values, captured at enqueue and handed back only to this run's
   * own start. In memory only: never written to the run's row, record, events, receipts or logs.
   */
  readonly configurable?: JsonObject;
}

const enqueueAdmission = Symbol("enqueue admission");
type WaitingStudioRun = StudioQueuedRun & { readonly [enqueueAdmission]?: <T>(fn: () => T) => T };

/** Starts an execution (run-execution.ts's startStudioExecution, passed in so this module needs none of it). */
export type StudioExecutionStarter = (ctx: StudioExecutionContext, what: StudioExecutionRequest, hooks: StudioExecutionHooks) => StudioExecution;

/** A queued run's stored policy as the JSON the revision gates read its `queuedBy` from; undefined when it has none. */
function storedPolicyJson(policy: StudioStoredRunPolicy | undefined): string | undefined {
  return policy === undefined ? undefined : JSON.stringify(policy);
}

/** The run index row of a queued run (the same input the SQLite and Postgres run index store). */
function queuedRow(run: StudioQueuedRun) {
  const input = run.request;
  return {
    id: run.runId, workflowId: run.execution.fixture.workflow.id, createdAt: run.createdAt, workflow: run.execution.fixture.workflow,
    input: {
      input: input.input, ...(Object.hasOwn(input, "sessionId") && input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(Object.hasOwn(input, "userId") && input.userId !== undefined ? { userId: input.userId } : {}),
      ...(Object.hasOwn(input, "workspaceId") && input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.metadata === undefined ? {} : { metadata: input.metadata })
    },
    ...(input.breakpoints === undefined ? {} : { breakpoints: { ...input.breakpoints } })
  };
}

const limits = new WeakMap<StudioRunRegistry, number | undefined>();
const digests = new WeakMap<StudioRunRegistry, string>();
const schedulers = new WeakMap<StudioRunRegistry, StudioRunScheduler>();

/** `--max-concurrent-runs`: how many runs this server executes at once (undefined: no limit). */
export function configureStudioScheduler(registry: StudioRunRegistry, maxConcurrentRuns: number | undefined, revisionDigest?: string): void {
  limits.set(registry, maxConcurrentRuns);
  if (revisionDigest !== undefined) digests.set(registry, revisionDigest); // the code an accepted queued run is recorded under.
}

/** This server's scheduler, made on first use. */
export function studioScheduler(state: StudioServerState, start: StudioExecutionStarter): StudioRunScheduler {
  const registry = state.reads.registry;
  let scheduler = schedulers.get(registry);
  if (scheduler === undefined) {
    scheduler = new StudioRunScheduler(state, start, limits.get(registry));
    schedulers.set(registry, scheduler);
  }
  return scheduler;
}

/** This server's scheduler if it has one (nothing was ever queued here otherwise). */
export function existingStudioScheduler(state: StudioServerState): StudioRunScheduler | undefined {
  return schedulers.get(state.reads.registry);
}

export class StudioRunScheduler {
  private readonly waiting = new Map<string, WaitingStudioRun>();
  private readonly starting = new Map<string, Promise<void>>();
  private readonly preparing = new Map<string, WaitingStudioRun>();
  private readonly cancelling = new Map<string, { count: number; settled: Promise<void>; resolve: () => void }>();
  private readonly dispatchHolds = new Map<string, Set<symbol>>();
  /** Pre-first-event controllers already represented by queued IDs in the stop snapshot. */
  readonly startingControllers = new Set<AbortController>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly state: StudioServerState, private readonly start: StudioExecutionStarter, readonly maxConcurrentRuns: number | undefined) {}

  /** A saved change is not loaded yet (`omega dev`): what is accepted now starts on the new code. */
  private changing(): boolean { return this.state.dev?.changing?.() === true; }

  /** Whether a new run must wait: a delay, an enqueue on a busy thread, a change that is not loaded yet, or no free slot. */
  mustWait(options: { readonly afterSeconds?: number; readonly afterThread: boolean }): boolean {
    return (options.afterSeconds ?? 0) > 0 || options.afterThread || this.changing() || this.atCapacity() || this.blockedOnCapacity();
  }

  /** Commit admission, row and caller metadata together; only then attach and pump. */
  enqueue(this: StudioRunScheduler, run: StudioQueuedRun, record: () => void | Promise<void> = () => {}): void | Promise<void> {
    const execution = Object.hasOwn(run, "execution") ? run.execution : undefined;
    if (execution === undefined) throw new Error("Queue execution required");
    const given = Object.hasOwn(execution, "runtime") ? execution.runtime : undefined;
    // A run store URL: the queued row is written through the async run store seam (Postgres), and the caller awaits it.
    if (this.external) return this.enqueueExternal(run, given, record);
    const runtime = given === undefined ? undefined : copyRuntimeIdentity(given);
    const store = this.state.devStore;
    const digest = runtime === undefined || !revisionOverlapEnabled() ? undefined : digests.get(this.state.reads.registry);
    // The digest fence applies only when a digest exists: a deployment with none has no peer to hand over to, so the run is queued as before revision overlap.
    const write = () => {
      record();
      store.index.queue(queuedRow(run));
      if (runtime !== undefined) {
        const server = Object.hasOwn(execution, "server") ? execution.server : undefined;
        if (typeof server !== "string" || server.length === 0) throw new Error("Invalid queue owner");
        store.policies.set({
          runId: run.runId, createdAt: run.createdAt, ...store.policies.get(run.runId),
          queuedBy: { pid: process.pid, server, runtime }
        });
      }
    };
    if (runtime === undefined) sqliteTransaction(store.sqlite, write);
    else store.revisionOwnership.withCurrentAdmission(runtime, digest === undefined ? write : () => {
      write(); // Durable with the queue row, before the acknowledgement.
      recordQueuedRevisionWork(store.sqlite, runtime, digest, run);
    });
    const configurable = ambientBridgeConfigurable();
    const queued = runtime === undefined ? run : { ...run, execution: { ...execution, runtime } };
    this.attachEnqueued(configurable === undefined ? queued : { ...queued, configurable });
  }

  private attachEnqueued(run: StudioQueuedRun): void {
    const admission = this.state.controls.deploymentStop.captureAdmission();
    this.waiting.set(run.runId, admission === undefined ? run : { ...run, [enqueueAdmission]: admission });
    this.pump();
  }

  /**
   * Takes over a queued run whose row and policy already belong to this server (adoptOrphanedQueuedRuns committed
   * that): it waits here like a run enqueued here, but writes no row or policy and queues nothing again.
   */
  adopt(run: StudioQueuedRun): void {
    if (this.waiting.has(run.runId) || this.starting.has(run.runId) || this.preparing.has(run.runId)) return;
    this.waiting.set(run.runId, run);
    this.pump();
  }

  /** Queues a recovered run again, or returns its failure settlement when this code cannot run it. */
  restore(run: StudioQueuedRun, failure?: { readonly error: unknown }): void | Promise<void> {
    if (failure !== undefined) return this.failed(run, failure.error);
    this.waiting.set(run.runId, run); this.pump();
  }

  private get external(): boolean { return this.state.devStore.runStoreExternal; }

  /**
   * The run store URL form of enqueue: caller metadata (link, policy, key), then the queued row in Postgres, then attach and pump.
   * A managed runtime's queue row commits with its accepted work in one transaction under the deployment's revision lock, before the
   * caller's metadata: a refused admission leaves nothing behind. Its policy's queuedBy (SQLite) is written after that commit, as advice.
   */
  private async enqueueExternal(run: StudioQueuedRun, given: StudioExecutionContext["runtime"],
    record: () => void | Promise<void>): Promise<void> {
    const index = this.state.devStore.runStore.index;
    if (given === undefined) {
      await record();
      await index.queue(queuedRow(run));
      this.attachEnqueued(run);
      return;
    }
    const runtime = copyRuntimeIdentity(given);
    if (index.queueRevision === undefined) throw new Error("A revision-owned queue is not available on this run store");
    const execution = run.execution;
    const server = Object.hasOwn(execution, "server") ? execution.server : undefined;
    if (typeof server !== "string" || server.length === 0) throw new Error("Invalid queue owner");
    // On this store the work row is what names a queued run's owner: the queued-run gate, the drain and the adoption gate read
    // it, and the queue row has no owner. So with revision overlap on it is always written, with this code's digest, or, when the
    // server has none, a marker no code's digest equals (no other code adopts the work; its own runtime still runs and drains it).
    const digest = !revisionOverlapEnabled() ? undefined : digests.get(this.state.reads.registry) ?? UNRECORDED_REVISION_DIGEST;
    await index.queueRevision(queuedRow(run), runtime, digest === undefined ? undefined : { digest, run });
    try {
      await record();
    } catch (error) {
      await index.endQueuedRevision?.(run.runId, runtime, "failed", new Date().toISOString()).catch(() => undefined);
      throw error;
    }
    const store = this.state.devStore;
    try {
      store.policies.set({ runId: run.runId, createdAt: run.createdAt, ...store.policies.get(run.runId), queuedBy: { pid: process.pid, server, runtime } });
    } catch (error) {
      await index.endQueuedRevision?.(run.runId, runtime, "failed", new Date().toISOString()).catch(() => undefined);
      throw error;
    }
    this.attachEnqueued({ ...run, execution: { ...execution, runtime } });
  }

  /** Accepted runs still waiting here, excluding rows cancelled or removed by another server. */
  get ownedQueuedRunCount(): number {
    // The row is in Postgres: a run another server cancelled leaves `waiting` at the next pump.
    if (this.external) return this.waiting.size;
    let count = 0;
    for (const runId of this.waiting.keys()) {
      if (this.state.devStore.index.get(runId)?.status === "queued") count += 1;
    }
    return count;
  }

  /**
   * Accepted runs still waiting here, read from memory with no run-store read (for `GET /health`). A row that another
   * server cancelled counts until the next queue tick prunes it.
   */
  get waitingRunCount(): number { return this.waiting.size; }

  /** Runs this server is starting (asked to start, first event not yet seen). */
  isStarting(runId: string): boolean { return this.starting.has(runId); }

  /** Cancelled rows remain busy for admission until their final read and rollback finish. */
  isCancelling(runId: string): boolean { return this.cancelling.has(runId); }

  /** A destructive batch holds dispatch even after rollback unlinks its individual runs, not global capacity. */
  holdThreadDispatch(threadId: string): () => void {
    const holds = this.dispatchHolds.get(threadId) ?? new Set<symbol>();
    const hold = Symbol();
    holds.add(hold);
    this.dispatchHolds.set(threadId, holds);
    return () => {
      if (!holds.delete(hold)) return;
      if (holds.size === 0) this.dispatchHolds.delete(threadId);
      this.pump();
    };
  }

  /** Starts what can start now (after a rollback owed past a cancel deadline was applied or abandoned). */
  wake(): void { this.pump(); }

  /** Resolves after the last overlapping cancellation finishes its final read and rollback. */
  waitForCancellation(runId: string): Promise<void> | undefined { return this.cancelling.get(runId)?.settled; }

  /** Hold only thread order until cancellation and any rollback finish; overlapping cancels each release once. */
  holdCancellation(runId: string): () => void {
    let hold = this.cancelling.get(runId);
    if (hold === undefined) {
      let resolve!: () => void;
      const settled = new Promise<void>((done) => { resolve = done; });
      hold = { count: 0, settled, resolve };
      this.cancelling.set(runId, hold);
    }
    hold.count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--hold.count === 0) {
        this.cancelling.delete(runId);
        hold.resolve();
      }
      this.pump();
    };
  }

  /**
   * Takes a run out of the queue: `cancelled` when it was waiting here (its row is cancelled), `starting` once it
   * has begun (resolved when its first event arrived, so a cancel can reach it), else `unknown`.
   */
  async cancel(runId: string, at: string): Promise<"cancelled" | "starting" | "unknown"> {
    const queued = this.waiting.get(runId) ?? this.preparing.get(runId);
    if (queued !== undefined && this.external) {
      // Leave the queue first: no pump may start the run while its row is being cancelled in Postgres.
      this.waiting.delete(runId);
      this.preparing.delete(runId);
      try { await this.finishQueuedExternal(queued, "cancelled", at); } finally {
        this.starting.delete(runId); // Free global capacity without releasing the cancellation's thread hold.
        this.pump();
      }
      return "cancelled";
    }
    if (queued !== undefined) {
      this.finishQueued(queued, "cancelled", at);
      this.waiting.delete(runId);
      this.preparing.delete(runId);
      this.starting.delete(runId); // Free global capacity without releasing the cancellation's thread hold.
      this.pump();
      return "cancelled";
    }
    const starting = this.starting.get(runId);
    if (starting === undefined) return "unknown";
    await starting;
    return "starting";
  }

  /**
   * Starts eligible runs in queue order while there is capacity. The pump, its timers and dispatch callbacks do not
   * inherit the caller's admission lease.
   */
  private pump(): void {
    this.state.controls.deploymentStop.outsideAdmission(() => withoutBridgeConfigurable(() => this.pumpNow()));
  }

  private pumpNow(): void {
    // On a run store URL the pass reads Postgres; started here, its awaits and its timer stay outside any request's values too.
    if (this.external) { void this.pumpExternal(); return; }
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.state.reads.registry.closing) return;
    const changing = this.changing();
    for (const run of [...this.waiting.values()]) {
      // Cancelled meanwhile by another server sharing the store: it never starts.
      if (this.state.devStore.index.get(run.runId)?.status !== "queued") { this.waiting.delete(run.runId); continue; }
      if (changing) continue;
      if (this.state.controls.deploymentStop.state().stopped !== null) continue;
      if (run.startAfter !== undefined && Date.now() < run.startAfter) continue;
      if (run.threadId !== null && this.dispatchHolds.has(run.threadId)) continue;
      if (run.afterThread && this.threadBlocked(run)) continue;
      if (this.atCapacity()) break;
      this.begin(run);
    }
    if (this.waiting.size > 0) {
      this.timer = setTimeout(() => this.pump(), PUMP_MS);
      this.timer.unref();
    }
  }

  private pumping = false;
  private pumpAgain = false;

  /** pump() on a run store URL: reads the rows from Postgres, one pass at a time (a pump during a pass asks for another). */
  private async pumpExternal(): Promise<void> {
    if (this.pumping) { this.pumpAgain = true; return; }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
        if (this.state.reads.registry.closing) return;
        try { await this.passExternal(); } catch { /* the store is busy or closing: the timer below retries */ }
      } while (this.pumpAgain && !this.state.reads.registry.closing);
      if (this.waiting.size > 0 && this.timer === undefined && !this.state.reads.registry.closing) {
        this.timer = setTimeout(() => this.pump(), PUMP_MS);
        this.timer.unref();
      }
    } finally { this.pumping = false; }
  }

  private async passExternal(): Promise<void> {
    for (const run of [...this.waiting.values()]) {
      const status = (await this.state.devStore.runStore.index.get(run.runId))?.status;
      if (this.waiting.get(run.runId) !== run) continue; // cancelled or started while the row was read
      // Cancelled meanwhile by another server sharing the store: it never starts.
      if (status !== "queued") { this.waiting.delete(run.runId); continue; }
      if (this.changing()) continue;
      if (this.state.controls.deploymentStop.state().stopped !== null) continue;
      if (run.startAfter !== undefined && Date.now() < run.startAfter) continue;
      if (run.threadId !== null && this.dispatchHolds.has(run.threadId)) continue;
      if (run.afterThread && await this.threadBlockedExternal(run)) continue;
      if (this.waiting.get(run.runId) !== run || this.state.reads.registry.closing) continue;
      if (run.threadId !== null && this.dispatchHolds.has(run.threadId)) continue;
      if (this.atCapacity()) break;
      this.begin(run);
    }
  }

  /** A run's status: the row itself on SQLite (nothing awaited), a promise on a run store URL. */
  private statusOf(runId: string): StudioRunStatus | undefined | Promise<StudioRunStatus | undefined> {
    const store = this.state.devStore;
    return this.external ? store.runStore.index.get(runId).then((row) => row?.status) : store.index.get(runId)?.status;
  }

  private begin(run: WaitingStudioRun): void {
    this.waiting.delete(run.runId);
    // Reserve both capacity and thread order while the checkpoint read is asynchronous.
    this.preparing.set(run.runId, run);
    const started = this.startQueued(run).finally(() => {
      if (this.starting.get(run.runId) !== started) return; // Cancellation already released this reservation.
      this.preparing.delete(run.runId);
      this.starting.delete(run.runId);
      this.pump();
    });
    this.starting.set(run.runId, started);
    this.state.reads.registry.track(started);
    void started.catch(() => undefined);
  }

  /** What a run that waited starts with: its entry as it is loaded now, where the code was changed since the run was accepted. */
  private asNow(run: StudioQueuedRun): StudioExecutionContext {
    const entryId = this.state.dev?.changing === undefined ? undefined : this.state.devStore.threads.linkOf(run.runId)?.entryId;
    if (entryId === undefined || entryId === null) return run.execution;
    const now = entryExecution(this.state, entryId), was = run.execution;
    if (now.fixture === was.fixture) return was;
    const bound = restoreStudioAskHandleBinding(this.state, now, run.threadId, studioAskPrincipalOfPolicy(this.state.devStore.policies.get(run.runId)));
    return keepReplicaIncarnation<StudioExecutionContext>({ ...bound, ...(was.runtime === undefined ? {} : { runtime: was.runtime }),
      ...(was.traceParent === undefined ? {} : { traceParent: was.traceParent }) }, now);
  }

  private async startQueued(run: WaitingStudioRun): Promise<void> {
    const controllers: AbortController[] = [];
    try {
      let request = run.request;
      if (run.threadId !== null && this.state.devStore.policies.get(run.runId)?.seedFromThreadState === true) {
        const runs = this.external ? await this.state.devStore.records.threads.runsOf(run.threadId) : this.state.devStore.threads.runsOf(run.threadId);
        // The queue is already linked: neither this run nor its queued successors is a seed.
        const source = runs.slice(0, runs.indexOf(run.runId)).at(-1);
        const threadState = await readThreadStateSeed(this.state, run.threadId, source);
        request = { ...request, metadata: { ...request.metadata, threadState } };
      }
      // A Postgres ledger has no synchronous read of the shared control row and no attempt gate reads it: without a fresh read
      // here a peer's stop would reach this start only at the next sweep tick (up to ORPHAN_QUEUE_SWEEP_MS). A failed read
      // refuses as a stop does (fail closed). SQLite reads inside assertRunning: no await there, so its dispatch stays synchronous.
      const stop = this.state.controls.deploymentStop, binding = stop.sharedBinding();
      const fresh = binding === undefined || binding.ledger.sync !== undefined || await stop.refresh().then(() => true, () => false);
      if (this.state.reads.registry.closing || !this.preparing.delete(run.runId)) return;
      const current = this.statusOf(run.runId);
      if ((this.external ? await current : current) !== "queued") return;
      // A batch may have acquired its hold while the selected run's seed was being read.
      if (run.threadId !== null && this.dispatchHolds.has(run.threadId)) {
        this.waiting.set(run.runId, run);
        return;
      }
      if (!fresh) { this.waiting.set(run.runId, { ...run, startAfter: Date.now() + PUMP_MS }); return; }
      const before = new Set(this.state.reads.registry.controllers);
      const start = () => {
        stop.assertRunning();
        return this.start(this.asNow(run), { kind: "run", request }, {
          queued: {
            runId: run.runId, createdAt: run.createdAt,
            // On a run store URL a managed start of this queued run is gated on the policy's queuedBy, read from where the policy lives.
            ...(this.external ? { policy: () => storedPolicyJson(this.state.devStore.policies.get(run.runId)) } : {})
          }, ...(run.durability === undefined ? {} : { durability: run.durability })
        });
      };
      // Re-enter only this run's own request context for the final admission check and start.
      const configurable = Object.hasOwn(run, "configurable") ? run.configurable : undefined;
      const dispatch = () => configurable === undefined ? start() : withBridgeConfigurable(configurable, start);
      const admission = run[enqueueAdmission];
      const execution = admission === undefined ? dispatch() : admission(dispatch);
      controllers.push(...[...this.state.reads.registry.controllers].filter((controller) => !before.has(controller)));
      for (const controller of controllers) this.startingControllers.add(controller);
      // A stateless bridge run that ended at interrupt() kept its pause as a thread: link it under the stamp the run was accepted with (K3c).
      void execution.completed.then(() => {
        const stamp = this.state.devStore.policies.get(run.runId)?.keptStamp;
        if (run.threadId === null) linkKeptPauseThread(this.state, run.runId, stamp);
      }, () => undefined);
      void execution.completed.catch((error: unknown) => {
        if (!isStudioDeploymentStopped(error)) { this.failed(run, error, true); return; }
        const status = this.statusOf(run.runId);
        if (typeof status === "object") return status.then((now) => { if (now === "queued") this.waiting.set(run.runId, run); else this.failed(run, error); });
        if (status === "queued") this.waiting.set(run.runId, run);
        else this.failed(run, error, true);
      }).finally(() => this.pump());
      await execution.started.then(() => undefined, () => undefined);
    } catch (error) {
      if (this.state.reads.registry.closing) return;
      const current = this.statusOf(run.runId);
      if ((this.external ? await current : current) !== "queued") return;
      // Refused while a stop drains: only this run backs off (one pump interval), so the immediate pump that frees its
      // slot never re-dispatches it in a microtask loop and other eligible work still starts at once.
      if (isStudioDeploymentStopped(error)) this.waiting.set(run.runId, { ...run, startAfter: Date.now() + PUMP_MS });
      else this.failed(run, error, true);
    } finally {
      for (const controller of controllers) this.startingControllers.delete(controller);
    }
  }

  // A run that never reached its first event (its entry stopped loading, the worker was gone) ends failed.
  // A dispatch-time seed error is recorded inside the same ownership-fenced transition as the failed status.
  private failed(run: StudioQueuedRun, error: unknown, recordSeedError = false): void | Promise<void> {
    try {
      const diagnostic = recordSeedError && error instanceof StudioProtocolError ? { code: error.code, message: error.message } : undefined;
      const finished = this.finishQueued(run, "failed", new Date().toISOString(), diagnostic);
      if (typeof finished === "object") {
        return finished.then((changed) => {
          if (changed && Object.hasOwn(run, "runId")) this.state.reads.registry.fail(run.runId, error);
        }).catch(() => undefined);
      }
      if (finished && Object.hasOwn(run, "runId")) this.state.reads.registry.fail(run.runId, error);
    } catch { /* store closing or queue ownership lost: leave recovery to the current authority */ }
  }

  private recordSeedError(runId: string, diagnostic: { readonly code: string; readonly message: string } | undefined): void {
    // No event of the run can say why it did not start (its entry does not load any more), so its policy does.
    const policy = diagnostic === undefined ? undefined : this.state.devStore.policies.get(runId);
    if (policy !== undefined) this.state.devStore.policies.set({ ...policy, threadStateError: diagnostic! });
  }

  private finishQueued(run: StudioQueuedRun, status: "failed" | "cancelled", at: string,
    diagnostic?: { readonly code: string; readonly message: string }): boolean | Promise<boolean> {
    if (this.external) return this.finishQueuedExternal(run, status, at, diagnostic);
    const runId = Object.hasOwn(run, "runId") ? run.runId : undefined;
    const execution = Object.hasOwn(run, "execution") ? run.execution : undefined;
    const given = execution !== undefined && Object.hasOwn(execution, "runtime") ? execution.runtime : undefined;
    if (typeof runId !== "string") throw new Error("Queue id required");
    const store = this.state.devStore;
    if (given === undefined) return sqliteTransaction(store.sqlite, () => {
      const policy = store.policies.get(runId);
      const queuedBy = policy !== undefined && Object.hasOwn(policy, "queuedBy") ? policy.queuedBy : undefined;
      if (queuedBy !== undefined && Object.hasOwn(queuedBy, "runtime") && queuedBy.runtime !== undefined) throw new Error("Revision ownership lost");
      const changed = status === "failed" ? store.index.failQueued(runId, at) : store.index.cancelUnowned(runId, ["queued"], at);
      if (changed) this.recordSeedError(runId, diagnostic);
      return changed;
    });
    const runtime = copyRuntimeIdentity(given);
    return store.revisionOwnership.withQueuedRun(runId, runtime, () => {
      const changed = changes(store.sqlite.prepare(`UPDATE studio_runs SET status = ?, updated_at = ?
        WHERE id = ? AND status = 'queued' AND owner_attempt IS NULL`).run(status, at, runId)) === 1;
      if (changed) { store.notices.queueFor(runId, at, at, runtime.revision); this.recordSeedError(runId, diagnostic); }
      if (changed && revisionOverlapEnabled()) endQueuedRevisionWork(store.sqlite, runId, status === "failed" ? "terminal" : "cancelled");
      return changed;
    });
  }

  /** finishQueued on a run store URL: the row ends in Postgres, and the local file's copy of its policy and the one in Postgres say why it failed. */
  private async finishQueuedExternal(run: StudioQueuedRun, status: "failed" | "cancelled", at: string,
    diagnostic?: { readonly code: string; readonly message: string }): Promise<boolean> {
    const runId = Object.hasOwn(run, "runId") ? run.runId : undefined;
    if (typeof runId !== "string") throw new Error("Queue id required");
    const index = this.state.devStore.runStore.index;
    const execution = Object.hasOwn(run, "execution") ? run.execution : undefined;
    const given = execution !== undefined && Object.hasOwn(execution, "runtime") ? execution.runtime : undefined;
    // A managed runtime's end, its notice and its accepted work's end are one transaction under the deployment's revision lock.
    const changed = given !== undefined && index.endQueuedRevision !== undefined ? await index.endQueuedRevision(runId, copyRuntimeIdentity(given), status, at)
      : status === "failed" ? await index.failQueued(runId, at) : await index.cancelUnowned(runId, ["queued"], at);
    if (changed) {
      this.recordSeedError(runId, diagnostic);
      if (diagnostic !== undefined) await this.state.devStore.records.policies?.markSeedError(runId, diagnostic, at, given === undefined ? undefined : copyRuntimeIdentity(given));
    }
    return changed;
  }

  /** Runs executing here now (running, or starting): what `--max-concurrent-runs` limits. Read-only. */
  executing(): number { return this.state.reads.registry.active.size + this.starting.size + (places.get(this)?.size ?? 0); }
  private atCapacity(): boolean { return this.maxConcurrentRuns !== undefined && this.executing() >= this.maxConcurrentRuns; }
  /** A run waits only for a slot: a new run queues behind it rather than taking the next slot first. */
  private blockedOnCapacity(): boolean {
    return this.maxConcurrentRuns !== undefined && [...this.waiting.values()].some((run) =>
      (run.threadId === null || !this.dispatchHolds.has(run.threadId)) &&
      (run.startAfter === undefined || Date.now() >= run.startAfter) && !(run.afterThread && this.threadBlocked(run)));
  }

  /** threadBlocked on a run store URL: the thread's runs and their statuses are read from Postgres. */
  private async threadBlockedExternal(run: StudioQueuedRun): Promise<boolean> {
    if (run.threadId === null) return false;
    for (const other of await this.state.devStore.records.threads.runsOf(run.threadId)) {
      if (other === run.runId) return false;
      if (this.cancelling.has(other) || this.starting.has(other) || this.waiting.has(other) || this.state.reads.registry.active.has(other)) return true;
      const status = (await this.state.devStore.runStore.index.get(other))?.status;
      if (status === "running" || status === "queued") return true;
    }
    return false;
  }

  /** Another run of the thread executes, starts, or waits ahead of this one. */
  private threadBlocked(run: StudioQueuedRun): boolean {
    if (run.threadId === null) return false;
    if (this.external) return false; // the thread's runs are in Postgres: passExternal reads them (threadBlockedExternal)
    for (const other of this.state.devStore.threads.runsOf(run.threadId)) {
      if (other === run.runId) return false; // runs after this one in start order do not block it
      if (this.cancelling.has(other) || rollbackOwed(this.state.reads.registry, other) || this.starting.has(other) || this.waiting.has(other) || this.state.reads.registry.active.has(other)) return true;
      const status = this.state.devStore.index.get(other)?.status;
      if (status === "running" || status === "queued") return true;
    }
    return false;
  }
}

/** The places of runs let through at once that no first event counts as active yet (takePlace). */
const places = new WeakMap<StudioRunScheduler, Set<symbol>>();

/**
 * A place for a run that starts at once, taken in the step in which it is asked for: requests that arrive together would
 * otherwise all see the same free one. Undefined when the run must wait. Give it back as the run becomes active, or when it
 * did not start; a second time does nothing.
 */
export function takePlace(scheduler: StudioRunScheduler, options: { readonly afterSeconds?: number; readonly afterThread: boolean }): (() => void) | undefined {
  if (scheduler.mustWait(options)) return undefined;
  const place = Symbol("place"), taken = places.get(scheduler) ?? new Set<symbol>();
  places.set(scheduler, taken.add(place));
  return () => { taken.delete(place); };
}

/** How often a running server repeats the orphan sweep (default 30 s). */
export const ORPHAN_QUEUE_SWEEP_MS = 30_000;

/** Rejects an interval a timer cannot hold, before anything is opened. */
export function assertOrphanSweepInterval(intervalMs: unknown): void {
  if (typeof intervalMs !== "number" || !Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
    throw new RangeError(`orphanSweepIntervalMs must be a whole number of milliseconds from 1 to 2147483647; got ${String(intervalMs)}`);
  }
}

/**
 * Repeats the orphan sweep while the server runs, so a queue skipped at start (its owner's lease still lived)
 * ends once that lease expires. The first sweep is scheduled after the interval unless `runImmediately` is set.
 * Each tick waits for the previous sweep to settle. The returned stop function cancels future ticks synchronously
 * and resolves after any in-flight sweep settles, even on sweep failure. The caller can bound that wait.
 */
export function scheduleOrphanedQueueSweep(sweep: () => unknown, intervalMs = ORPHAN_QUEUE_SWEEP_MS, runImmediately = false): () => Promise<void> {
  assertOrphanSweepInterval(intervalMs);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  const arm = () => { timer = setTimeout(tick, intervalMs); timer.unref(); };
  const tick = () => {
    timer = undefined;
    if (stopped) return;
    inFlight = Promise.resolve().then(() => { if (!stopped) return sweep(); })
      .then(() => undefined, () => undefined) // A busy store is retried on the next tick.
      .finally(() => { inFlight = undefined; if (!stopped) arm(); });
  };
  if (runImmediately) tick(); else arm();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    return inFlight ?? Promise.resolve();
  };
}

/**
 * Takes over the queued runs whose server is gone and starts them here (the default, `queuedRunsOnRestart: "resume"`).
 * A run is adopted when it still waits (`queued`), its owner is gone (a legacy owner's process or server; a managed
 * owner's lease, once expired), it is linked to an entry this server can run, and it is not an experiment row (the
 * in-process loop that waited for a row is gone). The takeover is one compare-and-set on the old owner, so of several
 * servers sharing the store exactly one adopts a run; it then waits in this server's scheduler under its own
 * `--max-concurrent-runs`, thread order and `startAfter` (a time already past starts at once), in the order the runs were
 * accepted. What was sent with the run is read back from its row and policy; its per-request `traceParent` was never
 * stored, so an adopted run has none. Everything else orphaned ends cancelled as before (cancelOrphanedQueuedRuns).
 * Returns the ids it adopted.
 */
export function adoptOrphanedQueuedRuns(state: StudioServerState, start: StudioExecutionStarter): string[] {
  const store = state.devStore;
  const adopted: string[] = [];
  const candidates = store.policies.queued().flatMap((policy) => {
    if (!Object.hasOwn(policy, "runId") || typeof policy.runId !== "string") return [];
    const run = adoptableRun(state, policy);
    return run === undefined ? [] : [{ policy, run }];
  }).sort((left, right) => (left.run.createdAt < right.run.createdAt ? -1 : left.run.createdAt > right.run.createdAt ? 1 : 0));
  // A claim that threw (the store was busy, or this server's revision no longer holds the admission) decided nothing: the
  // run stays queued for the next sweep, or for the current revision's server, and this call's cancel pass leaves it alone.
  const deferred = new Set<string>();
  for (const { policy, run } of candidates) {
    let claimed = false;
    try { claimed = claimQueuedRun(state, policy, run); } catch { deferred.add(run.runId); }
    if (!claimed) continue;
    studioScheduler(state, start).adopt(run);
    adopted.push(run.runId);
  }
  cancelOrphanedQueuedRuns(store, deferred); // What could not be adopted (an experiment row, an entry that no longer loads) ends cancelled.
  return adopted;
}

/** The queued run a policy describes, rebuilt from its row, thread link and policy; undefined when it cannot start again. */
function adoptableRun(state: StudioServerState, policy: StudioStoredRunPolicy): StudioQueuedRun | undefined {
  const store = state.devStore;
  const row = store.index.get(policy.runId);
  if (row?.status !== "queued" || row.owner !== undefined) return undefined;
  // Accepted revision work waits for the code that accepted it (reconstructRevisionQueue), as the cancel pass leaves it;
  // another revision's server never adopts it.
  if (revisionOverlapEnabled() && store.sqlite.prepare("SELECT 1 FROM studio_revision_work WHERE run_id = ? AND state = 'queued'").get(policy.runId)) return undefined;
  // An experiment row is awaited by an in-process loop that a restart ended: it is cancelled, not adopted.
  if (row.input.metadata !== undefined && Object.hasOwn(row.input.metadata, STUDIO_EXPERIMENT_METADATA_KEY)) return undefined;
  const link = store.threads.linkOf(policy.runId);
  if (link === undefined || link.entryId === null) return undefined;
  const execution = state.entries.get(link.entryId) === undefined ? undefined : state.executions.get(link.entryId);
  if (execution === undefined) return undefined;
  const startAfter = Object.hasOwn(policy, "startAfter") && typeof policy.startAfter === "string" ? Date.parse(policy.startAfter) : undefined;
  const { signal: _signal, ...input } = row.input;
  return {
    runId: policy.runId, threadId: link.threadId, createdAt: row.createdAt,
    execution: restoreStudioAskHandleBinding(state, execution, link.threadId, studioAskPrincipalOfPolicy(policy)),
    request: { ...input, ...(row.breakpoints === undefined ? {} : { breakpoints: row.breakpoints }) } as unknown as StudioRunRequest,
    ...(policy.durability === undefined ? {} : { durability: policy.durability }),
    ...(startAfter === undefined || Number.isNaN(startAfter) ? {} : { startAfter }),
    afterThread: link.threadId !== null // threadBlocked() keeps the thread's order
  };
}

/** Moves a gone owner's queued run to this server in one write: false when it is not orphaned or another server won it. */
function claimQueuedRun(state: StudioServerState, policy: StudioStoredRunPolicy, run: StudioQueuedRun): boolean {
  const store = state.devStore;
  const owner = Object.hasOwn(policy, "queuedBy") ? policy.queuedBy : undefined;
  if (owner === undefined) return false;
  const given = Object.hasOwn(run.execution, "runtime") ? run.execution.runtime : undefined;
  const runtime = given === undefined ? undefined : copyRuntimeIdentity(given);
  const mine = { pid: process.pid, server: run.execution.server, ...(runtime === undefined ? {} : { runtime }) };
  const rewrite = () => {
    // A superseded revision adopts nothing (and, being superseded, cancels nothing: the current revision's server decides).
    // Checked here, inside the claim's own transaction, so it cannot be superseded between the check and the rewrite.
    if (runtime !== undefined) store.revisionOwnership.assertCurrentAdmission(runtime);
    const current = store.policies.get(run.runId);
    if (current === undefined) return false;
    store.policies.set({ ...current, queuedBy: mine });
    return true;
  };
  if (Object.hasOwn(owner, "runtime") && owner.runtime !== undefined) {
    return store.revisionOwnership.withExpiredQueue(run.runId, copyRuntimeIdentity(owner.runtime), rewrite);
  }
  if (studioRunOwnerAliveSync(store.index, owner)) return false;
  return sqliteTransaction(store.sqlite, () => {
    const current = store.policies.get(run.runId)?.queuedBy;
    if (current === undefined || (Object.hasOwn(current, "runtime") && current.runtime !== undefined) ||
        current.pid !== owner.pid || current.server !== owner.server) return false;
    const row = store.index.get(run.runId);
    return row?.status === "queued" && row.owner === undefined && rewrite();
  });
}

/**
 * Cancels the queued runs whose server is gone: with `queuedRunsOnRestart: "cancel"` all of them, otherwise the
 * ones adoptOrphanedQueuedRuns cannot start again. Each records why in the same
 * write as its cancel: `studio_restart_before_start` for a delayed run (one with a start time), otherwise
 * `studio_restart_queued`. A run in `except` (an adoption that failed this time) is left queued. Returns their ids.
 */
export function cancelOrphanedQueuedRuns(devStore: StudioDevStore, except: ReadonlySet<string> = new Set()): string[] {
  const at = new Date().toISOString();
  return devStore.policies.queued().filter((policy) => {
    if (!Object.hasOwn(policy, "runId") || typeof policy.runId !== "string" || except.has(policy.runId)) return false;
    const owner = Object.hasOwn(policy, "queuedBy") ? policy.queuedBy : undefined;
    if (owner === undefined) return false;
    const delayed = Object.hasOwn(policy, "startAfter") && typeof policy.startAfter === "string";
    const sayWhy = (cancelled: boolean) => {
      if (cancelled) { devStore.policies.markCancelled(policy.runId, delayed ? "studio_restart_before_start" : "studio_restart_queued"); devStore.policies.markStopped(policy.runId, studioRestartStopper(delayed, at)); }
      return cancelled;
    };
    if (Object.hasOwn(owner, "runtime") && owner.runtime !== undefined) {
      const runtime = copyRuntimeIdentity(owner.runtime);
      return devStore.revisionOwnership.withExpiredQueue(policy.runId, runtime, () => {
        // Accepted work waits for the code that accepted it (reconstructRevisionQueue); no other code ends it as orphaned.
        if (revisionOverlapEnabled() && devStore.sqlite.prepare("SELECT 1 FROM studio_revision_work WHERE run_id = ? AND state = 'queued'").get(policy.runId)) return false;
        const cancelled = sayWhy(changes(devStore.sqlite.prepare(`UPDATE studio_runs SET status = 'cancelled', updated_at = ?
          WHERE id = ? AND status = 'queued' AND owner_attempt IS NULL`).run(at, policy.runId)) === 1);
        if (cancelled) devStore.notices.queueFor(policy.runId, at, at, runtime.revision);
        return cancelled;
      });
    }
    return devStore.index.get(policy.runId)?.status === "queued" && !studioRunOwnerAliveSync(devStore.index, owner) &&
      sqliteTransaction(devStore.sqlite, () => sayWhy(devStore.index.cancelUnowned(policy.runId, ["queued"], at)));
  }).map((policy) => policy.runId);
}

/** cancelOrphanedQueuedRuns on a run store URL: the queued rows are in Postgres, their policies (owner, delay) in the local SQLite file. */
export async function cancelOrphanedQueuedRunsExternal(devStore: StudioDevStore, runtime?: RuntimeIdentity): Promise<string[]> {
  const at = new Date().toISOString();
  const cancelled: string[] = [];
  for (const policy of devStore.policies.queued()) {
    if (!Object.hasOwn(policy, "runId") || typeof policy.runId !== "string") continue;
    const owner = Object.hasOwn(policy, "queuedBy") ? policy.queuedBy : undefined;
    if (owner === undefined) continue;
    const index = devStore.runStore.index;
    if ((await index.get(policy.runId))?.status !== "queued") continue;
    if (Object.hasOwn(owner, "runtime") && owner.runtime !== undefined) {
      // A managed owner: its lease decides, in the run store's gate (a run with accepted work waits for the code that accepted it).
      if (index.cancelExpiredQueue === undefined || !await index.cancelExpiredQueue(policy.runId, copyRuntimeIdentity(owner.runtime), at)) continue;
    } else {
      if (studioRunOwnerAlive(owner, await studioRunOwnerLease(index, owner))) continue;
      // A run whose accepted work is still queued is the accepting code's to adopt or end, whichever form its policy has reached.
      if (revisionOverlapEnabled() && await index.hasQueuedWork?.(policy.runId) === true) continue;
      if (!await index.cancelUnowned(policy.runId, ["queued"], at)) continue;
    }
    const delayed = Object.hasOwn(policy, "startAfter") && typeof policy.startAfter === "string";
    devStore.policies.markCancelled(policy.runId, delayed ? "studio_restart_before_start" : "studio_restart_queued"); devStore.policies.markStopped(policy.runId, studioRestartStopper(delayed, at));
    // A managed server records the mark in its own deployment's gate.
    await devStore.records.policies?.markCancelled(policy.runId, delayed ? "studio_restart_before_start" : "studio_restart_queued", runtime); await devStore.records.policies?.markStopped(policy.runId, studioRestartStopper(delayed, at), runtime);
    cancelled.push(policy.runId);
  }
  return cancelled;
}

/** Studio as the stopper of a queued run it cancelled at a restart, with the cancellation word its policy records. */
function studioRestartStopper(delayed: boolean, at: string): RunRecordControl {
  return { action: "cancel", actor: { kind: "system", display: "studio" }, reason: delayed ? "studio_restart_before_start" : "studio_restart_queued", at };
}
