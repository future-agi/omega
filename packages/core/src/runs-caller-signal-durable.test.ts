import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DurableRunController,
  EchoModelProvider,
  FileDurableRunStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  SqliteDurableRunStore,
  type AgentSpec,
  type DurableRunStore,
  type RunInput
} from "./index.js";

const agent: AgentSpec = {
  id: "caller-signal", name: "Caller Signal", instructions: "Echo the input.", model: "echo"
};

function controller(store: DurableRunStore, heartbeatIntervalMs?: number) {
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    autoTracing: false
  });
  const run = vi.spyOn(runtime, "run");
  const runs = new DurableRunController({
    runtime, store, trace: new InMemoryTraceSink(),
    ...(heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs } : {})
  });
  return { runs, run };
}

/** Make the next runtime call wait until its signal aborts; resolves with that signal once it starts. */
function hangUntilAborted(worker: ReturnType<typeof controller>): Promise<AbortSignal> {
  return new Promise<AbortSignal>((started) => {
    worker.run.mockImplementationOnce(async (_agent: AgentSpec, input: RunInput) => {
      const signal = input.signal!;
      started(signal);
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
  });
}

type Backend = "file" | "sqlite";

async function withStore(backend: Backend, action: (open: () => Promise<DurableRunStore>) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-caller-signal-"));
  try {
    await action(async () => backend === "file"
      ? new FileDurableRunStore(path.join(dir, "runs.json"))
      : SqliteDurableRunStore.open(path.join(dir, "runs.sqlite")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe.each(["file", "sqlite"] as const)("caller signal with the %s durable store", (backend) => {
  it("cancels a running run when the submitted caller signal aborts", async () => {
    await withStore(backend, async (open) => {
      const store = await open();
      const worker = controller(store);
      const caller = new AbortController();
      let started!: (signal: AbortSignal) => void;
      const entered = new Promise<AbortSignal>((resolve) => { started = resolve; });
      worker.run.mockImplementationOnce(async (_agent: AgentSpec, input: RunInput) => {
        const signal = input.signal!;
        started(signal);
        return new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      });
      const queued = await worker.runs.submit(agent, { input: "cancel running", signal: caller.signal });
      const dispatched = worker.runs.dispatch(queued.id);
      const runtimeSignal = await Promise.race([
        entered, dispatched.then(() => { throw new Error("dispatch ended before the runtime started"); })
      ]);
      caller.abort();
      await expect(dispatched).resolves.toMatchObject({ status: "cancelled" });
      expect(runtimeSignal.aborted).toBe(true);
      const saved = await store.get(queued.id);
      expect(saved?.status).toBe("cancelled");
      expect(saved?.endedAt).toBeDefined();
    });
  });

  it("cancels a pre-aborted caller signal before the runtime starts", async () => {
    await withStore(backend, async (open) => {
      const store = await open();
      const worker = controller(store);
      const caller = new AbortController();
      caller.abort();
      const queued = await worker.runs.submit(agent, { input: "cancel first", signal: caller.signal });
      await expect(worker.runs.dispatch(queued.id)).resolves.toMatchObject({ status: "cancelled" });
      expect(worker.run).not.toHaveBeenCalled();
    });
  });

  it("persists cancelled when a queued run's caller signal aborts, so another worker never runs it", async () => {
    await withStore(backend, async (open) => {
      const store = await open();
      const submitter = controller(store);
      const caller = new AbortController();
      const queued = await submitter.runs.submit(agent, { input: "queued work", signal: caller.signal });
      caller.abort();
      await vi.waitFor(async () => { expect((await store.get(queued.id))?.status).toBe("cancelled"); });
      const other = controller(await open());
      await expect(other.runs.dispatch(queued.id)).rejects.toThrow("cancelled");
      expect(other.run).not.toHaveBeenCalled();
    });
  });

  it("cancels a run another worker is running when the submitting caller's signal aborts", async () => {
    await withStore(backend, async (open) => {
      const store = await open();
      const submitter = controller(store);
      const other = controller(await open(), 10);
      const entered = hangUntilAborted(other);
      const caller = new AbortController();
      const queued = await submitter.runs.submit(agent, { input: "running elsewhere", signal: caller.signal });
      const dispatched = other.runs.dispatch(queued.id);
      const runtimeSignal = await Promise.race([
        entered, dispatched.then(() => { throw new Error("dispatch ended before the runtime started"); })
      ]);
      caller.abort();
      try {
        await expect.poll(() => runtimeSignal.aborted, { timeout: 2_000 }).toBe(true);
      } finally {
        if (!runtimeSignal.aborted) await other.runs.cancel(queued.id).catch(() => undefined);
      }
      await expect(dispatched).resolves.toMatchObject({ status: "cancelled" });
      const saved = await store.get(queued.id);
      expect(saved?.status).toBe("cancelled");
      expect(saved?.endedAt).toBeDefined();
    });
  });

  it("lets go of the caller signal once cancel(id) ends a run it never dispatched", async () => {
    await withStore(backend, async (open) => {
      const store = await open();
      const submitter = controller(store);
      const caller = new AbortController();
      const unwatch = vi.spyOn(caller.signal, "removeEventListener");
      const queued = await submitter.runs.submit(agent, { input: "cancelled by id", signal: caller.signal });
      await expect(submitter.runs.cancel(queued.id)).resolves.toMatchObject({ status: "cancelled" });
      expect(unwatch).toHaveBeenCalledWith("abort", expect.any(Function));
      expect(caller.signal.aborted).toBe(false);
    });
  });

  it("never writes the signal into the stored record", async () => {
    await withStore(backend, async (open) => {
      const store = await open();
      const worker = controller(store);
      const caller = new AbortController();
      const queued = await worker.runs.submit(agent, { input: "plain", signal: caller.signal });
      await expect(worker.runs.dispatch(queued.id)).resolves.toMatchObject({ status: "succeeded" });
      const fresh = await (await open()).get(queued.id);
      expect(fresh?.input).not.toHaveProperty("signal");
      expect(fresh?.status).toBe("succeeded");
    });
  });
});
