// RemoteGraph.getState fills createdAt, parentConfig and metadata from the `langgraph` key of the server's state answer (beside `state`, as the state-view line sends it)
// when it is present (a separate state-view line adds it), and keeps null and {run_id, status} when it is not.
// A fake agent server; no model or API runs. Protocol simulation, not hosted evidence.
import { describe, expect, it } from "vitest";
import { connect, remoteGraph } from "./index.js";

const BASE = "https://agent.example";
function setup(state: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const fetch = async (input: string): Promise<Response> => {
    const route = input.slice(BASE.length).split("?")[0];
    if (route.endsWith("/state")) return new Response(JSON.stringify({ threadId: "t1", runId: "r1", state, ...extra }), { status: 200 });
    return new Response(JSON.stringify({ error: { code: "unexpected", message: route } }), { status: 500 });
  };
  return remoteGraph(connect(BASE, { token: "k", fetch }), { entry: "e" });
}
const BASE_STATE = { runId: "r1", threadId: "t1", status: "succeeded", checkpointId: "c2", values: { n: 1 }, next: [] };
const CONFIG = { configurable: { thread_id: "t1" } };

describe("remoteGraph.getState with and without the langgraph state view", () => {
  it("without the key: createdAt and parentConfig are null, metadata holds run_id and status", async () => {
    const state = await setup(BASE_STATE).getState(CONFIG);
    expect(state.createdAt).toBeNull();
    expect(state.parentConfig).toBeNull();
    expect(state.metadata).toEqual({ run_id: "r1", status: "succeeded" });
  });
  it("with the key: createdAt, parentConfig and metadata come from it", async () => {
    const state = await setup(BASE_STATE, { langgraph: {
      created_at: "2026-01-01T00:00:00.000Z", parent_checkpoint: { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "c1" },
      metadata: { source: "loop", step: 2 }
    } }).getState(CONFIG);
    expect(state.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(state.parentConfig).toEqual({ configurable: { thread_id: "t1", checkpoint_id: "c1" } });
    expect(state.metadata).toEqual({ source: "loop", step: 2, run_id: "r1", status: "succeeded" });
  });
  it("a malformed key is ignored, and a null parent_checkpoint gives a null parentConfig", async () => {
    const odd = await setup(BASE_STATE, { langgraph: "x" }).getState(CONFIG);
    expect([odd.createdAt, odd.parentConfig]).toEqual([null, null]);
    const root = await setup(BASE_STATE, { langgraph: { created_at: 5, parent_checkpoint: null, metadata: [1] } }).getState(CONFIG);
    expect([root.createdAt, root.parentConfig, root.metadata]).toEqual([null, null, { run_id: "r1", status: "succeeded" }]);
  });
});
