/**
 * The bounded per-store selection cache. `selectionCache` ships ON: a store with a fingerprinted selector and no
 * `selectionCache` option gets its own cache, bounded by an LRU entry cap, and a record's delete or update drops
 * every entry whose candidates included it. An own data `selectionCache: false` turns it off.
 *
 * The module is imported per test so that, on a build without the bounded cache, every test fails by its own name.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import type { MemorySelectionRequest, MemorySelector } from "./memory-selection.js";

type Module = typeof import("./memory-selection-cache.js");
let mod: Module;
beforeEach(async () => { mod = await import("./memory-selection-cache.js"); });

/** A fingerprinted selector that names a different single candidate on each call, as a noisy model would. */
function noisy(extra: Partial<MemorySelector> = {}): MemorySelector & { calls: number } {
  const state = {
    id: "noisy-fp", fingerprint: "noisy-fp-1", calls: 0, ...extra,
    async select(request: MemorySelectionRequest) {
      state.calls += 1;
      return { text: `[${request.candidates[(state.calls - 1) % request.candidates.length]!.id}]` };
    }
  };
  return state as MemorySelector & { calls: number };
}
const QUERY = { scopes: ["workspace" as const], workspaceId: "w", text: "settlement ledger", limit: 2, retrieval: { answerTimeSelection: true } };
const seed = async (store: { put(input: never): Promise<unknown> }, count = 6) => {
  for (let index = 0; index < count; index += 1) await store.put({ scope: "workspace", workspaceId: "w", content: `orbit note ${index} about the settlement ledger`, tags: [], importance: 0.5 } as never);
};
const tagOf = (results: readonly { selection?: { selectionCache?: string } }[]): string | undefined => results[0]?.selection?.selectionCache;
const KEYS = (n: number): string[] => Array.from({ length: n }, (_, i) => `k${i}`);

