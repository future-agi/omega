// ki7: stemming and the usage-decay law take part in recall ranking by default (docs known issues
// "Recall does no stemming by default" and "The usage-decay law does not rank records").
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "./memory.js";
import { createMemoryLexicalRecall } from "../memory-lexical-recall.js";
import type { MemoryQuery, MemoryRetrievalPolicy } from "../types.js";

const NOW = "2026-10-31T12:00:00.000Z";
const OPTIONS = { embedder: null, selector: null, graph: false };

function query(text: string, retrieval?: MemoryRetrievalPolicy): MemoryQuery {
  return { text, scopes: ["global"], now: NOW, ...(retrieval === undefined ? {} : { retrieval }) };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => vi.useRealTimers());

describe("ki7: the BM25 leg stems by default", () => {
  it("a store that turns the leg on without options matches seat to seats", async () => {
    const store = new InMemoryMemoryStore({ ...OPTIONS, lexical: true });
    await store.put({ scope: "global", content: "we booked two seats by the window", tags: [], importance: 0.5 });
    await store.put({ scope: "global", content: "the table is for four people", tags: [], importance: 0.5 });
    const hits = await store.search(query("seat", { mode: "hybrid" }));
    expect(hits[0]?.record.content).toContain("seats");
    expect(hits[0]?.signals?.bm25Score).toBeGreaterThan(0);
  });

  it("an options object without stem stems too; an explicit stem: false opts out", () => {
    for (const [options, stems] of [[{}, true], [{ k1: 1.2 }, true], [{ stem: true }, true], [{ stem: false }, false]] as const) {
      const leg = createMemoryLexicalRecall(options);
      leg.index.add("a", "two seats by the window");
      leg.index.add("b", "a table for four");
      expect(leg.index.score("seat", new Set(["a", "b"])).map((hit) => hit.id)).toEqual(stems ? ["a"] : []);
    }
  });
});

describe("ki7: usage decay ranks records by default", () => {
  async function seeded(retrieval?: MemoryRetrievalPolicy) {
    const store = new InMemoryMemoryStore({ ...OPTIONS, lexical: null });
    // Same text, importance and age: only the retention class differs.
    await store.put({ scope: "global", content: "rotate the signing key quarterly", tags: [], importance: 0.5,
      metadata: { omegaRetentionClass: "operational" } });
    await store.put({ scope: "global", content: "rotate the signing key quarterly", tags: [], importance: 0.5,
      metadata: { omegaRetentionClass: "taught" } });
    return store.search(query("rotate signing key", { mode: "hybrid", ...(retrieval ?? {}) }));
  }

  it("a taught record outranks an otherwise identical operational one", async () => {
    const hits = await seeded();
    expect(hits[0]?.record.metadata?.omegaRetentionClass).toBe("taught");
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? Infinity);
    expect(hits[0]?.signals?.usageDecay).toBeGreaterThan(hits[1]?.signals?.usageDecay as number);
  });

  it("decayWeight: 0 opts out and restores the old tie", async () => {
    const hits = await seeded({ decayWeight: 0 });
    expect(hits[0]?.score).toBe(hits[1]?.score);
  });

  it("the term is bounded by decayWeight", async () => {
    const [a, b] = await seeded({ decayWeight: 1 });
    const [c, d] = await seeded({ decayWeight: 0 });
    expect((a?.score ?? 0) - (c?.score ?? 0)).toBeLessThanOrEqual(1);
    expect((b?.score ?? 0) - (d?.score ?? 0)).toBeLessThanOrEqual(1);
  });

  it("reads decayWeight as own data only", async () => {
    const inherited = Object.create({ decayWeight: 0 }) as MemoryRetrievalPolicy;
    Object.assign(inherited, { mode: "hybrid" });
    const store = new InMemoryMemoryStore({ ...OPTIONS, lexical: null });
    await store.put({ scope: "global", content: "rotate the signing key quarterly", tags: [], importance: 0.5,
      metadata: { omegaRetentionClass: "taught" } });
    const [hit] = await store.search(query("rotate signing key", inherited));
    expect(hit?.signals?.usageDecay).toBeGreaterThan(0);
  });

  it("eviction stays a verdict: a search never deletes or rewrites records", async () => {
    const store = new InMemoryMemoryStore({ ...OPTIONS, lexical: null });
    const old = new Date(Date.parse(NOW) - 400 * 86_400_000).toISOString();
    vi.setSystemTime(new Date(old));
    await store.put({ scope: "global", content: "stale operational note about deploys", tags: [], importance: 0.5 });
    vi.setSystemTime(new Date(NOW));
    await store.search(query("deploys", { mode: "hybrid" }));
    expect(await store.search(query("deploys", { mode: "hybrid" }))).toHaveLength(1);
  });
});

describe("ki7: eviction verdicts are surfaced by explain, never acted on", () => {
  it("explain names an evict-candidate for a long-idle uncited operational record and leaves it in the store", async () => {
    const { explainMemoryRecall } = await import("../memory-explain.js");
    const store = new InMemoryMemoryStore({ ...OPTIONS, lexical: null });
    vi.setSystemTime(new Date(Date.parse(NOW) - 90 * 86_400_000));
    await store.put({ scope: "global", content: "old deploy note", tags: [], importance: 0.5 });
    vi.setSystemTime(new Date(NOW));
    const explanation = await explainMemoryRecall(store, { ...query("deploy", { mode: "hybrid" }) });
    expect(explanation.surfaced[0]?.retentionVerdict?.verdict).toBe("evict-candidate");
    expect(await store.search(query("deploy", { mode: "hybrid" }))).toHaveLength(1);
  });
});
