// The thread calls as langgraph-sdk 1.17.0 (JS) and 0.4.14 (Python) shape them: state reads with LangGraph's keys, a
// checkpoint as the second argument, patchState, select lists, update values forms, search select aliases and a
// history `before` given as a config. A fake fetch answers; a refused form sends no request.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import { Client } from "../langgraph/index.js";

const BASE = "https://agent.example/team";
const STATE_PATH = "/studio/v1/threads/t1/state";

interface Call { readonly path: string; readonly method: string; readonly body: unknown; readonly signal: AbortSignal | null | undefined }

const WAITING = { kind: "approval", id: "w1", message: "ship it?" };
const STATE = {
  threadId: "t1", runId: "r1",
  state: { runId: "r1", threadId: "t1", status: "waiting", checkpointId: "cp2", phase: "waiting", superstep: 1,
    values: { count: 1 }, next: ["answer"], completed: ["start"], output: { waiting: WAITING } }
};
const EMPTY_STATE = { threadId: "t1", runId: null, state: null };
const HISTORY = {
  order: "newest_first", before: null,
  items: [{ runId: "r1", threadId: "t1", checkpoint: { id: "cp2" }, metadata: { step: 1 } }]
};
const WRITTEN = {
  run: { id: "r2", lastCheckpointId: "cp9" }, plan: {},
  state: { runId: "r2", threadId: "t1", status: "paused", checkpointId: "cp9", phase: "after_superstep", superstep: 2,
    values: { count: 2 }, next: ["answer"], completed: [], output: null }
};
const THREAD = { id: "t1", name: "Ada", metadata: { team: "a", tier: 1 }, status: "idle", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" };

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** A fake server: every call is recorded, and `answers` maps "METHOD /path" (query dropped) to a body. */
function server(answers: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const path = url.slice(BASE.length);
    const method = init?.method ?? "GET";
    calls.push({ path, method, body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined, signal: init?.signal });
    const answer = answers[`${method} ${path.split("?")[0]}`];
    return answer === undefined ? json({ error: { code: "not_found", message: "no such route" } }, 404) : json(answer, method === "POST" && path.endsWith("/state") ? 201 : 200);
  };
  // The LangGraph-compatible client: its search and getHistory answer arrays.
  const client = new Client({ apiUrl: BASE, apiKey: "test-token", callerOptions: { fetch } });
  // The calls are made the way a LangGraph caller makes them, so the types of this client do not narrow them.
  const threads = client.threads as unknown as Record<string, (...args: unknown[]) => Promise<any>>;
  return { calls, threads };
}

async function refusal(run: () => Promise<unknown>): Promise<RemoteAgentError> {
  try { await run(); } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

// The routes of the call-shape tests: a state that waits on nothing, so no interrupts list is read.
const QUIET_STATE = { ...STATE, state: { ...STATE.state, output: null } };
const STATE_ROUTES = { "GET /studio/v1/threads/t1/state": QUIET_STATE };
// A waiting state: the interrupts list is read once for the ids.
const WAITING_ROUTES = { "GET /studio/v1/threads/t1/state": STATE };

describe("thread status filter: LangGraph's interrupted covers the Omega statuses that mean it", () => {
  const INTERRUPTED = ["interrupted", "paused", "waiting"];
  it("search sends one request for interrupted, paused and waiting; list keeps the Omega status", async () => {
    const { calls, threads } = server({ "GET /studio/v1/threads": { threads: [], total: 0, nextOffset: null } });
    await threads.search!({ status: "interrupted" });
    await threads.list!({ status: "interrupted" });
    expect(calls.map((call) => decodeURIComponent(call.path))).toEqual([
      "/studio/v1/threads?status=interrupted,paused,waiting&limit=10&offset=0",
      "/studio/v1/threads?status=interrupted"
    ]);
  });

  it("search leaves every other status as given, and count sends the list in its body", async () => {
    const { calls, threads } = server({ "GET /studio/v1/threads": { threads: [], total: 0, nextOffset: null }, "POST /studio/v1/threads/count": { count: 3 } });
    await threads.search!({ status: "idle" });
    expect(await threads.count!({ status: "interrupted" })).toBe(3);
    await threads.count!({ status: "error" });
    expect(calls.map((call) => decodeURIComponent(call.path))).toEqual(["/studio/v1/threads?status=idle&limit=10&offset=0", "/studio/v1/threads/count", "/studio/v1/threads/count"]);
    expect(calls[1]!.body).toEqual({ status: INTERRUPTED });
    expect(calls[2]!.body).toEqual({ status: "error" });
  });
});

describe("the status filter of a plain connect() client", () => {
  it("sends interrupted as given from search, list and count", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ path: url.slice(BASE.length), body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined });
      return json(url.endsWith("/count") ? { count: 3 } : { threads: [], total: 0, nextOffset: null });
    };
    const client = connect(BASE, { token: "test-token", fetch });
    await client.threads.search({ status: "interrupted" });
    await client.threads.list({ status: "interrupted" });
    expect(await client.threads.count({ status: "interrupted" })).toBe(3);
    expect(calls.map((call) => decodeURIComponent(call.path))).toEqual([
      "/studio/v1/threads?status=interrupted&limit=10&offset=0",
      "/studio/v1/threads?status=interrupted",
      "/studio/v1/threads/count"
    ]);
    expect(calls[2]!.body).toEqual({ status: "interrupted" });
  });
});

