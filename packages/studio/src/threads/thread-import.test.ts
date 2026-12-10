// importThread through the real /studio/v1 route, in process, on a file-backed dev store: a thread's history read from
// one Studio server (here a second local one standing in for the deployment) becomes a new thread on another, whose
// history then answers those checkpoints. Deterministic: the echo workflow has no model.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, type StudioCheckpointState, type StudioThread } from "@omega/studio-protocol";
import type { AgentWorkflow } from "@omega/core";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const workflow: AgentWorkflow = { id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }] };
const echo = (id = "echo", kind = "workflow"): StudioProjectEntry => ({ id, kind, label: id, source: { module: "./echo.ts", export: "workflow" },
  body: { workflow, agents: [], tools: [], fixture: { workflow } } });
const broken: StudioProjectEntry = { id: "broken", kind: "workflow", label: "broken", source: { module: "./broken.ts", export: "workflow" },
  loadError: { code: "module_failed", message: "SyntaxError: Unexpected token", hint: null } };

async function studio(name: string) {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, `import-${name}-`));
  const devStore = await StudioDevStore.open({ location: path.join(root, "runs.sqlite") });
  const server = await startStudioServer({ devStore, project: { name, root, source: "manifest", secretValues: [],
    entries: [echo(), echo("agent", "omega-agent"), broken] } });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(root, { recursive: true, force: true }); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const post = (body: string, headers: Record<string, string> = {}) => fetch(server.url + "/studio/v1/threads/import", {
    method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", ...headers }, body
  });
  return { client, devStore, post, url: server.url };
}

/** The client's importThread, reached by name so its absence fails this test, not the file. */
function importThread(client: StudioClient, request: unknown): Promise<StudioThread> {
  const method = (client as unknown as Record<string, unknown>)["importThread"];
  expect(method, "StudioClient.importThread").toBeTypeOf("function");
  return (method as (request: unknown) => Promise<StudioThread>).call(client, request);
}

async function wholeHistory(client: StudioClient, threadId: string): Promise<StudioCheckpointState[]> {
  const items: StudioCheckpointState[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await client.threadHistory(threadId, { limit: 2, ...(before === undefined ? {} : { before }) });
    items.push(...page.items);
    if (page.before === null) return items;
    before = page.before;
  }
}

/** The import body for a history read newest first: runs oldest first, each run's checkpoints oldest first. */
function importBody(url: string, threadId: string, history: readonly StudioCheckpointState[], extra: Record<string, unknown> = {}) {
  const runs = new Map<string, StudioCheckpointState["checkpoint"][]>();
  for (const item of [...history].reverse()) runs.set(item.runId, [...(runs.get(item.runId) ?? []), item.checkpoint]);
  return { entryId: "echo", name: "From the deployment", source: { url, threadId }, runs: [...runs].map(([runId, checkpoints]) => ({ runId, checkpoints })), ...extra };
}

async function errorOf(response: Response) {
  return { status: response.status, ...(await response.json() as { error: { code: string; message: string; details?: unknown } }).error };
}

