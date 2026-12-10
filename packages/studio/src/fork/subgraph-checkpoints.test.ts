// SUBGRAPH-*: Studio's subgraph checkpoint list and subgraph forks over /studio/v1, scripted bridge wire (no Python/model).
// Wire shapes match adapters/langgraph.py run()/replay(): updates are {event:"graph_update"}, never node outputs;
// root checkpoint frames contain only checkpointId/next. bootstrap.py Handler.emit serializes these as SSE.
// C244: docs/public-docs/deploy/frameworks/langgraph.md promises 409 for an edited subgraph fork.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineWorkflow, inputStep, outputStep, workflowEdge, type JsonObject } from "@omega/core";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import { StudioClient, StudioClientError, type StudioRunView } from "@omega/studio-protocol";
import { getRunBreakpoints, setRunBreakpoints } from "@omega/studio-protocol/client";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioLiveBreakpoints } from "../breakpoints/live-breakpoints.js";
import { startStudioExecution, type StudioExecutionContext } from "../run-execution.js";
import * as threadAdmission from "../threads/thread-admission.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
type WireFrame = [string, object];
const wire = (frames: WireFrame[]) => frames.map(([kind, data]) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`).join("");
const sse = (...frames: WireFrame[]) => new Response(wire(frames), { headers: { "content-type": "text/event-stream" } });
const update = (node: string): WireFrame => ["update", { node, data: { event: "graph_update" } }];
const checkpointFrame = (checkpointId: string, next: string[]): WireFrame => ["checkpoint", { checkpointId, next }];


const row = (id: string, root: string, at: string, next: string[]) =>
  ({ checkpoint_id: id, parent_checkpoint_id: null, checkpoint_ns: "sub:t1", next, values: { secret: "never-forwarded" }, root_checkpoint_id: root, created_at: at });

async function setup(options: { capable?: boolean; rows?: number; busy?: boolean; stateEditContinue?: boolean } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "studio-subgraph-cp-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const sent: Array<{ route: string; body: JsonObject }> = [];
  const described: BridgeDescribedEntry = {
    id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true, requiredEnv: [],
    checkpointReplay: "idle-root-sdk-v1",
    ...(options.capable === false ? {} : { subgraphReplay: "declared-subgraph-v1" as const }),
    ...(options.stateEditContinue ? { stateEditContinue: "idle-root-sdk-v1" as const } : {})
  };
  const count = options.rows ?? 2;
  const transport = new BridgeClient({ port: 1, token: "fixture-only" }, async (url, init) => {
    const route = new URL(url).pathname;
    const body = JSON.parse(String(init.body)) as JsonObject;
    sent.push({ route, body });
    if (route.endsWith("/history")) {
      if (options.busy) return Response.json({ error: "thread_busy" }, { status: 409 });
      const base = { entryId: "graph", threadId: route.split("/").at(-2) };
      if (body.childrenOf !== undefined) {
        return Response.json({ ...base, checkpoints: [], children: body.childrenOf === "native-first" ? [{ name: "sub", checkpoint_ns: "sub:t1" }] : [] });
      }
      const rows = Array.from({ length: count }, (_, index) => row(`sub-${String(index).padStart(3, "0")}`, "native-first",
        new Date(Date.UTC(2026, 10, 20, 0, 0, index)).toISOString(), ["two"])).reverse();
      return Response.json({ ...base, checkpoints: rows.slice(0, Number(body.limit)) });
    }
    if (route.endsWith("/replay")) {
      return sse(checkpointFrame(String(body.checkpointId), ["last"]), update("last"), checkpointFrame("native-end", []), ["final", { output: { done: true } }]);
    }
    return sse(update("first"), checkpointFrame("native-first", ["last"]), update("last"), checkpointFrame("native-last", []), ["final", { output: { done: true } }]);
  });
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: described, client: transport,
    threads: new BridgeThreadStore(path.join(root, "bridge"), "graph"), hidden: [], lastLine: () => "" });
  const entries: StudioProjectEntry[] = [{ id: "graph", kind: "bridge", label: "Graph", framework: "langgraph", state: "native",
    source: { module: "bridge", export: null }, body }];
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ project: { name: "subgraph-fixture", root, source: "manifest", secretValues: [], entries }, devStore });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "graph" });
  const parent = await client.runOnThread(thread.id, { input: { note: "start" } });
  const checkpoint = parent.checkpoints.find((item) => item.phase === "after_superstep") ?? parent.checkpoints.at(-1)!;
  return { client, sent, thread, parent, checkpoint };
}

async function refusal(promise: Promise<unknown>) {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe("subgraph checkpoints over /studio/v1", () => {
  it("SUBGRAPH-LIST-ROUTE: lists a root checkpoint's subgraph checkpoints newest first with the contract's fields, no values", async () => {
    const { client, thread, checkpoint } = await setup();
    const list = await client.listThreadSubgraphCheckpoints(thread.id, checkpoint.id);
    expect(list).toEqual({ truncated: false, items: [
      { checkpointId: "sub-001", checkpointNs: "sub:t1", ns: ["sub"], group: "sub", nodeId: "sub", createdAt: "2026-11-20T00:00:01.000Z", next: ["two"] },
      { checkpointId: "sub-000", checkpointNs: "sub:t1", ns: ["sub"], group: "sub", nodeId: "sub", createdAt: "2026-11-20T00:00:00.000Z", next: ["two"] }
    ] });
    expect(JSON.stringify(list)).not.toContain("never-forwarded");
  });

  it("SUBGRAPH-LIST-CAP: more than 64 answers the newest 64 and truncated", async () => {
    const { client, thread, checkpoint } = await setup({ rows: 70 });
    const list = await client.listThreadSubgraphCheckpoints(thread.id, checkpoint.id);
    expect(list.items).toHaveLength(64);
    expect(list.truncated).toBe(true);
    expect(list.items[0]!.checkpointId).toBe("sub-069");
  });

  it("SUBGRAPH-LIST-REFUSALS: 404 for a checkpoint not on the thread, 409 unsupported, 409 thread_busy while a write holds it", async () => {
    const { client, thread, checkpoint } = await setup();
    const missing = await refusal(client.listThreadSubgraphCheckpoints(thread.id, "no-such"));
    expect([missing.status, missing.code]).toEqual([404, "checkpoint_not_found"]);
    const old = await setup({ capable: false });
    const unsupported = await refusal(old.client.listThreadSubgraphCheckpoints(old.thread.id, old.checkpoint.id));
    expect([unsupported.status, unsupported.code]).toEqual([409, "subgraph_replay_unsupported"]);
    const busy = await setup({ busy: true });
    const refused = await refusal(busy.client.listThreadSubgraphCheckpoints(busy.thread.id, busy.checkpoint.id));
    expect([refused.status, refused.code]).toEqual([409, "thread_busy"]);
    expect(checkpoint.id).toBeTruthy();
  });

  it("SUBGRAPH-LIST-NO-ADMISSION: a list never takes the thread's admission, so it cannot block a run start", async () => {
    const { client, thread, checkpoint } = await setup();
    const admit = vi.spyOn(threadAdmission, "admitOnThread");
    await client.listThreadSubgraphCheckpoints(thread.id, checkpoint.id);
    expect(admit).not.toHaveBeenCalled();
    admit.mockRestore();
  });

  it("SUBGRAPH-FORK-REPLAY: a fork with checkpointNs replays from the subgraph checkpoint's own id and namespace", async () => {
    const { client, sent, thread, parent, checkpoint } = await setup();
    const fork = await client.fork(parent.id, { checkpointId: "sub-001", checkpointNs: "sub:t1" });
    expect(fork.run.status).toBe("succeeded");
    expect(fork.run.threadId).toBe(thread.id);
    expect(fork.plan.kind).toBe("replay");
    expect(fork.plan.checkpointId).toBe(checkpoint.id);
    const replay = sent.find((item) => item.route.endsWith("/replay"))!;
    expect(replay.body).toMatchObject({ entryId: "graph", checkpointId: "sub-001", checkpoint_ns: "sub", checkpointIdentity: true });
  });

  it("SUBGRAPH-FORK-STATE-EDIT (C244): refuses child preview and execution without dispatch, but accepts root preview", async () => {
    const { client, sent, parent, checkpoint } = await setup({ stateEditContinue: true });
    const sentBeforeForks = sent.length;
    const patch = { state: [{ channel: "count", update: 2 }] };
    const root = await client.previewFork(parent.id, { checkpointId: checkpoint.id, patch });
    expect(root.plan.checkpointId).toBe(checkpoint.id);

    const request = { checkpointId: "sub-001", checkpointNs: "sub:t1", patch };
    // The refusal names the checkpoint as the request did: its own `name:task` namespace, not the bare one the replay sends.
    const childRefusal = { status: 409, code: "checkpoint_not_forkable", details: { checkpointId: "sub-001", checkpointNs: "sub:t1" } };
    const preview = await client.previewFork(parent.id, request).then(() => ({ accepted: true }), (error: unknown) => error);
    expect.soft(preview, "child preview").toMatchObject(childRefusal);
    const execution = await client.fork(parent.id, request).then(() => ({ accepted: true }), (error: unknown) => error);
    expect.soft(execution, "child execution").toMatchObject(childRefusal);

    // Child resolution can read history; replay and state-edit continuation (/runs) must not dispatch.
    expect(sent.slice(sentBeforeForks).map(({ route }) => route)
      .filter((route) => route.endsWith("/replay") || route.endsWith("/runs"))).toEqual([]);
  });

  it("SUBGRAPH-FORK-EMPTY-PATCH (C244): an empty patch or asNode alone at a subgraph checkpoint is an unedited replay, not refused", async () => {
    const { client, parent } = await setup({ stateEditContinue: true });
    for (const shape of [{ patch: { state: [] } }, { patch: { nodes: [], state: [] } }, { patch: [] }, { asNode: "sub" }] as const) {
      const preview = await client.previewFork(parent.id, { checkpointId: "sub-001", checkpointNs: "sub:t1", ...shape } as never);
      expect.soft(preview.plan, JSON.stringify(shape)).toMatchObject({ kind: "replay", editedNodeIds: [] });
    }
  });

  it("SUBGRAPH-FORK-REFUSALS: unknown id 422, no capability 409 (older bridge words), an edit is the honest 409", async () => {
    const { client, parent } = await setup();
    const unknown = await refusal(client.fork(parent.id, { checkpointId: "sub-999", checkpointNs: "sub:t1" }));
    expect([unknown.status, unknown.code]).toEqual([422, "checkpoint_not_found"]);
    const undeclared = await refusal(client.fork(parent.id, { checkpointId: "sub-001", checkpointNs: "other" }));
    expect([undeclared.status, undeclared.code]).toEqual([422, "checkpoint_not_found"]);
    const edit = await refusal(client.fork(parent.id, { checkpointId: "sub-001", checkpointNs: "sub:t1", patch: [{ nodeId: "sub", op: "replace", path: "/x", value: 1 }] }));
    expect([edit.status, edit.code]).toEqual([409, "checkpoint_not_forkable"]);
    const old = await setup({ capable: false });
    const unsupported = await refusal(old.client.fork(old.parent.id, { checkpointId: "sub-001", checkpointNs: "sub:t1" }));
    expect([unsupported.status, unsupported.code]).toEqual([409, "subgraph_replay_unsupported"]);
    expect(unsupported.message).toContain("upgrade the omega_bridge package");
  });
});
