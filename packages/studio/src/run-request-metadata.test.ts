import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner, FileWorkflowRunStore, InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry,
  type AgentWorkflowStreamEventHandler, type JsonObject
} from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer, type StudioWorkflowFixture } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";

const TOKEN = Buffer.alloc(32, 43).toString("base64url");
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// Real runner, with a deterministic local model held until the public running view has been read.
function blocked(wait = false) {
  const gate = deferred(), entered = deferred();
  const model = scriptedModel({ id: "metadata-local", turns: [async () => {
    entered.resolve(); await gate.promise; return "Done";
  }] });
  const fixture: StudioWorkflowFixture = {
    workflow: {
      id: "metadata", name: "Published request metadata", entryNodeIds: [wait ? "wait" : "answer"], outputNodeId: "answer",
      nodes: [
        ...(wait ? [{ id: "wait", kind: "wait" as const, config: { resumeKey: "answer" } }] : []),
        { id: "answer", kind: "agent", config: { agentId: "agent" } }
      ],
      edges: wait ? [{ id: "wait-answer", source: "wait", target: "answer" }] : []
    },
    runnerOptions: {
      runtime: new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry().register(model) }),
      agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Reply", tools: [] }]
    }
  };
  return { fixture, entered: entered.promise, release: gate.resolve };
}

const outputFixture: StudioWorkflowFixture = { workflow: {
  id: "metadata", name: "Published request metadata", entryNodeIds: ["out"], outputNodeId: "out",
  nodes: [{ id: "out", kind: "output" }], edges: []
} };

async function start(fixture: StudioWorkflowFixture, devStore?: StudioDevStore) {
  const store = devStore?.runs ?? new InMemoryWorkflowRunStore();
  const server = await startStudioServer({ token: TOKEN, port: 0, fixture,
    ...(devStore === undefined ? { store } : { devStore }) });
  cleanups.push(() => server.close());
  return { server, store, client: new StudioClient({ baseUrl: server.url, token: TOKEN }) };
}

const requestMetadata = () => ({ a2aTask: { label: "x" }, other: { secret: 1 } });

/** A real durable checkpoint before the gated model; shutdown interrupts before any final core save. */
async function recoveryStore(backend: "file" | "sqlite") {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-interrupted-metadata-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return async (wait = false) => {
    const gate = blocked(wait);
    const workflow: StudioWorkflowFixture["workflow"] = {
      ...gate.fixture.workflow, entryNodeIds: ["input"],
      nodes: [{ id: "input", kind: "input" }, ...gate.fixture.workflow.nodes],
      edges: [{ id: "input-next", source: "input", target: wait ? "wait" : "answer" }, ...gate.fixture.workflow.edges]
    };
    // Like a stopped worker's event channel, this in-process adapter delivers no events after shutdown.
    // The real runner still executes; its last pre-stop checkpoint is never replaced by an abort checkpoint.
    const runner = (signal?: AbortSignal, onEvent?: AgentWorkflowStreamEventHandler) => new AgentWorkflowRunner({
      ...gate.fixture.runnerOptions, onEvent: (event) => {
        if (signal?.aborted) throw signal.reason;
        return onEvent?.(event);
      }
    });
    const fixture: StudioWorkflowFixture = { workflow, app: {
      runWorkflow: (_workflow, input, options) => runner(options?.signal, options?.onEvent).run(workflow, { ...options, input }),
      resumeWorkflow: (_workflow, input, options) => runner(options.signal, options.onEvent).resume(workflow, { ...options, input }, options)
    } };
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"),
      ...(backend === "file" ? { runs: new FileWorkflowRunStore(path.join(dir, "runs.json")) } : {}) });
    cleanups.push(() => devStore.close());
    const started = await start(fixture, devStore);
    cleanups.push(gate.release);
    return { ...started, ...gate, devStore, stop: async () => {
      // close() aborts with StudioWorkerExited synchronously; only then let the model return.
      const closing = started.server.close();
      gate.release();
      await closing;
    } };
  };
}

