// Host-fenced leases for durable runs, and the fenced outcome writes DurableRunController makes
// under them. Owned by DurableRunController (runs.ts); the heartbeat that renews a held lease is in
// runs-supervision.ts.
//
// A lease is ONLY reclaimable when it is expired OR held by the same host.
// Default-OFF: DurableRunController uses this only when a leaseStore is provided.
import type { DurableRunRecord } from "./runs.js";
import type { TraceEvent, TraceSink } from "./types.js";

export interface DurableRunLease {
  /** The durable run this lease covers. */
  readonly runId: string;
  /** Hostname or unique worker-node identifier that holds this lease. */
  readonly host: string;
  /**
   * Opaque monotonic token written by the holder.  Used so a worker can
   * refresh its own lease without being falsely evicted by a concurrent
   * recovery scan that races the renewal.
   */
  readonly fenceToken: string;
  /** ISO timestamp after which the lease may be reclaimed by any host. */
  readonly expiresAt: string;
  readonly acquiredAt: string;
}

export interface DurableRunLeaseStore {
  /** Write (or overwrite) the lease for a run. */
  writeLease(lease: DurableRunLease): Promise<void>;
  /** Read the current lease for a run, or undefined if none exists. */
  readLease(runId: string): Promise<DurableRunLease | undefined>;
  /** Remove the lease for a run (called on successful completion or cancellation). */
  releaseLease(runId: string): Promise<void>;
  /**
   * Atomically check the fence and hold ownership until `action` settles, then optionally renew
   * or release the lease. Return undefined without running the action when the fence differs.
   * All lease writes/releases must serialize with this guard, including across processes.
   * The action must not call a lease mutation on this store (the guard already holds its lock).
   */
  withLease<T>(
    runId: string,
    fenceToken: string,
    action: () => Promise<T>,
    update?: { expiresAt?: string; release?: boolean }
  ): Promise<T | undefined>;
}

export class InMemoryDurableRunLeaseStore implements DurableRunLeaseStore {
  private readonly leases = new Map<string, DurableRunLease>();
  private writing = Promise.resolve();

  async writeLease(lease: DurableRunLease): Promise<void> {
    await this.locked(async () => { this.leases.set(lease.runId, lease); });
  }

  async readLease(runId: string): Promise<DurableRunLease | undefined> {
    return this.leases.get(runId);
  }

  async releaseLease(runId: string): Promise<void> {
    await this.locked(async () => { this.leases.delete(runId); });
  }

  async withLease<T>(
    runId: string, fenceToken: string, action: () => Promise<T>,
    update: { expiresAt?: string; release?: boolean } = {}
  ): Promise<T | undefined> {
    return this.locked(async () => {
      const lease = this.leases.get(runId);
      if (lease?.fenceToken !== fenceToken) return undefined;
      const result = await action();
      if (update.release) this.leases.delete(runId);
      else if (update.expiresAt !== undefined) this.leases.set(runId, { ...lease, expiresAt: update.expiresAt });
      return result;
    });
  }

  private async locked<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.writing;
    let unlock!: () => void;
    this.writing = new Promise<void>((resolve) => { unlock = resolve; });
    await previous;
    try {
      return await action();
    } finally {
      unlock();
    }
  }
}

/** What a fenced outcome write stored, and the trace events to record after it has landed. */
export interface DurableRunFencedWrite {
  readonly record: DurableRunRecord;
  readonly events?: readonly TraceEvent[];
}

export type DurableRunFencedAction = () => Promise<DurableRunFencedWrite>;

export interface DurableRunLeaseFenceOptions {
  readonly leaseStore: DurableRunLeaseStore | undefined;
  /** Leases the controller wrote at claim, by run id. Shared with the controller, which fills it. */
  readonly held: Map<string, DurableRunLease>;
  readonly trace: TraceSink;
  /** The run's current record; throws when there is none. */
  readonly readRun: (runId: string) => Promise<DurableRunRecord>;
  /** Called when this controller's own fence no longer holds, so it can stop the runtime call. */
  readonly onLeaseLost: (runId: string) => void;
}

