import { describe, expect, it } from "vitest";
import {
  DurableRunController,
  InMemoryDurableRunLeaseStore,
  InMemoryDurableRunStore,
  type AgentSpec,
  type DurableRunLease,
  type OmegaRuntime,
  type RunInput,
  type RunOutput,
  type TraceEvent
} from "./index.js";

const agent: AgentSpec = { id: "fenced", name: "Fenced", instructions: "Work.", model: "echo" };
const output: RunOutput = {
  id: "result", agentId: agent.id, sessionId: "s", content: "done", messages: [],
  toolResults: [], learningItems: [], memoriesWritten: [], traceId: "trace"
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function runtime() {
  const started = deferred();
  const finished = deferred();
  let signal: AbortSignal | undefined;
  return {
    runtime: { run: async (_agent: AgentSpec, input: RunInput) => {
      signal = input.signal;
      started.resolve();
      await finished.promise; // Deliberately ignores abort; late output must never be persisted.
      return output;
    } } as unknown as OmegaRuntime,
    started: started.promise,
    finish: finished.resolve,
    get signal() { return signal; }
  };
}

function takeover(runId: string): DurableRunLease {
  return {
    runId, host: "new-owner", fenceToken: "new-fence", acquiredAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  };
}

// Pause renewal before its atomic fence check. The old read/write implementation pauses after
// reading instead, reproducing the stale heartbeat that used to overwrite a takeover.
class GatedLeases extends InMemoryDurableRunLeaseStore {
  readonly renewing = deferred();
  readonly resume = deferred();
  private gated = false;

  override async readLease(id: string) {
    const lease = await super.readLease(id);
    if (!this.gated) {
      this.gated = true;
      this.renewing.resolve();
      await this.resume.promise;
    }
    return lease;
  }

  override async withLease<T>(
    id: string, fenceToken: string, action: () => Promise<T>,
    update: { expiresAt?: string; release?: boolean } = {}
  ): Promise<T | undefined> {
    if (update.expiresAt !== undefined && !this.gated) {
      this.gated = true;
      this.renewing.resolve();
      await this.resume.promise;
    }
    return super.withLease(id, fenceToken, action, update);
  }
}

// Swaps the stored lease to a new owner just before the next fenced write checks it, once.
class SwappingLeases extends InMemoryDurableRunLeaseStore {
  swapOnNextGuard: DurableRunLease | undefined;
  guards = 0;

  override async withLease<T>(
    id: string, fenceToken: string, action: () => Promise<T>,
    update: { expiresAt?: string; release?: boolean } = {}
  ): Promise<T | undefined> {
    this.guards += 1;
    const swap = this.swapOnNextGuard;
    this.swapOnNextGuard = undefined;
    if (swap !== undefined) await this.writeLease(swap);
    return super.withLease(id, fenceToken, action, update);
  }
}

// White-box: the controller's map of leases it wrote at claim must not outlive the run's ownership.
const heldLeaseCount = (runs: DurableRunController) =>
  (runs as unknown as { heldLeases: Map<string, DurableRunLease> }).heldLeases.size;

describe("durable run caller cancellation and lease fencing", () => {
  it("persists a pre-aborted caller signal and releases its lease without starting runtime work", async () => {
    const slow = runtime();
    const store = new InMemoryDurableRunStore();
    const leases = new InMemoryDurableRunLeaseStore();
    const runs = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases });
    const caller = new AbortController();
    caller.abort();
    const record = await runs.start(agent, { input: "cancel first", signal: caller.signal });
    slow.finish();
    expect(record.status).toBe("cancelled");
    expect(record.endedAt).toBeDefined();
    expect((await store.get(record.id))?.status).toBe("cancelled");
    expect(await leases.readLease(record.id)).toBeUndefined();
    expect(slow.signal).toBeUndefined();
  });

  it("persists a mid-run caller abort and drops a runtime's late result", async () => {
    const slow = runtime();
    const store = new InMemoryDurableRunStore();
    const leases = new InMemoryDurableRunLeaseStore();
    const runs = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases });
    const caller = new AbortController();
    const queued = await runs.submit(agent, { input: "cancel later", signal: caller.signal });
    const dispatched = runs.dispatch(queued.id);
    await slow.started;
    caller.abort();
    const record = await dispatched;
    slow.finish();
    expect(slow.signal?.aborted).toBe(true);
    expect(record.status).toBe("cancelled");
    expect(record.checkpoints.at(-1)?.status).toBe("cancelled");
    expect(await leases.readLease(queued.id)).toBeUndefined();
    expect((await store.get(queued.id))?.output).toBeUndefined();
  });

  it("persists a pre-aborted caller signal without a lease store", async () => {
    const slow = runtime();
    const store = new InMemoryDurableRunStore();
    const runs = new DurableRunController({ runtime: slow.runtime, store });
    const caller = new AbortController();
    caller.abort();
    const record = await runs.start(agent, { input: "cancel first, no leases", signal: caller.signal });
    slow.finish();
    expect(record.status).toBe("cancelled");
    expect(record.endedAt).toBeDefined();
    const stored = await store.get(record.id);
    expect(stored?.status).toBe("cancelled");
    expect(stored?.endedAt).toBe(record.endedAt);
    expect(slow.signal).toBeUndefined();
  });

  it("persists a mid-run caller abort without a lease store and drops the late result", async () => {
    const slow = runtime();
    const store = new InMemoryDurableRunStore();
    const runs = new DurableRunController({ runtime: slow.runtime, store, heartbeatIntervalMs: 60_000 });
    const caller = new AbortController();
    const queued = await runs.submit(agent, { input: "cancel later, no leases", signal: caller.signal });
    const dispatched = runs.dispatch(queued.id);
    await slow.started;
    caller.abort();
    const record = await dispatched;
    slow.finish();
    expect(slow.signal?.aborted).toBe(true);
    expect(record.status).toBe("cancelled");
    expect(record.endedAt).toBeDefined();
    expect(record.checkpoints.at(-1)?.status).toBe("cancelled");
    const stored = await store.get(queued.id);
    expect(stored?.status).toBe("cancelled");
    expect(stored?.output).toBeUndefined();
  });

  it("stops runtime work when a takeover happens during renewal and preserves the new lease", async () => {
    const slow = runtime();
    const store = new InMemoryDurableRunStore();
    const leases = new GatedLeases();
    const runs = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases, heartbeatIntervalMs: 10 });
    const queued = await runs.submit(agent, { input: "take over" });
    const dispatched = runs.dispatch(queued.id);
    await slow.started;
    await leases.renewing.promise;
    const foreign = takeover(queued.id);
    await leases.writeLease(foreign);
    leases.resume.resolve();
    // The old worker must stop without the runtime voluntarily completing.
    try {
      await expect.poll(() => slow.signal?.aborted, { timeout: 500 }).toBe(true);
    } finally {
      slow.finish();
    }
    const record = await dispatched;
    expect(record.status).toBe("running");
    expect(record.output).toBeUndefined();
    expect(await leases.readLease(queued.id)).toEqual(foreign);
  });

  it("cancellation during an in-flight renewal cannot resurrect the released lease", async () => {
    const slow = runtime();
    const store = new InMemoryDurableRunStore();
    const leases = new GatedLeases();
    const runs = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases, heartbeatIntervalMs: 10 });
    const queued = await runs.submit(agent, { input: "renew then cancel" });
    const dispatched = runs.dispatch(queued.id);
    await slow.started;
    await leases.renewing.promise;
    await runs.cancel(queued.id);
    leases.resume.resolve();
    const record = await dispatched;
    slow.finish();
    expect(record.status).toBe("cancelled");
    expect(slow.signal?.aborted).toBe(true);
    expect(await leases.readLease(queued.id)).toBeUndefined();
  });

  for (const terminal of ["complete", "fail"] as const) {
    it(`fences ${terminal} and release against a newer owner before the next heartbeat`, async () => {
      const slow = runtime();
      const store = new InMemoryDurableRunStore();
      const leases = new InMemoryDurableRunLeaseStore();
      const runs = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases });
      const queued = await runs.submit(agent, { input: "stale outcome" });
      await runs.claim(queued.id);
      const foreign = takeover(queued.id);
      await leases.writeLease(foreign);
      const record = terminal === "complete" ? await runs.complete(queued.id, output) : await runs.fail(queued.id, "old error");
      expect(record.status).toBe("running");
      expect(record.error).not.toBe("old error");
      expect(record.output).toBeUndefined();
      expect(record.checkpoints).toHaveLength(0);
      expect(await leases.readLease(queued.id)).toEqual(foreign);
      expect(heldLeaseCount(runs)).toBe(0);
    });
  }

  it("an operator cancel lands on a run another worker took over, even through the old holder's controller", async () => {
    const store = new InMemoryDurableRunStore();
    const leases = new InMemoryDurableRunLeaseStore();
    const runs = new DurableRunController({ runtime: runtime().runtime, store, leaseStore: leases });
    const queued = await runs.submit(agent, { input: "operator cancels" });
    await runs.claim(queued.id);
    await leases.writeLease(takeover(queued.id));
    const record = await runs.cancel(queued.id, "Stop it.");
    expect(record.status).toBe("cancelled");
    expect(record.checkpoints.at(-1)?.reason).toBe("Stop it.");
    expect(await leases.readLease(queued.id)).toBeUndefined();
    expect(heldLeaseCount(runs)).toBe(0);
  });

  it("an operator cancel re-reads a lease that changed hands before its fenced write", async () => {
    const store = new InMemoryDurableRunStore();
    const leases = new SwappingLeases();
    const runs = new DurableRunController({ runtime: runtime().runtime, store, leaseStore: leases });
    const operator = new DurableRunController({ runtime: runtime().runtime, store, leaseStore: leases });
    const queued = await runs.submit(agent, { input: "moving lease" });
    await runs.claim(queued.id);
    leases.swapOnNextGuard = takeover(queued.id);
    const record = await operator.cancel(queued.id);
    expect(leases.guards).toBe(2);
    expect(record.status).toBe("cancelled");
    expect(await leases.readLease(queued.id)).toBeUndefined();
  });

  it("a caller abort on a worker whose lease was taken over cancels nothing and keeps the new owner's lease", async () => {
    const slow = runtime();
    const store = new InMemoryDurableRunStore();
    const leases = new InMemoryDurableRunLeaseStore();
    const runs = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases, heartbeatIntervalMs: 60_000 });
    const caller = new AbortController();
    const queued = await runs.submit(agent, { input: "abort after takeover", signal: caller.signal });
    const dispatched = runs.dispatch(queued.id);
    await slow.started;
    const foreign = takeover(queued.id);
    await leases.writeLease(foreign);
    caller.abort();
    const record = await dispatched;
    slow.finish();
    expect(slow.signal?.aborted).toBe(true);
    expect(record.status).toBe("running");
    expect(record.checkpoints).toHaveLength(0);
    expect(await leases.readLease(queued.id)).toEqual(foreign);
    expect(heldLeaseCount(runs)).toBe(0);
  });

  it("keeps no held-lease entry once a run another process cancelled has stopped", async () => {
    const slow = runtime();
    const store = new InMemoryDurableRunStore();
    const leases = new InMemoryDurableRunLeaseStore();
    const worker = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases, heartbeatIntervalMs: 10 });
    const operator = new DurableRunController({ runtime: runtime().runtime, store, leaseStore: leases });
    const queued = await worker.submit(agent, { input: "cancelled elsewhere" });
    const dispatched = worker.dispatch(queued.id);
    await slow.started;
    await operator.cancel(queued.id);
    const record = await dispatched;
    slow.finish();
    expect(record.status).toBe("cancelled");
    expect(slow.signal?.aborted).toBe(true);
    expect(heldLeaseCount(worker)).toBe(0);
  });

  it("serializes a takeover with the entire terminal write and owned release", async () => {
    const slow = runtime();
    const store = new InMemoryDurableRunStore();
    const leases = new InMemoryDurableRunLeaseStore();
    const runs = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases });
    const queued = await runs.submit(agent, { input: "terminal race" });
    await runs.claim(queued.id);
    const writing = deferred();
    const resume = deferred();
    const update = store.update.bind(store);
    store.update = async (id, patch) => {
      writing.resolve();
      await resume.promise;
      return update(id, patch);
    };
    const completed = runs.complete(queued.id, output);
    await writing.promise;
    const foreign = takeover(queued.id);
    const transferred = leases.writeLease(foreign);
    resume.resolve();
    expect((await completed).status).toBe("succeeded");
    await transferred;
    expect(await leases.readLease(queued.id)).toEqual(foreign);
  });
});

