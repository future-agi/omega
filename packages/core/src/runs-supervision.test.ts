import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DurableRunController,
  FileDurableRunStore,
  InMemoryDurableRunLeaseStore,
  InMemoryDurableRunStore,
  type AgentSpec,
  type OmegaRuntime,
  type RunInput,
  type RunOutput
} from "./index.js";

const agent: AgentSpec = { id: "supervised", name: "Supervised", instructions: "Work.", model: "echo" };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function output(sessionId: string): RunOutput {
  return {
    id: "runtime-run",
    agentId: agent.id,
    sessionId,
    content: "done",
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: "runtime-trace"
  };
}

/**
 * A runtime whose run() waits until released, or rejects when its signal aborts (when
 * `honourSignal`). Records every signal it was handed.
 */
function slowRuntime(honourSignal = true) {
  const signals: AbortSignal[] = [];
  const releases: Array<() => void> = [];
  const runtime = {
    run: (_agent: AgentSpec, input: RunInput) =>
      new Promise<RunOutput>((resolve, reject) => {
        if (input.signal !== undefined) signals.push(input.signal);
        releases.push(() => resolve(output(input.sessionId ?? "s")));
        if (honourSignal) {
          input.signal?.addEventListener("abort", () => reject(new Error("aborted by signal")), { once: true });
        }
      })
  } as unknown as OmegaRuntime;
  return {
    runtime,
    signals,
    async started(count = 1) {
      while (releases.length < count) await sleep(1);
    },
    release: (call = 1) => releases[call - 1]?.()
  };
}

describe("DurableRunController supervision of a running run", () => {
  it("cancel() aborts the in-flight runtime call and dispatch resolves cancelled", async () => {
    const slow = slowRuntime();
    const runs = new DurableRunController({ store: new InMemoryDurableRunStore(), runtime: slow.runtime });
    const queued = await runs.submit(agent, { input: "long work" });
    const dispatched = runs.dispatch(queued.id);
    await slow.started();

    await runs.cancel(queued.id, "Operator stop");
    const record = await dispatched;

    expect(slow.signals[0]?.aborted).toBe(true);
    expect(record.status).toBe("cancelled");
    expect(record.output).toBeUndefined();
  });

  it("cancel() returns the dispatch even when the runtime ignores its signal", async () => {
    const slow = slowRuntime(false);
    const runs = new DurableRunController({ store: new InMemoryDurableRunStore(), runtime: slow.runtime });
    const queued = await runs.submit(agent, { input: "stubborn work" });
    const dispatched = runs.dispatch(queued.id);
    await slow.started();

    await runs.cancel(queued.id);
    const record = await Promise.race([dispatched, sleep(500).then(() => "still waiting" as const)]);

    expect(record).not.toBe("still waiting");
    expect((record as { status: string }).status).toBe("cancelled");
    slow.release();
  });

  it("a cancel written by another process stops the worker at its next heartbeat", async () => {
    const slow = slowRuntime();
    const store = new InMemoryDurableRunStore();
    const worker = new DurableRunController({ store, runtime: slow.runtime, heartbeatIntervalMs: 20 });
    const operator = new DurableRunController({ store, runtime: slow.runtime });
    const queued = await worker.submit(agent, { input: "cross-process cancel" });
    const dispatched = worker.dispatch(queued.id);
    await slow.started();

    await operator.cancel(queued.id, "Cancelled from the CLI");
    const record = await dispatched;

    expect(slow.signals[0]?.aborted).toBe(true);
    expect(record.status).toBe("cancelled");
    expect(record.checkpoints.at(-1)?.reason).toBe("Cancelled from the CLI");
  });

  it("fails a run that outlives maxRunDurationMs", async () => {
    const slow = slowRuntime();
    const runs = new DurableRunController({ store: new InMemoryDurableRunStore(), runtime: slow.runtime, maxRunDurationMs: 40 });
    const record = await runs.start(agent, { input: "never ends" });

    expect(slow.signals[0]?.aborted).toBe(true);
    expect(record.status).toBe("failed");
    expect(record.error).toMatch(/deadline of 40 ms/);
  });

  it("a per-run maxDurationMs wins over the controller default", async () => {
    const slow = slowRuntime();
    const runs = new DurableRunController({ store: new InMemoryDurableRunStore(), runtime: slow.runtime, maxRunDurationMs: 60_000 });
    const record = await runs.start(agent, { input: "short budget" }, { maxDurationMs: 30 });

    expect(record.status).toBe("failed");
    expect(record.error).toMatch(/deadline of 30 ms/);
  });

  it("a run with no deadline still succeeds normally and leaves no timer behind", async () => {
    const slow = slowRuntime();
    const runs = new DurableRunController({ store: new InMemoryDurableRunStore(), runtime: slow.runtime, heartbeatIntervalMs: 10 });
    const queued = await runs.submit(agent, { input: "quick" });
    const dispatched = runs.dispatch(queued.id);
    await slow.started();
    slow.release();
    const record = await dispatched;
    expect(record.status).toBe("succeeded");
    expect(slow.signals[0]?.aborted).toBe(false);
  });

  it("renews the lease while the run works, so another host cannot recover it", async () => {
    const slow = slowRuntime();
    const store = new InMemoryDurableRunStore();
    const leases = new InMemoryDurableRunLeaseStore();
    const hostA = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases, leaseTtlMs: 150 });
    const hostB = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases, leaseTtlMs: 150 });
    const queued = await hostA.submit(agent, { input: "long report" });
    const dispatched = hostA.dispatch(queued.id, { metadata: { leaseHost: "host-a" } });
    await slow.started();
    const first = await leases.readLease(queued.id);

    await sleep(400); // well past the first lease's expiry
    const renewed = await leases.readLease(queued.id);
    expect(Date.parse(renewed!.expiresAt)).toBeGreaterThan(Date.parse(first!.expiresAt));
    expect(renewed!.fenceToken).toBe(first!.fenceToken);
    expect(Date.parse(renewed!.expiresAt)).toBeGreaterThan(Date.now());
    expect(await hostB.claimNext({ recoverStaleAfterMs: 0, workerId: "worker-b", metadata: { leaseHost: "host-b" } })).toBeUndefined();

    slow.release();
    expect((await dispatched).status).toBe("succeeded");
    expect(await leases.readLease(queued.id)).toBeUndefined();
  });

  it("does not overwrite a lease another host has taken over", async () => {
    const slow = slowRuntime();
    const store = new InMemoryDurableRunStore();
    const leases = new InMemoryDurableRunLeaseStore();
    const hostA = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases, leaseTtlMs: 90 });
    const queued = await hostA.submit(agent, { input: "contested" });
    const dispatched = hostA.dispatch(queued.id, { metadata: { leaseHost: "host-a" } });
    await slow.started();
    const foreign = { runId: queued.id, host: "host-b", fenceToken: "fence_b", acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    await leases.writeLease(foreign);
    await sleep(120);
    expect(await leases.readLease(queued.id)).toEqual(foreign);
    slow.release();
    await dispatched;
  });
});

