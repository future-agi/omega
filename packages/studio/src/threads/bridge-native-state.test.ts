// Scripted omega-bridge/1 transport, real Studio routes + SQLite; NOT real LangGraph execution proof.
// The /history snapshot rows follow sdks/python/omega_bridge/adapters/langgraph.py native_thread_states (langgraph_sdk
// ThreadState, metadata through omega_bridge/metadata_policy.py). Thread state and history attach `native` only to a
// Studio checkpoint mapped by its exact SDK id (same entry, same thread, root namespace), and fall back to the
// unchanged wrapper response, with no `native` and no new error status, on every bridge refusal or failure.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "@omega/core";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, type StudioHistoryPage, type StudioThreadState } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { remoteProject } from "../worker/remote-project.js";
import type { StudioRemoteExecute } from "../worker/attempts.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
const ENTRY: BridgeDescribedEntry = {
  id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true,
  requiredEnv: [], checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1"
};
const frame = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });
const HIDDEN_ENV = "bridge-env-value-0451";
const FAKE_SECRET = "sk-fake-native-secret-000000000001";

type Row = Record<string, unknown> & { checkpoint: { checkpoint_id: string } };
type Outcome = "ok" | "busy" | "too-large" | "unsupported" | "failure" | "malformed";

async function serve(options: { interrupted?: boolean; remote?: boolean; replay?: boolean } = {}) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-native-thread-state-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const historyRequests: Array<Record<string, unknown>> = [];
  const rows: Row[] = [];
  let outcome: Outcome = "ok", head = 0;
  const remember = (next: string[], values: Record<string, unknown>) => {
    const parent = head === 0 ? null : `sdk-${head}`;
    head += 1;
    const id = `sdk-${head}`;
    const interrupts = next.length > 0 ? [{ value: { question: "Approve?" }, id: `i-${head}` }] : [];
    rows.unshift({
      values, next, checkpoint: { thread_id: "", checkpoint_ns: "", checkpoint_id: id, checkpoint_map: null },
      metadata: { source: "loop", step: head, parents: {} }, created_at: `2026-11-19T00:00:0${head}+00:00`,
      parent_checkpoint: parent === null ? null : { thread_id: "", checkpoint_ns: "", checkpoint_id: parent, checkpoint_map: null },
      tasks: next.map(name => ({ id: `task-${head}`, name, path: ["__pregel_pull", name], error: null, interrupts, checkpoint: null, state: null, result: null })),
      interrupts
    });
  };
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (url.endsWith("/history")) {
      const request = JSON.parse(String(init.body)) as { entryId: string; limit: number; snapshot?: true; checkpoint_id?: string; before?: string };
      historyRequests.push(request);
      const threadId = decodeURIComponent(new URL(url).pathname.split("/").at(-2)!);
      if (request.snapshot === true) {
        if (outcome === "busy") return Response.json({ error: "thread_busy" }, { status: 409 });
        if (outcome === "too-large") return Response.json({ error: "checkpoint_history_too_large" }, { status: 413 });
        if (outcome === "unsupported") return Response.json({ error: "checkpoint_history_unsupported" }, { status: 409 });
        if (outcome === "failure") throw new Error("connection reset");
        const start = request.checkpoint_id === undefined ? 0 : rows.findIndex(row => row.checkpoint.checkpoint_id === request.checkpoint_id);
        const states = start < 0 ? [] : rows.slice(start, start + request.limit)
          .map(row => JSON.parse(JSON.stringify(row).replaceAll("\"thread_id\":\"\"", `"thread_id":${JSON.stringify(threadId)}`)) as Row);
        if (outcome === "malformed") states.forEach(row => { (row.metadata as Record<string, unknown>).tenant_note = "dropped"; });
        return Response.json({ entryId: request.entryId, threadId, checkpoints: states });
      }
      return Response.json({ entryId: request.entryId, threadId, checkpoints: rows.slice(0, request.limit).map(row => ({
        checkpoint_id: row.checkpoint.checkpoint_id, parent_checkpoint_id: (row.parent_checkpoint as { checkpoint_id: string } | null)?.checkpoint_id ?? null,
        checkpoint_ns: "", next: row.next, values: row.values })) });
    }
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    const paused = options.interrupted === true && request.resume === null;
    remember(["first"], { count: 1, note: `${HIDDEN_ENV} ${FAKE_SECRET}` });
    const firstId = `sdk-${head}`;
    remember(paused ? ["ask"] : [], { count: 2, note: "second" });
    return sse(frame("update", { node: "first", data: { event: "graph_update" } })
      + (request.checkpointIdentity ? frame("checkpoint", { checkpointId: firstId, next: ["first"] })
        + frame("checkpoint", { checkpointId: `sdk-${head}`, next: paused ? ["ask"] : [] }) : "")
      + (paused ? frame("interrupt", { value: { question: "Approve?" } }) : frame("final", { output: { count: 2 } })));
  });
  const entry = options.replay === false ? { ...ENTRY, checkpointReplay: undefined, stateEdit: undefined } : ENTRY;
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), entry.id);
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry, client: bridge, threads, hidden: ["scripted-token", HIDDEN_ENV], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const described = { id: entry.id, kind: "bridge", label: entry.label, source: { module: "./omega.studio.json#bridge", export: entry.id } };
  const execute: StudioRemoteExecute = async (_generation, attempt) => attempt.from === undefined
    ? body.fixture.app.runWorkflow(body.workflow, attempt.input, attempt.options)
    : body.fixture.app.resumeWorkflow(body.workflow, attempt.input, { ...attempt.options, ...attempt.from });
  const app = body.fixture.app as { readBridgeThreadStates?: (threadId: string, limit: number, options?: object) => Promise<unknown> };
  const project = options.remote ? remoteProject({ root, name: "Native thread state", source: "manifest", secretValues: [FAKE_SECRET], tracing: "off", entries: [
    { ...described, body: { workflow: body.workflow, agents: [], tools: [], runnable: true } }
  ] }, 1, execute, undefined, undefined, undefined, undefined, (_generation, request) => {
    // What worker-runtime.ts does with the IPC request: a `snapshot` field reads ThreadState rows through the app seam.
    const snapshot = (request as { snapshot?: object }).snapshot;
    return (snapshot === undefined ? bridge.history(entry.id, request.threadId, request.limit)
      : app.readBridgeThreadStates!(request.threadId, request.limit, snapshot)) as never;
  })
    : { root, name: "Native thread state", source: "manifest" as const, secretValues: [FAKE_SECRET], entries: [{ ...described, body }] };
  const server = await startStudioServer({ devStore, project });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: entry.id });
  const first = await client.runOnThread(thread.id, { input: { count: 0 } });
  const state = (query = "") => client.send<StudioThreadState>("GET", `/studio/v1/threads/${encodeURIComponent(thread.id)}/state${query}`);
  const history = (query = "") => client.send<StudioHistoryPage>("GET", `/studio/v1/threads/${encodeURIComponent(thread.id)}/history${query}`);
  return { server, client, thread, first, rows, historyRequests, state, history, setOutcome: (value: Outcome) => { outcome = value; } };
}

