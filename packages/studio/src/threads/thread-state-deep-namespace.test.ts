// A subgraph's checkpoints at any depth (checkpointNs a:b): the grandchild's finished-step checkpoints come from the child
// checkpoint store, and a write at one of them forks the run there. Deterministic native workflows over real HTTP routes and
// SQLite; no model, no provider, no external service.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow, JsonObject } from "@omega/core";
import { STUDIO_COMPONENT_SCHEMAS, StudioClient, validateStudioJsonSchema } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const SCRATCH = fileURLToPath(new URL("../../../../.omega/thread-state-deep-namespace/", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });


const asking: AgentWorkflow = {
  id: "asking", name: "Asking child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "ask", kind: "wait", config: { resumeKey: "answer" } }, { id: "out", kind: "output" }],
  edges: [{ id: "a", source: "in", target: "ask" }, { id: "b", source: "ask", target: "out" }]
};
// Two nodes finish in the same step, so a write at that step cannot default `asNode`.
const fanned: AgentWorkflow = {
  id: "fanned", name: "Fanned child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "left", kind: "decision", config: { input: { side: "left" } } }, { id: "right", kind: "decision", config: { input: { side: "right" } } },
    { id: "ask", kind: "wait", config: { resumeKey: "answer" } }, { id: "out", kind: "output" }],
  edges: [{ id: "a", source: "in", target: "left" }, { id: "b", source: "in", target: "right" }, { id: "c", source: "left", target: "ask" }, { id: "d", source: "right", target: "ask" }, { id: "e", source: "ask", target: "out" }]
};
const around = (id: string, child: AgentWorkflow): AgentWorkflow => ({
  id, name: id, entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "mid", kind: "workflow", config: { workflow: child as unknown as JsonObject } }, { id: "final", kind: "output" }],
  edges: [{ id: "i-m", source: "input", target: "mid" }, { id: "m-f", source: "mid", target: "final" }]
});
const nested = around("nested", around("inner", asking));
const fannedNested = around("fanned-nested", around("fanned-inner", fanned));
// A grandchild that runs to its end while its parent then waits at its own node: the grandchild has no next step.
const finishing: AgentWorkflow = {
  id: "finishing", name: "Finishing child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output" }], edges: [{ id: "a", source: "in", target: "out" }]
};
const waitsAfter: AgentWorkflow = {
  id: "waits-after", name: "Waits after the grandchild", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "mid", kind: "workflow", config: { workflow: finishing as unknown as JsonObject } },
    { id: "z", kind: "wait", config: { resumeKey: "z" } }, { id: "final", kind: "output" }],
  edges: [{ id: "i-m", source: "input", target: "mid" }, { id: "m-z", source: "mid", target: "z" }, { id: "z-f", source: "z", target: "final" }]
};
const finishedNested = around("finished-nested", waitsAfter);
// A grandchild with two writable steps: one after its input step (next: step), one after step (next: ask).
const twoSteps: AgentWorkflow = {
  id: "two-steps", name: "Two-step child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "step", kind: "decision", config: { input: { side: "step" } } }, { id: "ask", kind: "wait", config: { resumeKey: "answer" } }, { id: "out", kind: "output" }],
  edges: [{ id: "a", source: "in", target: "step" }, { id: "b", source: "step", target: "ask" }, { id: "c", source: "ask", target: "out" }]
};
const twoStepsNested = around("two-steps-nested", around("two-steps-inner", twoSteps));
const schemas = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const expectSchema = (name: string, body: unknown) =>
  expect(validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, body, schemas)).toEqual([]);

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "deep-namespace-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = {
    name: "deep-namespace-test", root: dir, source: "manifest", secretValues: [],
    entries: [nested, fannedNested, finishedNested, twoStepsNested].map((workflow) => ({
      id: workflow.id, kind: "workflow", label: workflow.name, source: { module: `./${workflow.id}.ts`, export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow } }
    }))
  };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${server.url}${route}`, {
      method, headers: { authorization: `Bearer ${server.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, body: JSON.parse(await response.text()) as Record<string, any> };
  };
  const state = (threadId: string, query = "") => call("GET", `/studio/v1/threads/${encodeURIComponent(threadId)}/state${query}`);
  const history = (threadId: string, query = "") => call("GET", `/studio/v1/threads/${encodeURIComponent(threadId)}/history${query}`);
  const write = (threadId: string, body: unknown) => call("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, body);
  return { client, state, history, write };
}