/**
 * The outcome writes of one DurableRunController, each fenced by a lease when a lease store is
 * configured. The lease lock covers the action only (the status re-check and the store write); the
 * write's trace events are recorded after it lands, so a slow trace sink delays no other run's
 * renewal or claim. Without a lease store every write runs unfenced.
 */
export class DurableRunLeaseFence {
  constructor(private readonly options: DurableRunLeaseFenceOptions) {}

  /**
   * A direct complete(id) or fail(id) and the lease release, as one fenced step: under the lease
   * this controller holds for the run when it holds one, otherwise under the stored lease. When
   * that fence is spent, nothing is written and the current record is returned. A dispatch's own
   * outcome writes go through dispatchWrite instead.
   */
  async terminalWrite(id: string, action: DurableRunFencedAction): Promise<DurableRunRecord> {
    const { leaseStore, held } = this.options;
    if (leaseStore === undefined) return this.landed(await action());
    if (held.has(id)) return this.ownedTerminalWrite(id, action);
    const lease = await leaseStore.readLease(id);
    if (lease === undefined) return this.landed(await action());
    const written = await leaseStore.withLease(id, lease.fenceToken, action, { release: true });
    return written === undefined ? this.options.readRun(id) : this.landed(written);
  }

  /**
   * A dispatch's outcome write (completion, failure, an honoured pause, a caller-signal abort) and
   * the lease release, only under `lease`, the lease captured at that dispatch's claim. A dispatch
   * whose lease a newer claim replaced, on this controller or another, writes nothing and releases
   * nothing. It stops no runtime call either: the dispatch settled its own supervision first, and
   * the supervision registered for the run may belong to the newer claim's dispatch.
   */
  async dispatchWrite(
    id: string, lease: DurableRunLease | undefined, action: DurableRunFencedAction
  ): Promise<DurableRunRecord> {
    const { leaseStore, held } = this.options;
    if (leaseStore === undefined) return this.landed(await action());
    // A lease store with no lease captured at claim: no fence of this dispatch's to write under.
    if (lease === undefined) return this.options.readRun(id);
    // A throwing action releases nothing, so the failure write that follows can still use this lease.
    const written = await leaseStore.withLease(id, lease.fenceToken, action, { release: true });
    // The fence is spent either way; a newer claim's held entry is that claim's to drop.
    if (held.get(id) === lease) held.delete(id);
    return written === undefined ? this.options.readRun(id) : this.landed(written);
  }

  /**
   * A direct write under the lease this controller holds for the run. When another controller
   * took that lease over, it writes nothing, releases nothing and stops the run's runtime call.
   */
  private async ownedTerminalWrite(id: string, action: DurableRunFencedAction): Promise<DurableRunRecord> {
    const { leaseStore, held } = this.options;
    if (leaseStore === undefined) return this.landed(await action());
    const lease = held.get(id);
    // Nothing held: this controller already wrote an outcome and released the lease, or lost it.
    if (lease === undefined) return this.options.readRun(id);
    // A throwing action keeps the entry, so the fail() that follows still writes under this fence.
    const written = await leaseStore.withLease(id, lease.fenceToken, action, { release: true });
    // Released by the write, or no longer this controller's: the fence is spent either way.
    held.delete(id);
    if (written !== undefined) return this.landed(written);
    this.options.onLeaseLost(id);
    return this.options.readRun(id);
  }

  /** An operator write under whatever lease is stored now, re-read when it changes hands meanwhile. */
  async currentOwnerWrite(id: string, action: DurableRunFencedAction): Promise<DurableRunRecord> {
    const { leaseStore, held } = this.options;
    if (leaseStore === undefined) return this.landed(await action());
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const lease = await leaseStore.readLease(id);
      const written = lease === undefined
        ? await action()
        : await leaseStore.withLease(id, lease.fenceToken, action, { release: true });
      if (written !== undefined) {
        // Any lease this controller held for the run is gone now.
        held.delete(id);
        return this.landed(written);
      }
    }
    throw new Error(`Durable run ${id} was not changed: its lease changed hands on each of 5 attempts.`);
  }

  /** Record a fenced write's trace events once the write has landed and the lease lock is free. */
  private async landed(written: DurableRunFencedWrite): Promise<DurableRunRecord> {
    for (const event of written.events ?? []) {
      await this.options.trace.record(event);
    }
    return written.record;
  }
}
