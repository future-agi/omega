import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryEmbedding, MemoryEmbeddingKind } from "@omega/memory/machinery";
import { createFailSoftEmbedder } from "./fail-soft-embedder.js";
import { EmbeddingSendRefusal, sendEmbeddingRequest, type EmbedCallOptions } from "./embedder-pre-send-gate.js";

// Dynamic loading deliberately keeps RED failures attached to individual test names.
let api: typeof import("./cached-embedder.js");
beforeEach(async () => { const modulePath = "./cached-embedder.js"; api = await import(modulePath); });
const vector = (text: string): number[] => [text.length, 1];
function provider(id = "fixture:model", dimensions = 2) {
  const embedMany = vi.fn(async (texts: readonly string[], _kind?: MemoryEmbeddingKind, _call?: EmbedCallOptions): Promise<MemoryEmbedding[]> =>
    texts.map(text => ({ vector: Array.from({ length: dimensions }, (_, i) => i === 0 ? text.length : 1) })));
  const embedBatch = vi.fn(async (texts: readonly string[]) => texts.map(vector));
  const embed = vi.fn(vector);
  return { id, dimensions, embed, embedBatch, embedMany };
}
function wrap(p = provider(), store = new api.InMemoryEmbeddingCacheStore()) {
  return { p, store, cached: api.withEmbeddingCache(p, store, { namespace: "fixture" }) };
}

// An own getter can delete later slots while a boundary is copying the array.
function truncating<T>(first: T, second: T): T[] {
  const values = [first, second];
  Object.defineProperty(values, 0, { get() { values.length = 1; return first; } });
  return values;
}

