import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./memory.js";
import type { MemoryQuery, MemoryRetrievalPolicy, MemorySearchResult } from "../types.js";

const NOW = "2026-10-31T12:00:00.000Z";
const REPEATED = "alpha beta alpha gamma";
const DEDUPLICATED = "alpha beta gamma";
const OPTIONS = { embedder: null, selector: null, lexical: null, graph: false };

function query(text: string, retrieval?: MemoryRetrievalPolicy): MemoryQuery {
  // These tests pin the legacy importance + recency arithmetic: the usage-decay term (ki7) is opted out.
  return { text, scopes: ["global"], now: NOW, retrieval: { decayWeight: 0, ...(retrieval ?? {}) } };
}

async function seed(store: InMemoryMemoryStore | FileMemoryStore, contents: readonly string[]) {
  for (const content of contents) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
}

function phraseRows(hits: MemorySearchResult[]) {
  return hits.map(({ record, score, signals }) => [record.content, score, signals?.exactPhraseMatch]);
}

beforeEach(() => {
  // Freeze record timestamps only; filesystem lock timers remain real.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => vi.useRealTimers());

describe("hybrid exact-phrase query sequence", () => {
  it.each(["auto", "off", "focused"] as const)("H1: retains repeated terms with strategy %s", async (strategy) => {
    const store = new InMemoryMemoryStore(OPTIONS);
    await seed(store, [DEDUPLICATED, REPEATED]);
    const hits = await store.search(query(REPEATED, { mode: "hybrid", strategy }));
    expect(phraseRows(hits)).toEqual([
      [REPEATED, 7.300000000000001, true],
      [DEDUPLICATED, 5.800000000000001, false]
    ]);
    for (const hit of hits) {
      expect(hit.signals).toMatchObject({
        matchedTokens: ["alpha", "beta", "gamma"], matchedEntities: [],
        keywordOverlap: 3, entityOverlap: 0, tagOverlap: 0,
        importance: 0.5, recency: 1, kindBoost: 0
      });
    }
  });

  it.each([
    ["alpha alpha beta", "alpha alpha beta", "alpha beta"],
    ["CAFÉ, cafe gamma!", "cafe cafe gamma", "cafe gamma"]
  ])("H1: retains adjacent and normalized repetitions in %s", async (text, repeated, deduplicated) => {
    const store = new InMemoryMemoryStore(OPTIONS);
    await seed(store, [deduplicated, repeated]);
    expect(phraseRows(await store.search(query(text, { mode: "hybrid", strategy: "off" })))).toEqual([
      [repeated, 5.7, true], [deduplicated, 4.2, false]
    ]);
  });

  // Literal scores: 1.6 per distinct term + 0.5 importance + 0.5 recency + 1.5 for the phrase.
  // No old scorer is called to derive these expectations; retain the exact binary64 results.
  const unchanged = [
    {
      name: "ASCII order", text: DEDUPLICATED, contents: [REPEATED, DEDUPLICATED, "alpha"],
      expected: [[DEDUPLICATED, 7.300000000000001, true], [REPEATED, 5.800000000000001, false], ["alpha", 2.6, false]]
    },
    {
      name: "accents, punctuation and digits", text: "CAFÉ, net45-payment 2026!",
      contents: ["cafe payment net45 2026", "cafe net45 payment 2026", "net45"],
      expected: [["cafe net45 payment 2026", 8.9, true], ["cafe payment net45 2026", 7.4, false], ["net45", 2.6, false]]
    },
    {
      name: "short words, stopwords and underscores", text: "a the seats_2",
      contents: ["seats_2 the a", "a the seats_2", "seat_2"],
      expected: [["a the seats_2", 7.300000000000001, true], ["seats_2 the a", 5.800000000000001, false]]
    },
    {
      // lexicalTokens expands the unspaced run; using raw lexicalWords would change this needle.
      name: "unspaced-script token pairs", text: "東京都", contents: ["東京都", "東京 京都", "東京"],
      expected: [["東京 京都", 5.7, true], ["東京都", 4.2, false], ["東京", 2.6, false]]
    }
  ];
  it.each(unchanged)("H2: preserves scores and order for $name", async ({ text, contents, expected }) => {
    const store = new InMemoryMemoryStore(OPTIONS);
    await seed(store, contents);
    const hits = await store.search(query(text, { mode: "hybrid", strategy: "off" }));
    expect(JSON.stringify(phraseRows(hits))).toBe(JSON.stringify(expected));
  });

  it("H3: leaves default keyword and literal exact retrieval unchanged", async () => {
    const store = new InMemoryMemoryStore(OPTIONS);
    await seed(store, [DEDUPLICATED, REPEATED]);
    const defaultHits = await store.search(query(REPEATED));
    const keywordHits = await store.search(query(REPEATED, { mode: "keyword" }));
    expect(defaultHits).toEqual(keywordHits);
    expect(keywordHits.map(({ record, score }) => [record.content, score])).toEqual([
      // Re-pinned: equal scores are ordered by a hash of the content, not by insertion order.
      [REPEATED, 7.5], [DEDUPLICATED, 7.5]
    ]);
    expect(keywordHits.every((hit) => hit.signals === undefined)).toBe(true);
    const exactHits = await store.search(query(REPEATED, { mode: "exact", includeDiagnostics: true }));
    expect(phraseRows(exactHits)).toEqual([[REPEATED, 3, true]]);
    expect(exactHits[0]?.signals?.mode).toBe("exact");
  });

  it("H4: shares the phrase signal between in-memory and file stores", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-hybrid-phrase-"));
    try {
      const filePath = join(directory, "records.json");
      const memory = new InMemoryMemoryStore(OPTIONS);
      const file = new FileMemoryStore(filePath, OPTIONS);
      await seed(memory, [DEDUPLICATED, REPEATED]);
      await seed(file, [DEDUPLICATED, REPEATED]);
      const ask = query(REPEATED, { mode: "hybrid" });
      const memoryHits = await memory.search(ask);
      const project = (hits: MemorySearchResult[]) => hits.map(({ record, ...hit }) => ({ ...hit, content: record.content }));
      const fileHits = await file.search(ask);
      expect(project(fileHits)).toEqual(project(memoryHits));
      expect(phraseRows(fileHits)).toEqual([
        [REPEATED, 7.300000000000001, true], [DEDUPLICATED, 5.800000000000001, false]
      ]);
      expect(project(await new FileMemoryStore(filePath, OPTIONS).search(ask))).toEqual(project(memoryHits));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([false, true])("H5: retains the walk's L3 keyword ranking (reverse=%s)", async (reverse) => {
    const high = "copper badge drawer seven";
    const low = "copper plate shelf nine";
    const store = new InMemoryMemoryStore(OPTIONS);
    await seed(store, reverse ? [low, high] : [high, low]);
    const ask = query("copper badge");
    const hits = await store.search(ask);
    expect(hits.map(({ record, score }) => [record.content, score])).toEqual([[high, 5.5], [low, 3.5]]);
    expect(await store.search(ask)).toEqual(hits);
  });
});
