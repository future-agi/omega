// The LangGraph-wire mount: crons and the store. Raw HTTP shaped as langgraph_sdk 0.4.14 / @langchain/langgraph-sdk send it,
// against a real startAgentServer (deterministic fixture, real SQLite, real front admission); no scheduler firing and no model.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf } from "./auth/actions.js";
import { isServeCronPath } from "./crons.js";
import { serveMemoryStore } from "./memory-store.js";
import { SERVE_MOUNTS } from "./mounts/index.js";
import type { ServeAuthHandlers } from "./auth/actions.js";
import {
  fromLangGraphCronCreate, fromLangGraphCronSearch, fromLangGraphCronUpdate, fromLangGraphStoreDelete, fromLangGraphStoreGet,
  fromLangGraphStoreNamespaces, fromLangGraphStorePut, fromLangGraphStoreSearch, isLangGraphPath, LANGGRAPH_INFO, LANGGRAPH_ROUTES,
  LangGraphRequestError, matchLangGraphRoute, toLangGraphCron, toLangGraphStoreItem
} from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-s4a-token-00000000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

/** The cron and store operations: LangGraph route → the front operation that authorizes it. */
const S4A_ROUTES: ReadonlyArray<readonly [string, string, string]> = [
  ["POST", "/runs/crons", "createCron"], ["POST", "/threads/{thread_id}/runs/crons", "createThreadCron"],
  ["POST", "/runs/crons/search", "listCrons"], ["POST", "/runs/crons/count", "listCrons"],
  ["PATCH", "/runs/crons/{cron_id}", "updateCron"], ["DELETE", "/runs/crons/{cron_id}", "deleteCron"],
  ["PUT", "/store/items", "putStoreItem"], ["GET", "/store/items", "getStoreItem"], ["DELETE", "/store/items", "deleteStoreItem"],
  ["POST", "/store/items/search", "searchStoreItems"], ["POST", "/store/namespaces", "listStoreNamespaces"]
];

