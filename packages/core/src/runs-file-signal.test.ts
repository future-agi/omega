import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DurableRunController,
  EchoModelProvider,
  FileDurableRunStore,
  InMemoryDurableRunStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec,
  type DurableRunStore,
  type RunInput
} from "./index.js";
import { readStoreFile, readStoreJson } from "../../../scripts/lib/store-text.mjs";

const agent: AgentSpec = {
  id: "file-signal", name: "File Signal", instructions: "Echo the input.", model: "echo"
};

function controller(store: DurableRunStore) {
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    autoTracing: false
  });
  const run = vi.spyOn(runtime, "run");
  const runs = new DurableRunController({ runtime, store, trace: new InMemoryTraceSink() });
  return { runs, run };
}

async function withFile(action: (filePath: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-file-signal-"));
  try {
    await action(path.join(dir, "runs.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Exact RC1 JSON record shape (fixed IDs/time): native AbortSignal becomes {}.
// Deliberately independent of the current store's create/serialization implementation.
const rc1Record = {
  id: "durable_run_rc1_signal",
  agent,
  input: { input: "persisted work", sessionId: "session-rc1", signal: {} },
  status: "queued",
  sessionId: "session-rc1",
  traceId: "trace_rc1_signal",
  createdAt: "2026-10-31T00:00:00.000Z",
  updatedAt: "2026-10-31T00:00:00.000Z",
  checkpoints: []
};

const inputData = {
  input: "persisted work", sessionId: "session-file",
  metadata: { signal: { kind: "application-data" } }
};

describe("FileDurableRunStore signal boundary", () => {
  it.each(["same", "fresh"] as const)("dispatches persisted caller input through a %s store instance", async (view) => {
    await withFile(async (filePath) => {
      const store = new FileDurableRunStore(filePath);
      const writer = controller(store);
      const caller = new AbortController();
      const input = { ...inputData, signal: caller.signal };
      const queued = await writer.runs.submit(agent, input);
      const worker = view === "same" ? writer : controller(new FileDurableRunStore(filePath));

      // RC1 rejects here before runtime.run: the reloaded signal is {}.
      await expect(worker.runs.dispatch(queued.id)).resolves.toMatchObject({
        status: "succeeded", output: { content: "Echo: persisted work" }
      });
      expect(worker.run).toHaveBeenCalledTimes(1);
      const runtimeInput = worker.run.mock.calls[0]![1];
      expect(runtimeInput.signal).toBeInstanceOf(AbortSignal);
      expect(runtimeInput.signal).not.toBe(caller.signal);
      expect(runtimeInput.signal?.aborted).toBe(false);
      expect(runtimeInput.metadata?.signal).toEqual(inputData.metadata.signal);
      expect(input.signal).toBe(caller.signal); // Do not mutate the caller's input.
      const [saved] = await readStoreJson(filePath);
      expect(saved.input).toEqual(inputData);
    });
  });

  it("loads and dispatches an RC1 record containing the serialized signal placeholder", async () => {
    await withFile(async (filePath) => {
      await writeFile(filePath, `${JSON.stringify([rc1Record], null, 2)}\n`);
      const store = new FileDurableRunStore(filePath);
      const loaded = await store.get(rc1Record.id);
      const listed = await store.list();
      const worker = controller(store);

      await expect(worker.runs.dispatch(rc1Record.id)).resolves.toMatchObject({
        status: "succeeded", output: { content: "Echo: persisted work" }
      });
      expect(loaded?.input).toEqual({ input: "persisted work", sessionId: "session-rc1" });
      expect(listed[0]?.input).toEqual(loaded?.input);
      expect(worker.run.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);
      const [saved] = await readStoreJson(filePath);
      expect(saved.input).not.toHaveProperty("signal");
    });
  });

  it.each(["create", "createIfAbsent", "update"] as const)("omits input.signal on %s without serializing it", async (operation) => {
    await withFile(async (filePath) => {
      const store = new FileDurableRunStore(filePath);
      const caller = new AbortController();
      // A signal must not reach JSON.stringify, even if it has a custom toJSON.
      const toJSON = vi.fn(() => { throw new Error("signal must not be serialized"); });
      Object.defineProperty(caller.signal, "toJSON", { value: toJSON });
      const input = { ...inputData, signal: caller.signal };
      const write = operation === "create" ? store.create({ agent, input })
        : operation === "createIfAbsent" ? store.createIfAbsent({ agent, input }, () => false)
        : store.create({ agent, input: inputData }).then((record) => store.update(record.id, { input }));

      await expect(write).resolves.toBeDefined();
      expect(toJSON).not.toHaveBeenCalled();
      const [saved] = await readStoreJson(filePath);
      expect(saved.input).toEqual(inputData);
      expect(input.signal).toBe(caller.signal);
    });
  });

  it("keeps signal-free persistence bytes and dispatch unchanged", async () => {
    await withFile(async (filePath) => {
      const store = new FileDurableRunStore(filePath);
      const worker = controller(store);
      const queued = await worker.runs.submit(agent, inputData);
      expect(await readStoreFile(filePath)).toBe(`${JSON.stringify([queued], null, 2)}\n`);
      expect(queued.input).toEqual(inputData);
      await expect(worker.runs.dispatch(queued.id)).resolves.toMatchObject({
        status: "succeeded", output: { content: "Echo: persisted work" }
      });
      expect(worker.run).toHaveBeenCalledTimes(1);
      expect(worker.run.mock.calls[0]![1]).toMatchObject({
        ...inputData, signal: expect.any(AbortSignal),
        metadata: { ...inputData.metadata, durableRunId: queued.id, durableTraceId: queued.traceId }
      });
    });
  });

  it("preserves queued cancel(id) after submission with a live signal in the same file store", async () => {
    await withFile(async (filePath) => {
      const store = new FileDurableRunStore(filePath);
      const worker = controller(store);
      const caller = new AbortController();
      const queued = await worker.runs.submit(agent, { ...inputData, signal: caller.signal });
      await expect(worker.runs.cancel(queued.id, "Operator stop")).resolves.toMatchObject({ status: "cancelled" });
      await expect(worker.runs.dispatch(queued.id)).rejects.toThrow("cancelled");
      expect((await store.get(queued.id))?.status).toBe("cancelled");
      expect(worker.run).not.toHaveBeenCalled();
      expect(caller.signal.aborted).toBe(false);
    });
  });
});

// RC1 supports caller-signal cancellation in memory; file-backed dispatch with a
// native signal crashes even in the same store instance. No registry is added.
describe("same-instance in-memory caller cancellation controls", () => {
  it("still cancels a pre-aborted input before starting the runtime", async () => {
    const store = new InMemoryDurableRunStore();
    const worker = controller(store);
    const caller = new AbortController();
    caller.abort();
    const queued = await worker.runs.submit(agent, { input: "cancel first", signal: caller.signal });
    await expect(worker.runs.dispatch(queued.id)).resolves.toMatchObject({ status: "cancelled" });
    expect(worker.run).not.toHaveBeenCalled();
    expect((await store.get(queued.id))?.endedAt).toBeDefined();
  });

  it("still cancels a running input when its live caller signal aborts", async () => {
    const store = new InMemoryDurableRunStore();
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
    // Surface any premature dispatch rejection instead of hanging on the started gate.
    const runtimeSignal = await Promise.race([
      entered, dispatched.then(() => { throw new Error("dispatch ended before the runtime started"); })
    ]);
    expect(runtimeSignal).not.toBe(caller.signal);
    caller.abort();
    await expect(dispatched).resolves.toMatchObject({ status: "cancelled" });
    expect(runtimeSignal.aborted).toBe(true);
    const saved = await store.get(queued.id);
    expect(saved?.endedAt).toBeDefined();
    expect(saved?.checkpoints.at(-1)?.status).toBe("cancelled");
    expect(saved?.output).toBeUndefined();
  });
});
