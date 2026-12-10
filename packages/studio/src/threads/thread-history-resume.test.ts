// Deterministic HTTP fixtures over the real Studio routes: a thread history item's metadata is the metadata its run was
// started with, so a resume that adds metadata does not change the items; server-owned keys are left out by their exact
// names (and the `studio` prefix); and a thread whose runs are bridge runs refuses the filter whatever its entry is now.
// No model or provider call; the bridge run is a seeded index row, not a LangGraph execution.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { BRIDGE_ENTRY_KIND } from "@omega/studio-adapter-bridge";
import { StudioClient, withStudioToken, type StudioCheckpointState, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const workflow: AgentWorkflow = {
  id: "wait", name: "Wait", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "reply", kind: "wait", config: { resumeKey: "answer", reason: "Reply" } },
    { id: "final", kind: "output" }
  ],
  edges: [{ id: "input-reply", source: "input", target: "reply" }, { id: "reply-final", source: "reply", target: "final" }]
};
const enc = encodeURIComponent;
let server: StudioServerHandle;
let devStore: StudioDevStore;
let client: StudioClient;
let root: string;
let threadId: string;
let parked: StudioRunView;
let before: StudioCheckpointState[];

async function request(url: string, init: RequestInit = {}) {
  const response = await fetch(`${server.url}${url}`, withStudioToken(server.token, init));
  return { status: response.status, body: await response.json() as Record<string, any> };
}
const history = (query = "") => request(`/studio/v1/threads/${enc(threadId)}/history${query}`);

beforeAll(async () => {
  const artifacts = fileURLToPath(new URL("../../../../.omega/thread-history-resume/", import.meta.url));
  await mkdir(artifacts, { recursive: true });
  root = await mkdtemp(path.join(artifacts, "fixture-"));
  devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  server = await startStudioServer({
    devStore,
    project: { name: "history-resume", root, source: "manifest", secretValues: [], entries: [
      { id: "wait", kind: "workflow", label: "Wait", source: { module: "./wait.ts", export: "workflow" },
        body: { workflow, agents: [], tools: [], fixture: { workflow } } }
    ] }
  });
  client = new StudioClient({ baseUrl: server.url, token: server.token });
  threadId = (await client.createThread({ entryId: "wait" })).id;
  parked = await client.runOnThread(threadId, { input: "hello", metadata: { user: "a" } });
  before = (await history()).body.items as StudioCheckpointState[];
});
afterAll(async () => {
  await server?.close();
  devStore?.close();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

describe("thread history metadata after a resume", () => {
  it("keeps the metadata the run was started with on every item, without the keys a resume adds", async () => {
    expect(parked.status).toBe("waiting");
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((item) => item.metadata?.user === "a" && !Object.hasOwn(item.metadata ?? {}, "note"))).toBe(true);
    const resumed = await request(`/studio/v1/runs/${enc(parked.id)}/resume`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ checkpointId: parked.checkpoints.at(-1)!.id, metadata: { workflowResumes: { answer: "yes" }, note: "x" } })
    });
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    expect(resumed.body.status).toBe("succeeded");

    const after = (await history()).body.items as StudioCheckpointState[];
    expect(after.length).toBeGreaterThan(before.length);
    for (const item of after) {
      expect(item.metadata?.user, JSON.stringify(item.metadata)).toBe("a");
      expect(Object.hasOwn(item.metadata ?? {}, "note"), JSON.stringify(item.metadata)).toBe(false);
    }
    // The page read before the resume reads the same after it.
    const kept = after.filter((item) => before.some((old) => old.checkpoint.id === item.checkpoint.id));
    expect(kept.map((item) => item.metadata)).toEqual(before.map((item) => item.metadata));
    expect((await history(`?metadata=${enc(JSON.stringify({ note: "x" }))}`)).body.items).toEqual([]);
    expect(((await history(`?metadata=${enc(JSON.stringify({ user: "a" }))}`)).body.items as unknown[]).length).toBe(after.length);
  });
});

describe("thread history server-owned metadata keys", () => {
  it("leaves out the server-owned keys by their exact names and the studio prefix, and keeps keys that only start like them", async () => {
    const thread = (await client.createThread({ entryId: "wait" })).id;
    await client.runOnThread(thread, { input: "hello", metadata: {
      threadStateNote: "kept", workflowResumesSeen: 1, studioNote: "dropped", user: "b"
    } });
    const items = (await request(`/studio/v1/threads/${enc(thread)}/history`)).body.items as StudioCheckpointState[];
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item.metadata).toMatchObject({ threadStateNote: "kept", workflowResumesSeen: 1, user: "b" });
      expect(Object.hasOwn(item.metadata ?? {}, "studioNote")).toBe(false);
    }
  });
});

describe("thread history on a thread of bridge runs", () => {
  it("treats a thread with a bridge run as a bridge thread, though its entry is not a bridge entry now: metadata and checkpoint go by native rows, which there are none of", async () => {
    const thread = (await client.createThread({ entryId: "wait" })).id;
    const id = `run_${randomUUID()}`, at = new Date().toISOString();
    const bridged: AgentWorkflow = { ...workflow, metadata: { studioAdapter: BRIDGE_ENTRY_KIND } };
    devStore.index.start({ id, workflowId: bridged.id, workflow: bridged, input: { input: "x" }, traceId: randomUUID(), executionId: randomUUID(),
      createdAt: at, startedAt: at, status: "succeeded", steps: [], checkpoints: [] }, undefined);
    devStore.threads.link({ runId: id, threadId: thread, entryId: "wait", createdAt: at });
    const base = `/studio/v1/threads/${enc(thread)}/history`;
    // No native process to read: an empty metadata filter keeps everything, a native key matches nothing, no 400.
    expect((await request(`${base}?metadata=${enc("{}")}`)).status).toBe(200);
    expect(await request(`${base}?metadata=${enc('{"source":"loop"}')}`)).toMatchObject({ status: 200, body: { items: [], before: null } });
    // checkpoint is a native root checkpoint id: none is known here.
    expect(await request(`${base}?checkpoint=cp`)).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found" } } });
  });
});

describe("thread history metadata on a copied thread", () => {
  it("keeps the start metadata of every copied run, including the checkpoints from before a resume", async () => {
    const source = (await client.createThread({ entryId: "wait" })).id;
    const run = await client.runOnThread(source, { input: "hello", metadata: { user: "c" } });
    const resumed = await request(`/studio/v1/runs/${enc(run.id)}/resume`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ checkpointId: run.checkpoints.at(-1)!.id, metadata: { workflowResumes: { answer: "yes" }, note: "x" } })
    });
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    const original = (await request(`/studio/v1/threads/${enc(source)}/history`)).body.items as StudioCheckpointState[];
    expect(original.length).toBeGreaterThan(0);
    const copy = (await client.copyThread(source)).id;
    const copied = (await request(`/studio/v1/threads/${enc(copy)}/history`)).body.items as StudioCheckpointState[];
    expect(copied.length).toBe(original.length);
    for (const item of copied) {
      expect(item.metadata?.user, JSON.stringify(item.metadata)).toBe("c");
      expect(Object.hasOwn(item.metadata ?? {}, "note"), JSON.stringify(item.metadata)).toBe(false);
    }
  });
});
