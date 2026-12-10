// Deterministic HTTP fixtures: real checkpoint history, no model/provider calls.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { StudioClient, withStudioToken, type StudioHistoryPage, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";

const workflow: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }],
  edges: [{ id: "edge", source: "input", target: "final" }]
};
let server: StudioServerHandle;
let root: string;
let client: StudioClient;
let threadId: string;
let emptyThreadId: string;
let first: StudioRunView;
let second: StudioRunView;
let foreign: StudioRunView;
let stateless: StudioRunView;
let expected: StudioHistoryPage["items"];
const enc = encodeURIComponent;
const historyPath = () => `/studio/v1/threads/${enc(threadId)}/history`;
async function request(url: string) {
  const response = await fetch(`${server.url}${url}`, withStudioToken(server.token));
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  const artifacts = fileURLToPath(new URL("../../../../.omega/thread-history-filters/", import.meta.url));
  await mkdir(artifacts, { recursive: true });
  root = await mkdtemp(path.join(artifacts, "fixture-"));
  server = await startStudioServer({
    store: new InMemoryWorkflowRunStore(),
    project: { name: "history-filters", root, source: "manifest", secretValues: [], entries: [
      { id: "echo", kind: "workflow", label: "Echo", source: { module: "./echo.ts", export: "workflow" },
        body: { workflow, agents: [], tools: [], fixture: { workflow } } }
    ] }
  });
  client = new StudioClient({ baseUrl: server.url, token: server.token });
  threadId = (await client.createThread({ entryId: "echo", metadata: { team: "a" } })).id;
  first = await client.runOnThread(threadId, { input: "first" });
  second = await client.runOnThread(threadId, { input: "second" });
  const other = await client.createThread({ entryId: "echo" });
  foreign = await client.runOnThread(other.id, { input: "foreign" });
  stateless = await client.run({ entry: "echo", input: "stateless" });
  emptyThreadId = (await client.createThread({ entryId: "echo" })).id;
  expected = [second, first].flatMap((run) => [...run.checkpoints].reverse()
    .map((checkpoint) => ({
      runId: run.id, threadId, checkpoint,
      metadata: { source: checkpoint.superstep === -1 ? "input" : "loop", step: checkpoint.superstep, run_id: run.id }
    })));
});
afterAll(async () => {
  await server?.close();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

describe("thread history cursor contract", () => {
  it("keeps no-parameter newest-first history and empty history unchanged", async () => {
    expect(expected.length).toBeGreaterThan(2);
    expect(expected.length).toBeLessThan(20);
    expect(await request(historyPath())).toEqual({ status: 200, body: { order: "newest_first", items: expected, before: null } });
    expect(await client.threadHistory(emptyThreadId)).toEqual({ order: "newest_first", items: [], before: null });
    expect(expected.every((item) => !("metadata" in item.checkpoint))).toBe(true);
  });

  it("excludes the cursor and returns the older tail across runs before applying limit", async () => {
    const cursor = expected[second.checkpoints.length - 2]!.checkpoint.id;
    const older = expected.slice(second.checkpoints.length - 1);
    expect(await client.threadHistory(threadId, { before: cursor })).toEqual({ order: "newest_first", items: older, before: null });
    const page = await client.threadHistory(threadId, { before: cursor, limit: 2 });
    expect(page.items).toEqual(older.slice(0, 2));
    expect(page.items.map((item) => item.runId)).toEqual([second.id, first.id]);
    expect(page.before).toBe(older.length > 2 ? older[1]!.checkpoint.id : null);
    expect(await client.threadHistory(threadId, { before: expected.at(-1)!.checkpoint.id }))
      .toEqual({ order: "newest_first", items: [], before: null });
  });

  it.each(["unknown", "foreign", "stateless"])("returns checkpoint_not_found for a %s cursor", async (kind) => {
    const before = kind === "foreign" ? foreign.checkpoints[0]!.id : kind === "stateless" ? stateless.checkpoints[0]!.id : "absent";
    expect(await request(`${historyPath()}?before=${enc(before)}`)).toMatchObject({
      status: 404, body: { error: { code: "checkpoint_not_found" } }
    });
  });

  it("distinguishes an empty history's missing checkpoint from a missing thread", async () => {
    expect(await request(`/studio/v1/threads/${enc(emptyThreadId)}/history?before=absent`))
      .toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found" } } });
    expect(await request("/studio/v1/threads/no-such-thread/history"))
      .toMatchObject({ status: 404, body: { error: { code: "thread_not_found" } } });
  });

  it.each([
    ["before=", "before"], ["before=%20%20", "before"],
    ["before=absent&before=another", "before"], ["limit=1&limit=2", "limit"],
    ["limit=", "limit"], ["limit=0", "limit"], ["limit=201", "limit"],
    ["limit=-1", "limit"], ["limit=1.5", "limit"], ["limit=abc", "limit"],
    ["limit=9007199254740992", "limit"], ["unknown=value", "unknown"],
    ["offset=1", "offset"],
    ["metadata=not-json", "metadata"], ["metadata=%5B%5D", "metadata"]
  ])("rejects %s with invalid_request and details.field", async (query, field) => {
    expect(await request(`${historyPath()}?${query}`)).toMatchObject({
      status: 400, body: { error: { code: "invalid_request", details: { field } } }
    });
  });

  it("rejects a repeated valid before cursor instead of silently taking the first", async () => {
    const before = enc(expected[0]!.checkpoint.id);
    expect(await request(`${historyPath()}?before=${before}&before=${before}`)).toMatchObject({
      status: 400, body: { error: { code: "invalid_request", details: { field: "before" } } }
    });
  });

  it("retains the default 20-item page and a stable older tail when newer runs arrive", async () => {
    const thread = await client.createThread({ entryId: "echo" });
    const runs: StudioRunView[] = [];
    for (let n = 0; n < Math.ceil(21 / first.checkpoints.length); n += 1) {
      runs.unshift(await client.runOnThread(thread.id, { input: n }));
    }
    const ids = runs.flatMap((run) => [...run.checkpoints].reverse().map((checkpoint) => checkpoint.id));
    const page = await client.threadHistory(thread.id);
    expect(page.items.map((item) => item.checkpoint.id)).toEqual(ids.slice(0, 20));
    expect(page.before).toBe(ids[19]);
    await client.runOnThread(thread.id, { input: "newer" });
    const older = await client.threadHistory(thread.id, { before: page.before! });
    expect(older.items.map((item) => item.checkpoint.id)).toEqual(ids.slice(20));
    expect(older.before).toBeNull();
  });

  it("preserves run checkpoint history's existing cursor and error contracts", async () => {
    const runPath = `/studio/v1/runs/${enc(first.id)}/checkpoints`;
    expect(await request(`${runPath}?before=absent`)).toMatchObject({
      status: 400, body: { error: { code: "invalid_request", details: { parameter: "before" } } }
    });
    expect(await request(`${runPath}?offset=1`)).toMatchObject({
      status: 400, body: { error: { code: "invalid_request", details: { parameter: "offset" } } }
    });
    expect((await client.checkpoints(first.id, { limit: 1 })).items[0]!.checkpoint.id).toBe(first.checkpoints.at(-1)!.id);
    expect((await request(`${runPath}?limit=1&limit=2`)).status).toBe(200);
  });
});
