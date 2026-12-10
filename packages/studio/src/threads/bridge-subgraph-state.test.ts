// Scripted omega-bridge/1 transport, real Studio routes + SQLite; NOT real LangGraph execution proof (the native
// get_state(subgraphs=True) parity is proven in sdks/python/omega_bridge/test_langgraph_subgraph_state.py).
// The /subgraphs reply follows bootstrap.py Handler.subgraph_state: entryId, threadId, checkpointId, subgraphs.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import { StudioClient, STUDIO_SUBGRAPH_STATE_DEPTH } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { remoteProject } from "../worker/remote-project.js";
import type { StudioRemoteExecute } from "../worker/attempts.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllEnvs(); });

const ENTRY: BridgeDescribedEntry = {
  id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true,
  requiredEnv: [], checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1"
};
const frame = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });
const CHILD = { node: "sub", namespace: "sub:task-1", checkpoint_id: "child-1", parent_checkpoint_id: "child-0", next: ["sb"],
  values: { steps: ["input", "sa"] }, tasks: [{ id: "t1", name: "sb", path: ["__pregel_pull", "sb"], error: null, interrupts: [], checkpoint: null, state: null, result: null }],
  interrupts: [], metadata: { source: "loop", step: 1, parents: {} }, created_at: "2026-01-01T00:00:00+00:00", subgraphs: [], cut: false };

async function serve(options: { reply?: "ok" | "busy" | "unsupported" | "failed"; remote?: boolean; replay?: boolean } = {}) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-subgraphs-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const asked: Array<{ threadId: string; body: { entryId: string; checkpointId: string; depth: number } }> = [];
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (url.endsWith("/subgraphs")) {
      const body = JSON.parse(String(init.body)) as { entryId: string; checkpointId: string; depth: number };
      const threadId = decodeURIComponent(new URL(url).pathname.split("/").at(-2)!);
      asked.push({ threadId, body });
      if (options.reply === "busy") return Response.json({ error: "thread_busy" }, { status: 409 });
      if (options.reply === "unsupported") return Response.json({ error: "subgraph_state_unsupported" }, { status: 409 });
      if (options.reply === "failed") return Response.json({ error: "subgraph_state_failed" }, { status: 500 });
      return Response.json({ entryId: body.entryId, threadId, checkpointId: body.checkpointId, subgraphs: [CHILD] });
    }
    if (url.endsWith("/history")) {
      const { entryId, checkpoint_ns } = JSON.parse(String(init.body)) as { entryId: string; checkpoint_ns?: string };
      const threadId = decodeURIComponent(new URL(url).pathname.split("/").at(-2)!);
      const { namespace, checkpoint_id, parent_checkpoint_id, next, values } = CHILD;
      return Response.json({ entryId, threadId, checkpoints: checkpoint_ns === namespace
        ? [{ checkpoint_id, parent_checkpoint_id, checkpoint_ns, next, values }] : [] });
    }
    const request = JSON.parse(String(init.body)) as { checkpointIdentity?: boolean };
    return sse(frame("update", { node: "sub", data: { event: "graph_update" } })
      + (request.checkpointIdentity ? frame("checkpoint", { checkpointId: "sdk-1", next: ["sub"] }) : "")
      + frame("interrupt", { value: { question: "Inner?" } }));
  });
  const { checkpointReplay: _replay, ...withoutReplay } = ENTRY;
  const entry = options.replay === false ? withoutReplay : ENTRY;
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), entry.id);
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry, client: bridge, threads, hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const described = { id: entry.id, kind: "bridge", label: entry.label, source: { module: "./omega.studio.json#bridge", export: entry.id } };
  const execute: StudioRemoteExecute = async (_generation, attempt) => body.fixture.app.runWorkflow(body.workflow, attempt.input, attempt.options);
  const project = options.remote
    ? remoteProject({ root, name: "Subgraph state", source: "manifest", secretValues: [], tracing: "off", entries: [
      { ...described, body: { workflow: body.workflow, agents: [], tools: [], runnable: true } }
    ] }, 1, execute, undefined, undefined, undefined, undefined,
      (_generation, request) => bridge.history(entry.id, request.threadId, request.limit, undefined, request.checkpointNs),
      undefined, undefined, undefined, (_generation, request) => bridge.subgraphState(entry.id, request.threadId, request.checkpointId, request.depth))
    : { root, name: "Subgraph state", source: "manifest" as const, secretValues: [], entries: [{ ...described, body }] };
  const server = await startStudioServer({ devStore, project });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: entry.id });
  const run = await client.runOnThread(thread.id, { input: { count: 0 } });
  const get = async (query: string) => {
    const response = await fetch(`${server.url}/studio/v1/threads/${encodeURIComponent(thread.id)}/state${query}`, { headers: { authorization: `Bearer ${server.token}` } });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { client, thread, run, asked, get };
}

