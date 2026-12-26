import { describe, expect, it, vi } from "vitest";
import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  type ModelProvider,
  type ModelProviderPhysicalMapper,
  type ModelRequest,
  type ModelResponse
} from "./types.js";

// Keep the tests collectable before the implementation exists, so RED reports each contract by name.
interface Entry { id: string; vector: number[]; response: ModelResponse }
interface Store {
  search(partition: string, vector: readonly number[], options: { k: number; minScore: number }): Promise<{ id: string; score: number; response: ModelResponse }[]>;
  add(partition: string, entry: Entry): Promise<void>;
}
interface Embedder { embed(text: string, kind?: string): number[] | Promise<number[]> }
interface Options {
  embedder: Embedder;
  namespace: string;
  scope: ((request: ModelRequest) => string) | "shared";
  threshold?: number;
  promptText?: (request: ModelRequest) => string;
  shouldCache?: (request: ModelRequest) => boolean;
  maxPromptChars?: number;
  cacheToolCalls?: boolean;
  failOpen?: boolean;
  onLookup?: (info: { hit: boolean; score?: number }) => void;
}
interface Module {
  InMemorySemanticResponseCache: new (options?: { maxEntries?: number }) => Store;
  SemanticResponseCacheError: new (...args: never[]) => Error & { code: string };
  withSemanticResponseCache(provider: ModelProvider, cache: Store, options: Options): ModelProvider;
}
const modulePath = "./semantic-response-cache.js";
const implementation: unknown = await import(modulePath).catch(() => undefined);

function api(): Module {
  expect(implementation, "semantic-response-cache implementation must exist").toBeDefined();
  expect(implementation).toHaveProperty("withSemanticResponseCache", expect.any(Function));
  expect(implementation).toHaveProperty("InMemorySemanticResponseCache", expect.any(Function));
  return implementation as Module;
}

// A deterministic bag-of-words embedder: words that mean the same share a dimension.
const CONCEPTS: Record<string, number> = {
  reset: 0, change: 0, update: 0, password: 1, passcode: 1, refund: 2, money: 2, weather: 3, forecast: 3, invoice: 4
};
const DIMENSIONS = 5;
function embedText(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  for (const word of text.toLowerCase().split(/[^a-z]+/)) {
    const dimension = CONCEPTS[word];
    if (dimension !== undefined) vector[dimension] = (vector[dimension] ?? 0) + 1;
  }
  return vector;
}
const embedder: Embedder = { embed: async (text) => embedText(text) };

function request(text: string, extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "support", name: "Support", instructions: "Answer briefly.", model: "test" },
    messages: [{ role: "user", content: text }],
    modalities: ["text"],
    ...extra
  };
}

function fake(response: Partial<ModelResponse> = {}, id = "fake") {
  const generate = vi.fn(async (_request: ModelRequest): Promise<ModelResponse> => ({ content: `answer ${generate.mock.calls.length}`, ...response }));
  const provider = { id, generate } as unknown as ModelProvider;
  return { provider, generate };
}

function cached(provider: ModelProvider, options: Partial<Options> = {}, store?: Store) {
  const { withSemanticResponseCache, InMemorySemanticResponseCache } = api();
  const cache = store ?? new InMemorySemanticResponseCache();
  return { wrapped: withSemanticResponseCache(provider, cache, { embedder, namespace: "tenant-a", scope: "shared", ...options }), cache };
}

const tool = { name: "lookup", description: "Look up.", inputSchema: { type: "object" } };

