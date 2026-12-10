// Native workflow admission over local HTTP and SQLite. Function models and explicit gates are
// deterministic fixtures, not provider runs; no timer decides when a run is safe to interrupt.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type JsonObject, type StudioRunView } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import * as runViews from "./run-views.js";
import * as runExecutor from "../runs/executor.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { existingStudioScheduler } from "../runs/schedule.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function heldAttempt() {
  let release!: () => void;
  let entered!: () => void;
  let signal: AbortSignal | undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  return {
    release,
    started,
    get signal() { return signal; },
    async wait(abortSignal: AbortSignal | undefined, throwOnAbort = true) {
      signal = abortSignal;
      if (throwOnAbort) signal?.throwIfAborted();
      signal?.addEventListener("abort", release, { once: true });
      entered();
      try {
        await held;
        if (throwOnAbort) signal?.throwIfAborted();
      } finally { signal?.removeEventListener("abort", release); }
    }
  };
}

async function start(options: { holdBeforeCheckpoint?: boolean; maxConcurrentRuns?: number; runtime?: RuntimeIdentity } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-thread-multitask-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const gate = heldAttempt();
  const successorGate = heldAttempt();
  const prepareModel = functionModel({ id: "thread-multitask-prepare", respond: () => "prepared checkpoint value" });
  const model = functionModel({
    id: "thread-multitask-reader",
    respond: async (request) => {
      if (request.metadata?.hold === true && !options.holdBeforeCheckpoint) await gate.wait(request.signal);
      if (request.metadata?.successorHold === true) await successorGate.wait(request.signal);
      return JSON.stringify(request.metadata?.threadState ?? null);
    }
  });
  const prepare = agent({ id: "preparer", name: "Preparer", model: prepareModel.id, instructions: "Prepare.", memory: false });
  const reader = agent({ id: "reader", name: "Reader", model: model.id, instructions: "Read thread state.", memory: false });
  const definition = defineWorkflow({
    id: "multitask-state-reader", name: "Multitask state reader",
    steps: [inputStep("input"), agentStep("prepare", prepare), agentStep("read", reader), outputStep("final")],
    edges: [workflowEdge("input", "prepare"), workflowEdge("prepare", "read"), workflowEdge("read", "final")]
  });
  const app = createOmega({ providers: [prepareModel, model], trace: new InMemoryTraceSink() });
  const entry: StudioProjectEntry = {
    id: definition.workflow.id, kind: "workflow", label: "Multitask state reader", source: { module: "./reader.ts", export: "workflow" },
    body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app, definition } }
  };
  const project: StudioProject = { name: "thread-multitask-test", root: dir, source: "manifest", secretValues: [], entries: [entry] };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  if (options.runtime !== undefined) {
    devStore.revisionOwnership.register(options.runtime, 300_000);
    devStore.revisionOwnership.activate(options.runtime, 0, 1);
  }
  const server = await startStudioServer({ project, devStore,
    ...(options.maxConcurrentRuns === undefined ? {} : { maxConcurrentRuns: options.maxConcurrentRuns }),
    ...(options.runtime === undefined ? {} : { runtime: options.runtime })
  });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: entry.id });
  if (options.holdBeforeCheckpoint) {
    // Hold the real runner AFTER its start event is recorded, BEFORE it can checkpoint. Durability
    // `exit` is not a substitute: the live HTTP view still exposes that run's unsaved checkpoints.
    const execute = runExecutor.runStudioAttempt;
    const spy = vi.spyOn(runExecutor, "runStudioAttempt").mockImplementation((fixture, attempt, from) => execute(fixture, {
      ...attempt,
      onEvent: async (event) => {
        await attempt.onEvent(event);
        // Event observers must return normally; let the actual runner handle its aborted signal.
        if (event.kind === "workflow.started" && attempt.input.metadata?.hold === true) await gate.wait(attempt.input.signal, false);
      }
    }, from));
    cleanups.push(() => { spy.mockRestore(); });
  }
  // Release before closing the server, including when an assertion fails while the attempt is held.
  cleanups.push(gate.release, successorGate.release);
  return { client, devStore, thread, gate, successorGate, model, location: path.join(dir, "studio.sqlite") };
}

