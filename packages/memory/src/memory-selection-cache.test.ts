import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { createModelMemorySelector } from "./memory-selection-model.js";
import type { MemorySelectionRequest, MemorySelector } from "./memory-selection.js";

type Module = typeof import("./memory-selection-cache.js");
let mod: Module;
// Imported per test so that, before the module exists, every test fails by its own name.
beforeEach(async () => {
  mod = await import("./memory-selection-cache.js");
});

/** A selector that names a different single candidate on each call, as a noisy model would. */
function noisySelector(): MemorySelector & { calls: number } {
  const state = {
    id: "noisy", calls: 0,
    async select(request: MemorySelectionRequest) {
      state.calls += 1;
      const pick = request.candidates[(state.calls - 1) % request.candidates.length]!;
      return { text: `[${pick.id}]` };
    }
  };
  return state;
}

// The cache acts only behind a store's dispatch gate, so these requests carry one; the bypass test builds one without.
const gate = { dispatchRetry: <T,>(call: () => Promise<T>) => call(), signal: new AbortController().signal };
const request = (texts: readonly string[], ids?: readonly string[]): MemorySelectionRequest => ({
  ...gate, query: "settlement ledger", limit: 1,
  candidates: texts.map((content, index) => ({ id: ids?.[index] ?? `m${index + 1}`, content }))
});

function memoryCache() {
  const data = new Map<string, readonly string[]>();
  return { data, gets: 0, sets: 0,
    get(key: string) { this.gets += 1; return Promise.resolve(data.get(key)); },
    set(key: string, ids: readonly string[]) { this.sets += 1; data.set(key, ids); return Promise.resolve(); } };
}