describe("DurableRunController heartbeat on a file store", () => {
  it("loses no write made while a run's heartbeat reads the store", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-heartbeat-file-"));
    try {
      const store = new FileDurableRunStore(path.join(dir, "runs.json"));
      const slow = slowRuntime();
      const runs = new DurableRunController({ store, runtime: slow.runtime, heartbeatIntervalMs: 10 });
      const first = await runs.submit(agent, { input: "dispatched" });
      const dispatched = runs.dispatch(first.id);
      await slow.started();
      const submitted = [];
      for (let n = 0; n < 25; n += 1) {
        submitted.push((await runs.submit(agent, { input: `queued ${n}` })).id);
        await sleep(2);
      }
      slow.release();
      expect((await dispatched).status).toBe("succeeded");
      const onDisk = new FileDurableRunStore(path.join(dir, "runs.json"));
      const ids = (await onDisk.list()).map((record) => record.id);
      expect(ids).toEqual(expect.arrayContaining([first.id, ...submitted]));
      expect((await onDisk.get(first.id))?.status).toBe("succeeded");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("DurableRunController stale recovery", () => {
  it("skips a stale run held by a live remote lease and recovers the next orphan", async () => {
    const store = new InMemoryDurableRunStore();
    const leases = new InMemoryDurableRunLeaseStore();
    const slow = slowRuntime();
    const longLease = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases, leaseTtlMs: 60_000 });
    const shortLease = new DurableRunController({ runtime: slow.runtime, store, leaseStore: leases, leaseTtlMs: 1 });

    const held = await longLease.submit(agent, { input: "held by a live host" });
    await sleep(2);
    const orphan = await shortLease.submit(agent, { input: "host died" });
    await longLease.claim(held.id, { metadata: { leaseHost: "host-a" } });
    await shortLease.claim(orphan.id, { metadata: { leaseHost: "host-c" } });
    await sleep(20);

    const recovered = await shortLease.claimNext({ recoverStaleAfterMs: 0, workerId: "worker-b", metadata: { leaseHost: "host-b" } });
    expect(recovered?.id).toBe(orphan.id);
    expect(recovered?.checkpoints.at(-1)?.reason).toBe("Recovered stale running job for redispatch.");
    expect((await store.get(held.id))?.status).toBe("running");
  });
});
