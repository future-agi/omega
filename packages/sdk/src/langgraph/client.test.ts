// The LangGraph-compatible client (@omega/sdk/langgraph) answers threads.search and threads.getHistory as real arrays, as
// langgraph-sdk 1.17.0's ThreadsClient does (Promise<Thread[]>, Promise<ThreadState[]>); the client of connect() and the root
// Client answer the page those reads answered at 5cbb7ef3. A fake fetch answers; no server, no model.
import { describe, expect, it } from "vitest";
import { Client as RootClient, connect, type RemoteHistoryPage, type RemoteThreadList } from "../remote/index.js";
import * as langgraph from "./index.js";
import { Client } from "./index.js";

const BASE = "https://agent.example/team";
const THREADS: RemoteThreadList = {
  threads: [
    { id: "t1", entryId: "support/a", name: "One", metadata: { team: "a" }, status: "idle", runs: 1, runCount: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z" },
    { id: "t2", entryId: "support/a", name: "Two", metadata: {}, status: "idle", runs: 0, runCount: 0, createdAt: "2026-01-03T00:00:00Z", updatedAt: "2026-01-04T00:00:00Z" }
  ],
  total: 7, nextOffset: 2
} as unknown as RemoteThreadList;
const HISTORY: RemoteHistoryPage = {
  order: "newest_first",
  items: [
    { runId: "r1", threadId: "t1", checkpoint: { id: "cp2", state: { count: 2 }, nextNodeIds: ["a"], createdAt: "2026-01-02T00:00:00Z" }, metadata: { step: 2 } },
    { runId: "r1", threadId: "t1", checkpoint: { id: "cp1", state: { count: 1 }, nextNodeIds: [] }, metadata: { step: 1 } }
  ],
  before: "cp1"
} as unknown as RemoteHistoryPage;

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const fetchOf = (body: unknown) => async (): Promise<Response> => json(body);
const langGraph = (body: unknown) => new Client({ apiUrl: BASE, apiKey: "t", callerOptions: { fetch: fetchOf(body) } });
const native = (body: unknown) => connect(BASE, { token: "t", fetch: fetchOf(body) });
const root = (body: unknown) => new RootClient({ apiUrl: BASE, apiKey: "t", callerOptions: { fetch: fetchOf(body) } });

describe("the LangGraph-compatible client's search is a real array", () => {
  it("is an Array whose JSON, concat, spread, flat and structuredClone are the threads'", async () => {
    const found = await langGraph(THREADS).threads.search({ limit: 2 });
    expect(Array.isArray(found)).toBe(true);
    expect(Object.getPrototypeOf(found)).toBe(Array.prototype);
    expect(found).toEqual(THREADS.threads);
    expect(JSON.parse(JSON.stringify(found))).toEqual(THREADS.threads);
    expect(found.concat([found[0]!])).toHaveLength(3);
    expect([...found, ...found]).toHaveLength(4);
    expect([found, [found[0]!]].flat()).toHaveLength(3);
    expect(structuredClone(found)).toEqual(THREADS.threads);
    expect(Object.keys(found)).toEqual(["0", "1"]);
    expect(found.map((thread) => thread.id)).toEqual(["t1", "t2"]);
  });

  it("passes a zod-like array check, as a Response.json body sends the list", async () => {
    const found = await langGraph(THREADS).threads.search();
    const isArraySchema = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === "object" && item !== null);
    expect(isArraySchema(found)).toBe(true);
    expect(await new Response(JSON.stringify(found)).json()).toEqual(THREADS.threads);
  });

  it("is an empty array for an empty page, and keeps select aliases on each thread", async () => {
    expect(await langGraph({ threads: [], total: 0, nextOffset: null }).threads.search()).toEqual([]);
    const aliased = await langGraph({ threads: [{ id: "t1", createdAt: "c" }], total: 1, nextOffset: null }).threads.search({ select: ["thread_id", "created_at"] });
    expect(Array.isArray(aliased)).toBe(true);
    expect(aliased).toEqual([{ id: "t1", createdAt: "c", thread_id: "t1", created_at: "c" }]);
  });
});

