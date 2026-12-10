// update_state at a checkpoint of an EARLIER run in the thread (LangGraph Studio's time travel + edit state), through the
// real /studio/v1 routes, in process, on a file-backed dev store, with the router fixture on a scripted (deterministic)
// function model. The written run continues from the older run's checkpoint: it pauses there, and Continue runs the
// edited branch (`slow, final`) where every earlier turn ran `fast, final`.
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

describe("thread state update at an earlier run's checkpoint", () => {
  it("accepts a checkpoint of an older run and continues from it as a new paused run on the same thread", async () => {
    const { client, calls } = await start();
    const thread = await client.createThread({ entryId: "router" });
    const first = await client.runOnThread(thread.id, { input: { question: "first?" } });
    const second = await client.runOnThread(thread.id, { input: { question: "second?" } });
    expect(second.steps.map((step) => step.nodeId)).toEqual(["input", "route", "fast", "final"]);
    const at = first.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("route") && !item.completedNodeIds.includes("fast"))!;
    const modelCalls = calls.count;
    const written = await write(client, thread.id, { values: { content: SLOW }, asNode: "route", checkpointId: at.id, reason: "back to the first turn" });
    expect(written.run.status).toBe("paused");
    expect(written.run.threadId).toBe(thread.id);
    expect(written.run.lineage).toMatchObject({ relation: "fork", parentRunId: first.id, parentCheckpointId: at.id, reason: "back to the first turn" });
    expect(written.plan).toMatchObject({ runId: first.id, checkpointId: at.id, frontier: ["slow"], editedNodeIds: ["route"] });
    expect(written.state).toMatchObject({ runId: written.run.id, next: ["slow"] });
    expect(ranAfter(written.run, at.superstep)).toEqual([]);
    expect(calls.count).toBe(modelCalls);
    expect((await client.getThread(thread.id)).runCount).toBe(3);
    expect(await client.threadState(thread.id)).toMatchObject({ runId: written.run.id, state: { status: "paused", next: ["slow"] } });
    const continued = await client.continueRun(written.run.id);
    expect(continued.status).toBe("succeeded");
    expect(ranAfter(continued, at.superstep)).toEqual(["slow", "final"]);
    expect((await client.getRun(second.id)).steps.map((step) => step.nodeId)).toEqual(["input", "route", "fast", "final"]);
  }, 30_000);

  it("refuses a checkpoint of another thread, or one no run of this thread has, with 404 checkpoint_not_found as the read does", async () => {
    const { client } = await start();
    const other = await client.createThread({ entryId: "router" });
    const foreign = await client.runOnThread(other.id, { input: { question: "elsewhere?" } });
    const thread = await client.createThread({ entryId: "router" });
    await client.runOnThread(thread.id, { input: { question: "here?" } });
    await client.runOnThread(thread.id, { input: { question: "again?" } });
    const checkpointId = foreign.checkpoints.find((item) => item.phase === "after_superstep" && item.nextNodeIds.length > 0)!.id;
    const refused = await refusal(write(client, thread.id, { values: { content: SLOW }, asNode: "route", checkpointId }));
    expect([refused.status, refused.code]).toEqual([404, "checkpoint_not_found"]);
    const unknown = await refusal(write(client, thread.id, { values: { content: SLOW }, asNode: "route", checkpointId: "no-such-checkpoint" }));
    expect([unknown.status, unknown.code]).toEqual([404, "checkpoint_not_found"]);
    expect((await client.getThread(thread.id)).runCount).toBe(2);
    expect((await client.getThread(other.id)).runCount).toBe(1);
  }, 30_000);

  it("keeps refusing a thread with no run, and says why: values are written as a node's output at a run's checkpoint", async () => {
    const { client } = await start();
    const thread = await client.createThread({ entryId: "router" });
    const empty = await refusal(write(client, thread.id, { values: { content: SLOW }, asNode: "route" }));
    expect([empty.status, empty.code]).toEqual([409, "thread_has_no_state"]);
    expect(empty.message).toContain("as a node's output at a checkpoint of one of its runs");
    expect((await client.getThread(thread.id)).runCount).toBe(0);
  }, 20_000);
});