describe("POST /studio/v1/threads/import", () => {
  it("creates a local thread whose history answers the imported checkpoints, run by run", async () => {
    const remote = await studio("remote");
    const source = await remote.client.createThread({ entryId: "echo", name: "Deployed" });
    await remote.client.runOnThread(source.id, { input: "first" });
    await remote.client.runOnThread(source.id, { input: "second" });
    const history = await wholeHistory(remote.client, source.id);
    expect(new Set(history.map((item) => item.runId)).size).toBe(2);

    const local = await studio("local");
    const thread = await importThread(local.client, importBody(remote.url, source.id, history));
    expect(thread).toMatchObject({ entryId: "echo", name: "From the deployment", runCount: 2 });
    expect(thread.id).not.toBe(source.id);
    expect(thread.runs.map((run) => run.status)).toEqual(["succeeded", "succeeded"]);
    expect((await local.client.getThread(thread.id)).runCount).toBe(2);

    const imported = await wholeHistory(local.client, thread.id);
    expect(imported.map((item) => item.checkpoint)).toEqual(history.map((item) => item.checkpoint));
    expect(imported.every((item) => item.threadId === thread.id && thread.runs.some((run) => run.id === item.runId))).toBe(true);
    const record = await local.devStore.runs.get(thread.runs[0]!.id);
    expect(record?.input.sessionId).toBe(thread.id);
    expect(record?.metadata).toMatchObject({ importedFrom: { url: remote.url, threadId: source.id, runId: history.at(-1)!.runId } });
  });

  it("takes a body larger than the server's usual limit, answers 201 with the thread's location and leaves a receipt", async () => {
    const local = await studio("large");
    const big = { id: "cp-big", phase: "finished", superstep: 0, createdAt: "2026-11-19T10:00:00.000Z", completedNodeIds: ["final"],
      scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: { text: "x".repeat(400_000) } };
    const response = await local.post(JSON.stringify({ entryId: "echo", source: { url: "https://agents.example.com", threadId: "remote-1" },
      runs: [{ runId: "remote-run", checkpoints: [big] }] }));
    expect(response.status).toBe(201);
    const thread = await response.json() as StudioThread;
    expect(response.headers.get("location")).toBe(`/studio/v1/threads/${encodeURIComponent(thread.id)}`);
    expect(response.headers.get("studio-receipt-id")).toBeTruthy();
    expect(thread).toMatchObject({ name: "remote-1", runCount: 1 });
    expect((await local.client.threadState(thread.id)).state).toMatchObject({ checkpointId: "cp-big" });
  });

  it("refuses an entry this project doesn't have, in plain words, and creates nothing", async () => {
    const local = await studio("unknown");
    const response = await local.post(JSON.stringify({ ...importBody("https://agents.example.com", "t", []), entryId: "support",
      runs: [{ runId: "r", checkpoints: [{ id: "c", phase: "finished", superstep: 0, createdAt: "2026-11-19T10:00:00.000Z", completedNodeIds: [],
        scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} }] }] }));
    expect(await errorOf(response)).toMatchObject({ status: 404, code: "entry_not_found",
      message: "This project has no entry named \"support\". Open the thread in the project it was deployed from." });
    expect((await local.client.listThreads()).threads).toEqual([]);
  });

  it("refuses an entry that didn't load (409 entry_unavailable) and one that keeps its threads in its own process (409)", async () => {
    const local = await studio("kinds");
    const run = [{ runId: "r", checkpoints: [{ id: "c", phase: "finished", superstep: 0, createdAt: "2026-11-19T10:00:00.000Z", completedNodeIds: [],
      scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} }] }];
    const body = (entryId: string) => JSON.stringify({ entryId, source: { url: "https://agents.example.com", threadId: "t" }, runs: run });
    expect(await errorOf(await local.post(body("broken")))).toMatchObject({ status: 409, code: "entry_unavailable" });
    expect(await errorOf(await local.post(body("agent")))).toMatchObject({ status: 409, code: "checkpoint_not_forkable",
      message: "This agent keeps its threads in its own process, so they can't be imported." });
    expect((await local.client.listThreads()).threads).toEqual([]);
  });

  it("refuses a body over 2 MB with 413 in plain words", async () => {
    const local = await studio("too-large");
    const response = await local.post(JSON.stringify({ entryId: "echo", padding: "x".repeat(2_000_001) }));
    expect(await errorOf(response)).toMatchObject({ status: 413, code: "body_too_large",
      message: "The thread's history is larger than 2 MB, so it can't be imported." });
    const keyed = await local.post(JSON.stringify({ entryId: "echo", padding: "x".repeat(2_000_001) }), { "idempotency-key": "import-too-large-1" });
    expect(await errorOf(keyed)).toMatchObject({ status: 413, code: "body_too_large",
      message: "The thread's history is larger than 2 MB, so it can't be imported." });
  });

  it("refuses a malformed checkpoint with 400 naming it, and writes no run", async () => {
    const local = await studio("malformed");
    const good = { id: "c", phase: "finished", superstep: 0, createdAt: "2026-11-19T10:00:00.000Z", completedNodeIds: [],
      scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} };
    const response = await local.post(JSON.stringify({ entryId: "echo", source: { url: "https://agents.example.com", threadId: "t" },
      runs: [{ runId: "a", checkpoints: [good] }, { runId: "b", checkpoints: [good, { ...good, id: "d", superstep: "one" }] }] }));
    expect(await errorOf(response)).toMatchObject({ status: 400, code: "invalid_request", details: { field: "runs[1].checkpoints[1]" } });
    expect((await local.client.listThreads()).threads).toEqual([]);
    expect((await local.client.listRuns()).runs).toEqual([]);
  });
});
