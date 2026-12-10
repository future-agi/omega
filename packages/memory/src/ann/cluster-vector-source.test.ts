import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cosineSimilarity, memoryRecordEmbeddingText, type MemoryEmbedder, type MemoryEmbedding } from "../embedding.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryRecord } from "../types.js";

import { createClusterIndexVectorSource } from "./cluster-vector-source.js";

type SourceModule = { readonly createClusterIndexVectorSource: typeof createClusterIndexVectorSource };
async function load(): Promise<SourceModule> {
  return { createClusterIndexVectorSource };
}

const WORDS = ["invoice", "reminder", "garden", "rocket", "violin", "harbour", "pepper", "lantern", "meadow", "copper"];

function records(size: number): MemoryRecord[] {
  return Array.from({ length: size }, (_, i) => ({
    id: `rec-${String(i).padStart(4, "0")}`,
    scope: "workspace" as const,
    workspaceId: "w",
    // Every 11th record repeats one text, so identical vectors (cosine ties) exist in every subset.
    content: i % 11 === 0 ? "invoice reminder garden" : `${WORDS[i % 10]} ${WORDS[(i * 7) % 10]} ${WORDS[(i * 3) % 10]} note ${i}`,
    tags: i % 4 === 0 ? ["finance"] : [],
    importance: 0.5,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  }));
}

function counting(inner: MemoryEmbedder): { embedder: MemoryEmbedder; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    embedder: { id: inner.id!, embed: (text, kind) => { calls.push(`${kind}:${text}`); return inner.embed(text, kind); } }
  };
}

async function indexed(mod: SourceModule, data: readonly MemoryRecord[], options: Record<string, unknown> = {}) {
  const embedder = createForgeEmbedder();
  const source = mod.createClusterIndexVectorSource({ embedder, ...options });
  for (const record of data) source.add(record.id, embedder.embed(memoryRecordEmbeddingText(record), "document") as number[]);
  source.rebuild();
  return source;
}

function byId(a: string, b: string): number {
  return a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0);
}

function scoreBytes(score: number): number[] {
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setFloat64(0, score, false);
  return Array.from(new Uint8Array(buffer));
}

const query = (text: string) => ({ text, scopes: ["workspace" as const], workspaceId: "w", limit: 10, retrieval: { mode: "hybrid" as const } });