async function interruptMetadataRun(server: { entered: Promise<void>; devStore: StudioDevStore; stop(): Promise<void> }, runId: string) {
  await server.entered;
  const entry = server.devStore.index.get(runId)!;
  expect(entry.status).toBe("running");
  expect(entry.lastCheckpointId).toBeDefined();
  expect(entry.checkpoints.at(-1)?.nextNodeIds).toContain("answer");
  await server.stop();
  expect(server.devStore.index.get(runId)?.status).toBe("interrupted");
  server.devStore.close();
}

describe.each([false, true])("Studio request metadata queued=%s", (queued) => {
  it.each(["running", "finished"] as const)("publishes only a2aTask in the %s public run view", async (phase) => {
    const gate = blocked();
    const { client, store } = await start(gate.fixture);
    try {
      const accepted = await client.run({ input: "hello", metadata: requestMetadata(), ...(queued ? { afterSeconds: 1 } : {}) }, { background: true });
      expect(accepted.status).toBe(queued ? "queued" : "running");
      await gate.entered;
      if (phase === "finished") { gate.release(); await client.join(accepted.id); }
      const view = await client.getRun(accepted.id);
      expect(view.status).toBe(phase === "running" ? "running" : "succeeded");
      expect(view.metadata).toEqual({ a2aTask: { label: "x" } });
      expect(view.metadata).not.toHaveProperty("other");
      if (!queued && phase === "running") expect(accepted.metadata).toEqual(view.metadata);
      if (phase === "finished") {
        const record = await store.get(accepted.id);
        expect(record?.metadata).toEqual({ a2aTask: { label: "x" } });
        // The whole request metadata still reaches execution input (Studio may add its own keys beside it).
        expect(record?.input.metadata).toMatchObject(requestMetadata());
      }
    } finally { gate.release(); }
  }, 30_000);
});