describe("translation tables", () => {
  it("adds exactly the cron and store routes to the allowlist, each delegated to the mount that serves it", () => {
    expect(LANGGRAPH_ROUTES.length).toBe(44 + S4A_ROUTES.length);
    for (const [method, pattern, operationId] of S4A_ROUTES) {
      const found = LANGGRAPH_ROUTES.find(route => route.method === method && route.pattern === pattern);
      expect(found?.operationId, `${method} ${pattern}`).toBe(operationId);
      expect(found?.delegate).toBe(pattern.startsWith("/store") ? "store" : "crons");
      expect(matchLangGraphRoute(method, pattern.replace(/\{[^}]+\}/g, "x"))?.route).toBe(found);
    }
    // Operations in the action table keep their table row; the others are asked by their own mount (resource and action below).
    for (const id of ["createCron", "createThreadCron", "deleteCron"]) expect(serveActionOf(id), id).toBeDefined();
    expect(isLangGraphPath("/store/items")).toBe(true);
    expect(matchLangGraphRoute("GET", "/store/nope")).toBeUndefined();
    expect(matchLangGraphRoute("POST", "/runs/crons/x/y")).toBeUndefined();
    expect(matchLangGraphRoute("GET", "/runs/crons")).toBeUndefined();
    expect(matchLangGraphRoute("POST", "/store/items")).toBeUndefined();
    expect(LANGGRAPH_INFO.flags).toMatchObject({ crons: true, store: true });
  });

  it("creates a Studio cron from LangGraph's body", () => {
    expect(fromLangGraphCronCreate({ assistant_id: "greet", schedule: "0 9 * * *", input: { a: 1 }, metadata: { m: 1 }, timezone: "Europe/Berlin",
      multitask_strategy: "enqueue", durability: "async", webhook: "https://hooks.example/x", on_run_completed: "delete", enabled: true,
      config: {}, context: null, checkpoint_during: false, interrupt_before: [], end_time: null }, false)).toEqual({ assistantId: "greet", body: {
      schedule: "0 9 * * *", input: { a: 1 }, metadata: { m: 1 }, timezone: "Europe/Berlin", multitaskStrategy: "enqueue", durability: "async",
      webhook: "https://hooks.example/x", newThread: true, onRunCompleted: "delete" } });
    expect(fromLangGraphCronCreate({ assistant_id: "greet", schedule: "@daily" }, true).body).toEqual({ schedule: "@daily", input: null });
    for (const bad of [{ schedule: "@daily" }, { assistant_id: "g" }, { assistant_id: "g", schedule: "@daily", end_time: "tomorrow" }, { assistant_id: "g", schedule: "@daily", end_time: 5 },
      { assistant_id: "g", schedule: "@daily", config: { tags: ["a"], recursion_limit: 10 } }, { assistant_id: "g", schedule: "@daily", config: { configurable: "x" } },
      { assistant_id: "g", schedule: "@daily", config: { run_name: 5 } }, { assistant_id: "g", schedule: "@daily", context: [1] }, { assistant_id: "g", schedule: "@daily", enabled: "no" },
      { assistant_id: "g", schedule: "@daily", config: { configurable: { thread_id: "other" } } }, { assistant_id: "g", schedule: "@daily", config: { configurable: JSON.parse('{"__proto__":{"a":1}}') } },
      { assistant_id: "g", schedule: "@daily", on_run_completed: "keep", stray: 1 }, { assistant_id: "g", schedule: "@daily", on_run_completed: "forget" }]) {
      expect(() => fromLangGraphCronCreate(bad, false), JSON.stringify(bad)).toThrow(LangGraphRequestError);
    }
    expect(() => fromLangGraphCronCreate({ assistant_id: "g", schedule: "@daily", on_run_completed: "keep" }, true)).toThrow(LangGraphRequestError);
  });

  it("carries a cron's end_time, enabled, config and context to Studio's cron", () => {
    expect(fromLangGraphCronCreate({ assistant_id: "graph", schedule: "@daily", end_time: "2030-01-01T00:00:00Z", enabled: false,
      config: { configurable: { model: "small" }, tags: [] }, context: { user: "ada" } }, false)).toEqual({ assistantId: "graph", settings: true, body: {
      schedule: "@daily", input: null, endTime: "2030-01-01T00:00:00Z", paused: true, config: { configurable: { model: "small" } }, context: { user: "ada" } } });
    // Defaults a client sends (null, empty, enabled true) carry nothing and need no bridge entry.
    const plain = fromLangGraphCronCreate({ assistant_id: "greet", schedule: "@daily", end_time: null, enabled: true, config: { configurable: {} }, context: {} }, false);
    expect(plain).toEqual({ assistantId: "greet", body: { schedule: "@daily", input: null } });
  });

  it("searches, counts and updates crons", () => {
    expect(fromLangGraphCronSearch({ assistant_id: "greet", thread_id: "t1", enabled: false, limit: 5, offset: 2, sort_by: "next_run_date", sort_order: "desc", select: null }, "search"))
      .toEqual({ assistantId: "greet", body: { threadId: "t1", paused: true, limit: 5, offset: 2, sortBy: "nextRunAt", sortOrder: "desc", select: expect.arrayContaining(["id", "metadata", "updatedAt"]) } });
    expect(fromLangGraphCronSearch(undefined, "search")).toEqual({ body: { select: expect.arrayContaining(["id", "metadata", "updatedAt"]) } });
    expect(fromLangGraphCronSearch({ thread_id: "t1" }, "count")).toEqual({ body: { threadId: "t1" } });
    for (const [bad, mode] of [[{ limit: 0 }, "search"], [{ limit: 101 }, "search"], [{ sort_by: "cron_id" }, "search"], [{ limit: 5 }, "count"], [{ select: ["x"] }, "search"], [{ select: ["payload"] }, "search"]] as const) {
      expect(() => fromLangGraphCronSearch(bad, mode), JSON.stringify(bad)).toThrow(LangGraphRequestError);
    }
    expect(fromLangGraphCronUpdate({ schedule: "@hourly", enabled: false, input: { x: 1 }, metadata: { y: 1 }, end_time: null })).toEqual({ schedule: "@hourly", paused: true, input: { x: 1 }, metadata: { y: 1 } });
    expect(() => fromLangGraphCronUpdate({})).toThrow(LangGraphRequestError);
    expect(fromLangGraphCronUpdate({ end_time: "2030-01-01T00:00:00Z" })).toEqual({ endTime: "2030-01-01T00:00:00Z" });
    expect(fromLangGraphCronUpdate({ schedule: "@hourly", end_time: null })).toEqual({ schedule: "@hourly" });
    expect(fromLangGraphCronUpdate({ enabled: true })).toEqual({ paused: false });
    expect(fromLangGraphCronUpdate({ config: { configurable: { a: 1 } }, context: { b: 2 } })).toEqual({ config: { configurable: { a: 1 } }, context: { b: 2 } });
    expect(() => fromLangGraphCronUpdate({ end_time: "soon" })).toThrow(LangGraphRequestError);
    expect(() => fromLangGraphCronUpdate({ config: { recursion_limit: 3 } })).toThrow(LangGraphRequestError);
    expect(() => fromLangGraphCronUpdate({ context: "x" })).toThrow(LangGraphRequestError);
    expect(() => fromLangGraphCronUpdate({ webhook: "https://x.example", schedule: "@daily" })).toThrow(LangGraphRequestError);
  });

  it("answers a cron's end_time when its view carries one, and answers null when it has none", () => {
    expect(toLangGraphCron({ id: "c5", schedule: "@daily", entry: "greet", threadId: null, paused: false, nextRunAt: null, endTime: "2030-01-01T00:00:00.000Z" })).toMatchObject({ end_time: "2030-01-01T00:00:00.000Z" });
    expect(toLangGraphCron({ id: "c6", schedule: "@daily", entry: "greet", threadId: null, paused: false, nextRunAt: null })).toHaveProperty("end_time", null);
  });

  it("shapes a cron view as a LangGraph cron without inventing fields the view lacks", () => {
    expect(toLangGraphCron({ id: "c1", schedule: "@daily", timezone: "UTC", entry: "greet", threadId: null, paused: true, nextRunAt: null, createdAt: "2026-01-01T00:00:00.000Z", createdBy: "sha256:abc" }))
      .toEqual({ cron_id: "c1", assistant_id: "greet", thread_id: null, schedule: "@daily", timezone: "UTC", end_time: null, created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z", next_run_date: null, enabled: false });
    // on_run_completed is echoed only when the view carries it (a stateless cron that starts each firing on a new thread).
    expect(toLangGraphCron({ id: "c2", schedule: "@daily", entry: "greet", threadId: null, paused: false, nextRunAt: null, onRunCompleted: "delete" })).toMatchObject({ on_run_completed: "delete" });
    expect(toLangGraphCron({ id: "c3", schedule: "@daily", entry: "greet", threadId: "t", paused: false, nextRunAt: null })).not.toHaveProperty("on_run_completed");
    expect(toLangGraphCron({ id: "c4", schedule: "@daily", entry: "greet", threadId: null, paused: false, nextRunAt: null, onRunCompleted: "bogus" })).not.toHaveProperty("on_run_completed");
  });

  it("translates the store's requests", () => {
    expect(fromLangGraphStoreGet(new URLSearchParams("namespace=a.b&key=k&refresh_ttl=true"))).toBe("namespace=%5B%22a%22%2C%22b%22%5D&key=k&refresh_ttl=true");
    expect(() => fromLangGraphStoreGet(new URLSearchParams("key=k"))).toThrow(LangGraphRequestError);
    expect(() => fromLangGraphStoreGet(new URLSearchParams("namespace=a&key=k&other=1"))).toThrow(LangGraphRequestError);
    expect(fromLangGraphStoreDelete({ namespace: ["a", "b"], key: "k" })).toBe("namespace=%5B%22a%22%2C%22b%22%5D&key=k");
    expect(() => fromLangGraphStoreDelete({ namespace: "a.b", key: "k" })).toThrow(LangGraphRequestError);
    expect(fromLangGraphStorePut({ namespace: ["a"], key: "k", value: { v: 1 }, index: ["v"], ttl: 1.5 })).toEqual({ namespace: ["a"], key: "k", value: { v: 1 }, index: ["v"], ttlSeconds: 90 });
    expect(fromLangGraphStorePut({ namespace: ["a"], key: "k", value: {}, index: null, ttl: null })).toEqual({ namespace: ["a"], key: "k", value: {} });
    expect(() => fromLangGraphStorePut({ namespace: ["a"], key: "k", value: [] })).toThrow(LangGraphRequestError);
    expect(() => fromLangGraphStorePut({ namespace: ["a"], key: "k", value: {}, ttl: 0 })).toThrow(LangGraphRequestError);
    expect(fromLangGraphStoreSearch({ namespace_prefix: ["a"], filter: { t: 1 }, query: "q", limit: 3, offset: 1, refresh_ttl: null }))
      .toEqual({ namespace_prefix: ["a"], filter: { t: 1 }, query: "q", limit: 3, offset: 1 });
    expect(fromLangGraphStoreSearch(undefined)).toEqual({ namespace_prefix: [] });
    expect(() => fromLangGraphStoreSearch({ namespace_prefix: ["a"], limit: 101 })).toThrow(LangGraphRequestError);
    expect(fromLangGraphStoreNamespaces({ prefix: ["a"], suffix: ["z"], max_depth: 2, limit: 5, offset: 0 })).toEqual({ prefix: ["a"], suffix: ["z"], max_depth: 2, limit: 5, offset: 0 });
    expect(() => fromLangGraphStoreNamespaces({ max_depth: 9 })).toThrow(LangGraphRequestError);
    expect(toLangGraphStoreItem({ namespace: ["a"], key: "k", value: { v: 1 }, expiresAt: 5, created_at: "x", updated_at: "y" }))
      .toEqual({ namespace: ["a"], key: "k", value: { v: 1 }, created_at: "x", updated_at: "y" });
  });
});

async function serve(options: { users?: boolean } = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-s4a-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }] }));
  const seen: string[] = [];
  const records: Array<{ readonly operationId: string; readonly resource: string; readonly action: string }> = [];
  const auth: ServeAuthHandlers = { "*": request => {
    seen.push(request.operationId);
    records.push({ operationId: request.operationId, resource: request.resource, action: request.action });
    const user = request.principal.kind === "user" ? request.principal.id : "token";
    if (user === "denied" && (request.resource === "store" || ["createCron", "createThreadCron", "listCrons", "updateCron", "deleteCron", "getCron"].includes(request.operationId))) {
      return { allow: false, status: 403, reason: "No." };
    }
    if (request.operationId === "createThread") return { allow: true, metadata: { owner: user } };
    if (["getCron", "updateCron", "deleteCron"].includes(request.operationId)) {
      const context = request.resourceContext;
      return context?.kind === "thread" && context.state === "found" && context.metadata.owner === user ? { allow: true } : { allow: false, status: 404, reason: "Not found." };
    }
    if (request.operationId === "createRun" && user === "denied") return { allow: false, status: 403, reason: "No." };
    return { allow: true };
  } };
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" },
    ...(options.users === true ? {
      auth, authenticate: ({ headers }: { headers: Readonly<Record<string, unknown>> }) => ({
        kind: "user" as const, id: typeof headers["x-user"] === "string" ? headers["x-user"] : "alice", attributes: { storeNamespacePrefix: ["users"] }
      }),
      storePolicy: ({ principal }: { principal: { kind: string; id?: string } }) => ({ namespacePrefix: ["users", principal.id ?? "token"] })
    } : {})
  } as never);
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = { "x-api-key": TOKEN }) => {
    const response = await fetch(server.url + route, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, headers: response.headers, text, json };
  };
  return { server, call, seen, records };
}
const as = (user: string) => ({ authorization: `Bearer ${TOKEN}`, "x-user": user });