const afterStep = (items: Array<Record<string, any>>, node: string) =>
  items.find((item) => item.checkpoint.phase === "after_superstep" && item.checkpoint.completedNodeIds.includes(node));

describe("a grandchild's checkpoints by namespace", () => {
  it("lists the grandchild's finished-step checkpoints, not only the one it waits at", async () => {
    const { client, history } = await fixture();
    const thread = await client.createThread({ entryId: "nested" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const page = await history(thread.id, "?checkpointNs=mid%3Amid&limit=200");
    expect(page.status).toBe(200);
    const items = page.body.items as Array<Record<string, any>>;
    expect(afterStep(items, "in"), "the grandchild's checkpoint after its input step").toBeDefined();
    expect(items.filter((item) => item.checkpoint.phase === "waiting")).toHaveLength(1);
    for (const item of items) expect(item).toMatchObject({ threadId: thread.id, checkpointNs: "mid:mid" });
    expect(new Set(items.map((item) => item.checkpoint.id)).size).toBe(items.length);
    expectSchema("StudioHistoryPage", page.body);
  });

  it("reads the state at one of them by namespace and id", async () => {
    const { client, state, history } = await fixture();
    const thread = await client.createThread({ entryId: "nested" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const items = (await history(thread.id, "?checkpointNs=mid%3Amid&limit=200")).body.items as Array<Record<string, any>>;
    const at = afterStep(items, "in")!;
    const read = await state(thread.id, `?checkpointNs=mid%3Amid&checkpointId=${encodeURIComponent(at.checkpoint.id)}`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ threadId: thread.id, runId: at.runId, checkpointNs: "mid:mid", state: { checkpointId: at.checkpoint.id, phase: "after_superstep" } });
    expectSchema("StudioThreadState", read.body);
  });

  it("writes values into the grandchild at a finished step, and the new run holds the edit there", async () => {
    const { client, state, history, write } = await fixture();
    const thread = await client.createThread({ entryId: "nested" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const items = (await history(thread.id, "?checkpointNs=mid%3Amid&limit=200")).body.items as Array<Record<string, any>>;
    const at = afterStep(items, "in")!;
    // No asNode: the one node that finished at that step (the grandchild's input) is the default.
    const written = await write(thread.id, { values: { note: "edited" }, checkpointId: at.checkpoint.id, checkpointNs: "mid:mid" });
    expect(written.status).toBe(201);
    expect(written.body.run.status).toBe("paused");
    expect(written.body.plan.editedNodeIds).toEqual(["mid/mid/in"]);
    const child = await state(thread.id, "?checkpointNs=mid%3Amid");
    expect(child.status).toBe(200);
    expect(child.body.state.values.nodes.in).toEqual({ topic: "go", note: "edited" });
  });

  it("asks which node the values are written as when two finished in that step", async () => {
    const { client, history, write } = await fixture();
    const thread = await client.createThread({ entryId: "fanned-nested" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const items = (await history(thread.id, "?checkpointNs=mid%3Amid&limit=200")).body.items as Array<Record<string, any>>;
    const both = items.find((item) => item.checkpoint.phase === "after_superstep" && item.checkpoint.completedNodeIds.includes("left") && item.checkpoint.completedNodeIds.includes("right"));
    expect(both, "the step where both nodes finished").toBeDefined();
    const written = await write(thread.id, { values: { note: "edited" }, checkpointId: both!.checkpoint.id, checkpointNs: "mid:mid" });
    expect(written).toMatchObject({ status: 422, body: { error: { code: "as_node_required" } } });
  });

  it("refuses a write at the checkpoint the grandchild waits at, as for a direct child", async () => {
    const { client, history, write } = await fixture();
    const thread = await client.createThread({ entryId: "nested" });
    await client.runOnThread(thread.id, { input: "go" });
    const items = (await history(thread.id, "?checkpointNs=mid%3Amid&limit=200")).body.items as Array<Record<string, any>>;
    const waiting = items.find((item) => item.checkpoint.phase === "waiting")!;
    const written = await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointId: waiting.checkpoint.id, checkpointNs: "mid:mid" });
    expect(written).toMatchObject({ status: 422, body: { error: { code: "patch_requires_after_step_checkpoint" } } });
  });

  it("writes with no checkpoint id at the grandchild's newest writable checkpoint and reads the edit back", async () => {
    const { client, state, write } = await fixture();
    const thread = await client.createThread({ entryId: "nested" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const written = await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointNs: "mid:mid" });
    expect(written.status).toBe(201);
    expect(written.body.run.status).toBe("paused");
    expect(written.body.plan.editedNodeIds).toEqual(["mid/mid/in"]);
    const child = await state(thread.id, "?checkpointNs=mid%3Amid");
    expect(child.status).toBe(200);
    expect(child.body.state.values.nodes.in).toEqual({ topic: "go", note: "edited" });
  });

  it("writes with no checkpoint id at a finished grandchild's last checkpoint, when no writable checkpoint has the named node finishing", async () => {
    const { client, history, write } = await fixture();
    const thread = await client.createThread({ entryId: "finished-nested" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const items = (await history(thread.id, "?checkpointNs=mid%3Amid&limit=200")).body.items as Array<Record<string, any>>;
    expect(items.some((item) => item.checkpoint.phase === "after_superstep" && item.checkpoint.nextNodeIds.length === 0), "the finished grandchild's last checkpoint").toBe(true);
    // The step where `out` finished schedules nothing after it, so only the finished-child pass can take this write.
    const written = await write(thread.id, { values: { note: "edited" }, asNode: "out", checkpointNs: "mid:mid" });
    expect(written.status).toBe(201);
    expect(written.body.run.status).toBe("paused");
    expect(written.body.plan.editedNodeIds).toEqual(["mid/mid/out"]);
  });

  it("answers 404 for a named checkpoint the grandchild did not record, and starts no run", async () => {
    const { client, write } = await fixture();
    const thread = await client.createThread({ entryId: "nested" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const written = await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointId: "no-such-checkpoint", checkpointNs: "mid:mid" });
    expect(written).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found", details: { checkpointId: "no-such-checkpoint", checkpointNs: "mid:mid" } } } });
    expect((await client.getThread(thread.id)).runCount).toBe(1);
  });

  it("answers a write with no checkpoint id into a namespace the child has no such descendant in with 422 fork_child_level, naming the direct child", async () => {
    const { client, write } = await fixture();
    const thread = await client.createThread({ entryId: "nested" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const written = await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointNs: "mid:nowhere" });
    expect(written).toMatchObject({ status: 422, body: { error: { code: "fork_child_level", details: { checkpointNs: "mid:nowhere", nodeId: "mid" } } } });
    expect((await client.getThread(thread.id)).runCount).toBe(1);
  });

  it("answers 404 checkpoint_not_found, not fork_child_level, for a write with no id into an existing deep namespace whose asNode matches no checkpoint", async () => {
    const { client, write } = await fixture();
    const thread = await client.createThread({ entryId: "nested" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const written = await write(thread.id, { values: { note: "edited" }, asNode: "ghost", checkpointNs: "mid:mid" });
    expect(written).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found", details: { checkpointNs: "mid:mid" } } } });
    expect((await client.getThread(thread.id)).runCount).toBe(1);
  });

  it("writes with no checkpoint id at the NEWEST of a grandchild's two writable steps", async () => {
    const { client, write } = await fixture();
    const thread = await client.createThread({ entryId: "two-steps-nested" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    // Two writable checkpoints exist: after `in` and after `step`. The newest is after `step`, whose one finished node is `step`.
    const written = await write(thread.id, { values: { note: "edited" }, checkpointNs: "mid:mid" });
    expect(written.status).toBe(201);
    expect(written.body.plan.editedNodeIds).toEqual(["mid/mid/step"]);
  });
});
