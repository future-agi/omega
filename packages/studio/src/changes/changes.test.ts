// The project change stream over the real HTTP route in one process: the real runner and Studio's SQLite dev store,
// read through the browser-safe client. A client that applies the stream's frames holds, within 2 s of every change,
// exactly what `GET /threads`, `GET /runs/{runId}` and `GET /interrupts` say, for changes made through the API by
// anyone, and for a run another server on the same store file executes. A reconnect's snapshot is the truth; the stream
// needs the token. Workflows without agents run with no model; `gated`'s agent is a function model (deterministic).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalJson, OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  applyStudioChangeFrame, EMPTY_STUDIO_PROJECT_STATE, listInterrupts, parseStudioChangeFrame, resolveInterrupt, StudioClient,
  studioShownRunStatus, type StudioProjectState
} from "@omega/studio-protocol/client";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { openStudioControls } from "../interrupts/controls.js";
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

async function start(location?: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-changes-"));
  const devStore = await StudioDevStore.open({ location: location ?? path.join(dir, "studio.sqlite") });
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  const model = functionModel({ id: "changes-gated-deterministic", respond: async () => { await opened; return "answered"; } });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  const agents = [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }];
  const entry = (id: string, workflow: AgentWorkflow, runnerOptions = {}) => ({
    id, kind: "workflow", label: id, source: { module: `./${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, runnerOptions } }
  });
  const project: StudioProject = {
    name: "changes-test", root: dir, source: "manifest", secretValues: [],
    entries: [entry("echo", echo), entry("parking", parking), entry("gated", gatedFlow, { runtime, agents })]
  };
  const server: StudioServerHandle = await startStudioServer({ project, devStore, heartbeatMs: 15_000 });
  cleanups.push(async () => { release(); await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  return { server, devStore, release, dir, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

/** A client of the change stream: what it holds, and the frames it received. */
function follow(client: StudioClient) {
  const controller = new AbortController();
  const held = { state: EMPTY_STUDIO_PROJECT_STATE as StudioProjectState, snapshots: 0, changes: 0, epochs: new Set<string>() };
  const stream = client.openStream("/studio/v1/changes/stream", {
    signal: controller.signal,
    onFrame: (frame) => {
      const change = parseStudioChangeFrame(frame);
      if (change === undefined) return;
      held.epochs.add(change.epoch);
      if (change.kind === "studio.snapshot") held.snapshots += 1; else held.changes += 1;
      held.state = applyStudioChangeFrame(held.state, change);
    }
  }, true);
  cleanups.push(() => controller.abort());
  return { held, stream, close: () => controller.abort() };
}

/** What the endpoints say now, in the change stream's terms. */
async function truth(client: StudioClient) {
  const threads = (await client.listThreads({ limit: "200" })).threads;
  const pending = (await listInterrupts(client)).interrupts;
  const runs = await Promise.all(threads.flatMap((thread) => thread.runs).map(async (run) => {
    const view = await client.getRun(run.id);
    return [run.id, studioShownRunStatus(view.status, pending.some((item) => item.runId === run.id && item.kind === "tool"))] as const;
  }));
  const byId = Object.fromEntries(threads.map((thread) => [thread.id, thread]));
  return { threads: byId, runs: Object.fromEntries(runs), pending: pending.map((item) => item.id).sort() };
}

function heldView(state: StudioProjectState) {
  const runs = Object.values(state.threads).flatMap((thread) => thread.runs).map((run) => {
    const held = state.runs[run.id];
    return [run.id, held === undefined ? "missing" : studioShownRunStatus(held.status, held.toolCallWaiting)] as const;
  });
  return { threads: state.threads, runs: Object.fromEntries(runs), pending: Object.keys(state.interrupts).sort() };
}

/** Within 2 s the follower holds what the endpoints say (and both stay put across one read). */
async function agrees(client: StudioClient, held: { state: StudioProjectState }, what: string): Promise<void> {
  const began = Date.now();
  await expect.poll(async () => {
    const now = await truth(client);
    return canonicalJson(heldView(held.state)) === canonicalJson(now) && canonicalJson(now) === canonicalJson(await truth(client));
  }, { timeout: 2_000, interval: 25, message: what }).toBe(true);
  expect(Date.now() - began, what).toBeLessThan(2_000);
}

describe("the project change stream (no model, and a function model (deterministic))", () => {
  it("tells every change made through the API, by anyone, within 2 s: threads, runs, waits, decisions, cancels, deletes", async () => {
    const { client, release } = await start();
    const follower = follow(client);
    await agrees(client, follower.held, "the empty project");
    const alpha = await client.createThread({ entryId: "echo", name: "alpha" });
    await agrees(client, follower.held, "a thread created");
    await client.runOnThread(alpha.id, { input: "one" });
    await agrees(client, follower.held, "a run that succeeded");
    const beta = await client.createThread({ entryId: "parking", name: "beta" });
    const parked = await client.runOnThread(beta.id, { input: "two" });
    await agrees(client, follower.held, "a run that waits for an answer");
    expect(follower.held.state.threads[beta.id]?.status).toBe("waiting");
    const asked = (await listInterrupts(client, { runId: parked.id })).interrupts[0]!;
    await resolveInterrupt(client, asked.id, { decision: "answer", answer: "yes" });
    await agrees(client, follower.held, "the answer given elsewhere");
    expect(follower.held.state.runs[parked.id]?.status).toBe("succeeded");
    const gamma = await client.createThread({ entryId: "gated", name: "gamma" });
    const busy = await client.runOnThread(gamma.id, { input: "three" }, { background: true });
    await agrees(client, follower.held, "a run executing");
    expect(follower.held.state.threads[gamma.id]?.status).toBe("busy");
    await client.cancel(busy.id);
    await agrees(client, follower.held, "the run cancelled");
    expect(follower.held.state.runs[busy.id]?.status).toBe("cancelled");
    const paused = await client.runOnThread(alpha.id, { input: "four", breakpoints: { before: ["final"] } });
    await agrees(client, follower.held, "a run paused at a breakpoint");
    expect(Object.values(follower.held.state.interrupts).map((item) => item.kind)).toContain("breakpoint");
    const attempt = follower.held.state.runs[paused.id]!.attempt;
    await client.continueRun(paused.id, { checkpointId: paused.lastCheckpointId! });
    await agrees(client, follower.held, "the paused run continued elsewhere");
    expect(follower.held.state.runs[paused.id]).toMatchObject({ status: "succeeded", attempt: attempt + 1 });
    await client.updateThread(alpha.id, { name: "alpha renamed" });
    await agrees(client, follower.held, "a thread renamed");
    await client.deleteThread(beta.id);
    await agrees(client, follower.held, "a thread deleted");
    expect(follower.held.state.threads[beta.id]).toBeUndefined();
    release();
    expect(follower.held.snapshots).toBe(1);
    expect(follower.held.changes).toBeGreaterThan(8);
  }, 60_000);

  it("a reconnect's snapshot is the truth, whatever changed meanwhile; the stream needs the token", async () => {
    const { client, server } = await start();
    const first = follow(client);
    const thread = await client.createThread({ entryId: "parking" });
    await client.runOnThread(thread.id, { input: "x" });
    await agrees(client, first.held, "before the drop");
    first.close();
    const run = await client.runOnThread(thread.id, { input: "y" });
    await client.cancel(run.id);
    const second = follow(client);
    await agrees(client, second.held, "after the reconnect");
    expect(second.held.snapshots).toBe(1);
    expect([...second.held.epochs]).toEqual([...first.held.epochs]);
    const refused = await fetch(`${server.url}/studio/v1/changes/stream`);
    expect(refused.status).toBe(401);
    const foreign = await fetch(`${server.url}/studio/v1/changes/stream`, {
      headers: { authorization: `Bearer ${server.token}`, origin: "http://evil.example" }
    });
    expect(foreign.status).toBe(403);
  }, 60_000);

  it("a snapshot larger than a stream lets a slow reader leave queued (1 MB) still opens the stream, and changes follow it", async () => {
    const { client } = await start();
    const note = "n".repeat(100_000);
    for (let index = 0; index < 14; index += 1) await client.createThread({ entryId: "echo", name: `big ${index}`, metadata: { note } });
    let bytes = 0;
    const controller = new AbortController();
    cleanups.push(() => controller.abort());
    const held = { state: EMPTY_STUDIO_PROJECT_STATE as StudioProjectState };
    void client.openStream("/studio/v1/changes/stream", {
      signal: controller.signal,
      onFrame: (frame) => {
        if (frame.event === "studio.snapshot") bytes = frame.data.length;
        const change = parseStudioChangeFrame(frame);
        if (change !== undefined) held.state = applyStudioChangeFrame(held.state, change);
      }
    }, true).done.catch(() => undefined);
    await expect.poll(() => bytes, { timeout: 5_000 }).toBeGreaterThan(1_000_000);
    const thread = await client.createThread({ entryId: "echo", name: "after the snapshot" });
    await agrees(client, held, "a change after a large snapshot");
    expect(held.state.threads[thread.id]?.name).toBe("after the snapshot");
  }, 60_000);

  it("a breakpoint pause a Continue took is decided the moment the run executes again, not when it next stops", async () => {
    const { client, release } = await start();
    const follower = follow(client);
    const thread = await client.createThread({ entryId: "gated" });
    const paused = await client.runOnThread(thread.id, { input: "x", breakpoints: { before: ["answer"] } });
    expect(paused.status).toBe("paused");
    await agrees(client, follower.held, "paused before answer");
    expect(Object.values(follower.held.state.interrupts).map((item) => item.kind)).toEqual(["breakpoint"]);
    await client.continueRun(paused.id, { checkpointId: paused.lastCheckpointId! }, { background: true });
    await agrees(client, follower.held, "continued: the agent waits on its model");
    expect(follower.held.state.runs[paused.id]?.status).toBe("running");
    expect(follower.held.state.interrupts, "no pause is pending while the run executes").toEqual({});
    const decided = (await listInterrupts(client, { runId: paused.id, status: "all" })).interrupts;
    expect(decided.map((item) => [item.kind, item.status, item.resolution?.decision])).toEqual([["breakpoint", "resolved", "continue"]]);
    release();
    await agrees(client, follower.held, "finished");
    expect(follower.held.state.runs[paused.id]?.status).toBe("succeeded");
  }, 60_000);

  it("a run whose owner went away (a server in this process that is gone) shows Interrupted within 2 s, with no read", async () => {
    const { client, devStore } = await start();
    const follower = follow(client);
    await agrees(client, follower.held, "before");
    const at = new Date().toISOString();
    devStore.index.start({
      id: "workflow_run_orphan", workflowId: "echo", traceId: "trace_orphan", executionId: "workflow_run_orphan", createdAt: at, startedAt: at,
      workflow: echo, input: { input: "x" }, steps: [], checkpoints: []
    }, { pid: process.pid, server: "studio_server_gone", attempt: "attempt_gone" });
    await expect.poll(() => follower.held.state.runs.workflow_run_orphan?.status, { timeout: 2_000, interval: 25 }).toBe("interrupted");
    expect((await client.getRun("workflow_run_orphan")).status).toBe("interrupted");
  }, 60_000);

  it("a peer omega dev killed while its run waits on a tool call: within 2 s the run is Interrupted and the call waits for no one", async () => {
    const { client, dir } = await start();
    const follower = follow(client);
    await agrees(client, follower.held, "before");
    // What the killed peer left in the shared store: its run, owned by a server that is gone, and the call it asked about.
    const peer = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const controls = await openStudioControls(peer);
    cleanups.push(() => { controls.close(); peer.close(); });
    const at = new Date().toISOString();
    peer.index.start({
      id: "workflow_run_peer_killed", workflowId: "echo", traceId: "trace_peer", executionId: "workflow_run_peer_killed", createdAt: at, startedAt: at,
      workflow: echo, input: { input: "x" }, steps: [], checkpoints: []
    }, { pid: process.pid, server: "studio_server_killed", attempt: "attempt_killed" });
    controls.interrupts.store.upsert({
      runId: "workflow_run_peer_killed", workflowId: "echo", kind: "tool", nodeId: "final", label: "write_file", key: "call_killed", checkpointId: "",
      reason: "asked by a peer that was killed", input: {}, answerSchema: null, breakpoint: null, tool: null, expiresAt: null, since: at
    }, at);
    await expect.poll(() => [follower.held.state.runs.workflow_run_peer_killed?.status, Object.keys(follower.held.state.interrupts)],
      { timeout: 2_000, interval: 25 }).toEqual(["interrupted", []]);
    const rows = (await listInterrupts(client, { runId: "workflow_run_peer_killed", status: "all" })).interrupts;
    expect(rows.map((row) => [row.kind, row.status])).toEqual([["tool", "withdrawn"]]);
    await expect(resolveInterrupt(client, rows[0]!.id, { decision: "approve" })).rejects.toMatchObject({ status: 409 });
  }, 60_000);

  it("a run another server on the same store file executes shows on this one's stream within 2 s", async () => {
    const here = await start();
    const there = await start(path.join(here.dir, "studio.sqlite"));
    const follower = follow(here.client);
    const thread = await there.client.createThread({ entryId: "gated" });
    const run = await there.client.runOnThread(thread.id, { input: "peer" }, { background: true });
    await agrees(here.client, follower.held, "a thread and a run the other server made");
    expect(follower.held.state.runs[run.id]?.status).toBe("running");
    there.release();
    await agrees(here.client, follower.held, "the other server's run finished");
    expect(follower.held.state.runs[run.id]?.status).toBe("succeeded");
  }, 60_000);
});
