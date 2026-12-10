import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunCandidatePage, StudioRunCandidateQuery } from "@omega/studio";
import type { StudioRunListItem, StudioRunView } from "@omega/studio-protocol";
import { a2aMount } from "./a2a.js";
import type { ServeMountContext } from "./types.js";
import { serveActionOf, type ServeAuthDecision, type ServeAuthRequest, type ServePrincipal } from "../auth/actions.js";

// Contract references resolve to SPEC-NOTES.json in the tests-only handoff.
// This is a mount-level loopback fixture, NOT a front-server authentication/store integration test.
// S2 injects the S1a query (listStudioRunCandidates) and a cursor key through ServeMountContext; only this adapter
// knows the injection names. Without the composition every active case fails on -32601, not an import.
type CandidateQuery = StudioRunCandidateQuery;
interface ListInjection {
  a2aTaskQuery: (query: CandidateQuery) => Promise<StudioRunCandidatePage>;
  a2aTaskCursorKey: Uint8Array;
}
interface Task {
  id: string;
  contextId: string;
  status: { state: string; timestamp: string };
  artifacts?: Array<{ artifactId: string; parts: Array<{ text?: string; data?: unknown }> }>;
  history?: unknown[];
}
interface ListResult { tasks: Task[]; nextPageToken: string; pageSize: number; totalSize: number }
type Policy = (request: ServeAuthRequest) => ServeAuthDecision | Promise<ServeAuthDecision>;
const HIDDEN = "synthetic-policy-detail-not-for-response";
const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-01T00:00:01.100Z";
const T2 = "2026-01-01T00:00:01.200Z";
const T3 = "2026-01-01T00:00:02.000Z";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
});

function run(id: string, patch: Partial<StudioRunView> = {}): StudioRunView {
  return { id, workflowId: "fixture-workflow", traceId: `trace-${id}`, entryId: "greet", threadId: "context-a",
    status: "running", createdAt: T0, updatedAt: T1, startedAt: T0, endedAt: null,
    output: null, supersteps: 0, steps: [], checkpoints: [], ...patch };
}
function compare(a: { id: string; updatedAt: string }, b: { id: string; updatedAt: string }) {
  return Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections(); server.close(() => resolve());
  }));
  return (server.address() as AddressInfo).port;
}

