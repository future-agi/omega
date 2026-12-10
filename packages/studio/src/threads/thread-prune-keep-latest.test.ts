// Thread prune with strategy keep_latest (LangGraph's threads.prune(..., strategy="keep_latest")) through the real
// /studio/v1 routes, in process, on a file-backed dev store, with the router fixture on a scripted (deterministic)
// function model. The thread stays with its newest checkpoint; older checkpoints go, and state, history, Continue,
// fork and rerun still work from the kept one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioRunView, type StudioThreadStateUpdateResult } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FAST = JSON.stringify({ route: "fast" });
const SLOW = JSON.stringify({ route: "slow" });
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// The fixture fields are typed loosely by the project entry; this keeps the scripted app and definition as they are.
const loose = <T,>(value: unknown): T => value as T;

function routerEntry(calls: { count: number }): StudioProjectEntry {
  const model = functionModel({ id: "state-router-scripted-deterministic", respond: async () => { calls.count += 1; return FAST; } });
  const route = agent({ id: "route-agent", name: "Route", model: model.id, instructions: "Route.", memory: false });
  const definition = defineWorkflow({
    id: "router", name: "Router",
    steps: [inputStep("input"), agentStep("route", route), decisionStep("fast", { label: "Fast lane" }), decisionStep("slow", { label: "Slow lane" }), outputStep("final")],
    edges: [
      workflowEdge("input", "route"),
      workflowEdge("route", "fast", { kind: "branch", condition: { path: "output.content", equals: FAST } }),
      workflowEdge("route", "slow", { kind: "branch", condition: { path: "output.content", equals: SLOW } }),
      workflowEdge("fast", "final"),
      workflowEdge("slow", "final")
    ]
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    id: "router", kind: "workflow", label: "router", source: { module: "./entries/router.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: loose(app), definition: loose(definition) } }
  };
}

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-prune-latest-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const calls = { count: 0 };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = { name: "prune-latest-unit", root: dir, source: "manifest", secretValues: [], entries: [routerEntry(calls)] };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), calls };
}

const write = (client: StudioClient, threadId: string, request: unknown) =>
  client.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, request);
const prune = (client: StudioClient, body: unknown) => client.send<Record<string, unknown>>("POST", "/studio/v1/threads/prune", body);

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

const ranAfter = (run: StudioRunView, superstep: number) => run.steps.filter((step) => step.superstep > superstep).map((step) => step.nodeId);

