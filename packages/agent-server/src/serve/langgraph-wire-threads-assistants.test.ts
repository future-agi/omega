// The LangGraph-wire mount: a run start naming an unknown assistant, and threads.search `select` and `sort_by: "thread_id"`, raw HTTP
// shaped as langgraph_sdk 0.4.14 sends it, against a real startAgentServer on the serve fixture. The expected answers are the ones
// `langgraph dev` (langgraph-api 0.18.4) gives for the same calls.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { STUDIO_DEFAULT_MAX_BODY_BYTES } from "@omega/studio-protocol";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-wire-token-0000000000000000000";
const INVALID_ASSISTANT = "Invalid assistant: must be a valid assistant UUID or a registered graph";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(extra: { auth?: string } = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-threads-assistants-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  if (extra.auth !== undefined) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [
      { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
      { id: "wait", kind: "workflow", module: "./entries/wait.ts", export: "workflow" }
    ], auth: { path: "./auth.mjs:auth" } }));
    await writeFile(path.join(dir, "auth.mjs"), extra.auth);
  }
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" }
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = { "x-api-key": TOKEN }) => {
    const response = await fetch(server.url + route, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
  return { server, call };
}

const RUN_STARTS = (thread: string) => [`/threads/${thread}/runs`, `/threads/${thread}/runs/wait`, `/threads/${thread}/runs/stream`, "/runs", "/runs/wait", "/runs/stream"];

describe("a run start naming an unknown assistant", () => {
  // Reference: every run start (thread and stateless create, wait, stream) and runs.create_batch answer 422
  // `Invalid assistant: '<id>'. Must be either: - A valid assistant UUID, or - One of the registered graphs: ...` (sdk
  // UnprocessableEntityError). Omega answers 422 with one fixed reason that echoes no id and lists no graph.
  it("WIRE-UNKNOWN-ASSISTANT-422: each run-start route answers 422 with the fixed reason", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    const thread = (await call("POST", "/threads", {})).json.thread_id as string;
    for (const route of RUN_STARTS(thread)) {
      const answer = await call("POST", route, { assistant_id: "no-such", input: { name: "Ada" } });
      expect(answer, route).toMatchObject({ status: 422, json: { detail: INVALID_ASSISTANT } });
      expect(answer.text, route).not.toContain("no-such");
      expect(answer.text, route).not.toContain("greet");
    }
  });

  // Reference: runs.create_batch([{plain}, {no-such}]) answers the same 422; nothing starts.
  it("WIRE-UNKNOWN-ASSISTANT-BATCH-422: a batch naming an unknown assistant is 422 and starts nothing", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    expect(await call("POST", "/runs/batch", [{ assistant_id: "greet", input: { name: "Ada" }, on_completion: "keep" }, { assistant_id: "no-such" }]))
      .toMatchObject({ status: 422, json: { detail: INVALID_ASSISTANT } });
    expect((await call("POST", "/threads/search", {})).json).toEqual([]);
  });

  // Reference: a well-formed unknown UUID answers 404 `Thread or assistant not found.` on a run start: the shape decides, so it stays 404.
  it("WIRE-UNKNOWN-ASSISTANT-UUID-404: a well-formed unknown UUID stays 404 on every run start", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    const thread = (await call("POST", "/threads", {})).json.thread_id as string;
    for (const route of RUN_STARTS(thread)) {
      expect(await call("POST", route, { assistant_id: "6f1c1a9e-3b7d-4c2a-9e8f-0a1b2c3d4e5f", input: { name: "Ada" } }), route)
        .toMatchObject({ status: 404, json: { detail: "Assistant not found" } });
    }
  });

  it("WIRE-UNKNOWN-ASSISTANT-HIDDEN-EQUALS-MISSING (b): an entry the policy hides answers exactly what a missing one answers", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: `
      export const auth = {
        authenticate: ({ headers }) => headers['x-api-key'] === 'k' ? { kind: 'user', id: 'u' } : undefined,
        auth: { '*': request => {
          const parts = request.pathname.split('/');
          if (parts[3] === 'entries' && parts[4] === 'greet') return { allow: false, status: 404, reason: 'PRIVATE hidden entry' };
          return { allow: true };
        } }
      };
    ` });
    const headers = { "x-api-key": "k" };
    for (const route of ["/runs", "/runs/wait", "/runs/stream"]) {
      const hidden = await call("POST", route, { assistant_id: "greet", input: { name: "Ada" } }, headers);
      const missing = await call("POST", route, { assistant_id: "no-such", input: { name: "Ada" } }, headers);
      expect({ status: hidden.status, text: hidden.text }, route).toEqual({ status: missing.status, text: missing.text });
      expect(hidden, route).toMatchObject({ status: 422, json: { detail: INVALID_ASSISTANT } });
      expect(hidden.text).not.toContain("PRIVATE");
    }
  });
});