type Fixture = Awaited<ReturnType<typeof start>>;
const turn = (fixture: Fixture, body: JsonObject) =>
  fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, body);
const seen = (run: StudioRunView) => JSON.parse((run.output as JsonObject).content as string) as unknown;

function seedOf(run: StudioRunView) {
  const checkpoint = run.checkpoints.at(-1)!;
  expect(checkpoint).toBeDefined();
  return { runId: run.id, checkpointId: checkpoint.id, values: checkpoint.state.nodes };
}

async function busy(fixture: Fixture) {
  const started = await fixture.client.runOnThread(fixture.thread.id, {
    input: { remembered: "busy turn" }, metadata: { hold: true, oldOnly: "do not inherit" }
  }, { background: true });
  await fixture.gate.started;
  const current = await fixture.client.getRun(started.id);
  expect(current.status).toBe("running");
  expect(fixture.gate.signal).toBeDefined();
  expect(fixture.gate.signal?.aborted).toBe(false);
  return current;
}

async function expectSeed(fixture: Fixture, next: StudioRunView, expected: unknown) {
  expect(next.status).toBe("succeeded");
  expect(next.threadId).toBe(fixture.thread.id);
  expect(seen(next)).toEqual(expected);
  expect((await fixture.devStore.runs.get(next.id))?.input.metadata?.threadState).toEqual(expected);
  expect(fixture.model.requests.at(-1)?.metadata?.threadState).toEqual(expected);
}

async function expectUnchanged(fixture: Fixture, before: StudioRunView) {
  expect(fixture.gate.signal?.aborted).toBe(false);
  expect(await fixture.client.getRun(before.id)).toEqual(before);
  expect(fixture.devStore.threads.runsOf(fixture.thread.id)).toEqual([before.id]);
  expect((await fixture.client.getThread(fixture.thread.id)).runCount).toBe(1);
  expect((await fixture.client.listRuns()).runs.map((run) => run.id)).toEqual([before.id]);
  fixture.gate.release();
  expect((await fixture.client.join(before.id)).status).toBe("succeeded");
}