describe("withSemanticResponseCache", () => {
  it("returns the cached response for a paraphrase above the threshold", async () => {
    const { provider, generate } = fake();
    const { wrapped } = cached(provider);
    const first = await wrapped.generate(request("How do I reset my password?"));
    const second = await wrapped.generate(request("how can i change my passcode"));
    expect(generate).toHaveBeenCalledTimes(1);
    expect(second.content).toBe(first.content);
  });

  it("misses when similarity is below the threshold", async () => {
    const { provider, generate } = fake();
    const { wrapped } = cached(provider, { threshold: 0.9 });
    await wrapped.generate(request("reset password"));
    await wrapped.generate(request("reset password refund"));
    await wrapped.generate(request("what is the weather"));
    expect(generate).toHaveBeenCalledTimes(3);
    const { wrapped: loose } = cached(provider, { threshold: 0.8 });
    await loose.generate(request("reset password"));
    await loose.generate(request("reset password refund"));
    expect(generate).toHaveBeenCalledTimes(4);
  });

  it("misses when the model, tools, system prompt or an earlier turn differ", async () => {
    const { provider, generate } = fake();
    const { wrapped } = cached(provider);
    await wrapped.generate(request("reset password", { tools: [tool] }));
    const variants: ModelRequest[] = [
      request("reset password", { tools: [] }),
      request("reset password", { tools: [{ ...tool, name: "other" }] }),
      { ...request("reset password", { tools: [tool] }), agent: { id: "support", name: "Support", instructions: "Answer at length.", model: "test" } },
      { ...request("reset password", { tools: [tool] }), agent: { id: "support", name: "Support", instructions: "Answer briefly.", model: "other-model" } },
      request("reset password", { tools: [tool], temperature: 0.9 }),
      { ...request("reset password", { tools: [tool] }), messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }, { role: "user", content: "reset password" }] }
    ];
    for (const variant of variants) await wrapped.generate(variant);
    expect(generate).toHaveBeenCalledTimes(1 + variants.length);
    await wrapped.generate(request("change passcode", { tools: [tool] }));
    expect(generate).toHaveBeenCalledTimes(1 + variants.length);
  });

  it("partitions by namespace and provider id", async () => {
    const { InMemorySemanticResponseCache } = api();
    const store = new InMemorySemanticResponseCache();
    const one = fake({}, "one"), two = fake({}, "two");
    await cached(one.provider, { namespace: "tenant-a" }, store).wrapped.generate(request("reset password"));
    await cached(one.provider, { namespace: "tenant-b" }, store).wrapped.generate(request("reset password"));
    await cached(two.provider, { namespace: "tenant-a" }, store).wrapped.generate(request("reset password"));
    expect(one.generate).toHaveBeenCalledTimes(2);
    expect(two.generate).toHaveBeenCalledTimes(1);
    await cached(one.provider, { namespace: "tenant-a" }, store).wrapped.generate(request("change password"));
    expect(one.generate).toHaveBeenCalledTimes(2);
  });

  it("does not store tool-call, decline or handoff responses by default", async () => {
    for (const response of [
      { toolCalls: [{ id: "1", name: "lookup", arguments: {} }] },
      { decline: { kind: "classifier_refusal", providerReason: "refusal" } },
      { handoff: { targetAgentId: "other", reason: "x" } }
    ] as Partial<ModelResponse>[]) {
      const { provider, generate } = fake(response);
      const { wrapped } = cached(provider);
      await wrapped.generate(request("reset password"));
      await wrapped.generate(request("reset password"));
      expect(generate).toHaveBeenCalledTimes(2);
    }
  });

  it("stores tool-call responses when cacheToolCalls is true", async () => {
    const { provider, generate } = fake({ toolCalls: [{ id: "1", name: "lookup", arguments: {} }] });
    const { wrapped } = cached(provider, { cacheToolCalls: true });
    await wrapped.generate(request("reset password"));
    const second = await wrapped.generate(request("change password"));
    expect(generate).toHaveBeenCalledTimes(1);
    expect(second.toolCalls).toEqual([{ id: "1", name: "lookup", arguments: {} }]);
  });

  it("bypasses lookup and embedding when shouldCache returns false or text exceeds maxPromptChars", async () => {
    const embed = vi.fn(async (text: string) => embedText(text));
    const { provider, generate } = fake();
    const { wrapped } = cached(provider, { embedder: { embed }, shouldCache: (r) => r.temperature === undefined, maxPromptChars: 20 });
    await wrapped.generate(request("reset password", { temperature: 0.5 }));
    await wrapped.generate(request("reset password reset password reset password"));
    await wrapped.generate(request("reset password reset password reset password"));
    await wrapped.generate({ ...request("x"), messages: [{ role: "assistant", content: "no user turn" }] });
    expect(embed).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledTimes(4);
  });

  it("forwards streaming without caching", async () => {
    const stream = vi.fn(async function* () { yield { kind: "model.stream.text_delta", text: "x" }; });
    const embed = vi.fn(async (text: string) => embedText(text));
    const provider = { id: "s", generate: vi.fn(), stream } as unknown as ModelProvider;
    const { wrapped } = cached(provider, { embedder: { embed } });
    for await (const _event of wrapped.stream!(request("reset password"))) { /* drain */ }
    expect(stream).toHaveBeenCalledTimes(1);
    expect(embed).not.toHaveBeenCalled();
  });

  it("fails open on embedder or store failure by default", async () => {
    const { provider, generate } = fake();
    const { wrapped } = cached(provider, { embedder: { embed: async () => { throw new Error("embedder down"); } } });
    await expect(wrapped.generate(request("reset password"))).resolves.toMatchObject({ content: "answer 1" });
    const broken: Store = { search: async () => { throw new Error("store down"); }, add: async () => { throw new Error("store down"); } };
    const { wrapped: viaStore } = cached(provider, {}, broken);
    await expect(viaStore.generate(request("reset password"))).resolves.toMatchObject({ content: "answer 2" });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("rejects with a payload-free SemanticResponseCacheError when failOpen is false", async () => {
    const { SemanticResponseCacheError } = api();
    const secret = "secret-prompt-text";
    const { provider, generate } = fake();
    const { wrapped } = cached(provider, { failOpen: false, embedder: { embed: async () => { throw new Error(`leak ${secret}`); } } });
    const error = await wrapped.generate(request(secret)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SemanticResponseCacheError);
    expect((error as { code: string }).code).toBe("embed_failed");
    expect(JSON.stringify([(error as Error).message, (error as Error).cause])).not.toContain(secret);
    const broken: Store = { search: async () => [], add: async () => { throw new Error(`leak ${secret}`); } };
    const { wrapped: viaStore } = cached(provider, { failOpen: false }, broken);
    const storeError = await viaStore.generate(request("reset password")).catch((caught: unknown) => caught);
    expect((storeError as { code: string }).code).toBe("store_failed");
    expect(JSON.stringify([(storeError as Error).message, (storeError as Error).cause])).not.toContain(secret);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("aborts before storing when the signal fires during embedding or generation", async () => {
    const { InMemorySemanticResponseCache } = api();
    const store = new InMemorySemanticResponseCache();
    const add = vi.spyOn(store, "add");
    const embedding = new AbortController();
    const slowEmbedder: Embedder = { embed: () => new Promise<number[]>(() => {}) };
    const { provider, generate } = fake();
    const pending = cached(provider, { embedder: slowEmbedder }, store).wrapped.generate(request("reset password", { signal: embedding.signal }));
    embedding.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
    expect(generate).not.toHaveBeenCalled();
    const generating = new AbortController();
    const slowProvider = { id: "slow", generate: vi.fn(() => new Promise<ModelResponse>(() => {})) } as unknown as ModelProvider;
    const running = cached(slowProvider, {}, store).wrapped.generate(request("reset password", { signal: generating.signal }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    generating.abort(new Error("halt"));
    await expect(running).rejects.toThrow("halt");
    expect(add).not.toHaveBeenCalled();
  });

  it("returns isolated copies so callers cannot mutate stored responses", async () => {
    const { provider } = fake({ metadata: { nested: { n: 1 } } });
    const { wrapped } = cached(provider);
    const first = await wrapped.generate(request("reset password"));
    (first.metadata as { nested: { n: number } }).nested.n = 9;
    const second = await wrapped.generate(request("change password"));
    expect(second.metadata).toEqual({ nested: { n: 1 } });
    (second.metadata as { nested: { n: number } }).nested.n = 7;
    const third = await wrapped.generate(request("update password"));
    expect(third.metadata).toEqual({ nested: { n: 1 } });
  });

  it("evicts the least recently used entry at maxEntries", async () => {
    const { InMemorySemanticResponseCache } = api();
    const store = new InMemorySemanticResponseCache({ maxEntries: 2 });
    const { provider, generate } = fake();
    const { wrapped } = cached(provider, {}, store);
    await wrapped.generate(request("reset password"));
    await wrapped.generate(request("refund money"));
    await wrapped.generate(request("change password")); // hit: refreshes the password entry
    await wrapped.generate(request("weather forecast")); // evicts the refund entry
    expect(generate).toHaveBeenCalledTimes(3);
    await wrapped.generate(request("refund money"));
    expect(generate).toHaveBeenCalledTimes(4);
    await wrapped.generate(request("reset password"));
    expect(generate).toHaveBeenCalledTimes(5);
  });

  it("treats a vector dimension mismatch as a miss", async () => {
    const { InMemorySemanticResponseCache } = api();
    const store = new InMemorySemanticResponseCache();
    await store.add("p", { id: "a", vector: [1, 0], response: { content: "x" } });
    await expect(store.search("p", [1, 0, 0], { k: 1, minScore: 0.5 })).resolves.toEqual([]);
    await expect(store.search("p", [1, 0], { k: 1, minScore: 0.5 })).resolves.toHaveLength(1);
  });

  it("rejects invalid threshold and maxEntries at creation", () => {
    const { withSemanticResponseCache, InMemorySemanticResponseCache } = api();
    const store = new InMemorySemanticResponseCache();
    const { provider } = fake();
    for (const threshold of [0, -0.1, 1.1, Number.NaN, Infinity, "0.9" as unknown as number]) {
      expect(() => withSemanticResponseCache(provider, store, { embedder, namespace: "n", scope: "shared", threshold })).toThrow(RangeError);
    }
    expect(() => withSemanticResponseCache(provider, store, { embedder, namespace: "", scope: "shared" })).toThrow(TypeError);
    for (const maxEntries of [0, -1, 1.5, Number.NaN]) {
      expect(() => new InMemorySemanticResponseCache({ maxEntries })).toThrow(RangeError);
    }
  });

  it("carries provider declarations like withModelResponseCache", async () => {
    const generate = vi.fn(async () => ({ content: "x" }));
    const binding = { kind: "binding" };
    const mapped = vi.fn((map: ModelProviderPhysicalMapper) => map({ id: "inner", generate } as unknown as ModelProvider));
    const provider = {
      id: "declared", generate, route: "r1", requestModel: "m1", billingSource: "metered", honorsMaxOutputTokens: true,
      [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: binding,
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: mapped,
      get supports() { return { images: true }; }
    } as unknown as ModelProvider;
    const { wrapped } = cached(provider);
    expect(wrapped).toMatchObject({ id: "declared", route: "r1", requestModel: "m1", billingSource: "metered", honorsMaxOutputTokens: true });
    expect((wrapped as unknown as Record<symbol, unknown>)[OMEGA_MODEL_PROVIDER_SPEND_BINDING]).toBe(binding);
    expect(Object.getOwnPropertyDescriptor(wrapped, "supports")?.get).toBeTypeOf("function");
    expect(typeof (wrapped as unknown as Record<symbol, unknown>)[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]).toBe("function");
    expect(Object.hasOwn(wrapped, "stream")).toBe(false);
  });

  it("onLookup reports hit and score without prompt text", async () => {
    const seen: unknown[] = [];
    const { provider } = fake();
    const { wrapped } = cached(provider, { onLookup: (info) => { seen.push(info); } });
    await wrapped.generate(request("reset password"));
    await wrapped.generate(request("change password"));
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({ hit: false });
    expect(seen[1]).toMatchObject({ hit: true, score: expect.closeTo(1, 5) });
    expect(JSON.stringify(seen)).not.toContain("password");
    const { wrapped: throwing } = cached(provider, { onLookup: () => { throw new Error("callback failed"); } });
    await expect(throwing.generate(request("refund money"))).resolves.toBeDefined();
  });
});

describe("InMemorySemanticResponseCache eviction across partitions", () => {
  it("keeps recency per partition and id, so the same id in two partitions is bounded and evicted correctly", async () => {
    const { InMemorySemanticResponseCache } = api();
    const store = new InMemorySemanticResponseCache({ maxEntries: 2 });
    const vector = [1, 0, 0, 0, 0];
    const entry = (id: string) => ({ id, vector, response: { content: id } as ModelResponse });
    await store.add("p1", entry("a"));
    await store.add("p2", entry("a"));
    await store.add("p3", entry("b"));
    await store.add("p4", entry("c"));
    const counts = await Promise.all(["p1", "p2", "p3", "p4"].map(async (partition) => (await store.search(partition, vector, { k: 10, minScore: 0 })).length));
    expect(counts).toEqual([0, 0, 1, 1]);
  });
});

describe("withSemanticResponseCache robustness", () => {
  it("treats a store hit below minScore as a miss and calls the provider", async () => {
    const { provider, generate } = fake();
    const lowScore: Store = {
      search: async () => [{ id: "x", score: 0.1, response: { content: "stale" } as ModelResponse }],
      add: async () => undefined
    };
    const { wrapped } = cached(provider, { threshold: 0.95 }, lowScore);
    const response = await wrapped.generate(request("reset password"));
    expect(generate).toHaveBeenCalledTimes(1);
    expect(response.content).not.toBe("stale");
  });

  it("calls the provider when the request cannot be canonicalised", async () => {
    const { provider, generate } = fake();
    const { wrapped } = cached(provider);
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    await expect(wrapped.generate(request("reset password", { metadata: circular } as Partial<ModelRequest>))).resolves.toBeDefined();
    expect(generate).toHaveBeenCalledTimes(1);
  });
});

// Each rule varies one field of the partition key from a shared baseline; dropping that field from the key would turn the miss into a hit.
describe("withSemanticResponseCache partition rules", () => {
  const base = () => request("reset password", { tools: [tool] });
  const rules: [string, () => { store?: boolean; namespace?: string; providerId?: string; request: ModelRequest }][] = [
    ["namespace", () => ({ namespace: "tenant-b", request: base() })],
    ["provider id", () => ({ providerId: "other", request: base() })],
    ["model", () => ({ request: { ...base(), agent: { id: "support", name: "Support", instructions: "Answer briefly.", model: "other-model" } } })],
    ["instructions", () => ({ request: { ...base(), agent: { id: "support", name: "Support", instructions: "Answer at length.", model: "test" } } })],
    ["request parameters", () => ({ request: { ...base(), temperature: 0.9 } })],
    ["tools", () => ({ request: { ...base(), tools: [{ ...tool, name: "other" }] } })],
    ["earlier turns", () => ({ request: { ...base(), messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }, { role: "user", content: "reset password" }] } })]
  ];
  for (const [rule, variant] of rules) {
    it(`does not share an entry across a different ${rule}`, async () => {
      const { InMemorySemanticResponseCache } = api();
      const store = new InMemorySemanticResponseCache();
      const first = fake({}, "fake");
      await cached(first.provider, { namespace: "tenant-a" }, store).wrapped.generate(base());
      const changed = variant();
      const second = fake({}, changed.providerId ?? "fake");
      await cached(second.provider, { namespace: changed.namespace ?? "tenant-a" }, store).wrapped.generate(changed.request);
      expect(second.generate).toHaveBeenCalledTimes(1);
      const again = fake({}, changed.providerId ?? "fake");
      await cached(again.provider, { namespace: changed.namespace ?? "tenant-a" }, store).wrapped.generate(request("change passcode", { ...changed.request, messages: [...changed.request.messages.slice(0, -1), { role: "user", content: "change passcode" }] }));
      expect(again.generate).not.toHaveBeenCalled();
    });
  }
});

describe("withSemanticResponseCache scope", () => {
  // The end user is known to the application, not carried in the request, so only `scope` can separate users.
  const session = { user: "alice" };
  const scope = (): string => session.user;

  it("user B never receives user A's cached answer when scope returns the user", async () => {
    const { InMemorySemanticResponseCache } = api();
    const store = new InMemorySemanticResponseCache();
    const { provider, generate } = fake();
    const { wrapped } = cached(provider, { scope }, store);
    session.user = "alice";
    const a = await wrapped.generate(request("reset password"));
    session.user = "bob";
    const b = await wrapped.generate(request("change passcode"));
    expect(generate).toHaveBeenCalledTimes(2);
    expect(b.content).not.toBe(a.content);
  });

  it("the same user gets a hit when scope returns the same value", async () => {
    const { provider, generate } = fake();
    const { wrapped } = cached(provider, { scope });
    session.user = "alice";
    const first = await wrapped.generate(request("reset password"));
    const second = await wrapped.generate(request("change passcode"));
    expect(generate).toHaveBeenCalledTimes(1);
    expect(second.content).toBe(first.content);
  });

  it("a scope that throws or returns an empty string bypasses the cache and calls the provider", async () => {
    for (const bad of [() => { throw new Error("no user"); }, () => "", () => "x".repeat(257), () => 7 as unknown as string]) {
      const { provider, generate } = fake();
      const { wrapped } = cached(provider, { scope: bad });
      await wrapped.generate(request("reset password"));
      await wrapped.generate(request("change passcode"));
      expect(generate).toHaveBeenCalledTimes(2);
    }
  });

  it("construction refuses options without scope", () => {
    const { withSemanticResponseCache, InMemorySemanticResponseCache } = api();
    const { provider } = fake();
    const options = { embedder, namespace: "n" } as unknown as Options;
    expect(() => withSemanticResponseCache(provider, new InMemorySemanticResponseCache(), options)).toThrow(TypeError);
    expect(() => withSemanticResponseCache(provider, new InMemorySemanticResponseCache(), options)).toThrow(/requires scope/);
  });

  it("construction refuses a scope that is neither a function nor \"shared\"", () => {
    const { withSemanticResponseCache, InMemorySemanticResponseCache } = api();
    const { provider } = fake();
    for (const bad of ["Shared", "", "tenant-a", 1, null, {}, true]) {
      const options = { embedder, namespace: "n", scope: bad } as unknown as Options;
      expect(() => withSemanticResponseCache(provider, new InMemorySemanticResponseCache(), options)).toThrow(TypeError);
    }
  });

  it("scope \"shared\" caches across requests that differ only in the user", async () => {
    const { provider, generate } = fake();
    const { wrapped } = cached(provider, { scope: "shared" });
    session.user = "alice";
    const first = await wrapped.generate(request("reset password"));
    session.user = "bob";
    const second = await wrapped.generate(request("change passcode"));
    expect(generate).toHaveBeenCalledTimes(1);
    expect(second.content).toBe(first.content);
  });
});

describe("withSemanticResponseCache option checks", () => {
  it("cacheToolCalls and failOpen other than true, false or undefined throw a TypeError naming the option", () => {
    const { withSemanticResponseCache, InMemorySemanticResponseCache } = api();
    const { provider } = fake();
    for (const name of ["cacheToolCalls", "failOpen"] as const) {
      for (const good of [undefined, true, false]) {
        const options = { embedder, namespace: "n", scope: "shared", [name]: good } as unknown as Options;
        expect(() => withSemanticResponseCache(provider, new InMemorySemanticResponseCache(), options)).not.toThrow();
      }
      for (const bad of [1, 0, "true", "false", null, {}]) {
        const options = { embedder, namespace: "n", scope: "shared", [name]: bad } as unknown as Options;
        expect(() => withSemanticResponseCache(provider, new InMemorySemanticResponseCache(), options)).toThrow(TypeError);
        expect(() => withSemanticResponseCache(provider, new InMemorySemanticResponseCache(), options)).toThrow(`withSemanticResponseCache: ${name} must be true or false.`);
      }
    }
  });
});

describe("withSemanticResponseCache scope re-check", () => {
  it("a scope that changes while the provider runs does not store under the earlier scope", async () => {
    const session = { user: "alice" };
    const generate = vi.fn(async (_request: ModelRequest): Promise<ModelResponse> => {
      session.user = "bob";
      return { content: `answer ${generate.mock.calls.length}` };
    });
    const provider = { id: "fake", generate } as unknown as ModelProvider;
    const { wrapped } = cached(provider, { scope: () => session.user });
    await wrapped.generate(request("reset password"));
    session.user = "alice";
    await wrapped.generate(request("change passcode"));
    expect(generate).toHaveBeenCalledTimes(2);
  });
});