describe.each([["in-process", false], ["worker seam", true]])("bridge thread state with subgraphs=true (%s)", (_name, remote) => {
  it("returns the native child states of the head checkpoint with their SDK namespace", async () => {
    const { thread, asked, get } = await serve({ remote });
    const { status, body } = await get("?subgraphs=true");
    expect(status).toBe(200);
    expect(asked).toEqual([{ threadId: thread.id, body: { entryId: "graph", checkpointId: "sdk-1", depth: STUDIO_SUBGRAPH_STATE_DEPTH } }]);
    expect(body).not.toHaveProperty("subgraphsUnavailable");
    expect(body.subgraphs).toEqual([{
      node: "sub", namespace: "sub:task-1", cut: false, subgraphs: [],
      state: { runId: body.runId, threadId: thread.id, status: "waiting", checkpointId: "child-1", phase: "after_superstep", superstep: null,
        values: { steps: ["input", "sa"] }, next: ["sb"], completed: [], output: null }
    }]);
  });

  it("reads as of a selected checkpoint and leaves the plain state unchanged", async () => {
    const { run, asked, get } = await serve({ remote });
    const at = `?checkpointId=${encodeURIComponent(run.lastCheckpointId!)}`;
    const plain = await get(at);
    expect(plain.body).not.toHaveProperty("subgraphs");
    const nested = await get(`${at}&subgraphs=true`);
    expect(nested.status).toBe(200);
    const { subgraphs, ...rest } = nested.body;
    expect(rest).toEqual(plain.body);
    expect(subgraphs).toHaveLength(1);
    expect(asked.at(-1)!.body.checkpointId).toBe("sdk-1");
  });

  it("C90 accepts subgraphs=true on a bridge namespace read without nesting states", async () => {
    const { thread, run, asked, get } = await serve({ remote });
    const query = `?checkpointNs=${encodeURIComponent(CHILD.namespace)}`;
    const plain = await get(query);
    expect(plain.status).toBe(200);
    expect(plain.body).toMatchObject({ threadId: thread.id, runId: run.id, checkpointNs: CHILD.namespace,
      state: { status: "waiting", checkpointId: CHILD.checkpoint_id, values: CHILD.values, next: CHILD.next } });
    const nested = await get(`${query}&subgraphs=true`);
    expect(nested).toEqual(plain);
    expect(nested.body).not.toHaveProperty("subgraphs");
    expect(asked).toEqual([]); // Neither read uses the separate root nesting endpoint.
  });

  it("keeps the unavailable marker when the bridge cannot read, and answers 409 when the thread is busy", async () => {
    for (const reply of ["unsupported", "failed"] as const) {
      const { get } = await serve({ remote, reply });
      const { status, body } = await get("?subgraphs=true");
      expect(status).toBe(200);
      expect(body.subgraphs).toEqual([]);
      expect(body.subgraphsUnavailable).toEqual({ runKind: "bridge", reason: "subgraphs unavailable for this run kind" });
    }
    const { get } = await serve({ remote, reply: "busy" });
    expect((await get("?subgraphs=true")).status).toBe(409);
  });
});

describe("bridge thread state without native replay", () => {
  it("never asks the bridge and keeps the unavailable marker", async () => {
    const { asked, get } = await serve({ replay: false });
    const { status, body } = await get("?subgraphs=true");
    expect(status).toBe(200);
    expect(asked).toEqual([]);
    expect(body.subgraphs).toEqual([]);
    expect(body.subgraphsUnavailable).toMatchObject({ runKind: "bridge" });
  });
});