describe.each(["file", "sqlite"] as const)("Studio thread-copy request metadata with %s storage", (backend) => {
  it("renames copied thread and run ids inside the published projection of an index-only copy", async () => {
    const open = await recoveryStore(backend);
    const first = await open();
    const thread = await first.client.createThread();
    const accepted = await first.client.runOnThread(thread.id, {
      input: { question: "hello" }, metadata: { a2aTask: { contextId: thread.id, label: "original" } }
    }, { background: true });
    await first.entered;
    expect(await first.store.get(accepted.id)).toBeUndefined();
    await interruptMetadataRun(first, accepted.id);

    const reopened = await open();
    const copied = await reopened.client.copyThread(thread.id);
    const copyId = copied.runs[0]!.id;
    expect(await reopened.store.get(copyId)).toBeUndefined();
    // Like every other copied column and copiedRecord: the copy names its own thread, never the source's.
    expect((await reopened.client.getRun(copyId)).metadata).toEqual({ a2aTask: { contextId: copied.id, label: "original" } });
    expect((await reopened.client.getRun(accepted.id)).metadata).toEqual({ a2aTask: { contextId: thread.id, label: "original" } });
    reopened.release();
  }, 60_000);

  it("preserves published metadata when copying an interrupted task and continuing its copy", async () => {
    const open = await recoveryStore(backend);
    const original = { a2aTask: { label: "original" } };
    const first = await open();
    const thread = await first.client.createThread();
    const accepted = await first.client.runOnThread(thread.id, {
      input: { question: "hello" }, metadata: { ...original, other: { secret: 1 } }
    }, { background: true });
    await first.entered;
    expect(await first.store.get(accepted.id)).toBeUndefined();
    expect((await first.client.getRun(accepted.id)).metadata).toEqual(original);
    await interruptMetadataRun(first, accepted.id);

    const reopened = await open();
    expect(await reopened.store.get(accepted.id)).toBeUndefined();
    // Re-filter the saved projection on copy too, rather than copying unrelated persisted fields verbatim.
    reopened.devStore.sqlite.prepare("UPDATE studio_runs SET published_metadata_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...original, other: { secret: 1 } }), accepted.id);
    const source = await reopened.client.getRun(accepted.id);
    expect(source).toMatchObject({ status: "interrupted", metadata: original });
    const copied = await reopened.client.copyThread(thread.id);
    expect(copied.id).not.toBe(thread.id);
    expect(copied.runs).toHaveLength(1);
    const copyId = copied.runs[0]!.id;
    expect(copyId).not.toBe(accepted.id);
    expect(await reopened.store.get(copyId)).toBeUndefined();
    const view = await reopened.client.getRun(copyId);
    expect(view).toMatchObject({ status: "interrupted", lastCheckpointId: source.lastCheckpointId });
    // Soft checks reach Continue's first core save even when the index-only copy has lost its metadata.
    expect.soft(view.metadata).toEqual(source.metadata);
    const savedProjection = reopened.devStore.sqlite.prepare("SELECT published_metadata_json FROM studio_runs WHERE id = ?").get(copyId);
    expect.soft(JSON.parse(String(savedProjection?.published_metadata_json ?? "null"))).toEqual(original);
    expect(reopened.devStore.index.get(copyId)?.input.sessionId).toBe(copied.id);
    const continuing = await reopened.client.continueRun(copyId, {}, { background: true });
    await reopened.entered;
    expect.soft(continuing.metadata).toEqual(original);
    expect.soft((await reopened.client.getRun(copyId)).metadata).toEqual(original);
    reopened.release();
    const finished = await reopened.client.join(copyId);
    expect(finished.status).toBe("succeeded");
    const continuedMetadata = { ...original, source: "omega-studio-continue", resumedFromRunId: copyId,
      resumedFromCheckpointId: source.lastCheckpointId, workflowRunLineage: expect.any(Object) };
    expect.soft(finished.metadata).toEqual(continuedMetadata);
    expect.soft((await reopened.store.get(copyId))?.metadata).toEqual(continuedMetadata);
    expect(await reopened.store.get(accepted.id)).toBeUndefined();
    expect(await reopened.client.getRun(accepted.id)).toMatchObject({ status: "interrupted", metadata: original });
    await reopened.stop(); reopened.devStore.close();

    const stored = await open();
    expect.soft((await stored.client.getRun(copyId)).metadata).toEqual(continuedMetadata);
    expect.soft((await stored.store.get(copyId))?.metadata).toEqual(continuedMetadata);
  }, 30_000);

  it.each(["upgraded", "legacy"] as const)("copies an unpublished interrupted task from an %s index without adding metadata", async (schema) => {
    const open = await recoveryStore(backend);
    const first = await open();
    const thread = await first.client.createThread();
    const accepted = await first.client.runOnThread(thread.id, {
      input: { question: "hello" }, metadata: { other: { secret: 1 } }
    }, { background: true });
    await first.entered;
    expect(await first.store.get(accepted.id)).toBeUndefined();
    await interruptMetadataRun(first, accepted.id);

    const reopened = await open();
    const hasColumn = () => reopened.devStore.sqlite.prepare("PRAGMA table_info(studio_runs)").all()
      .some((column) => Object.hasOwn(column, "name") && column.name === "published_metadata_json");
    expect(hasColumn()).toBe(false);
    // The upgraded case models an index where another run already caused the lazy schema migration.
    if (schema === "upgraded") reopened.devStore.sqlite.exec("ALTER TABLE studio_runs ADD COLUMN published_metadata_json TEXT");
    expect(await reopened.client.getRun(accepted.id)).not.toHaveProperty("metadata");
    const copied = await reopened.client.copyThread(thread.id);
    expect(copied.runs).toHaveLength(1);
    const copyId = copied.runs[0]!.id;
    expect(copyId).not.toBe(accepted.id);
    expect(await reopened.store.get(copyId)).toBeUndefined();
    expect(await reopened.client.getRun(copyId)).not.toHaveProperty("metadata");
    expect(reopened.devStore.index.get(copyId)?.input.metadata).toEqual({ other: { secret: 1 } });
    reopened.release();
    expect((await reopened.client.continueRun(copyId)).status).toBe("succeeded");
    expect((await reopened.client.getRun(copyId)).metadata).not.toHaveProperty("a2aTask");
    expect((await reopened.store.get(copyId))?.metadata).not.toHaveProperty("a2aTask");
    expect((await reopened.store.get(copyId))?.metadata).not.toHaveProperty("other");
    expect(hasColumn()).toBe(schema === "upgraded");
  }, 30_000);
});

describe("Studio request metadata persistence and continuation", () => {
  it.each(["file", "sqlite"] as const)("preserves original metadata through interrupted %s attempts, reopening and Continue without promoting fork or resume input", async (backend) => {
    const open = await recoveryStore(backend);
    const original = { a2aTask: { label: "original" } };
    const first = await open();
    const accepted = await first.client.run({ input: { question: "hello" }, metadata: { ...original, other: { secret: 1 } } }, { background: true });
    await first.entered;
    const checkpointId = first.devStore.index.get(accepted.id)!.lastCheckpointId!;
    expect(await first.store.get(accepted.id)).toBeUndefined();
    expect((await first.client.getRun(accepted.id)).metadata).toEqual(original);
    await interruptMetadataRun(first, accepted.id);

    const reopened = await open();
    expect(await reopened.store.get(accepted.id)).toBeUndefined();
    const interrupted = await reopened.client.getRun(accepted.id);
    expect(interrupted).toMatchObject({ status: "interrupted", lastCheckpointId: checkpointId });
    // Soft checks let the same RED exercise both the index-only view and Continue's first core save.
    expect.soft(interrupted.metadata).toEqual(original);
    await expect(reopened.client.send("POST", `/studio/v1/runs/${accepted.id}/continue`, {
      checkpointId, metadata: { a2aTask: { label: "replacement" } }
    })).rejects.toMatchObject({ status: 400, code: "invalid_run" });
    expect.soft((await reopened.client.getRun(accepted.id)).metadata).toEqual(original);
    const continuing = await reopened.client.continueRun(accepted.id, { checkpointId }, { background: true });
    await reopened.entered;
    expect.soft(continuing.metadata).toEqual(original);
    expect.soft((await reopened.client.getRun(accepted.id)).metadata).toEqual(original);
    reopened.release();
    const finished = await reopened.client.join(accepted.id);
    expect(finished.status).toBe("succeeded");
    // Core adds its own continuation lineage, but no other request namespace may be published.
    const continuedMetadata = { ...original, source: "omega-studio-continue", resumedFromRunId: accepted.id,
      resumedFromCheckpointId: checkpointId, workflowRunLineage: expect.any(Object) };
    expect.soft(finished.metadata).toEqual(continuedMetadata);
    expect.soft((await reopened.store.get(accepted.id))?.metadata).toEqual(continuedMetadata);
    await reopened.stop(); reopened.devStore.close();

    // Forks/replays carry the parent's execution input, not its published task metadata, even after a crash.
    for (const edited of [false, true]) {
      const forkServer = await open();
      expect.soft((await forkServer.client.getRun(accepted.id)).metadata).toEqual(continuedMetadata);
      const fork = await forkServer.client.fork(accepted.id, { checkpointId,
        ...(edited ? { patch: [{ nodeId: "input", op: "replace" as const, path: "/question", value: "fork" }] } : {})
      }, { background: true });
      await forkServer.entered;
      expect(fork.plan.kind).toBe(edited ? "fork" : "replay");
      expect((await forkServer.client.getRun(fork.run.id)).metadata).toBeUndefined();
      expect(forkServer.devStore.index.get(fork.run.id)?.input.metadata?.a2aTask).toEqual(original.a2aTask);
      expect(await forkServer.store.get(fork.run.id)).toBeUndefined();
      await interruptMetadataRun(forkServer, fork.run.id);
      const recoveredFork = await open();
      expect((await recoveredFork.client.getRun(fork.run.id)).metadata).toBeUndefined();
      recoveredFork.release();
      expect((await recoveredFork.client.continueRun(fork.run.id)).status).toBe("succeeded");
      expect((await recoveredFork.store.get(fork.run.id))?.metadata).not.toHaveProperty("a2aTask");
      expect((await recoveredFork.client.getRun(fork.run.id)).metadata).not.toHaveProperty("other");
      await recoveredFork.stop(); recoveredFork.devStore.close();
    }

    // Resume rewrites index input; neither additive nor first-supplied a2aTask may become public on recovery.
    for (const publishOriginal of [true, false]) {
      const resumeServer = await open(true);
      const parked = await resumeServer.client.run({ input: { question: "hello" }, metadata: {
        ...(publishOriginal ? original : {}), other: { secret: 1 }
      } });
      expect(parked.status).toBe("waiting");
      if (publishOriginal) await expect(resumeServer.client.resume(parked.id, { checkpointId: parked.lastCheckpointId!,
        metadata: { a2aTask: { label: "replacement" }, workflowResumes: { answer: "go" } }
      })).rejects.toMatchObject({ status: 409, code: "invalid_run" });
      await resumeServer.client.resume(parked.id, { checkpointId: parked.lastCheckpointId!,
        metadata: { a2aTask: { resumeOnly: true }, workflowResumes: { answer: "go" } }
      }, { background: true });
      await resumeServer.entered;
      expect(resumeServer.devStore.index.get(parked.id)?.input.metadata?.a2aTask)
        .toEqual({ ...(publishOriginal ? original.a2aTask : {}), resumeOnly: true });
      await interruptMetadataRun(resumeServer, parked.id);
      const recoveredResume = await open(true);
      expect((await recoveredResume.client.getRun(parked.id)).metadata ?? {}).toEqual(publishOriginal ? original : {});
      recoveredResume.release();
      expect((await recoveredResume.client.continueRun(parked.id)).status).toBe("succeeded");
      const record = await recoveredResume.store.get(parked.id);
      expect(record?.metadata?.a2aTask).toEqual(publishOriginal ? original.a2aTask : undefined);
      expect(record?.metadata).not.toHaveProperty("other");
      expect((await recoveredResume.client.getRun(parked.id)).metadata?.a2aTask).toEqual(publishOriginal ? original.a2aTask : undefined);
      await recoveredResume.stop(); recoveredResume.devStore.close();
    }
  }, 60_000);

  it.each(["file", "sqlite"] as const)("keeps only published metadata after reopening the %s run store", async (backend) => {
    const dir = await mkdtemp(path.join(tmpdir(), "studio-request-metadata-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const open = async () => {
      const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"),
        ...(backend === "file" ? { runs: new FileWorkflowRunStore(path.join(dir, "runs.json")) } : {}) });
      cleanups.push(() => devStore.close());
      return { ...await start(outputFixture, devStore), devStore };
    };
    const first = await open();
    const created = await first.client.run({ input: "hello", metadata: requestMetadata() });
    expect(created.status).toBe("succeeded");
    await first.server.close(); first.devStore.close();
    const second = await open();
    const reopened = await second.client.getRun(created.id);
    expect(reopened).toMatchObject({ id: created.id, status: "succeeded" });
    expect(reopened.metadata).toEqual({ a2aTask: { label: "x" } });
    const record = await second.store.get(created.id);
    expect(record?.metadata).toEqual({ a2aTask: { label: "x" } });
    expect(record?.input.metadata).toEqual(requestMetadata());
  }, 30_000);

  it.each([undefined, { other: { secret: 1 } }] as Array<JsonObject | undefined>)("publishes no metadata without a2aTask: %j", async (metadata) => {
    const gate = blocked();
    const { client, store } = await start(gate.fixture);
    try {
      const accepted = await client.run({ input: "hello", ...(metadata === undefined ? {} : { metadata }) }, { background: true });
      await gate.entered;
      expect(accepted).not.toHaveProperty("metadata");
      expect(await client.getRun(accepted.id)).not.toHaveProperty("metadata");
      gate.release(); await client.join(accepted.id);
      expect(await client.getRun(accepted.id)).not.toHaveProperty("metadata");
      expect(await store.get(accepted.id)).not.toHaveProperty("metadata");
    } finally { gate.release(); }
  }, 30_000);

  it("preserves an explicit empty a2aTask namespace without publishing unrelated metadata", async () => {
    const { client, store } = await start(outputFixture);
    const created = await client.run({ input: "hello", metadata: { a2aTask: {}, other: { secret: 1 } } });
    expect(created.metadata).toEqual({ a2aTask: {} });
    expect((await store.get(created.id))?.metadata).toEqual({ a2aTask: {} });
  });

  it("keeps original a2aTask through refused replacement, live resume claim and completed resume", async () => {
    const gate = blocked(true);
    const { client, store } = await start(gate.fixture);
    const original = { label: "original" };
    try {
      const parked = await client.run({ input: "hello", metadata: { a2aTask: original, other: { secret: 1 } } });
      expect(parked.status).toBe("waiting");
      const checkpointId = parked.checkpoints.at(-1)!.id;
      await expect(client.resume(parked.id, { checkpointId,
        metadata: { a2aTask: { label: "replacement" }, workflowResumes: { answer: "go" } }
      })).rejects.toMatchObject({ status: 409, code: "invalid_run" });
      expect((await store.get(parked.id))?.metadata).toEqual({ a2aTask: original });
      // Additive resume context is legal input, but it must not replace or extend public task metadata.
      const resumed = await client.resume(parked.id, { checkpointId,
        metadata: { a2aTask: { resumeOnly: true }, workflowResumes: { answer: "go" } }
      }, { background: true });
      await gate.entered;
      expect(resumed.status).toBe("running");
      expect(resumed.metadata).toEqual({ a2aTask: original });
      expect((await client.getRun(parked.id)).metadata).toEqual({ a2aTask: original });
      const claimed = await store.get(parked.id);
      expect(claimed?.metadata?.a2aTask).toEqual(original);
      expect(claimed?.metadata?.workflowRunClaim).toBeDefined();
      gate.release(); await client.join(parked.id);
      const record = await store.get(parked.id);
      expect(record?.metadata?.a2aTask).toEqual(original);
      expect(record?.metadata).not.toHaveProperty("workflowRunClaim");
      expect(record?.input.metadata?.a2aTask).toEqual({ ...original, resumeOnly: true });
      expect((await client.getRun(parked.id)).metadata?.a2aTask).toEqual(original);
    } finally { gate.release(); }
  }, 30_000);

  it("does not publish a namespace first supplied by a resume request", async () => {
    const gate = blocked(true);
    const { client, store } = await start(gate.fixture);
    try {
      const parked = await client.run({ input: "hello" });
      const resumed = await client.resume(parked.id, { checkpointId: parked.checkpoints.at(-1)!.id,
        metadata: { a2aTask: { label: "resume-only" }, workflowResumes: { answer: "go" } }
      }, { background: true });
      await gate.entered;
      expect(resumed.metadata ?? {}).not.toHaveProperty("a2aTask");
      expect((await client.getRun(parked.id)).metadata ?? {}).not.toHaveProperty("a2aTask");
      gate.release(); await client.join(parked.id);
      expect((await store.get(parked.id))?.metadata ?? {}).not.toHaveProperty("a2aTask");
      expect((await client.getRun(parked.id)).metadata ?? {}).not.toHaveProperty("a2aTask");
    } finally { gate.release(); }
  }, 30_000);
});
