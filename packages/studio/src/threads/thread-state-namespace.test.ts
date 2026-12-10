// A subgraph's checkpoints by namespace (checkpointNs) on the thread state, history and state-write routes, for
// native workflows whose parent checkpoints record their waiting or failed children. Deterministic native workflows
// over real HTTP routes and SQLite; no model, no provider, no external service.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow, JsonObject } from "@omega/core";
import { STUDIO_COMPONENT_SCHEMAS, StudioClient, validateStudioJsonSchema } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const SCRATCH = fileURLToPath(new URL("../../../../.omega/thread-state-namespace/", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const asking: AgentWorkflow = {
  id: "asking", name: "Asking child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "ask", kind: "wait", config: { resumeKey: "answer" } }, { id: "out", kind: "output" }],
  edges: [{ id: "a", source: "in", target: "ask" }, { id: "b", source: "ask", target: "out" }]
};
const around = (id: string, kind: "workflow" | "map", child: AgentWorkflow): AgentWorkflow => ({
  id, name: id, entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "mid", kind, config: { workflow: child as unknown as JsonObject } }, { id: "final", kind: "output" }],
  edges: [{ id: "i-m", source: "input", target: "mid" }, { id: "m-f", source: "mid", target: "final" }]
});
// A child that waits twice: its first waiting checkpoint is recorded only in an older parent checkpoint.
const twice: AgentWorkflow = {
  id: "twice", name: "Asking twice", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "first", kind: "wait", config: { resumeKey: "first" } },
    { id: "second", kind: "wait", config: { resumeKey: "second" } }, { id: "out", kind: "output" }],
  edges: [{ id: "a", source: "in", target: "first" }, { id: "b", source: "first", target: "second" }, { id: "c", source: "second", target: "out" }]
};
const parent = around("parent", "workflow", asking);
const twoWaits = around("two-waits", "workflow", twice);
const mapped = around("mapped", "map", asking);
// A child that runs to its end while the parent then waits at its own node: the child has no next step.
const finishing: AgentWorkflow = {
  id: "finishing", name: "Finishing child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output" }], edges: [{ id: "a", source: "in", target: "out" }]
};
const parentWaits: AgentWorkflow = {
  id: "parent-waits", name: "Parent waits after the child", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "mid", kind: "workflow", config: { workflow: finishing as unknown as JsonObject } },
    { id: "z", kind: "wait", config: { resumeKey: "z" } }, { id: "final", kind: "output" }],
  edges: [{ id: "i-m", source: "input", target: "mid" }, { id: "m-z", source: "mid", target: "z" }, { id: "z-f", source: "z", target: "final" }]
};
const nested = around("nested", "workflow", around("inner", "workflow", asking));
const schemas = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const expectSchema = (name: string, body: unknown) =>
  expect(validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, body, schemas)).toEqual([]);

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "namespace-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = {
    name: "namespace-test", root: dir, source: "manifest", secretValues: [],
    entries: [parent, mapped, nested, twoWaits, parentWaits].map((workflow) => ({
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

describe("subgraph checkpoints by namespace", () => {
  it("reads the waiting child's state by its namespace, as subgraphs=true reports it", async () => {
    const { client, state } = await fixture();
    const thread = await client.createThread({ entryId: "parent" });
    const run = await client.runOnThread(thread.id, { input: "go" });
    expect(run.status).toBe("waiting");
    const listed = (await state(thread.id, "?subgraphs=true")).body.subgraphs[0];
    const child = await state(thread.id, "?checkpointNs=mid");
    expect(child.status).toBe(200);
    expect(child.body).toMatchObject({ threadId: thread.id, runId: listed.state.runId, checkpointNs: "mid" });
    expect(child.body.state).toEqual(listed.state);
    expectSchema("StudioThreadState", child.body);
  });

  it("selects a child checkpoint by namespace and id, also after the parent finished", async () => {
    const { client, state } = await fixture();
    const thread = await client.createThread({ entryId: "parent" });
    const waiting = await client.runOnThread(thread.id, { input: "go" });
    const listed = (await state(thread.id, "?subgraphs=true")).body.subgraphs[0];
    const childCheckpoint = listed.state.checkpointId as string;
    const resumed = await client.resume(waiting.id, { checkpointId: waiting.lastCheckpointId!, metadata: { workflowResumes: { "mid/answer": "ok" } } });
    expect(resumed.status).toBe("succeeded");
    const selected = await state(thread.id, `?checkpointNs=mid&checkpointId=${encodeURIComponent(childCheckpoint)}`);
    expect(selected.status).toBe(200);
    expect(selected.body).toMatchObject({ runId: listed.state.runId, checkpointNs: "mid", state: { checkpointId: childCheckpoint, status: "waiting" } });
    // The parent's own checkpoint id does not name a checkpoint in the child's namespace.
    const wrong = await state(thread.id, `?checkpointNs=mid&checkpointId=${encodeURIComponent(waiting.lastCheckpointId!)}`);
    expect(wrong).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found" } } });
  });

  it("lists a namespace's checkpoints newest first, each once, and pages from one of them", async () => {
    const { client, state, history } = await fixture();
    const thread = await client.createThread({ entryId: "parent" });
    await client.runOnThread(thread.id, { input: "go" });
    const listed = (await state(thread.id, "?subgraphs=true")).body.subgraphs[0];
    const page = await history(thread.id, "?checkpointNs=mid");
    expect(page.status).toBe(200);
    const items = page.body.items as Array<Record<string, any>>;
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]!.checkpoint.id).toBe(listed.state.checkpointId);
    expect(new Set(items.map((item) => item.checkpoint.id)).size).toBe(items.length);
    for (const item of items) expect(item).toMatchObject({ runId: listed.state.runId, threadId: thread.id, checkpointNs: "mid" });
    expectSchema("StudioHistoryPage", page.body);
    const from = await history(thread.id, `?checkpointNs=mid&checkpoint=${encodeURIComponent(items.at(-1)!.checkpoint.id)}`);
    expect(from.body.items.map((item: { checkpoint: { id: string } }) => item.checkpoint.id)).toEqual([items.at(-1)!.checkpoint.id]);
  });

  it("orders a namespace's checkpoints by when the child made them, so before pages strictly older ones", async () => {
    const { client, history } = await fixture();
    const thread = await client.createThread({ entryId: "two-waits" });
    const waiting = await client.runOnThread(thread.id, { input: "go" });
    expect(waiting.status).toBe("waiting");
    const again = await client.resume(waiting.id, { checkpointId: waiting.lastCheckpointId!, metadata: { workflowResumes: { "mid/first": "one" } } });
    expect(again.status).toBe("waiting");
    const items = (await history(thread.id, "?checkpointNs=mid&limit=200")).body.items as Array<Record<string, any>>;
    const times = items.map((item) => item.checkpoint.createdAt as string);
    expect(times).toEqual([...times].sort().reverse());
    expect(items.filter((item) => item.checkpoint.phase === "waiting")).toHaveLength(2);
    for (let index = 0; index < items.length - 1; index += 1) {
      const older = (await history(thread.id, `?checkpointNs=mid&limit=200&before=${encodeURIComponent(items[index]!.checkpoint.id)}`)).body.items;
      expect(older.map((item: { checkpoint: { id: string } }) => item.checkpoint.id)).toEqual(items.slice(index + 1).map((item) => item.checkpoint.id));
    }
  });

  it("needs the checkpoint id to pick one map item, and reads it with one", async () => {
    const { client, state } = await fixture();
    const thread = await client.createThread({ entryId: "mapped" });
    await client.runOnThread(thread.id, { input: ["first", "second"] });
    const items = (await state(thread.id, "?subgraphs=true")).body.subgraphs as Array<Record<string, any>>;
    expect(await state(thread.id, "?checkpointNs=mid")).toMatchObject({ status: 400, body: { error: { code: "invalid_request", details: { field: "checkpointNs" } } } });
    const second = await state(thread.id, `?checkpointNs=mid&checkpointId=${encodeURIComponent(items[1]!.state.checkpointId)}`);
    expect(second.status).toBe(200);
    expect(second.body.state.values.input).toBe("second");
  });

  it("reads a nested namespace one level further down", async () => {
    const { client, state } = await fixture();
    const thread = await client.createThread({ entryId: "nested" });
    await client.runOnThread(thread.id, { input: "go" });
    const inner = (await state(thread.id, "?subgraphs=true")).body.subgraphs[0].subgraphs[0];
    expect(inner.namespace).toBe("mid:mid");
    const read = await state(thread.id, "?checkpointNs=mid%3Amid");
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ runId: inner.state.runId, checkpointNs: "mid:mid", state: { checkpointId: inner.state.checkpointId } });
  });

  it("refuses an unknown namespace with checkpoint_not_found and a bad one with its field", async () => {
    const { client, state, history } = await fixture();
    const thread = await client.createThread({ entryId: "parent" });
    await client.runOnThread(thread.id, { input: "go" });
    expect(await state(thread.id, "?checkpointNs=nowhere")).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found" } } });
    expect(await state(thread.id, "?checkpointNs=")).toMatchObject({ status: 400, body: { error: { details: { field: "checkpointNs" } } } });
    expect(await history(thread.id, "?checkpointNs=")).toMatchObject({ status: 400, body: { error: { details: { field: "checkpointNs" } } } });
  });

  it("writes values into a direct child at one of its checkpoints, as a new paused run", async () => {
    const { client, state, history, write } = await fixture();
    const thread = await client.createThread({ entryId: "parent" });
    // An object input, so the child's input node has an object output a field can be added to.
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const items = (await history(thread.id, "?checkpointNs=mid")).body.items as Array<Record<string, any>>;
    const afterInput = items.find((item) => item.checkpoint.phase === "after_superstep" && item.checkpoint.completedNodeIds.includes("in"));
    expect(afterInput).toBeDefined();
    const written = await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointId: afterInput!.checkpoint.id, checkpointNs: "mid" });
    expect(written.status).toBe(201);
    expect(written.body.run.status).toBe("paused");
    expect(written.body.plan.editedNodeIds).toEqual(["mid/in"]);
    // The new run holds the child seeded from the edit: read it back by namespace.
    const child = await state(thread.id, "?checkpointNs=mid");
    expect(child.status).toBe(200);
    expect(child.body.state.values.nodes.in).toEqual({ topic: "go", note: "edited" });
  });

  it("answers an unknown checkpoint on a state write with 404 checkpoint_not_found, as the read does", async () => {
    const { client, state, write } = await fixture();
    const thread = await client.createThread({ entryId: "parent" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const read = await state(thread.id, "?checkpointNs=mid&checkpointId=no-such-checkpoint");
    expect(read).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found" } } });
    const withNamespace = await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointId: "no-such-checkpoint", checkpointNs: "mid" });
    expect(withNamespace).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found", details: { checkpointId: "no-such-checkpoint", checkpointNs: "mid" } } } });
    const withoutNamespace = await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointId: "no-such-checkpoint" });
    expect(withoutNamespace).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found", details: { checkpointId: "no-such-checkpoint" } } } });
    expect((await client.getThread(thread.id)).runCount).toBe(1);
  });

  it("writes at the newest writable checkpoint of a namespace when no checkpoint id is named, and Continue runs from it", async () => {
    const { client, state, history, write } = await fixture();
    const thread = await client.createThread({ entryId: "parent" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const items = (await history(thread.id, "?checkpointNs=mid")).body.items as Array<Record<string, any>>;
    // The checkpoint LangGraph's update_state with only a checkpoint_ns lands on: the newest one after a step with a next step.
    const newest = items.find((item) => item.checkpoint.phase === "after_superstep" && item.checkpoint.nextNodeIds.length > 0)!;
    expect(newest).toBeDefined();
    const written = await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointNs: "mid" });
    expect(written.status).toBe(201);
    expect(written.body.run.status).toBe("paused");
    expect(written.body.plan).toMatchObject({ editedNodeIds: ["mid/in"] });
    const child = await state(thread.id, "?checkpointNs=mid");
    expect(child.body.state.values.nodes.in).toEqual({ topic: "go", note: "edited" });
    // Naming that checkpoint's id gives the same plan.
    const named = await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointNs: "mid", checkpointId: newest.checkpoint.id });
    expect(named.status).toBe(201);
    expect(named.body.plan.checkpointId).toBe(written.body.plan.checkpointId);
    // asNode defaults to the one child node that finished in that step.
    const defaulted = await write(thread.id, { values: { note: "again" }, checkpointNs: "mid" });
    expect(defaulted.status).toBe(201);
    expect(defaulted.body.plan.editedNodeIds).toEqual(["mid/in"]);
    const continued = await client.continueRun(written.body.run.id);
    expect(continued.status).toBe("waiting");
  });

  it("answers 404 checkpoint_not_found naming the namespace when it has no writable checkpoint", async () => {
    const { client, write } = await fixture();
    const thread = await client.createThread({ entryId: "parent" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const unknown = await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointNs: "nowhere" });
    expect(unknown).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found", details: { checkpointNs: "nowhere" } } } });
    // A node that did not finish in the namespace has no writable checkpoint either.
    const noNode = await write(thread.id, { values: { note: "edited" }, asNode: "out", checkpointNs: "mid" });
    expect(noNode).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found", details: { checkpointNs: "mid" } } } });
    expect((await client.getThread(thread.id)).runCount).toBe(1);
  });

  it("needs the checkpoint id to pick one map item for a write, as for a read", async () => {
    const { client, write } = await fixture();
    const thread = await client.createThread({ entryId: "mapped" });
    await client.runOnThread(thread.id, { input: ["first", "second"] });
    expect(await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointNs: "mid" }))
      .toMatchObject({ status: 400, body: { error: { code: "invalid_request", details: { field: "checkpointNs" } } } });
    expect((await client.getThread(thread.id)).runCount).toBe(1);
  });

  it("refuses a write at the checkpoint a nested child waits at, as for a direct child (writes at its finished steps are in thread-state-deep-namespace.test.ts)", async () => {
    const { client, history, write } = await fixture();
    const thread = await client.createThread({ entryId: "nested" });
    await client.runOnThread(thread.id, { input: "go" });
    const items = (await history(thread.id, "?checkpointNs=mid%3Amid")).body.items as Array<Record<string, any>>;
    const written = await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointId: items[0]!.checkpoint.id, checkpointNs: "mid:mid" });
    expect(written).toMatchObject({ status: 422, body: { error: { code: "patch_requires_after_step_checkpoint" } } });
  });

  it("takes a write into a nested namespace with no checkpoint id to the descendant's newest writable checkpoint, as the id form does, and refuses what does not fit", async () => {
    const { client, write } = await fixture();
    const thread = await client.createThread({ entryId: "nested" });
    await client.runOnThread(thread.id, { input: "go" });
    // The descendant's input node outputs a string, so adding a field to it is refused by the planner; nothing is written.
    const written = await write(thread.id, { values: { note: "edited" }, asNode: "in", checkpointNs: "mid:mid" });
    expect(written).toMatchObject({ status: 422, body: { error: { code: "patch_invalid_pointer" } } });
    const defaulted = await write(thread.id, { values: { note: "edited" }, checkpointNs: "mid:mid" });
    expect(defaulted.status).toBe(422);
    expect((await client.getThread(thread.id)).runCount).toBe(1);
  });

  it("writes at a finished child's last checkpoint when no checkpoint id is named, and Continue runs the parent's next node", async () => {
    const { client, state, write } = await fixture();
    const thread = await client.createThread({ entryId: "parent-waits" });
    await client.runOnThread(thread.id, { input: { topic: "go" } });
    const written = await write(thread.id, { values: { note: "edited" }, asNode: "out", checkpointNs: "mid" });
    expect(written.status).toBe(201);
    expect(written.body.run.status).toBe("paused");
    expect(written.body.plan.editedNodeIds).toEqual(["mid/out"]);
    expect(written.body.plan.willRun).toEqual(["mid", "z", "final"]);
    const continued = await client.continueRun(written.body.run.id);
    expect(continued.status).toBe("waiting");
    const parentState = await state(thread.id);
    expect(parentState.body.state.next).toEqual(["z"]);
    // asNode defaults to the one child node that finished in that step.
    const other = await client.createThread({ entryId: "parent-waits" });
    await client.runOnThread(other.id, { input: { topic: "go" } });
    const defaulted = await write(other.id, { values: { note: "again" }, checkpointNs: "mid" });
    expect(defaulted.status).toBe(201);
    expect(defaulted.body.plan.editedNodeIds).toEqual(["mid/out"]);
  });
});
