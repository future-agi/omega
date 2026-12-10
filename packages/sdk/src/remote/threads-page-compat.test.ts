import { describe, expect, it } from "vitest";
import { connect, type RemoteHistoryPage, type RemoteThreadList } from "./index.js";

// `threads.search` and `threads.getHistory` of connect() answer the page objects `list` and `history` answer, as when the 5cbb7ef3 client
// shipped: every field of the page, no list. The client from @omega/sdk/langgraph answers the lists (src/langgraph/client.test.ts).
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
const clientFor = (body: unknown) => connect("https://agent.example/team", { token: "t", fetch: async () => json(body) });

describe("the answers of search and getHistory keep their page", () => {
  it("search answers the page: its own fields, its serialisation and its equality are the page's", async () => {
    const page = await clientFor(THREADS).threads.search({ limit: 2 });
    expect(page.threads).toEqual(THREADS.threads);
    expect(page.total).toBe(7);
    expect(page.nextOffset).toBe(2);
    expect(page).toEqual(THREADS);
    expect(Object.keys(page)).toEqual(["threads", "total", "nextOffset"]);
    expect(JSON.parse(JSON.stringify(page))).toEqual(THREADS);
    expect({ ...page }).toEqual(THREADS);
  });

  it("getHistory answers the page: items, before and order", async () => {
    const page = await clientFor(HISTORY).threads.getHistory("t1", { limit: 2 });
    expect(page.items).toEqual(HISTORY.items);
    expect(page.before).toBe("cp1");
    expect(page.order).toBe("newest_first");
    expect(Object.keys(page)).toEqual(["order", "items", "before"]);
    expect(JSON.parse(JSON.stringify(page))).toEqual(HISTORY);
  });
});

describe("the page is not a list: LangGraph's list is the answer of the client from @omega/sdk/langgraph", () => {
  it("search of connect() is not an array, not iterable and has no length", async () => {
    const page = await clientFor(THREADS).threads.search({ limit: 2 });
    expect(Array.isArray(page)).toBe(false);
    expect(Symbol.iterator in page).toBe(false);
    expect((page as unknown as { length?: number }).length).toBeUndefined();
    expect(page.threads.map((thread) => thread.id)).toEqual(["t1", "t2"]);
  });

  it("getHistory of connect() keeps its raw checkpoints in items", async () => {
    const page = await clientFor(HISTORY).threads.getHistory("t1");
    expect(Array.isArray(page)).toBe(false);
    expect(page.items.map((item) => item.checkpoint.id)).toEqual(["cp2", "cp1"]);
  });
});