describe("crons over HTTP", () => {
  it("creates, searches, counts, updates and deletes a stateless cron as langgraph_sdk sends them", async () => {
    const { call } = await serve();
    // langgraph_sdk crons.create sends every keyword, None as null.
    const created = await call("POST", "/runs/crons", { assistant_id: "greet", schedule: "0 9 1 1 *", input: { name: "Ada" }, metadata: null, config: null, context: null,
      checkpoint_during: null, interrupt_before: null, interrupt_after: null, webhook: null, multitask_strategy: "enqueue", on_run_completed: "delete", end_time: null, enabled: null,
      stream_mode: null, stream_subgraphs: null, stream_resumable: null, durability: null, timezone: "Europe/Berlin" });
    expect(created.status, created.text).toBe(200);
    expect(created.json).toMatchObject({ assistant_id: "greet", thread_id: null, schedule: "0 9 1 1 *", timezone: "Europe/Berlin", enabled: true });
    const id = created.json.cron_id as string;
    expect(typeof id).toBe("string");

    const search = await call("POST", "/runs/crons/search", { assistant_id: "greet", thread_id: null, enabled: null, limit: 10, offset: 0, sort_by: null, sort_order: null, select: null });
    expect(search.status, search.text).toBe(200);
    expect(search.json.map((cron: any) => cron.cron_id)).toEqual([id]);
    expect((await call("POST", "/runs/crons/count", { assistant_id: "greet", thread_id: null })).json).toBe(1);
    expect((await call("POST", "/runs/crons/count", { assistant_id: "other" })).status).toBe(404);
    expect((await call("POST", "/runs/crons/count", {})).json).toBe(1);

    const updated = await call("PATCH", `/runs/crons/${id}`, { schedule: "0 10 1 1 *", enabled: false, input: null, metadata: null, end_time: null });
    expect(updated.status, updated.text).toBe(200);
    expect(updated.json).toMatchObject({ cron_id: id, schedule: "0 10 1 1 *", enabled: false, next_run_date: null });
    expect((await call("POST", "/runs/crons/search", { enabled: false })).json.map((cron: any) => cron.cron_id)).toEqual([id]);
    expect((await call("POST", "/runs/crons/search", { enabled: true })).json).toEqual([]);

    const removed = await call("DELETE", `/runs/crons/${id}`);
    expect(removed.status).toBe(200);
    expect((await call("POST", "/runs/crons/count", {})).json).toBe(0);
    expect((await call("DELETE", `/runs/crons/${id}`)).json).toEqual({ detail: "Not Found" });
  });

  it("creates a cron on a thread", async () => {
    const { call } = await serve();
    const thread = (await call("POST", "/threads", { metadata: {} })).json.thread_id as string;
    const created = await call("POST", `/threads/${thread}/runs/crons`, { assistant_id: "greet", schedule: "@daily", input: { name: "Ada" } });
    expect(created.status, created.text).toBe(200);
    expect(created.json).toMatchObject({ thread_id: thread, assistant_id: "greet", schedule: "@daily" });
    expect((await call("POST", "/runs/crons/search", { thread_id: thread })).json).toHaveLength(1);
    expect((await call("POST", `/threads/nothread/runs/crons`, { assistant_id: "greet", schedule: "@daily", input: null })).status).toBe(404);
  });

  it("creates a paused cron for enabled:false, resumes it with enabled:true, and stops a cron at end_time", async () => {
    const { call } = await serve();
    const paused = await call("POST", "/runs/crons", { assistant_id: "greet", schedule: "0 9 1 1 *", input: null, enabled: false });
    expect(paused.status, paused.text).toBe(200);
    expect(paused.json).toMatchObject({ enabled: false, next_run_date: null });
    const id = paused.json.cron_id as string;
    const resumed = await call("PATCH", `/runs/crons/${id}`, { enabled: true });
    expect(resumed.status, resumed.text).toBe(200);
    expect(resumed.json.enabled).toBe(true);
    expect(typeof resumed.json.next_run_date).toBe("string");
    const ending = await call("POST", "/runs/crons", { assistant_id: "greet", schedule: "0 9 1 1 *", input: null, end_time: "2999-01-01T00:00:00Z" });
    expect(ending.status, ending.text).toBe(200);
    expect(ending.json.end_time).toBe("2999-01-01T00:00:00.000Z");
    expect(typeof ending.json.next_run_date).toBe("string");
    const ended = await call("POST", "/runs/crons", { assistant_id: "greet", schedule: "0 9 1 1 *", input: null, end_time: "2020-01-01T00:00:00Z" });
    expect(ended.status, ended.text).toBe(200);
    expect(ended.json.next_run_date).toBeNull();
    const moved = await call("PATCH", `/runs/crons/${ending.json.cron_id}`, { end_time: "2020-01-01T00:00:00Z" });
    expect(moved.status, moved.text).toBe(200);
    expect(moved.json.next_run_date).toBeNull();
    // null is "unchanged" on a LangGraph update, as for every other field.
    expect((await call("PATCH", `/runs/crons/${ending.json.cron_id}`, { end_time: null, schedule: "0 9 1 1 *" })).json.end_time).toBe("2020-01-01T00:00:00.000Z");
  });

  it("refuses config and context on a cron whose entry is not a Python LangGraph bridge graph, and makes no cron", async () => {
    const { call } = await serve();
    for (const extra of [{ config: { configurable: { a: 1 } } }, { context: { a: 1 } }]) {
      const refused = await call("POST", "/runs/crons", { assistant_id: "greet", schedule: "@daily", input: null, ...extra });
      expect(refused.status, JSON.stringify(extra)).toBe(422);
      expect(refused.json).toEqual({ detail: "Unprocessable Entity" });
    }
    const made = await call("POST", "/runs/crons", { assistant_id: "greet", schedule: "@daily", input: null });
    const patched = await call("PATCH", `/runs/crons/${made.json.cron_id}`, { context: { a: 1 } });
    expect(patched.status, patched.text).toBe(422);
    expect((await call("POST", "/runs/crons/count", {})).json).toBe(1);
  });

  it("refuses what the server lacks with a fixed 422 {detail} and makes no cron", async () => {
    const { call } = await serve();
    for (const extra of [{ end_time: "tomorrow" }, { checkpoint_during: true }, { on_run_completed: "forget" }, { stray: 1 }]) {
      const refused = await call("POST", "/runs/crons", { assistant_id: "greet", schedule: "@daily", input: null, ...extra });
      expect(refused.status, JSON.stringify(extra)).toBe(422);
      expect(refused.json).toEqual({ detail: "stray" in extra ? "Request body must be a JSON object with supported fields only" : "Invalid LangGraph request" });
    }
    expect((await call("POST", "/runs/crons", { assistant_id: "nope", schedule: "@daily", input: null })).status).toBe(404);
    expect((await call("POST", "/runs/crons", { assistant_id: "greet", schedule: "* * * * * *", input: null })).status).toBe(422);
    expect((await call("POST", "/runs/crons/count", {})).json).toBe(0);
  });

  it("refuses a dispatch credential and an unauthenticated request on the cron routes", async () => {
    const { call } = await serve();
    const dispatch = await call("POST", "/runs/crons", { assistant_id: "greet", schedule: "@daily", input: null }, { authorization: "Bearer omega-dispatch.abc" });
    expect([401, 403]).toContain(dispatch.status);
    expect(Object.keys(dispatch.json ?? {})).toEqual(["detail"]);
    const bare = await call("POST", "/runs/crons/count", {}, {});
    expect(bare.status).toBe(401);
    expect(bare.json).toEqual({ detail: "Unauthorized" });
  });

  it("hides another user's cron: a cross-user update or delete is refused and the cron is unchanged", async () => {
    const { call } = await serve({ users: true });
    const thread = (await call("POST", "/threads", { metadata: {} }, as("alice"))).json.thread_id as string;
    const cron = await call("POST", `/threads/${thread}/runs/crons`, { assistant_id: "greet", schedule: "@daily", input: null }, as("alice"));
    expect(cron.status, cron.text).toBe(200);
    const id = cron.json.cron_id as string;
    expect((await call("PATCH", `/runs/crons/${id}`, { schedule: "@hourly" }, as("bob"))).status).toBe(404);
    expect((await call("DELETE", `/runs/crons/${id}`, undefined, as("bob"))).status).toBe(404);
    expect((await call("PATCH", `/runs/crons/${id}`, { schedule: "@hourly" }, as("bob"))).json).toEqual({ detail: "Not Found" });
    expect((await call("POST", "/runs/crons/count", {}, as("alice"))).json).toBe(1);
    expect((await call("POST", "/runs/crons/search", { thread_id: thread }, as("alice"))).json[0]).toMatchObject({ cron_id: id, schedule: "@daily" });
    expect((await call("DELETE", `/runs/crons/${id}`, undefined, as("alice"))).status).toBe(200);
  });
});