describe("thread prune keep_latest over /studio/v1, scripted (deterministic)", () => {
  it("keeps the thread and its newest checkpoint: older runs go, state is unchanged, history has one checkpoint, rerun works", async () => {
    const { client } = await start();
    const thread = await client.createThread({ entryId: "router" });
    const first = await client.runOnThread(thread.id, { input: { question: "one" } });
    const second = await client.runOnThread(thread.id, { input: { question: "two" } });
    expect(first.checkpoints.length).toBeGreaterThan(1);
    expect(second.checkpoints.length).toBeGreaterThan(1);
    const before = await client.threadState(thread.id);
    const threadBefore = await client.getThread(thread.id);
    const secondBefore = await client.getRun(second.id);
    const result = await prune(client, { threadIds: [thread.id], strategy: "keep_latest" });
    expect(result).toEqual({ deleted: [], skipped: [], prunedCount: 1, pruned: [{
      threadId: thread.id, checkpointId: second.checkpoints.at(-1)!.id, deletedRunIds: [first.id], keptRunIds: [],
      removedCheckpoints: first.checkpoints.length + second.checkpoints.length - 1, keptCheckpoints: 1
    }] });
    expect((await client.getThread(thread.id)).id).toBe(thread.id);
    // The conversation is the retained runs' turns: the removed run's answer leaves it, and every other field of the state stays.
    const after = await client.threadState(thread.id);
    const turns = (value: typeof before) => (value.state?.values as { messages: Array<{ id: string }> }).messages;
    expect(turns(before)).toHaveLength(2);
    expect(turns(after)).toEqual(turns(before).slice(1));
    const withoutTurns = (value: typeof before) => ({ ...value, state: { ...value.state, values: { ...value.state?.values, messages: undefined } } });
    expect(withoutTurns(after)).toEqual(withoutTurns(before));
    const history = await client.threadHistory(thread.id);
    expect(history.items.map((item) => item.checkpoint.id)).toEqual([second.checkpoints.at(-1)!.id]);
    expect((await refusal(client.getRun(first.id))).status).toBe(404);
    const kept = await client.getRun(second.id);
    expect(kept.checkpoints.map((item) => item.id)).toEqual([second.checkpoints.at(-1)!.id]);
    expect(kept.steps).toEqual(second.steps);
    // The prune is not activity: the run and the thread keep their times.
    expect(kept.updatedAt).toBe(secondBefore.updatedAt);
    expect((await client.getThread(thread.id)).updatedAt).toBe(threadBefore.updatedAt);
    const rerun = await client.rerun(second.id);
    expect(rerun.status).toBe("succeeded");
  }, 20_000);

  it("a paused head (update_state) keeps its edited checkpoint: Continue runs on from it, and a fork there works", async () => {
    const { client } = await start();
    const thread = await client.createThread({ entryId: "router" });
    const parent = await client.runOnThread(thread.id, { input: { question: "where?" } });
    const written = await write(client, thread.id, { values: { content: JSON.stringify({ route: "slow" }) }, asNode: "route" });
    expect(written.run.status).toBe("paused");
    const at = written.run.checkpoints.at(-1)!;
    const result = await prune(client, { threadIds: [thread.id], strategy: "keep_latest" });
    expect(result).toMatchObject({ prunedCount: 1, pruned: [{ threadId: thread.id, checkpointId: at.id, deletedRunIds: [parent.id], keptRunIds: [], keptCheckpoints: 1 }] });
    expect(await client.threadState(thread.id)).toMatchObject({ runId: written.run.id, state: { status: "paused", next: ["slow"], checkpointId: at.id } });
    expect((await client.threadHistory(thread.id)).items.map((item) => item.checkpoint.id)).toEqual([at.id]);
    const forked = await client.fork(written.run.id, { checkpointId: at.id });
    expect(forked.run.status).toBe("succeeded");
    const continued = await client.continueRun(written.run.id);
    expect(continued.status).toBe("succeeded");
    expect(ranAfter(continued, at.superstep)).toEqual(["slow", "final"]);
  }, 20_000);

  it("keeps the input message id through repeated no-values writes and pruning", async () => {
    const { client } = await start();
    const thread = await client.createThread({ entryId: "router" });
    const parent = await client.runOnThread(thread.id, { input: "where?" });
    const first = await write(client, thread.id, { asNode: "route" });
    expect(first.state.values).toEqual((await client.threadState(thread.id, { checkpointId: first.plan.checkpointId })).state?.values);
    await client.continueRun(first.run.id);
    const second = await write(client, thread.id, { asNode: "route" });
    const messages = (second.state.values as { messages: Array<{ id: string }> }).messages;
    expect(messages[0]?.id).toBe(`${parent.id}:input-0`);
    expect(await prune(client, { threadIds: [thread.id], strategy: "keep_latest" })).toMatchObject({
      prunedCount: 1, pruned: [{ deletedRunIds: expect.arrayContaining([parent.id, first.run.id]) }]
    });
    expect((await client.threadState(thread.id)).state?.values).toEqual(second.state.values);
  }, 20_000);

  it("an older paused run keeps its checkpoints and is reported as kept", async () => {
    const { client } = await start();
    const thread = await client.createThread({ entryId: "router" });
    const paused = await client.runOnThread(thread.id, { input: { question: "hold" }, breakpoints: { before: ["final"] } });
    expect(paused.status).toBe("paused");
    const done = await client.runOnThread(thread.id, { input: { question: "go" } });
    const result = await prune(client, { threadIds: [thread.id], strategy: "keep_latest" });
    expect(result).toEqual({ deleted: [], skipped: [], prunedCount: 1, pruned: [{
      threadId: thread.id, checkpointId: done.checkpoints.at(-1)!.id, deletedRunIds: [], keptRunIds: [paused.id],
      removedCheckpoints: done.checkpoints.length - 1, keptCheckpoints: paused.checkpoints.length + 1
    }] });
    expect((await client.getRun(paused.id)).checkpoints).toEqual(paused.checkpoints);
    expect((await client.continueRun(paused.id)).status).toBe("succeeded");
  }, 20_000);

  it("skips a missing thread, keeps a thread with no run as it is, and delete keeps its response shape", async () => {
    const { client } = await start();
    const empty = await client.createThread({ entryId: "router" });
    expect(await prune(client, { threadIds: ["missing", empty.id], strategy: "keep_latest" })).toEqual({
      deleted: [], skipped: [{ threadId: "missing", code: "thread_not_found" }], prunedCount: 1,
      pruned: [{ threadId: empty.id, checkpointId: null, deletedRunIds: [], keptRunIds: [], removedCheckpoints: 0, keptCheckpoints: 0 }]
    });
    expect((await client.getThread(empty.id)).id).toBe(empty.id);
    expect(await prune(client, { threadIds: [empty.id] })).toEqual({ deleted: [{ threadId: empty.id, deletedRunIds: [], keptRunIds: [] }], skipped: [], prunedCount: 1 });
    const refused = await refusal(prune(client, { threadIds: ["x"], strategy: "keep_oldest" }));
    expect([refused.status, refused.code]).toEqual([400, "invalid_request"]);
  }, 20_000);
});
