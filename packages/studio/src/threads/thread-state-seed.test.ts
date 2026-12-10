// A fresh workflow pass can explicitly read the latest thread checkpoint through metadata.threadState.
// The HTTP fork writes state here; the separately landing update-state route produces the same linked-checkpoint source.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type JsonObject, type StudioRunView } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(wait?: Promise<void>) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-thread-seed-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const model = functionModel({
    id: "thread-state-scripted",
    respond: async (request) => {
      await wait;
      return JSON.stringify(request.metadata?.threadState ?? null);
    }
  });
  const reader = agent({ id: "reader", name: "Reader", model: model.id, instructions: "Read thread state.", memory: false });
  const definition = defineWorkflow({
    id: "state-reader", name: "State reader",
    steps: [inputStep("input"), agentStep("read", reader), outputStep("final")],
    edges: [workflowEdge("input", "read"), workflowEdge("read", "final")]
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const entry: StudioProjectEntry = {
    id: "state-reader", kind: "workflow", label: "State reader", source: { module: "./reader.ts", export: "workflow" },
    body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app, definition } }
  };
  const project: StudioProject = { name: "thread-seed-test", root: dir, source: "manifest", secretValues: [], entries: [entry] };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: entry.id });
  return { client, devStore, thread, model };
}

const seen = (run: StudioRunView) => JSON.parse((run.output as JsonObject).content as string) as unknown;
const turn = (client: StudioClient, threadId: string, body: JsonObject, headers?: Record<string, string>) =>
  client.send<StudioRunView>("POST", `/studio/v1/threads/${threadId}/runs`, body, headers);

async function writeState(client: StudioClient, threadId: string) {
  const original = await client.runOnThread(threadId, { input: { remembered: "original" } });
  const at = original.checkpoints.find((checkpoint) => checkpoint.phase === "after_superstep" && checkpoint.superstep === 0)!;
  const written = await client.fork(original.id, {
    checkpointId: at.id,
    patch: [{ nodeId: "input", op: "replace", path: "/remembered", value: "written" }],
    reason: "write a value for the next turn"
  });
  return { original, written: written.run };
}