// Marks the span in which a fenced action runs, so a trace sink can tell whether it was called
// while the lease store's lock was held.
class ObservedLeases extends InMemoryDurableRunLeaseStore {
  inFence = false;

  override async withLease<T>(
    id: string, fenceToken: string, action: () => Promise<T>,
    update: { expiresAt?: string; release?: boolean } = {}
  ): Promise<T | undefined> {
    return super.withLease(id, fenceToken, async () => {
      this.inFence = true;
      try {
        return await action();
      } finally {
        this.inFence = false;
      }
    }, update);
  }
}

describe("durable run outcome writes hold the lease lock for the store write only", () => {
  it("records run.finished, run.failed and the cancel events after the fenced write, not inside it", async () => {
    const leases = new ObservedLeases();
    const recorded: Array<{ kind: string; runId: string; inFence: boolean }> = [];
    const trace = { record: (event: TraceEvent) => { recorded.push({ kind: event.kind, runId: event.runId, inFence: leases.inFence }); } };
    const runs = new DurableRunController({ runtime: runtime().runtime, store: new InMemoryDurableRunStore(), leaseStore: leases, trace });

    const finished = await runs.submit(agent, { input: "complete" });
    await runs.claim(finished.id);
    expect((await runs.complete(finished.id, output)).status).toBe("succeeded");
    const failed = await runs.submit(agent, { input: "fail" });
    await runs.claim(failed.id);
    expect((await runs.fail(failed.id, "the warehouse API timed out")).status).toBe("failed");
    const cancelled = await runs.submit(agent, { input: "cancel" });
    await runs.claim(cancelled.id);
    expect((await runs.cancel(cancelled.id)).status).toBe("cancelled");

    const outcomes = recorded.filter((event) => ["run.finished", "run.failed", "run.checkpointed", "run.cancelled"].includes(event.kind));
    expect(outcomes.map((event) => event.kind)).toEqual(["run.finished", "run.failed", "run.checkpointed", "run.cancelled"]);
    expect(outcomes.filter((event) => event.inFence)).toEqual([]);
  });

  it("keeps a run's stored outcome when the trace sink throws after the write", async () => {
    const store = new InMemoryDurableRunStore();
    const trace = { record: (event: TraceEvent) => { if (event.kind === "run.finished") throw new Error("trace sink down"); } };
    const quick = { run: async () => output } as unknown as OmegaRuntime;
    const runs = new DurableRunController({ runtime: quick, store, leaseStore: new ObservedLeases(), trace });
    const record = await runs.start(agent, { input: "finish despite the sink" });
    // The outcome is written before its events are recorded, so a sink failure cannot leave the
    // run `running` or turn a finished run into a failed one.
    expect(record.status).toBe("succeeded");
    expect((await store.get(record.id))?.status).toBe("succeeded");
  });

  it("records nothing when the fence no longer holds", async () => {
    const leases = new ObservedLeases();
    const recorded: string[] = [];
    const trace = { record: (event: TraceEvent) => { recorded.push(event.kind); } };
    const store = new InMemoryDurableRunStore();
    const runs = new DurableRunController({ runtime: runtime().runtime, store, leaseStore: leases, trace });
    const queued = await runs.submit(agent, { input: "taken over" });
    await runs.claim(queued.id);
    await leases.writeLease(takeover(queued.id));
    expect((await runs.complete(queued.id, output)).status).toBe("running");
    expect(recorded).not.toContain("run.finished");
    expect((await store.get(queued.id))?.output).toBeUndefined();
  });
});