describe("store over HTTP", () => {
  it("puts, gets, searches, lists namespaces of and deletes items as langgraph_sdk sends them", async () => {
    const { call } = await serve();
    const put = await call("PUT", "/store/items", { namespace: ["docs", "u1"], key: "a", value: { text: "hello world", n: 1 }, index: null, ttl: null });
    expect(put.status, put.text).toBe(204);
    await call("PUT", "/store/items", { namespace: ["docs", "u1"], key: "b", value: { text: "goodbye", n: 2 } });
    await call("PUT", "/store/items", { namespace: ["docs", "u2"], key: "c", value: { text: "hello again", n: 3 } });

    const got = await call("GET", "/store/items?namespace=docs.u1&key=a");
    expect(got.status, got.text).toBe(200);
    expect(got.json).toMatchObject({ namespace: ["docs", "u1"], key: "a", value: { text: "hello world", n: 1 } });
    expect(Object.keys(got.json).sort()).toEqual(["created_at", "key", "namespace", "updated_at", "value"]);
    // LangGraph answers a missing item as null (the clients return None / null), never a 404.
    const missing = await call("GET", "/store/items?namespace=docs.u1&key=missing");
    expect(missing.status).toBe(200);
    expect(missing.text).toBe("null");

    const search = await call("POST", "/store/items/search", { namespace_prefix: ["docs"], filter: { n: { $gte: 2 } }, query: null, limit: 10, offset: 0, refresh_ttl: null });
    expect(search.status, search.text).toBe(200);
    expect(search.json.items.map((item: any) => item.key)).toEqual(["b", "c"]);
    const text = await call("POST", "/store/items/search", { namespace_prefix: ["docs"], query: "hello", limit: 10, offset: 0 });
    expect(text.json.items.map((item: any) => item.key).sort()).toEqual(["a", "c"]);

    const spaces = await call("POST", "/store/namespaces", { prefix: ["docs"], suffix: null, max_depth: null, limit: 100, offset: 0 });
    expect(spaces.json).toEqual({ namespaces: [["docs", "u1"], ["docs", "u2"]] });
    expect((await call("POST", "/store/namespaces", { prefix: ["docs"], max_depth: 1 })).json).toEqual({ namespaces: [["docs"]] });

    expect((await call("DELETE", "/store/items", { namespace: ["docs", "u1"], key: "a" })).status).toBe(204);
    expect((await call("GET", "/store/items?namespace=docs.u1&key=a")).text).toBe("null");
    // Deleting a key that is not there is a no-op, so a retried cleanup does not raise.
    const again = await call("DELETE", "/store/items", { namespace: ["docs", "u1"], key: "a" });
    expect(again.status).toBe(204);
    expect(again.text).toBe("");
  });

  it("stores a ttl given in minutes and refuses fields the store lacks with 422", async () => {
    const { call } = await serve();
    expect((await call("PUT", "/store/items", { namespace: ["t"], key: "k", value: { v: 1 }, ttl: 2 })).status).toBe(204);
    expect((await call("GET", "/store/items?namespace=t&key=k&refresh_ttl=true")).status).toBe(200);
    for (const bad of [{ namespace: ["t"], key: "k", value: { v: 1 }, extra: 1 }, { namespace: "t", key: "k", value: {} }, { namespace: ["t"], key: "k", value: [] }]) {
      const refused = await call("PUT", "/store/items", bad);
      expect(refused.status, JSON.stringify(bad)).toBe(422);
      expect(refused.json).toEqual({ detail: "extra" in bad ? "Request body must be a JSON object with supported fields only" : "Invalid LangGraph request" });
    }
    expect((await call("GET", "/store/items?key=k")).status).toBe(422);
  });

  it("keeps a caller inside its namespace scope: an item outside it is refused and unchanged", async () => {
    const { call } = await serve({ users: true });
    expect((await call("PUT", "/store/items", { namespace: ["users", "alice"], key: "k", value: { secret: 1 } }, as("alice"))).status).toBe(204);
    const outside = await call("PUT", "/store/items", { namespace: ["users", "bob"], key: "k", value: { stolen: 1 } }, as("alice"));
    expect(outside.status).toBeGreaterThanOrEqual(403);
    expect(outside.status).toBeLessThanOrEqual(404);
    expect(Object.keys(outside.json ?? {})).toEqual(["detail"]);
    // Another caller's key reads exactly as a key that does not exist: same status, same bytes.
    const absent = await call("GET", "/store/items?namespace=users.alice&key=nothing-here", undefined, as("bob"));
    const theirs = await call("GET", "/store/items?namespace=users.alice&key=k", undefined, as("bob"));
    expect([theirs.status, theirs.text]).toEqual([absent.status, absent.text]);
    expect(theirs.text).toBe("null");
    const goneDelete = await call("DELETE", "/store/items", { namespace: ["users", "alice"], key: "nothing-here" }, as("bob"));
    const theirDelete = await call("DELETE", "/store/items", { namespace: ["users", "alice"], key: "k" }, as("bob"));
    expect([theirDelete.status, theirDelete.text]).toEqual([goneDelete.status, goneDelete.text]);
    expect((await call("POST", "/store/items/search", { namespace_prefix: [] }, as("bob"))).json.items).toEqual([]);
    expect((await call("POST", "/store/namespaces", {}, as("bob"))).json).toEqual({ namespaces: [] });
    expect((await call("GET", "/store/items?namespace=users.alice&key=k", undefined, as("alice"))).json.value).toEqual({ secret: 1 });
    expect((await call("GET", "/store/items?namespace=users.bob&key=k", undefined, as("alice"))).text).toBe("null");
  });
});

