// No native checkpoint id reaches an answer of the client from @omega/sdk/langgraph or of remoteGraph, and a checkpoint object such an answer returns passes back whole.
// A bridge thread's checkpoint state holds Omega's bookkeeping `bridge.sdkCheckpoint` (the SDK's own checkpoint id) and the server sends LangGraph's ThreadState as
// `native`: neither is part of those answers. connect() answers the page and state as the server sends them. A fake fetch answers; no server, no model.
import { describe, expect, it } from "vitest";
import { Client } from "../langgraph/index.js";
import { connect, remoteGraph } from "./index.js";

const BASE = "https://agent.example/team";
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const sdk = (tag: string) => ({ threadId: "t1", checkpointNs: "", checkpointId: `NATIVE-SDK-${tag}` });
const bridge = (tag: string, extra: object = { entryId: "graph" }) => ({ ...extra, sdkCheckpoint: sdk(tag) });
const nativeRef = (id: string) => ({ thread_id: "t1", checkpoint_ns: "", checkpoint_id: id, checkpoint_map: null });
const nativeView = (tag: string) => ({
  values: { from: "native", tag, bridge: bridge(tag) }, next: [], checkpoint: nativeRef(`NATIVE-${tag}`), metadata: { source: "loop", step: 5, parents: { "": `NATIVE-PARENTS-${tag}` } },
  created_at: "2026-02-02T00:00:00.000Z", parent_checkpoint: null, tasks: [], interrupts: []
});
const checkpoint = (id: string, superstep: number, state: object) => ({ id, phase: "after_superstep", superstep, createdAt: "2026-01-02T00:00:00.000Z", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state });
const HISTORY = { order: "newest_first", before: null, items: [
  { runId: "r1", threadId: "t1", checkpoint: checkpoint("cp2", 1, { count: 2, bridge: bridge("B") }), metadata: { source: "loop", step: 1 }, native: nativeView("B") },
  { runId: "r1", threadId: "t1", checkpoint: checkpoint("cp1", 0, { count: 1, bridge: bridge("A", {}) }), metadata: { source: "input", step: -1 }, native: nativeView("A") }
] };
const STATE = { threadId: "t1", runId: "r1", state: { runId: "r1", threadId: "t1", status: "succeeded", checkpointId: "cp2", parentCheckpointId: "cp1", values: { count: 2, bridge: bridge("B") }, next: [],
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], updatedAt: "2026-01-02T00:00:00.000Z" }, native: nativeView("B") };

function fetcher(answers: Record<string, unknown>) {
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  const fetch = async (url: string, init?: { method?: string; body?: string }): Promise<Response> => {
    const path = url.slice(BASE.length);
    calls.push({ path, method: init?.method ?? "GET", body: init?.body === undefined ? undefined : JSON.parse(init.body) });
    const answer = answers[`${init?.method ?? "GET"} ${path.split("?")[0]}`];
    return answer === undefined ? new Response("{}", { status: 404 }) : json(answer);
  };
  return { calls, fetch };
}
const ANSWERS = { "GET /studio/v1/threads/t1/history": HISTORY, "GET /studio/v1/threads/t1/state": STATE, "POST /studio/v1/threads/t1/state": { threadId: "t1", runId: "r1" } };
function clients() {
  const { calls, fetch } = fetcher(ANSWERS);
  const subpath = new Client({ apiUrl: BASE, apiKey: "t", callerOptions: { fetch } });
  const root = connect(BASE, { token: "t", fetch });
  return { calls, subpath: subpath as unknown as { threads: Record<string, (...args: unknown[]) => Promise<any>> }, root };
}
const NATIVE_ID = /NATIVE-/u;

describe("the client from @omega/sdk/langgraph leaves Omega's bridge bookkeeping out of the state it answers", () => {
  it("getState: values and the state's values hold no sdkCheckpoint, and no native id is in the answer", async () => {
    const { subpath } = clients();
    const state = await subpath.threads.getState!("t1");
    expect(JSON.stringify(state)).not.toMatch(NATIVE_ID);
    // The thread state's values and next are the native view's, as the history items' are; the checkpoint ids stay the server's.
    expect(state.values).toEqual({ from: "native", tag: "B", bridge: { entryId: "graph" } });
    expect(state.next).toEqual([]);
    expect(state.state.values).toEqual({ count: 2, bridge: { entryId: "graph" } });
  });

  it("getState: a bridge that holds only the bookkeeping is left out", async () => {
    const { fetch } = fetcher({ "GET /studio/v1/threads/t1/state": { ...STATE, state: { ...STATE.state, values: { count: 2, bridge: bridge("B", {}) } }, native: { ...nativeView("B"), values: { count: 2, bridge: bridge("B", {}) } } } });
    const lone = new Client({ apiUrl: BASE, apiKey: "t", callerOptions: { fetch } });
    const state = await (lone.threads as unknown as Record<string, (...args: unknown[]) => Promise<any>>).getState!("t1");
    expect(state.values).toEqual({ count: 2 });
    expect(JSON.stringify(state)).not.toMatch(NATIVE_ID);
  });

  it("getHistory: each item's values hold no sdkCheckpoint, and no native id is in the answer", async () => {
    const { subpath } = clients();
    const history = await subpath.threads.getHistory!("t1");
    expect(JSON.stringify(history)).not.toMatch(NATIVE_ID);
    expect(history[0].values.bridge).toEqual({ entryId: "graph" });
    expect(history[1].values.bridge).toEqual({ entryId: "graph" });
    expect(history.map((item: { checkpoint: { checkpoint_id: string } }) => item.checkpoint.checkpoint_id)).toEqual(["cp2", "cp1"]);
  });

  it("getHistory without a native view builds the values from the checkpoint and still leaves the bookkeeping out", async () => {
    const { fetch } = fetcher({ "GET /studio/v1/threads/t1/history": { ...HISTORY, items: HISTORY.items.map(({ native: _native, ...item }) => item) } });
    const lone = new Client({ apiUrl: BASE, apiKey: "t", callerOptions: { fetch } });
    const history = await (lone.threads as unknown as Record<string, (...args: unknown[]) => Promise<any>>).getHistory!("t1");
    expect(history[0].values).toEqual({ count: 2, bridge: { entryId: "graph" } });
    expect(JSON.stringify(history)).not.toMatch(NATIVE_ID);
  });
});