describe("threads.search select and sort_by thread_id", () => {
  async function threeThreads() {
    const served = await serve();
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) ids.push((await served.call("POST", "/threads", { metadata: { probe: "p1" } })).json.thread_id as string);
    return { ...served, ids };
  }

  // Reference: each thread is projected onto exactly the selected fields (thread_id only when selected); select [] answers full objects.
  it("WIRE-THREAD-SEARCH-SELECT: select projects each thread onto the selected fields, after the status post-filter", { timeout: 60_000 }, async () => {
    const { call, ids } = await threeThreads();
    const selected = await call("POST", "/threads/search", { metadata: { probe: "p1" }, select: ["thread_id", "status"] });
    expect(selected.status, selected.text).toBe(200);
    expect(selected.json).toHaveLength(3);
    for (const thread of selected.json) expect(Object.keys(thread).sort()).toEqual(["status", "thread_id"]);
    expect(selected.json.map((thread: { thread_id: string }) => thread.thread_id).sort()).toEqual([...ids].sort());
    const statusOnly = await call("POST", "/threads/search", { metadata: { probe: "p1" }, select: ["status"] });
    expect(statusOnly.json).toEqual([{ status: "idle" }, { status: "idle" }, { status: "idle" }]);
    const full = await call("POST", "/threads/search", { metadata: { probe: "p1" }, select: [] });
    expect(Object.keys(full.json[0]).sort()).toEqual(["created_at", "metadata", "status", "thread_id", "updated_at"]);
    // `interrupted` is filtered by the mount itself (it spans several Studio statuses): the projection comes after it.
    expect(await call("POST", "/threads/search", { metadata: { probe: "p1" }, status: "interrupted", select: ["thread_id"] })).toMatchObject({ status: 200, json: [] });
    expect((await call("POST", "/threads/search", { metadata: { probe: "p1" }, status: "idle", select: ["thread_id"] })).json).toHaveLength(3);
  });

  it("WIRE-THREAD-SEARCH-SELECT-REFUSALS: an unknown, non-array, non-string, prototype or unsupported field is 422 with the fixed detail", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    for (const select of [["nope"], "status", [1], ["__proto__"], ["constructor"], ["context"]]) {
      expect(await call("POST", "/threads/search", { select }), JSON.stringify(select)).toMatchObject({ status: 422, json: { detail: "select has an unsupported value" } });
    }
    // The values filter keeps its refusal.
    expect((await call("POST", "/threads/search", { values: { a: 1 } })).status).toBe(422);
  });

  // Reference: sort_by thread_id sorts by id; with no sort_order the order is descending.
  it("WIRE-THREAD-SEARCH-SORT-THREAD-ID: threads come back in id order, desc by default", { timeout: 60_000 }, async () => {
    const { call, ids } = await threeThreads();
    const ascending = [...ids].sort(), descending = [...ascending].reverse();
    const order = async (extra: Record<string, unknown>) => {
      const answer = await call("POST", "/threads/search", { metadata: { probe: "p1" }, sort_by: "thread_id", ...extra });
      expect(answer.status, answer.text).toBe(200);
      return answer.json.map((thread: { thread_id: string }) => thread.thread_id);
    };
    expect(await order({})).toEqual(descending);
    expect(await order({ sort_order: "asc" })).toEqual(ascending);
    expect(await order({ sort_order: "desc" })).toEqual(descending);
  });
});