async function fixture(initial: StudioRunView[] = [], policy: Policy = () => ({ allow: true })) {
  const rows = [...initial];
  const upstreamCalls: string[] = [];
  const queryCalls: CandidateQuery[] = [];
  const policies: ServeAuthRequest[] = [];
  const events: string[] = [];
  const cursorKey = new Uint8Array(32).fill(7); // Synthetic server key; never a bearer credential.
  const state: { queryError: boolean; queryHang?: () => void } = { queryError: false };
  const upstream = createServer((req, res) => {
    req.resume();
    const pathname = new URL(req.url ?? "/", "http://fixture.invalid").pathname;
    upstreamCalls.push(pathname); events.push(`upstream ${pathname}`);
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
    };
    const entry = /^\/studio\/v1\/entries\/(greet|other)$/.exec(pathname);
    if (entry) return send(200, { id: entry[1], label: entry[1], status: "ready", runnable: true,
      kind: "workflow", source: { module: "fixture.ts", export: "workflow" }, loadError: null,
      default: true, fingerprint: null });
    const match = /^\/studio\/v1\/runs\/([^/]+)$/.exec(pathname);
    const value = match && rows.find((row) => row.id === decodeURIComponent(match[1]!));
    if (value) return send(200, value);
    // No public list endpoint: R1 requires the internal query, not GET-all then slice.
    send(404, { error: { code: "not_found", message: HIDDEN } });
  });
  const upstreamPort = await listen(upstream);
  const injection: ListInjection = {
    a2aTaskCursorKey: cursorKey,
    a2aTaskQuery: async (query) => {
      queryCalls.push(query); events.push("query");
      query.signal?.throwIfAborted();
      if (state.queryError) throw new Error(HIDDEN);
      if (state.queryHang) { state.queryHang(); return new Promise<never>(() => {}); }
      // Models the Studio candidate scan: every call reads (and charges to its budget) all of the entry's links,
      // whatever the filters, then honours limit/after when given. One call without them returns every candidate.
      const linked = rows.filter((row) => row.entryId === query.entryId), budget = query.budget ?? { remaining: 10_000 };
      if (linked.length > budget.remaining) throw new Error("Studio candidate capacity exceeded");
      budget.remaining -= linked.length;
      const selected = linked
        .filter((row) => query.contextId === undefined || (row.threadId ?? row.id) === query.contextId)
        .filter((row) => query.statuses === undefined || query.statuses.includes(row.status))
        .filter((row) => query.updatedAtGte === undefined || Date.parse(row.updatedAt) >= Date.parse(query.updatedAtGte))
        .sort(compare).filter((row) => query.after === undefined || compare(row, query.after) > 0);
      const batch = selected.slice(0, query.limit ?? 10_000).map((row): StudioRunListItem => ({
        id: row.id, workflowId: row.workflowId, status: row.status, createdAt: row.createdAt,
        updatedAt: row.updatedAt, lastCheckpointId: row.lastCheckpointId ?? null,
        entryId: row.entryId, threadId: row.threadId
      }));
      return { runs: batch, hasMore: selected.length > batch.length, checked: linked.length };
    }
  };
  const front = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://fixture.invalid").pathname;
    const named = req.headers["x-test-principal"];
    const principal: ServePrincipal = typeof named === "string" ? { kind: "user", id: named } : { kind: "token" };
    const authorizeRequest = async (request: ServeAuthRequest): Promise<403 | 404 | undefined> => {
      policies.push(request); events.push(`authorize ${request.resource}:${request.action}`);
      const decision = await policy(request);
      return decision.allow ? undefined : decision.status;
    };
    const context: ServeMountContext & ListInjection = {
      ...injection, req, res, method: req.method ?? "GET", pathname, studioPage: false,
      cors: {}, principal, tokenAccepted: true, draining: () => false,
      upstream: { host: "127.0.0.1", port: upstreamPort, token: "synthetic-upstream-token" },
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
      authorize: async (method, target) => {
        const operationId = target === "/studio/v1/runs" ? "listRuns"
          : /^\/studio\/v1\/runs\/[^/]+$/.test(target) ? "getRun"
          : /^\/studio\/v1\/entries\/[^/]+$/.test(target) ? "getEntry" : undefined;
        const action = operationId && serveActionOf(operationId);
        if (method !== "GET" || !operationId || !action) return 403;
        return authorizeRequest({ ...action, operationId, method, pathname: target, principal });
      },
      authorizeAction: async (action) => authorizeRequest({ ...action, method: req.method ?? "GET", pathname, principal }),
      sendJson: (status, value, _head, extra) => {
        res.writeHead(status, { "content-type": "application/json", ...extra }); res.end(JSON.stringify(value));
      },
      sendError: (status, code, message, extra) => {
        res.writeHead(status, { "content-type": "application/json", ...extra }); res.end(JSON.stringify({ error: { code, message } }));
      }
    };
    void Promise.resolve(a2aMount.handle(context)).catch(() => {
      // A fixture/mount escape is not mistaken for the required masked -32603.
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: -32999, message: "Unhandled fixture request" } }));
    });
  });
  const port = await listen(front);
  const url = `http://127.0.0.1:${port}/a2a`;
  // Requests send A2A-Version 1.0 by default; null sends no header (headerless PascalCase is v1, R5 ruling b).
  const rpc = async (method: string, params: unknown, options: { entry?: string; principal?: string; version?: string | null } = {}) => {
    const version = options.version === undefined ? "1.0" : options.version;
    const response = await fetch(`${url}/${options.entry ?? "greet"}`, {
      method: "POST", headers: { "content-type": "application/json",
        ...(options.principal === undefined ? {} : { "x-test-principal": options.principal }),
        ...(version === null ? {} : { "A2A-Version": version }) },
      body: JSON.stringify({ jsonrpc: "2.0", id: "list-contract", method, params })
    });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text), text };
  };
  return { rows, state, cursorKey, upstreamCalls, queryCalls, policies, events, rpc,
    list: (params: unknown = {}, options: Parameters<typeof rpc>[2] = {}) => rpc("ListTasks", params, options),
    card: () => fetch(`${url}/greet/.well-known/agent-card.json`, { headers: { "A2A-Version": "1.0" } }) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Reply = Awaited<ReturnType<Fixture["rpc"]>>;
function page(reply: Reply, size = 50): ListResult {
  expect(reply.status).toBe(200);
  expect(reply.body).toMatchObject({ jsonrpc: "2.0", id: "list-contract" });
  expect(reply.body).not.toHaveProperty("error");
  expect(reply.body).toHaveProperty("result");
  const value = reply.body.result as ListResult;
  expect(Array.isArray(value.tasks)).toBe(true);
  expect(typeof value.nextPageToken).toBe("string");
  expect(value.pageSize).toBe(size); // Effective bound, NOT tasks.length: R3.
  expect(Number.isInteger(value.totalSize)).toBe(true);
  expect(value.totalSize).toBeGreaterThanOrEqual(value.tasks.length);
  expect(value.tasks.length).toBeLessThanOrEqual(size);
  expect(Buffer.byteLength(value.nextPageToken)).toBeLessThanOrEqual(4096);
  expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(4 * 1024 * 1024);
  expect(reply.text).not.toContain(HIDDEN);
  return value;
}
function error(reply: Reply, code: number, status?: number) {
  if (status !== undefined) expect(reply.status).toBe(status);
  expect(reply.body).toMatchObject({ jsonrpc: "2.0", id: "list-contract", error: { code } });
  expect(reply.body).not.toHaveProperty("result");
  expect(reply.body).not.toHaveProperty("tasks");
  expect(reply.text).not.toContain(HIDDEN);
  return reply.body.error as { code: number; message: string };
}
async function traversal(f: Fixture, params: Record<string, unknown> = {}, options: Parameters<Fixture["list"]>[1] = {}) {
  const seen: Task[] = [], pages: ListResult[] = [], tokens = new Set<string>();
  let token = "";
  for (let i = 0; i < 200; i++) {
    const value = page(await f.list({ ...params, ...(token ? { pageToken: token } : {}) }, options), Number(params.pageSize ?? 50));
    pages.push(value); seen.push(...value.tasks);
    if (value.nextPageToken === "") return { tasks: seen, pages };
    expect(tokens.has(value.nextPageToken)).toBe(false);
    tokens.add(value.nextPageToken); token = value.nextPageToken;
  }
  throw new Error("ListTasks traversal did not terminate within the small-fixture bound");
}
const ids = (tasks: Task[]) => tasks.map((task) => task.id);
const deny = (status: 403 | 404): ServeAuthDecision => ({ allow: false, status, reason: HIDDEN });
const runId = (request: ServeAuthRequest) => decodeURIComponent(request.pathname.split("/").at(-1)!);

// S_DISPATCH, S_FIELDS, S_PAGE, M4, R4, R10.
describe("deployment A2A ListTasks", () => {
  it("dispatches v1 ListTasks under A2A-Version 1.0 and returns the empty required response", async () => {
    const f = await fixture();
    expect(page(await f.list())).toEqual({ tasks: [], nextPageToken: "", pageSize: 50, totalSize: 0 });
  });

  // R5 ruling (b): headerless PascalCase methods get v1 semantics.
  it("dispatches headerless v1 ListTasks", async () => {
    const f = await fixture([run("a")]);
    expect(ids(page(await f.list({}, { version: null })).tasks)).toEqual(["a"]);
  });

  // S2 lens P1 and the composed-review P2: one request-scoped candidate pass with only the filters (no own after,
  // limit or budget keys), so pages never rescan the entry against a shared budget.
  it("makes one unfiltered candidate query per request", async () => {
    const f = await fixture(Array.from({ length: 101 }, (_, i) => run(`r${String(i).padStart(3, "0")}`)));
    expect(page(await f.list({ contextId: "context-a", status: "TASK_STATE_WORKING", statusTimestampAfter: T0 })).totalSize).toBe(101);
    expect(f.queryCalls).toHaveLength(1);
    for (const key of ["after", "limit", "budget", "contextId", "statuses", "updatedAtGte"]) expect(Object.hasOwn(f.queryCalls[0]!, key)).toBe(false);
    expect(f.queryCalls[0]).toMatchObject({ entryId: "greet" });
  });

  // Composed-review P2 (timing): filters apply only after every entry candidate is authorized, so a hidden context
  // costs exactly the runs:read calls an absent one does.
  it("authorizes every entry candidate whatever the filters, so hidden and absent contexts cost the same", async () => {
    const f = await fixture([...Array.from({ length: 30 }, (_, i) => run(`h${i}`)),
      ...Array.from({ length: 20 }, (_, i) => run(`v${i}`, { threadId: "context-b" }))], (request) =>
      request.resource === "runs" && request.action === "read" && runId(request).startsWith("h") ? deny(404) : { allow: true });
    const reads = () => f.policies.filter((request) => request.resource === "runs" && request.action === "read").length;
    const hidden = await f.list({ contextId: "context-a" }); const hiddenReads = reads();
    const absent = await f.list({ contextId: "missing-context" }); const absentReads = reads() - hiddenReads;
    expect(hiddenReads).toBe(50); expect(absentReads).toBe(50);
    expect(hidden.text).toBe(absent.text);
    expect(page(await f.list({ contextId: "context-b" })).totalSize).toBe(20);
  });

  it("pages more than 1,000 visible tasks exactly once with one candidate query per page", async () => {
    const f = await fixture(Array.from({ length: 1001 }, (_, i) => run(`r${String(i).padStart(4, "0")}`)));
    const result = await traversal(f, { pageSize: 100 });
    expect(result.pages).toHaveLength(11);
    expect(ids(result.tasks)).toEqual(f.rows.map((row) => row.id));
    for (const value of result.pages) expect(value.totalSize).toBe(1001);
    expect(f.queryCalls).toHaveLength(11);
  });

  // S_LEGACY, N1: positive dispatch first means this regression is RED on base too.
  it("supports ListTasks without inventing a tasks/list legacy alias", async () => {
    const f = await fixture();
    page(await f.list());
    const work = f.queryCalls.length + f.upstreamCalls.length;
    error(await f.rpc("tasks/list", {}), -32601, 200);
    expect(f.queryCalls.length + f.upstreamCalls.length).toBe(work);
  });

  // S_PAGE, R3, R4: permit short pages but require a complete, duplicate-free traversal.
  it("uses the default 50 bound and traverses first and final pages", async () => {
    const f = await fixture(Array.from({ length: 51 }, (_, i) => run(`r${String(i).padStart(3, "0")}`)));
    const result = await traversal(f);
    expect(result.pages.length).toBeGreaterThan(1);
    expect(result.pages[0]!.nextPageToken).not.toBe("");
    expect(result.pages.at(-1)!.nextPageToken).toBe("");
    expect(ids(result.tasks)).toEqual(f.rows.map((row) => row.id));
    expect(new Set(ids(result.tasks)).size).toBe(51);
  });

  it("accepts the maximum 100 bound without truncating the traversal", async () => {
    const f = await fixture(Array.from({ length: 101 }, (_, i) => run(`r${String(i).padStart(3, "0")}`)));
    const result = await traversal(f, { pageSize: 100 });
    expect(result.pages.length).toBeGreaterThan(1);
    expect(ids(result.tasks)).toEqual(f.rows.map((row) => row.id));
  });

  it("treats an empty pageToken as a fresh traversal", async () => {
    const f = await fixture([run("a"), run("b")]);
    const omitted = page(await f.list({ pageSize: 1 }), 1);
    const empty = page(await f.list({ pageSize: 1, pageToken: "" }), 1);
    expect(empty.tasks).toEqual(omitted.tasks);
    expect(empty.totalSize).toBe(omitted.totalSize);
    expect(empty.nextPageToken).not.toBe("");
  });

  // M2, R2: non-A2A-created runs count; no transport-of-origin filter is inferred.
  it("lists only this entry including stateless and other-transport runs", async () => {
    const f = await fixture([run("from-studio"), run("stateless", { threadId: null }),
      run("other-entry", { entryId: "other", output: HIDDEN }), run("unbound", { entryId: null })]);
    const value = page(await f.list());
    expect(ids(value.tasks)).toEqual(["from-studio", "stateless"]);
    expect(value.totalSize).toBe(2);
    expect(value.tasks.find((task) => task.id === "stateless")!.contextId).toBe("stateless");
  });

  // N1, S_FIELDS: filters narrow the emitted context, not just persisted threadId.
  it("filters contextId by threadId with stateless runId fallback", async () => {
    const f = await fixture([run("a"), run("b", { threadId: "context-b" }), run("c", { threadId: null })]);
    expect(ids(page(await f.list({ contextId: "context-a" })).tasks)).toEqual(["a"]);
    expect(ids(page(await f.list({ contextId: "c" })).tasks)).toEqual(["c"]);
    expect(page(await f.list({ contextId: "missing-context" }))).toMatchObject({ tasks: [], totalSize: 0, nextPageToken: "" });
  });

  // S_TIME, N3, R6: persisted snapshot time (including same-state checkpoints), not createdAt.
  it("filters statusTimestampAfter inclusively using persisted updatedAt precision", async () => {
    const f = await fixture([run("before", { updatedAt: T1, createdAt: T3 }),
      run("equal", { updatedAt: T2 }), run("after", { updatedAt: T3, createdAt: T0 })]);
    const value = page(await f.list({ statusTimestampAfter: T2 }));
    expect(ids(value.tasks)).toEqual(["after", "equal"]);
    expect(value.tasks.map((task) => task.status.timestamp)).toEqual([T3, T2]);
    expect(value.totalSize).toBe(2);
  });

  // S_ORDER, N3, R6: identical timestamps use id asc; fixture deliberately starts unsorted.
  it("sorts updatedAt descending then id ascending across a tie boundary", async () => {
    const f = await fixture([run("z", { updatedAt: T1, createdAt: T3 }), run("b", { updatedAt: T2 }),
      run("a", { updatedAt: T2 }), run("new", { updatedAt: T3, createdAt: T0 })]);
    const value = await traversal(f, { pageSize: 1 });
    expect(ids(value.tasks)).toEqual(["new", "a", "b", "z"]);
    expect(value.tasks.map((task) => task.status.timestamp)).toEqual([T3, T2, T2, T1]);
  });

  it("combines context status and timestamp filters conjunctively", async () => {
    const f = await fixture([run("match", { status: "paused", updatedAt: T2 }),
      run("wrong-status", { updatedAt: T2 }), run("old", { status: "waiting", updatedAt: T1 }),
      run("wrong-context", { status: "waiting", threadId: "context-b", updatedAt: T3 })]);
    const value = page(await f.list({ contextId: "context-a", status: "TASK_STATE_INPUT_REQUIRED", statusTimestampAfter: T2 }));
    expect(ids(value.tasks)).toEqual(["match"]);
    expect(value.totalSize).toBe(1);
  });

  // S_ARTIFACT, N1.
  it("omits artifacts by default and when explicitly false", async () => {
    const f = await fixture([run("done", { status: "succeeded", output: "actual stored output" })]);
    for (const params of [{}, { includeArtifacts: false }]) {
      const value = page(await f.list(params));
      expect(value.tasks).toHaveLength(1);
      expect(value.tasks[0]).not.toHaveProperty("artifacts");
    }
  });

  it("includes actual artifacts and matches GetTask v1 content for the same run", async () => {
    const f = await fixture([run("done", { status: "succeeded", output: { answer: 42 }, updatedAt: T2 })]);
    const value = page(await f.list({ includeArtifacts: true }));
    expect(value.tasks).toHaveLength(1);
    const task = value.tasks[0]!;
    expect(task).toEqual({ id: "done", contextId: "context-a", status: { state: "TASK_STATE_COMPLETED", timestamp: T2 },
      artifacts: [{ artifactId: "done:output", parts: [{ data: { output: { answer: 42 } } }] }] });
    expect(task).not.toHaveProperty("kind");
    expect(task.artifacts![0]!.parts[0]).not.toHaveProperty("kind");
    const get = await f.rpc("GetTask", { id: "done" });
    expect(get.status).toBe(200);
    expect(get.body).not.toHaveProperty("error");
    // GetTask still adds kind and has no status timestamp; aligning its v1 shape is a separate row.
    expect(get.body.result).toMatchObject({ id: task.id, contextId: task.contextId, status: { state: task.status.state },
      artifacts: [{ artifactId: "done:output", parts: [expect.objectContaining({ data: { output: { answer: 42 } } })] }] });
  });

  // S_HISTORY, N1: server's history limit is zero, even for a positive request.
  it.each([0, 1, 10])("omits history with historyLength=%s", async (historyLength) => {
    const f = await fixture([run("a")]);
    const value = page(await f.list({ historyLength }));
    expect(value.tasks).toHaveLength(1);
    expect(value.tasks[0]).not.toHaveProperty("history");
  });
});

// S_ENUM, N1: reverse mapping is intentionally many-to-one.
const statuses = [
  { status: "TASK_STATE_SUBMITTED", expected: ["queued"] },
  { status: "TASK_STATE_WORKING", expected: ["running"] },
  { status: "TASK_STATE_INPUT_REQUIRED", expected: ["paused", "waiting"] },
  { status: "TASK_STATE_COMPLETED", expected: ["succeeded"] },
  { status: "TASK_STATE_FAILED", expected: ["failed", "interrupted"] },
  { status: "TASK_STATE_CANCELED", expected: ["cancelled"] },
  { status: "TASK_STATE_REJECTED", expected: [] },
  { status: "TASK_STATE_AUTH_REQUIRED", expected: [] }
];
describe("deployment A2A ListTasks status filters", () => {
  it.each(statuses)("filters $status including all reverse-mapped states", async ({ status, expected }) => {
    const states = ["queued", "running", "waiting", "paused", "succeeded", "failed", "interrupted", "cancelled"] as const;
    const f = await fixture(states.map((value) => run(value, { status: value })));
    const value = page(await f.list({ status }));
    expect(ids(value.tasks)).toEqual(expected);
    expect(value.totalSize).toBe(expected.length);
    for (const task of value.tasks) expect(task.status.state).toBe(status);
  });
});

// M1-M3, N2, R2-R3. Counts below cover only small datasets within the 10000-candidate bound.
describe("deployment A2A ListTasks visibility", () => {
  it.each([403, 404] as const)("denies runs:search with %s before query or disclosure", async (status) => {
    const f = await fixture([run("hidden-run", { output: HIDDEN })], (request) =>
      request.resource === "runs" && request.action === "search" ? deny(status) : { allow: true });
    const reply = await f.list();
    expect(error(reply, -32000, status)).toEqual({ code: -32000, message: "Operation not permitted" });
    expect(reply.text).not.toContain("hidden-run");
    expect(f.queryCalls).toEqual([]);
    expect(f.upstreamCalls.filter((target) => target.startsWith("/studio/v1/runs"))).toEqual([]);
    expect(f.policies.some((request) => request.resource === "runs" && request.action === "read")).toBe(false);
  });

  it.each([403, 404] as const)("silently omits per-run %s denials from every page and count", async (status) => {
    const f = await fixture([run("a"), run("hidden-run", { output: HIDDEN }), run("z")], (request) =>
      request.resource === "runs" && request.action === "read" && runId(request) === "hidden-run" ? deny(status) : { allow: true });
    const result = await traversal(f, { pageSize: 1, includeArtifacts: true });
    expect(ids(result.tasks)).toEqual(["a", "z"]);
    for (const value of result.pages) {
      expect(value.totalSize).toBe(2);
      expect(JSON.stringify(value)).not.toContain("hidden-run");
    }
    expect(f.upstreamCalls).not.toContain("/studio/v1/runs/hidden-run");
  });

  it("traverses a denial gap returning every visible task exactly once in order", async () => {
    const hidden = new Set(["a-hidden", "c-hidden", "d-hidden", "f-hidden", "h-hidden"]);
    const names = ["a-hidden", "b-visible", "c-hidden", "d-hidden", "e-visible", "f-hidden", "g-visible", "h-hidden"];
    const f = await fixture(names.map((id) => run(id)), (request) =>
      request.resource === "runs" && request.action === "read" && hidden.has(runId(request)) ? deny(404) : { allow: true });
    const result = await traversal(f, { pageSize: 2 });
    expect(ids(result.tasks)).toEqual(["b-visible", "e-visible", "g-visible"]);
    expect(new Set(ids(result.tasks)).size).toBe(3);
    for (const value of result.pages) {
      expect(value.totalSize).toBe(3);
      for (const id of hidden) expect(JSON.stringify(value)).not.toContain(id);
    }
    const search = f.events.indexOf("authorize runs:search");
    expect(search).toBeGreaterThanOrEqual(0);
    expect(search).toBeLessThan(f.events.indexOf("query"));
  });

  // Composed-review P2: a large all-denied context must cost and answer the same as an absent one.
  it("keeps a large all-denied context indistinguishable from an absent one", async () => {
    const f = await fixture(Array.from({ length: 1001 }, (_, i) => run(`h${String(i).padStart(4, "0")}`)), (request) =>
      request.resource === "runs" && request.action === "read" ? deny(404) : { allow: true });
    const hidden = await f.list({ contextId: "context-a", pageSize: 100 });
    const absent = await f.list({ contextId: "missing-context", pageSize: 100 });
    expect(page(hidden, 100)).toEqual({ tasks: [], nextPageToken: "", pageSize: 100, totalSize: 0 });
    expect(page(absent, 100)).toEqual(page(hidden, 100));
    expect(hidden.text).toBe(absent.text);
  });

  it("makes all-denied and absent contexts indistinguishable", async () => {
    const f = await fixture([run("hidden-run")], (request) =>
      request.resource === "runs" && request.action === "read" ? deny(403) : { allow: true });
    const hidden = page(await f.list({ contextId: "context-a" }));
    const absent = page(await f.list({ contextId: "missing-context" }));
    expect(hidden).toEqual({ tasks: [], nextPageToken: "", pageSize: 50, totalSize: 0 });
    expect(absent).toEqual(hidden);
  });

  it("reauthorizes continuation and omits newly denied candidates", async () => {
    let revoked = false;
    const f = await fixture([run("a"), run("b"), run("c")], (request) =>
      request.resource === "runs" && request.action === "read" && revoked && runId(request) === "b" ? deny(403) : { allow: true });
    const first = page(await f.list({ pageSize: 1 }), 1);
    expect(ids(first.tasks)).toEqual(["a"]);
    expect(first.nextPageToken).not.toBe("");
    revoked = true;
    const rest = await traversal(f, { pageSize: 1, pageToken: first.nextPageToken });
    expect(ids(rest.tasks)).toEqual(["c"]);
    for (const value of rest.pages) expect(value.totalSize).toBe(2);
  });
});

// M3, S_FIELDS, S_ERRORS, R4, R7, N1. Each row is an independently named RED test.
const invalidParams = [
  { label: "missing params", params: undefined },
  { label: "null params", params: null },
  { label: "array params", params: [] },
  { label: "string params", params: "bad" },
  { label: "zero pageSize", params: { pageSize: 0 } },
  { label: "negative pageSize", params: { pageSize: -1 } },
  { label: "pageSize above 100", params: { pageSize: 101 } },
  { label: "fractional pageSize", params: { pageSize: 1.5 } },
  { label: "string pageSize", params: { pageSize: "2" } },
  { label: "null pageSize", params: { pageSize: null } },
  { label: "boolean pageSize", params: { pageSize: true } },
  { label: "numeric contextId", params: { contextId: 1 } },
  { label: "null contextId", params: { contextId: null } },
  { label: "unknown status", params: { status: "TASK_STATE_UNKNOWN" } },
  { label: "legacy status", params: { status: "working" } },
  { label: "numeric status", params: { status: 2 } },
  { label: "null status", params: { status: null } },
  { label: "negative historyLength", params: { historyLength: -1 } },
  { label: "fractional historyLength", params: { historyLength: 0.5 } },
  { label: "string historyLength", params: { historyLength: "1" } },
  { label: "null historyLength", params: { historyLength: null } },
  { label: "string includeArtifacts", params: { includeArtifacts: "false" } },
  { label: "numeric includeArtifacts", params: { includeArtifacts: 1 } },
  { label: "null includeArtifacts", params: { includeArtifacts: null } },
  { label: "malformed timestamp", params: { statusTimestampAfter: "not-a-timestamp" } },
  { label: "numeric timestamp", params: { statusTimestampAfter: 1 } },
  { label: "null timestamp", params: { statusTimestampAfter: null } },
  { label: "numeric pageToken", params: { pageToken: 1 } },
  { label: "null pageToken", params: { pageToken: null } },
  { label: "malformed pageToken", params: { pageToken: "not a cursor!" } },
  { label: "pageToken above 4 KiB", params: { pageToken: "x".repeat(4097) } }
];
describe("deployment A2A ListTasks validation", () => {
  it.each(invalidParams)("rejects $label before upstream work", async ({ params }) => {
    const f = await fixture([run("a")]);
    // Call rpc directly so undefined is omitted from the envelope rather than defaulted to {} by list().
    error(await f.rpc("ListTasks", params), -32602, 200);
    expect(f.upstreamCalls).toEqual([]);
    expect(f.queryCalls).toEqual([]);
  });
});

// S_CURSOR, N1, R7/R9: use tokens as opaque strings, never assert an encoding or hidden membership digest.
describe("deployment A2A ListTasks cursor", () => {
  it("rejects a modified cursor with the same generic invalid-params response", async () => {
    const f = await fixture([run("a"), run("b")]);
    const first = page(await f.list({ pageSize: 1 }), 1);
    expect(first.nextPageToken).not.toBe("");
    const token = first.nextPageToken, index = Math.floor(token.length / 2);
    const tampered = token.slice(0, index) + (token[index] === "A" ? "B" : "A") + token.slice(index + 1);
    const before = f.queryCalls.length + f.upstreamCalls.length;
    const bad = error(await f.list({ pageSize: 1, pageToken: tampered }), -32602, 200);
    const malformed = error(await f.list({ pageSize: 1, pageToken: "not a cursor!" }), -32602, 200);
    expect(bad).toEqual(malformed);
    expect(JSON.stringify(bad)).not.toContain(token);
    expect(f.queryCalls.length + f.upstreamCalls.length).toBe(before);
  });

  it.each([
    { label: "contextId", changed: { contextId: "context-b" } },
    { label: "status", changed: { status: "TASK_STATE_COMPLETED" } },
    { label: "statusTimestampAfter", changed: { statusTimestampAfter: T3 } },
    { label: "pageSize", changed: { pageSize: 2 } },
    { label: "includeArtifacts", changed: { includeArtifacts: true } },
    { label: "historyLength", changed: { historyLength: 1 } }
  ])("rejects a cursor after changing $label", async ({ changed }) => {
    const f = await fixture([run("a"), run("b")]);
    const params = { pageSize: 1, contextId: "context-a", status: "TASK_STATE_WORKING", statusTimestampAfter: T0,
      includeArtifacts: false, historyLength: 0 };
    const first = page(await f.list(params), 1);
    expect(first.nextPageToken).not.toBe("");
    const before = f.queryCalls.length + f.upstreamCalls.length;
    const bad = error(await f.list({ ...params, ...changed, pageToken: first.nextPageToken }), -32602, 200);
    expect(bad).toEqual(error(await f.list({ pageSize: 1, pageToken: "not a cursor!" }), -32602, 200));
    expect(f.queryCalls.length + f.upstreamCalls.length).toBe(before);
  });

  it.each(["principal", "entry"] as const)("rejects a cursor bound to another %s", async (binding) => {
    const f = await fixture([run("a"), run("b"), run("other", { entryId: "other" })]);
    const first = page(await f.list({ pageSize: 1 }, { principal: "alice" }), 1);
    expect(first.nextPageToken).not.toBe("");
    const options = binding === "principal" ? { principal: "bob" } : { principal: "alice", entry: "other" };
    const before = f.queryCalls.length + f.upstreamCalls.length;
    const bad = error(await f.list({ pageSize: 1, pageToken: first.nextPageToken }, options), -32602, 200);
    expect(bad).toEqual(error(await f.list({ pageToken: "not a cursor!" }), -32602, 200));
    expect(f.queryCalls.length + f.upstreamCalls.length).toBe(before);
  });

  it("expires a cursor after ten minutes with a generic error", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    const f = await fixture([run("a"), run("b")]);
    const first = page(await f.list({ pageSize: 1 }), 1);
    expect(first.nextPageToken).not.toBe("");
    vi.setSystemTime(new Date("2026-01-01T12:10:00.001Z"));
    const before = f.queryCalls.length + f.upstreamCalls.length;
    const bad = error(await f.list({ pageSize: 1, pageToken: first.nextPageToken }), -32602, 200);
    expect(bad).toEqual(error(await f.list({ pageToken: "not a cursor!" }), -32602, 200));
    expect(f.queryCalls.length + f.upstreamCalls.length).toBe(before);
  });

  it("accepts an unchanged cursor before ten minutes for the shared-token principal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    const f = await fixture([run("a"), run("b")]);
    // Both independent requests have the same {kind: token} principal; there is no invented human identity.
    const first = page(await f.list({ pageSize: 1 }), 1);
    expect(first.nextPageToken).not.toBe("");
    vi.setSystemTime(new Date("2026-01-01T12:09:59.000Z"));
    const last = page(await f.list({ pageSize: 1, pageToken: first.nextPageToken }), 1);
    expect(ids(last.tasks)).toEqual(["b"]);
    expect(last.nextPageToken).toBe("");
  });

  it("does not invalidate a last-key cursor when membership changes", async () => {
    const f = await fixture([run("a"), run("b"), run("c")]);
    const first = page(await f.list({ pageSize: 1 }), 1);
    expect(ids(first.tasks)).toEqual(["a"]);
    expect(first.nextPageToken).not.toBe("");
    f.rows.splice(f.rows.findIndex((row) => row.id === "b"), 1);
    f.rows.push(run("d"));
    const rest = await traversal(f, { pageSize: 1, pageToken: first.nextPageToken });
    // Inclusion of newly added rows is intentionally not prescribed. Surviving c remains reachable.
    expect(ids(rest.tasks)).toContain("c");
    expect(ids(rest.tasks)).not.toContain("a");
    expect(ids(rest.tasks)).not.toContain("b");
    expect(new Set(ids(rest.tasks)).size).toBe(rest.tasks.length);
  });
});