describe("withEmbeddingCache", () => {
  it.each(["embed", "embedBatch", "embedMany"] as const)("honors an own hook added during preparation through %s", async method => {
    const call: { beforeSend?: () => void } = {};
    const refusal = new EmbeddingSendRefusal("late admission refusal");
    const hook = vi.fn(function (this: unknown) { expect(this).toBe(call); throw refusal; });
    const fetcher = vi.fn(async () => new Response("{}"));
    const p = createFailSoftEmbedder({ id: "fixture", dimensions: 2, maxBatch: 1, asymmetric: true, label: "fixture", request: async (texts, _kind, forwarded) => {
      await Promise.resolve(); // Stand in for credentials/request preparation.
      call.beforeSend = hook;
      await sendEmbeddingRequest(fetcher, forwarded, "https://fixture.invalid", {});
      return texts.map(vector);
    } });
    const store = new api.InMemoryEmbeddingCacheStore();
    const set = vi.spyOn(store, "mset");
    const cached = api.withEmbeddingCache(p, store, { namespace: "n" });
    const result = method === "embed" ? cached.embed("a", undefined, call) : cached[method]!(["a"], undefined, call);
    await expect(result).rejects.toBe(refusal);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(fetcher).not.toHaveBeenCalled(); expect(set).not.toHaveBeenCalled();
  });

  it("preserves Proxy namespace descriptors without accepting inherited options", async () => {
    const get = vi.fn(() => "trap namespace");
    const store = new api.InMemoryEmbeddingCacheStore();
    const a = provider(), b = provider();
    const options = new Proxy({ namespace: "tenant-a" }, { get });
    await api.withEmbeddingCache(a, store, options).embed("a");
    await api.withEmbeddingCache(b, store, { namespace: "tenant-a" }).embed("a");
    expect(b.embedMany).not.toHaveBeenCalled();
    const other = provider();
    await api.withEmbeddingCache(other, store, { namespace: "trap namespace" }).embed("a");
    expect(other.embedMany).toHaveBeenCalledTimes(1);
    expect(() => api.withEmbeddingCache(provider(), store, new Proxy(Object.create({ namespace: "inherited" }), { get }))).toThrow();
    expect(get).not.toHaveBeenCalled();
  });

  it("preserves Proxy vector and degradation descriptors without accepting inherited annotations", async () => {
    const get = vi.fn((_target: object, key: PropertyKey) => key === "vector" ? [9, 9] : false);
    const p = provider();
    p.embedMany.mockResolvedValue([new Proxy({ vector: [1, 1], degraded: true }, { get })]);
    const { cached, store } = wrap(p); const set = vi.spyOn(store, "mset");
    expect(await cached.embedMany!(["a"])).toEqual([{ vector: [1, 1], degraded: true }]);
    await cached.embed("a");
    expect(p.embedMany).toHaveBeenCalledTimes(2); expect(set).not.toHaveBeenCalled();
    p.embedMany.mockResolvedValue([new Proxy(Object.create({ vector: [1, 1] }), { get })]);
    await expect(cached.embed("b")).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });

  it("treats a cached vector truncated by its own getter as a miss", async () => {
    const p = provider();
    const store = { mget: async () => [truncating(9, 9)], mset: vi.fn(async () => {}) };
    const cached = api.withEmbeddingCache(p, store, { namespace: "n" });
    expect(await cached.embed("a")).toEqual([1, 1]);
    expect(p.embedMany).toHaveBeenCalledTimes(1); expect(store.mset).toHaveBeenCalledTimes(1);
  });

  it("rejects a provider vector truncated by its own getter without writes", async () => {
    const p = provider(); p.embedMany.mockResolvedValue([{ vector: truncating(1, 1) }]);
    const { cached, store } = wrap(p); const set = vi.spyOn(store, "mset");
    await expect(cached.embed("a")).rejects.toThrow("invalid embedding");
    expect(set).not.toHaveBeenCalled();
  });

  it("rejects texts truncated by an own getter before provider or cache access", async () => {
    const { cached, p, store } = wrap(); const get = vi.spyOn(store, "mget");
    await expect(cached.embedBatch(truncating("a", "b"))).rejects.toThrow("dense string array");
    expect(p.embedMany).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled();
  });
  it("hits skip provider across embed, embedBatch and embedMany", async () => {
    const { p, cached } = wrap();
    expect(cached.id).toBe(p.id);
    expect(cached.dimensions).toBe(2);
    expect(await cached.embed("a")).toEqual([1, 1]);
    expect(await cached.embedBatch(["a"])).toEqual([[1, 1]]);
    expect(await cached.embedMany!(["a"])).toEqual([{ vector: [1, 1] }]);
    expect(p.embedMany).toHaveBeenCalledTimes(1);
    expect(p.embedBatch).not.toHaveBeenCalled();
    expect(p.embed).not.toHaveBeenCalled();
  });

  it("sends only partial misses in one ordered batch", async () => {
    const { p, cached } = wrap();
    await cached.embed("old");
    expect(await cached.embedBatch(["long", "old", "x", "old"])).toEqual([[4, 1], [3, 1], [1, 1], [3, 1]]);
    expect(p.embedMany).toHaveBeenLastCalledWith(["long", "x"], undefined, undefined);
    expect(p.embedMany).toHaveBeenCalledTimes(2);
  });

  it("isolates namespace, model identity, dimensions and retrieval kind", async () => {
    const store = new api.InMemoryEmbeddingCacheStore();
    const a = provider();
    const cached = api.withEmbeddingCache(a, store, { namespace: "n", cacheQueries: true });
    for (const kind of [undefined, "document", "query"] as const) await cached.embed("x", kind);
    expect(a.embedMany).toHaveBeenCalledTimes(3);
    for (const [p, namespace] of [[provider(), "other"], [provider("other"), "n"], [provider(a.id, 3), "n"]] as const) {
      await api.withEmbeddingCache(p, store, { namespace }).embed("x");
      expect(p.embedMany).toHaveBeenCalledTimes(1);
    }
    const same = provider();
    await api.withEmbeddingCache(same, store, { namespace: "n" }).embed("x");
    expect(same.embedMany).not.toHaveBeenCalled();
  });

  it("uses unambiguous SHA256 keys without plaintext, including lone surrogates", async () => {
    const keys: string[] = [];
    const store = { mget: vi.fn(async (k: readonly string[]) => { keys.push(...k); return k.map(() => undefined); }), mset: vi.fn(async () => {}) };
    for (const [namespace, id, text] of [["a:b", "c", "d"], ["a", "b:c", "d"], ["a", "b", "\ud800"], ["a", "b", "\ud801"]]) {
      await api.withEmbeddingCache(provider(id), store, { namespace: namespace! }).embed(text!);
    }
    expect(new Set(keys).size).toBe(4);
    expect(keys.every(key => /^[a-f0-9]{64}$/.test(key))).toBe(true);
  });

  it("does not share incompatible anonymous models", async () => {
    const store = new api.InMemoryEmbeddingCacheStore();
    const a = provider(), b = provider();
    Reflect.deleteProperty(a, "id"); Reflect.deleteProperty(b, "id");
    await api.withEmbeddingCache(a, store, { namespace: "n" }).embed("a");
    const cached = api.withEmbeddingCache(b, store, { namespace: "n" });
    expect(cached.id).toBeUndefined();
    await cached.embed("a");
    expect(b.embedMany).toHaveBeenCalledTimes(1);
  });

  it("bypasses query cache by default and enables it explicitly", async () => {
    const { p, store, cached } = wrap();
    const get = vi.spyOn(store, "mget"), set = vi.spyOn(store, "mset");
    await cached.embed("a", "query"); await cached.embed("a", "query");
    expect(p.embedMany).toHaveBeenCalledTimes(2);
    expect(get).not.toHaveBeenCalled(); expect(set).not.toHaveBeenCalled();
    const enabled = api.withEmbeddingCache(p, store, { namespace: "fixture", cacheQueries: true });
    await enabled.embed("a", "query"); await enabled.embed("a", "query");
    expect(p.embedMany).toHaveBeenCalledTimes(3);
  });

  it("never persists real fail-soft fallbacks and retries recovery", async () => {
    let failed = true;
    const request = vi.fn(async (texts: readonly string[]) => { if (failed) throw new Error("offline fixture"); return texts.map(vector); });
    const p = createFailSoftEmbedder({ id: "fixture", dimensions: 2, maxBatch: 1, asymmetric: true, label: "fixture", request });
    const store = new api.InMemoryEmbeddingCacheStore();
    const set = vi.spyOn(store, "mset");
    const cached = api.withEmbeddingCache(p, store, { namespace: "n" });
    expect((await cached.embedMany!(["a"]))[0]?.degraded).toBe(true);
    await cached.embedBatch(["a"]);
    expect(set).not.toHaveBeenCalled(); expect(request).toHaveBeenCalledTimes(2);
    failed = false;
    expect(await cached.embedMany!(["a"])).toEqual([{ vector: [1, 1] }]);
    await cached.embed("a");
    expect(request).toHaveBeenCalledTimes(3); expect(set).toHaveBeenCalledTimes(1);
  });

  it("persists only authoritative members of a mixed annotated batch", async () => {
    const p = provider();
    p.embedMany.mockResolvedValueOnce([{ vector: [1, 1] }, { vector: [2, 1], degraded: true }]);
    const { cached } = wrap(p);
    await cached.embedBatch(["a", "bb"]); await cached.embedBatch(["a", "bb"]);
    expect(p.embedMany).toHaveBeenLastCalledWith(["bb"], undefined, undefined);
  });

  it("uses one embedBatch without annotations but never persists unannotated vectors", async () => {
    const p = provider(); Reflect.deleteProperty(p, "embedMany");
    const { cached, store } = wrap(p);
    const set = vi.spyOn(store, "mset");
    expect(cached.embedMany).toBeUndefined();
    await cached.embedBatch(["a", "bb"]); await cached.embed("a");
    expect(p.embedBatch).toHaveBeenCalledTimes(2); expect(p.embed).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it("copies provider, store and returned vectors including duplicates", async () => {
    const source = [1, 1];
    const p = provider(); p.embedMany.mockResolvedValue([{ vector: source }, { vector: source }]);
    let stored: number[] | undefined;
    const store = { mget: async (keys: readonly string[]) => keys.map(() => stored), mset: async (entries: readonly [string, number[]][]) => { stored = entries[0]![1]; } };
    const cached = api.withEmbeddingCache(p, store, { namespace: "n" });
    const first = await cached.embedBatch(["a", "a"]);
    source[0] = 9; first[0]![0] = 8;
    expect(first[1]).toEqual([1, 1]); expect(stored).toEqual([1, 1]);
    const hit = await cached.embedBatch(["a", "a"]); hit[0]![0] = 7;
    expect(hit[1]).toEqual([1, 1]); expect(stored).toEqual([1, 1]);
  });

  it.each([[9], [NaN, 1], [Infinity, 1], new Array<number>(2)].map(bad => [bad] as const))("treats invalid cached vector %j as a miss and overwrites", async bad => {
    let stored = bad;
    const store = { mget: async () => [stored], mset: async (entries: readonly [string, number[]][]) => { stored = entries[0]![1]; } };
    const p = provider(); const cached = api.withEmbeddingCache(p, store, { namespace: "n" });
    expect(await cached.embed("a")).toEqual([1, 1]); expect(stored).toEqual([1, 1]);
    expect(p.embedMany).toHaveBeenCalledTimes(1);
  });

  it.each([[9], [NaN, 1], new Array<number>(2)].map(bad => [bad] as const))("rejects invalid provider vector %j without cache writes", async bad => {
    const p = provider(); p.embedMany.mockResolvedValue([{ vector: bad }]);
    const { cached, store } = wrap(p); const set = vi.spyOn(store, "mset");
    await expect(cached.embed("a")).rejects.toThrow(); expect(set).not.toHaveBeenCalled();
  });

  it("rejects sparse and misaligned provider batches without partial writes", async () => {
    const p = provider(); const { cached, store } = wrap(p); const set = vi.spyOn(store, "mset");
    p.embedMany.mockResolvedValueOnce(new Array<MemoryEmbedding>(1));
    await expect(cached.embed("a")).rejects.toThrow();
    p.embedMany.mockResolvedValueOnce([{ vector: [1, 1] }]);
    await expect(cached.embedBatch(["a", "b"])).rejects.toThrow();
    expect(set).not.toHaveBeenCalled();
  });

  it("ignores inherited options, identity and caller gate controls", async () => {
    const p = provider();
    const inherited = vi.fn(() => { throw new Error("inherited gate"); });
    const options = Object.assign(Object.create({ cacheQueries: true }), { namespace: "n" });
    const cached = api.withEmbeddingCache(p, new api.InMemoryEmbeddingCacheStore(), options);
    await cached.embed("a", "query", Object.create({ beforeSend: inherited }));
    await cached.embed("a", "query");
    expect(p.embedMany).toHaveBeenCalledTimes(2); expect(inherited).not.toHaveBeenCalled();
    const call = p.embedMany.mock.calls[0]?.[2];
    expect(call?.beforeSend).toBeTypeOf("function");
    expect(() => call!.beforeSend!()).not.toThrow(); expect(inherited).not.toHaveBeenCalled();
    expect(() => api.withEmbeddingCache(p, new api.InMemoryEmbeddingCacheStore(), Object.create({ namespace: "n" }))).toThrow();
    Reflect.deleteProperty(p, "id"); Object.setPrototypeOf(p, { id: "inherited" });
    expect(api.withEmbeddingCache(p, new api.InMemoryEmbeddingCacheStore(), { namespace: "n" }).id).toBeUndefined();
  });

  it("rejects inherited text and vector slots without reading them", async () => {
    const getter = vi.fn(() => "a"); const texts = new Array<string>(1);
    Object.setPrototypeOf(texts, Object.create(Array.prototype, { 0: { get: getter } }));
    const { cached, p } = wrap();
    await expect(cached.embedBatch(texts)).rejects.toThrow(); expect(getter).not.toHaveBeenCalled();
    const v = new Array<number>(2); v[1] = 1;
    Object.setPrototypeOf(v, Object.create(Array.prototype, { 0: { get: getter } }));
    p.embedMany.mockResolvedValue([{ vector: v }]);
    await expect(cached.embed("a")).rejects.toThrow(); expect(getter).not.toHaveBeenCalled();
  });

  it("does not trust inherited annotation fields or cache slots", async () => {
    const p = provider(); p.embedMany.mockResolvedValue([Object.create({ vector: [1, 1] }) as MemoryEmbedding]);
    const { cached } = wrap(p);
    await expect(cached.embed("a")).rejects.toThrow();
    const values = new Array<number[] | undefined>(1);
    Object.setPrototypeOf(values, Object.create(Array.prototype, { 0: { value: [8, 8] } }));
    const store = { mget: async () => values, mset: vi.fn(async () => {}) };
    const good = provider(); await api.withEmbeddingCache(good, store, { namespace: "n" }).embed("a");
    expect(good.embedMany).toHaveBeenCalledTimes(1);
  });

  it("defers own gate getters until send and retains callback receiver", async () => {
    const events: string[] = [];
    const p = createFailSoftEmbedder({ id: "fixture", dimensions: 2, maxBatch: 1, asymmetric: true, label: "fixture", request: async (texts, _kind, call) => {
      events.push("prepared");
      await sendEmbeddingRequest(async () => new Response("{}"), call, "https://fixture.invalid", {});
      return texts.map(vector);
    } });
    const cached = api.withEmbeddingCache(p, new api.InMemoryEmbeddingCacheStore(), { namespace: "n" });
    const cause = new Error("getter refusal");
    const throwing = { get beforeSend(): () => void { events.push("getter"); throw cause; } };
    await expect(cached.embed("a", undefined, throwing)).rejects.toMatchObject({ cause });
    expect(events).toEqual(["prepared", "getter"]);
    let receiver: unknown;
    const call = { beforeSend() { receiver = this; } };
    await cached.embed("a", undefined, call); expect(receiver).toBe(call);
    events.length = 0;
    await cached.embed("a", undefined, throwing); expect(events).toEqual([]);
  });

  it.each(["embed", "embedBatch", "embedMany"] as const)("forwards gate at physical request only through %s and preserves refusal identity", async method => {
    const events: string[] = [];
    const fetcher = vi.fn(async () => new Response("{}"));
    const p = createFailSoftEmbedder({ id: "fixture", dimensions: 2, maxBatch: 1, asymmetric: true, label: "fixture", request: async (texts, _kind, call) => {
      await Promise.resolve(); events.push("prepared");
      await sendEmbeddingRequest(fetcher, call, "https://fixture.invalid", {});
      return texts.map(vector);
    } });
    const cached = api.withEmbeddingCache(p, new api.InMemoryEmbeddingCacheStore(), { namespace: "n" });
    const invoke = (text: string, call: EmbedCallOptions) => method === "embed" ? cached.embed(text, undefined, call) : cached[method]!([text], undefined, call);
    const refusal = new EmbeddingSendRefusal("fixture refusal");
    const gate = vi.fn(() => { events.push("gate"); throw refusal; });
    await expect(invoke("a", { beforeSend: gate })).rejects.toBe(refusal);
    expect(events).toEqual(["prepared", "gate"]); expect(fetcher).not.toHaveBeenCalled();
    await invoke("a", {});
    await invoke("a", { beforeSend: gate });
    await cached.embedBatch([], undefined, { beforeSend: gate });
    await cached.embedMany!([], undefined, { beforeSend: gate });
    await invoke(" ", { beforeSend: gate });
    expect(gate).toHaveBeenCalledTimes(1); expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("InMemoryEmbeddingCacheStore", () => {
  it("rejects vectors truncated by an own getter without partial writes", async () => {
    const store = new api.InMemoryEmbeddingCacheStore();
    await expect(store.mset([["good", [1, 1]], ["bad", truncating(2, 2)]])).rejects.toThrow();
    expect(await store.mget(["good", "bad"])).toEqual([undefined, undefined]);
  });

  it("rejects entries truncated by an own getter without partial writes", async () => {
    const store = new api.InMemoryEmbeddingCacheStore();
    await expect(store.mset(truncating<[string, number[]]>(["a", [1]], ["b", [2]]))).rejects.toThrow();
    expect(await store.mget(["a", "b"])).toEqual([undefined, undefined]);
  });

  it("copies Proxy array lengths and slots from descriptors", async () => {
    const get = vi.fn(() => 0);
    const store = new api.InMemoryEmbeddingCacheStore();
    const values = new Proxy([1, 2], { get });
    const entries = new Proxy<[string, number[]][]>([["a", values]], { get });
    await store.mset(entries);
    expect(await store.mget(new Proxy(["a"], { get }))).toEqual([[1, 2]]);
    expect(get).not.toHaveBeenCalled();
  });

  it("copies mset inputs and each mget result independently", async () => {
    const store = new api.InMemoryEmbeddingCacheStore(); const input = [1, 2];
    await store.mset([["a", input]]); input[0] = 9;
    const got = await store.mget(["a", "a", "missing"]); got[0]![0] = 8;
    expect(got[1]).toEqual([1, 2]); expect(got[2]).toBeUndefined();
    expect(await store.mget(["a"])).toEqual([[1, 2]]);
  });

  it("evicts least recently used entries and refreshes on get and overwrite", async () => {
    const store = new api.InMemoryEmbeddingCacheStore({ maxEntries: 2 });
    await store.mset([["a", [1]], ["b", [2]]]); await store.mget(["a"]); await store.mset([["c", [3]]]);
    expect(await store.mget(["b"])).toEqual([undefined]);
    await store.mset([["a", [4]], ["d", [5]]]);
    expect(await store.mget(["c", "a", "d"])).toEqual([undefined, [4], [5]]);
  });

  it("supports zero capacity, validates bounds, and ignores inherited maxEntries", async () => {
    const zero = new api.InMemoryEmbeddingCacheStore({ maxEntries: 0 }); await zero.mset([["a", [1]]]);
    expect(await zero.mget(["a"])).toEqual([undefined]);
    for (const maxEntries of [-1, 1.5, NaN, Infinity]) expect(() => new api.InMemoryEmbeddingCacheStore({ maxEntries })).toThrow();
    const store = new api.InMemoryEmbeddingCacheStore(Object.create({ maxEntries: 0 })); await store.mset([["a", [1]]]);
    expect(await store.mget(["a"])).toEqual([[1]]);
  });

  it("rejects sparse keys, entry tuples and vectors", async () => {
    const store = new api.InMemoryEmbeddingCacheStore();
    await expect(store.mget(new Array<string>(1))).rejects.toThrow();
    await expect(store.mset(new Array<[string, number[]]>(1))).rejects.toThrow();
    await expect(store.mset([["a", new Array<number>(2)]])).rejects.toThrow();
  });

  it("supports custom store class prototype methods with receiver binding", async () => {
    class CustomStore {
      values = new Map<string, number[]>();
      async mget(keys: readonly string[]) { return keys.map(key => this.values.get(key)); }
      async mset(entries: readonly [string, number[]][]) { for (const [key, value] of entries) this.values.set(key, value); }
    }
    const p = provider(); const cached = api.withEmbeddingCache(p, new CustomStore(), { namespace: "n" });
    await cached.embed("a"); await cached.embed("a"); expect(p.embedMany).toHaveBeenCalledTimes(1);
  });
});