describe("selection cache", () => {
  it("ON: two identical calls give the same ids and the selector runs once", async () => {
    const inner = noisySelector();
    const selector = mod.withMemorySelectionCache(inner, mod.createInMemorySelectionCache());
    const first = await selector.select(request(["a", "b", "c"]));
    const second = await selector.select(request(["a", "b", "c"]));
    expect(inner.calls).toBe(1);
    expect(second.text).toBe(first.text);
    expect([first.selectionCache, second.selectionCache]).toEqual(["miss", "hit"]);
  });

  it("a candidate's text changes: miss, and the selector runs again", async () => {
    const inner = noisySelector();
    const selector = mod.withMemorySelectionCache(inner, mod.createInMemorySelectionCache());
    await selector.select(request(["a", "b", "c"]));
    const changed = await selector.select(request(["a", "B changed", "c"]));
    expect(inner.calls).toBe(2);
    expect(changed.selectionCache).toBe("miss");
  });

  it("candidate order changes: miss", async () => {
    const inner = noisySelector();
    const selector = mod.withMemorySelectionCache(inner, mod.createInMemorySelectionCache());
    await selector.select(request(["a", "b", "c"], ["x", "y", "z"]));
    await selector.select(request(["b", "a", "c"], ["y", "x", "z"]));
    expect(inner.calls).toBe(2);
  });

  it("a different query, limit or selector id is a miss", async () => {
    const cache = mod.createInMemorySelectionCache();
    const inner = noisySelector();
    const selector = mod.withMemorySelectionCache(inner, cache);
    await selector.select(request(["a", "b"]));
    await selector.select({ ...request(["a", "b"]), query: "other question" });
    await selector.select({ ...request(["a", "b"]), limit: 2 });
    const other = mod.withMemorySelectionCache({ ...inner, id: "other", select: inner.select }, cache);
    await other.select(request(["a", "b"]));
    expect(inner.calls).toBe(4);
  });

  it("a cached id removed from the candidates is treated as a miss", async () => {
    const cache = memoryCache();
    const inner = noisySelector();
    const selector = mod.withMemorySelectionCache(inner, cache);
    await selector.select(request(["a", "b", "c"]));
    const [key] = [...cache.data.keys()];
    cache.data.set(key!, ["gone"]);
    const again = await selector.select(request(["a", "b", "c"]));
    expect(inner.calls).toBe(2);
    expect(again.selectionCache).toBe("miss");
    expect(cache.data.get(key!)).not.toEqual(["gone"]);
  });

  it("a store that throws on get falls back to the selector and says so", async () => {
    const inner = noisySelector();
    const selector = mod.withMemorySelectionCache(inner, {
      get: () => Promise.reject(new Error("secret store detail")),
      set: () => Promise.resolve()
    });
    const reply = await selector.select(request(["a", "b"]));
    expect(inner.calls).toBe(1);
    expect(reply).toMatchObject({ selectionCache: "miss", selectionCacheError: "cache_get_failed" });
    expect(JSON.stringify(reply)).not.toContain("secret store detail");
  });

  it("a failed or empty selector reply is not cached", async () => {
    const cache = memoryCache();
    let calls = 0;
    const selector = mod.withMemorySelectionCache({ id: "failing", async select() { calls += 1; return { text: "", error: "provider_error" }; } }, cache);
    await selector.select(request(["a", "b"]));
    await selector.select(request(["a", "b"]));
    expect(calls).toBe(2);
    expect(cache.sets).toBe(0);
  });

  it("(control) a store with the option gives the same ids twice and calls the selector once; without it, every search calls it", async () => {
    const run = async (selectionCache: unknown) => {
      const inner = noisySelector();
      const s = new InMemoryMemoryStore({ selector: inner, ...(selectionCache === undefined ? {} : { selectionCache }) } as never);
      for (let index = 0; index < 8; index += 1) await s.put({ scope: "workspace", workspaceId: "w", content: `orbit note ${index} about the settlement ledger`, tags: [], importance: 0.5 });
      const query = { scopes: ["workspace" as const], workspaceId: "w", text: "settlement ledger", limit: 3, retrieval: { answerTimeSelection: true } };
      const a = await s.search(query);
      const b = await s.search(query);
      return { calls: inner.calls, a: a.map((r) => r.record.id), b: b.map((r) => r.record.id), evidence: [a[0]?.selection, b[0]?.selection] };
    };
    const off = await run(false);
    expect(off.calls).toBe(2);
    expect(off.evidence.every((e) => e !== undefined && !("selectionCache" in e))).toBe(true);
    const on = await run(mod.createInMemorySelectionCache());
    expect(on.calls).toBe(1);
    expect(on.b).toEqual(on.a);
    expect(on.evidence.map((e) => e?.selectionCache)).toEqual(["miss", "hit"]);
  });

  it("(control) an inherited or accessor selectionCache is absent and never invoked", async () => {
    let touched = 0;
    const cache = mod.createInMemorySelectionCache();
    const inherited = Object.create({ selectionCache: cache });
    const accessor = { get selectionCache() { touched += 1; return cache; } };
    for (const options of [inherited, accessor]) {
      const inner = noisySelector();
      Object.defineProperty(options, "selector", { value: inner, enumerable: true });
      const s = new InMemoryMemoryStore(options as never);
      for (let index = 0; index < 6; index += 1) await s.put({ scope: "workspace", workspaceId: "w", content: `orbit note ${index} about the settlement ledger`, tags: [], importance: 0.5 });
      const query = { scopes: ["workspace" as const], workspaceId: "w", text: "settlement ledger", limit: 2, retrieval: { answerTimeSelection: true } };
      await s.search(query);
      await s.search(query);
      expect(inner.calls).toBe(2);
    }
    expect(touched).toBe(0);
  });

  // r2 (lens CHANGES_REQUIRED on 7b4b3407): the cache must not move the first selector dispatch out of the caller's turn.
  const DELETE_QUERY = { scopes: ["workspace" as const], workspaceId: "w", text: "settlement ledger", limit: 2, retrieval: { answerTimeSelection: true } };
  const seedNotes = async (store: { put(input: never): Promise<unknown> }) => {
    for (let index = 0; index < 6; index += 1) await store.put({ scope: "workspace", workspaceId: "w", content: `orbit note ${index} about the settlement ledger`, tags: [], importance: 0.5 } as never);
  };
  /** A cache whose first get stays pending until `release`, so the test can change the store while a lookup waits. */
  function gatedCache() {
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; }), began = new Promise<void>((resolve) => { started = resolve; });
    return { release, began, get: async () => { started(); await gate; return undefined; }, set: async () => undefined };
  }
  function recordingSelector() {
    const prompts: string[][] = [];
    const selector: MemorySelector = { id: "recording", async select(request) { prompts.push(request.candidates.map((candidate) => candidate.content)); return { text: "[m1]" }; } };
    return { prompts, selector };
  }

  it("a record deleted while the cache lookup is pending never reaches the selector (in-memory store)", async () => {
    const { prompts, selector } = recordingSelector(), cache = gatedCache();
    const store = new InMemoryMemoryStore({ selector, selectionCache: cache } as never);
    await seedNotes(store);
    const victim = (await store.list("workspace")).find((record) => record.content.includes("orbit note 0"))!;
    const search = store.search(DELETE_QUERY);
    await cache.began;
    expect(await store.delete(victim.id)).toBe(true);
    cache.release();
    const results = await search;
    expect(prompts.flat().some((content) => content.includes("orbit note 0"))).toBe(false);
    expect(results.some((result) => result.record.id === victim.id)).toBe(false);
    expect(results[0]?.selection).toMatchObject({ error: "selection_stale" });
  });

  it("a record deleted while the cache lookup is pending never reaches the selector (file store, second instance)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "memory-selection-cache-"));
    try {
      const file = join(directory, "memory.json"), { prompts, selector } = recordingSelector(), cache = gatedCache();
      const reader = new FileMemoryStore(file, { selector, selectionCache: cache } as never), writer = new FileMemoryStore(file, { selector: null });
      await seedNotes(reader);
      const victim = (await writer.list("workspace")).find((record) => record.content.includes("orbit note 0"))!;
      const search = reader.search(DELETE_QUERY);
      await cache.began;
      expect(await writer.delete(victim.id)).toBe(true);
      cache.release();
      const results = await search;
      expect(prompts.flat().some((content) => content.includes("orbit note 0"))).toBe(false);
      expect(results.some((result) => result.record.id === victim.id)).toBe(false);
      expect(results[0]?.selection).toMatchObject({ error: "selection_stale" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("a set that throws synchronously does not change a successful selection", async () => {
    const inner = noisySelector();
    const wrapped = mod.withMemorySelectionCache(inner, { get: async () => undefined, set() { throw new Error("cache write failed"); } } as never);
    const reply = await wrapped.select(request(["a", "b"]));
    expect(reply).toMatchObject({ text: "[m1]", selectionCache: "miss" });
    expect(reply.error).toBeUndefined();
  });

  it("a set that never resolves does not delay or time out a completed selection", async () => {
    const wrapped = mod.withMemorySelectionCache(noisySelector(), { get: async () => undefined, set: () => new Promise<void>(() => undefined) });
    const outcome = await Promise.race([wrapped.select(request(["a", "b"])), new Promise<string>((resolve) => setTimeout(() => resolve("waited"), 300))]);
    expect(outcome).not.toBe("waited");
    expect(outcome).toMatchObject({ text: "[m1]" });
  });

  it("two model selectors with the same id and different models do not share cache entries", async () => {
    const cache = memoryCache();
    const replies = (model: string, calls: string[]) => ({
      route: { modelId: model },
      async generate() { calls.push(model); return { content: "[m1]", usage: { inputTokens: 1, outputTokens: 1 } }; }
    });
    const calls: string[] = [];
    const first = mod.withMemorySelectionCache(createModelMemorySelector({ id: "shared", provider: replies("model-a", calls) as never }), cache);
    const second = mod.withMemorySelectionCache(createModelMemorySelector({ id: "shared", provider: replies("model-b", calls) as never }), cache);
    await first.select(request(["a", "b"]));
    const reply = await second.select(request(["a", "b"]));
    expect(calls).toEqual(["model-a", "model-b"]);
    expect(reply.selectionCache).toBe("miss");
  });

  it("a reply over the seam's length cap is not cached, so the next call is a miss", async () => {
    const cache = memoryCache();
    let calls = 0;
    const wrapped = mod.withMemorySelectionCache({ id: "chatty", async select() { calls += 1; return { text: `[m1] ${"x".repeat(17_000)}` }; } }, cache);
    await wrapped.select(request(["a", "b"]));
    await wrapped.select(request(["a", "b"]));
    expect(cache.sets).toBe(0);
    expect(calls).toBe(2);
  });

  it("a model selector's key follows the route and the reasoning-effort capability as they are when it is called", async () => {
    const cache = memoryCache(), calls: string[] = [];
    const provider = { route: { modelId: "model-a" }, capabilities: { reasoningEffort: { value: "no" as "yes" | "no" } },
      async generate() { calls.push(`${provider.route.modelId}/${provider.capabilities.reasoningEffort.value}`); return { content: "[m1]" }; } };
    const wrapped = mod.withMemorySelectionCache(createModelMemorySelector({ id: "moving", provider: provider as never }), cache);
    await wrapped.select(request(["a", "b"]));
    provider.route.modelId = "model-b";
    await wrapped.select(request(["a", "b"]));
    provider.capabilities.reasoningEffort.value = "yes";
    await wrapped.select(request(["a", "b"]));
    expect(calls).toEqual(["model-a/no", "model-b/no", "model-b/yes"]);
  });
  it("a cache HIT naming a record deleted during the get wait does not apply that record's label", async () => {
    const data = new Map<string, readonly string[]>();
    let hold: Promise<void> | undefined, began!: () => void;
    const started = new Promise<void>((resolve) => { began = resolve; });
    const cache = { get: async (key: string) => { if (hold !== undefined) { began(); await hold; } return data.get(key); },
      set: async (key: string, ids: readonly string[]) => { data.set(key, ids); } };
    const store = new InMemoryMemoryStore({ selector: { id: "first", async select() { return { text: "[m1]" }; } }, selectionCache: cache } as never);
    await seedNotes(store);
    const primed = await store.search(DELETE_QUERY);
    await Promise.resolve();
    const victim = primed[0]!.record;
    expect(primed[0]?.selection).toMatchObject({ selectionCache: "miss" });
    let release!: () => void;
    hold = new Promise<void>((resolve) => { release = resolve; });
    const search = store.search(DELETE_QUERY);
    await started;
    expect(await store.delete(victim.id)).toBe(true);
    release();
    const results = await search;
    expect(results.some((result) => result.record.id === victim.id)).toBe(false);
    expect(results.some((result) => result.selection?.rank === 0 && result.record.id === victim.id)).toBe(false);
  });

  // r3b: the cache acts only behind a store's dispatch gate.
  it("no dispatchRetry: the selector is called synchronously, the cache is not read, and the evidence says bypass", async () => {
    const cache = memoryCache(), inner = noisySelector();
    const wrapped = mod.withMemorySelectionCache(inner, cache);
    const pending = wrapped.select({ query: "settlement ledger", limit: 1, candidates: [{ id: "m1", content: "a" }, { id: "m2", content: "b" }] });
    expect(inner.calls).toBe(1); // no await before the call
    const reply = await pending;
    expect(cache.gets).toBe(0);
    expect(cache.sets).toBe(0);
    expect(reply.selectionCache).toBe("bypass");
  });

  it("two anonymous model selectors with different providers sharing one cache never hit each other (bypass)", async () => {
    const cache = memoryCache(), calls: string[] = [];
    const anonymous = (name: string) => ({ async generate() { calls.push(name); return { content: "[m1]" }; } });
    const first = mod.withMemorySelectionCache(createModelMemorySelector({ provider: anonymous("one") as never }), cache);
    const second = mod.withMemorySelectionCache(createModelMemorySelector({ provider: anonymous("two") as never }), cache);
    await first.select(request(["a", "b"]));
    const reply = await second.select(request(["a", "b"]));
    expect(calls).toEqual(["one", "two"]);
    expect(reply.selectionCache).toBe("bypass");
    expect(cache.sets).toBe(0);
  });

  it("an anonymous model selector's fingerprint is undefined; an identified one's is stable and holds no caller object", () => {
    expect(createModelMemorySelector({ provider: { async generate() { return { content: "" }; } } as never }).fingerprint).toBeUndefined();
    const provider = { id: "p", route: { modelId: "m" }, async generate() { return { content: "" }; } };
    const selector = createModelMemorySelector({ provider: provider as never });
    expect(typeof selector.fingerprint).toBe("string");
    expect(selector.fingerprint).toBe(selector.fingerprint);
  });

  it("the same query and candidates with a different ref are a miss", async () => {
    const inner = noisySelector();
    const wrapped = mod.withMemorySelectionCache(inner, mod.createInMemorySelectionCache());
    const withRef = (ref: string | undefined): MemorySelectionRequest => ({ ...request(["a", "b"]),
      candidates: [{ id: "m1", content: "a", ...(ref === undefined ? {} : { ref }) }, { id: "m2", content: "b" }] });
    await wrapped.select(withRef("ref-one"));
    const other = await wrapped.select(withRef("ref-two"));
    const none = await wrapped.select(withRef(undefined));
    const again = await wrapped.select(withRef("ref-one"));
    expect(other.selectionCache).toBe("miss");
    expect(none.selectionCache).toBe("miss");
    expect(again.selectionCache).toBe("hit");
    expect(inner.calls).toBe(3);
  });
});
