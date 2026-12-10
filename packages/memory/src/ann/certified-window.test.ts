import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cosineSimilarity, memoryRecordEmbeddingText, type MemoryEmbedder } from "../embedding.js";
import type { MemoryVectorSearchRequest, MemoryVectorSource } from "../memory-vector-capability.js";
import { FileMemoryStore, InMemoryMemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

import { createClusterIndexVectorSource, type ClusterIndexVectorSource } from "./cluster-vector-source.js";

// Deterministic planted-cluster fixtures (not provider embeddings): ~100 separated directions in 16 dimensions.
const DIMENSIONS = 16;
function direction(seed: number): number[] {
  let state = (seed * 2654435761 + 12345) >>> 0;
  const raw = Array.from({ length: DIMENSIONS }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 31 - 1;
  });
  const norm = Math.hypot(...raw);
  return raw.map((value) => value / norm);
}
function hash(text: string): number {
  let value = 2166136261;
  for (const char of text) value = Math.imul(value ^ char.charCodeAt(0), 16777619) >>> 0;
  return value;
}
/** `cK` points at direction K, `mK` at its opposite; no such token points at direction 9999. Documents carry a small jitter (none for `echo`). */
function plant(text: string, kind: string | undefined): number[] {
  const positive = /\bc(\d+)\b/.exec(text), negative = /\bm(\d+)\b/.exec(text);
  const base = positive !== null ? direction(Number(positive[1])) : negative !== null ? direction(Number(negative[1])).map((v) => -v) : direction(9999);
  if (kind !== "document" || /\becho\b/.test(text)) return base;
  const jitter = direction(hash(text));
  const mixed = base.map((value, i) => value + 0.05 * jitter[i]!);
  const norm = Math.hypot(...mixed);
  return mixed.map((value) => value / norm);
}
function plantedEmbedder(calls?: string[]): MemoryEmbedder {
  return { id: "planted-16", embed: (text, kind) => { calls?.push(`${kind}:${text}`); return plant(text, kind); } };
}

const stamp = "2026-01-01T00:00:00.000Z";
function record(id: string, content: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return { id, scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5, createdAt: stamp, updatedAt: stamp, ...extra };
}
/** ~3000 records in 100 directions (30 each), five records with one repeated text, and a few unrelated ones. */
function plantedRecords(count = 3000): MemoryRecord[] {
  const out: MemoryRecord[] = [];
  for (let i = 0; i < count; i += 1) out.push(record(`rec-${String(i).padStart(5, "0")}`, i % 600 === 599 ? "c3 shared note" : `c${i % 100} item${i}`));
  return out;
}

interface Counted { readonly source: MemoryVectorSource; readonly requests: MemoryVectorSearchRequest[]; readonly index: ClusterIndexVectorSource }
function counted(index: ClusterIndexVectorSource, wrap?: (response: unknown) => unknown): Counted {
  const requests: MemoryVectorSearchRequest[] = [];
  const source: MemoryVectorSource = {
    ...(index.id !== undefined ? { id: index.id } : {}),
    vectorSearch: async (request) => {
      requests.push(request);
      const response = await index.vectorSearch(request);
      return (wrap === undefined ? response : wrap(response)) as typeof response;
    }
  };
  return { source, requests, index };
}
const exhaustive = (c: Counted) => c.requests.filter((request) => request.exhaustive === true);
const bounded = (c: Counted) => c.requests.filter((request) => request.exhaustive !== true);

