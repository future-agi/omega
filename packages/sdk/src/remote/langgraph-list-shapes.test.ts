// LangGraph-form answers of the client from @omega/sdk/langgraph, as langgraph-sdk 1.17.0 (JS) shapes them: threads.search is an array of threads, threads.getHistory an
// array of ThreadState items (values, next, tasks, created_at, checkpoint, parent_checkpoint, metadata, interrupts), and a
// checkpoint reference carries checkpoint_map. The Omega forms, threads.list and threads.history, answer their pages as before, and so does the client of connect().
// A fake fetch answers; no server, no model.
import { describe, expect, it } from "vitest";
import { Client } from "../langgraph/index.js";

const BASE = "https://agent.example/team";
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const ref = (id: string) => ({ thread_id: "t1", checkpoint_ns: "", checkpoint_id: id, checkpoint_map: {} });

const checkpoint = (id: string, superstep: number, state: object, next: string[], createdAt: string) => ({
  id, phase: "after_superstep", superstep, createdAt, completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: next, state });
const NATIVE = { values: { n: 9 }, next: ["x"], checkpoint: { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "nat", checkpoint_map: null },
  metadata: { source: "loop", step: 3, parents: {} }, created_at: "2026-01-03T00:00:00.000Z", parent_checkpoint: null, tasks: [{ id: "k", name: "x" }],
  interrupts: [{ value: "v", id: "lg" }] };
const HISTORY = { order: "newest_first", before: null, items: [
  { runId: "r1", threadId: "t1", checkpoint: checkpoint("cp2", 1, { count: 2 }, ["answer"], "2026-01-02T00:00:00.000Z"), metadata: { source: "loop", step: 1, run_id: "r1" } },
  { runId: "r1", threadId: "t1", checkpoint: checkpoint("cp1", 0, { count: 1 }, ["start"], "2026-01-01T00:00:00.000Z"), metadata: { source: "input", step: -1, run_id: "r1" } }
] };
const THREADS = { threads: [{ id: "t1", name: "Ada" }, { id: "t2", name: "Bo" }], total: 2, nextOffset: null };

function client(answers: Record<string, unknown>) {
  const calls: string[] = [];
  const fetch = async (url: string): Promise<Response> => {
    const path = url.slice(BASE.length);
    calls.push(path);
    const answer = answers[path.split("?")[0]!];
    return answer === undefined ? new Response("{}", { status: 404 }) : json(answer);
  };
  const remote = new Client({ apiUrl: BASE, apiKey: "t", callerOptions: { fetch } });
  return { calls, threads: remote.threads as unknown as Record<string, (...args: unknown[]) => Promise<any>> };
}

describe("threads.search answers an array, as the oracle and runs.list do", () => {
  it("is the page's threads; list keeps the page", async () => {
    const { threads } = client({ "/studio/v1/threads": THREADS });
    expect(Array.from(await threads.search!({ limit: 5 }))).toEqual(THREADS.threads);
    expect(Array.from(await threads.search!())).toEqual(THREADS.threads);
    expect(await threads.list!({})).toEqual(THREADS);
  });

  it("keeps select and its aliases on each thread", async () => {
    const { threads } = client({ "/studio/v1/threads": { threads: [{ id: "t1", createdAt: "c" }], total: 1, nextOffset: null } });
    expect(Array.from(await threads.search!({ select: ["thread_id", "created_at"] }))).toEqual([{ id: "t1", createdAt: "c", thread_id: "t1", created_at: "c" }]);
  });
});

describe("threads.getHistory answers an array of ThreadState, as the oracle does", () => {
  it("builds each item from its checkpoint: values, next, created_at, the refs, metadata, empty tasks and interrupts", async () => {
    const { threads } = client({ "/studio/v1/threads/t1/history": HISTORY });
    const history = await threads.getHistory!("t1", { limit: 2 });
    expect(Array.from(history)).toEqual([
      { values: { count: 2 }, next: ["answer"], tasks: [], interrupts: [], created_at: "2026-01-02T00:00:00.000Z", checkpoint: ref("cp2"),
        parent_checkpoint: ref("cp1"), metadata: { source: "loop", step: 1, run_id: "r1" } },
      { values: { count: 1 }, next: ["start"], tasks: [], interrupts: [], created_at: "2026-01-01T00:00:00.000Z", checkpoint: ref("cp1"),
        parent_checkpoint: null, metadata: { source: "input", step: -1, run_id: "r1" } }
    ]);
  });

  it("takes an item's native values, next, tasks, interrupts and metadata where the server sent a native view, and keeps the server's checkpoint ids", async () => {
    const { threads } = client({ "/studio/v1/threads/t1/history": { ...HISTORY, items: [{ ...HISTORY.items[0], native: NATIVE }, HISTORY.items[1]] } });
    const history = await threads.getHistory!("t1");
    expect(history[0]).toEqual({ values: NATIVE.values, next: NATIVE.next, tasks: [{ id: "k", name: "x", checkpoint: null }], interrupts: NATIVE.interrupts, created_at: NATIVE.created_at,
      checkpoint: ref("cp2"), parent_checkpoint: ref("cp1"), metadata: { source: "loop", step: 3 } });
    expect(history[1].checkpoint).toEqual(ref("cp1"));
  });

  it("selects values.<key> and other fields on each item, and an item's checkpoint is a getState checkpoint", async () => {
    const { calls, threads } = client({ "/studio/v1/threads/t1/history": HISTORY, "/studio/v1/threads/t1/state": { threadId: "t1", runId: "r1", state: null } });
    expect(Array.from(await threads.getHistory!("t1", { select: ["values.count", "checkpoint"] }))).toEqual([{ values: { count: 2 }, checkpoint: ref("cp2") }, { values: { count: 1 }, checkpoint: ref("cp1") }]);
    const [first] = await threads.getHistory!("t1");
    await threads.getState!("t1", first.checkpoint);
    expect(calls.at(-1)).toBe("/studio/v1/threads/t1/state?checkpointId=cp2");
  });

  it("leaves the Omega form, history, as the server's page", async () => {
    const { threads } = client({ "/studio/v1/threads/t1/history": HISTORY });
    expect(await threads.history!("t1")).toEqual(HISTORY);
  });
});

describe("a checkpoint reference built here has checkpoint_map {}", () => {
  it("getState and updateState answer it, as the Python client does", async () => {
    const state = { threadId: "t1", runId: "r1", state: { runId: "r1", threadId: "t1", status: "paused", checkpointId: "cp9", phase: "after_superstep", superstep: 2, values: {}, next: [], completed: [], output: null } };
    const { threads } = client({ "/studio/v1/threads/t1/state": state });
    expect((await threads.getState!("t1")).checkpoint).toEqual(ref("cp9"));
    const written = { run: { id: "r2", lastCheckpointId: "cp9" }, plan: {}, state: state.state };
    expect((await client({ "/studio/v1/threads/t1/state": written }).threads.updateState!("t1", { a: 1 })).checkpoint).toEqual(ref("cp9"));
  });
});