// R8, N2, S_ERRORS: these inspect only policy/capacity behavior and the JSON-RPC boundary.
describe("deployment A2A ListTasks bounded failures", () => {
  it("masks an internal candidate-query failure without partial tasks", async () => {
    const f = await fixture([run("a")]); f.state.queryError = true;
    error(await f.list(), -32603);
  });

  it("masks a throwing read policy instead of treating it as allow", async () => {
    const f = await fixture([run("a")], (request) => {
      if (request.resource === "runs" && request.action === "read") throw new Error(HIDDEN);
      return { allow: true };
    });
    error(await f.list(), -32603);
  });

  it("runs per-run policy checks four at a time and keeps the order", async () => {
    let active = 0, peak = 0;
    const f = await fixture(Array.from({ length: 12 }, (_, i) => run(`r${String(i).padStart(2, "0")}`)), async (request) => {
      if (request.resource === "runs" && request.action === "read") {
        active++; peak = Math.max(peak, active);
        try { await new Promise<void>((resolve) => setImmediate(resolve)); } finally { active--; }
      }
      return { allow: true };
    });
    const value = page(await f.list());
    expect(value.tasks).toHaveLength(12);
    expect(ids(value.tasks)).toEqual(f.rows.map((row) => row.id));
    expect(peak).toBe(4);
  });

  it("fails closed at the entry's candidate ceiling before any runs:read, never with a hidden or truncated total", async () => {
    let checks = 0;
    const f = await fixture(Array.from({ length: 10001 }, (_, i) => run(`r${String(i).padStart(5, "0")}`)), (request) => {
      if (request.resource === "runs" && request.action === "read") { checks++; return deny(404); }
      return { allow: true };
    });
    error(await f.list({ pageSize: 1 }), -32603);
    expect(checks).toBe(0);
  }, 30_000);

  it("masks a response above four MiB without partial tasks", async () => {
    const f = await fixture([run("huge", { status: "succeeded", output: "x".repeat(4 * 1024 * 1024 + 1) })]);
    const reply = await f.list({ includeArtifacts: true });
    error(reply, -32603);
    expect(Buffer.byteLength(reply.text)).toBeLessThan(4096);
  });

  it("uses the existing request deadline to stop a never-settling policy", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const f = await fixture([run("a")], (request) => {
      if (request.resource === "runs" && request.action === "read") {
        deadline.abort(new Error(HIDDEN));
        return new Promise<ServeAuthDecision>(() => {});
      }
      return { allow: true };
    });
    error(await f.list(), -32603);
    expect(timeout).toHaveBeenCalledWith(60_000);
  });

  it("uses the existing request deadline to stop a never-settling candidate query", async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const f = await fixture([run("a")]);
    f.state.queryHang = () => deadline.abort(new Error(HIDDEN));
    error(await f.list(), -32603);
  });

  // The artifact read is a second runs:read; a later denial or a changed snapshot fails masked, never mixed or hinted.
  it.each([403, 404] as const)("masks a selected artifact read denied with %s after the candidate check", async (status) => {
    const reads = new Map<string, number>();
    const f = await fixture([run("done", { status: "succeeded", output: HIDDEN })], (request) => {
      if (request.resource !== "runs" || request.action !== "read") return { allow: true };
      const count = (reads.get(runId(request)) ?? 0) + 1;
      reads.set(runId(request), count);
      return count > 1 ? deny(status) : { allow: true };
    });
    const reply = await f.list({ includeArtifacts: true });
    error(reply, -32603);
    expect(reply.text).not.toContain("done");
  });

  it("masks a selected task whose snapshot changed before its artifact read", async () => {
    const selected = run("a", { updatedAt: T2 });
    const f = await fixture([selected], (request) => {
      // The fixture serves this same object, so the candidate check changes what the artifact read returns.
      if (request.resource === "runs" && request.action === "read") Object.assign(selected, { status: "succeeded", output: HIDDEN, updatedAt: T3 });
      return { allow: true };
    });
    error(await f.list({ status: "TASK_STATE_WORKING", includeArtifacts: true }), -32603);
  });
});