describe("getState carries LangGraph's keys next to the Omega ones", () => {
  it("adds checkpoint, parent_checkpoint, created_at, metadata, tasks, interrupts, values and next", async () => {
    const { threads } = server(WAITING_ROUTES);
    const state = await threads.getState!("t1");
    expect(state).toMatchObject(STATE);
    expect(state.checkpoint).toEqual({ thread_id: "t1", checkpoint_ns: "", checkpoint_id: "cp2", checkpoint_map: {} });
    expect(state.parent_checkpoint).toBeNull();
    expect(state.created_at).toBeNull();
    expect(state.metadata).toEqual({});
    expect(state.tasks).toEqual([]);
    expect(state.interrupts).toEqual([{ value: WAITING, id: "w1" }]);
    expect(state.values).toEqual({ count: 1 });
    expect(state.next).toEqual(["answer"]);
  });

  it("answers an empty thread with a null checkpoint and empty lists", async () => {
    const { threads } = server({ "GET /studio/v1/threads/t1/state": EMPTY_STATE });
    const state = await threads.getState!("t1");
    expect(state).toMatchObject(EMPTY_STATE);
    expect(state).toMatchObject({ checkpoint: null, parent_checkpoint: null, created_at: null, metadata: {}, tasks: [], interrupts: [], values: {}, next: [] });
  });

  it("uses the response's own timestamp, parent id, metadata and tasks when it has them", async () => {
    const body = { ...STATE, state: { ...STATE.state, parentCheckpointId: "cp1", createdAt: "2026-02-03T00:00:00.000Z" }, metadata: { source: "loop" }, tasks: [{ id: "k1" }] };
    const { threads } = server({ "GET /studio/v1/threads/t1/state": body });
    const state = await threads.getState!("t1");
    expect(state.parent_checkpoint).toEqual({ thread_id: "t1", checkpoint_ns: "", checkpoint_id: "cp1", checkpoint_map: {} });
    expect(state.created_at).toBe("2026-02-03T00:00:00.000Z");
    expect(state.metadata).toEqual({ source: "loop" });
    expect(state.tasks).toEqual([{ id: "k1" }]);
  });

  it("does not overwrite a key the response already has", async () => {
    const body = { ...STATE, checkpoint: { id: "server-owned" }, values: "server-values" };
    const { threads } = server({ "GET /studio/v1/threads/t1/state": body });
    const state = await threads.getState!("t1");
    expect(state.checkpoint).toEqual({ id: "server-owned" });
    expect(state.values).toBe("server-values");
    expect(state.threadId).toBe("t1");
  });
});