describe("the LangGraph-compatible client's getHistory is a real array of ThreadState", () => {
  it("is an Array of states, newest first, with the next older state as parent_checkpoint", async () => {
    const history = await langGraph(HISTORY).threads.getHistory("t1");
    expect(Array.isArray(history)).toBe(true);
    expect(Object.getPrototypeOf(history)).toBe(Array.prototype);
    expect(history).toHaveLength(2);
    expect(history[0]!.values).toEqual({ count: 2 });
    expect(history[0]!.checkpoint.checkpoint_id).toBe("cp2");
    expect(history[0]!.parent_checkpoint?.checkpoint_id).toBe("cp1");
    expect(history[1]!.parent_checkpoint).toBeNull();
    expect(JSON.parse(JSON.stringify(history))).toEqual(history);
    expect(structuredClone(history)).toEqual(history);
    expect(history.concat(history)).toHaveLength(4);
    expect(history.map((state) => state.next)).toEqual([["a"], []]);
  });

  it("keeps only the selected keys of each state, and is an empty array for an empty history", async () => {
    const kept = await langGraph(HISTORY).threads.getHistory("t1", { select: ["checkpoint"] });
    expect(Array.isArray(kept)).toBe(true);
    expect(kept.map((state) => Object.keys(state))).toEqual([["checkpoint"], ["checkpoint"]]);
    expect(await langGraph({ order: "newest_first", items: [], before: null }).threads.getHistory("t1")).toEqual([]);
  });
});

describe("the client of connect() and the root Client keep the page of 5cbb7ef3", () => {
  it.each([["connect", native], ["the root Client", root]] as const)("%s: search answers the page, deep-equal and not an array", async (_name, make) => {
    const page = await make(THREADS).threads.search({ limit: 2 });
    expect(Array.isArray(page)).toBe(false);
    expect(page).toEqual(THREADS);
    expect(Object.keys(page)).toEqual(["threads", "total", "nextOffset"]);
    expect(JSON.parse(JSON.stringify(page))).toEqual(THREADS);
    expect((page as unknown as { length?: number }).length).toBeUndefined();
    expect(Symbol.iterator in page).toBe(false);
  });

  it.each([["connect", native], ["the root Client", root]] as const)("%s: getHistory answers the page, deep-equal and not an array", async (_name, make) => {
    const page = await make(HISTORY).threads.getHistory("t1", { limit: 2 });
    expect(Array.isArray(page)).toBe(false);
    expect(page).toEqual(HISTORY);
    expect(Object.keys(page)).toEqual(["order", "items", "before"]);
    expect(Symbol.iterator in page).toBe(false);
  });

  it("getHistory of connect() refuses select, an option of the LangGraph-compatible client", async () => {
    const error = await native(HISTORY).threads.getHistory("t1", { select: ["checkpoint"] } as never).then(() => undefined, (caught: unknown) => caught);
    expect((error as { code?: string }).code).toBe("invalid_request");
  });
});

describe("the LangGraph-compatible client's other members are connect()'s", () => {
  it("exposes the root Client's members, and exports Client from the subpath only", () => {
    const rootClient = new RootClient({ apiUrl: BASE, apiKey: "t" });
    const client = new Client({ apiUrl: BASE, apiKey: "t" });
    expect(Object.keys(client).sort()).toEqual(Object.keys(rootClient).sort());
    for (const name of Object.keys(rootClient.threads)) expect(typeof (client.threads as unknown as Record<string, unknown>)[name], name).toBe("function" === typeof (rootClient.threads as unknown as Record<string, unknown>)[name] ? "function" : "object");
    expect(Object.keys(langgraph).sort()).toEqual(["Client"]);
    expect(client.url).toBe(BASE);
  });

  it("refuses a missing apiUrl as the root Client does", () => {
    expect(() => new Client({ apiUrl: "" })).toThrow(/apiUrl/);
  });
});