describe("createClusterIndexVectorSource (opt-in vector source over the exact cluster index)", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });

  it("below minAdmitted the source declines and InMemoryMemoryStore search bytes equal the no-source store", async () => {
    const mod = await load();
    const data = records(40);
    const sourceEmbedder = counting(createForgeEmbedder());
    const source = await indexed(mod, data, { minAdmitted: 1000, embedder: sourceEmbedder.embedder });
    const withSource = counting(createForgeEmbedder());
    const without = counting(createForgeEmbedder());
    const on = new InMemoryMemoryStore({ embedder: withSource.embedder, vectorSource: source });
    const off = new InMemoryMemoryStore({ embedder: without.embedder });
    for (const store of [on, off]) await store.importPortableState({ records: data, blocks: [], links: [], operations: [] });
    expect(await source.vectorSearch({ text: "invoice", recordIds: data.map((r) => r.id), scopes: [] })).toBeUndefined();
    for (const text of ["invoice reminder", "violin harbour note", "copper"]) {
      const a = await on.search(query(text));
      const b = await off.search(query(text));
      expect(a.length).toBeGreaterThan(0);
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    }
    expect(withSource.calls).toStrictEqual(without.calls);
    expect(sourceEmbedder.calls).toStrictEqual([]); // the gate declines before any embedder call
    expect(on.describe().capabilities.vectorSearch).toBe(true);
    expect(off.describe().capabilities.vectorSearch).toBe(false);
  });

  it("above the gate the returned match ids equal the exact cosine top-k over the admitted ids, ties included", async () => {
    const mod = await load();
    const data = records(400);
    const embedder = createForgeEmbedder();
    const source = await indexed(mod, data, { minAdmitted: 4, candidateLimit: 5, clusterCount: 12 });
    const admitted = data.filter((_, i) => i % 3 !== 1);
    const vectors = new Map(data.map((r) => [r.id, embedder.embed(memoryRecordEmbeddingText(r), "document") as number[]]));
    for (const [text, limit, k] of [["invoice reminder garden", 3, 5], ["violin copper", undefined, 5], ["meadow lantern note 7", 12, 12]] as const) {
      const response = await source.vectorSearch({ text, recordIds: admitted.map((r) => r.id), scopes: ["workspace"], ...(limit !== undefined ? { limit } : {}) });
      const queryEmbedding = embedder.embed(text, "query") as number[];
      const expected = admitted.map((r) => ({ id: r.id, score: cosineSimilarity(queryEmbedding, vectors.get(r.id)!) }))
        .sort((a, b) => b.score - a.score || byId(a.id, b.id)).slice(0, k);
      expect(response).toBeDefined();
      expect(response!.embedderId).toBe(embedder.id);
      expect(JSON.stringify(response!.queryEmbedding)).toBe(JSON.stringify(queryEmbedding));
      expect(response!.matches.map((m) => m.id)).toStrictEqual(expected.map((e) => e.id));
      expect(JSON.stringify(response!.matches.map((m) => m.vector))).toBe(JSON.stringify(expected.map((e) => vectors.get(e.id))));
      const rescored = response!.matches.map((m) => scoreBytes(cosineSimilarity(response!.queryEmbedding, m.vector)));
      expect(rescored).toStrictEqual(expected.map((e) => scoreBytes(e.score)));
    }
    // The tie case actually reaches the head: the repeated text scores identically.
    const head = (await source.vectorSearch({ text: "invoice reminder garden", recordIds: admitted.map((r) => r.id), scopes: [] }))!;
    expect(head.matches[0]!.vector).toStrictEqual(head.matches[1]!.vector);
    expect(byId(head.matches[0]!.id, head.matches[1]!.id)).toBeLessThan(0);
  });

  it("an admitted id missing from the source makes it decline", async () => {
    const mod = await load();
    const data = records(30);
    const inner = counting(createForgeEmbedder());
    const source = mod.createClusterIndexVectorSource({ embedder: inner.embedder, minAdmitted: 2 });
    for (const record of data) source.add(record.id, createForgeEmbedder().embed(record.content) as number[]);
    source.rebuild();
    const ids = data.map((r) => r.id);
    expect(await source.vectorSearch({ text: "invoice", recordIds: [...ids, "rec-unindexed"], scopes: [] })).toBeUndefined();
    expect(source.remove("rec-0003")).toBe(true);
    expect(source.size).toBe(29);
    expect(await source.vectorSearch({ text: "invoice", recordIds: ids, scopes: [] })).toBeUndefined();
    expect(inner.calls).toStrictEqual([]);
    expect(await source.vectorSearch({ text: "invoice", recordIds: ids.filter((id) => id !== "rec-0003"), scopes: [] })).toBeDefined();
  });

  it("a degraded or empty query embedding makes the source decline", async () => {
    const mod = await load();
    const data = records(30);
    const forge = createForgeEmbedder();
    const degraded: MemoryEmbedder = {
      id: "degraded",
      embed: (text) => forge.embed(text),
      embedMany: async (texts) => texts.map((text): MemoryEmbedding => ({ vector: forge.embed(text) as number[], degraded: true }))
    };
    const empty: MemoryEmbedder = { id: "empty", embed: () => [] };
    const wrongDimension: MemoryEmbedder = { id: "wide", embed: (text) => createForgeEmbedder(16).embed(text) };
    const nonFinite: MemoryEmbedder = { id: "nan", embed: () => [NaN, 0, 0, 0, 0, 0, 0, 0] };
    const throwing: MemoryEmbedder = { id: "throws", embed: () => { throw new Error("provider down"); } };
    const sparse: MemoryEmbedder = { id: "sparse", embed: (text) => { const v = forge.embed(text) as number[]; delete v[3]; return v; } };
    for (const embedder of [degraded, empty, wrongDimension, nonFinite, throwing, sparse]) {
      const source = mod.createClusterIndexVectorSource({ embedder, minAdmitted: 2 });
      for (const record of data) source.add(record.id, forge.embed(memoryRecordEmbeddingText(record)) as number[]);
      source.rebuild();
      await expect(source.vectorSearch({ text: "invoice", recordIds: data.map((r) => r.id), scopes: [] }), embedder.id).resolves.toBeUndefined();
    }
    // The store then runs its in-process leg: identical bytes to a store with no source (deterministic embedder).
    const source = mod.createClusterIndexVectorSource({ embedder: degraded, minAdmitted: 2 });
    for (const record of data) source.add(record.id, forge.embed(memoryRecordEmbeddingText(record)) as number[]);
    const on = new InMemoryMemoryStore({ embedder: degraded, vectorSource: source });
    const off = new InMemoryMemoryStore({ embedder: degraded });
    for (const store of [on, off]) await store.importPortableState({ records: data, blocks: [], links: [], operations: [] });
    expect(JSON.stringify(await on.search(query("invoice reminder")))).toBe(JSON.stringify(await off.search(query("invoice reminder"))));
  });

  it("an admitted id removed, or the indexed dimensions changed, while the query embedding is pending makes it decline", async () => {
    const mod = await load();
    const data = records(30);
    const forge = createForgeEmbedder();
    const ids = data.map((r) => r.id);
    /**
     * The query embedding resolves only when the test says so: the index can change during the await. `started`
     * settles when embed is called (a promise, never a microtask spin, so a search that declines before embedding
     * fails on the test timeout instead of hanging the worker).
     */
    function deferred() {
      let called!: (resolve: (vector: number[]) => void) => void;
      const started = new Promise<(vector: number[]) => void>((resolve) => { called = resolve; });
      const embedder: MemoryEmbedder = { id: "deferred", embed: () => new Promise<number[]>((resolve) => { called(resolve); }) };
      return { embedder, started: () => started };
    }
    const build = (embedder: MemoryEmbedder) => {
      const source = mod.createClusterIndexVectorSource({ embedder, minAdmitted: 2 });
      for (const record of data) source.add(record.id, forge.embed(memoryRecordEmbeddingText(record)) as number[]);
      source.rebuild();
      return source;
    };
    const queryVector = forge.embed("invoice", "query") as number[];
    // Control: with nothing changed during the await, the same search answers.
    const control = deferred();
    const steady = build(control.embedder);
    const answered = steady.vectorSearch({ text: "invoice", recordIds: ids, scopes: [] });
    (await control.started())(queryVector);
    expect(await answered).toBeDefined();
    // An admitted id removed while the embedding is pending.
    const removal = deferred();
    const removed = build(removal.embedder);
    const pendingRemoval = removed.vectorSearch({ text: "invoice", recordIds: ids, scopes: [] });
    const resolveRemoval = await removal.started();
    expect(removed.remove("rec-0003")).toBe(true);
    resolveRemoval(queryVector);
    expect(await pendingRemoval).toBeUndefined();
    // Every admitted id re-added at other dimensions while the embedding is pending. The query keeps the dimensions
    // the search started with, so only the recheck after the await sees the change (the index would refuse the query).
    const redimension = deferred();
    const rebuilt = build(redimension.embedder);
    const pendingRedimension = rebuilt.vectorSearch({ text: "invoice", recordIds: ids, scopes: [] });
    const resolveRedimension = await redimension.started();
    for (const id of ids) rebuilt.remove(id);
    rebuilt.rebuild();
    for (const id of ids) rebuilt.add(id, [1, ids.indexOf(id) + 1]);
    rebuilt.rebuild();
    resolveRedimension(queryVector);
    expect(await pendingRedimension).toBeUndefined();
  });

  it("an all-zero query embedding makes the source decline", async () => {
    const mod = await load();
    const data = records(30);
    const forge = createForgeEmbedder();
    const dimensions = (forge.embed("x") as number[]).length;
    const zero: MemoryEmbedder = { id: "zero", embed: () => new Array<number>(dimensions).fill(0) };
    const negativeZero: MemoryEmbedder = { id: "negative-zero", embed: () => new Array<number>(dimensions).fill(-0) };
    for (const embedder of [zero, negativeZero]) {
      const source = mod.createClusterIndexVectorSource({ embedder, minAdmitted: 2 });
      for (const record of data) source.add(record.id, forge.embed(memoryRecordEmbeddingText(record)) as number[]);
      source.rebuild();
      await expect(source.vectorSearch({ text: "invoice", recordIds: data.map((r) => r.id), scopes: [] }), embedder.id).resolves.toBeUndefined();
    }
  });

  it("matches carry copies of the indexed raw vectors, and later caller mutation does not leak in", async () => {
    const mod = await load();
    const source = mod.createClusterIndexVectorSource({ embedder: createForgeEmbedder(2) as MemoryEmbedder, minAdmitted: 1 });
    const vector = [3, 4];
    source.add("a", vector);
    source.add("b", [0, 1]);
    vector[0] = -100;
    const first = (await source.vectorSearch({ text: "x", recordIds: ["a", "b"], scopes: [] }))!;
    const a = first.matches.find((m) => m.id === "a")!;
    expect(a.vector).toStrictEqual([3, 4]);
    (a.vector as number[])[1] = -100;
    (first.queryEmbedding as number[])[0] = 99;
    const second = (await source.vectorSearch({ text: "x", recordIds: ["a", "b"], scopes: [] }))!;
    expect(second.matches.find((m) => m.id === "a")!.vector).toStrictEqual([3, 4]);
    expect(second.queryEmbedding).toStrictEqual(createForgeEmbedder(2).embed("x"));
    // The returned copy is the own-data vector the index ranked, not whatever an iterator yields.
    const lying = [0, 1];
    Object.defineProperty(lying, Symbol.iterator, { value: function* () { yield 1; yield 0; } });
    source.add("c", lying);
    const ranked = (await source.vectorSearch({ text: "x", recordIds: ["a", "b", "c"], scopes: [] }))!;
    expect(ranked.matches.find((m) => m.id === "c")!.vector).toStrictEqual([0, 1]);
    source.remove("c");
    expect(() => source.add("bad", [1, NaN])).toThrow(TypeError);
    expect(() => source.add("bad", [1, 0, 0])).toThrow(RangeError);
    expect(source.size).toBe(2);
  });

  it("inherited or accessor options are ignored; invalid own options throw RangeError", async () => {
    const mod = await load();
    const embedder = createForgeEmbedder();
    let getterCalls = 0;
    const inherited = Object.assign(Object.create({ minAdmitted: 0, candidateLimit: -1, clusterCount: 0, iterations: 0, id: 5 }), { embedder });
    const accessor = Object.defineProperty({ embedder }, "minAdmitted", { get() { getterCalls += 1; return 0; }, enumerable: true });
    for (const options of [inherited, accessor]) {
      const source = mod.createClusterIndexVectorSource(options);
      expect(source.id).toBe(embedder.id);
      source.add("only", [1, 0, 0, 0, 0, 0, 0, 0]);
      // The default gate (2048) still applies: one admitted id declines.
      expect(await source.vectorSearch({ text: "q", recordIds: ["only"], scopes: [] })).toBeUndefined();
    }
    expect(getterCalls).toBe(0);
    expect(() => mod.createClusterIndexVectorSource(Object.create({ embedder }))).toThrow(TypeError);
    for (const bad of [{ minAdmitted: 0 }, { minAdmitted: 1.5 }, { minAdmitted: "3" }, { candidateLimit: -1 }, { clusterCount: 0 }, { iterations: NaN }, { id: 5 }]) {
      expect(() => mod.createClusterIndexVectorSource({ embedder, ...bad } as never), JSON.stringify(bad)).toThrow(RangeError);
    }
    expect(mod.createClusterIndexVectorSource({ embedder, id: "mine" }).id).toBe("mine");
  });

  it("lastSearch belongs to the latest call and each response carries its own stats, so overlapping searches cannot overwrite each other", async () => {
    const mod = await load();
    const data = records(30);
    const ids = data.map((r) => r.id);
    const forge = createForgeEmbedder();
    const build = (embedder: MemoryEmbedder) => {
      const source = mod.createClusterIndexVectorSource({ embedder, minAdmitted: 2, candidateLimit: 5 });
      for (const record of data) source.add(record.id, forge.embed(memoryRecordEmbeddingText(record)) as number[]);
      source.rebuild();
      return source;
    };
    // Order 1: A (bounded) waits for its query embedding, B (latest) declines below the gate, then A finishes.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held = true;
    const slow: MemoryEmbedder = { id: "slow", embed: async (text) => { if (held) { held = false; await gate; } return forge.embed(text) as number[]; } };
    const first = build(slow);
    const a = first.vectorSearch({ text: "invoice", recordIds: ids, scopes: [], limit: 3 });
    expect(await first.vectorSearch({ text: "invoice", recordIds: ids.slice(0, 1), scopes: [] })).toBeUndefined();
    release();
    const answerA = await a;
    expect(answerA).toBeDefined();
    expect(first.lastSearch).toBeUndefined(); // the latest call declined
    const statsA = (answerA as unknown as { indexStats?: { scanned: number; total: number; clustersVisited: number } }).indexStats;
    expect(statsA).toBeDefined();
    expect(statsA!.total).toBe(ids.length);
    // Order 2: A (older) declines after the latest call B has stored its stats; B's stay.
    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
    let heldB = true;
    const dimensionFlip: MemoryEmbedder = { id: "flip", embed: async (text) => { if (heldB) { heldB = false; await gateB; return [1, 0, 0]; } return forge.embed(text) as number[]; } };
    const second = build(dimensionFlip);
    const older = second.vectorSearch({ text: "invoice", recordIds: ids, scopes: [], limit: 3 });
    const newer = await second.vectorSearch({ text: "invoice", recordIds: ids, scopes: [], limit: 3 });
    expect(newer).toBeDefined();
    const newerStats = second.lastSearch;
    expect(newerStats).toBeDefined();
    releaseB();
    expect(await older).toBeUndefined(); // wrong dimension: declined after its await
    expect(second.lastSearch).toStrictEqual(newerStats);
  });
});
