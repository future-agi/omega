// Hermetic: plain fake projects with recording bridge stores, and the store mount driven through a small context fake.
// One project Store serves any number of Python LangGraph entries; rows written to the serve table earlier move into it.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StudioDevStore, StudioProject } from "@omega/studio";
import type { BridgeStoreOpRequest, BridgeStoreOpResult } from "@omega/studio-adapter-bridge";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { projectBridgeStore, serveMemoryStore, type ServeMemoryStoreOptions } from "./memory-store.js";
import type { ServeMountContext } from "./mounts/types.js";

type Store = (request: BridgeStoreOpRequest) => Promise<BridgeStoreOpResult>;
const ITEMS = "/studio/v1/store/items";

function recorder(label: string, calls: string[]): Store {
  return async (request) => { calls.push(`${label}:${request.op}`); return { status: "unsupported" }; };
}
function entry(id: string, extra: Record<string, unknown> = {}, store?: Store) {
  return { kind: "bridge", id, framework: "langgraph",
    body: { fixture: { app: store === undefined ? {} : { bridgeStore: store } } }, ...extra };
}
const projectOf = (...entries: unknown[]) => ({ entries }) as unknown as StudioProject;
const probe: BridgeStoreOpRequest = { op: "get", namespace: ["n"], key: "k" };

describe("projectBridgeStore", () => {
  it("U1 selects the entry whose id sorts first, whatever the listing order", async () => {
    const calls: string[] = [];
    const store = projectBridgeStore(projectOf(entry("b-graph", {}, recorder("b", calls)), entry("a-graph", {}, recorder("a", calls))));
    expect(store).toBeDefined();
    await store?.(probe);
    expect(calls).toEqual(["a:get"]);
  });

  it("U2 skips an entry with a load error and uses the next id", async () => {
    const calls: string[] = [];
    const store = projectBridgeStore(projectOf(entry("a-graph", { loadError: "boom" }, recorder("a", calls)), entry("b-graph", {}, recorder("b", calls))));
    expect(store).toBeDefined();
    await store?.(probe);
    expect(calls).toEqual(["b:get"]);
  });

  it("U3 answers the retryable timeout when no LangGraph entry offers a Store operation", async () => {
    const store = projectBridgeStore(projectOf(entry("a-graph"), entry("b-graph")));
    expect(store).toBeDefined();
    expect(await store?.(probe)).toEqual({ status: "timeout" });
  });

  it("U4 one entry behaves as before", async () => {
    const calls: string[] = [];
    await projectBridgeStore(projectOf(entry("only", {}, recorder("only", calls))))?.(probe);
    expect(calls).toEqual(["only:get"]);
    expect(await projectBridgeStore(projectOf(entry("only")))?.(probe)).toEqual({ status: "timeout" });
  });

  it("U5 no LangGraph entry and no load error keeps the serve store", () => {
    expect(projectBridgeStore(projectOf({ kind: "bridge", id: "x", framework: "crewai" }, { kind: "native", id: "n" }))).toBeUndefined();
    expect(projectBridgeStore(projectOf())).toBeUndefined();
    expect(projectBridgeStore(undefined)).toBeUndefined();
  });

  it("U6 the discovery-error entry answers the retryable timeout", async () => {
    const store = projectBridgeStore(projectOf({ kind: "bridge", id: "discovery-error", framework: null, loadError: "bad graph" }));
    expect(store).toBeDefined();
    expect(await store?.(probe)).toEqual({ status: "timeout" });
  });

  it("U7 entries of another framework are ignored", () => {
    expect(projectBridgeStore(projectOf(entry("a", { framework: "@langchain/langgraph" }), entry("b", { framework: "crewai" })))).toBeUndefined();
  });
});

// ---- the mount, driven directly ----

let directory: string;
let sequence = 0;
const opened: DatabaseSync[] = [];
beforeAll(async () => { directory = await mkdtemp(path.join(tmpdir(), "omega-store-multigraph-")); });
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } } vi.restoreAllMocks(); });
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

const COLUMNS = "namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, expires_at INTEGER, created_at TEXT, updated_at TEXT, ttl_seconds INTEGER, index_fields TEXT, revision TEXT, PRIMARY KEY(namespace, key)";
function openDb(file = path.join(directory, `serve-${++sequence}.sqlite`)) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=5000");
  opened.push(db);
  return { db, file };
}
interface Seed { namespace: string[]; key: string; value: unknown; expiresAt?: number | null; ttlSeconds?: number | null; indexFields?: string | null; revision?: string | null }
function seed(db: DatabaseSync, rows: Seed[]) {
  db.exec(`CREATE TABLE IF NOT EXISTS serve_memory_items (${COLUMNS})`);
  for (const row of rows) {
    db.prepare("INSERT INTO serve_memory_items (namespace, key, value, expires_at, ttl_seconds, index_fields, revision) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(JSON.stringify(row.namespace), row.key, JSON.stringify(row.value), row.expiresAt ?? null, row.ttlSeconds ?? null,
        row.indexFields ?? null, row.revision === undefined ? "r1" : row.revision);
  }
}
const tableKeys = (db: DatabaseSync) => (db.prepare("SELECT key FROM serve_memory_items ORDER BY key").all() as Array<{ key: string }>).map((row) => row.key);

