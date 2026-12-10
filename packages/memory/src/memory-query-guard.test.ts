/**
 * Query admission guards: a query built from JSON without `text` gets a named refusal (cap:571), and a
 * query that pins `now` admits and ranks the same records whatever the wall clock says (cap:359).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemoryQueryValidationError,
  admittedMemoryRecords,
  searchMemoryRecords
} from "./stores/memory.js";
import type { MemoryQuery, MemoryRecord } from "./types.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
afterEach(() => {
  vi.useRealTimers();
});

const fact = (content: string) =>
  ({ scope: "workspace" as const, workspaceId: "acme", content, tags: [], importance: 0.5 });

describe("a search whose query is not a MemoryQuery is refused by name", () => {
  it("InMemoryMemoryStore: missing text", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(fact("one"));
    const query = { scopes: ["workspace"], workspaceId: "acme" } as unknown as MemoryQuery;
    await expect(store.search(query)).rejects.toBeInstanceOf(MemoryQueryValidationError);
    await expect(store.search(query)).rejects.toThrow(/`text` as a string/);
  });

  it("FileMemoryStore: missing text, and scopes that are not an array", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-query-guard-"));
    dirs.push(dir);
    const store = new FileMemoryStore(path.join(dir, "memory.json"));
    await store.put(fact("one"));
    await expect(store.search({ scopes: ["workspace"] } as unknown as MemoryQuery)).rejects.toMatchObject({
      name: "MemoryQueryValidationError",
      code: "MEMORY_QUERY_INVALID"
    });
    await expect(store.search({ text: "one", scopes: "workspace" } as unknown as MemoryQuery)).rejects.toThrow(
      /`scopes` as an array/
    );
  });

  it("the shared admission helper every backend driver calls refuses too", () => {
    expect(() => admittedMemoryRecords([], { scopes: [] } as unknown as MemoryQuery)).toThrow(MemoryQueryValidationError);
  });

  it("a `now` that is not an instant is refused", async () => {
    const store = new InMemoryMemoryStore();
    await expect(store.search({ text: "x", scopes: ["workspace"], now: "yesterday" })).rejects.toThrow(/`now` must be/);
  });
});

function recordAt(id: string, content: string, updatedAt: string, metadata?: MemoryRecord["metadata"]): MemoryRecord {
  return {
    id,
    scope: "global",
    content,
    tags: [],
    importance: 0.5,
    createdAt: updatedAt,
    updatedAt,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

describe("a query that pins `now` does not read the wall clock", () => {
  const records = [
    recordAt("mem_old", "invoice terms net forty five", "2026-01-01T00:00:00.000Z"),
    recordAt("mem_new", "invoice terms net forty five", "2026-01-03T00:00:00.000Z")
  ];
  const query: MemoryQuery = { text: "invoice terms", scopes: ["global"], now: "2026-01-04T00:00:00.000Z" };

  it("scores are identical across a simulated day change", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-05T12:00:00.000Z"));
    const first = searchMemoryRecords(records, query).map((result) => [result.record.id, result.score]);
    vi.setSystemTime(new Date("2026-01-25T12:00:00.000Z"));
    const second = searchMemoryRecords(records, query).map((result) => [result.record.id, result.score]);
    expect(second).toEqual(first);
    // And the pinned instant is what recency is measured from: one day old vs three days old.
    expect(first.map(([id]) => id)).toEqual(["mem_new", "mem_old"]);
  });

  it("an expired record is admitted when `now` precedes its expiresAt", () => {
    const expiring = recordAt("mem_ttl", "invoice terms", "2026-01-01T00:00:00.000Z", {
      expiresAt: "2026-01-02T00:00:00.000Z"
    });
    const before = admittedMemoryRecords([expiring], { text: "invoice", scopes: ["global"], now: "2026-01-01T12:00:00.000Z" });
    const after = admittedMemoryRecords([expiring], { text: "invoice", scopes: ["global"], now: "2026-01-03T00:00:00.000Z" });
    expect(before.map((record) => record.id)).toEqual(["mem_ttl"]);
    expect(after).toEqual([]);
  });

  it("without `now` the wall clock still decides expiry (default unchanged)", () => {
    const expired = recordAt("mem_gone", "invoice", "2020-01-01T00:00:00.000Z", { expiresAt: "2020-01-02T00:00:00.000Z" });
    expect(admittedMemoryRecords([expired], { text: "invoice", scopes: ["global"] })).toEqual([]);
  });
});