// ── Authorization parity: a LangGraph route is judged exactly as the Studio route it maps onto ───────────────────

const CRON_BODY = { schedule: "@daily", input: null };
/** The reads of the assistant a cron names, which only the LangGraph route makes (the Studio body names its entry directly). */
const ASSISTANT_READS = new Set(["getPreset", "getEntry"]);
const decisions = (records: ReadonlyArray<{ readonly operationId: string }>) => records.filter(record => !ASSISTANT_READS.has(record.operationId));

describe("delegated routes are authorized as their Studio routes (drift)", () => {
  it("maps every delegated route onto exactly one front mount, the cron or the memory-store mount, with that mount's own operation", () => {
    const stub = serveMemoryStore({} as never);
    for (const route of LANGGRAPH_ROUTES.filter(entry => entry.delegate !== undefined)) {
      const sample = route.studioPath.replace(/\{[^}]+\}/g, "x");
      const request = { method: route.studioMethod, pathname: sample, studioPage: false };
      expect(SERVE_MOUNTS.filter(mount => mount.name !== "langgraph" && mount.name !== "studio" && mount.matches(request)).map(mount => mount.name), route.pattern).toEqual([]);
      if (route.delegate === "crons") expect(isServeCronPath(sample), route.pattern).toBe(true);
      else expect(stub.matches(request), route.pattern).toBe(true);
      expect(isServeCronPath(sample), route.pattern).toBe(route.delegate === "crons");
    }
  });

  it("asks the policy the same {operationId, resource, action} for a LangGraph cron or store call as for the direct Studio call", async () => {
    const wire = await serve({ users: true });
    const direct = await serve({ users: true });
    const thread = async (api: typeof wire) => (await api.call("POST", "/threads", { metadata: {} }, as("alice"))).json.thread_id as string;
    const wireThread = await thread(wire), directThread = await thread(direct);
    const id = async (api: typeof wire, threadId: string, route: string) => (await api.call("POST", route.replace("{t}", threadId), { ...CRON_BODY, assistant_id: "greet", entry: "greet" }, as("alice"))).json;
    void id;
    const wireCron = (await wire.call("POST", `/threads/${wireThread}/runs/crons`, { ...CRON_BODY, assistant_id: "greet" }, as("alice"))).json.cron_id as string;
    const directCron = (await direct.call("POST", `/studio/v1/threads/${directThread}/crons`, { ...CRON_BODY, entry: "greet" }, as("alice"))).json?.id as string;
    expect(typeof directCron).toBe("string");
    const steps: ReadonlyArray<readonly [string, () => Promise<unknown>, () => Promise<unknown>]> = [
      ["create", () => wire.call("POST", "/runs/crons", { ...CRON_BODY, assistant_id: "greet" }, as("alice")), () => direct.call("POST", "/studio/v1/crons", { ...CRON_BODY, entry: "greet" }, as("alice"))],
      ["create on thread", () => wire.call("POST", `/threads/${wireThread}/runs/crons`, { ...CRON_BODY, assistant_id: "greet" }, as("alice")), () => direct.call("POST", `/studio/v1/threads/${directThread}/crons`, { ...CRON_BODY, entry: "greet" }, as("alice"))],
      ["search", () => wire.call("POST", "/runs/crons/search", {}, as("alice")), () => direct.call("POST", "/studio/v1/crons/search", {}, as("alice"))],
      ["count", () => wire.call("POST", "/runs/crons/count", {}, as("alice")), () => direct.call("POST", "/studio/v1/crons/count", {}, as("alice"))],
      ["update", () => wire.call("PATCH", `/runs/crons/${wireCron}`, { schedule: "@hourly" }, as("alice")), () => direct.call("PATCH", `/studio/v1/crons/${directCron}`, { schedule: "@hourly" }, as("alice"))],
      ["delete", () => wire.call("DELETE", `/runs/crons/${wireCron}`, undefined, as("alice")), () => direct.call("DELETE", `/studio/v1/crons/${directCron}`, undefined, as("alice"))],
      ["store put", () => wire.call("PUT", "/store/items", { namespace: ["users", "alice"], key: "k", value: { v: 1 } }, as("alice")), () => direct.call("PUT", "/studio/v1/store/items", { namespace: ["users", "alice"], key: "k", value: { v: 1 } }, as("alice"))],
      ["store get", () => wire.call("GET", "/store/items?namespace=users.alice&key=k", undefined, as("alice")), () => direct.call("GET", `/studio/v1/store/items?namespace=${encodeURIComponent('["users","alice"]')}&key=k`, undefined, as("alice"))],
      ["store search", () => wire.call("POST", "/store/items/search", { namespace_prefix: ["users"] }, as("alice")), () => direct.call("POST", "/studio/v1/store/items/search", { namespace_prefix: ["users"] }, as("alice"))],
      ["store namespaces", () => wire.call("POST", "/store/namespaces", {}, as("alice")), () => direct.call("POST", "/studio/v1/store/namespaces", {}, as("alice"))],
      ["store delete", () => wire.call("DELETE", "/store/items", { namespace: ["users", "alice"], key: "k" }, as("alice")), () => direct.call("DELETE", `/studio/v1/store/items?namespace=${encodeURIComponent('["users","alice"]')}&key=k`, undefined, as("alice"))]
    ];
    for (const [name, viaWire, viaDirect] of steps) {
      wire.records.length = 0; direct.records.length = 0;
      await viaWire(); await viaDirect();
      expect(decisions(wire.records), name).toEqual(decisions(direct.records));
      expect(decisions(wire.records).length, name).toBeGreaterThan(0);
    }
  });
});

