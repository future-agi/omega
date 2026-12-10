// `POST /studio/v1/threads/{threadId}/state` (LangGraph's update_state) through the real /studio/v1 routes, in process,
// on a file-backed dev store, with the fixture's router on a scripted (deterministic) function model.
//
// Fake-detector: writing route's output as {"content": SLOW} executes nothing (a paused run, no step after the edited
// checkpoint), and Continue then runs `slow, final`, where the run it came from ran `fast, final`; a write that only
// echoed the values, or ran on, fails one of the two.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioRunView, type StudioThreadStateUpdate, type StudioThreadStateUpdateResult } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FAST = JSON.stringify({ route: "fast" });
const SLOW = JSON.stringify({ route: "slow" });
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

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
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-state-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const calls = { count: 0 };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = { name: "state-unit", root: dir, source: "manifest", secretValues: [], entries: [routerEntry(calls)] };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), calls };
}

const write = (client: StudioClient, threadId: string, request: unknown) =>
  client.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, request);

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

const ranAfter = (run: StudioRunView, superstep: number) => run.steps.filter((step) => step.superstep > superstep).map((step) => step.nodeId);

describe("thread state update over /studio/v1 (update_state), scripted (deterministic)", () => {
  it("fake-detector: writing route's output executes nothing and pauses at the edited checkpoint; Continue then runs slow, final", async () => {
    const { client, calls } = await start();
    const thread = await client.createThread({ entryId: "router" });
    const parent = await client.runOnThread(thread.id, { input: { question: "where?" } });
    expect(parent.steps.map((step) => step.nodeId)).toEqual(["input", "route", "fast", "final"]);
    const modelCalls = calls.count;
    const request: StudioThreadStateUpdate = { values: { content: SLOW }, asNode: "route", reason: "take the slow lane" };
    const written = await write(client, thread.id, request);
    const at = parent.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("route") && !item.completedNodeIds.includes("fast"))!;
    expect(written.run.status).toBe("paused");
    expect(ranAfter(written.run, at.superstep)).toEqual([]);
    expect(calls.count).toBe(modelCalls);
    expect(written.plan).toMatchObject({ kind: "fork", frontier: ["slow"], editedNodeIds: ["route"] });
    expect(written.state).toMatchObject({ runId: written.run.id, next: ["slow"] });
    expect(JSON.stringify(written.state.values)).toContain(JSON.stringify(SLOW).slice(1, -1));
    expect(written.run.lineage).toMatchObject({ relation: "fork", parentRunId: parent.id, reason: "take the slow lane" });
    // GET state on the thread now reads the written values, with next: what Continue runs.
    const read = await client.threadState(thread.id);
    expect(read).toMatchObject({ runId: written.run.id, state: { status: "paused", next: ["slow"] } });
    // One receipt: the write's own.
    const receipts = (await client.send<{ receipts: Array<{ runId: string; operationId: string; detail: Record<string, unknown> }> }>("GET", "/studio/v1/receipts"))
      .receipts.filter((receipt) => receipt.runId === written.run.id);
    expect(receipts.map((receipt) => [receipt.operationId, receipt.detail.kind, receipt.detail.keys])).toEqual([["updateThreadState", "update_state", ["content"]]]);
    // Continue runs on from the written values, with no second pause.
    const continued = await client.continueRun(written.run.id);
    expect(continued.status).toBe("succeeded");
    expect(ranAfter(continued, at.superstep)).toEqual(["slow", "final"]);
  }, 20_000);

  it("STUDIO-STATE-UPDATE-AS-NODE-NO-VALUES: asNode with no values writes that node's own output back: a fork at a new checkpoint, paused, with the parent's values", async () => {
    const { client } = await start();
    const thread = await client.createThread({ entryId: "router" });
    const parent = await client.runOnThread(thread.id, { input: { question: "where?" } });
    const answer = await write(client, thread.id, { asNode: "route" }).catch((error: unknown) => error);
    expect(answer, answer instanceof StudioClientError ? `${answer.status} ${answer.message}` : "").not.toBeInstanceOf(StudioClientError);
    const written = answer as StudioThreadStateUpdateResult;
    expect(written.run.status).toBe("paused");
    expect(written.plan).toMatchObject({ kind: "fork", editedNodeIds: ["route"] });
    const at = await client.threadState(thread.id, { checkpointId: written.plan.checkpointId });
    expect(written.state.values).toEqual(at.state.values);
    expect(written.state.values).not.toBeNull();
    expect(parent.checkpoints.map((item) => item.id)).not.toContain(written.state.checkpointId);
    expect(written.state.next).toEqual(at.state.next);
    const receipts = (await client.send<{ receipts: Array<{ runId: string; operationId: string; detail: Record<string, unknown> }> }>("GET", "/studio/v1/receipts"))
      .receipts.filter((receipt) => receipt.runId === written.run.id);
    expect(receipts.map((receipt) => [receipt.operationId, receipt.detail.kind, receipt.detail.keys])).toEqual([["updateThreadState", "update_state", []]]);
    expect((await client.continueRun(written.run.id)).status).toBe("succeeded");
  }, 20_000);

  it("a later turn on the thread starts while the written run is paused, and the paused run stays as it was", async () => {
    const { client } = await start();
    const thread = await client.createThread({ entryId: "router" });
    await client.runOnThread(thread.id, { input: { question: "where?" } });
    const written = await write(client, thread.id, { values: { content: SLOW }, asNode: "route" });
    const next = await client.runOnThread(thread.id, { input: { question: "and now?" } });
    expect(next.status).toBe("succeeded");
    expect(next.steps.map((step) => step.nodeId)).toEqual(["input", "route", "fast", "final"]);
    expect((await client.getRun(written.run.id)).status).toBe("paused");
  }, 20_000);

  it("refuses: a thread with no run (409), a bad body (400), a missing thread or checkpoint (404), a node the run lacks (422)", async () => {
    const { client } = await start();
    const thread = await client.createThread({ entryId: "router" });
    const empty = await refusal(write(client, thread.id, { values: { content: SLOW } }));
    expect([empty.status, empty.code]).toEqual([409, "thread_has_no_state"]);
    expect((await refusal(write(client, thread.id, { values: {} }))).status).toBe(400);
    expect((await refusal(write(client, thread.id, { values: { a: 1 }, extra: true }))).status).toBe(400);
    expect((await refusal(write(client, "no-such-thread", { values: { a: 1 } }))).status).toBe(404);
    await client.runOnThread(thread.id, { input: { question: "where?" } });
    const missing = await refusal(write(client, thread.id, { values: { content: SLOW }, checkpointId: "no-such-checkpoint" }));
    expect([missing.status, missing.code]).toEqual([404, "checkpoint_not_found"]);
    const node = await refusal(write(client, thread.id, { values: { content: SLOW }, asNode: "no-such-node" }));
    expect(node.status).toBe(422);
    // A namespace the thread's runs did not record has no checkpoint to write at (404), with or without an id; nothing is written.
    const namespace = await refusal(write(client, thread.id, { values: { content: SLOW }, checkpointNs: "sub:task-1" }));
    expect([namespace.status, namespace.code]).toEqual([404, "checkpoint_not_found"]);
    expect((await client.getThread(thread.id)).runCount).toBe(1);
  }, 20_000);
});

it("returns the edited conversation in the write response and preserves it on thread copy", async () => {
  const { client } = await start();
  const thread = await client.createThread({ entryId: "router" });
  const first = await client.runOnThread(thread.id, { input: "first" });
  await client.runOnThread(thread.id, { input: "second" });
  const written = await client.updateThreadState(thread.id, { asNode: "route", values: {
    messages: [{ id: `${first.id}:input-0`, type: "human", content: "changed" }]
  } });
  const expected = { messages: [
    { type: "human", content: "changed" }, { type: "ai", content: FAST },
    { type: "human", content: "second" }, { type: "ai", content: FAST }
  ] };
  expect(written.state.values).toMatchObject(expected);
  expect((await client.threadState(thread.id)).state?.values).toEqual(written.state.values);
  await client.continueRun(written.run.id);
  const copied = await client.copyThread(thread.id);
  expect((await client.threadState(copied.id)).state?.values).toMatchObject(expected);
}, 20_000);