interface World { readonly on: InstanceType<typeof InMemoryMemoryStore>; readonly off: InstanceType<typeof InMemoryMemoryStore>; readonly c: Counted; readonly storeCalls: string[] }
async function world(data: readonly MemoryRecord[], options: { wrap?: (response: unknown) => unknown; sourceOptions?: Record<string, unknown>; storeOptions?: Record<string, unknown> } = {}): Promise<World> {
  const index = createClusterIndexVectorSource({ embedder: plantedEmbedder(), minAdmitted: 1024, candidateLimit: 64, ...options.sourceOptions });
  for (const item of data) index.add(item.id, plant(memoryRecordEmbeddingText(item), "document"));
  index.rebuild();
  const c = counted(index, options.wrap);
  const storeCalls: string[] = [];
  const on = new InMemoryMemoryStore({ embedder: plantedEmbedder(storeCalls), vectorSource: c.source, ...options.storeOptions });
  const off = new InMemoryMemoryStore({ embedder: plantedEmbedder(), ...options.storeOptions });
  for (const store of [on, off]) await store.importPortableState({ records: [...data], blocks: [], links: [], operations: [] });
  return { on, off, c, storeCalls };
}
const ask = (text: string, retrieval?: Record<string, unknown>, limit = 10) => ({
  text, scopes: ["workspace" as const], workspaceId: "w", limit, ...(retrieval !== undefined ? { retrieval } : {})
});
const same = (a: unknown, b: unknown) => expect(JSON.stringify(a)).toBe(JSON.stringify(b));