describe("a caller the Studio route refuses is refused on the wire too", () => {
  /** Each LangGraph cron route and the direct Studio request it maps onto, for a cron `id` on thread `thread`. */
  const routes = (id: string, thread: string) => [
    ["POST /runs/crons", "POST", "/runs/crons", { ...CRON_BODY, assistant_id: "greet" }, "POST", "/studio/v1/crons", { ...CRON_BODY, entry: "greet" }],
    ["POST /threads/{id}/runs/crons", "POST", `/threads/${thread}/runs/crons`, { ...CRON_BODY, assistant_id: "greet" }, "POST", `/studio/v1/threads/${thread}/crons`, { ...CRON_BODY, entry: "greet" }],
    ["POST /runs/crons/search", "POST", "/runs/crons/search", {}, "POST", "/studio/v1/crons/search", {}],
    ["POST /runs/crons/count", "POST", "/runs/crons/count", {}, "POST", "/studio/v1/crons/count", {}],
    ["PATCH /runs/crons/{id}", "PATCH", `/runs/crons/${id}`, { schedule: "@hourly" }, "PATCH", `/studio/v1/crons/${id}`, { schedule: "@hourly" }],
    ["DELETE /runs/crons/{id}", "DELETE", `/runs/crons/${id}`, undefined, "DELETE", `/studio/v1/crons/${id}`, undefined]
  ] as const;

  for (const caller of ["denied", "bob"]) {
    it(`refuses ${caller} on all six cron routes with the status the direct route gives, and changes nothing`, async () => {
      const wire = await serve({ users: true });
      const direct = await serve({ users: true });
      const make = async (api: typeof wire) => {
        const thread = (await api.call("POST", "/threads", { metadata: {} }, as("alice"))).json.thread_id as string;
        const cron = await api.call("POST", `/threads/${thread}/runs/crons`, { ...CRON_BODY, assistant_id: "greet" }, as("alice"));
        return { thread, id: cron.json.cron_id as string };
      };
      const w = await make(wire), d = await make(direct);
      for (let index = 0; index < 6; index++) {
        const [name, wm, wp, wb] = routes(w.id, w.thread)[index]!;
        const [, , , , dm, dp, db] = routes(d.id, d.thread)[index]!;
        wire.records.length = 0; direct.records.length = 0;
        const viaWire = await wire.call(wm, wp, wb, as(caller));
        const viaDirect = await direct.call(dm, dp, db, as(caller));
        // search and count are scoped lists, not refusals, for a caller who simply owns nothing: they must match the direct answer too.
        // A Studio create answers 201 where LangGraph answers its Cron with 200; every refusal and every other answer is the same status.
        expect(viaWire.status, name).toBe(viaDirect.status === 201 ? 200 : viaDirect.status);
        expect(decisions(wire.records), name).toEqual(decisions(direct.records));
        if (viaWire.status >= 400) expect(viaWire.json, name).toEqual({ detail: viaWire.status === 404 ? "Not Found" : viaWire.status === 403 ? "Forbidden" : expect.any(String) });
      }
      // The owner's cron is still there, unpatched. A denied caller created nothing; bob's creates are allowed by this policy (as on the direct route).
      const list = await wire.call("POST", "/runs/crons/search", {}, as("alice"));
      expect(list.json.find((cron: any) => cron.cron_id === w.id)).toMatchObject({ schedule: "@daily" });
      if (caller === "denied") expect(list.json).toHaveLength(1);
    });
  }

  it("refuses a dispatch credential on all six cron routes and creates or deletes nothing", async () => {
    const { call } = await serve();
    const thread = (await call("POST", "/threads", { metadata: {} })).json.thread_id as string;
    const cron = (await call("POST", "/runs/crons", { ...CRON_BODY, assistant_id: "greet" })).json.cron_id as string;
    const dispatch = { authorization: "Bearer omega-dispatch.abc" };
    for (const [name, method, route, body] of routes(cron, thread).map(row => row.slice(0, 4) as unknown as [string, string, string, unknown])) {
      const refused = await call(method, route, body, dispatch);
      expect([401, 403], name).toContain(refused.status);
      expect(Object.keys(refused.json ?? {}), name).toEqual(["detail"]);
    }
    const list = await call("POST", "/runs/crons/search", {});
    expect(list.json.map((entry: any) => entry.cron_id)).toEqual([cron]);
    expect(list.json[0].schedule).toBe("@daily");
  });

  it("refuses a missing credential on all six cron routes with LangGraph's 401", async () => {
    const { call } = await serve();
    for (const [name, method, route, body] of routes("x", "x").map(row => row.slice(0, 4) as unknown as [string, string, string, unknown])) {
      const refused = await call(method, route, body, {});
      expect(refused.status, name).toBe(401);
      expect(refused.json, name).toEqual({ detail: "Unauthorized" });
    }
  });
});

