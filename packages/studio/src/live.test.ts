import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, type WorkflowRunStore } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { withStudioToken } from "@omega/studio-protocol";

// The server refuses API requests without its start token; tests start it with this one and send it.
const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const handles: StudioServerHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function delayed(store?: WorkflowRunStore) {
  const gate = deferred();
  const entered = deferred();
  const model = scriptedModel({ id: "controlled-local", turns: [async () => { entered.resolve(); await gate.promise; return "Deterministic result"; }] });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  const runStore = store ?? new InMemoryWorkflowRunStore();
  const server = await startStudioServer({ token: TOKEN, store: runStore, fixture: {
    workflow: { id: "delayed", name: "Controlled deferred model", nodes: [{ id: "answer", kind: "agent", config: { agentId: "agent" } }], edges: [] },
    runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Reply exactly", tools: [] }] }
  } });
  handles.push(server);
  return { server, store: runStore, gate, entered, model };
}

function post(url: string, async = true) {
  return fetch(url + "/studio/v1/runs", { method: "POST", headers: { "content-type": "application/json", ...(async ? { prefer: "respond-async" } : {}) }, body: JSON.stringify({ input: "hello" }) });
}

async function stream(url: string) {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal });
  const reader = response.body!.getReader();
  let text = "";
  const done = (async () => {
    try {
      while (true) { const chunk = await reader.read(); if (chunk.done) return; text += new TextDecoder().decode(chunk.value); }
    } catch (error) { if (!controller.signal.aborted) throw error; }
  })();
  void done.catch(() => undefined);
  return { response, done, text: () => text, abort: () => controller.abort() };
}