describe("threads.search sort_by status and select values", () => {
  const MARK = { probe: "st1" };
  // idle (no run), idle (after a greet run), interrupted (a greet run, then update_state: a new paused run, Studio `paused`), idle (no run).
  async function mixedThreads() {
    const served = await serve();
    const { call } = served;
    const make = async () => (await call("POST", "/threads", { metadata: MARK })).json.thread_id as string;
    const ids = { idleA: await make(), paused: await make(), ran: await make(), idleB: await make() };
    expect((await call("POST", `/threads/${ids.paused}/runs/wait`, { assistant_id: "greet", input: { name: "Ada" } })).status).toBe(200);
    expect((await call("POST", `/threads/${ids.paused}/state`, { values: { note: "edited" } })).status).toBe(200);
    expect((await call("POST", `/threads/${ids.ran}/runs/wait`, { assistant_id: "greet", input: { name: "Bob" } })).status).toBe(200);
    const status = async (id: string) => (await call("GET", `/threads/${id}`)).json.status as string;
    expect(await status(ids.idleA)).toBe("idle");
    expect(await status(ids.paused)).toBe("interrupted");
    expect(await status(ids.ran)).toBe("idle");
    expect(await status(ids.idleB)).toBe("idle");
    const all = (await call("POST", "/threads/search", { metadata: MARK })).json as Array<{ thread_id: string; status: string; created_at: string }>;
    expect(all).toHaveLength(4);
    return { ...served, ids, all };
  }
  // Reference (langgraph-api 0.18.4): the order is the status string's; no sort_order is descending (interrupted before idle); equal statuses
  // keep creation order in either direction.
  const expectedOrder = (all: Array<{ thread_id: string; status: string; created_at: string }>, order: "asc" | "desc") => {
    const creation = [...all].sort((a, b) => a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.thread_id < b.thread_id ? -1 : 1);
    return [...creation].sort((a, b) => a.status === b.status ? 0 : (a.status < b.status ? -1 : 1) * (order === "asc" ? 1 : -1)).map(thread => thread.thread_id);
  };

  it("WIRE-THREAD-SEARCH-SORT-STATUS: threads come back in LangGraph status order, desc by default, ties in creation order", { timeout: 120_000 }, async () => {
    const { call, all } = await mixedThreads();
    const order = async (extra: Record<string, unknown>) => {
      const answer = await call("POST", "/threads/search", { metadata: MARK, sort_by: "status", ...extra });
      expect(answer.status, answer.text).toBe(200);
      return answer.json.map((thread: { thread_id: string }) => thread.thread_id);
    };
    const asc = expectedOrder(all, "asc"), desc = expectedOrder(all, "desc");
    expect(new Set(all.map(thread => thread.status)).size).toBe(2);
    expect(await order({})).toEqual(desc);
    expect(await order({ sort_order: "desc" })).toEqual(desc);
    expect(await order({ sort_order: "asc" })).toEqual(asc);
    expect(await order({})).not.toEqual(asc);
  });

  it("WIRE-THREAD-SEARCH-SORT-STATUS-PAGED: offset and limit page the sorted list, and a status filter and select apply after the sort", { timeout: 120_000 }, async () => {
    const { call, all, ids } = await mixedThreads();
    const asc = expectedOrder(all, "asc"), desc = expectedOrder(all, "desc");
    const page = async (extra: Record<string, unknown>) => {
      const answer = await call("POST", "/threads/search", { metadata: MARK, sort_by: "status", ...extra });
      expect(answer.status, answer.text).toBe(200);
      return answer.json;
    };
    const idsOf = (threads: Array<{ thread_id: string }>) => threads.map(thread => thread.thread_id);
    expect(idsOf(await page({ sort_order: "asc", limit: 2 }))).toEqual(asc.slice(0, 2));
    expect(idsOf(await page({ sort_order: "asc", limit: 2, offset: 1 }))).toEqual(asc.slice(1, 3));
    expect(idsOf(await page({ sort_order: "desc", limit: 2, offset: 2 }))).toEqual(desc.slice(2, 4));
    expect(idsOf(await page({ sort_order: "desc", limit: 1 }))).toEqual([ids.paused]);
    expect(idsOf(await page({ sort_order: "asc", limit: 10, offset: 4 }))).toEqual([]);
    // The status filter keeps its own meaning (and its own order) under the sort; select projects the final page.
    const idle = await page({ status: "idle", sort_order: "desc", limit: 2, offset: 1, select: ["thread_id", "status"] });
    expect(idle).toEqual(desc.filter(id => id !== ids.paused).slice(1, 3).map(thread_id => ({ thread_id, status: "idle" })));
    const interrupted = await page({ status: "interrupted", select: ["status"] });
    expect(interrupted).toEqual([{ status: "interrupted" }]);
  });

  // Reference: select values answers each thread's state values; a thread with no checkpoint answers null (GET state answers {}).
  it("WIRE-THREAD-SEARCH-SELECT-VALUES: select values gives each thread the values GET state gives, and null for a thread with no state", { timeout: 120_000 }, async () => {
    const { call, ids } = await mixedThreads();
    const answer = await call("POST", "/threads/search", { metadata: MARK, select: ["thread_id", "values"] });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json).toHaveLength(4);
    for (const thread of answer.json) {
      expect(Object.keys(thread).sort()).toEqual(["thread_id", "values"]);
      const state = await call("GET", `/threads/${thread.thread_id}/state`);
      expect(state.status).toBe(200);
      const hasRun = thread.thread_id === ids.paused || thread.thread_id === ids.ran;
      expect(thread.values, thread.thread_id).toEqual(hasRun ? state.json.values : null);
      if (hasRun) expect(Object.keys(thread.values).length).toBeGreaterThan(0);
    }
    // With values alone, and combined with the sort and a page.
    const only = await call("POST", "/threads/search", { metadata: MARK, select: ["values"], sort_by: "status", sort_order: "desc", limit: 1 });
    expect(only.json).toEqual([{ values: (await call("GET", `/threads/${ids.paused}/state`)).json.values }]);
  });

  // A policy that lets the caller list threads but refuses (or delays and counts) the Studio state read of listed threads.
  const STATE_POLICY = `
    const stateOf = request => { const parts = request.pathname.split('/'); return parts[3] === 'threads' && parts[5] === 'state' && request.method === 'GET' ? parts[4] : undefined; };
    export const auth = {
      authenticate: ({ headers }) => headers['x-api-key'] === 'k' ? { kind: 'user', id: 'u' } : undefined,
      auth: { '*': async request => {
        const id = stateOf(request);
        if (id === undefined) return { allow: true };
        const probe = globalThis.__stateProbe ??= { live: 0, peak: 0, reads: 0, refuse: undefined };
        probe.live += 1; probe.reads += 1; probe.peak = Math.max(probe.peak, probe.live);
        await new Promise(resolve => setTimeout(resolve, 60));
        probe.live -= 1;
        return id === probe.refuse ? { allow: false, status: 404, reason: 'PRIVATE state refusal' } : { allow: true };
      } }
    };
  `;
  const probe = () => ((globalThis as any).__stateProbe ??= { live: 0, peak: 0, reads: 0, refuse: undefined }) as { live: number; peak: number; reads: number; refuse: string | undefined };
  const KEY = { "x-api-key": "k" };

  it("WIRE-THREAD-SEARCH-SELECT-VALUES-STATE-REFUSED: a thread whose state read the policy refuses has values null and leaks nothing, the others carry their state values", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: STATE_POLICY });
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const id = (await call("POST", "/threads", { metadata: { probe: "refused" } }, KEY)).json.thread_id as string;
      expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: `n${index}` } }, KEY)).status).toBe(200);
      ids.push(id);
    }
    const state = async (id: string) => (await call("GET", `/threads/${id}/state`, undefined, KEY)).json.values;
    const want = await Promise.all(ids.map(state));
    probe().refuse = ids[1];
    const answer = await call("POST", "/threads/search", { metadata: { probe: "refused" }, select: ["thread_id", "values"] }, KEY);
    probe().refuse = undefined;
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json).toHaveLength(3);
    for (const thread of answer.json) {
      expect(Object.keys(thread).sort()).toEqual(["thread_id", "values"]);
      const index = ids.indexOf(thread.thread_id);
      expect(thread.values, thread.thread_id).toEqual(index === 1 ? null : want[index]);
    }
    expect(Object.keys(want[0]).length).toBeGreaterThan(0);
    expect(answer.text).not.toContain("PRIVATE");
    expect(answer.text).not.toContain("refusal");
    expect(answer.text).not.toContain("detail");
  });

  it("WIRE-THREAD-SEARCH-SELECT-VALUES-BOUNDED: a page of more than 8 threads reads at most 8 states at once, and every values entry still equals GET state", { timeout: 180_000 }, async () => {
    const { call } = await serve({ auth: STATE_POLICY });
    const ids: string[] = [];
    for (let index = 0; index < 12; index += 1) ids.push((await call("POST", "/threads", { metadata: { probe: "bounded" } }, KEY)).json.thread_id as string);
    for (const id of ids.slice(0, 4)) expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: "Ada" } }, KEY)).status).toBe(200);
    Object.assign(probe(), { live: 0, peak: 0, reads: 0, refuse: undefined });
    const answer = await call("POST", "/threads/search", { metadata: { probe: "bounded" }, limit: 20, select: ["thread_id", "values"] }, KEY);
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json).toHaveLength(12);
    const { peak, reads } = probe();
    expect(reads).toBe(12);
    expect(peak).toBeLessThanOrEqual(8);
    for (const thread of answer.json) {
      const state = await call("GET", `/threads/${thread.thread_id}/state`, undefined, KEY);
      expect(thread.values, thread.thread_id).toEqual(ids.slice(0, 4).includes(thread.thread_id) ? state.json.values : null);
    }
  });

  it("WIRE-THREAD-SEARCH-SELECT-VALUES-READ-THROWS-ISOLATED: a state read that fails at the transport gives null for that thread only, and the search still answers 200", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const id = (await call("POST", "/threads", { metadata: { probe: "throws" } })).json.thread_id as string;
      expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: `n${index}` } })).status).toBe(200);
      ids.push(id);
    }
    const want = await Promise.all(ids.map(async id => (await call("GET", `/threads/${id}/state`)).json.values));
    const realFetch = globalThis.fetch;
    // The mount's own Studio read for one thread fails as a network error would (fetch rejects); every other request passes through.
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(`/studio/v1/threads/${ids[1]}/state`)) throw new TypeError("fetch failed");
      return realFetch(input, init);
    }) as typeof fetch;
    let answer: Awaited<ReturnType<typeof call>>;
    try { answer = await call("POST", "/threads/search", { metadata: { probe: "throws" }, select: ["thread_id", "values"] }); } finally { globalThis.fetch = realFetch; }
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json).toHaveLength(3);
    for (const thread of answer.json) {
      expect(Object.keys(thread).sort()).toEqual(["thread_id", "values"]);
      const index = ids.indexOf(thread.thread_id);
      expect(thread.values, thread.thread_id).toEqual(index === 1 ? null : want[index]);
    }
    expect(Object.keys(want[0]).length).toBeGreaterThan(0);
    expect(answer.text).not.toContain("fetch failed");
  });

  // Reference (langgraph-api 0.18.4): `interrupts` is {task id: [{value, id}]} for the tasks that wait, {} for a thread with none; `config` is
  // {configurable: {}} here. Omega's own graphs have no native tasks, so every Omega thread (the paused one too) answers {}.
  it("WIRE-THREAD-SEARCH-SELECT-INTERRUPTS: interrupts is selectable and answers {} for every Omega thread, the paused one included", { timeout: 120_000 }, async () => {
    const { call, all } = await mixedThreads();
    const answer = await call("POST", "/threads/search", { metadata: MARK, select: ["thread_id", "interrupts"] });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json).toHaveLength(4);
    for (const thread of answer.json) {
      expect(Object.keys(thread).sort()).toEqual(["interrupts", "thread_id"]);
      expect(thread.interrupts, thread.thread_id).toEqual({});
    }
    expect(answer.json.map((thread: { thread_id: string }) => thread.thread_id).sort()).toEqual(all.map(thread => thread.thread_id).sort());
    expect(all.some(thread => thread.status === "interrupted")).toBe(true);
  });

  it("WIRE-THREAD-SEARCH-SELECT-CONFIG: config is selectable and is {configurable: {}} on every thread", { timeout: 120_000 }, async () => {
    const { call } = await mixedThreads();
    const only = await call("POST", "/threads/search", { metadata: MARK, select: ["config"] });
    expect(only.status, only.text).toBe(200);
    expect(only.json).toEqual(Array.from({ length: 4 }, () => ({ config: { configurable: {} } })));
    const some = await call("POST", "/threads/search", { metadata: MARK, select: ["thread_id", "status", "config"] });
    expect(some.status, some.text).toBe(200);
    expect(some.json).toHaveLength(4);
    for (const thread of some.json) expect(Object.keys(thread).sort()).toEqual(["config", "status", "thread_id"]);
  });

  it("WIRE-THREAD-SEARCH-SELECT-CONFIG-NO-READ: selecting config reads no thread state", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: STATE_POLICY });
    for (let index = 0; index < 3; index += 1) {
      const id = (await call("POST", "/threads", { metadata: { probe: "cfgread" } }, KEY)).json.thread_id as string;
      expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: `n${index}` } }, KEY)).status).toBe(200);
    }
    Object.assign(probe(), { live: 0, peak: 0, reads: 0, refuse: undefined });
    const answer = await call("POST", "/threads/search", { metadata: { probe: "cfgread" }, select: ["thread_id", "config"] }, KEY);
    const { reads } = probe();
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json).toHaveLength(3);
    expect(reads).toBe(0);
  });

  it("WIRE-THREAD-SEARCH-SELECT-INTERRUPTS-STATE-REFUSED: a refused state read answers exactly what a thread with no state answers, and leaks nothing", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: STATE_POLICY });
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const id = (await call("POST", "/threads", { metadata: { probe: "intrefused" } }, KEY)).json.thread_id as string;
      expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: `n${index}` } }, KEY)).status).toBe(200);
      ids.push(id);
    }
    const bare = (await call("POST", "/threads", { metadata: { probe: "intrefused" } }, KEY)).json.thread_id as string;
    probe().refuse = ids[1];
    const answer = await call("POST", "/threads/search", { metadata: { probe: "intrefused" }, select: ["thread_id", "values", "interrupts"] }, KEY);
    probe().refuse = undefined;
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json).toHaveLength(4);
    const item = (id: string) => { const { thread_id: _, ...rest } = answer.json.find((thread: { thread_id: string }) => thread.thread_id === id); return rest; };
    expect(item(bare)).toEqual({ values: null, interrupts: {} });
    expect(item(ids[1]!)).toEqual(item(bare));
    expect(item(ids[0]!).values).not.toBeNull();
    expect(item(ids[0]!).interrupts).toEqual({});
    expect(answer.text).not.toContain("PRIVATE");
    expect(answer.text).not.toContain("refusal");
    expect(answer.text).not.toContain("detail");
  });

  it("WIRE-THREAD-SEARCH-SELECT-VALUES-INTERRUPTS-ONE-READ: values and interrupts together cost one state read per thread, at most 8 at once, and values equal GET state", { timeout: 180_000 }, async () => {
    const { call } = await serve({ auth: STATE_POLICY });
    const ids: string[] = [];
    for (let index = 0; index < 12; index += 1) ids.push((await call("POST", "/threads", { metadata: { probe: "onread" } }, KEY)).json.thread_id as string);
    for (const id of ids.slice(0, 4)) expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: "Ada" } }, KEY)).status).toBe(200);
    Object.assign(probe(), { live: 0, peak: 0, reads: 0, refuse: undefined });
    const answer = await call("POST", "/threads/search", { metadata: { probe: "onread" }, limit: 20, select: ["thread_id", "values", "interrupts"] }, KEY);
    const { peak, reads } = probe();
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json).toHaveLength(12);
    expect(reads).toBe(12);
    expect(peak).toBeLessThanOrEqual(8);
    for (const thread of answer.json) {
      const state = await call("GET", `/threads/${thread.thread_id}/state`, undefined, KEY);
      expect(thread.values, thread.thread_id).toEqual(ids.slice(0, 4).includes(thread.thread_id) ? state.json.values : null);
      expect(thread.interrupts).toEqual({});
    }
  });

  it("WIRE-THREAD-SEARCH-SELECT-INTERRUPTS-READ-THROWS-ISOLATED: a state read that fails at the transport answers {} for that thread only, and the search still answers 200", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const id = (await call("POST", "/threads", { metadata: { probe: "intthrows" } })).json.thread_id as string;
      expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: `n${index}` } })).status).toBe(200);
      ids.push(id);
    }
    const want = await Promise.all(ids.map(async id => (await call("GET", `/threads/${id}/state`)).json.values));
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(`/studio/v1/threads/${ids[1]}/state`)) throw new TypeError("fetch failed");
      return realFetch(input, init);
    }) as typeof fetch;
    let answer: Awaited<ReturnType<typeof call>>;
    try { answer = await call("POST", "/threads/search", { metadata: { probe: "intthrows" }, select: ["thread_id", "values", "interrupts"] }); } finally { globalThis.fetch = realFetch; }
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json).toHaveLength(3);
    for (const thread of answer.json) {
      expect(Object.keys(thread).sort()).toEqual(["interrupts", "thread_id", "values"]);
      const index = ids.indexOf(thread.thread_id);
      expect(thread.values, thread.thread_id).toEqual(index === 1 ? null : want[index]);
      expect(thread.interrupts, thread.thread_id).toEqual({});
    }
    expect(answer.text).not.toContain("fetch failed");
  });

  // `extract` reads values Studio computes from the list scope; each thread's `extracted` passes the same per-thread state-read decision `values` does.
  it("WIRE-THREAD-SEARCH-EXTRACT-PER-THREAD-REFUSED: a refused state read leaks nothing through extract; it answers what a thread with no state answers", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: STATE_POLICY });
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const id = (await call("POST", "/threads", { metadata: { probe: "exrefused" } }, KEY)).json.thread_id as string;
      expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: `secret-name-${index}` } }, KEY)).status).toBe(200);
      ids.push(id);
    }
    const bare = (await call("POST", "/threads", { metadata: { probe: "exrefused" } }, KEY)).json.thread_id as string;
    const extract = { who: "values.input.name", node: "values.steps[0].nodeId" };
    for (const select of [undefined, ["thread_id"], ["thread_id", "values"]]) {
      Object.assign(probe(), { live: 0, peak: 0, reads: 0, refuse: ids[1] });
      const answer = await call("POST", "/threads/search", { metadata: { probe: "exrefused" }, extract, ...(select === undefined ? {} : { select }) }, KEY);
      const { reads } = probe();
      probe().refuse = undefined;
      // One state read per listed thread serves the extract gate and `values` together.
      expect(reads, JSON.stringify(select)).toBe(4);
      expect(answer.status, answer.text).toBe(200);
      expect(answer.json).toHaveLength(4);
      const extracted = (id: string) => answer.json.find((thread: { thread_id: string }) => thread.thread_id === id).extracted;
      expect(extracted(bare), JSON.stringify(select)).toEqual({ who: null, node: null });
      expect(extracted(ids[1]!), JSON.stringify(select)).toEqual(extracted(bare));
      expect(answer.text, JSON.stringify(select)).not.toContain("secret-name-1");
      expect(answer.text).not.toContain("PRIVATE");
      expect(answer.text).not.toContain("refusal");
      // Guard: an allowed thread's extract is unchanged.
      expect(extracted(ids[0]!), JSON.stringify(select)).toEqual({ who: "secret-name-0", node: "input" });
      expect(extracted(ids[2]!), JSON.stringify(select)).toEqual({ who: "secret-name-2", node: "input" });
    }
  });

  it("WIRE-THREAD-SEARCH-EXTRACT-PER-THREAD-READ-THROWS: a state read that fails at the transport gives that thread the no-state extract only", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    const ids: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const id = (await call("POST", "/threads", { metadata: { probe: "exthrows" } })).json.thread_id as string;
      expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: `secret-name-${index}` } })).status).toBe(200);
      ids.push(id);
    }
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(`/studio/v1/threads/${ids[1]}/state`)) throw new TypeError("fetch failed");
      return realFetch(input, init);
    }) as typeof fetch;
    let answer: Awaited<ReturnType<typeof call>>;
    try { answer = await call("POST", "/threads/search", { metadata: { probe: "exthrows" }, extract: { who: "values.input.name" } }); } finally { globalThis.fetch = realFetch; }
    expect(answer.status, answer.text).toBe(200);
    const extracted = (id: string) => answer.json.find((thread: { thread_id: string }) => thread.thread_id === id).extracted;
    expect(extracted(ids[0]!)).toEqual({ who: "secret-name-0" });
    expect(extracted(ids[1]!)).toEqual({ who: null });
    expect(answer.text).not.toContain("secret-name-1");
  });

  // Guards: what stays refused.
  it("WIRE-THREAD-SEARCH-SELECT-CONTEXT-STILL-422: context stays refused with the fixed reason, alone or beside supported fields", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    for (const select of [["context"], ["thread_id", "context"], ["interrupts", "context"], ["config", "context"]]) {
      expect(await call("POST", "/threads/search", { select }), JSON.stringify(select)).toMatchObject({ status: 422, json: { detail: "select has an unsupported value" } });
    }
  });

  // WIRE-THREAD-CREATE-SUPERSTEPS-STILL-422 is retired (listed under GONE): threads.create(supersteps=...) creates the thread and answers
  // as langgraph-api 0.18.4 does; the tests below hold the new expectations. The seeded-state arm (200, values, runs.list []) is the
  // conformance row `threads.create[supersteps]` on a real Python bridge graph: the serve fixture has only workflow entries.
  const SUPERSTEPS = [{ updates: [{ values: { a: 1 }, as_node: "greeter" }] }];
  const CREATED_NOT_UPDATED = (id: string) => ({ detail: `Thread ${id} was created, but there were problems updating the state.` });
  const studioThread = async (server: { url: string }, id: string) =>
    (await fetch(`${server.url}/studio/v1/threads/${id}`, { headers: { authorization: `Bearer ${TOKEN}` } })).json() as Promise<any>;

  // Reference arm (a): no graph is 201 with a detail naming the thread; the thread exists, values null, no run.
  it("WIRE-THREAD-CREATE-SUPERSTEPS-NO-GRAPH-201-DETAIL: no graph answers 201 with the detail and the thread exists", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const id = "11111111-1111-4111-8111-111111111111";
    expect(await call("POST", "/threads", { thread_id: id, supersteps: SUPERSTEPS })).toMatchObject({ status: 201, json: CREATED_NOT_UPDATED(id) });
    expect(await call("GET", `/threads/${id}`)).toMatchObject({ status: 200, json: { thread_id: id } });
    expect((await call("GET", `/threads/${id}/runs`)).json).toEqual([]);
  });

  // Reference arm (d): [{"updates":[]}] is 400 "No updates provided" and the thread was created.
  it("WIRE-THREAD-CREATE-SUPERSTEPS-EMPTY-UPDATES-400-THREAD-CREATED: empty updates answer 400 and the thread exists", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const id = "22222222-2222-4222-8222-222222222222";
    expect(await call("POST", "/threads", { thread_id: id, metadata: { graph_id: "greet" }, supersteps: [{ updates: [] }] })).toMatchObject({ status: 400, json: { detail: "No updates provided" } });
    expect(await call("GET", `/threads/${id}`)).toMatchObject({ status: 200, json: { thread_id: id } });
  });

  // The SDK sends graph_id= as metadata.graph_id; with supersteps it names the thread's entry. A workflow entry cannot take a seed
  // (reference arm b/g failure form): 201 with the detail, the thread exists bound to that entry; an unknown graph leaves it unbound.
  it("WIRE-THREAD-CREATE-METADATA-GRAPH-ID-BINDS-ENTRY: metadata.graph_id and the body graph_id both bind the entry; an unknown graph binds none", { timeout: 90_000 }, async () => {
    const { call, server } = await serve();
    const ids = ["33333333-3333-4333-8333-333333333331", "33333333-3333-4333-8333-333333333332", "33333333-3333-4333-8333-333333333333"];
    expect(await call("POST", "/threads", { thread_id: ids[0], metadata: { graph_id: "greet" }, supersteps: SUPERSTEPS })).toMatchObject({ status: 201, json: CREATED_NOT_UPDATED(ids[0]!) });
    expect(await call("POST", "/threads", { thread_id: ids[1], graph_id: "greet", supersteps: SUPERSTEPS })).toMatchObject({ status: 201, json: CREATED_NOT_UPDATED(ids[1]!) });
    expect(await call("POST", "/threads", { thread_id: ids[2], metadata: { graph_id: "no-such" }, supersteps: SUPERSTEPS })).toMatchObject({ status: 201, json: CREATED_NOT_UPDATED(ids[2]!) });
    expect(await studioThread(server, ids[0]!)).toMatchObject({ entryId: "greet", metadata: { graph_id: "greet" } });
    expect(await studioThread(server, ids[1]!)).toMatchObject({ entryId: "greet" });
    expect((await studioThread(server, ids[2]!)).entryId).toBeNull();
    expect((await call("GET", `/threads/${ids[0]}/runs`)).json).toEqual([]);
  });

  it("WIRE-THREAD-CREATE-SUPERSTEPS-WORKFLOW-GRAPH: a workflow entry's thread keeps its state and has no run after the failed seed", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const id = "44444444-4444-4444-8444-444444444444";
    expect(await call("POST", "/threads", { thread_id: id, metadata: { graph_id: "greet" }, supersteps: SUPERSTEPS })).toMatchObject({ status: 201, json: CREATED_NOT_UPDATED(id) });
    expect((await call("GET", `/threads/${id}/state`)).json).toMatchObject({ values: {}, next: [] });
    expect((await call("GET", `/threads/${id}/runs`)).json).toEqual([]);
    expect((await call("GET", `/threads/${id}`)).json).toMatchObject({ thread_id: id, status: "idle" });
  });

  it("WIRE-THREAD-CREATE-IF-EXISTS-SUPERSTEPS: raise on a taken id is 409; do_nothing answers 201 with the detail and the thread is unchanged", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const id = "55555555-5555-4555-8555-555555555555";
    expect((await call("POST", "/threads", { thread_id: id, metadata: { keep: "me" } })).status).toBe(200);
    expect(await call("POST", "/threads", { thread_id: id, if_exists: "raise", supersteps: SUPERSTEPS })).toMatchObject({ status: 409 });
    expect(await call("POST", "/threads", { thread_id: id, if_exists: "do_nothing", supersteps: SUPERSTEPS })).toMatchObject({ status: 201, json: CREATED_NOT_UPDATED(id) });
    expect((await call("GET", `/threads/${id}`)).json).toMatchObject({ metadata: { keep: "me" } });
  });

  it("WIRE-THREAD-CREATE-SUPERSTEPS-AUTH-STAMP: the created thread carries the owner stamp, another caller gets 404, and a denied create leaves no thread", { timeout: 90_000 }, async () => {
    const { call } = await serve({ auth: `
      const users = { a: 'ua', b: 'ub', d: 'ud' };
      export const auth = {
        authenticate: ({ headers }) => users[headers['x-api-key']] === undefined ? undefined : { kind: 'user', id: users[headers['x-api-key']] },
        auth: { '*': request => {
          if (request.principal.id === 'ud' && request.operationId === 'createThread') return { allow: false, status: 403, reason: 'denied' };
          if (request.operationId === 'createThread') return { allow: true, metadata: { owner: request.principal.id } };
          if (request.resource === 'threads' && request.action !== 'create' || request.operationId === 'getThread') return { allow: true, filter: { owner: request.principal.id } };
          return { allow: true };
        } }
      };
    ` });
    const A = { "x-api-key": "a" }, B = { "x-api-key": "b" }, D = { "x-api-key": "d" };
    const id = "66666666-6666-4666-8666-666666666666";
    expect(await call("POST", "/threads", { thread_id: id, supersteps: SUPERSTEPS }, A)).toMatchObject({ status: 201, json: CREATED_NOT_UPDATED(id) });
    expect(await call("GET", `/threads/${id}`, undefined, A)).toMatchObject({ status: 200, json: { metadata: { owner: "ua" } } });
    expect((await call("GET", `/threads/${id}`, undefined, B)).status).toBe(404);
    const plain = await call("POST", "/threads", { thread_id: "77777777-7777-4777-8777-777777777777" }, D);
    const denied = await call("POST", "/threads", { thread_id: "88888888-8888-4888-8888-888888888888", supersteps: SUPERSTEPS }, D);
    expect({ status: denied.status, json: denied.json }).toEqual({ status: plain.status, json: plain.json });
    expect(plain.status).toBe(403);
    expect((await call("GET", "/threads/88888888-8888-4888-8888-888888888888", undefined, A)).status).toBe(404);
  });

  // Guards: the shapes the reference refuses keep a 422 and leave no thread; the rest of create is unchanged.
  it("WIRE-THREAD-CREATE-SUPERSTEPS-MALFORMED-422: a wrong type, [{}], [[]], an update without as_node, and a command update answer 422 and create no thread", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    const bodies: unknown[] = ["x", [{}], [[]], [{ updates: [{ values: { a: 1 } }] }], [{ updates: [{ values: null, as_node: "greeter", command: { update: { a: 1 } } }] }], [{ updates: [{ values: [1], as_node: "greeter" }] }]];
    for (const [index, supersteps] of bodies.entries()) {
      const id = `99999999-9999-4999-8999-99999999999${index}`;
      expect(await call("POST", "/threads", { thread_id: id, metadata: { graph_id: "greet" }, supersteps }), JSON.stringify(supersteps)).toMatchObject({ status: 422 });
      expect((await call("GET", `/threads/${id}`)).status, JSON.stringify(supersteps)).toBe(404);
    }
  });

  // Studio's seed route caps a seed at 256 supersteps and 128 updates per superstep (the reference has no cap): an oversize create is refused
  // 422 here, before the thread is made, so no thread is left behind under a success status.
  it("WIRE-THREAD-CREATE-SUPERSTEPS-OVER-CAP-422-NO-THREAD: 257 supersteps and 129 updates each answer 422 and create no thread", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    const update = { values: { a: 1 }, as_node: "greeter" };
    const bodies: unknown[] = [Array.from({ length: 257 }, () => ({ updates: [update] })), [{ updates: Array.from({ length: 129 }, () => update) }]];
    const total = async () => ((await call("POST", "/threads/search", {})).json as unknown[]).length;
    const before = await total();
    for (const [index, supersteps] of bodies.entries()) {
      const id = `99999999-9999-4999-8999-9999999999c${index}`;
      expect(await call("POST", "/threads", { thread_id: id, metadata: { graph_id: "greet" }, supersteps }), `body ${String(index)}`).toMatchObject({ status: 422, json: { detail: "supersteps has an unsupported value" } });
      expect((await call("GET", `/threads/${id}`)).status, `body ${String(index)}`).toBe(404);
    }
    expect(await total()).toBe(before);
  });

  // P3 (fi-security, pf3b): a seed body over Studio's request body limit (STUDIO_DEFAULT_MAX_BODY_BYTES, the seed route's own limit) but
  // under the mount's 1 MiB is refused 413 before the thread is created, so no thread is left behind.
  it("WIRE-THREAD-CREATE-SUPERSTEPS-OVER-BODY-LIMIT-413-NO-THREAD: a seed over the Studio body limit answers 413 and creates no thread", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const total = async () => ((await call("POST", "/threads/search", {})).json as unknown[]).length;
    const before = await total();
    const id = "99999999-9999-4999-8999-9999999999d0";
    const supersteps = [{ updates: [{ values: { pad: "x".repeat(STUDIO_DEFAULT_MAX_BODY_BYTES) }, as_node: "greeter" }] }];
    expect((await call("POST", "/threads", { thread_id: id, metadata: { graph_id: "greet" }, supersteps })).status).toBe(413);
    expect((await call("GET", `/threads/${id}`)).status).toBe(404);
    expect(await total()).toBe(before);
    // At the limit the create goes ahead as before (a workflow entry cannot take the seed: 201 detail).
    const fits = "99999999-9999-4999-8999-9999999999d1";
    const small = [{ updates: [{ values: { pad: "x".repeat(STUDIO_DEFAULT_MAX_BODY_BYTES - 200) }, as_node: "greeter" }] }];
    expect(await call("POST", "/threads", { thread_id: fits, metadata: { graph_id: "greet" }, supersteps: small })).toMatchObject({ status: 201, json: CREATED_NOT_UPDATED(fits) });
  });

  it("WIRE-THREAD-CREATE-SUPERSTEPS-EMPTY-PLAIN: [] and null are the plain 200 create", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    for (const supersteps of [[], null]) {
      const answer = await call("POST", "/threads", { supersteps });
      expect(answer).toMatchObject({ status: 200, json: { status: "idle" } });
      expect(answer.json.detail).toBeUndefined();
    }
  });

  it("WIRE-THREAD-CREATE-UNKNOWN-FIELD-STILL-422: an unknown field is 422 and creates no thread", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const before = (await call("POST", "/threads/count", {})).json;
    expect(await call("POST", "/threads", { thread_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", bogus: 1, supersteps: SUPERSTEPS })).toMatchObject({ status: 422 });
    expect((await call("POST", "/threads/count", {})).json).toBe(before);
  });

  it("WIRE-THREAD-CREATE-IF-EXISTS-UNCHANGED: plain raise on a taken id is 409 and plain do_nothing returns the existing thread", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    expect((await call("POST", "/threads", { thread_id: id, metadata: { keep: "me" } })).status).toBe(200);
    expect((await call("POST", "/threads", { thread_id: id, if_exists: "raise" })).status).toBe(409);
    expect(await call("POST", "/threads", { thread_id: id, if_exists: "do_nothing" })).toMatchObject({ status: 200, json: { thread_id: id, metadata: { keep: "me" } } });
  });

  it("WIRE-UPDATE-STATE-NULL-VALUES-AS-NODE-200: update_state with null values and as_node writes a new checkpoint that holds the values it was planned from", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    const id = (await call("POST", "/threads", {})).json.thread_id as string;
    expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: "Ada" } })).status).toBe(200);
    const before = await call("POST", `/threads/${id}/history`, { limit: 50 });
    expect(before.status, before.text).toBe(200);
    const known = (before.json as Array<{ checkpoint: { checkpoint_id: string } }>).map(entry => entry.checkpoint.checkpoint_id);
    const source = (before.json as Array<{ next: string[]; values: unknown }>).find(entry => entry.next.length > 0)!;
    const answer = await call("POST", `/threads/${id}/state`, { values: null, as_node: "greeter" });
    expect(answer.status, answer.text).toBe(200);
    const written = answer.json.checkpoint.checkpoint_id as string;
    expect(typeof written).toBe("string");
    expect(known).not.toContain(written);
    const state = await call("GET", `/threads/${id}/state`);
    expect(state.status, state.text).toBe(200);
    expect(state.json.checkpoint.checkpoint_id).toBe(written);
    expect(state.json.values).toEqual(source.values);
  });

  it("WIRE-UPDATE-STATE-NULL-VALUES-NO-AS-NODE-STILL-422: null values without as_node stays refused", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    const id = (await call("POST", "/threads", {})).json.thread_id as string;
    expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: "Ada" } })).status).toBe(200);
    const heldBefore = (await call("POST", `/threads/${id}/history`, { limit: 50 })).json.length;
    expect(await call("POST", `/threads/${id}/state`, { values: null })).toMatchObject({ status: 422 });
    expect(await call("POST", `/threads/${id}/state`, { values: null, as_node: "" })).toMatchObject({ status: 422 });
    expect((await call("POST", `/threads/${id}/history`, { limit: 50 })).json).toHaveLength(heldBefore);
  });

  it("WIRE-UPDATE-STATE-EMPTY-VALUES-STILL-422: an empty values object stays refused, with or without as_node", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    const id = (await call("POST", "/threads", {})).json.thread_id as string;
    expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: "Ada" } })).status).toBe(200);
    const heldBefore = (await call("POST", `/threads/${id}/history`, { limit: 50 })).json.length;
    expect(await call("POST", `/threads/${id}/state`, { values: {} })).toMatchObject({ status: 422 });
    expect(await call("POST", `/threads/${id}/state`, { values: {}, as_node: "greeter" })).toMatchObject({ status: 422 });
    expect((await call("POST", `/threads/${id}/history`, { limit: 50 })).json).toHaveLength(heldBefore);
  });
});