describe("cron route edges", () => {
  it("ignores a stray or oversize body on the deletes that take none, as before (no 422, no 413)", async () => {
    const { call, server } = await serve();
    const stray = async (method: string, route: string, body: string, headers: Record<string, string> = { "x-api-key": TOKEN, "content-type": "application/json" }) => {
      const response = await fetch(server.url + route, { method, headers, body, signal: AbortSignal.timeout(20_000) });
      return { status: response.status, text: await response.text() };
    };
    const thread = (await call("POST", "/threads", { metadata: {} })).json.thread_id as string;
    const bare = await call("DELETE", `/threads/${thread}`);
    expect(bare.status).toBe(204);
    for (const body of ["not json {", "x".repeat(1024 * 1024 + 10)]) {
      const other = (await call("POST", "/threads", { metadata: {} })).json.thread_id as string;
      const withBody = await stray("DELETE", `/threads/${other}`, body);
      expect([withBody.status, withBody.text]).toEqual([bare.status, bare.text]);
      const cron = (await call("POST", "/runs/crons", { ...CRON_BODY, assistant_id: "greet" })).json.cron_id as string;
      const cronBare = await call("DELETE", `/runs/crons/nope`);
      const cronWith = await stray("DELETE", `/runs/crons/${cron}`, body);
      expect(cronWith.status).toBe(200);
      expect(cronBare.status).toBe(404);
      expect((await call("POST", "/runs/crons/count", {})).json).toBe(0);
    }
    // The store's DELETE does read its body: a bad one is a 422.
    expect((await stray("DELETE", "/store/items", "not json {")).status).toBe(422);
  });

  it("stores the preset a cron names, and refuses a preset id as a search or count assistant", async () => {
    const { call } = await serve();
    const preset = await call("POST", "/assistants", { graph_id: "greet", name: "Fast", assistant_id: "fast", if_exists: "raise" });
    expect(preset.status, preset.text).toBe(200);
    const created = await call("POST", "/runs/crons", { ...CRON_BODY, assistant_id: "fast" });
    expect(created.status, created.text).toBe(200);
    expect(created.json.assistant_id).toBe("greet");
    for (const route of ["/runs/crons/search", "/runs/crons/count"]) {
      const refused = await call("POST", route, { assistant_id: "fast" });
      expect(refused.status, route).toBe(422);
      expect(refused.json).toEqual({ detail: "Unprocessable Entity" });
    }
    expect((await call("POST", "/runs/crons/count", { assistant_id: "greet" })).json).toBe(1);
  });

  it("echoes on_run_completed on a stateless cron and never on a thread cron", async () => {
    const { call } = await serve();
    const stateless = await call("POST", "/runs/crons", { ...CRON_BODY, assistant_id: "greet", on_run_completed: "delete" });
    expect(stateless.status, stateless.text).toBe(200);
    expect(stateless.json.on_run_completed).toBe("delete");
    const thread = (await call("POST", "/threads", { metadata: {} })).json.thread_id as string;
    const onThread = await call("POST", `/threads/${thread}/runs/crons`, { ...CRON_BODY, assistant_id: "greet" });
    expect(onThread.json).not.toHaveProperty("on_run_completed");
  });

  it("treats search and count under PATCH and DELETE as cron ids, hidden as a 404", async () => {
    const { call } = await serve();
    const cron = (await call("POST", "/runs/crons", { ...CRON_BODY, assistant_id: "greet" })).json.cron_id as string;
    for (const tail of ["search", "count"]) {
      expect((await call("PATCH", `/runs/crons/${tail}`, { schedule: "@hourly" })).status, `PATCH ${tail}`).toBe(404);
      expect((await call("DELETE", `/runs/crons/${tail}`)).status, `DELETE ${tail}`).toBe(404);
    }
    expect((await call("POST", "/runs/crons/count", {})).json).toBe(1);
    expect((await call("POST", "/runs/crons/search", {})).json[0].cron_id).toBe(cron);
  });

  it("reports crons and store as served in /info", async () => {
    const { call } = await serve();
    const info = await call("GET", "/info");
    expect(info.status).toBe(200);
    expect(info.json.flags).toMatchObject({ crons: true, store: true });
  });
});