// R5/R10, S_VERSION: R5 is composed, so the version cases are active.
describe("deployment A2A ListTasks version negotiation", () => {
  it("dispatches ListTasks with explicit A2A-Version 1.0", async () => {
    const f = await fixture();
    page(await f.list({}, { version: "1.0" }));
  });
  it("keeps ListTasks unsupported under explicit A2A-Version 0.3", async () => {
    const f = await fixture();
    error(await f.list({}, { version: "0.3" }), -32601, 200);
    expect(f.queryCalls).toEqual([]); expect(f.upstreamCalls).toEqual([]);
  });
  it("rejects an unsupported version before upstream work", async () => {
    const f = await fixture();
    error(await f.list({}, { version: "99.0" }), -32009);
    expect(f.queryCalls).toEqual([]); expect(f.upstreamCalls).toEqual([]);
  });
  it("advertises a v1.0 interface on the agent card", async () => {
    const f = await fixture();
    const response = await f.card();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ supportedInterfaces: expect.arrayContaining([
      expect.objectContaining({ protocolVersion: "1.0" })
    ]) });
  });
});

// A2A 1.0 §5.7: unknown params fields are ignored; they never reach the filters or the page token binding.
describe("deployment A2A ListTasks forward compatibility", () => {
  it("ListTasks ignores unknown params fields and a page token stays valid with or without them", async () => {
    const f = await fixture([run("a"), run("b"), run("c")]);
    const plain = page(await f.list({ pageSize: 1 }), 1);
    const extra = page(await f.list({ pageSize: 1, futureField: { nested: true }, futureFilter: "context-b" }), 1);
    expect(ids(extra.tasks)).toEqual(ids(plain.tasks));
    expect(extra.totalSize).toBe(plain.totalSize);
    expect(plain.nextPageToken).not.toBe("");
    expect(extra.nextPageToken).not.toBe("");
    // A token issued with unknown fields continues without them, and a token issued without them continues with them.
    const dropped = page(await f.list({ pageSize: 1, pageToken: extra.nextPageToken }), 1);
    const added = page(await f.list({ pageSize: 1, pageToken: plain.nextPageToken, futureField: 1 }), 1);
    expect(ids(dropped.tasks)).toEqual(ids(added.tasks));
    expect(ids(dropped.tasks)).not.toEqual(ids(plain.tasks));
    // Known fields keep their checks when an unknown field rides along.
    const before = f.queryCalls.length + f.upstreamCalls.length;
    for (const params of [{ pageSize: 0 }, { pageSize: 101 }, { pageSize: "2" }, { tenant: 1 }, { historyLength: -1 },
      { includeArtifacts: "true" }, { status: "working" }, { pageToken: "x".repeat(4097) }, { pageToken: "not a cursor!" }]) {
      error(await f.list({ ...params, futureField: 1 }), -32602, 200);
    }
    expect(f.queryCalls.length + f.upstreamCalls.length).toBe(before);
  });
});
