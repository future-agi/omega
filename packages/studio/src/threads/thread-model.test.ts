import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openStudioSqlite } from "../store/sqlite.js";
import * as threads from "./thread-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const DEFAULT = "support-function-deterministic";
const ALTERNATIVE = "registered:thread-alternative";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-thread-model-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project, modules } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const app = modules.get("support")!.app as core.OmegaApp;
  const alternative = functionModel({ id: ALTERNATIVE, stream: true, respond: () => ({ content: "Thread reply" }) });
  app.runtime.providers.register(alternative);
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  const token = "studio_thread_model_test_000000000000000000";
  const server = await startStudioServer({ project, devStore: store, token });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token }), store, location, alternative, app };
}

async function accepted<T>(promise: Promise<T>): Promise<T> {
  await expect(promise).resolves.toBeDefined();
  return promise;
}

async function refusal(promise: Promise<unknown>) {
  const error: unknown = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

// Request variables intentionally allow this file to compile against the old optional-field types too.
describe("S4b persisted thread model", { timeout: 30_000 }, () => {
  it("PATCH persists the model and the next run beats the default preset with source thread", async () => {
    const { api, store, alternative, app } = await serve();
    await api.createPreset("support", { name: "Original default", config: { model: DEFAULT }, default: true });
    const thread = await api.createThread({ entryId: "support" });
    const patch: { name?: string; model: string } = { model: ALTERNATIVE };
    expect(await accepted(api.updateThread(thread.id, patch))).toMatchObject({ model: ALTERNATIVE });
    expect(store.threads.get(thread.id)).toMatchObject({ model: ALTERNATIVE });
    expect((await api.listThreads()).threads.find((item) => item.id === thread.id)).toMatchObject({ model: ALTERNATIVE });
    const run = await api.runOnThread(thread.id, { input: "hello" });
    expect(run).toMatchObject({ status: "succeeded", output: "Thread reply", model: { effective: ALTERNATIVE, source: "thread" } });
    expect(run.model).not.toHaveProperty("requested");
    expect(alternative.calls).toBe(1);
    expect(app.getAgent("support").model).toBe(DEFAULT);
  });

  it("POST accepts a model and a request model overrides it without changing the thread", async () => {
    const { api, alternative } = await serve();
    const create = { entryId: "support", model: ALTERNATIVE };
    const thread = await accepted(api.createThread(create));
    expect(thread).toMatchObject({ model: ALTERNATIVE });
    const run = await api.runOnThread(thread.id, { input: "hello", model: DEFAULT });
    expect(run).toMatchObject({ status: "succeeded", model: { requested: DEFAULT, effective: DEFAULT, source: "run" } });
    expect(alternative.calls).toBe(0);
    expect(await api.getThread(thread.id)).toMatchObject({ model: ALTERNATIVE });
  });

  it("PATCH null clears to preset or agent and unrelated patches keep the selection", async () => {
    const { api, store } = await serve();
    const create = { entryId: "support", model: ALTERNATIVE };
    const thread = await accepted(api.createThread(create));
    expect(await api.updateThread(thread.id, { name: "Renamed" })).toMatchObject({ model: ALTERNATIVE });
    const clear: { name?: string; model: null } = { model: null };
    expect(await api.updateThread(thread.id, clear)).toMatchObject({ model: null });
    expect(store.threads.get(thread.id)).toMatchObject({ model: null });
    await api.createPreset("support", { name: "Alternative preset", config: { model: ALTERNATIVE }, default: true });
    expect(await api.runOnThread(thread.id, { input: "hello" })).toMatchObject({ model: { effective: ALTERNATIVE, source: "preset" } });
    expect(await api.runOnThread(thread.id, { input: "hello", preset: null })).toMatchObject({ model: { effective: DEFAULT, source: "agent" } });
  });

  it("unknown PATCH returns 400 model_unknown and persists none of the update", async () => {
    const { api, store } = await serve();
    const thread = await api.createThread({ entryId: "support", name: "Original" });
    const before = store.threads.get(thread.id);
    const patch = { name: "Must not persist", metadata: { changed: true }, model: "missing:thread-model" };
    const error = await refusal(api.updateThread(thread.id, patch));
    expect([error.status, error.code]).toEqual([400, "model_unknown"]);
    expect(store.threads.get(thread.id)).toEqual(before);
    expect((await api.getThread(thread.id)).runCount).toBe(0);
  });

  it("unknown POST returns model_unknown without creating a thread", async () => {
    const { api } = await serve();
    const create = { entryId: "support", model: "missing:thread-model" };
    const error = await refusal(api.createThread(create));
    expect([error.status, error.code]).toEqual([400, "model_unknown"]);
    expect((await api.listThreads()).threads).toHaveLength(0);
  });

  it("unavailable PATCH uses the same configured-model validation and leaves the row unchanged", async () => {
    const { api, store } = await serve();
    const thread = await api.createThread({ entryId: "support" });
    const before = store.threads.get(thread.id);
    const configured = core.configuredModels;
    vi.spyOn(core, "configuredModels").mockImplementation((registry) => configured(registry).map((model) =>
      model.id === ALTERNATIVE ? { ...model, available: false, reason: "provider_unavailable" as const } : model));
    const patch = { name: "Rejected", model: ALTERNATIVE };
    const error = await refusal(api.updateThread(thread.id, patch));
    expect([error.status, error.code]).toEqual([422, "model_unavailable"]);
    expect(store.threads.get(thread.id)).toEqual(before);
  });

  it("revalidates a stored selection before queueing or interrupting", async () => {
    const { api } = await serve();
    const create = { entryId: "support", model: ALTERNATIVE };
    const thread = await accepted(api.createThread(create));
    const waiting = await api.runOnThread(thread.id, { input: "first", afterSeconds: 3600 }, { background: true });
    const configured = core.configuredModels;
    vi.spyOn(core, "configuredModels").mockImplementation((registry) => configured(registry).filter((model) => model.id !== ALTERNATIVE));
    const error = await refusal(api.runOnThread(thread.id, { input: "second", multitaskStrategy: "interrupt" }));
    expect([error.status, error.code]).toEqual([400, "model_unknown"]);
    expect(await api.getRun(waiting.id)).toMatchObject({ status: "queued", model: { effective: ALTERNATIVE, source: "thread" } });
    expect((await api.getThread(thread.id)).runCount).toBe(1);
  });

  it("a running run keeps its frozen model and chat uses the changed model next", async () => {
    const { api, alternative } = await serve();
    const create = { entryId: "support", model: ALTERNATIVE };
    const thread = await accepted(api.createThread(create));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const stream = alternative.stream!.bind(alternative);
    alternative.stream = async function* (request) { await gate; yield* stream(request); };
    try {
      const running = await api.runOnThread(thread.id, { input: "first" }, { background: true });
      expect(await api.getRun(running.id)).toMatchObject({ status: "running", model: { effective: ALTERNATIVE, source: "thread" } });
      const patch = { name: "Changed", model: DEFAULT };
      await api.updateThread(thread.id, patch);
      release();
      expect(await api.join(running.id)).toMatchObject({ status: "succeeded", output: "Thread reply", model: { effective: ALTERNATIVE, source: "thread" } });
      expect(await api.sendChatMessage(thread.id, { message: "next" })).toMatchObject({ status: "succeeded", model: { effective: DEFAULT, source: "thread" } });
    } finally { release(); }
  });

  it("a queued run keeps its admitted model after PATCH changes the thread", async () => {
    const { api, store } = await serve();
    const create = { entryId: "support", model: ALTERNATIVE };
    const thread = await accepted(api.createThread(create));
    const queued = await api.runOnThread(thread.id, { input: "hello", afterSeconds: 3600 }, { background: true });
    const patch = { name: "Changed", model: DEFAULT };
    await api.updateThread(thread.id, patch);
    expect(await api.getRun(queued.id)).toMatchObject({ status: "queued", model: { effective: ALTERNATIVE, source: "thread" } });
    expect(store.index.get(queued.id)?.input.metadata?.studioModel).toMatchObject({ effective: ALTERNATIVE, source: "thread" });
  });

  it("reopening the SQLite store retains the thread model", async () => {
    const { api, location } = await serve();
    const create = { entryId: "support", model: ALTERNATIVE };
    const thread = await accepted(api.createThread(create));
    const reopened = await StudioDevStore.open({ location });
    try { expect(reopened.threads.get(thread.id)).toMatchObject({ model: ALTERNATIVE }); }
    finally { reopened.close(); }
  });

  it("copy persists the selected model for its next run and subsequent model changes stay independent", async () => {
    const { api, store, location } = await serve();
    await api.createPreset("support", { name: "Copy fallback", config: { model: DEFAULT }, default: true });
    const create = { entryId: "support", model: ALTERNATIVE };
    const original = await accepted(api.createThread(create));
    await api.runOnThread(original.id, { input: "original" });
    const copy = await api.copyThread(original.id, { name: "Independent copy" });
    expect(copy).toMatchObject({ model: ALTERNATIVE });
    expect(copy.id).not.toBe(original.id);
    expect(store.threads.get(copy.id)).toMatchObject({ model: ALTERNATIVE });
    const reopened = await StudioDevStore.open({ location });
    try { expect(reopened.threads.get(copy.id)).toMatchObject({ model: ALTERNATIVE }); }
    finally { reopened.close(); }
    expect(await api.runOnThread(copy.id, { input: "copy" })).toMatchObject({
      status: "succeeded", output: "Thread reply", model: { effective: ALTERNATIVE, source: "thread" }
    });
    const changeOriginal: { name?: string; model: string } = { model: DEFAULT };
    await api.updateThread(original.id, changeOriginal);
    expect(await api.getThread(copy.id)).toMatchObject({ model: ALTERNATIVE });
    expect(store.threads.get(copy.id)).toMatchObject({ model: ALTERNATIVE });
    expect(await api.runOnThread(copy.id, { input: "copy after original changed" })).toMatchObject({
      status: "succeeded", output: "Thread reply", model: { effective: ALTERNATIVE, source: "thread" }
    });
    const clearCopy: { name?: string; model: null } = { model: null };
    expect(await api.updateThread(copy.id, clearCopy)).toMatchObject({ model: null });
    expect(store.threads.get(copy.id)).toMatchObject({ model: null });
    expect(await api.getThread(original.id)).toMatchObject({ model: DEFAULT });
    expect(store.threads.get(original.id)).toMatchObject({ model: DEFAULT });
    expect(await api.runOnThread(original.id, { input: "original after copy cleared" })).toMatchObject({
      status: "succeeded", model: { effective: DEFAULT, source: "thread" }
    });
    expect(await api.runOnThread(copy.id, { input: "copy fallback" })).toMatchObject({
      status: "succeeded", model: { effective: DEFAULT, source: "preset" }
    });
  });

  it("old thread rows migrate to model null and repeated setup preserves selections", async () => {
    const db = await openStudioSqlite(":memory:");
    try {
      db.exec(`CREATE TABLE studio_threads (id TEXT PRIMARY KEY, entry_id TEXT, name TEXT NOT NULL,
        metadata_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO studio_threads VALUES ('legacy', 'support', 'Old thread', '{}', 'before', 'before');`);
      threads.setupThreadSchema(db);
      const store = new threads.StudioThreadStore(db);
      expect(store.get("legacy")).toMatchObject({ id: "legacy", model: null });
      const patch = { name: "Selected", model: ALTERNATIVE };
      expect(store.update("legacy", patch, "after")).toBe(true);
      threads.setupThreadSchema(db);
      expect(store.get("legacy")).toMatchObject({ model: ALTERNATIVE });
      const clear = { name: "Cleared", model: null };
      store.update("legacy", clear, "later");
      expect(store.get("legacy")).toMatchObject({ model: null });
    } finally { db.close(); }
  });
});