describe("store credentials", () => {
  it("serves a valid x-api-key alone, and refuses a wrong, mismatched, dispatch or missing credential with LangGraph's 401 on all five routes", async () => {
    const { call } = await serve();
    const routes: ReadonlyArray<readonly [string, string, unknown]> = [
      ["PUT", "/store/items", { namespace: ["c"], key: "k", value: { v: 1 } }], ["GET", "/store/items?namespace=c&key=k", undefined],
      ["DELETE", "/store/items", { namespace: ["c"], key: "k" }], ["POST", "/store/items/search", {}], ["POST", "/store/namespaces", {}]
    ];
    for (const [method, route, body] of routes) {
      expect([200, 204], route).toContain((await call(method, route, body, { "x-api-key": TOKEN })).status);
      for (const headers of [{ "x-api-key": "wrong" }, { "x-api-key": TOKEN, authorization: "Bearer other-token" }, { authorization: "Bearer omega-dispatch.abc" }, {}]) {
        const refused = await call(method, route, body, headers);
        expect(refused.status, `${method} ${route} ${JSON.stringify(headers)}`).toBe(401);
        expect(refused.json).toEqual({ detail: "Unauthorized" });
      }
    }
    expect((await call("POST", "/store/items", {})).json).toEqual({ detail: "Not Found" });
    expect((await call("POST", "/store/other", {})).json).toEqual({ detail: "Not Found" });
  });
});