describe("bounded selection cache", () => {
  it("a1 evicts the least recently used entry past its cap", async () => {
    const cache = mod.createBoundedSelectionCache({ maxEntries: 3 });
    for (const key of KEYS(4)) await cache.set(key, ["m1"], ["m1", "m2"]);
    expect(cache.size).toBe(3);
    expect(await cache.get("k0")).toBeUndefined();
    expect(await cache.get("k3")).toEqual(["m1"]);
  });

  it("a2 a hit refreshes recency", async () => {
    const cache = mod.createBoundedSelectionCache({ maxEntries: 3 });
    for (const key of KEYS(3)) await cache.set(key, ["m1"], ["m1"]);
    expect(await cache.get("k0")).toEqual(["m1"]);
    await cache.set("k3", ["m1"], ["m1"]);
    expect(await cache.get("k0")).toEqual(["m1"]);
    expect(await cache.get("k1")).toBeUndefined();
  });

  it("a3 has a finite default cap and rejects a cap that is not a positive integer", () => {
    expect(Number.isInteger(mod.DEFAULT_SELECTION_CACHE_ENTRIES) && mod.DEFAULT_SELECTION_CACHE_ENTRIES > 0).toBe(true);
    for (const maxEntries of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => mod.createBoundedSelectionCache({ maxEntries })).toThrow(RangeError);
  });

  it("b1 forget drops every entry whose candidate ids include the record, and only those", async () => {
    const cache = mod.createBoundedSelectionCache({ maxEntries: 10 });
    await cache.set("with-a", ["a"], ["a", "b"]);
    await cache.set("with-a-c", ["c"], ["a", "c"]);
    await cache.set("without-a", ["b"], ["b", "c"]);
    cache.forget("a");
    expect(cache.size).toBe(1);
    expect(await cache.get("with-a")).toBeUndefined();
    expect(await cache.get("with-a-c")).toBeUndefined();
    expect(await cache.get("without-a")).toEqual(["b"]);
  });

  it("b2 deleting a record in an in-memory store drops its cached entries", async () => {
    const cache = mod.createBoundedSelectionCache({ maxEntries: 10 });
    const store = new InMemoryMemoryStore({ selector: noisy(), selectionCache: cache } as never);
    await seed(store);
    const found = await store.search(QUERY);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cache.size).toBe(1);
    const victim = found[0]!.record;
    expect(await store.delete(victim.id)).toBe(true);
    expect(cache.size).toBe(0);
  });

  it("b3 deleting a record in a file store drops its cached entries", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selcache-lru-"));
    try {
      const cache = mod.createBoundedSelectionCache({ maxEntries: 10 });
      const store = new FileMemoryStore(join(directory, "memory.json"), { selector: noisy(), selectionCache: cache } as never);
      await seed(store);
      const found = await store.search(QUERY);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(cache.size).toBe(1);
      const victim = found[0]!.record;
      expect(await store.delete(victim.id)).toBe(true);
      expect(cache.size).toBe(0);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("b4 a custom cache with its own forget is told which record went", async () => {
    const forgotten: string[] = [];
    const store = new InMemoryMemoryStore({ selector: noisy(), selectionCache: { get: async () => undefined, set: async () => undefined, forget: (id: string) => { forgotten.push(id); } } } as never);
    await seed(store, 2);
    const victim = (await store.list("workspace"))[0]!;
    forgotten.length = 0;
    await store.delete(victim.id);
    expect(forgotten).toEqual([victim.id]);
  });
});

describe("selectionCache defaults ON per store", () => {
  it("c1 an in-memory store with no option makes one model call for two identical searches", async () => {
    const selector = noisy();
    const store = new InMemoryMemoryStore({ selector } as never);
    await seed(store);
    const first = await store.search(QUERY), second = await store.search(QUERY);
    expect(selector.calls).toBe(1);
    expect(second.map((r) => r.record.id)).toEqual(first.map((r) => r.record.id));
    expect([tagOf(first), tagOf(second)]).toEqual(["miss", "hit"]);
  });

  it("c2 a file store with no option makes one model call for two identical searches", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selcache-lru-"));
    try {
      const selector = noisy();
      const store = new FileMemoryStore(join(directory, "memory.json"), { selector } as never);
      await seed(store);
      const first = await store.search(QUERY), second = await store.search(QUERY);
      expect(selector.calls).toBe(1);
      expect([tagOf(first), tagOf(second)]).toEqual(["miss", "hit"]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("c3 the default cache is bounded: more distinct searches than the cap never grow it past the cap", async () => {
    const selector = noisy();
    const store = new InMemoryMemoryStore({ selector, selectionCache: mod.createBoundedSelectionCache({ maxEntries: 2 }) } as never);
    await seed(store);
    for (const text of ["settlement ledger", "orbit note", "ledger about", "note about the"]) await store.search({ ...QUERY, text });
    await store.search({ ...QUERY, text: "settlement ledger" });
    expect(selector.calls).toBe(5);
  });

  it("d own data selectionCache:false turns the cache off", async () => {
    const selector = noisy();
    const store = new InMemoryMemoryStore({ selector, selectionCache: false } as never);
    await seed(store);
    const first = await store.search(QUERY), second = await store.search(QUERY);
    expect(selector.calls).toBe(2);
    expect(first[0]?.selection).toBeDefined();
    expect(tagOf(first)).toBeUndefined();
    expect(tagOf(second)).toBeUndefined();
  });

  it("e an accessor or inherited selectionCache is absent: default ON, and the getter never runs", async () => {
    let touched = 0;
    const cache = mod.createInMemorySelectionCache();
    const inherited = Object.create({ selectionCache: false });
    const accessor = { get selectionCache() { touched += 1; return cache; } };
    for (const options of [inherited, accessor]) {
      const selector = noisy();
      Object.defineProperty(options, "selector", { value: selector, enumerable: true });
      const store = new InMemoryMemoryStore(options as never);
      await seed(store);
      await store.search(QUERY);
      const second = await store.search(QUERY);
      expect(selector.calls).toBe(1);
      expect(tagOf(second)).toBe("hit");
    }
    expect(touched).toBe(0);
  });

  it("f an anonymous selector, or one without a fingerprint, still bypasses the default cache", async () => {
    for (const extra of [{ id: undefined, fingerprint: undefined }, { fingerprint: undefined }]) {
      const selector = noisy(extra as Partial<MemorySelector>);
      const store = new InMemoryMemoryStore({ selector } as never);
      await seed(store);
      const first = await store.search(QUERY), second = await store.search(QUERY);
      expect(selector.calls).toBe(2);
      expect(first[0]?.selection).toBeDefined();
      expect([tagOf(first), tagOf(second)]).toEqual([undefined, undefined]);
    }
  });

  it("g two stores never share entries", async () => {
    const selector = noisy();
    const one = new InMemoryMemoryStore({ selector } as never), two = new InMemoryMemoryStore({ selector } as never);
    await seed(one); await seed(two);
    await one.search(QUERY);
    const other = await two.search(QUERY);
    expect(selector.calls).toBe(2);
    expect(tagOf(other)).toBe("miss");
  });

  it("h a content update to a candidate misses the cache", async () => {
    const selector = noisy();
    const store = new InMemoryMemoryStore({ selector } as never);
    await seed(store);
    await store.search(QUERY);
    const target = (await store.list("workspace"))[0]!;
    await store.update(target.id, { content: "orbit note changed about the settlement ledger" });
    const again = await store.search(QUERY);
    expect(selector.calls).toBe(2);
    expect(tagOf(again)).toBe("miss");
  });
});