describe("real runner live transport (deterministic deferred model, no network provider)", () => {
  it("returns 202, serves running GET, and streams step.started before releasing the model; persists before complete", async () => {
    const base = new InMemoryWorkflowRunStore();
    const saving = deferred(); const saved = deferred();
    const store: WorkflowRunStore = {
      get: base.get.bind(base), list: base.list.bind(base),
      save: async (input) => { saving.resolve(); await saved.promise; return base.save(input); }
    };
    const { server, gate, entered, model } = await delayed(store);
    try {
      const response = await post(server.url);
      expect(response.status).toBe(202);
      const accepted = await response.json();
      expect(accepted).toMatchObject({ status: "running", endedAt: null, threadId: null });
      await entered.promise;
      const events = await stream(`${server.url}/studio/v1/runs/${accepted.id}/stream`);
      await vi.waitFor(() => expect(events.text()).toContain("event: workflow.step.started"));
      const running = await fetch(`${server.url}/studio/v1/runs/${accepted.id}`).then((res) => res.json());
      expect(running.status).toBe("running");
      expect(model.calls).toBe(1);
      expect(await base.get(accepted.id)).toBeUndefined();
      expect(events.text()).not.toContain("studio.end");
      gate.resolve(); await saving.promise;
      await vi.waitFor(() => expect(events.text()).toContain("workflow.finished"));
      expect(events.text()).not.toContain("studio.end");
      expect((await fetch(`${server.url}/studio/v1/runs/${accepted.id}`).then((r) => r.json())).status).toBe("running");
      saved.resolve(); await events.done;
      expect(events.text()).toContain("studio.end");
      expect((await base.get(accepted.id))?.status).toBe("succeeded");
      const ids = [...events.text().matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
      expect(ids).toEqual(ids.map((_, index) => index + 1));
    } finally { gate.resolve(); saved.resolve(); }
  });

  it("default sync POST waits for the same real model and returns the finished run (200)", async () => {
    const { server, gate, entered } = await delayed();
    let settled = false;
    const response = post(server.url, false).then((res) => { settled = true; return res; });
    try {
      await entered.promise;
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(settled).toBe(false);
    } finally { gate.resolve(); }
    const finished = await response;
    expect(finished.status).toBe(200);
    expect((await finished.json()).status).toBe("succeeded");
  });

  it("replay-to-live has no gap, and disconnected subscribers do not hold execution", async () => {
    const { server, gate, entered } = await delayed();
    try {
      const accepted = await post(server.url).then((r) => r.json()); await entered.promise;
      const first = await stream(`${server.url}/studio/v1/runs/${accepted.id}/stream`);
      await vi.waitFor(() => expect(first.text()).toContain("workflow.step.started"));
      first.abort(); await first.done;
      const second = await stream(`${server.url}/studio/v1/runs/${accepted.id}/stream`);
      gate.resolve(); await second.done;
      const ids = [...second.text().matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
      expect(ids).toEqual(ids.map((_, index) => index + 1));
      const stored = await fetch(`${server.url}/studio/v1/runs/${accepted.id}/stream`).then((r) => r.text());
      // The same events as the stored replay (the live stream marks the end of its stored part earlier).
      const eventFrames = (text: string) => text.split("\n\n").filter((frame) => frame.startsWith("id: "));
      expect(eventFrames(second.text())).toEqual(eventFrames(stored));
    } finally { gate.resolve(); }
  });

  it("save rejection emits studio.error (not completion); GET cannot look successful", async () => {
    const base = new InMemoryWorkflowRunStore();
    const { server, gate, entered } = await delayed({ get: base.get.bind(base), list: base.list.bind(base), save: async () => { throw new Error("disk full"); } });
    try {
      const accepted = await post(server.url).then((r) => r.json()); await entered.promise;
      const events = await stream(`${server.url}/studio/v1/runs/${accepted.id}/stream`);
      gate.resolve(); await events.done;
      expect(events.text()).toContain("studio.error"); expect(events.text()).toContain("disk full");
      expect(events.text()).not.toContain("studio.end");
      const failed = await fetch(`${server.url}/studio/v1/runs/${accepted.id}`);
      expect(failed.status).toBe(500);
      expect(await failed.json()).toMatchObject({ error: { code: "run_failed", message: "disk full" } });
    } finally { gate.resolve(); }
  });

  it("rejects bounded shutdown when an already-started store write cannot settle", async () => {
    const base = new InMemoryWorkflowRunStore();
    const saving = deferred(); const releaseSave = deferred(); const saved = deferred();
    const { server, gate } = await delayed({ get: base.get.bind(base), list: base.list.bind(base), save: async (input) => {
      saving.resolve(); await releaseSave.promise;
      const result = await base.save(input); saved.resolve(); return result;
    } });
    handles.splice(handles.indexOf(server), 1);
    try {
      await post(server.url);
      gate.resolve(); await saving.promise;
      const started = performance.now();
      await expect(server.close()).rejects.toThrow("shutdown incomplete");
      expect(performance.now() - started).toBeLessThan(3000);
      // The already-started write is not falsely claimed cancelled and is still observed.
      releaseSave.resolve(); await saved.promise;
    } finally { gate.resolve(); releaseSave.resolve(); }
  });

  // A stop of omega dev is a worker exit from the run's point of view (active-runs.ts abort): the run is not failed, it
  // is interrupted with the reason said, kept in the durable store, and Continue finishes it after a restart.
  it("bounded close interrupts a blocked sync request: the run is kept Interrupted with its reason, and after a restart Continue finishes it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "studio-live-close-"));
    const location = path.join(dir, "studio.sqlite");
    const workflow = { id: "delayed", name: "Controlled deferred model", nodes: [{ id: "answer", kind: "agent" as const, config: { agentId: "agent" } }], edges: [] };
    const agents = (id: string) => [{ id: "agent", name: "Agent", model: id, instructions: "Reply exactly", tools: [] }];
    const gate = deferred(); const entered = deferred();
    const blocked = scriptedModel({ id: "controlled-local", turns: [async () => { entered.resolve(); await gate.promise; return "Late result"; }] });
    const first = await StudioDevStore.open({ location });
    const server = await startStudioServer({ token: TOKEN, devStore: first, fixture: {
      workflow, runnerOptions: { runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(blocked) }), agents: agents(blocked.id) }
    } });
    const response = post(server.url, false);
    try {
      await entered.promise;
      const started = performance.now();
      const closing = server.close();
      expect(server.close()).toBe(closing);
      await closing;
      expect(performance.now() - started).toBeLessThan(2500);
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // The sync caller is told the run was interrupted, in words, never that it succeeded or failed.
      const answered = await response;
      expect(answered.status).toBe(503);
      const said = await answered.json() as { error: { code: string; message: string } };
      expect(said.error.code).toBe("worker_exited");
      expect(said.error.message).toMatch(/stopped with omega dev; the run is interrupted and Continue finishes it from its last checkpoint\.$/);
    } finally { gate.resolve(); first.close(); }

    // omega dev starts again on the same store: the run is there, Interrupted, and Continue finishes it.
    const answer = scriptedModel({ id: "controlled-local", turns: ["Deterministic result"] });
    const second = await StudioDevStore.open({ location });
    const again = await startStudioServer({ token: TOKEN, devStore: second, fixture: {
      workflow, runnerOptions: { runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(answer) }), agents: agents(answer.id) }
    } });
    try {
      const listed = (await (await fetch(`${again.url}/studio/v1/runs`)).json()).runs as Array<{ id: string; status: string; lastCheckpointId?: string }>;
      expect(listed).toHaveLength(1);
      const run = listed[0]!;
      expect(run.status).toBe("interrupted");
      expect(typeof run.lastCheckpointId).toBe("string");
      const continued = await fetch(`${again.url}/studio/v1/runs/${run.id}/continue`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ checkpointId: run.lastCheckpointId })
      });
      expect(continued.status).toBe(200);
      expect(await continued.json()).toMatchObject({ id: run.id, status: "succeeded" });
    } finally {
      await again.close(); second.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