describe("a vector index serves recall only with results proven equal to the full scan", { timeout: 60_000 }, () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });

  it("a proven window serves bytes equal to the no-source store and scans fewer vectors than the index holds", async () => {
    for (const retrieval of [{ strategy: "off" }, undefined] as const) {
      const w = await world(plantedRecords());
      const a = await w.on.search(ask("c7 probe", retrieval));
      expect(w.c.index.lastSearch).toBeDefined();
      expect(w.c.index.lastSearch!.scanned).toBeLessThan(w.c.index.lastSearch!.total);
      expect(exhaustive(w.c)).toHaveLength(0);
      expect(bounded(w.c)).toHaveLength(1);
      expect(w.storeCalls.filter((call) => call.startsWith("document:"))).toStrictEqual([]);
      const b = await w.off.search(ask("c7 probe", retrieval));
      expect(a).toHaveLength(10);
      same(a, b);
    }
  });

  it("a strong keyword match outside the cosine window fails the proof and still serves bytes equal to the no-source store", async () => {
    const terms = Array.from({ length: 24 }, (_, i) => `kw${i}`);
    const data = [...plantedRecords(), record("rec-keyword", terms.join(" "))];
    const w = await world(data);
    const a = await w.on.search(ask(`c7 ${terms.join(" ")}`, undefined, 40));
    expect(exhaustive(w.c)).toHaveLength(1);
    same(a, await w.off.search(ask(`c7 ${terms.join(" ")}`, undefined, 40)));
  });

  it("fewer admitted results than the window depth falls back unless no left-out record can be admitted", async () => {
    // Opposite directions: left-out records have a negative cosine, so they cannot be admitted and the window is proven.
    const opposite = [...plantedRecords(1100).map((item, i) => (i % 100 === 7 ? item : { ...item, content: `m7 item${i}` }))];
    const proven = await world(opposite);
    const a = await proven.on.search(ask("c7 probe", undefined, 50));
    expect(proven.c.index.lastSearch).toBeDefined();
    expect(exhaustive(proven.c)).toHaveLength(0);
    expect(a.length).toBeGreaterThan(0);
    expect(a.length).toBeLessThan(50);
    same(a, await proven.off.search(ask("c7 probe", undefined, 50)));
    // A source that states a bound for a short window: left-out records with a positive cosine could still be admitted.
    const short = await world(plantedRecords(), { wrap: (response) => {
      const typed = response as { queryEmbedding: number[]; matches: { id: string; vector: number[] }[] };
      const kept = typed.matches.slice(0, 20);
      return { ...typed, matches: kept, unreturnedCosineBound: cosineSimilarity(typed.queryEmbedding, kept[19]!.vector) };
    } });
    const b = await short.on.search(ask("c7 probe", undefined, 40));
    expect(exhaustive(short.c)).toHaveLength(1);
    same(b, await short.off.search(ask("c7 probe", undefined, 40)));
  });

  it("a tie at the window edge between a returned and a left-out record falls back", async () => {
    const echoes = Array.from({ length: 70 }, (_, i) => record(`echo-${String(i).padStart(3, "0")}`, "c5 echo"));
    const w = await world([...plantedRecords(), ...echoes]);
    const a = await w.on.search(ask("c5 echo"));
    expect(exhaustive(w.c)).toHaveLength(1);
    same(a, await w.off.search(ask("c5 echo")));
  });

  it("the cluster source states the bound as its last returned cosine and omits it when it returns every admitted id", async () => {
    const data = plantedRecords(40);
    const ids = data.map((item) => item.id);
    const build = (candidateLimit: number) => {
      const index = createClusterIndexVectorSource({ embedder: plantedEmbedder(), minAdmitted: 2, candidateLimit });
      for (const item of data) index.add(item.id, plant(memoryRecordEmbeddingText(item), "document"));
      index.rebuild();
      return index;
    };
    const partial = await build(5).vectorSearch({ text: "c7 probe", recordIds: ids, scopes: [], limit: 3 });
    expect(partial!.matches).toHaveLength(5);
    expect(partial!.unreturnedCosineBound).toBe(cosineSimilarity(partial!.queryEmbedding, partial!.matches[4]!.vector));
    const whole = await build(100).vectorSearch({ text: "c7 probe", recordIds: ids, scopes: [], limit: 3 });
    expect(whole!.matches).toHaveLength(40);
    expect(Object.hasOwn(whole!, "unreturnedCosineBound")).toBe(false);
    const index = build(5);
    expect(index.lastSearch).toBeUndefined();
    const all = await index.vectorSearch({ text: "c7 probe", recordIds: ids, scopes: [], exhaustive: true });
    expect(all!.matches.map((match) => match.id).sort()).toStrictEqual([...ids].sort());
    expect(Object.hasOwn(all!, "unreturnedCosineBound")).toBe(false);
    expect(index.lastSearch).toBeDefined();
    expect(await index.vectorSearch({ text: "c7 probe", recordIds: ids.slice(0, 1), scopes: [] })).toBeUndefined(); // below the gate
    expect(index.lastSearch).toBeUndefined();
  });

  it("each non-prefix option falls back and serves bytes equal to the no-source store", async () => {
    const text = "c7 probe";
    const factSource = record("turn-1", "c9 ledger talk with Ada", { kind: "episodic", metadata: { source: { version: "conversation-raw/v1", conversationId: "c", sessionId: "s", turnId: "t1", turnIndex: 1,
      speaker: "Ada", role: "user", coordinateSystem: "stored-record", originalSpan: { start: 0, end: 23 } } } });
    const factRecord = record("fact-1", "c7 Ada used probe glaze", { kind: "semantic", metadata: { fact: { version: "conversation-fact/v1", subjectId: "person:ada", assertionStatus: "asserted",
      sourceRecordIds: ["turn-1"], sourceTurnIds: [], sourceSpans: [{ recordId: "turn-1", turnId: "t1", start: 0, end: 23, quote: "c9 ledger talk with Ada", coordinateSystem: "stored-record" }] } } });
    const data = [...plantedRecords(), factSource, factRecord];
    const stubSelector = { id: "stub", select: async () => ({ text: "" }) };
    // Keyed rows carry an own key off the allowlist: the store asks for every vector once, before any bounded request.
    // The selector row is keyed too (`answerTimeSelection` is what enables a configured selector).
    const rows: readonly (readonly [string, Record<string, unknown>, Record<string, unknown>?])[] = [
      ["rankFusion", { rankFusion: true }], ["legInterleave", { legInterleave: true }], ["joinCompletion", { joinCompletion: true }],
      ["replyPromotion", { replyPromotion: true }], ["gistRescue", { gistRescue: true }], ["factSourceFusion", { factSourceFusion: true }],
      ["supersessionOrder", { supersessionOrder: true }], ["factAugmentedKey", { factAugmentedKey: true }],
      ["stub selector", { answerTimeSelection: true }, { selector: stubSelector }]
    ];
    for (const [name, retrieval, storeOptions] of rows) {
      const w = await world(data, storeOptions === undefined ? {} : { storeOptions });
      const a = await w.on.search(ask(text, retrieval, 10));
      expect(exhaustive(w.c), name).toHaveLength(1);
      expect(bounded(w.c), name).toHaveLength(0);
      same(a, await w.off.search(ask(text, retrieval, 10)));
    }
    // A coverage strategy is read by the scorer, so the bounded window is asked for first and then declined.
    const coverage = await world(data);
    const covered = await coverage.on.search(ask(text, { strategy: "aggregate" }, 10));
    expect(exhaustive(coverage.c)).toHaveLength(1);
    expect(bounded(coverage.c)).toHaveLength(1);
    expect(coverage.c.requests[0]!.exhaustive).toBeUndefined();
    same(covered, await coverage.off.search(ask(text, { strategy: "aggregate" }, 10)));
    // minScore is on the allowlist: the window is proven.
    const scored = await world(data);
    const served = await scored.on.search(ask(text, { minScore: 5 }, 10));
    expect(scored.c.index.lastSearch).toBeDefined();
    expect(exhaustive(scored.c)).toHaveLength(0);
    same(served, await scored.off.search(ask(text, { minScore: 5 }, 10)));
  });

  it("with fact-source fusion active a bounded window is not certified: the exhaustive retry runs and the rows equal the no-source store's", async () => {
    const text = "c7 probe";
    const factSource = record("turn-1", "c9 ledger talk with Ada", { kind: "episodic", metadata: { source: { version: "conversation-raw/v1", conversationId: "c", sessionId: "s", turnId: "t1", turnIndex: 1,
      speaker: "Ada", role: "user", coordinateSystem: "stored-record", originalSpan: { start: 0, end: 23 } } } });
    const factRecord = record("fact-1", "c7 Ada used probe glaze", { kind: "semantic", metadata: { fact: { version: "conversation-fact/v1", subjectId: "person:ada", assertionStatus: "asserted",
      sourceRecordIds: ["turn-1"], sourceTurnIds: [], sourceSpans: [{ recordId: "turn-1", turnId: "t1", start: 0, end: 23, quote: "c9 ledger talk with Ada", coordinateSystem: "stored-record" }] } } });
    const data = [...plantedRecords(), factSource, factRecord];
    const fused = { mode: "hybrid", factSourceFusion: true };
    const w = await world(data);
    const a = await w.on.search(ask(text, fused, 10));
    expect(exhaustive(w.c)).toHaveLength(1);
    same(a, await w.off.search(ask(text, fused, 10)));
    // Control: the same query with fusion off keeps the certified window and scans fewer vectors than the index holds.
    const control = await world(data);
    const b = await control.on.search(ask(text, { mode: "hybrid" }, 10));
    expect(exhaustive(control.c)).toHaveLength(0);
    expect(control.c.index.lastSearch!.scanned).toBeLessThan(control.c.index.lastSearch!.total);
    same(b, await control.off.search(ask(text, { mode: "hybrid" }, 10)));
  });

  it("FileMemoryStore serves the same proven bytes as the no-source FileMemoryStore", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "certified-window-"));
    try {
      const data = plantedRecords();
      const index = createClusterIndexVectorSource({ embedder: plantedEmbedder(), minAdmitted: 1024, candidateLimit: 64 });
      for (const item of data) index.add(item.id, plant(memoryRecordEmbeddingText(item), "document"));
      index.rebuild();
      const c = counted(index);
      const on = new FileMemoryStore(path.join(dir, "on.json"), { embedder: plantedEmbedder(), vectorSource: c.source });
      const off = new FileMemoryStore(path.join(dir, "off.json"), { embedder: plantedEmbedder() });
      for (const store of [on, off]) await store.importPortableState({ records: [...data], blocks: [], links: [], operations: [] });
      const a = await on.search(ask("c7 probe"));
      expect(index.lastSearch).toBeDefined();
      expect(index.lastSearch!.scanned).toBeLessThan(index.lastSearch!.total);
      expect(exhaustive(c)).toHaveLength(0);
      same(a, await off.search(ask("c7 probe")));
      const b = await on.search(ask("c7 probe", { rankFusion: true }));
      expect(exhaustive(c)).toHaveLength(1);
      same(b, await off.search(ask("c7 probe", { rankFusion: true })));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe("review fixes", () => {
    it("a source that states no bound keeps its answer when the caller's query is keyed off the allowlist", async () => {
      for (const retrieval of [{ recencyWeight: 1 }, { replyPromotion: true }, { contextKeys: true }] as const) {
        const data = plantedRecords();
        const index = createClusterIndexVectorSource({ embedder: plantedEmbedder(), minAdmitted: 1024, candidateLimit: 64 });
        for (const item of data) index.add(item.id, plant(memoryRecordEmbeddingText(item), "document"));
        index.rebuild();
        const requests: MemoryVectorSearchRequest[] = [];
        // A third-party source: a top-k that ignores `exhaustive` and states no bound.
        const source: MemoryVectorSource = {
          id: "planted-16",
          vectorSearch: async (request) => {
            requests.push(request);
            const { exhaustive: _ignored, ...plain } = request;
            const response = await index.vectorSearch(plain);
            if (response === undefined) return undefined;
            const { unreturnedCosineBound: _bound, ...rest } = response;
            return rest;
          }
        };
        const storeCalls: string[] = [];
        const store = new InMemoryMemoryStore({ embedder: plantedEmbedder(storeCalls), vectorSource: source });
        await store.importPortableState({ records: [...data], blocks: [], links: [], operations: [] });
        const rows = await store.search(ask("c7 probe", retrieval));
        expect(rows).toHaveLength(10);
        expect(requests, JSON.stringify(retrieval)).toHaveLength(1);
        expect(storeCalls.filter((call) => call.startsWith("document:")), JSON.stringify(retrieval)).toStrictEqual([]);
      }
    });

    it("an inherited stage switch behind strategy off declines the gate and serves bytes equal to the no-source store", async () => {
      const inherited = () => Object.assign(Object.create({ replyPromotion: true }), { strategy: "off" }) as Record<string, unknown>;
      const mod = await import("./certified-window.js");
      expect(mod.memoryRetrievalAllowsCertifiedWindow(inherited())).toBe(false);
      expect(mod.memoryRetrievalAllowsCertifiedWindow(Object.assign(Object.create(null), { strategy: "off" }))).toBe(true);
      expect(mod.memoryRetrievalAllowsCertifiedWindow({ strategy: "off" })).toBe(true);
      expect(mod.memoryRetrievalAllowsCertifiedWindow(Object.assign(Object.create(Object.create(null)), { strategy: "off" }))).toBe(false);
      class Options { strategy = "off"; }
      expect(mod.memoryRetrievalAllowsCertifiedWindow(new Options())).toBe(false);
      const w = await world(plantedRecords());
      const a = await w.on.search(ask("c7 probe", inherited()));
      expect(exhaustive(w.c)).toHaveLength(1);
      expect(bounded(w.c)).toHaveLength(0);
      same(a, await w.off.search(ask("c7 probe", inherited())));
    });

    it("a non-finite embedding weight or term does not prove the window", async () => {
      const mod = await import("./certified-window.js");
      const decay = () => 0;
      for (const [weight, bound] of [[Number.NaN, 0.5], [Number.NaN, 0], [Number.POSITIVE_INFINITY, 0], [Number.POSITIVE_INFINITY, 0.5], [0.5, Number.NaN]] as const) {
        const upper = mod.memoryLeftOutUpperBound(1, 0, weight, bound, decay);
        expect(upper !== undefined && !(upper < 100), `${weight} ${bound}`).toBe(true);
        expect(mod.memoryCertifiedWindowProven({
          stagesAreIdentity: true, window: [{ score: 100, hasVector: true }], limit: 1, rows: 1, maxLeftOutUpperBound: upper, minScore: 0
        }), `${weight} ${bound}`).toBe(false);
      }
      expect(mod.memoryLeftOutUpperBound(1, 0, 0.5, 0.5, () => Number.NaN)).toSatisfy((upper: number | undefined) => upper !== undefined && !(upper < 100));
      expect(mod.memoryLeftOutUpperBound(1, 0, 0, 0.5, decay)).toBeUndefined();
      expect(mod.memoryLeftOutUpperBound(1, 0, 0.5, -1, decay)).toBeUndefined();
      const w = await world(plantedRecords(), { storeOptions: { embeddingWeight: Number.NaN } });
      const a = await w.on.search(ask("c7 probe"));
      expect(exhaustive(w.c)).toHaveLength(1);
      same(a, await w.off.search(ask("c7 probe")));
    });
  });

  describe("review fixes, round 2", () => {
    it("a short exhaustive retry reply that states no bound does not replace the in-process full pass", async () => {
      const terms = Array.from({ length: 24 }, (_, i) => `kw${i}`);
      const data = [...plantedRecords(), record("rec-keyword", terms.join(" "))];
      // The first call is bounded and fails the proof (a strong keyword record sits outside the cosine window). The
      // retry reply follows exhaustive but one admitted id has left the index: it returns what it holds, with no bound.
      const w = await world(data, { wrap: undefined });
      const original = w.c.source.vectorSearch.bind(w.c.source);
      const source: MemoryVectorSource = {
        id: "planted-16",
        vectorSearch: async (request) => {
          const response = await original(request);
          if (response === undefined || request.exhaustive !== true) return response;
          const { unreturnedCosineBound: _bound, ...rest } = response;
          return { ...rest, matches: rest.matches.filter((match) => match.id !== "rec-00007") };
        }
      };
      const storeCalls: string[] = [];
      const on = new InMemoryMemoryStore({ embedder: plantedEmbedder(storeCalls), vectorSource: source });
      await on.importPortableState({ records: [...data], blocks: [], links: [], operations: [] });
      const text = `c7 ${terms.join(" ")}`;
      const a = await on.search(ask(text, undefined, 40));
      expect(storeCalls.filter((call) => call.startsWith("document:")).length).toBeGreaterThan(0); // the in-process leg ranked
      same(a, await w.off.search(ask(text, undefined, 40)));
    });
    it("a Proxy retrieval object declines the gate and serves bytes equal to the no-source store", async () => {
      const mod = await import("./certified-window.js");
      const getTrap = () => new Proxy({ strategy: "off" } as Record<string, unknown>, { get: (target, key) => (key === "replyPromotion" ? true : target[key as string]) });
      const protoTrap = () => new Proxy(Object.assign(Object.create({ replyPromotion: true }), { strategy: "off" }) as Record<string, unknown>, { getPrototypeOf: () => Object.prototype });
      expect(mod.memoryRetrievalAllowsCertifiedWindow(getTrap())).toBe(false);
      expect(mod.memoryRetrievalAllowsCertifiedWindow(protoTrap())).toBe(false);
      expect(mod.memoryRetrievalAllowsCertifiedWindow({ strategy: "off" })).toBe(true);
      for (const make of [getTrap, protoTrap]) {
        const w = await world(plantedRecords());
        const a = await w.on.search(ask("c7 probe", make()));
        expect(exhaustive(w.c)).toHaveLength(1);
        expect(bounded(w.c)).toHaveLength(0);
        same(a, await w.off.search(ask("c7 probe", make())));
      }
    });
    it("a negative infinite embedding weight does not prove the window", async () => {
      const mod = await import("./certified-window.js");
      for (const weight of [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, Number.NaN]) {
        const upper = mod.memoryLeftOutUpperBound(1, 0, weight, 0.2, () => 0);
        expect(upper !== undefined && !(upper < 100), String(weight)).toBe(true);
        expect(mod.memoryCertifiedWindowProven({
          stagesAreIdentity: true, window: [{ score: 100, hasVector: true }], limit: 1, rows: 1, maxLeftOutUpperBound: upper, minScore: 0
        }), String(weight)).toBe(false);
      }
      expect(mod.memoryLeftOutUpperBound(1, 0, 0, 0.2, () => 0)).toBeUndefined();
      expect(mod.memoryLeftOutUpperBound(1, 0, -0.5, 0.2, () => 0)).toBeUndefined(); // finite and non-positive: nothing is added
      const w = await world(plantedRecords(), { storeOptions: { embeddingWeight: Number.NEGATIVE_INFINITY } });
      const a = await w.on.search(ask("c7 probe"));
      expect(exhaustive(w.c)).toHaveLength(1);
      same(a, await w.off.search(ask("c7 probe")));
    });
  });

  describe("controls", () => {
    it("an unlisted retrieval key declines the proof and serves equal bytes", async () => {
      const w = await world(plantedRecords());
      const retrieval = { unlistedOption: true } as Record<string, unknown>;
      const a = await w.on.search(ask("c7 probe", retrieval));
      expect(exhaustive(w.c)).toHaveLength(1);
      same(a, await w.off.search(ask("c7 probe", retrieval)));
    });

    it("a caller-bound query with minScore declines the proof", async () => {
      const w = await world(plantedRecords());
      const bound = { text: "Did I probe c7", scopes: ["workspace" as const], workspaceId: "w", ownerId: "owner-1", limit: 10, retrieval: { minScore: 1, predicatePairRecall: true } };
      const a = await w.on.search(bound);
      expect(exhaustive(w.c)).toHaveLength(1);
      same(a, await w.off.search(bound));
      const mod = await import("./certified-window.js");
      const input = { stagesAreIdentity: true, window: [{ score: 9, hasVector: true }], limit: 1, rows: 1, maxLeftOutUpperBound: 1, minScore: 0 };
      expect(mod.memoryCertifiedWindowProven({ ...input, boundCaller: "owner-1" })).toBe(false);
      expect(mod.memoryCertifiedWindowProven(input)).toBe(true);
    });

    it("a malformed, accessor or non-finite bound is ignored and results match behaviour at T", async () => {
      const bad: readonly [string, (response: unknown) => unknown][] = [
        ["a string", (r) => ({ ...(r as object), unreturnedCosineBound: "0.1" })],
        ["NaN", (r) => ({ ...(r as object), unreturnedCosineBound: Number.NaN })],
        ["Infinity", (r) => ({ ...(r as object), unreturnedCosineBound: Number.POSITIVE_INFINITY })],
        ["an accessor", (r) => Object.defineProperty({ ...(r as object) }, "unreturnedCosineBound", { get: () => 0.1, enumerable: true })],
        ["an inherited value", (r) => Object.assign(Object.create({ unreturnedCosineBound: 0.1 }), r)]
      ];
      for (const [, wrap] of bad) {
        const w = await world(plantedRecords(), { wrap });
        const a = await w.on.search(ask("c7 probe"));
        expect(exhaustive(w.c)).toHaveLength(0);
        expect(bounded(w.c)).toHaveLength(1);
        expect(a).toHaveLength(10);
      }
    });

    it("a bounded source that returns a foreign id still has it dropped", async () => {
      const w = await world(plantedRecords(), { wrap: (response) => {
        const typed = response as { matches: { id: string; vector: number[] }[] };
        return { ...typed, matches: [...typed.matches, { id: "foreign-record", vector: typed.matches[0]!.vector }] };
      } });
      const a = await w.on.search(ask("c7 probe"));
      expect(a.map((row) => row.record.id)).not.toContain("foreign-record");
      expect(a).toHaveLength(10);
    });

    it("a source with no bound behaves exactly as at T", async () => {
      const w = await world(plantedRecords(), { wrap: (response) => {
        const { unreturnedCosineBound: _bound, ...rest } = response as { unreturnedCosineBound?: number };
        return rest;
      } });
      await w.on.search(ask("c7 probe"));
      expect(exhaustive(w.c)).toHaveLength(0);
      expect(bounded(w.c)).toHaveLength(1);
    });
  });
});
