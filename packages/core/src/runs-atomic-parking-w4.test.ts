import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DurableRunController, FileDurableRunStore, InMemoryDurableRunStore, type DurableRunStore
} from "./runs.js";
import type { OmegaRuntime } from "./runtime.js";
import { SqliteDurableRunStore } from "./sqlite.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, RunInput, RunOutput, TraceEvent, TraceSink } from "./types.js";

const agent: AgentSpec = { id: "w4-parking", name: "Parking fixture", instructions: "Synthetic work.", model: "synthetic" };
const directories: string[] = [];
const opened = new Set<SqliteDurableRunStore>();
type Backend = "memory" | "file" | "sqlite";
const operations = [
  { method: "pause", status: "paused" },
  { method: "waitForInput", status: "waiting_for_input" }
] as const;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function runtimeFixture(blocked = false) {
  const started = deferred();
  const release = deferred();
  if (!blocked) release.resolve();
  const run = vi.fn(async (_agent: AgentSpec, input: RunInput): Promise<RunOutput> => {
    started.resolve();
    await release.promise;
    return {
      id: "synthetic-output", agentId: agent.id, sessionId: input.sessionId ?? "synthetic-session",
      traceId: "synthetic-trace", content: "The successful answer", messages: [],
      toolResults: [], learningItems: [], memoriesWritten: []
    };
  });
  return { run, runtime: { run } as unknown as OmegaRuntime, started, release };
}

function controller(store: DurableRunStore, runtime: OmegaRuntime, trace: TraceSink = new InMemoryTraceSink()) {
  return new DurableRunController({ store, runtime, trace });
}

function checkpointTrace() {
  const reached = deferred();
  const release = deferred();
  const events: TraceEvent[] = [];
  const trace: TraceSink = {
    async record(event) {
      events.push(event);
      if (event.kind === "run.checkpointed") {
        reached.resolve();
        await release.promise;
      }
    }
  };
  return { trace, events, reached, release };
}

async function fixture(backend: Backend): Promise<{
  store: DurableRunStore;
  peer: DurableRunStore;
  reader(): Promise<DurableRunStore>;
}> {
  if (backend === "memory") {
    const store = new InMemoryDurableRunStore();
    return { store, peer: store, reader: async () => store };
  }
  const directory = await mkdtemp(join(tmpdir(), "omega-w4-parking-"));
  directories.push(directory);
  if (backend === "file") {
    const file = join(directory, "runs.json");
    return {
      store: new FileDurableRunStore(file), peer: new FileDurableRunStore(file),
      reader: async () => new FileDurableRunStore(file)
    };
  }
  const database = join(directory, "runs.sqlite");
  const reader = async () => {
    const store = await SqliteDurableRunStore.open(database);
    opened.add(store);
    return store;
  };
  return { store: await reader(), peer: await reader(), reader };
}

/** Hold the first parking write before it acquires the real store lock. On BASE this is
 * checkpoint(); with atomic parking it is park(). No missing API is asserted or called. */
function heldParkingStore(store: DurableRunStore) {
  const reached = deferred();
  const release = deferred();
  const proxy = new Proxy(store, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key === "checkpoint" || key === "park") {
        return async (...args: unknown[]) => {
          reached.resolve();
          await release.promise;
          return Reflect.apply(value, target, args);
        };
      }
      return value.bind(target);
    }
  });
  return { store: proxy, reached, release };
}