/** A shared in-memory Store that records every request; `gate` parks each call until the test releases it. */
function fakeBridge() {
  const items = new Map<string, { namespace: string[]; key: string; value: unknown; expiresAt?: number | null }>();
  const requests: BridgeStoreOpRequest[] = [];
  const pending: Array<{ request: BridgeStoreOpRequest; release: () => void }> = [];
  const state = { gate: false as boolean | "put", failPut: undefined as undefined | "failed" | "timeout" | "too-large" | "refused-unknown", failFrom: 1, puts: 0,
    /** Keys whose put answers `too-large` (a Store cap), and keys whose get answers `too-large` (a live item over 1 MiB). */
    capKeys: new Set<string>(), bigKeys: new Set<string>(),
    onPut: undefined as undefined | (() => void),
    /** Keys the Store refuses for good, and the answer; a dotted namespace label is `invalid`, as the native Store treats it. */
    refuseKeys: new Set<string>(), refuseDotted: false,
    /** Keys whose put answers `failed` (a row that fails every time while the rest succeed). */
    failKeys: new Set<string>(),
    /** store.ttl default_ttl in minutes: a put with no `ttl` field gets it; `ttl: null` means no expiry. */
    defaultTtl: undefined as undefined | number };
  const id = (namespace: readonly string[], key: string) => JSON.stringify([namespace, key]);
  const apply = (request: BridgeStoreOpRequest): BridgeStoreOpResult => {
    requests.push(request);
    const stamp = { expiresAt: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" };
    if (request.op === "get") {
      if (state.bigKeys.has(request.key)) return { status: "too-large" };
      const found = items.get(id(request.namespace, request.key));
      return found === undefined ? { status: "not-found" } : { status: "ok", reply: { op: "get", item: { ...stamp, ...found } as never } };
    }
    if (request.op === "put") {
      state.puts += 1;
      if (state.refuseDotted && request.namespace.some((label) => label.includes("."))) return { status: "invalid" };
      if (state.refuseKeys.has(request.key)) return { status: "refused", code: "store_value_unsupported" };
      if (state.failKeys.has(request.key)) return { status: "failed" };
      if (state.capKeys.has(request.key)) return { status: "too-large" };
      if (state.failPut !== undefined && state.puts >= state.failFrom) {
        return state.failPut === "refused-unknown" ? { status: "refused", code: "store_code_from_a_newer_child" } : { status: state.failPut };
      }
      state.onPut?.();
      const ttl = Object.hasOwn(request, "ttl") ? request.ttl : state.defaultTtl ?? null;
      const stored = { namespace: [...request.namespace], key: request.key, value: request.value, ttl };
      items.set(id(request.namespace, request.key), stored);
      return { status: "ok", reply: { op: "put", item: { ...stored, ...stamp } as never } };
    }
    if (request.op === "namespaces") return { status: "ok", reply: { op: "namespaces", namespaces: [] } };
    if (request.op === "delete") return { status: "ok", reply: { op: "delete", deleted: items.delete(id(request.namespace, request.key)) } };
    return { status: "ok", reply: { op: "search", mode: "list", items: [] } };
  };
  const store: Store = (request) => {
    if (!state.gate || (state.gate === "put" && request.op !== "put")) return Promise.resolve(apply(request));
    return new Promise((resolve) => { pending.push({ request, release: () => resolve(apply(request)) }); });
  };
  const waitFor = async (count: number) => {
    for (let spins = 0; spins < 200 && pending.length < count; spins++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(pending.length).toBe(count);
  };
  const releaseAll = (newestFirst = false) => { const calls = pending.splice(0); for (const call of newestFirst ? calls.reverse() : calls) call.release(); };
  return { items, requests, store, state, waitFor, releaseAll, puts: () => requests.filter((request) => request.op === "put") };
}

interface Answer { status: number; body: any }
function mountOf(db: DatabaseSync, project: StudioProject, options: ServeMemoryStoreOptions = {}) {
  const mount = serveMemoryStore({ sqlite: db } as unknown as StudioDevStore, { clock: () => NOW, project: () => project, ...options });
  return async (method: string, route: string, body?: unknown, principal?: unknown): Promise<Answer> => {
    let answer: Answer | undefined;
    const pathname = route.split("?")[0]!;
    const context = {
      method, pathname, studioPage: false, cors: {}, tokenAccepted: true, ...(principal === undefined ? {} : { principal }),
      req: { url: route, resume() {}, iterator: async function* () { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); } },
      res: { headersSent: false, destroyed: false },
      authorizeAction: async () => undefined,
      sendJson: (status: number, value: unknown) => { answer = { status, body: value }; },
      sendError: (status: number, code: string, message: string) => { answer = { status, body: { error: { code, message } } }; }
    } as unknown as ServeMountContext;
    await mount.handle(context);
    expect(answer, `${method} ${route} answered`).toBeDefined();
    return answer!;
  };
}
const NOW = 1_000_000;
const getUrl = (namespace: string[], key: string) => `${ITEMS}?${new URLSearchParams({ namespace: JSON.stringify(namespace), key })}`;
const two = (store: Store) => projectOf(entry("a-graph", {}, store), entry("b-graph", {}, store));

describe("the store mount over one project Store", () => {
  it("U8 a Store operation the child does not offer answers 503 and writes no serve-table row", async () => {
    const { db } = openDb();
    const calls: string[] = [];
    const call = mountOf(db, two(recorder("a", calls)));
    const put = await call("PUT", ITEMS, { namespace: ["users", "u1"], key: "k", value: { n: 1 } });
    expect(put.status, JSON.stringify(put.body)).toBe(503);
    expect(put.body.error.code).toBe("store_unavailable");
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='serve_memory_items'").get()).toBeUndefined();
    expect(put.body.error.message).toContain("does not offer the Store operation");
    expect(put.body.error.message).not.toContain("busy");
    expect(calls).toEqual(["a:put"]);
  });

  it("U8 a scope miss answers 404 and an unscoped allow 403, both before any bridge call", async () => {
    const { db } = openDb();
    const calls: string[] = [];
    const policy = { storePolicy: () => ({ namespacePrefix: ["users", "u2"] }) };
    const call = mountOf(db, two(recorder("a", calls)), policy);
    const scoped = { kind: "user", id: "alice", attributes: { storeNamespacePrefix: ["users"] } };
    expect((await call("GET", getUrl(["users", "u1"], "k"), undefined, scoped)).status).toBe(404);
    expect((await call("DELETE", getUrl(["users", "u1"], "k"), undefined, scoped)).status).toBe(404);
    const unscoped = { kind: "user", id: "alice", attributes: {} };
    expect((await call("GET", getUrl(["users", "u2"], "k"), undefined, unscoped)).status).toBe(403);
    expect(calls).toEqual([]);
  });
});

describe("index paths", () => {
  const body = { namespace: ["d"], key: "k", value: { metadata: { title: "apple" } }, index: ["metadata.title", "memories[*].text"] };
  it("U13 a LangGraph Store takes native index paths; the serve table keeps literal top-level fields", async () => {
    const { db } = openDb();
    const bridge = fakeBridge();
    const routed = mountOf(db, projectOf(entry("only", {}, bridge.store)));
    expect((await routed("PUT", ITEMS, body)).status).toBe(200);
    expect(bridge.puts()[0]).toMatchObject({ index: ["metadata.title", "memories[*].text"] });
    expect((await routed("PUT", ITEMS, { ...body, index: ["x".repeat(257)] })).status).toBe(400);
    expect((await routed("PUT", ITEMS, { ...body, index: [""] })).status).toBe(400);
    const served = mountOf(openDb().db, projectOf());
    expect((await served("PUT", ITEMS, body)).status).toBe(400);
  });
});

describe("moving serve-table rows into the project Store", () => {
  const one = (store: Store) => projectOf(entry("only", {}, store));
  const hold = (...rows: Seed[]) => { const opened = openDb(); seed(opened.db, rows); return opened; };
  const live: Seed = { namespace: ["users", "u1"], key: "a", value: { n: 1 } };
  const capture = () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as never);
    return lines;
  };
  const moveLines = (lines: string[]) => lines.filter((line) => line.includes("Store move"));
  const eventually = async (condition: () => boolean) => {
    for (let spins = 0; spins < 400 && !condition(); spins++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(condition()).toBe(true);
  };
  /** An injected retry timer: records each scheduled run and delay; jitter is zero unless given. */
  const timers = (jitter = 0) => {
    const calls: Array<{ run: () => void; delay: number }> = [];
    return { calls, options: { schedule: (run: () => void, delay: number) => { calls.push({ run, delay }); }, random: () => jitter } };
  };
  const secretCount = (db: DatabaseSync) => (db.prepare("SELECT count(*) AS n FROM serve_memory_items").get() as { n: number }).n;

  it("U9 a put that fails on every attempt keeps every row, answers requests normally and schedules a retry", async () => {
    const { db } = hold({ ...live, key: "a" }, { ...live, key: "b" }, { ...live, key: "c" });
    const bridge = fakeBridge();
    bridge.state.failPut = "failed";
    const lines = capture();
    const timer = timers();
    const call = mountOf(db, one(bridge.store), timer.options);
    const answer = await call("GET", getUrl(["users", "u1"], "a"));
    expect(answer.status, JSON.stringify(answer.body)).toBe(404);
    await eventually(() => timer.calls.length === 1);
    expect(bridge.puts()).toHaveLength(3);
    expect(tableKeys(db)).toEqual(["a", "b", "c"]);
    expect(bridge.items.size).toBe(0);
    expect(timer.calls[0]!.delay).toBe(5_000);
    expect(moveLines(lines)).toEqual(["omega serve: project Store move stopped: reason=failed rows=3 moved=0 kept-bridge-held=0 kept-cap=0 kept-refused=0 kept-unreadable=0 kept-changed=0 kept-failed=3 expired=0 retry-in-ms=5000\n"]);
    expect((await call("DELETE", getUrl(["users", "u1"], "zz"))).status).toBe(404);
    expect((await call("PUT", ITEMS, { namespace: ["users", "u1"], key: "fresh", value: { n: 9 } })).status).toBe(500);
    // The retry runs the pass again, from the start, and finishes once the Store answers.
    bridge.state.failPut = undefined;
    timer.calls[0]!.run();
    await eventually(() => tableKeys(db).length === 0);
    expect([...bridge.items.values()].map((item) => item.key).sort()).toEqual(["a", "b", "c"]);
    expect(timer.calls).toHaveLength(1);
  });

  it("U9 a timeout stops the pass at once, schedules a retry and answers no 503", async () => {
    const { db } = hold({ ...live, key: "a" }, { ...live, key: "b" });
    const bridge = fakeBridge();
    bridge.state.failPut = "timeout";
    const timer = timers();
    const call = mountOf(db, one(bridge.store), timer.options);
    expect((await call("GET", getUrl(["users", "u1"], "a"))).status).toBe(404);
    await eventually(() => timer.calls.length === 1);
    expect(bridge.puts()).toHaveLength(1);
    expect(tableKeys(db)).toEqual(["a", "b"]);
  });

  it("U9 the retry delay doubles from 5 s, stops growing at 10 min and carries the jitter", async () => {
    const { db } = hold({ ...live, key: "a" });
    const bridge = fakeBridge();
    bridge.state.failPut = "failed";
    const timer = timers(0.5);
    const call = mountOf(db, one(bridge.store), timer.options);
    await call("GET", getUrl(["users", "u1"], "a"));
    for (let stop = 1; stop <= 10; stop++) {
      await eventually(() => timer.calls.length === stop);
      timer.calls[stop - 1]!.run();
    }
    await eventually(() => timer.calls.length === 11);
    const delays = timer.calls.map((entry) => entry.delay);
    expect(delays.slice(0, 4)).toEqual([5_000 * 1.125, 10_000 * 1.125, 20_000 * 1.125, 40_000 * 1.125]);
    expect(delays.slice(7)).toEqual([600_000 * 1.125, 600_000 * 1.125, 600_000 * 1.125, 600_000 * 1.125]);
    expect(Math.max(...delays)).toBeLessThanOrEqual(600_000 * 1.25);
  });

  it("U10 a moved item keeps its namespace, key, value, index and exact remaining ttl; the default index is omitted", async () => {
    const value = { text: "hello", nested: { list: [1, 2, { deep: true }] } };
    const { db } = hold(
      { namespace: ["users", "u1"], key: "ttl", value, expiresAt: NOW + 90_000, ttlSeconds: 90, indexFields: JSON.stringify(["text"]) },
      { namespace: ["users", "u1", "notes"], key: "plain", value: { n: 2 }, indexFields: JSON.stringify(false) },
      { namespace: ["docs"], key: "legacy", value: { n: 3 }, indexFields: null, revision: null },
      { namespace: ["docs"], key: "default", value: { n: 4 }, indexFields: JSON.stringify(["$"]) },
      { namespace: ["docs"], key: "other", value: { n: 6 }, indexFields: JSON.stringify(["$", "x"]) },
      { namespace: ["docs"], key: "expired", value: { n: 5 }, expiresAt: NOW - 1, ttlSeconds: 1 });
    const bridge = fakeBridge();
    const call = mountOf(db, one(bridge.store));
    await call("GET", getUrl(["users", "u1"], "ttl"));
    await eventually(() => tableKeys(db).length === 1);
    const answer = await call("GET", getUrl(["users", "u1"], "ttl"));
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body.value).toEqual(value);
    const puts = new Map(bridge.puts().map((request) => [(request as { key: string }).key, request]));
    expect([...puts.keys()].sort()).toEqual(["default", "legacy", "other", "plain", "ttl"]);
    expect(puts.get("ttl")).toStrictEqual({ op: "put", namespace: ["users", "u1"], key: "ttl", value, index: ["text"], ttl: 1.5 });
    expect(puts.get("plain")).toStrictEqual({ op: "put", namespace: ["users", "u1", "notes"], key: "plain", value: { n: 2 }, index: false, ttl: null });
    expect(puts.get("legacy")).toStrictEqual({ op: "put", namespace: ["docs"], key: "legacy", value: { n: 3 }, ttl: null });
    expect(puts.get("default")).toStrictEqual({ op: "put", namespace: ["docs"], key: "default", value: { n: 4 }, ttl: null });
    expect(puts.get("other")).toStrictEqual({ op: "put", namespace: ["docs"], key: "other", value: { n: 6 }, index: ["$", "x"], ttl: null });
    expect(tableKeys(db)).toEqual(["expired"]);
  });

  it("U10 the move runs once per server process and logs counts only", async () => {
    const secret = "very-secret-label";
    const { db } = hold({ namespace: [secret], key: "cap-row", value: { color: secret }, expiresAt: NOW + 60_000, ttlSeconds: 60 },
      { namespace: [secret], key: "held", value: { n: 1 } }, { namespace: [secret], key: "moves", value: { n: 2 } });
    const bridge = fakeBridge();
    bridge.items.set(JSON.stringify([[secret], "held"]), { namespace: [secret], key: "held", value: { n: 9 } });
    bridge.state.capKeys.add("cap-row");
    const lines = capture();
    const call = mountOf(db, one(bridge.store));
    await call("GET", getUrl([secret], "moves"));
    await eventually(() => moveLines(lines).length === 1);
    await call("GET", getUrl([secret], "moves"));
    await call("GET", getUrl([secret], "moves"));
    expect(moveLines(lines)).toEqual(["omega serve: project Store move: rows=3 moved=1 kept-bridge-held=1 kept-cap=1 kept-refused=0 kept-unreadable=0 kept-changed=0 kept-failed=0 expired=0\n"]);
    for (const line of lines) { expect(line).not.toContain(secret); expect(line).not.toContain("moves"); }
    expect(tableKeys(db)).toEqual(["cap-row", "held"]);
    expect(bridge.puts()).toHaveLength(2);
  });

  it("U10 a Store that answers put too-large keeps the row as kept-cap, the next request answers normally and the others move", async () => {
    const { db } = hold({ ...live, key: "a" }, { ...live, key: "big" }, { ...live, key: "c" });
    const bridge = fakeBridge();
    bridge.state.capKeys.add("big");
    const lines = capture();
    const timer = timers();
    const call = mountOf(db, one(bridge.store), timer.options);
    await call("GET", getUrl(["users", "u1"], "a"));
    await eventually(() => moveLines(lines).length === 1);
    expect((await call("GET", getUrl(["users", "u1"], "c"))).status).toBe(200);
    expect((await call("DELETE", getUrl(["users", "u1"], "c"))).status).toBe(200);
    expect(moveLines(lines)[0]).toContain("rows=3 moved=2 kept-bridge-held=0 kept-cap=1 ");
    expect(tableKeys(db)).toEqual(["big"]);
    expect(timer.calls).toHaveLength(0);
    expect((await call("GET", getUrl(["users", "u1"], "big"))).status).toBe(404);
  });

  it("U10 a get answered too-large means the Store holds a live item there: kept-bridge-held, and the move goes on", async () => {
    const { db } = hold({ ...live, key: "a" }, { ...live, key: "huge" }, { ...live, key: "c" });
    const bridge = fakeBridge();
    bridge.state.bigKeys.add("huge");
    const lines = capture();
    const call = mountOf(db, one(bridge.store), timers().options);
    await call("GET", getUrl(["users", "u1"], "a"));
    await eventually(() => moveLines(lines).length === 1);
    expect(moveLines(lines)[0]).toContain("rows=3 moved=2 kept-bridge-held=1 kept-cap=0 ");
    expect(tableKeys(db)).toEqual(["huge"]);
    expect(bridge.puts().map((request) => (request as { key: string }).key)).toEqual(["a", "c"]);
  });

  it("U10 a request issued while a slow move is in progress answers without waiting for it", async () => {
    const { db } = hold({ ...live, key: "a" }, { ...live, key: "b" });
    const bridge = fakeBridge();
    bridge.state.gate = "put";
    const call = mountOf(db, one(bridge.store), timers().options);
    const waited = Symbol("waited");
    const first = await Promise.race([call("GET", getUrl(["users", "u1"], "a")), new Promise((resolve) => setTimeout(() => resolve(waited), 500))]);
    expect(first, "the request waited for the move").not.toBe(waited);
    expect((first as Answer).status).toBe(404);
    await bridge.waitFor(1);
    const during = await call("GET", getUrl(["other"], "k"));
    expect(during.status).toBe(404);
    expect(tableKeys(db)).toEqual(["a", "b"]);
    bridge.state.gate = false;
    bridge.releaseAll();
    await eventually(() => tableKeys(db).length === 0);
    expect((await call("GET", getUrl(["users", "u1"], "b"))).status).toBe(200);
  });

  it("U10 an equal item in the Store means the row was moved earlier: the row is deleted, counted moved, and no put is sent", async () => {
    const { db } = hold({ ...live, key: "a", value: { n: 1, deep: { x: [1, 2] } } }, { ...live, key: "diff", value: { n: 2 } });
    const bridge = fakeBridge();
    bridge.items.set(JSON.stringify([["users", "u1"], "a"]), { namespace: ["users", "u1"], key: "a", value: { deep: { x: [1, 2] }, n: 1 } });
    bridge.items.set(JSON.stringify([["users", "u1"], "diff"]), { namespace: ["users", "u1"], key: "diff", value: { n: 99 } });
    const lines = capture();
    const call = mountOf(db, one(bridge.store), timers().options);
    await call("GET", getUrl(["users", "u1"], "a"));
    await eventually(() => moveLines(lines).length === 1);
    expect(moveLines(lines)[0]).toContain("rows=2 moved=1 kept-bridge-held=1 ");
    expect(tableKeys(db)).toEqual(["diff"]);
    expect(bridge.puts()).toHaveLength(0);
  });

  it("U10 a row whose value is not JSON stays and is counted kept-unreadable; the counts add up to the live rows", async () => {
    const { db } = hold({ ...live, key: "a" });
    db.prepare("INSERT INTO serve_memory_items (namespace, key, value, revision) VALUES (?, ?, ?, ?)").run(JSON.stringify(["users", "u1"]), "broken", "{not json", "r1");
    const bridge = fakeBridge();
    const lines = capture();
    const call = mountOf(db, one(bridge.store), timers().options);
    await call("GET", getUrl(["users", "u1"], "a"));
    await eventually(() => moveLines(lines).length === 1);
    expect(moveLines(lines)[0]).toContain("rows=2 moved=1 kept-bridge-held=0 kept-cap=0 kept-refused=0 kept-unreadable=1 kept-changed=0 kept-failed=0 expired=0");
    expect(tableKeys(db)).toEqual(["broken"]);
    expect(secretCount(db)).toBe(1);
  });

  it("R1 a row with a dotted namespace label stays and is counted; the good row moves and later requests answer normally", async () => {
    const { db } = hold({ namespace: ["a.b"], key: "dotted", value: { n: 1 } }, { namespace: ["users", "u1"], key: "good", value: { n: 2 } });
    const bridge = fakeBridge();
    bridge.state.refuseDotted = true;
    const lines = capture();
    const call = mountOf(db, one(bridge.store));
    await call("GET", getUrl(["users", "u1"], "good"));
    await eventually(() => moveLines(lines).length === 1);
    expect(bridge.puts().map((request) => (request as { key: string }).key)).toEqual(["good"]);
    expect(tableKeys(db)).toEqual(["dotted"]);
    expect((await call("GET", getUrl(["users", "u1"], "good"))).status).toBe(200);
    expect(moveLines(lines)).toEqual([
      "omega serve: project Store move: rows=2 moved=1 kept-bridge-held=0 kept-cap=0 kept-refused=1 kept-unreadable=0 kept-changed=0 kept-failed=0 expired=0\n"]);
  });

  it("R2 a put the Store refuses for good keeps its row and the move goes on", async () => {
    const { db } = hold({ ...live, key: "a" }, { ...live, key: "bad" }, { ...live, key: "c" });
    const bridge = fakeBridge();
    bridge.state.refuseKeys.add("bad");
    const call = mountOf(db, one(bridge.store));
    await call("GET", getUrl(["users", "u1"], "c"));
    await eventually(() => tableKeys(db).length === 1);
    expect((await call("GET", getUrl(["users", "u1"], "c"))).status).toBe(200);
    expect(tableKeys(db)).toEqual(["bad"]);
    expect([...bridge.items.values()].map((item) => item.key).sort()).toEqual(["a", "c"]);
  });

  it("R2 a refusal with an unknown code is transient: no later put, no delete, a retry is scheduled, no 503", async () => {
    const { db } = hold({ ...live, key: "a" }, { ...live, key: "b" });
    const bridge = fakeBridge();
    bridge.state.failPut = "refused-unknown";
    const timer = timers();
    const answer = await mountOf(db, one(bridge.store), timer.options)("GET", getUrl(["users", "u1"], "a"));
    expect(answer.status, JSON.stringify(answer.body)).toBe(404);
    await eventually(() => timer.calls.length === 1);
    expect(bridge.puts()).toHaveLength(1);
    expect(tableKeys(db)).toEqual(["a", "b"]);
  });

  it("R2 a kept-refused key is never served from the serve table: reads answer as the Store does", async () => {
    const secret = { text: "raw-serve-table-value" };
    const { db } = hold({ namespace: ["a.b"], key: "dotted", value: secret }, { namespace: ["users", "u1"], key: "bad", value: secret },
      { namespace: ["users", "u1"], key: "ok", value: { n: 1 } });
    const bridge = fakeBridge();
    bridge.state.refuseKeys.add("bad");
    const call = mountOf(db, one(bridge.store));
    await call("GET", getUrl(["users", "u1"], "ok"));
    await eventually(() => tableKeys(db).length === 2);
    expect((await call("GET", getUrl(["users", "u1"], "ok"))).status).toBe(200);
    expect(tableKeys(db)).toEqual(["bad", "dotted"]);
    for (const [namespace, key] of [[["users", "u1"], "bad"], [["a.b"], "dotted"]] as const) {
      const answer = await call("GET", getUrl([...namespace], key));
      expect([400, 404], JSON.stringify(answer.body)).toContain(answer.status);
      expect(JSON.stringify(answer.body)).not.toContain(secret.text);
    }
    const search = await call("POST", `${ITEMS}/search`, { namespace_prefix: ["users"] });
    expect(JSON.stringify(search.body)).not.toContain(secret.text);
    expect(search.body.items.map((item: { key: string }) => item.key)).not.toContain("bad");
    expect(JSON.stringify((await call("POST", "/studio/v1/store/namespaces", {})).body)).not.toContain("u1");
  });

  it("R3 a put answered invalid keeps its row and the move goes on", async () => {
    const { db } = hold({ namespace: ["x.y"], key: "a", value: { n: 1 } }, { ...live, key: "b" });
    const bridge = fakeBridge();
    bridge.state.refuseDotted = true;
    // The pre-check keeps the dotted row before any put; the Store does not see it.
    const call = mountOf(db, one(bridge.store));
    await call("GET", getUrl(["users", "u1"], "b"));
    await eventually(() => tableKeys(db).length === 1);
    expect((await call("GET", getUrl(["users", "u1"], "b"))).status).toBe(200);
    expect(bridge.puts()).toHaveLength(1);
    expect(tableKeys(db)).toEqual(["a"]);
  });

  it("R4 a row with no expiry is put with an explicit ttl null, so a default_ttl does not expire it", async () => {
    const { db } = hold({ ...live, key: "forever" });
    const bridge = fakeBridge();
    bridge.state.defaultTtl = 60;
    const call = mountOf(db, one(bridge.store));
    await call("GET", getUrl(["users", "u1"], "forever"));
    await eventually(() => tableKeys(db).length === 0);
    expect((await call("GET", getUrl(["users", "u1"], "forever"))).status).toBe(200);
    expect([...bridge.items.values()][0]).toMatchObject({ key: "forever", ttl: null });
    expect(bridge.puts()).toHaveLength(1);
  });

  it("U11 two movers interleaved step by step lose no row and leave none both moved and in the table", async () => {
    const first = hold({ namespace: ["m"], key: "k", value: { n: 1 } });
    const second = openDb(first.file);
    const bridge = fakeBridge();
    bridge.state.gate = true;
    const project = one(bridge.store);
    const a = mountOf(first.db, project, timers().options)("GET", getUrl(["m"], "k"));
    const b = mountOf(second.db, project, timers().options)("GET", getUrl(["m"], "k"));
    await bridge.waitFor(4);
    bridge.releaseAll(); // each mover's get and each request's get: the key is absent
    await bridge.waitFor(2);
    bridge.state.gate = false;
    bridge.releaseAll(); // put A, put B, then delete A, delete B
    await Promise.all([a, b]);
    await eventually(() => tableKeys(first.db).length === 0);
    expect(bridge.items.size).toBe(1);
    expect([...bridge.items.values()][0]).toMatchObject({ namespace: ["m"], key: "k", value: { n: 1 } });
  });

  it("U12 a row whose revision changes between get and delete stays and is counted", async () => {
    const { db } = hold({ namespace: ["m"], key: "k", value: { n: 1 } });
    const bridge = fakeBridge();
    bridge.state.onPut = () => { db.prepare("UPDATE serve_memory_items SET revision='r2', value=? WHERE key='k'").run(JSON.stringify({ n: 2 })); };
    const lines = capture();
    await mountOf(db, one(bridge.store))("GET", getUrl(["m"], "k"));
    await eventually(() => moveLines(lines).length === 1);
    expect(bridge.puts()).toHaveLength(1);
    expect(tableKeys(db)).toEqual(["k"]);
    expect(db.prepare("SELECT revision, value FROM serve_memory_items").get()).toMatchObject({ revision: "r2", value: JSON.stringify({ n: 2 }) });
    expect(moveLines(lines)[0]).toContain("moved=0 kept-bridge-held=0 kept-cap=0 kept-refused=0 kept-unreadable=0 kept-changed=1 kept-failed=0");
  });

  // ---- round 4 ----
  const itemKey = (namespace: string[], key: string) => JSON.stringify([namespace, key]);
  /** A pass stopped by a timeout on its first put, so every row is still unmoved and a retry is scheduled. */
  const stalled = async (rows: Seed[], options: ServeMemoryStoreOptions = {}) => {
    const { db } = hold(...rows);
    const bridge = fakeBridge();
    bridge.state.failPut = "timeout";
    const timer = timers();
    const call = mountOf(db, one(bridge.store), { ...timer.options, ...options });
    expect((await call("GET", getUrl(["zz"], "zz"))).status).toBe(404);
    await eventually(() => timer.calls.length === 1);
    bridge.state.failPut = undefined;
    return { db, bridge, timer, call };
  };

  it("E1 an equal Store item that expires sooner than a row with no expiry does not remove the row", async () => {
    const { db } = hold({ ...live, key: "a" });
    const bridge = fakeBridge();
    bridge.items.set(itemKey(["users", "u1"], "a"), { namespace: ["users", "u1"], key: "a", value: { n: 1 }, expiresAt: NOW + 3_600_000 });
    const lines = capture();
    await mountOf(db, one(bridge.store), timers().options)("GET", getUrl(["zz"], "zz"));
    await eventually(() => moveLines(lines).length === 1);
    expect(tableKeys(db)).toEqual(["a"]);
    expect(moveLines(lines)[0]).toContain("rows=1 moved=0 kept-bridge-held=1 ");
    expect(bridge.puts()).toHaveLength(0);
  });

  it("E1 an equal Store item removes the row only when it lives at least as long (1 s slack) and has not expired", async () => {
    const at = NOW + 3_600_000;
    const { db } = hold(
      { ...live, key: "forever", expiresAt: null }, { ...live, key: "same", expiresAt: at }, { ...live, key: "slack", expiresAt: at },
      { ...live, key: "short", expiresAt: at }, { ...live, key: "longer", expiresAt: at }, { ...live, key: "noexp", expiresAt: at });
    const bridge = fakeBridge();
    const give = (key: string, expiresAt: number | null) => bridge.items.set(itemKey(["users", "u1"], key), { namespace: ["users", "u1"], key, value: { n: 1 }, expiresAt });
    give("forever", null); give("same", at); give("slack", at - 1_000); give("short", at - 1_001); give("longer", at + 5_000); give("noexp", null);
    const lines = capture();
    await mountOf(db, one(bridge.store), timers().options)("GET", getUrl(["zz"], "zz"));
    await eventually(() => moveLines(lines).length === 1);
    expect(tableKeys(db)).toEqual(["short"]);
    expect(moveLines(lines)[0]).toContain("rows=6 moved=5 kept-bridge-held=1 ");
  });

  it("E2 a DELETE of a key whose row has not moved removes the row, answers 200, and the next pass leaves the key absent", async () => {
    const { db, bridge, timer, call } = await stalled([{ ...live, key: "a" }, { ...live, key: "b" }]);
    const answer = await call("DELETE", getUrl(["users", "u1"], "a"));
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(tableKeys(db)).toEqual(["b"]);
    timer.calls[0]!.run();
    await eventually(() => tableKeys(db).length === 0);
    expect([...bridge.items.values()].map((item) => item.key)).toEqual(["b"]);
    expect((await call("GET", getUrl(["users", "u1"], "a"))).status).toBe(404);
    expect((await call("DELETE", getUrl(["users", "u1"], "a"))).status).toBe(404);
  });

  it("E2 a PUT of a new value, then a DELETE, then a pass: the key is absent", async () => {
    const { db, bridge, timer, call } = await stalled([{ ...live, key: "a" }]);
    expect((await call("PUT", ITEMS, { namespace: ["users", "u1"], key: "a", value: { n: 2 } })).status).toBe(200);
    expect((await call("DELETE", getUrl(["users", "u1"], "a"))).status).toBe(200);
    timer.calls[0]!.run();
    await eventually(() => tableKeys(db).length === 0);
    expect(bridge.items.size).toBe(0);
    expect((await call("GET", getUrl(["users", "u1"], "a"))).status).toBe(404);
  });

  it("E2 a DELETE that arrives while the move holds the key waits for it and the item stays deleted", async () => {
    const { db } = hold({ ...live, key: "a" });
    const bridge = fakeBridge();
    bridge.state.gate = "put";
    const call = mountOf(db, one(bridge.store), timers().options);
    expect((await call("GET", getUrl(["zz"], "zz"))).status).toBe(404);
    await bridge.waitFor(1); // the move's put for "a" is parked: its get has been answered
    const deleting = call("DELETE", getUrl(["users", "u1"], "a"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bridge.requests.filter((request) => request.op === "delete")).toHaveLength(0);
    bridge.state.gate = false;
    bridge.releaseAll();
    const answer = await deleting;
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    await eventually(() => tableKeys(db).length === 0);
    expect(bridge.items.size).toBe(0);
  });

  it("E2 a crash after the serve row is deleted and before the Store delete does not let the pass bring the item back", async () => {
    const { db } = hold({ ...live, key: "a" });
    const bridge = fakeBridge();
    bridge.state.failPut = "timeout";
    let crash = false;
    const store: Store = (request) => (crash && request.op === "delete" ? Promise.reject(new Error("crash")) : bridge.store(request));
    const timer = timers();
    const call = mountOf(db, one(store), timer.options);
    await call("GET", getUrl(["zz"], "zz"));
    await eventually(() => timer.calls.length === 1);
    bridge.state.failPut = undefined;
    crash = true;
    expect((await call("DELETE", getUrl(["users", "u1"], "a"))).status).toBe(500);
    expect(tableKeys(db)).toEqual([]);
    crash = false;
    timer.calls[0]!.run();
    await eventually(() => timer.calls.length === 1 && bridge.requests.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bridge.items.size).toBe(0);
    expect(bridge.puts().filter((request) => request.key === "a").length).toBe(1);
    // The retried DELETE completes the Store side; the key is absent either way.
    expect((await call("GET", getUrl(["users", "u1"], "a"))).status).toBe(404);
  });

  it("E2 a DELETE removes only the row of its exact namespace and key", async () => {
    const { db, call } = await stalled([{ ...live, key: "a" }, { namespace: ["users", "u2"], key: "a", value: { n: 2 } },
      { namespace: ["users", "u1", "sub"], key: "a", value: { n: 3 } }, { namespace: ["users", "u1"], key: "b", value: { n: 4 } }]);
    expect((await call("DELETE", getUrl(["users", "u1"], "a"))).status).toBe(200);
    const left = (db.prepare("SELECT namespace, key FROM serve_memory_items ORDER BY namespace, key").all() as Array<{ namespace: string; key: string }>)
      .map((row) => `${row.namespace}|${row.key}`);
    expect(left).toEqual([`["users","u1","sub"]|a`, `["users","u1"]|b`, `["users","u2"]|a`].sort());
  });

  it("E2 a caller whose policy refuses the namespace deletes nothing", async () => {
    const { db } = hold({ ...live, key: "a" });
    const bridge = fakeBridge();
    bridge.state.failPut = "timeout";
    const timer = timers();
    const call = mountOf(db, one(bridge.store), { ...timer.options, storePolicy: () => ({ namespacePrefix: ["users", "u2"] }) });
    const scoped = { kind: "user", id: "alice", attributes: { storeNamespacePrefix: ["users"] } };
    // The unmoved row is still there when the move has stopped on a timeout (a request that may reach the Store starts it).
    expect((await call("GET", getUrl(["users", "u2"], "zz"), undefined, scoped)).status).toBe(404);
    await eventually(() => timer.calls.length === 1);
    bridge.state.failPut = undefined;
    expect((await call("DELETE", getUrl(["users", "u1"], "a"), undefined, scoped)).status).toBe(404);
    expect((await call("DELETE", getUrl(["users", "u2"], "a"), undefined, { kind: "user", id: "alice", attributes: {} })).status).toBe(403);
    expect(tableKeys(db)).toEqual(["a"]);
    expect(bridge.requests.filter((request) => request.op === "delete")).toHaveLength(0);
  });

  it("E2 a DELETE that cannot get the key's lock in time answers 503 and deletes nothing; a retry after the release succeeds", async () => {
    const { db } = hold({ ...live, key: "a" });
    const bridge = fakeBridge();
    bridge.state.gate = "put";
    const call = mountOf(db, one(bridge.store), { ...timers().options, lockTimeoutMs: 60 });
    await call("GET", getUrl(["zz"], "zz"));
    await bridge.waitFor(1);
    const answer = await call("DELETE", getUrl(["users", "u1"], "a"));
    expect(answer.status, JSON.stringify(answer.body)).toBe(503);
    expect(answer.body.error.code).toBe("store_unavailable");
    expect(tableKeys(db)).toEqual(["a"]);
    expect(bridge.requests.filter((request) => request.op === "delete")).toHaveLength(0);
    bridge.state.gate = false;
    bridge.releaseAll();
    await eventually(() => tableKeys(db).length === 0);
    expect(bridge.items.size).toBe(1);
    expect((await call("DELETE", getUrl(["users", "u1"], "a"))).status).toBe(200);
    expect(bridge.items.size).toBe(0);
  });

  it("P1 a PUT that lands between the move's get and put is not overwritten by the older serve row", async () => {
    const { db } = hold({ ...live, key: "a", value: { n: "old" } });
    const bridge = fakeBridge();
    bridge.state.gate = "put";
    const call = mountOf(db, one(bridge.store), timers().options);
    await call("GET", getUrl(["zz"], "zz"));
    await bridge.waitFor(1); // the move's get answered "absent" and its put is parked
    const writing = call("PUT", ITEMS, { namespace: ["users", "u1"], key: "a", value: { n: "new" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    bridge.state.gate = false;
    bridge.releaseAll(true); // the newest parked put (the request's, if it was not held back) lands before the move's
    const answer = await writing;
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    await eventually(() => tableKeys(db).length === 0);
    expect(bridge.items.get(JSON.stringify([["users", "u1"], "a"]))?.value).toEqual({ n: "new" });
    expect(tableKeys(db)).toEqual([]);
  });

  it("P2 a PUT that cannot get the key's lock in time answers 503, sends no put and leaves the serve row", async () => {
    const { db } = hold({ ...live, key: "a" });
    const bridge = fakeBridge();
    bridge.state.gate = "put";
    const call = mountOf(db, one(bridge.store), { ...timers().options, lockTimeoutMs: 60 });
    await call("GET", getUrl(["zz"], "zz"));
    await bridge.waitFor(1);
    const settled = await Promise.race([
      call("PUT", ITEMS, { namespace: ["users", "u1"], key: "a", value: { n: 2 } }),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 500))
    ]);
    const parked = bridge.waitFor(1).then(() => true, () => false); // only the move's own put may be parked
    bridge.state.gate = false;
    bridge.releaseAll();
    expect(settled, "the PUT answered within the bound").not.toBe("pending");
    expect((settled as Answer).status, JSON.stringify((settled as Answer).body)).toBe(503);
    expect((settled as Answer).body.error.code).toBe("store_unavailable");
    expect(await parked).toBe(true);
    await eventually(() => tableKeys(db).length === 0);
    // The only put the Store saw is the move's, with the serve row's value.
    expect(bridge.puts().map((request) => request.op === "put" ? request.value : undefined)).toEqual([{ n: 1 }]);
  });

  it("P3 a PUT the Store answers failed leaves the serve row in place", async () => {
    const { db } = hold({ ...live, key: "a" });
    const bridge = fakeBridge();
    bridge.state.failKeys.add("a");
    const { calls, options } = timers();
    const call = mountOf(db, one(bridge.store), options);
    await call("GET", getUrl(["zz"], "zz"));
    await eventually(() => calls.length > 0); // the move's own put failed too and a retry is scheduled
    const answer = await call("PUT", ITEMS, { namespace: ["users", "u1"], key: "a", value: { n: 2 } });
    expect(answer.status, JSON.stringify(answer.body)).toBe(500);
    expect(tableKeys(db)).toEqual(["a"]);
  });

  it("P4 a PUT of a key with no serve row stores it and touches no other row", async () => {
    const { db } = hold({ ...live, key: "other" });
    const bridge = fakeBridge();
    const { calls, options } = timers();
    const call = mountOf(db, one(bridge.store), options);
    await call("GET", getUrl(["zz"], "zz"));
    await eventually(() => tableKeys(db).length === 0);
    seed(db, [{ ...live, key: "kept" }]);
    const answer = await call("PUT", ITEMS, { namespace: ["users", "u1"], key: "fresh", value: { n: 3 } });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(bridge.items.get(JSON.stringify([["users", "u1"], "fresh"]))?.value).toEqual({ n: 3 });
    expect(tableKeys(db)).toEqual(["kept"]);
    expect(calls).toHaveLength(0);
  });

  it("E3 one row that fails every time does not stall the pass: the rows after it move and a retry is scheduled", async () => {
    const { db } = hold({ ...live, key: "a" }, { ...live, key: "b" }, { ...live, key: "c" }, { ...live, key: "d" });
    const bridge = fakeBridge();
    bridge.state.failKeys.add("b");
    const lines = capture();
    const timer = timers();
    await mountOf(db, one(bridge.store), timer.options)("GET", getUrl(["zz"], "zz"));
    await eventually(() => timer.calls.length === 1);
    expect(tableKeys(db)).toEqual(["b"]);
    expect([...bridge.items.values()].map((item) => item.key).sort()).toEqual(["a", "c", "d"]);
    expect(moveLines(lines)).toEqual(["omega serve: project Store move stopped: reason=failed rows=4 moved=3 kept-bridge-held=0 kept-cap=0 kept-refused=0 kept-unreadable=0 kept-changed=0 kept-failed=1 expired=0 retry-in-ms=5000\n"]);
    // Once the Store takes it, the retry finishes the move.
    bridge.state.failKeys.clear();
    timer.calls[0]!.run();
    await eventually(() => tableKeys(db).length === 0);
    expect(timer.calls).toHaveLength(1);
  });

  it("E4 once closed, no pass starts and a pending retry timer runs nothing", async () => {
    const { db } = hold({ ...live, key: "a" });
    const bridge = fakeBridge();
    bridge.state.failPut = "timeout";
    const controller = new AbortController();
    const timer = timers();
    const call = mountOf(db, one(bridge.store), { ...timer.options, signal: controller.signal });
    await call("GET", getUrl(["zz"], "zz"));
    await eventually(() => timer.calls.length === 1);
    bridge.state.failPut = undefined;
    controller.abort();
    const before = bridge.requests.length;
    timer.calls[0]!.run();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bridge.requests.length).toBe(before);
    expect(tableKeys(db)).toEqual(["a"]);
    expect(timer.calls).toHaveLength(1);
    // A server closed before its first request starts no pass either.
    const closed = new AbortController(); closed.abort();
    const other = fakeBridge();
    await mountOf(hold({ ...live, key: "a" }).db, one(other.store), { ...timers().options, signal: closed.signal })("GET", getUrl(["zz"], "zz"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(other.puts()).toHaveLength(0);
  });

  it("E4 a retry timer that fires when no entry has a Store stops cleanly", async () => {
    const { db } = hold({ ...live, key: "a" });
    const bridge = fakeBridge();
    bridge.state.failPut = "timeout";
    let current = one(bridge.store);
    const timer = timers();
    const call = mountOf(db, current, { ...timer.options, project: () => current });
    await call("GET", getUrl(["zz"], "zz"));
    await eventually(() => timer.calls.length === 1);
    const before = bridge.requests.length;
    current = projectOf();
    expect(() => timer.calls[0]!.run()).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bridge.requests.length).toBe(before);
    expect(timer.calls).toHaveLength(1);
    expect(tableKeys(db)).toEqual(["a"]);
  });

  it("E4 the project Store is looked up again every 100 rows; a different one stops the pass as bridge-changed and the retry uses it", async () => {
    const rows = Array.from({ length: 150 }, (_, index) => ({ ...live, key: `k${String(index).padStart(3, "0")}` }));
    const { db } = hold(...rows);
    const first = fakeBridge(), second = fakeBridge();
    let current = one(first.store);
    first.state.onPut = () => { if (first.items.size === 99) current = one(second.store); };
    const lines = capture();
    const timer = timers();
    const call = mountOf(db, current, { ...timer.options, project: () => current });
    await call("GET", getUrl(["zz"], "zz"));
    await eventually(() => timer.calls.length === 1);
    expect(first.items.size).toBe(100);
    expect(moveLines(lines)[0]).toContain("stopped: reason=bridge-changed rows=100 moved=100 ");
    timer.calls[0]!.run();
    await eventually(() => tableKeys(db).length === 0);
    expect(second.items.size).toBe(50);
    expect(first.items.size).toBe(100);
  });

  it("E4 a table of more than one page moves completely, in order", async () => {
    const rows = Array.from({ length: 1_003 }, (_, index) => ({ namespace: [`n${index % 7}`], key: `k${String(index).padStart(4, "0")}`, value: { index } }));
    const { db } = hold(...rows);
    const bridge = fakeBridge();
    const lines = capture();
    await mountOf(db, one(bridge.store), timers().options)("GET", getUrl(["zz"], "zz"));
    await eventually(() => moveLines(lines).length === 1);
    expect(moveLines(lines)[0]).toContain("rows=1003 moved=1003 ");
    expect(tableKeys(db)).toEqual([]);
    expect(bridge.items.size).toBe(1_003);
  });

  it("E4 two concurrent first requests run exactly one pass", async () => {
    const { db } = hold({ ...live, key: "a" }, { ...live, key: "b" });
    const bridge = fakeBridge();
    const call = mountOf(db, one(bridge.store), timers().options);
    await Promise.all([call("GET", getUrl(["zz"], "zz")), call("GET", getUrl(["zz"], "zy"))]);
    await eventually(() => tableKeys(db).length === 0);
    expect(bridge.puts()).toHaveLength(2);
    expect(bridge.requests.filter((request) => request.op === "get" && (request.key === "a" || request.key === "b"))).toHaveLength(2);
  });
});
