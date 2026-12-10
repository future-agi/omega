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
import * as runExecutor from "../runs/executor.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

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

async function start(options: { holdBeforeCheckpoint?: boolean } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-thread-multitask-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const gate = heldAttempt();
  const prepareModel = functionModel({ id: "thread-multitask-prepare", respond: () => "prepared checkpoint value" });
  const model = functionModel({
    id: "thread-multitask-reader",
    respond: async (request) => {
      if (request.metadata?.hold === true && !options.holdBeforeCheckpoint) await gate.wait(request.signal);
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
  const server = await startStudioServer({ project, devStore });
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
  cleanups.push(gate.release);
  return { client, devStore, thread, gate, model };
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

describe("thread-state multitask admission (native workflows, deterministic function models)", { timeout: 20_000 }, () => {
  it("interrupt seeds a fresh pass from the interrupted run's newest checkpoint", async () => {
    const fixture = await start();
    const previous = await fixture.client.runOnThread(fixture.thread.id, { input: { remembered: "older turn" } });
    const old = await busy(fixture);
    expect(old.checkpoints.length).toBeGreaterThan(1);
    expect(seedOf(old).values).toMatchObject({ input: { remembered: "busy turn" }, prepare: { content: "prepared checkpoint value" } });
    const next = await turn(fixture, {
      input: { question: "replacement" }, fromThreadState: true, multitaskStrategy: "interrupt",
      metadata: { keep: "caller metadata", threadState: { forged: true } }
    });
    const cancelled = await fixture.client.getRun(old.id);
    const expected = seedOf(cancelled);
    await expectSeed(fixture, next, expected);
    expect(next.id).not.toBe(old.id);
    expect(next.steps.map((step) => step.nodeId)).toEqual(["input", "prepare", "read", "final"]);
    expect(next.steps[0]!.input).toEqual({ question: "replacement" });
    const saved = await fixture.devStore.runs.get(next.id);
    expect(saved?.input.sessionId).toBe(fixture.thread.id);
    expect(saved?.input.metadata).toMatchObject({ keep: "caller metadata", threadState: expected });
    expect(saved?.input.metadata).not.toHaveProperty("oldOnly");
    expect(saved?.input.metadata).not.toHaveProperty("hold");
    expect(fixture.gate.signal?.aborted).toBe(true);
    expect(cancelled).toMatchObject({ status: "cancelled", policy: { cancellationReason: "interrupted" } });
    expect(cancelled.checkpoints).toEqual(expect.arrayContaining(old.checkpoints));
    expect(fixture.devStore.threads.runsOf(fixture.thread.id)).toEqual([previous.id, old.id, next.id]);
  });

  it("interrupt seeds the affected busy run even if a newer parallel turn already completed", async () => {
    const fixture = await start();
    const old = await busy(fixture);
    const newer = await fixture.client.runOnThread(fixture.thread.id, { input: "newer completed turn" });
    const next = await turn(fixture, { input: "replacement", fromThreadState: true, multitaskStrategy: "interrupt" });
    await expectSeed(fixture, next, seedOf(await fixture.client.getRun(old.id)));
    expect(await fixture.client.getRun(newer.id)).toEqual(newer);
    expect(fixture.gate.signal?.aborted).toBe(true);
  });

  it("interrupt with no checkpoint returns invalid_run without cancelling or linking another run", async () => {
    const fixture = await start({ holdBeforeCheckpoint: true });
    const old = await busy(fixture);
    expect(old.checkpoints).toEqual([]);
    expect(old.lastCheckpointId).toBeUndefined();
    await expect(turn(fixture, { input: "replacement", fromThreadState: true, multitaskStrategy: "interrupt" }))
      .rejects.toMatchObject({ status: 409, code: "invalid_run" });
    await expectUnchanged(fixture, old);
  });

  it("rollback deletes the busy run and seeds from the newest remaining run's newest checkpoint", async () => {
    const fixture = await start();
    const older = await fixture.client.runOnThread(fixture.thread.id, { input: { remembered: "oldest" } });
    const remaining = await fixture.client.runOnThread(fixture.thread.id, { input: { remembered: "newest remaining" } });
    const old = await busy(fixture);
    const next = await turn(fixture, { input: "replacement", fromThreadState: true, multitaskStrategy: "rollback" });
    await expectSeed(fixture, next, seedOf(remaining));
    expect(fixture.gate.signal?.aborted).toBe(true);
    await expect(fixture.client.getRun(old.id)).rejects.toMatchObject({ status: 404, details: { rolledBack: true } });
    expect(await fixture.devStore.runs.get(old.id)).toBeUndefined();
    expect(fixture.devStore.policies.get(old.id)).toBeUndefined();
    expect(fixture.devStore.threads.runsOf(fixture.thread.id)).toEqual([older.id, remaining.id, next.id]);
    expect(await fixture.client.getRun(remaining.id)).toEqual(remaining);
  });

  it("rollback refuses an invalid surviving seed before cancelling or deleting the busy run", async () => {
    const fixture = await start();
    const previous = await fixture.client.runOnThread(fixture.thread.id, { input: "surviving turn" });
    const saved = (await fixture.devStore.runs.get(previous.id))!;
    // Model a stored turn that ended before producing checkpoint node state.
    await fixture.devStore.runs.save({ ...saved, run: { ...saved.run, checkpoints: [] } });
    const survivor = await fixture.client.getRun(previous.id);
    expect(survivor.checkpoints).toEqual([]);
    const old = await busy(fixture);
    await expect(turn(fixture, { input: "replacement", fromThreadState: true, multitaskStrategy: "rollback" }))
      .rejects.toMatchObject({ status: 409, code: "invalid_run" });
    expect(fixture.gate.signal?.aborted).toBe(false);
    expect(await fixture.client.getRun(old.id)).toEqual(old);
    expect(await fixture.client.getRun(previous.id)).toEqual(survivor);
    expect(fixture.devStore.threads.runsOf(fixture.thread.id)).toEqual([previous.id, old.id]);
    fixture.gate.release();
    await fixture.client.join(old.id);
  });

  it.each([false, true])("rolling back the first busy run starts with empty state (before checkpoint: %s)", async (holdBeforeCheckpoint) => {
    const fixture = await start({ holdBeforeCheckpoint });
    const old = await busy(fixture);
    const next = await turn(fixture, { input: "replacement", fromThreadState: true, multitaskStrategy: "rollback" });
    await expectSeed(fixture, next, { runId: null, checkpointId: null, values: {} });
    await expect(fixture.client.getRun(old.id)).rejects.toMatchObject({ status: 404, details: { rolledBack: true } });
    expect(fixture.devStore.threads.runsOf(fixture.thread.id)).toEqual([next.id]);
    expect((await fixture.client.getThread(fixture.thread.id)).runCount).toBe(1);
  });

  it.each([undefined, "reject"] as const)("busy fromThreadState with strategy %s stays thread_busy without changing the old run", async (strategy) => {
    const fixture = await start();
    const old = await busy(fixture);
    const body: JsonObject = { input: "refused", fromThreadState: true, ...(strategy === undefined ? {} : { multitaskStrategy: strategy }) };
    await expect(turn(fixture, body)).rejects.toMatchObject({
      status: 409, code: "thread_busy",
      ...(strategy === "reject" ? { details: { multitaskStrategy: "reject", runIds: [old.id] } } : {})
    });
    await expectUnchanged(fixture, old);
  });

  it.each([undefined, "enqueue", "interrupt", "rollback"] as const)("idle seeding with strategy %s still reads the last checkpoint without changing its source", async (strategy) => {
    const fixture = await start();
    const previous = await fixture.client.runOnThread(fixture.thread.id, { input: { remembered: "idle value" } });
    const next = await turn(fixture, {
      input: "new input", fromThreadState: true, ...(strategy === undefined ? {} : { multitaskStrategy: strategy })
    });
    await expectSeed(fixture, next, seedOf(previous));
    expect(await fixture.client.getRun(previous.id)).toEqual(previous);
    expect(next.steps[0]!.input).toBe("new input");
    expect(fixture.devStore.threads.runsOf(fixture.thread.id)).toEqual([previous.id, next.id]);
  });
});
