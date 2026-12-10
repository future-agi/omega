// Threads, runs, idempotency, cancel, state, history and streams over the real HTTP routes in one process:
// the real runner and Studio's SQLite dev store, through the browser-safe client. Workflows without agents
// run with no model; the `gated` entry's agent uses a function model (deterministic) gated by the test.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioSseFrame } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const parking: AgentWorkflow = {
  id: "parking", name: "Parking", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "reply", kind: "wait", config: { resumeKey: "answer" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "reply" }, { id: "b", source: "reply", target: "final" }]
};
const gatedFlow: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A function model (deterministic) whose first call waits until the test releases it. */
function gate() {
  let release!: () => void;
  let entered!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const model = functionModel({ id: "threads-gated-deterministic", respond: async () => { entered(); await opened; return "answered"; } });
  return { model, started, release };
}

async function start(heartbeatMs = 15_000) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-threads-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const gated = gate();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(gated.model) });
  const agents = [{ id: "agent", name: "Agent", model: gated.model.id, instructions: "Answer", tools: [] }];
  const entry = (id: string, workflow: AgentWorkflow, runnerOptions = {}) => ({
    id, kind: "workflow", label: id, source: { module: `./${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, runnerOptions } }
  });
  const project: StudioProject = {
    name: "threads-test", root: dir, source: "manifest", secretValues: [],
    entries: [entry("echo", echo), entry("parking", parking), entry("gated", gatedFlow, { runtime, agents })]
  };
  const server: StudioServerHandle = await startStudioServer({ project, devStore, heartbeatMs });
  cleanups.push(async () => { gated.release(); await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  return { server, devStore, gated, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe("Studio threads and runs (no model, and a function model (deterministic))", () => {
  it("two threads keep their own runs; status is derived from them; search, filter and sort work on derived values", async () => {
    const { client } = await start();
    const alpha = await client.createThread({ entryId: "echo", name: "alpha", metadata: { team: "a" } });
    const beta = await client.createThread({ entryId: "parking", name: "beta", metadata: { team: "b" } });
    expect(alpha).toMatchObject({ status: "idle", runCount: 0, lastRunId: null });
    const ran = await client.runOnThread(alpha.id, { input: "one" });
    const ran2 = await client.runOnThread(alpha.id, { input: "two" });
    const parked = await client.runOnThread(beta.id, { input: "three" });
    expect([ran.status, ran.threadId, ran.entryId, parked.status]).toEqual(["succeeded", alpha.id, "echo", "waiting"]);
    expect((await client.threadRuns(alpha.id)).runs.map((run) => run.id)).toEqual([ran2.id, ran.id]);
    expect((await client.threadRuns(beta.id)).runs.map((run) => run.id)).toEqual([parked.id]);
    expect(await client.getThread(beta.id)).toMatchObject({ status: "waiting", runCount: 1, lastRunId: parked.id, lastRunStatus: "waiting" });
    const names = async (query: Record<string, string>) => (await client.listThreads(query)).threads.map((thread) => thread.name);
    expect(await names({ status: "waiting" })).toEqual(["beta"]);
    expect(await names({ search: "ALPH" })).toEqual(["alpha"]);
    expect(await names({ metadata: JSON.stringify({ team: "b" }) })).toEqual(["beta"]);
    expect(await names({ entry: "echo" })).toEqual(["alpha"]);
    expect(await names({ sort: "name" })).toEqual(["alpha", "beta"]);
    expect(await names({ sort: "name", order: "desc", limit: "1" })).toEqual(["beta"]);
    expect((await client.listThreads({ limit: "1" })).nextOffset).toBe(1);
    expect((await client.updateThread(alpha.id, { name: "alpha 2" })).name).toBe("alpha 2");
    expect((await refusal(client.runOnThread(alpha.id, { entry: "parking", input: 1 }))).status).toBe(400);
    expect((await refusal(client.getThread("no-such-thread"))).code).toBe("thread_not_found");
  });

  it("a stateless run returns output and creates no thread; the same Idempotency-Key returns the same run", async () => {
    const { client } = await start();
    const before = (await client.listThreads()).total;
    const run = await client.run({ entry: "echo", input: { ask: 1 } }, { idempotencyKey: "same-key" });
    expect(run).toMatchObject({ status: "succeeded", threadId: null, entryId: "echo", output: { ask: 1 } });
    expect((await client.listThreads()).total).toBe(before);
    const again = await client.run({ entry: "echo", input: { ask: 1 } }, { idempotencyKey: "same-key" });
    expect(again.id).toBe(run.id);
    expect((await client.listRuns()).runs.filter((item) => item.entryId === "echo")).toHaveLength(1);
    expect((await refusal(client.run({ entry: "echo", input: { ask: 2 } }, { idempotencyKey: "same-key" }))).status).toBe(422);
    const thread = await client.createThread({ name: "keyed" }, "thread-key");
    expect((await client.createThread({ name: "keyed" }, "thread-key")).id).toBe(thread.id);
    expect((await client.listThreads()).total).toBe(before + 1);
  });

  it("function model (deterministic): a busy thread refuses delete; cancel ends its run cancelled with its checkpoints and no final step", async () => {
    const { client, gated } = await start();
    const thread = await client.createThread({ entryId: "gated" });
    const run = await client.runOnThread(thread.id, { input: "q" }, { background: true });
    await gated.started;
    expect((await client.getThread(thread.id)).status).toBe("busy");
    expect((await refusal(client.deleteThread(thread.id))).code).toBe("thread_busy");
    const cancelled = await client.cancel(run.id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.steps.map((step) => step.nodeId)).not.toContain("final");
    const checkpoints = await client.checkpoints(run.id);
    expect(checkpoints.items.some((item) => item.checkpoint.phase === "after_superstep" && item.checkpoint.completedNodeIds.includes("input"))).toBe(true);
    expect((await client.getThread(thread.id)).status).toBe("idle");
    expect((await client.cancel(run.id)).status).toBe("cancelled");
    const deleted = await client.deleteThread(thread.id);
    expect(deleted).toEqual({ threadId: thread.id, deletedRunIds: [run.id], keptRunIds: [] });
    expect((await refusal(client.getRun(run.id))).status).toBe(404);
  });

  it("cancels a run paused at a breakpoint at once; its waiting record stays claimed so nothing resumes it", async () => {
    const { client, devStore } = await start();
    const paused = await client.run({ entry: "echo", input: 1, breakpoints: { before: ["final"] } });
    expect(paused.status).toBe("paused");
    expect((await client.cancel(paused.id)).status).toBe("cancelled");
    expect((await devStore.runs.get(paused.id))?.metadata).toHaveProperty("workflowRunClaim");
    expect((await client.listRuns()).runs.find((item) => item.id === paused.id)?.status).toBe("cancelled");
    const done = await client.run({ entry: "echo", input: 2 });
    expect((await refusal(client.cancel(done.id))).code).toBe("run_not_cancellable");
  });

  it("state is the last checkpoint's; history is newest first and pages with before; thread state is the newest run's", async () => {
    const { client } = await start();
    const thread = await client.createThread({ entryId: "echo" });
    const first = await client.runOnThread(thread.id, { input: "a" });
    const second = await client.runOnThread(thread.id, { input: "b" });
    const state = await client.runState(second.id);
    expect(state).toMatchObject({ runId: second.id, threadId: thread.id, status: "succeeded", checkpointId: second.checkpoints.at(-1)!.id, output: "b" });
    expect((await client.threadState(thread.id)).runId).toBe(second.id);
    const all = await client.threadHistory(thread.id, { limit: 200 });
    expect(all.order).toBe("newest_first");
    expect(all.items.map((item) => item.checkpoint.id)).toEqual([
      ...[...second.checkpoints].reverse().map((cp) => cp.id), ...[...first.checkpoints].reverse().map((cp) => cp.id)
    ]);
    const page1 = await client.threadHistory(thread.id, { limit: 1 });
    const page2 = await client.threadHistory(thread.id, { limit: 1, before: page1.before! });
    expect([page1.items[0]!.checkpoint.id, page2.items[0]!.checkpoint.id]).toEqual(all.items.slice(0, 2).map((item) => item.checkpoint.id));
    const one = await client.checkpoint(first.id, first.checkpoints[0]!.id);
    expect(one).toMatchObject({ runId: first.id, threadId: thread.id, checkpoint: { id: first.checkpoints[0]!.id } });
  });

  it("a run stream resumes after Last-Event-ID; a thread stream carries two runs with run-qualified ids and heartbeats", async () => {
    const { client, server } = await start(40);
    const thread = await client.createThread({ entryId: "echo" });
    const first = await client.runOnThread(thread.id, { input: "a" });
    const read = async (lastEventId: string) => {
      const frames: StudioSseFrame[] = [];
      await client.streamRun(first.id, { lastEventId, onFrame: (frame) => frames.push(frame) }).done;
      return frames;
    };
    const full = await read("0");
    const ids = full.filter((frame) => frame.id !== undefined).map((frame) => Number(frame.id));
    expect(ids).toEqual(ids.map((_, index) => index + 1));
    expect(full.at(-1)).toMatchObject({ event: "studio.end" });
    expect(JSON.parse(full.at(-1)!.data)).toMatchObject({ runId: first.id, status: "succeeded" });
    const resumed = (await read("2")).filter((frame) => frame.id !== undefined).map((frame) => Number(frame.id));
    expect(resumed).toEqual(ids.slice(2));
    const second = await client.runOnThread(thread.id, { input: "b" });
    const frames: StudioSseFrame[] = [];
    let heartbeats = 0;
    const controller = new AbortController();
    const stream = client.streamThread(thread.id, {
      signal: controller.signal, onFrame: (frame) => frames.push(frame), onHeartbeat: () => { heartbeats += 1; }
    });
    const deadline = Date.now() + 5_000;
    const ready = () => heartbeats > 0 && frames.some((frame) => frame.event === "studio.replayed");
    while (!ready() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await stream.done;
    const runIds = new Set(frames.filter((frame) => frame.id !== undefined).map((frame) => frame.id!.split(":")[0]));
    expect(runIds).toEqual(new Set([first.id, second.id]));
    expect(frames.filter((frame) => frame.id !== undefined).every((frame) => JSON.parse(frame.data).runId === frame.id!.split(":")[0])).toBe(true);
    expect(heartbeats).toBeGreaterThan(0);
    expect(server.url).toContain("127.0.0.1");
  });
});