const snapshots = (requests: ReadonlyArray<Record<string, unknown>>) => requests.filter(request => request.snapshot === true);

describe("native LangGraph ThreadState beside the wrapper checkpoint (scripted bridge)", () => {
  it("thread state at the head carries the run's last mapped native checkpoint as `native`", async () => {
    const { thread, rows, historyRequests, state } = await serve({ interrupted: true });
    const body = await state();
    expect(body.state?.values).toMatchObject({ bridge: { entryId: "graph" } });
    const native = (body as { native?: Record<string, unknown> }).native;
    expect(native).toMatchObject({ next: ["ask"], checkpoint: { thread_id: thread.id, checkpoint_id: "sdk-2", checkpoint_ns: "" },
      parent_checkpoint: { checkpoint_id: "sdk-1" }, metadata: { source: "loop", step: 2, parents: {} },
      tasks: [{ name: "ask", interrupts: [{ value: { question: "Approve?" }, id: "i-2" }], state: null }],
      interrupts: [{ id: "i-2" }] });
    expect(rows[0]!.checkpoint.checkpoint_id).toBe("sdk-2");
    expect(snapshots(historyRequests)).toEqual([{ entryId: "graph", limit: 1, snapshot: true, checkpoint_id: "sdk-2" }]);
  });

  it("thread state at ?checkpointId= of a mapped checkpoint reads that exact native checkpoint", async () => {
    const { first, historyRequests, history, state } = await serve();
    const page = await history();
    const mapped = page.items.find(item => (item.checkpoint.state.bridge as { sdkCheckpoint?: { checkpointId: string } } | undefined)?.sdkCheckpoint?.checkpointId === "sdk-1")!;
    const body = await state(`?checkpointId=${encodeURIComponent(mapped.checkpoint.id)}`);
    expect(body.runId).toBe(first.id);
    expect((body as { native?: { checkpoint: { checkpoint_id: string }; values: unknown } }).native).toMatchObject({ checkpoint: { checkpoint_id: "sdk-1" }, next: ["first"] });
    expect(snapshots(historyRequests).at(-1)).toEqual({ entryId: "graph", limit: 1, snapshot: true, checkpoint_id: "sdk-1" });
  });

  it("a history page attaches `native` to mapped items only, with one bridge read for the page", async () => {
    const { historyRequests, history } = await serve();
    const before = snapshots(historyRequests).length;
    const page = await history();
    expect(snapshots(historyRequests).length - before).toBe(1);
    const sdkOf = (item: StudioHistoryPage["items"][number]) => (item.checkpoint.state.bridge as { sdkCheckpoint?: { checkpointId: string } } | undefined)?.sdkCheckpoint?.checkpointId;
    const mapped = page.items.filter(item => sdkOf(item) !== undefined);
    expect(mapped.map(sdkOf)).toEqual(["sdk-2", "sdk-1"]);
    for (const item of page.items) {
      const native = (item as { native?: { checkpoint: { checkpoint_id: string } } }).native;
      if (sdkOf(item) === undefined) expect(native).toBeUndefined();
      else expect(native?.checkpoint.checkpoint_id).toBe(sdkOf(item));
    }
  });

  it("never shows the bridge token or bridge.env values in `native`, and masks a project secret", async () => {
    const { state, history } = await serve();
    const head = await state();
    expect(Object.hasOwn(head, "native")).toBe(true);
    const text = JSON.stringify([head, await history()]);
    expect(text).not.toContain(HIDDEN_ENV);
    expect(text).not.toContain("scripted-token");
    expect(text).not.toContain(FAKE_SECRET);
  });

  it("drops a row set whose metadata has an unknown key (no `native`, wrapper unchanged)", async () => {
    const { state, setOutcome } = await serve();
    const plain = await state();
    setOutcome("malformed");
    const body = await state();
    expect(Object.hasOwn(body, "native")).toBe(false);
    const { native: _native, ...wrapper } = plain as StudioThreadState & { native?: unknown };
    expect(body).toEqual(wrapper);
  });

  it("C218 omits native from state and history when masking throws", async () => {
    const { server, thread, historyRequests, state, history } = await serve();
    const { native, ...stateWrapper } = await state();
    expect(native).toBeDefined();
    const page = await history();
    expect(page.items.some(item => item.native !== undefined)).toBe(true);
    const historyWrapper = { ...page, items: page.items.map(({ native: _native, ...item }) => item) };
    const before = snapshots(historyRequests).length;
    const original = core.maskKnownSecretSpellingsInJson;
    const attempted = vi.fn();
    const masker = vi.spyOn(core, "maskKnownSecretSpellingsInJson").mockImplementation((value, spellings) => {
      if (Array.isArray(value) && value.some(row => row !== null && typeof row === "object" && Object.hasOwn(row, "checkpoint"))) {
        attempted();
        throw new Error("injected snapshot masking failure");
      }
      return original(value, spellings);
    });
    try {
      for (const [route, wrapper] of [["state", stateWrapper], ["history", historyWrapper]] as const) {
        const response = await fetch(`${server.url}/studio/v1/threads/${encodeURIComponent(thread.id)}/${route}`,
          { headers: { authorization: `Bearer ${server.token}` } });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(wrapper);
      }
      expect(snapshots(historyRequests).length - before).toBe(2);
      expect(attempted).toHaveBeenCalledTimes(2);
    } finally {
      masker.mockRestore();
    }
  });

  for (const outcome of ["busy", "too-large", "unsupported", "failure"] as const) {
    it(`falls back to the unchanged wrapper response when the bridge answers ${outcome}`, async () => {
      const { state, history, setOutcome } = await serve();
      const withNative = await state();
      expect(Object.hasOwn(withNative, "native")).toBe(true);
      setOutcome(outcome);
      const body = await state();
      const page = await history();
      expect(Object.hasOwn(body, "native")).toBe(false);
      expect(page.items.some(item => Object.hasOwn(item, "native"))).toBe(false);
      const { native: _native, ...wrapper } = withNative as StudioThreadState & { native?: unknown };
      expect(body).toEqual(wrapper);
    });
  }

  it("an entry without native checkpoint identity gets no `native` and no snapshot read", async () => {
    const { historyRequests, state, history } = await serve({ replay: false });
    expect(Object.hasOwn(await state(), "native")).toBe(false);
    expect((await history()).items.some(item => Object.hasOwn(item, "native"))).toBe(false);
    expect(snapshots(historyRequests)).toEqual([]);
  });

  it("reaches the bridge through the worker app seam as well (remote project)", async () => {
    const { state } = await serve({ remote: true, interrupted: true });
    expect((await state() as { native?: { checkpoint: { checkpoint_id: string } } }).native?.checkpoint.checkpoint_id).toBe("sdk-2");
  });
});
