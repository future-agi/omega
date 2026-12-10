// Deterministic workflows, real HTTP routes and SQLite; no provider or external service.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient, type StudioCheckpoint, type StudioRunView } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import * as views from "./run-views.js";

const SCRATCH = fileURLToPath(new URL("../../../../.omega/thread-checkpoint-fixtures/", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }],
  edges: [{ id: "e", source: "input", target: "final" }]
};
const parking: AgentWorkflow = {
  ...echo, id: "parking", nodes: [...echo.nodes, { id: "reply", kind: "wait", config: { resumeKey: "answer" } }],
  edges: [{ id: "a", source: "input", target: "reply" }, { id: "b", source: "reply", target: "final" }]
};

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-checkpoint-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = {
    name: "checkpoint-test", root: dir, source: "manifest", secretValues: [],
    entries: [echo, parking].map((workflow) => ({
      id: workflow.id, kind: "workflow", label: workflow.name, source: { module: `./${workflow.id}.ts`, export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow } }
    }))
  };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const get = async (threadId: string, query = "") => {
    const response = await fetch(`${server.url}/studio/v1/threads/${encodeURIComponent(threadId)}/state${query}`, {
      headers: { authorization: `Bearer ${server.token}` }
    });
    return { status: response.status, body: await response.json() };
  };
  const at = (threadId: string, checkpointId: string) => get(threadId, `?checkpointId=${encodeURIComponent(checkpointId)}`);
  return { client, get, at, devStore };
}

function snapshot(run: StudioRunView, checkpoint: StudioCheckpoint, output: unknown = null) {
  return { threadId: run.threadId, runId: run.id, state: {
    runId: run.id, threadId: run.threadId,
    status: checkpoint.phase === "finished" ? "succeeded" : checkpoint.phase === "after_superstep" ? "running" : checkpoint.phase,
    checkpointId: checkpoint.id, phase: checkpoint.phase, superstep: checkpoint.superstep,
    values: checkpoint.state, next: checkpoint.nextNodeIds, completed: checkpoint.completedNodeIds, output
  } };
}

describe("thread state at a checkpoint", () => {
  it("keeps the default latest state and returns an older checkpoint without later state, status or output", async () => {
    const { client, get, at } = await fixture();
    const thread = await client.createThread({ entryId: "echo" });
    const run = await client.runOnThread(thread.id, { input: "latest turn" });
    expect(await get(thread.id)).toEqual({ status: 200, body: { threadId: thread.id, runId: run.id, state: await client.runState(run.id) } });
    const first = run.checkpoints[0]!;
    expect(first.phase).toBe("after_superstep");
    expect(first.state).not.toEqual(run.checkpoints.at(-1)!.state);
    expect(await at(thread.id, first.id)).toEqual({ status: 200, body: snapshot(run, first) });
    expect(await at(thread.id, run.checkpoints.at(-1)!.id)).toEqual({ status: 200, body: snapshot(run, run.checkpoints.at(-1)!, run.output) });
  });

  it("finds checkpoints in prior runs of this thread, not just its newest run", async () => {
    const { client, at } = await fixture();
    const thread = await client.createThread({ entryId: "echo" });
    const older = await client.runOnThread(thread.id, { input: "old turn" });
    await client.runOnThread(thread.id, { input: "new turn" });
    for (const checkpoint of older.checkpoints) {
      expect(await at(thread.id, checkpoint.id)).toEqual({ status: 200, body: snapshot(older, checkpoint, checkpoint.phase === "finished" ? older.output : null) });
    }
  });

  it("derives a selected waiting snapshot from its phase without returning the run's waiting output", async () => {
    const { client, at } = await fixture();
    const thread = await client.createThread({ entryId: "parking" });
    const run = await client.runOnThread(thread.id, { input: "wait" });
    expect(run.status).toBe("waiting");
    expect(await at(thread.id, run.checkpoints.at(-1)!.id)).toEqual({ status: 200, body: snapshot(run, run.checkpoints.at(-1)!) });
  });

  it("does not read foreign or stateless runs while refusing their checkpoint ids", async () => {
    const { client, at } = await fixture();
    const own = await client.createThread({ entryId: "echo" });
    const foreign = await client.createThread({ entryId: "echo" });
    const ownRun = await client.runOnThread(own.id, { input: "own" });
    const foreignRun = await client.runOnThread(foreign.id, { input: "foreign-private-data" });
    const stateless = await client.run({ entry: "echo", input: "stateless-private-data" });
    const reads = vi.spyOn(views, "readRunView");
    for (const run of [foreignRun, stateless]) {
      const checkpointId = run.checkpoints[0]!.id;
      const response = await at(own.id, checkpointId);
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: { code: "checkpoint_not_found", details: { checkpointId } } });
      expect(JSON.stringify(response.body)).not.toContain("private-data");
    }
    expect(reads).toHaveBeenCalled();
    expect(new Set(reads.mock.calls.map((args) => args[1]))).toEqual(new Set([ownRun.id]));
  });

  it("keeps nulls for empty threads and reports unknown checkpoints and unknown threads distinctly", async () => {
    const { client, get, at } = await fixture();
    const thread = await client.createThread({ entryId: "echo" });
    expect(await get(thread.id)).toEqual({ status: 200, body: { threadId: thread.id, runId: null, state: null } });
    expect(await at(thread.id, "unknown")).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found", details: { checkpointId: "unknown" } } } });
    await client.runOnThread(thread.id, { input: "own" });
    expect(await at(thread.id, "unknown")).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found", details: { checkpointId: "unknown" } } } });
    expect(await at("no-thread", "unknown")).toMatchObject({ status: 404, body: { error: { code: "thread_not_found" } } });
  });

  it.each([
    ["?checkpointId=", "checkpointId"], ["?checkpointId=%20%09%0A", "checkpointId"],
    ["?checkpointId=a&checkpointId=b", "checkpointId"], ["?checkpointId=a&checkpointId=a", "checkpointId"],
    ["?checkpointId=&checkpointId=a", "checkpointId"], ["?other=1", "other"],
    ["?checkpointId=a&other=1", "other"]
  ])("rejects invalid state query %s with its field", async (query, field) => {
    const { client, get } = await fixture();
    const thread = await client.createThread({ entryId: "echo" });
    expect(await get(thread.id, query)).toMatchObject({ status: 400, body: { error: { code: "invalid_request", details: { field } } } });
  });
});
