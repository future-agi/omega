// On a Python bridge thread the server sends LangGraph's own ThreadState as `native` beside Omega's checkpoint. The client from @omega/sdk/langgraph fills values, next,
// tasks, interrupts and metadata from it, and every checkpoint id from Omega's own fields, so a checkpoint it answers is one the server's routes read back.
// A fake fetch answers; no server, no model.
import { describe, expect, it } from "vitest";
import { Client } from "../langgraph/index.js";

const BASE = "https://agent.example/team";
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const ref = (id: string) => ({ thread_id: "t1", checkpoint_ns: "", checkpoint_id: id, checkpoint_map: {} });
const nativeRef = (id: string) => ({ thread_id: "t1", checkpoint_ns: "", checkpoint_id: id, checkpoint_map: null });

const checkpoint = (id: string, superstep: number, state: object, next: string[], createdAt: string) => ({
  id, phase: "after_superstep", superstep, createdAt, completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: next, state });
const native = (tag: string, parent: string | null) => ({
  values: { from: "native", tag }, next: ["native_next"], checkpoint: nativeRef(`NATIVE-${tag}`), metadata: { source: "loop", step: 5, parents: { "": `NATIVE-PARENTS-${tag}` } },
  created_at: "2026-02-02T00:00:00.000Z", parent_checkpoint: parent === null ? null : nativeRef(`NATIVE-${parent}`),
  tasks: [{ id: "task-1", name: "answer", path: ["__pregel_pull", "answer"], error: null, interrupts: [], checkpoint: nativeRef(`NATIVE-TASK-${tag}`), state: null, result: null }],
  interrupts: [{ value: "approve?", id: "lg-1" }]
});
const HISTORY = { order: "newest_first", before: null, items: [
  { runId: "r1", threadId: "t1", checkpoint: checkpoint("cp2", 1, { count: 2 }, ["answer"], "2026-01-02T00:00:00.000Z"), metadata: { source: "loop", step: 1, run_id: "r1" }, native: native("B", "A") },
  { runId: "r1", threadId: "t1", checkpoint: checkpoint("cp1", 0, { count: 1 }, ["start"], "2026-01-01T00:00:00.000Z"), metadata: { source: "input", step: -1, run_id: "r1" }, native: native("A", null) }
] };
const STATE = { threadId: "t1", runId: "r1", state: { runId: "r1", threadId: "t1", status: "interrupted", checkpointId: "cp2", parentCheckpointId: "cp1", values: { count: 2 }, next: ["answer"], completed: [], output: null },
  native: native("B", "A") };

function client(answers: Record<string, unknown>) {
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  const fetch = async (url: string, init?: { method?: string; body?: string }): Promise<Response> => {
    const path = url.slice(BASE.length);
    calls.push({ path, method: init?.method ?? "GET", body: init?.body === undefined ? undefined : JSON.parse(init.body) });
    const answer = answers[`${init?.method ?? "GET"} ${path.split("?")[0]}`];
    return answer === undefined ? new Response("{}", { status: 404 }) : json(answer);
  };
  const remote = new Client({ apiUrl: BASE, apiKey: "t", callerOptions: { fetch } });
  return { calls, threads: remote.threads as unknown as Record<string, (...args: unknown[]) => Promise<any>> };
}

describe("threads.getHistory on a bridge thread", () => {
  it("answers Omega's checkpoint ids and LangGraph's values, next, tasks, interrupts and metadata", async () => {
    const { threads } = client({ "GET /studio/v1/threads/t1/history": HISTORY });
    const history = await threads.getHistory!("t1");
    expect(history[0]).toMatchObject({ values: { from: "native", tag: "B" }, next: ["native_next"], interrupts: [{ value: "approve?", id: "lg-1" }], created_at: "2026-02-02T00:00:00.000Z",
      checkpoint: ref("cp2"), parent_checkpoint: ref("cp1"), metadata: { source: "loop", step: 5 } });
    expect(history[0].tasks).toHaveLength(1);
    expect(history[0].tasks[0]).toMatchObject({ id: "task-1", name: "answer" });
    expect(history[1]).toMatchObject({ checkpoint: ref("cp1"), parent_checkpoint: null });
  });

  it("holds none of the native checkpoint ids", async () => {
    const { threads } = client({ "GET /studio/v1/threads/t1/history": HISTORY });
    expect(JSON.stringify(await threads.getHistory!("t1"))).not.toContain("NATIVE-");
  });

  it("answers a checkpoint that getState, getHistory and updateState read back", async () => {
    const { calls, threads } = client({ "GET /studio/v1/threads/t1/history": HISTORY, "GET /studio/v1/threads/t1/state": STATE, "POST /studio/v1/threads/t1/state": { threadId: "t1", runId: "r1" } });
    const [first] = await threads.getHistory!("t1");
    await threads.getState!("t1", first.checkpoint);
    expect(calls.filter((call) => call.path.startsWith("/studio/v1/threads/t1/state")).at(-1)!.path).toBe("/studio/v1/threads/t1/state?checkpointId=cp2");
    await threads.getHistory!("t1", { before: first.checkpoint });
    expect(decodeURIComponent(calls.at(-1)!.path)).toContain("before=cp2");
    // updateState takes the checkpoint's id and namespace, as LangGraph's config holds them.
    const { checkpoint_id, checkpoint_ns } = first.checkpoint;
    await threads.updateState!("t1", { values: { count: 3 }, checkpoint: { checkpoint_id, checkpoint_ns } });
    expect(calls.at(-1)!.body).toMatchObject({ checkpointId: "cp2" });
  });

  it("builds the state from the checkpoint alone when the item has no native view", async () => {
    const { threads } = client({ "GET /studio/v1/threads/t1/history": { ...HISTORY, items: HISTORY.items.map(({ native: _native, ...item }) => item) } });
    const history = await threads.getHistory!("t1");
    expect(history[0]).toMatchObject({ values: { count: 2 }, next: ["answer"], tasks: [], interrupts: [], checkpoint: ref("cp2"), parent_checkpoint: ref("cp1") });
  });
});

describe("threads.getState on a bridge thread", () => {
  it.each(["native", "langgraph"])("answers Omega's checkpoint and parent, and the %s view's values, tasks and metadata", async (key) => {
    const { native: view, ...rest } = STATE;
    const { threads } = client({ "GET /studio/v1/threads/t1/state": { ...rest, [key]: view } });
    const state = await threads.getState!("t1");
    expect(state).toMatchObject({ checkpoint: ref("cp2"), parent_checkpoint: ref("cp1"), created_at: "2026-02-02T00:00:00.000Z", metadata: { source: "loop", step: 5 } });
    expect(state.tasks).toHaveLength(1);
    expect(JSON.stringify(state)).not.toContain("NATIVE-");
  });
});
