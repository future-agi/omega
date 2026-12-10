/**
 * Keyword-leg stemming (stemkw): the store's own keyword tokenizer stems the query and the record tokens with the
 * stemmer the BM25 leg uses, so `seat` finds `seats` and `running` finds `run`. `keywordStem: false` (an own data
 * value) restores whole-word matching; `mode: "exact"` is a literal substring lookup and never changes. A stem-only
 * match is worth less than a whole-token match, so the record that holds the word itself ranks first.
 */
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryRetrievalPolicy } from "./types.js";

const NOW = "2026-11-09T12:00:00.000Z";

function newStore(): InMemoryMemoryStore {
  return new InMemoryMemoryStore({ embedder: null, graph: false, lexical: false, writeGate: false } as never);
}

async function put(store: InMemoryMemoryStore, content: string, tags: string[] = []): Promise<string> {
  const record = await store.put({ scope: "user", ownerId: "owner", agentId: "agent", content, tags, importance: 0.5 } as never);
  return record.id;
}

function query(text: string, retrieval: MemoryRetrievalPolicy): MemoryQuery {
  return { text, scopes: ["user"], ownerId: "owner", agentId: "agent", limit: 10, now: NOW, retrieval: { strategy: "off", ...retrieval } };
}

const KEY = "keywordStem";
const saved = Object.getOwnPropertyDescriptor(Object.prototype, KEY);
afterEach(() => {
  if (saved === undefined) Reflect.deleteProperty(Object.prototype, KEY);
  else Object.defineProperty(Object.prototype, KEY, saved);
});

describe.each(["keyword", "hybrid"] as const)("keyword stemming in %s mode", (mode) => {
  it("matches `seats` for the query `seat`, and `seat` for the query `seats`", async () => {
    const store = newStore();
    const plural = await put(store, "The hall has twelve seats near the stage.");
    const singular = await put(store, "The hall has one seat near the stage.");
    await put(store, "Nothing relevant lives in this note about gardens.");
    expect((await store.search(query("seat", { mode }))).map((hit) => hit.record.id).sort()).toEqual([plural, singular].sort());
    expect((await store.search(query("seats", { mode }))).map((hit) => hit.record.id).sort()).toEqual([plural, singular].sort());
  });

  it("matches `run` for the query `running`, and the other way round", async () => {
    const store = newStore();
    const run = await put(store, "Please run the nightly job.");
    const running = await put(store, "The job is running late.");
    expect((await store.search(query("running", { mode }))).map((hit) => hit.record.id)).toContain(run);
    expect((await store.search(query("run", { mode }))).map((hit) => hit.record.id)).toContain(running);
  });

  it("keywordStem: false restores whole-word matching", async () => {
    const store = newStore();
    await put(store, "Please run the nightly job.");
    expect(await store.search(query("running", { mode, keywordStem: false }))).toEqual([]);
  });

  it("reads keywordStem as own data only: an inherited false leaves stemming on", async () => {
    const store = newStore();
    const id = await put(store, "Please run the nightly job.");
    Object.defineProperty(Object.prototype, KEY, { value: false, configurable: true, writable: true });
    expect((await store.search(query("running", { mode }))).map((hit) => hit.record.id)).toEqual([id]);
  });

  it("ranks the exact token above a stem-only match", async () => {
    const store = newStore();
    // The stem-only record is written first, so insertion order cannot be what puts the exact one on top.
    const stemOnly = await put(store, "Please run the nightly job.");
    const exact = await put(store, "Please keep running the nightly job.");
    const hits = await store.search(query("running", { mode }));
    expect(hits.map((hit) => hit.record.id)).toEqual([exact, stemOnly]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });
});

describe("exact mode", () => {
  it("is a literal substring lookup and is unchanged by stemming", async () => {
    const store = newStore();
    await put(store, "The hall has twelve seats near the stage.");
    expect(await store.search(query("seat", { mode: "exact" }))).toHaveLength(1);
    expect(await store.search(query("seating", { mode: "exact" }))).toEqual([]);
    expect(await store.search(query("running", { mode: "exact" }))).toEqual([]);
  });
});
