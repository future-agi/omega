// Real-route integration: no vi.mock, no imported test helpers, real runner/registry/followers/SQLite.
// The function model is deterministic and local. This file is intentionally separate from mock units.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  openStudioEventStream, StudioClient, StudioSseParser, withStudioToken,
  type StudioRunStatus, type StudioSseFrame
} from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle, type StudioWorkflowFixture } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const workflow: AgentWorkflow = {
  id: "thread-continuation", name: "Thread continuation", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "review", kind: "approval", config: { approvalId: "release", reason: "Review the answer" } },
    { id: "answer", kind: "agent", config: { agentId: "agent" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.answer.content" } }
  ],
  edges: [
    { id: "input-review", source: "input", target: "review" },
    { id: "review-answer", source: "review", target: "answer" },
    { id: "answer-final", source: "answer", target: "final" }
  ]
};

function gate() {
  let release!: () => void;
  let entered!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const model = functionModel({
    id: "thread-continuation-function-deterministic",
    respond: async () => { entered(); await opened; return "continued answer"; }
  });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  const fixture: StudioWorkflowFixture = {
    workflow,
    runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] }
  };
  return { fixture, model, started, release };
}

// A failure watchdog, never a sleep/synchronization mechanism. Successful waits resolve on the exact
// event or EOF. Missing progress rejects below Vitest's unchanged default timeout so finally can drain.
const PROGRESS_DEADLINE_MS = 1_500;
async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Missing progress: ${label}`)), PROGRESS_DEADLINE_MS);
      })
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

async function start() {
  const gated = gate();
  const dir = await mkdtemp(path.join(tmpdir(), "omega-thread-continuation-"));
  try {
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    try {
      const server = await startStudioServer({ fixture: gated.fixture, devStore });
      return {
        server, devStore, gated, client: new StudioClient({ baseUrl: server.url, token: server.token }),
        close: async () => {
          gated.release();
          try { await server.close(); }
          finally { try { devStore.close(); } finally { await rm(dir, { recursive: true, force: true }); } }
        }
      };
    } catch (error) { devStore.close(); throw error; }
  } catch (error) { gated.release(); await rm(dir, { recursive: true, force: true }); throw error; }
}

function observeThread(server: StudioServerHandle, threadId: string) {
  const frames: StudioSseFrame[] = [];
  const waiters = new Set<{ match: (frame: StudioSseFrame) => boolean; resolve: (frame: StudioSseFrame) => void; reject: (error: Error) => void }>();
  let requests = 0;
  let settled = false;
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure = error;
    for (const waiter of [...waiters]) waiter.reject(error);
    waiters.clear();
  };
  const stream = openStudioEventStream({
    url: `${server.url}/studio/v1/threads/${encodeURIComponent(threadId)}/stream`,
    token: server.token,
    // Count actual HTTP stream requests, not just client objects. A reconnect must not repair this test.
    fetch: (input, init) => { requests += 1; return globalThis.fetch(input, init); },
    isTerminal: () => false,
    maxReconnects: 0,
    idleTimeoutMs: 0,
    onFrame: (frame) => {
      frames.push(frame);
      for (const waiter of [...waiters]) if (waiter.match(frame)) { waiters.delete(waiter); waiter.resolve(frame); }
    }
  });
  void stream.done.then(
    () => { settled = true; fail(new Error("Thread connection ended before the expected frame")); },
    (error: unknown) => { settled = true; fail(error instanceof Error ? error : new Error(String(error))); }
  );
  const until = async (match: (frame: StudioSseFrame) => boolean, label: string) => {
    const existing = frames.find(match);
    if (existing !== undefined) return existing;
    if (failure !== undefined) throw failure;
    let waiter!: { match: typeof match; resolve: (frame: StudioSseFrame) => void; reject: (error: Error) => void };
    const promise = new Promise<StudioSseFrame>((resolve, reject) => { waiter = { match, resolve, reject }; waiters.add(waiter); });
    try { return await bounded(promise, label); }
    finally { waiters.delete(waiter); }
  };
  return {
    frames,
    requests: () => requests,
    settled: () => settled,
    replayed: () => until((frame) => frame.event === "studio.replayed", "initial thread replay marker"),
    end: (runId: string, status: StudioRunStatus) => until((frame) => {
      if (frame.event !== "studio.end") return false;
      const data = JSON.parse(frame.data) as { runId: string; status: string };
      return data.runId === runId && data.status === status;
    }, `thread ${runId} studio.end(${status}) on its original connection`),
    close: async () => {
      fail(new Error("Test closed its thread observer"));
      stream.close();
      await Promise.allSettled([stream.done]);
    }
  };
}

async function readClosedRun(server: StudioServerHandle, runId: string, mode: boolean): Promise<StudioSseFrame[]> {
  const controller = new AbortController();
  try {
    const response = await bounded(globalThis.fetch(
      `${server.url}/studio/v1/runs/${encodeURIComponent(runId)}/stream${mode ? "?streamMode=values,updates" : ""}`,
      withStudioToken(server.token, { signal: controller.signal })
    ), "run stream HTTP headers");
    expect(response.status).toBe(200);
    // Do not use StudioClient.streamRun.done as proof of server EOF: its terminal-frame detector
    // cancels the reader itself and could conceal a server that accidentally stayed open.
    const text = await bounded(response.text(), `${mode ? "mode" : "raw"} run stream server EOF`);
    const frames: StudioSseFrame[] = [];
    new StudioSseParser((frame) => frames.push(frame)).push(text);
    return frames;
  } finally { controller.abort(); }
}

const approve = (checkpointId: string) => ({ checkpointId, approval: { nodeId: "review", approved: true } });

describe("thread continuation over real same-server routes", () => {
  it("R20-RED-02 one thread connection carries waiting resume paused Continue to completion", async () => {
    const h = await start();
    let observer: ReturnType<typeof observeThread> | undefined;
    try {
      const thread = await h.client.createThread({ entryId: workflow.id });
      const waiting = await h.client.runOnThread(thread.id, { input: "go", breakpoints: { before: ["final"] } });
      expect(waiting.status).toBe("waiting");
      expect(waiting.lastCheckpointId).toEqual(expect.any(String));
      const runId = waiting.id;
      observer = observeThread(h.server, thread.id);
      await observer.end(runId, "waiting"); // The old follower has actually ended, not merely a parked GET.
      await observer.replayed();
      const waitingCount = h.devStore.events.count(runId);
      const accepted = await h.client.resume(runId, approve(waiting.lastCheckpointId!), { background: true });
      expect(accepted).toMatchObject({ id: runId, status: "running" });
      await bounded(h.gated.started, "deterministic model entered after approval");
      h.gated.release();
      const paused = await h.client.join(runId);
      expect(paused).toMatchObject({ id: runId, status: "paused", pause: { kind: "breakpoint", before: ["final"] } });
      expect(h.devStore.events.count(runId)).toBeGreaterThan(waitingCount);
      await observer.end(runId, "paused"); // RED on the bound base: no new link wakes the original stream.
      const pausedCount = h.devStore.events.count(runId);
      const completed = await h.client.continueRun(runId, { checkpointId: paused.lastCheckpointId! });
      expect(completed).toMatchObject({ id: runId, status: "succeeded", output: "continued answer" });
      await observer.end(runId, "succeeded");
      expect(h.devStore.events.count(runId)).toBeGreaterThan(pausedCount);
      expect(h.gated.model.calls).toBe(1); // Continue executes final, not the already completed answer node.
      expect(h.devStore.threads.runsOf(thread.id)).toEqual([runId]); // No extra run or second thread link.
      const events = observer.frames.filter((frame) => frame.id !== undefined);
      const durable = h.devStore.events.list(runId);
      expect(events.map((frame) => frame.id)).toEqual(durable.map((item) => `${runId}:${item.seq}`));
      expect(events.map((frame) => JSON.parse(frame.data))).toEqual(durable.map((item) => ({ runId, seq: item.seq, event: item.event })));
      expect(new Set(events.map((frame) => frame.id)).size).toBe(events.length);
      expect(observer.frames.filter((frame) => frame.event === "studio.replayed")).toHaveLength(1);
      expect(observer.frames.filter((frame) => frame.event === "studio.end").map((frame) => JSON.parse(frame.data).status)).toEqual([
        "waiting", "paused", "succeeded"
      ]);
      expect(observer.frames.filter((frame) => frame.event === "studio.error")).toHaveLength(0);
      expect(observer.requests()).toBe(1);
      expect(observer.settled()).toBe(false); // A thread connection, unlike a run connection, remains open.
    } finally {
      h.gated.release();
      try { await observer?.close(); } finally { await h.close(); }
    }
  });

  it("R20-CONTROL-10 raw and mode run streams close at waiting paused and succeeded ends", async () => {
    const h = await start();
    h.gated.release();
    try {
      const thread = await h.client.createThread({ entryId: workflow.id });
      const waiting = await h.client.runOnThread(thread.id, { input: "go", breakpoints: { before: ["final"] } });
      const check = async (status: StudioRunStatus) => {
        for (const mode of [false, true]) {
          const frames = await readClosedRun(h.server, waiting.id, mode);
          expect(frames.at(-1)?.event).toBe("studio.end");
          expect(JSON.parse(frames.at(-1)!.data)).toMatchObject({ runId: waiting.id, status });
          expect(frames.filter((frame) => frame.event === "studio.replayed")).toHaveLength(1);
          expect(frames.filter((frame) => frame.event === "studio.end")).toHaveLength(1);
          const ids = frames.filter((frame) => frame.id !== undefined).map((frame) => Number(frame.id));
          expect(ids.every((seq, index) => Number.isInteger(seq) && seq > (ids[index - 1] ?? 0))).toBe(true);
          if (!mode) expect(ids).toEqual(h.devStore.events.list(waiting.id).map((item) => item.seq));
        }
      };
      expect(waiting.status).toBe("waiting");
      await check("waiting");
      const paused = await h.client.resume(waiting.id, approve(waiting.lastCheckpointId!));
      expect(paused).toMatchObject({ id: waiting.id, status: "paused" });
      await check("paused");
      const done = await h.client.continueRun(waiting.id, { checkpointId: paused.lastCheckpointId! });
      expect(done).toMatchObject({ id: waiting.id, status: "succeeded" });
      await check("succeeded");
    } finally { h.gated.release(); await h.close(); }
  });
});