describe("updateState answers a checkpoint that getState accepts back", () => {
  it("adds checkpoint to run, plan and state", async () => {
    const { calls, threads } = server({ "POST /studio/v1/threads/t1/state": WRITTEN, ...STATE_ROUTES });
    const written = await threads.updateState!("t1", { count: 2 });
    expect(written).toMatchObject(WRITTEN);
    expect(written.checkpoint).toEqual({ thread_id: "t1", checkpoint_ns: "", checkpoint_id: "cp9", checkpoint_map: {} });
    await threads.getState!("t1", written.checkpoint);
    expect(calls[1]?.path).toBe(`${STATE_PATH}?checkpointId=cp9`);
  });

  it("falls back to the run's lastCheckpointId", async () => {
    const body = { ...WRITTEN, state: { ...WRITTEN.state, checkpointId: null } };
    const { threads } = server({ "POST /studio/v1/threads/t1/state": body });
    expect((await threads.updateState!("t1", { count: 2 })).checkpoint).toEqual({ thread_id: "t1", checkpoint_ns: "", checkpoint_id: "cp9", checkpoint_map: {} });
  });
});

describe("getState takes a checkpoint as its second argument", () => {
  it.each([
    ["a string id", "cp2"],
    ["checkpoint_id", { checkpoint_id: "cp2" }],
    ["checkpointId", { checkpointId: "cp2" }],
    ["an empty namespace", { checkpoint_id: "cp2", checkpoint_ns: "" }],
    ["a full config of the thread", { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "cp2" }]
  ])("reads %s", async (_label, checkpoint) => {
    const { calls, threads } = server(STATE_ROUTES);
    await threads.getState!("t1", checkpoint);
    await threads.state!("t1", checkpoint);
    expect(calls.map((call) => call.path)).toEqual([`${STATE_PATH}?checkpointId=cp2`, `${STATE_PATH}?checkpointId=cp2`]);
  });

  it("takes trailing options: subgraphs and signal", async () => {
    const { calls, threads } = server(STATE_ROUTES);
    const controller = new AbortController();
    await threads.getState!("t1", "cp2", { subgraphs: true, signal: controller.signal });
    await threads.getState!("t1", undefined, { subgraphs: true });
    await threads.getState!("t1", { checkpoint_id: "cp2" }, { subgraphs: true });
    expect(calls.map((call) => call.path)).toEqual([`${STATE_PATH}?checkpointId=cp2&subgraphs=true`, `${STATE_PATH}?subgraphs=true`, `${STATE_PATH}?checkpointId=cp2&subgraphs=true`]);
    expect(calls[0]?.signal).toBe(controller.signal);
  });

  it("keeps the single options object form", async () => {
    const { calls, threads } = server(STATE_ROUTES);
    await threads.getState!("t1", { checkpointId: "cp2", subgraphs: true });
    await threads.getState!("t1", { checkpoint: { checkpoint_id: "cp2" } });
    expect(calls.map((call) => call.path)).toEqual([`${STATE_PATH}?checkpointId=cp2&subgraphs=true`, `${STATE_PATH}?checkpointId=cp2`]);
  });

  it.each([
    ["a namespace", { checkpoint_id: "cp2", checkpoint_ns: "sub" }],
    ["another thread", { thread_id: "other", checkpoint_id: "cp2" }],
    ["a blank id", " "],
    ["an empty object with a namespace", { checkpoint_ns: "" }],
    ["a number", 3]
  ])("refuses %s before any request", async (_label, checkpoint) => {
    const { calls, threads } = server(STATE_ROUTES);
    expect((await refusal(() => threads.getState!("t1", checkpoint))).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });

  it("refuses a checkpoint named twice and a fourth argument", async () => {
    const { calls, threads } = server(STATE_ROUTES);
    expect((await refusal(() => threads.getState!("t1", "cp2", { checkpointId: "cp3" }))).code).toBe("invalid_request");
    expect((await refusal(() => threads.getState!("t1", "cp2", {}, true))).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });
});

describe("threads.patchState patches the thread's metadata", () => {
  it("reads the thread, merges shallowly and updates once", async () => {
    const { calls, threads } = server({ "GET /studio/v1/threads/t1": THREAD, "PATCH /studio/v1/threads/t1": { ...THREAD, metadata: { team: "b", tier: 1, new: true } } });
    const controller = new AbortController();
    const patched = await threads.patchState!("t1", { team: "b", new: true }, { signal: controller.signal });
    expect(patched).toMatchObject({ id: "t1" });
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["GET", "/studio/v1/threads/t1", undefined],
      ["PATCH", "/studio/v1/threads/t1", { metadata: { team: "b", tier: 1, new: true } }]
    ]);
    expect(calls.map((call) => call.signal)).toEqual([controller.signal, controller.signal]);
  });

  it("takes a config with configurable.thread_id and treats a thread without metadata as empty", async () => {
    const { calls, threads } = server({ "GET /studio/v1/threads/t1": { id: "t1" }, "PATCH /studio/v1/threads/t1": THREAD });
    await threads.patchState!({ configurable: { thread_id: "t1", checkpoint_ns: "" } }, { a: 1 });
    expect(calls[1]?.body).toEqual({ metadata: { a: 1 } });
  });

  it("refuses a config that names a checkpoint", async () => {
    const { calls, threads } = server({ "GET /studio/v1/threads/t1": THREAD });
    const error = await refusal(() => threads.patchState!({ configurable: { thread_id: "t1", checkpoint_id: "cp2" } }, { a: 1 }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("patchState patches the thread's metadata; a checkpoint's metadata is not editable on this server");
    expect(calls).toEqual([]);
  });

  it.each([
    ["metadata that is not an object", "t1", [1]],
    ["a config without a thread id", { configurable: {} }, { a: 1 }],
    ["a blank thread id", " ", { a: 1 }],
    ["a number", 7, { a: 1 }]
  ])("refuses %s before any request", async (_label, target, metadata) => {
    const { calls, threads } = server({ "GET /studio/v1/threads/t1": THREAD });
    expect((await refusal(() => threads.patchState!(target, metadata))).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });
});

describe("select on getState and getHistory", () => {
  it("keeps only the selected keys of a state", async () => {
    const { calls, threads } = server(WAITING_ROUTES);
    const state = await threads.getState!("t1", undefined, { select: ["values", "next", "checkpoint"] });
    expect(Object.keys(state).sort()).toEqual(["checkpoint", "next", "values"]);
    expect(await threads.getState!("t1", { select: ["interrupts", "threadId"] })).toEqual({ interrupts: [{ value: WAITING, id: "w1" }], threadId: "t1" });
    expect(calls.map((call) => call.path)).toEqual([STATE_PATH, STATE_PATH, "/studio/v1/interrupts?status=pending&threadId=t1"]);
  });

  it("keeps only the selected keys of each history item", async () => {
    const { threads } = server({ "GET /studio/v1/threads/t1/history": HISTORY });
    const page = await threads.getHistory!("t1", { select: ["checkpoint", "metadata"] });
    expect(Array.from(page)).toEqual([{ checkpoint: { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "cp2", checkpoint_map: {} }, metadata: { step: 1 } }]);
  });

  it.each([["an unknown name", ["values", "bogus"]], ["a name that is not a string", [3]], ["a string", "values"], ["an empty list", []]])(
    "refuses %s by name before any request", async (_label, select) => {
      const { calls, threads } = server({ ...STATE_ROUTES, "GET /studio/v1/threads/t1/history": HISTORY });
      const first = await refusal(() => threads.getState!("t1", { select }));
      const second = await refusal(() => threads.getHistory!("t1", { select }));
      expect([first.code, second.code]).toEqual(["invalid_request", "invalid_request"]);
      if (Array.isArray(select) && select.includes("bogus")) expect(first.message).toContain("bogus");
      expect(calls).toEqual([]);
    });
});

describe("updateState values forms", () => {
  const route = { "POST /studio/v1/threads/t1/state": WRITTEN };

  it("unwraps a one-element list of objects", async () => {
    const { calls, threads } = server(route);
    await threads.updateState!("t1", [{ count: 3 }]);
    expect(calls[0]?.body).toEqual({ values: { count: 3 } });
  });

  it("refuses null, a longer list and an empty list by name, with the reason for null", async () => {
    const { calls, threads } = server(route);
    const missing = await refusal(() => threads.updateState!("t1", null));
    expect(missing.code).toBe("invalid_request");
    expect(missing.message).toContain("values");
    expect(missing.message).toContain("node's output");
    const longer = await refusal(() => threads.updateState!("t1", [{ a: 1 }, { b: 2 }]));
    expect(longer.message).toContain("one");
    await refusal(() => threads.updateState!("t1", []));
    await refusal(() => threads.updateState!("t1", [1]));
    expect(calls).toEqual([]);
  });

  it("sends an object as before", async () => {
    const { calls, threads } = server(route);
    await threads.updateState!("t1", { count: 3 }, { asNode: "start" });
    expect(calls[0]?.body).toEqual({ values: { count: 3 }, asNode: "start" });
  });
});

describe("threads.search select aliases", () => {
  const page = { threads: [{ id: "t1", createdAt: "c", updatedAt: "u", name: "Ada" }], total: 1, nextOffset: null };

  it("asks for the Omega names and adds the alias keys that were asked for", async () => {
    const { calls, threads } = server({ "GET /studio/v1/threads": page });
    const found = await threads.search!({ select: ["thread_id", "created_at", "updated_at", "name"] });
    expect(calls[0]?.path).toBe("/studio/v1/threads?select=id%2CcreatedAt%2CupdatedAt%2Cname&limit=10&offset=0");
    expect(Array.from(found)).toEqual([{ id: "t1", thread_id: "t1", createdAt: "c", created_at: "c", updatedAt: "u", updated_at: "u", name: "Ada" }]);
  });

  it("adds only the aliases asked for, and keeps a mix of alias and Omega names in order", async () => {
    const { calls, threads } = server({ "GET /studio/v1/threads": page });
    const found = await threads.search!({ select: ["created_at", "createdAt", "name"] });
    expect(calls[0]?.path).toContain("select=createdAt%2Cname");
    expect(found[0]).toEqual({ id: "t1", createdAt: "c", created_at: "c", updatedAt: "u", name: "Ada" });
  });

  it("still refuses a name that is neither", async () => {
    const { calls, threads } = server({ "GET /studio/v1/threads": page });
    expect((await refusal(() => threads.search!({ select: ["threadId"] }))).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });
});

describe("getHistory before as a config or checkpoint", () => {
  it.each([
    ["configurable.checkpoint_id", { configurable: { checkpoint_id: "cp1" } }],
    ["a full configurable", { configurable: { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "cp1" } }],
    ["checkpoint_id", { checkpoint_id: "cp1" }],
    ["checkpointId", { checkpointId: "cp1" }],
    ["a string", "cp1"]
  ])("reduces %s to the id", async (_label, before) => {
    const { calls, threads } = server({ "GET /studio/v1/threads/t1/history": HISTORY });
    await threads.getHistory!("t1", { before, limit: 5 });
    expect(calls[0]?.path).toBe("/studio/v1/threads/t1/history?limit=5&before=cp1");
  });

  it.each([
    ["an empty object", {}], ["a blank id", { checkpoint_id: " " }], ["a namespace", { checkpoint_id: "cp1", checkpoint_ns: "sub" }],
    ["a configurable without an id", { configurable: { thread_id: "t1" } }], ["an unknown key", { checkpoint_id: "cp1", other: 1 }],
    ["two ids that differ", { checkpoint_id: "cp1", checkpointId: "cp2" }], ["a number", 3]
  ])("refuses %s by name before any request", async (_label, before) => {
    const { calls, threads } = server({ "GET /studio/v1/threads/t1/history": HISTORY });
    const error = await refusal(() => threads.getHistory!("t1", { before }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("before");
    expect(calls).toEqual([]);
  });
});

describe("interrupt ids in getState are the interrupts list ids", () => {
  const WAIT = { kind: "wait", resumeKey: "k1", prompt: "ok?" };
  const rowsFor = (...rows: object[]) => ({ "GET /studio/v1/interrupts": { interrupts: rows } });
  const withWaiting = (waiting: unknown) => ({ ...STATE, state: { ...STATE.state, output: { waiting } } });

  it("answers the row id of the pending interrupt, including an occurrence suffix", async () => {
    const { calls, threads } = server({ "GET /studio/v1/threads/t1/state": withWaiting(WAIT), ...rowsFor({ id: "r1:wait:k1#2", runId: "r1", kind: "wait", key: "k1" }) });
    const state = await threads.getState!("t1");
    expect(state.interrupts).toEqual([{ value: WAIT, id: "r1:wait:k1#2" }]);
    expect(calls.map((call) => call.path)).toEqual([STATE_PATH, "/studio/v1/interrupts?status=pending&threadId=t1"]);
  });

  it("flattens pending children one entry each and gives each its row id", async () => {
    const children = [{ kind: "wait", resumeKey: "a" }, { kind: "wait", resumeKey: "b" }];
    const { threads } = server({ "GET /studio/v1/threads/t1/state": withWaiting({ kind: "wait", pending: children }),
      ...rowsFor({ id: "r1:wait:a", runId: "r1", kind: "wait", key: "a" }, { id: "r1:wait:b", runId: "r1", kind: "wait", key: "b" }) });
    const state = await threads.getState!("t1");
    expect(state.interrupts).toEqual([{ value: children[0], id: "r1:wait:a" }, { value: children[1], id: "r1:wait:b" }]);
  });

  it("derives the store's base id when the list has no row, and keeps going when the list fails", async () => {
    const { threads } = server({ "GET /studio/v1/threads/t1/state": withWaiting(WAIT), ...rowsFor() });
    expect((await threads.getState!("t1")).interrupts).toEqual([{ value: WAIT, id: "r1:wait:k1" }]);
    const failing = server({ "GET /studio/v1/threads/t1/state": withWaiting(WAIT) });
    expect((await failing.threads.getState!("t1")).interrupts).toEqual([{ value: WAIT, id: "k1" }]);
  });

  it("sends no list request for a state that waits on nothing, and resuming by the answered id reaches that interrupt", async () => {
    const quiet = server({ "GET /studio/v1/threads/t1/state": { ...STATE, state: { ...STATE.state, output: null } } });
    await quiet.threads.getState!("t1");
    expect(quiet.calls.map((call) => call.path)).toEqual([STATE_PATH]);
    const answered = server({ "GET /studio/v1/threads/t1/state": withWaiting(WAIT), ...rowsFor({ id: "r1:wait:k1#2", runId: "r1", kind: "wait", key: "k1" }),
      "POST /studio/v1/interrupts/r1:wait:k1#2/resolve": { ok: true } });
    const id = (await answered.threads.getState!("t1")).interrupts[0].id as string;
    const client = connect(BASE, { token: "t", fetch: async (url: string, init?: RequestInit) => { answered.calls.push({ path: url.slice(BASE.length), method: init?.method ?? "GET", body: undefined, signal: undefined }); return json({ ok: true }); } });
    await client.interrupts.resolve(id, { decision: "approve" } as never);
    expect(answered.calls.at(-1)!.path).toBe(`/studio/v1/interrupts/${encodeURIComponent(id)}/resolve`);
  });
});

describe("select takes values.<key>, as the oracle documents", () => {
  const withValues = { ...QUIET_STATE, state: { ...QUIET_STATE.state, values: { count: 1, other: [1, 2] } } };

  it("projects one state key into values, beside the other selected fields", async () => {
    const { threads } = server({ "GET /studio/v1/threads/t1/state": withValues });
    expect(await threads.getState!("t1", undefined, { select: ["values.count"] })).toEqual({ values: { count: 1 } });
    expect(await threads.getState!("t1", undefined, { select: ["values.count", "values.other", "next"] })).toEqual({ values: { count: 1, other: [1, 2] }, next: ["answer"] });
    expect(await threads.getState!("t1", undefined, { select: ["values.count", "values"] })).toEqual({ values: { count: 1, other: [1, 2] } });
    expect(await threads.getState!("t1", undefined, { select: ["values.absent"] })).toEqual({ values: {} });
  });

  it("refuses an empty key or a look-alike name before any request", async () => {
    const { calls, threads } = server({ "GET /studio/v1/threads/t1/state": withValues });
    for (const select of [["values."], ["valuesx"], ["values.a", "nope"]]) {
      expect((await refusal(() => threads.getState!("t1", undefined, { select }))).code).toBe("invalid_request");
    }
    expect(calls).toHaveLength(0);
  });

  it("is accepted by getHistory, which keeps the items' own keys and has no values to project", async () => {
    const { threads } = server({ "GET /studio/v1/threads/t1/history": HISTORY });
    const page = await threads.getHistory!("t1", { select: ["values.count", "checkpoint"] });
    expect(Array.from(page)).toEqual([{ values: {}, checkpoint: { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "cp2", checkpoint_map: {} } }]);
  });
});

describe("the LangGraph state view and the oracle's updateState form", () => {
  const NATIVE = {
    values: { count: 1 }, next: ["answer"], checkpoint: { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "n2", checkpoint_map: null },
    metadata: { source: "loop", step: 2 }, created_at: "2026-03-01T00:00:00.000Z",
    parent_checkpoint: { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "n1", checkpoint_map: null }, tasks: [{ id: "task-1", name: "answer" }], interrupts: []
  };

  it("prefers the native view for created_at, metadata and tasks, keeps the server's checkpoint ids, and works without it", async () => {
    for (const key of ["native", "langgraph"]) {
      const { threads } = server({ "GET /studio/v1/threads/t1/state": { ...QUIET_STATE, [key]: NATIVE } });
      const state = await threads.getState!("t1");
      expect(state).toMatchObject({ checkpoint: { checkpoint_id: "cp2" }, created_at: NATIVE.created_at, metadata: NATIVE.metadata, tasks: NATIVE.tasks });
      expect(state.checkpoint.checkpoint_id).not.toBe(NATIVE.checkpoint.checkpoint_id);
      expect(state).not.toHaveProperty(key);
      expect(state.values).toEqual({ count: 1 });
    }
    const without = await server({ "GET /studio/v1/threads/t1/state": QUIET_STATE }).threads.getState!("t1");
    expect(without.checkpoint).toEqual({ thread_id: "t1", checkpoint_ns: "", checkpoint_id: "cp2", checkpoint_map: {} });
    const partial = await server({ "GET /studio/v1/threads/t1/state": { ...QUIET_STATE, native: { metadata: { step: 3 } } } }).threads.getState!("t1");
    expect(partial).toMatchObject({ metadata: { step: 3 }, checkpoint: { checkpoint_id: "cp2" } });
  });

  it("updateState takes the oracle's options object { values, checkpoint, checkpointId, asNode }", async () => {
    const { calls, threads } = server({ "POST /studio/v1/threads/t1/state": WRITTEN });
    const written = await threads.updateState!("t1", { values: { count: 5 }, asNode: "answer", checkpoint: { checkpoint_id: "cp1", checkpoint_ns: "" } });
    expect(calls[0]!.body).toEqual({ values: { count: 5 }, asNode: "answer", checkpointId: "cp1" });
    expect(written.checkpoint).toEqual({ thread_id: "t1", checkpoint_ns: "", checkpoint_id: "cp9", checkpoint_map: {} });
    await threads.updateState!("t1", { values: [{ count: 6 }], checkpointId: "cp0" });
    expect(calls[1]!.body).toEqual({ values: { count: 6 }, checkpointId: "cp0" });
  });

  it("keeps a state with a channel named values as values when options are given, or when other keys are beside it", async () => {
    const { calls, threads } = server({ "POST /studio/v1/threads/t1/state": WRITTEN });
    await threads.updateState!("t1", { values: { a: 1 } }, { asNode: "answer" });
    expect(calls[0]!.body).toEqual({ values: { values: { a: 1 } }, asNode: "answer" });
    await threads.updateState!("t1", { count: 1, values: 2 });
    expect(calls[1]!.body).toEqual({ values: { count: 1, values: 2 } });
    await threads.updateState!("t1", { values: { a: 1 }, nope: true });
    expect(calls[2]!.body).toEqual({ values: { values: { a: 1 }, nope: true } });
  });
});