describe("enqueue thread-state dispatch (deterministic native workflow)", { timeout: 20_000 }, () => {
  it("rejects rerun before deferred seed resolution, including caller-supplied threadState", async () => {
    const fixture = await start();
    await busy(fixture);
    const next = await fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
      input: "next", fromThreadState: true, multitaskStrategy: "enqueue", metadata: { threadState: { forged: true } }
    }, { Prefer: "respond-async" });
    await expect(fixture.client.send("POST", `/studio/v1/runs/${next.id}/rerun`, { multitaskStrategy: "enqueue" }))
      .rejects.toMatchObject({ code: "invalid_run" });
    expect(fixture.devStore.threads.runsOf(fixture.thread.id)).toHaveLength(2);
  });

  it.each(["cancel", "shutdown"] as const)("settles %s while dispatch seed preparation is gated", async (action) => {
    const fixture = await start();
    const old = await busy(fixture);
    const next = await fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
      input: "next", fromThreadState: true, multitaskStrategy: "enqueue"
    }, { Prefer: "respond-async" });
    const gate = heldAttempt();
    cleanups.push(gate.release);
    const read = runViews.readRunView;
    let registry!: Parameters<typeof read>[0]["reads"]["registry"];
    const spy = vi.spyOn(runViews, "readRunView").mockImplementation(async (state, id) => {
      registry = state.reads.registry;
      return read(state, id);
    });
    cleanups.push(() => spy.mockRestore());
    const get = fixture.devStore.runs.get.bind(fixture.devStore.runs);
    const storeSpy = vi.spyOn(fixture.devStore.runs, "get").mockImplementation(async (id) => {
      if (id === old.id && fixture.devStore.index.get(old.id)?.status === "succeeded") await gate.wait(undefined);
      return get(id);
    });
    cleanups.push(() => storeSpy.mockRestore());
    fixture.gate.release();
    await gate.started;
    if (action === "cancel") {
      await fixture.client.send("POST", `/studio/v1/runs/${next.id}/cancel`, {});
      expect(fixture.devStore.index.get(next.id)?.status).toBe("cancelled");
    } else {
      registry.abort();
      let drained = false;
      const draining = registry.drain(5000).then(() => { drained = true; });
      await new Promise((resolve) => setImmediate(resolve));
      expect(drained).toBe(false);
      gate.release();
      await draining;
    }
    gate.release();
    await registry.drain(5000);
    expect(fixture.model.requests).toHaveLength(1);
  });
  it.each(["capacity", "same-thread"] as const)("seeded dispatch cancel releases %s before its read settles", async (mode) => {
    const fixture = await start(mode === "capacity" ? { maxConcurrentRuns: 1 } : {});
    const old = await busy(fixture);
    const next = await fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
      input: "cancel me", fromThreadState: true, multitaskStrategy: "enqueue"
    }, { Prefer: "respond-async" });
    const otherThread = mode === "same-thread" ? fixture.thread
      : await fixture.client.createThread({ entryId: "multitask-state-reader" });
    const successor = await fixture.client.runOnThread(otherThread.id, {
      input: "successor", metadata: { successorHold: true }, multitaskStrategy: "enqueue"
    }, { background: true });
    expect(successor.status).toBe("queued");
    const seedGate = heldAttempt();
    cleanups.push(seedGate.release);
    const read = runViews.readRunView;
    let state!: Parameters<typeof read>[0];
    const spy = vi.spyOn(runViews, "readRunView").mockImplementation(async (current, id) => {
      state = current;
      if (id === old.id && fixture.devStore.index.get(old.id)?.status === "succeeded") await seedGate.wait(undefined);
      return read(current, id);
    });
    cleanups.push(() => spy.mockRestore());
    fixture.gate.release();
    await seedGate.started;
    const scheduler = existingStudioScheduler(state)!;
    expect(scheduler.isStarting(next.id)).toBe(true);
    await fixture.client.send("POST", `/studio/v1/runs/${next.id}/cancel`, {});
    expect(fixture.devStore.index.get(next.id)?.status).toBe("cancelled");
    // The seed read stays held: neither the global slot nor thread ordering may depend on it.
    await expect.poll(() => fixture.devStore.index.get(successor.id)?.status).toBe("running");
    await fixture.successorGate.started;
    expect(scheduler.isStarting(next.id)).toBe(false);
    seedGate.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(fixture.devStore.index.get(next.id)?.status).toBe("cancelled");
    expect(await fixture.devStore.runs.get(next.id)).toBeUndefined();
    expect(fixture.devStore.index.get(successor.id)?.status).toBe("running");
    expect(fixture.successorGate.signal?.aborted).toBe(false);
    fixture.successorGate.release();
    expect((await fixture.client.join(successor.id)).status).toBe("succeeded");
    await state.reads.registry.drain(5000);
    expect(fixture.model.requests).toHaveLength(2);
    expect(fixture.devStore.index.get(next.id)?.status).toBe("cancelled");
  });

  it("seeds a same-thread successor from the surviving predecessor after preparation rollback", async () => {
    const fixture = await start();
    const old = await busy(fixture);
    const enqueue = () => fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
      input: "next", fromThreadState: true, multitaskStrategy: "enqueue"
    }, { Prefer: "respond-async" });
    const cancelled = await enqueue();
    const successor = await enqueue();
    const seedGate = heldAttempt();
    cleanups.push(seedGate.release);
    const read = runViews.readRunView;
    const spy = vi.spyOn(runViews, "readRunView").mockImplementation(async (state, id) => {
      if (id === old.id && fixture.devStore.index.get(old.id)?.status === "succeeded") await seedGate.wait(undefined);
      return read(state, id);
    });
    cleanups.push(() => spy.mockRestore());
    fixture.gate.release();
    await seedGate.started;
    await fixture.client.send("POST", `/studio/v1/runs/${cancelled.id}/cancel?action=rollback`, {});
    seedGate.release();
    const finished = await fixture.client.join(old.id);
    await expectSeed(fixture, await fixture.client.join(successor.id), seedOf(finished));
    expect(fixture.devStore.index.get(cancelled.id)).toBeUndefined();
    expect(fixture.devStore.threads.runsOf(fixture.thread.id)).not.toContain(cancelled.id);
  });

  it.each(["interrupt", "rollback"] as const)("destructive batch %s never dispatches queued B between cancelling seeded A and B", async (strategy) => {
    const fixture = await start({ maxConcurrentRuns: 1 });
    const old = await busy(fixture);
    const a = await fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
      input: "A", fromThreadState: true, multitaskStrategy: "enqueue"
    }, { Prefer: "respond-async" });
    const b = await fixture.client.runOnThread(fixture.thread.id, {
      input: "B", multitaskStrategy: "enqueue", metadata: { successorHold: true }
    }, { background: true });
    expect(b.status).toBe("queued");
    const seedGate = heldAttempt();
    const batchGate = heldAttempt();
    cleanups.push(seedGate.release, batchGate.release);
    const read = runViews.readRunView;
    let state!: Parameters<typeof read>[0];
    const spy = vi.spyOn(runViews, "readRunView").mockImplementation(async (current, id) => {
      state = current;
      if (id === old.id && fixture.devStore.index.get(old.id)?.status === "succeeded") await seedGate.wait(undefined);
      // The second cancellation's first read is an observable boundary AFTER A's per-run finally.
      if (id === b.id) await batchGate.wait(undefined);
      return read(current, id);
    });
    cleanups.push(() => spy.mockRestore());
    const execute = vi.spyOn(runExecutor, "runStudioAttempt");
    cleanups.push(() => execute.mockRestore());
    fixture.gate.release();
    await seedGate.started;
    expect(existingStudioScheduler(state)!.isStarting(a.id)).toBe(true);
    const replacement = turn(fixture, { input: "replacement", multitaskStrategy: strategy });
    // Attach a rejection handler even if an assertion below fails before awaiting the HTTP response.
    void replacement.catch(() => undefined);
    try {
      await batchGate.started;
      expect(execute.mock.calls.map(([, attempt]) => attempt.input.input)).not.toContain("B");
      const other = await fixture.client.createThread({ entryId: "multitask-state-reader" });
      // A's seed and the batch are both held, but they must not retain the global slot.
      expect((await fixture.client.runOnThread(other.id, { input: "other thread" })).status).toBe("succeeded");
      expect(execute.mock.calls.map(([, attempt]) => attempt.input.input)).not.toContain("replacement");
      expect(fixture.devStore.index.get(b.id)?.status).toBe("queued");
      batchGate.release();
      expect((await replacement).status).toBe("succeeded");
      for (const run of [a, b]) {
        if (strategy === "rollback") {
          expect(fixture.devStore.index.get(run.id)).toBeUndefined();
          expect(fixture.devStore.policies.tombstoneOf(run.id)).toBeDefined();
        } else {
          expect(fixture.devStore.index.get(run.id)?.status).toBe("cancelled");
          expect(fixture.devStore.policies.get(run.id)?.cancellationReason).toBe("interrupted");
        }
      }
      seedGate.release();
      await state.reads.registry.drain(5000);
      expect(execute.mock.calls.map(([, attempt]) => attempt.input.input)).not.toContain("A");
      expect(execute.mock.calls.map(([, attempt]) => attempt.input.input)).not.toContain("B");
    } finally {
      batchGate.release();
      seedGate.release();
      fixture.successorGate.release();
      await replacement.catch(() => undefined);
    }
  });

  it.each(["interrupt", "rollback"] as const)("destructive %s holds already-selected A at the execution boundary", async (strategy) => {
    const fixture = await start({ maxConcurrentRuns: 1 });
    const old = await busy(fixture);
    const a = await fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
      input: "A", fromThreadState: true, multitaskStrategy: "enqueue"
    }, { Prefer: "respond-async" });
    const seedGate = heldAttempt();
    const initialReadGate = heldAttempt();
    cleanups.push(seedGate.release, initialReadGate.release);
    const read = runViews.readRunView;
    let state!: Parameters<typeof read>[0];
    const spy = vi.spyOn(runViews, "readRunView").mockImplementation(async (current, id) => {
      state = current;
      if (id === old.id && fixture.devStore.index.get(old.id)?.status === "succeeded") await seedGate.wait(undefined);
      if (id === a.id) await initialReadGate.wait(undefined);
      return read(current, id);
    });
    cleanups.push(() => spy.mockRestore());
    const execute = vi.spyOn(runExecutor, "runStudioAttempt");
    cleanups.push(() => execute.mockRestore());
    fixture.gate.release();
    await seedGate.started;
    const scheduler = existingStudioScheduler(state)!;
    expect(scheduler.isStarting(a.id)).toBe(true);
    const replacement = turn(fixture, { input: "replacement", multitaskStrategy: strategy });
    void replacement.catch(() => undefined);
    try {
      await initialReadGate.started;
      // A was selected before the batch hold, but its seed finishes during the first cancel's read.
      seedGate.release();
      await expect.poll(() => scheduler.isStarting(a.id)).toBe(false);
      expect(execute.mock.calls.map(([, attempt]) => attempt.input.input)).not.toContain("A");
      expect(fixture.devStore.index.get(a.id)?.status).toBe("queued");
      const other = await fixture.client.createThread({ entryId: "multitask-state-reader" });
      expect((await fixture.client.runOnThread(other.id, { input: "other thread" })).status).toBe("succeeded");
      initialReadGate.release();
      expect((await replacement).status).toBe("succeeded");
      expect(fixture.devStore.index.get(a.id)?.status).toBe(strategy === "rollback" ? undefined : "cancelled");
      await state.reads.registry.drain(5000);
      expect(execute.mock.calls.map(([, attempt]) => attempt.input.input)).not.toContain("A");
    } finally {
      seedGate.release();
      initialReadGate.release();
      await replacement.catch(() => undefined);
    }
  });

  it.each(["interrupt", "rollback"] as const)("destructive %s waits for an explicit rollback route before rereading survivors", async (strategy) => {
    const fixture = await start({ maxConcurrentRuns: 1 });
    const old = await busy(fixture);
    const a = await fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
      input: "A", fromThreadState: true, multitaskStrategy: "enqueue"
    }, { Prefer: "respond-async" });
    const seedGate = heldAttempt();
    const rollbackGate = heldAttempt();
    const duplicateReadGate = heldAttempt();
    const batchEntered = heldAttempt();
    cleanups.push(seedGate.release, rollbackGate.release, duplicateReadGate.release, batchEntered.release);
    const read = runViews.readRunView;
    let state!: Parameters<typeof read>[0];
    let finalRead = false;
    let duplicateReads = 0;
    const spy = vi.spyOn(runViews, "readRunView").mockImplementation(async (current, id) => {
      state = current;
      if (id === old.id && fixture.devStore.index.get(old.id)?.status === "succeeded") await seedGate.wait(undefined);
      if (id === a.id && fixture.devStore.index.get(a.id)?.status === "cancelled") {
        if (!finalRead) {
          finalRead = true;
          const view = await read(current, id);
          await rollbackGate.wait(undefined);
          return view;
        }
        duplicateReads += 1;
        await duplicateReadGate.wait(undefined);
      }
      return read(current, id);
    });
    cleanups.push(() => spy.mockRestore());
    const execute = vi.spyOn(runExecutor, "runStudioAttempt");
    cleanups.push(() => execute.mockRestore());
    fixture.gate.release();
    await seedGate.started;
    const rollback = fixture.client.send("POST", `/studio/v1/runs/${a.id}/cancel?action=rollback`, {});
    void rollback.catch(() => undefined);
    let replacement: Promise<StudioRunView> | undefined;
    try {
      await rollbackGate.started;
      const b = await fixture.client.runOnThread(fixture.thread.id, { input: "B", multitaskStrategy: "enqueue" }, { background: true });
      expect(b.status).toBe("queued");
      const scheduler = existingStudioScheduler(state)!;
      const hold = scheduler.holdThreadDispatch.bind(scheduler);
      const holdSpy = vi.spyOn(scheduler, "holdThreadDispatch").mockImplementation((threadId) => {
        const release = hold(threadId);
        void batchEntered.wait(undefined);
        return release;
      });
      cleanups.push(() => holdSpy.mockRestore());
      replacement = turn(fixture, { input: "replacement", multitaskStrategy: strategy });
      void replacement.catch(() => undefined);
      await batchEntered.started;
      const other = await fixture.client.createThread({ entryId: "multitask-state-reader" });
      expect((await fixture.client.runOnThread(other.id, { input: "other thread" })).status).toBe("succeeded");
      expect(execute.mock.calls.map(([, attempt]) => attempt.input.input)).not.toContain("B");
      expect(execute.mock.calls.map(([, attempt]) => attempt.input.input)).not.toContain("replacement");
      rollbackGate.release();
      await rollback;
      expect(fixture.devStore.index.get(a.id)).toBeUndefined();
      duplicateReadGate.release();
      expect((await replacement).status).toBe("succeeded");
      expect(duplicateReads).toBe(0);
      expect(fixture.devStore.policies.tombstoneOf(a.id)).toBeDefined();
      expect(fixture.devStore.index.get(b.id)?.status).toBe(strategy === "rollback" ? undefined : "cancelled");
      seedGate.release();
      await state.reads.registry.drain(5000);
      expect(execute.mock.calls.map(([, attempt]) => attempt.input.input)).not.toContain("A");
      expect(execute.mock.calls.map(([, attempt]) => attempt.input.input)).not.toContain("B");
    } finally {
      rollbackGate.release();
      duplicateReadGate.release();
      seedGate.release();
      await rollback.catch(() => undefined);
      await replacement?.catch(() => undefined);
    }
  });

  it.each([true, false])("rollback final-read window defers a new same-thread enqueue (seeded=%s) until unlink", async (seeded) => {
    const fixture = await start({ maxConcurrentRuns: 1 });
    const old = await busy(fixture);
    const a = await fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
      input: "A", fromThreadState: true, multitaskStrategy: "enqueue"
    }, { Prefer: "respond-async" });
    const seedGate = heldAttempt();
    const rollbackGate = heldAttempt();
    cleanups.push(seedGate.release, rollbackGate.release);
    const read = runViews.readRunView;
    let state!: Parameters<typeof read>[0];
    let finalRead = false;
    const prematureReads: string[] = [];
    const spy = vi.spyOn(runViews, "readRunView").mockImplementation(async (current, id) => {
      state = current;
      if (id === old.id && !finalRead && fixture.devStore.index.get(old.id)?.status === "succeeded") await seedGate.wait(undefined);
      if (id === a.id && fixture.devStore.index.get(a.id)?.status === "cancelled") {
        if (finalRead) prematureReads.push(id);
        else {
          finalRead = true;
          const view = await read(current, id);
          await rollbackGate.wait(undefined);
          return view;
        }
      }
      return read(current, id);
    });
    cleanups.push(() => spy.mockRestore());
    const execute = vi.spyOn(runExecutor, "runStudioAttempt");
    cleanups.push(() => execute.mockRestore());
    fixture.gate.release();
    await seedGate.started;
    const rollback = fixture.client.send("POST", `/studio/v1/runs/${a.id}/cancel?action=rollback`, {});
    void rollback.catch(() => undefined);
    try {
      await rollbackGate.started;
      expect(fixture.devStore.threads.runsOf(fixture.thread.id)).toContain(a.id);
      const next = await fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
        input: "new enqueue", fromThreadState: seeded, multitaskStrategy: "enqueue"
      }, { Prefer: "respond-async" }).catch((error: unknown) => ({ error }));
      expect(prematureReads).toEqual([]);
      expect(next).toMatchObject({ status: "queued" });
      expect(execute.mock.calls.map(([, attempt]) => attempt.input.input)).not.toContain("new enqueue");
      rollbackGate.release();
      await rollback;
      expect(fixture.devStore.threads.runsOf(fixture.thread.id)).not.toContain(a.id);
      if (!("id" in next)) throw new Error("enqueue was refused");
      const finished = await fixture.client.join(next.id);
      if (seeded) await expectSeed(fixture, finished, seedOf(await fixture.client.join(old.id)));
      else { expect(finished.status).toBe("succeeded"); expect(seen(finished)).toBeNull(); }
      seedGate.release();
      await state.reads.registry.drain(5000);
      expect(execute.mock.calls.map(([, attempt]) => attempt.input.input)).not.toContain("A");
    } finally {
      rollbackGate.release();
      seedGate.release();
      await rollback.catch(() => undefined);
    }
  });

  it.each(["active", "revoked"] as const)("fences dispatch seed errors under an %s runtime lease", async (lease) => {
    const runtime: RuntimeIdentity = {
      deploymentId: "seed-error-deployment", revision: 1, runtimeId: "seed-runtime", incarnation: "boot-1"
    };
    const fixture = await start({ runtime });
    const old = await busy(fixture);
    expect(fixture.devStore.index.get(old.id)?.owner?.runtime).toEqual(runtime);
    const next = await fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
      input: "invalid seed", fromThreadState: true, multitaskStrategy: "enqueue"
    }, { Prefer: "respond-async" });
    const seedGate = heldAttempt();
    cleanups.push(seedGate.release);
    const read = runViews.readRunView;
    let state!: Parameters<typeof read>[0];
    const spy = vi.spyOn(runViews, "readRunView").mockImplementation(async (current, id) => {
      state = current;
      if (id === old.id && fixture.devStore.index.get(old.id)?.status === "succeeded") {
        await seedGate.wait(undefined);
        return { ...await read(current, id), checkpoints: [] };
      }
      return read(current, id);
    });
    cleanups.push(() => spy.mockRestore());
    const execute = vi.spyOn(runExecutor, "runStudioAttempt");
    cleanups.push(() => execute.mockRestore());
    fixture.gate.release();
    await seedGate.started;
    const scheduler = existingStudioScheduler(state)!;
    const before = fixture.devStore.policies.get(next.id);
    const fail = vi.spyOn(state.reads.registry, "fail");
    cleanups.push(() => fail.mockRestore());
    // Actual persisted authority changes through a second connection; no ownership gate is mocked.
    const other = await StudioDevStore.open({ location: fixture.location });
    try {
      if (lease === "revoked") other.revisionOwnership.revoke(runtime, 1);
      seedGate.release();
      await expect.poll(() => scheduler.isStarting(next.id)).toBe(false);
      if (lease === "revoked") {
        expect(other.policies.get(next.id)).toEqual(before);
        expect(other.index.get(next.id)?.status).toBe("queued");
        expect(fail).not.toHaveBeenCalled();
      } else {
        expect(other.policies.get(next.id)?.threadStateError).toMatchObject({ code: "invalid_run" });
        expect(other.index.get(next.id)?.status).toBe("failed");
        expect(fail).toHaveBeenCalledOnce();
      }
      expect(execute).not.toHaveBeenCalled();
      expect(fixture.model.requests).toHaveLength(1);
    } finally { other.close(); }
  });

  it("accepts busy enqueue and seeds each queued turn from its finished predecessor, not itself or later queued turns", async () => {
    const fixture = await start();
    const old = await busy(fixture);
    const enqueue = () => fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
      input: "next", fromThreadState: true, multitaskStrategy: "enqueue",
      metadata: { keep: true, threadState: { forged: true } }
    }, { Prefer: "respond-async" });
    const first = await enqueue();
    const second = await enqueue();
    expect(first.status).toBe("queued");
    expect(second.status).toBe("queued");
    expect(fixture.model.requests).toHaveLength(1);
    expect(fixture.gate.signal?.aborted).toBe(false);
    fixture.gate.release();
    const finished = await fixture.client.join(old.id);
    const next = await fixture.client.join(first.id);
    await expectSeed(fixture, await fixture.client.join(second.id), seedOf(next));
    expect(seen(next)).toEqual(seedOf(finished));
    expect(seedOf(finished).checkpointId).not.toBe(seedOf(old).checkpointId);
    expect((await fixture.devStore.runs.get(next.id))?.input.metadata).toMatchObject({ keep: true });
  });

  it("records invalid_run without starting the executor when dispatch has no checkpoint", async () => {
    const fixture = await start();
    const old = await busy(fixture);
    const next = await fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
      input: "next", fromThreadState: true, multitaskStrategy: "enqueue"
    }, { Prefer: "respond-async" });
    const read = runViews.readRunView;
    const spy = vi.spyOn(runViews, "readRunView").mockImplementation(async (state, id) => {
      const view = await read(state, id);
      return id === old.id ? { ...view, checkpoints: [] } : view;
    });
    cleanups.push(() => spy.mockRestore());
    const execute = vi.spyOn(runExecutor, "runStudioAttempt");
    cleanups.push(() => execute.mockRestore());
    const readGate = heldAttempt();
    cleanups.push(readGate.release);
    const get = fixture.devStore.runs.get.bind(fixture.devStore.runs);
    const storeSpy = vi.spyOn(fixture.devStore.runs, "get").mockImplementation(async (id) => {
      if (id === next.id) await readGate.wait(undefined);
      return get(id);
    });
    cleanups.push(() => storeSpy.mockRestore());
    const concurrentRead = fixture.client.getRun(next.id);
    await readGate.started;
    fixture.gate.release();
    await fixture.client.join(old.id);
    await expect.poll(() => fixture.devStore.index.get(next.id)?.status).toBe("failed");
    readGate.release();
    expect(await concurrentRead).toMatchObject({ status: "failed", error: { code: "invalid_run" } });
    await expect(fixture.client.send("POST", `/studio/v1/runs/${next.id}/rerun`, {}))
      .rejects.toMatchObject({ code: "invalid_run" });
    expect(await fixture.client.getRun(next.id)).toMatchObject({ error: { code: "invalid_run" } });
    expect(execute).not.toHaveBeenCalled();
    expect(fixture.model.requests).toHaveLength(1);
    const reopened = await StudioDevStore.open({ location: fixture.location });
    try { expect(reopened.policies.get(next.id)).toMatchObject({ threadStateError: { code: "invalid_run" } }); }
    finally { reopened.close(); }
  });

  it("persists deferred seed intent across store reopen without capturing an admission checkpoint", async () => {
    const fixture = await start();
    await busy(fixture);
    const next = await fixture.client.send<StudioRunView>("POST", `/studio/v1/threads/${fixture.thread.id}/runs`, {
      input: "next", fromThreadState: true, multitaskStrategy: "enqueue"
    }, { Prefer: "respond-async" });
    const reopened = await StudioDevStore.open({ location: fixture.location });
    try {
      expect(reopened.policies.get(next.id)).toMatchObject({ seedFromThreadState: true });
      expect(reopened.index.get(next.id)?.input.metadata ?? {}).not.toHaveProperty("threadState");
    } finally { reopened.close(); }
    fixture.gate.release();
    expect((await fixture.client.join(next.id)).status).toBe("succeeded");
  });
});