describe("thread checkpoint seed (in-process, scripted)", () => {
  it("the opted-in next turn sees written values from the newest run's newest checkpoint", async () => {
    const { client, devStore, thread } = await start();
    const { original, written } = await writeState(client, thread.id);
    const checkpoint = written.checkpoints.at(-1)!;
    expect(checkpoint.phase).toBe("finished");
    expect(checkpoint.state.nodes).toMatchObject({ input: { remembered: "written" } });
    // A newer run on another thread must not become the seed.
    await client.runOnThread((await client.createThread({ entryId: "state-reader" })).id, { input: { remembered: "other thread" } });
    const before = JSON.stringify(await client.getRun(written.id));
    const next = await turn(client, thread.id, {
      input: { question: "next turn" }, fromThreadState: true, metadata: { keep: "caller metadata", threadState: { forged: true } }
    });
    expect(next.status).toBe("succeeded");
    expect(seen(next)).toEqual({ runId: written.id, checkpointId: checkpoint.id, values: checkpoint.state.nodes });
    expect(next.steps.map((step) => step.nodeId)).toEqual(["input", "read", "final"]);
    expect(next.steps[0]!.input).toEqual({ question: "next turn" });
    const saved = await devStore.runs.get(next.id);
    expect(saved?.input.sessionId).toBe(thread.id);
    expect(saved?.input.metadata).toMatchObject({ keep: "caller metadata", threadState: { runId: written.id } });
    expect(JSON.stringify(await client.getRun(written.id))).toBe(before);
    expect((await client.getRun(original.id)).checkpoints.at(-1)!.state.nodes).toMatchObject({ input: { remembered: "original" } });
  });

  it("a turn without the opt-in behaves exactly as today after a thread state write", async () => {
    const { client, devStore, thread, model } = await start();
    await writeState(client, thread.id);
    const next = await client.runOnThread(thread.id, { input: "new question", metadata: { keep: true } });
    expect(next.status).toBe("succeeded");
    expect(seen(next)).toBeNull();
    expect(next.steps.map((step) => step.nodeId)).toEqual(["input", "read", "final"]);
    expect(next.steps[0]!.input).toBe("new question");
    expect((await devStore.runs.get(next.id))?.input).toMatchObject({ input: "new question", sessionId: thread.id, metadata: { keep: true } });
    expect(model.requests.at(-1)?.metadata).not.toHaveProperty("threadState");
  });

  it("explicit false preserves caller metadata and never reads a checkpoint seed", async () => {
    const { client, devStore, thread } = await start();
    await writeState(client, thread.id);
    const metadata = { keep: true, threadState: { callerOwned: true } };
    const next = await turn(client, thread.id, { input: "new question", fromThreadState: false, metadata });
    expect(seen(next)).toEqual(metadata.threadState);
    expect((await devStore.runs.get(next.id))?.input.metadata).toEqual(metadata);
  });

  it("reads a paused latest checkpoint without resuming or changing its run", async () => {
    const { client, thread } = await start();
    await writeState(client, thread.id);
    const paused = await client.runOnThread(thread.id, { input: { remembered: "paused value" }, breakpoints: { before: ["read"] } });
    expect(paused.status).toBe("paused");
    const before = JSON.stringify(await client.getRun(paused.id));
    const next = await turn(client, thread.id, { input: "fresh input", fromThreadState: true });
    expect(seen(next)).toEqual({ runId: paused.id, checkpointId: paused.checkpoints.at(-1)!.id, values: { input: { remembered: "paused value" } } });
    expect(next.steps[0]!.input).toBe("fresh input");
    expect(next.id).not.toBe(paused.id);
    expect(JSON.stringify(await client.getRun(paused.id))).toBe(before);
  });

  it("an empty thread starts with explicit empty state", async () => {
    const { client, thread } = await start();
    const next = await turn(client, thread.id, { input: "first", fromThreadState: true });
    expect(next.status).toBe("succeeded");
    expect(seen(next)).toEqual({ runId: null, checkpointId: null, values: {} });
  });

  it("a repeated idempotency key returns the same seeded run rather than selecting its own checkpoint", async () => {
    const { client, thread } = await start();
    const { written } = await writeState(client, thread.id);
    const body = { input: "next", fromThreadState: true };
    const headers = { "Idempotency-Key": "thread-seed-repeat" };
    const first = await turn(client, thread.id, body, headers);
    const again = await turn(client, thread.id, body, headers);
    expect(again.id).toBe(first.id);
    expect(seen(again)).toMatchObject({ runId: written.id });
    expect((await client.getThread(thread.id)).runCount).toBe(3);
  });

  it("accepts busy thread seeding when enqueue keeps the running turn", async () => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const { client, thread } = await start(wait);
    const running = await client.runOnThread(thread.id, { input: "busy" }, { background: true });
    try {
      const next = await client.send<StudioRunView>("POST", `/studio/v1/threads/${thread.id}/runs`, {
        input: "next", fromThreadState: true, multitaskStrategy: "enqueue"
      }, { Prefer: "respond-async" });
      expect(next.status).toBe("queued");
      expect((await client.getRun(running.id)).status).toBe("running");
      release();
      const finished = await client.join(running.id);
      expect(seen(await client.join(next.id))).toMatchObject({ runId: running.id, checkpointId: finished.checkpoints.at(-1)!.id });
    } finally { release(); await client.join(running.id); }
  });

  it("refuses opt-in on a stateless run without creating a run", async () => {
    const { client } = await start();
    await expect(client.send("POST", "/studio/v1/runs", { entry: "state-reader", input: "next", fromThreadState: true }))
      .rejects.toMatchObject({ status: 400, code: "invalid_run" });
    expect((await client.listRuns()).runs).toHaveLength(0);
  });
});