describe("connect() answers the state and the page as the server sends them", () => {
  it("getState keeps `native` and the bookkeeping", async () => {
    const { root } = clients();
    const state = await root.threads.getState("t1") as unknown as Record<string, any>;
    expect(state.native).toBeDefined();
    expect(JSON.stringify(state)).toContain("NATIVE-SDK-B");
    expect(state.state.values.bridge.sdkCheckpoint.checkpointId).toBe("NATIVE-SDK-B");
  });

  it("getHistory keeps each item's `native` and the bookkeeping", async () => {
    const { root } = clients();
    const page = await root.threads.getHistory("t1") as unknown as { items: Array<Record<string, any>> };
    expect(page.items[0]!.native).toBeDefined();
    expect(page.items[0]!.checkpoint.state.bridge.sdkCheckpoint.checkpointId).toBe("NATIVE-SDK-B");
  });
});

describe("remoteGraph answers hold no native id, with either client", () => {
  const config = { configurable: { thread_id: "t1" } };
  for (const kind of ["subpath", "root"] as const) {
    it(`${kind}: getStateHistory leaves out each item's native view and the bookkeeping, and keeps Omega's ids`, async () => {
      const made = clients();
      const graph = remoteGraph(kind === "subpath" ? made.subpath as never : made.root, { entry: "e" });
      const items = await graph.getStateHistory(config);
      expect(JSON.stringify(items)).not.toMatch(NATIVE_ID);
      expect(items.map((item) => (item.checkpoint as { id: string }).id)).toEqual(["cp2", "cp1"]);
      expect(items.every((item) => !Object.hasOwn(item, "native"))).toBe(true);
    });

    it(`${kind}: getState holds no bookkeeping and no parents of the native metadata`, async () => {
      const made = clients();
      const graph = remoteGraph(kind === "subpath" ? made.subpath as never : made.root, { entry: "e" });
      const withView = { ...STATE, langgraph: nativeView("B") };
      const { fetch } = fetcher({ "GET /studio/v1/threads/t1/state": withView });
      const alone = remoteGraph(connect(BASE, { token: "t", fetch }), { entry: "e" });
      for (const state of [await graph.getState(config), await alone.getState(config)]) {
        expect(JSON.stringify(state)).not.toMatch(NATIVE_ID);
        expect(state.values).toEqual({ count: 2, bridge: { entryId: "graph" } });
      }
    });
  }
});

describe("a checkpoint object the client returns passes back whole", () => {
  const whole = { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "cp2", checkpoint_map: {} };

  it("getState, getHistory({ checkpoint }), getHistory({ before }) and updateState({ checkpoint }) take it", async () => {
    const { calls, subpath } = clients();
    const [first] = await subpath.threads.getHistory!("t1");
    expect(first.checkpoint).toEqual(whole);
    await subpath.threads.getState!("t1", first.checkpoint);
    expect(calls.at(-1)!.path).toContain("checkpointId=cp2");
    await subpath.threads.getHistory!("t1", { checkpoint: first.checkpoint });
    expect(decodeURIComponent(calls.at(-1)!.path)).toContain("checkpoint=cp2");
    await subpath.threads.getHistory!("t1", { before: first.checkpoint });
    expect(decodeURIComponent(calls.at(-1)!.path)).toContain("before=cp2");
    await subpath.threads.updateState!("t1", { values: { count: 3 }, checkpoint: first.checkpoint });
    expect(calls.at(-1)!.body).toMatchObject({ checkpointId: "cp2" });
  });

  const calls: Array<[string, (threads: Record<string, (...args: unknown[]) => Promise<any>>, checkpoint: object) => Promise<unknown>]> = [
    ["getHistory({ checkpoint })", (threads, checkpoint) => threads.getHistory!("t1", { checkpoint })],
    ["getHistory({ before })", (threads, checkpoint) => threads.getHistory!("t1", { before: checkpoint })],
    ["updateState({ checkpoint })", (threads, checkpoint) => threads.updateState!("t1", { values: { count: 3 }, checkpoint })]
  ];
  for (const [name, call] of calls) {
    it.each([
      ["another thread_id", { ...whole, thread_id: "t2" }, /thread_id/u],
      ["a non-empty checkpoint_map", { ...whole, checkpoint_map: { sub: "x" } }, /checkpoint_map/u]
    ])(`${name} refuses %s before any request`, async (_label, checkpoint, message) => {
      const { calls: sent, subpath } = clients();
      await expect(call(subpath.threads, checkpoint)).rejects.toSatisfy((error: { code?: string; message?: string }) => error.code === "invalid_request" && message.test(error.message ?? ""));
      expect(sent).toEqual([]);
    });

    it(`${name} takes a checkpoint without the map, and one with a null map is refused only where it is not {}`, async () => {
      const { subpath } = clients();
      const { checkpoint_map: _map, ...bare } = whole;
      await call(subpath.threads, bare);
      await call(subpath.threads, { ...whole, thread_id: "t1" });
    });
  }
});