beforeEach(() => {
  // The runtime always finishes before any heartbeat: freeze only supervision intervals.
  // Filesystem work and the file store's lock timers remain real; no timing sleeps are used.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const store of opened) store.close();
  opened.clear();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

for (const backend of ["memory", "file", "sqlite"] as const) {
  for (const { method, status } of operations) {
    describe(`W4-A09-3 ${method} (${backend})`, () => {
      it("removes queued work from dispatch before awaiting checkpoint tracing", async () => {
        const { store, peer, reader } = await fixture(backend);
        const runtime = runtimeFixture(true);
        const trace = checkpointTrace();
        const operator = controller(store, runtime.runtime, trace.trace);
        const worker = controller(peer, runtime.runtime);
        const queued = await operator.submit(agent, { input: "wait for my review" }, { metadata: { retained: true } });
        const parking = operator[method](queued.id, "Review needed", { ticket: "synthetic-review" });
        await trace.reached.promise;
        const dispatch = worker.dispatchNext();
        try {
          // BASE starts the runtime; the fixed store has no dispatchable work. Wait for either
          // outcome explicitly rather than waiting for a timer or assuming a microtask count.
          await Promise.race([runtime.started.promise, dispatch.then(() => undefined)]);
          trace.release.resolve();
          const parked = await parking;
          runtime.release.resolve();
          const dispatched = await dispatch;
          expect(dispatched).toBeUndefined();
          expect(runtime.run).not.toHaveBeenCalled();
          expect(parked.status).toBe(status);
          expect(await (await reader()).get(queued.id)).toMatchObject({
            status, input: { input: "wait for my review" }, metadata: { retained: true },
            checkpoints: [{ status, reason: "Review needed", metadata: { ticket: "synthetic-review" } }]
          });
          // An applied pause also records its run.control record (omega.run-control/v1); waitForInput is not a control action.
          expect(trace.events.map((event) => event.kind)).toEqual(["run.queued", "run.checkpointed", "run.paused", ...(method === "pause" ? ["run.control"] : [])]);
          expect(trace.events[1]?.data).toEqual({ status, reason: "Review needed", ticket: "synthetic-review" });
          expect(trace.events[2]?.data).toEqual({
            reason: "Review needed", ...(method === "waitForInput" ? { waitingForInput: true } : {}), ticket: "synthetic-review",
            ...(method === "pause" ? { actor: { kind: "operator", display: "operator" } } : {})
          });
        } finally {
          trace.release.resolve();
          runtime.release.resolve();
          await Promise.allSettled([parking, dispatch]);
        }
      });

      it(method === "pause"
        ? "records a step-boundary request when a worker claims first and preserves its successful answer"
        : "refuses parking when a worker claims first and preserves its successful answer", async () => {
        const { store, peer, reader } = await fixture(backend);
        const runtime = runtimeFixture(true);
        const held = heldParkingStore(store);
        const trace = new InMemoryTraceSink();
        const operator = controller(held.store, runtime.runtime, trace);
        const worker = controller(peer, runtime.runtime);
        const queued = await operator.submit(agent, { input: "finish my work" });
        const parking = operator[method](queued.id).then(
          (record) => ({ record, error: undefined }),
          (error: unknown) => ({ record: undefined, error })
        );
        await held.reached.promise;
        const dispatch = worker.dispatchNext({ workerId: "synthetic-worker" });
        try {
          await runtime.started.promise;
          const claimed = await peer.get(queued.id);
          held.release.resolve();
          const outcome = await parking;
          if (method === "pause") {
            // The claimed run is not parked: the request waits for its next journaled step boundary.
            expect(outcome.error).toBeUndefined();
            expect(outcome.record).toMatchObject({
              status: "running", startedAt: claimed?.startedAt,
              metadata: { pauseRequest: { reason: "Paused by operator.", runStartedAt: claimed?.startedAt } }
            });
            expect(await store.get(queued.id)).toMatchObject({ status: "running", startedAt: claimed?.startedAt, checkpoints: [] });
          } else {
            expect(outcome.error).toBeInstanceOf(Error);
            expect((outcome.error as Error).message).toBe(
              `Durable run ${queued.id} is running; wait-for-input applies to queued runs. Pause it, cancel it or wait for it to finish.`
            );
            expect(outcome.record).toBeUndefined();
            expect(await store.get(queued.id)).toEqual(claimed);
          }
          // The pause request on the claimed run is an applied control action: it records run.control.
          expect(trace.events.map((event) => event.kind)).toEqual(method === "pause" ? ["run.queued", "run.control"] : ["run.queued"]);
          runtime.release.resolve();
          expect(await dispatch).toMatchObject({ status: "succeeded", output: { content: "The successful answer" } });
          expect(await (await reader()).get(queued.id)).toMatchObject({
            status: "succeeded", output: { content: "The successful answer" }, checkpoints: []
          });
        } finally {
          held.release.resolve();
          runtime.release.resolve();
          await Promise.allSettled([parking, dispatch]);
        }
      });

      it("skips a parked run in a stale queue listing and still dispatches the next queued run", async () => {
        const { store, peer } = await fixture(backend);
        const runtime = runtimeFixture();
        const operator = controller(store, runtime.runtime);
        const queued = await operator.submit(agent, { input: "must stay parked" });
        const next = await operator.submit(agent, { input: "still eligible" });
        const reached = deferred();
        const release = deferred();
        const list = peer.list.bind(peer);
        const spy = vi.spyOn(peer, "list").mockImplementation(async (filter) => {
          const records = await list(filter);
          if (filter === "queued") {
            // Keep order deterministic even if create timestamps share a millisecond.
            records.sort((a, b) => Number(b.id === queued.id) - Number(a.id === queued.id));
            reached.resolve();
            await release.promise;
          }
          return records;
        });
        const dispatch = controller(peer, runtime.runtime).dispatchNext();
        try {
          await reached.promise;
          const parked = await operator[method](queued.id);
          release.resolve();
          expect(await dispatch).toMatchObject({ id: next.id, status: "succeeded" });
          expect(runtime.run).toHaveBeenCalledTimes(1);
          expect(runtime.run.mock.calls[0]?.[1].input).toBe("still eligible");
          expect(await store.get(queued.id)).toEqual(parked);
        } finally {
          release.resolve();
          await Promise.allSettled([dispatch]);
          spy.mockRestore();
        }
      });

      it("does not overwrite cancellation that wins before the parking write", async () => {
        const { store, peer } = await fixture(backend);
        const runtime = runtimeFixture();
        const held = heldParkingStore(store);
        const operator = controller(held.store, runtime.runtime);
        const queued = await operator.submit(agent, { input: "cancel before parking" });
        const parking = operator[method](queued.id).then(
          (record) => ({ record, error: undefined }),
          (error: unknown) => ({ record: undefined, error })
        );
        try {
          await held.reached.promise;
          const cancelled = await controller(peer, runtime.runtime).cancel(queued.id);
          held.release.resolve();
          const outcome = await parking;
          expect(outcome.error).toBeInstanceOf(Error);
          expect((outcome.error as Error).message).toBe(`Durable run ${queued.id} is cancelled and cannot be changed.`);
          expect(await store.get(queued.id)).toEqual(cancelled);
        } finally {
          held.release.resolve();
          await parking;
        }
      });

      it("does not restore a parked snapshot over cancellation during checkpoint tracing", async () => {
        const { store, peer } = await fixture(backend);
        const runtime = runtimeFixture();
        const trace = checkpointTrace();
        const operator = controller(store, runtime.runtime, trace.trace);
        const queued = await operator.submit(agent, { input: "cancel while trace is pending" });
        const parking = operator[method](queued.id);
        try {
          await trace.reached.promise;
          const cancelled = await controller(peer, runtime.runtime).cancel(queued.id);
          trace.release.resolve();
          await parking;
          expect(await store.get(queued.id)).toEqual(cancelled);
        } finally {
          trace.release.resolve();
          await parking;
        }
      });

      it("keeps explicit dispatch and resume available and refuses terminal or missing runs unchanged", async () => {
        const { store } = await fixture(backend);
        const runtime = runtimeFixture();
        const runs = controller(store, runtime.runtime);
        const queued = await runs.submit(agent, { input: "original input" });
        await runs[method](queued.id);
        const resumed = await runs.resume(queued.id, { input: { input: "review supplied" } });
        expect(resumed.status).toBe("succeeded");
        expect(resumed.checkpoints.map((checkpoint) => checkpoint.status)).toEqual([status, "queued"]);
        expect(runtime.run.mock.calls[0]?.[1].input).toBe("review supplied");
        const explicit = await runs.submit(agent, { input: "explicit dispatch" });
        await runs[method](explicit.id);
        expect((await runs.dispatch(explicit.id)).status).toBe("succeeded");
        for (const terminal of ["succeeded", "failed", "cancelled"] as const) {
          const saved = await store.update(queued.id, { status: terminal });
          await expect(runs[method](queued.id)).rejects.toThrow(`Durable run ${queued.id} is ${terminal} and cannot be changed.`);
          expect(await store.get(queued.id)).toEqual(saved);
        }
        await expect(runs[method]("missing-synthetic-run")).rejects.toThrow("Durable run not found: missing-synthetic-run");
      });
    });
  }
}

describe("W4-A09-3 legacy custom-store compatibility", () => {
  it("retains sequential pause and resume for stores without optional atomic methods", async () => {
    const backing = new InMemoryDurableRunStore();
    const legacy: DurableRunStore = {
      create: backing.create.bind(backing), get: backing.get.bind(backing), list: backing.list.bind(backing),
      update: backing.update.bind(backing), checkpoint: backing.checkpoint.bind(backing)
    };
    const runtime = runtimeFixture();
    const runs = controller(legacy, runtime.runtime);
    const queued = await runs.submit(agent, { input: "legacy custom store" });
    expect((await runs.pause(queued.id)).status).toBe("paused");
    expect((await runs.waitForInput(queued.id)).status).toBe("waiting_for_input");
    const finished = await runs.resume(queued.id);
    expect(finished.status).toBe("succeeded");
    expect(finished.checkpoints.map((checkpoint) => checkpoint.status)).toEqual(["paused", "waiting_for_input", "queued"]);
  });
});
