import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { canonicalJson, sha256Hex } from "./canonical-json.js";
import { withModelRateLimit } from "./model-rate-limiter.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { unknownModelCapabilitySet } from "./model-registry/capabilities.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger } from "./spend-budget.js";
import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "./types.js";

// Keep the tests collectable before the implementation exists, so RED reports each contract by name.
interface Cache {
  get(key: string): Promise<ModelResponse | undefined>;
  set(key: string, response: ModelResponse): Promise<void>;
}
interface CacheOptions {
  readonly shouldCache?: (request: ModelRequest) => boolean;
}
interface CacheModule {
  InMemoryModelResponseCache: new (options?: { readonly maxEntries?: number }) => Cache;
  withModelResponseCache(provider: ModelProvider, cache: Cache, options?: CacheOptions): ModelProvider;
}
const modulePath = "./model-response-cache.js";
const implementation: unknown = await import(modulePath).catch(() => undefined);

function api(): CacheModule {
  expect(implementation, "model-response-cache implementation must exist").toBeDefined();
  expect(implementation).toHaveProperty("InMemoryModelResponseCache", expect.any(Function));
  expect(implementation).toHaveProperty("withModelResponseCache", expect.any(Function));
  return implementation as CacheModule;
}

function request(patch: Partial<ModelRequest> & Record<string, unknown> = {}): ModelRequest {
  return {
    agent: { id: "cached", name: "Cached", model: "cache:model", instructions: "Answer precisely." },
    messages: [{ role: "user", content: "Hello" }],
    tools: [],
    modalities: ["text"],
    ...patch
  };
}

function provider(generate: ModelProvider["generate"] = async () => ({ content: "ok" }), id = "cache:provider"): ModelProvider {
  return { id, supports: ["text"], generate };
}

function response(): ModelResponse {
  return {
    content: [{ type: "text", text: "ok", metadata: { source: "fixture" } }],
    toolCalls: [{ id: "call-1", name: "lookup", arguments: { query: "original" }, providerMetadata: { signature: "opaque" } }],
    usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    metadata: { nested: { value: "original" }, labels: ["original"] },
    raw: { nested: { value: "original" } }
  };
}

function mutate(value: ModelResponse): void {
  if (Array.isArray(value.content)) value.content.push({ type: "text", text: "mutated" });
  const call = value.toolCalls?.[0];
  if (call !== undefined) {
    call.arguments["query"] = "mutated";
    (call.providerMetadata as JsonObject)["signature"] = "mutated";
  }
  if (value.usage !== undefined) Object.assign(value.usage, { inputTokens: 999 });
  if (value.metadata !== undefined) {
    (value.metadata["nested"] as JsonObject)["value"] = "mutated";
    (value.metadata["labels"] as string[]).push("mutated");
  }
  (value.raw as { nested: { value: string } }).nested.value = "mutated";
}

// Deliberately does not copy: the wrapper's isolation must not depend on the cache implementation.
function referenceCache() {
  const entries = new Map<string, ModelResponse>();
  return {
    entries,
    get: vi.fn(async (key: string): Promise<ModelResponse | undefined> => entries.get(key)),
    set: vi.fn(async (key: string, value: ModelResponse): Promise<void> => { entries.set(key, value); })
  };
}

async function events(provider: ModelProvider, input: ModelRequest): Promise<ModelStreamEvent[]> {
  expect(provider.stream).toBeTypeOf("function");
  const result: ModelStreamEvent[] = [];
  for await (const event of provider.stream!(input)) result.push(event);
  return result;
}

describe("InMemoryModelResponseCache", () => {
  it.each([0, -1, 1.5, NaN, Infinity])("rejects invalid maxEntries %s with RangeError", (maxEntries) => {
    const { InMemoryModelResponseCache } = api();
    expect(() => new InMemoryModelResponseCache({ maxEntries })).toThrow(RangeError);
  });

  it("supports omitted options and returns undefined for missing entries", async () => {
    const { InMemoryModelResponseCache } = api();
    const cache = new InMemoryModelResponseCache();
    await expect(cache.get("missing")).resolves.toBeUndefined();
    await cache.set("key", { content: "stored" });
    await expect(cache.get("key")).resolves.toEqual({ content: "stored" });
    await expect(cache.get("other")).resolves.toBeUndefined();
  });

  it("deep-copies values on set so a producer cannot mutate stored responses", async () => {
    const { InMemoryModelResponseCache } = api();
    const cache = new InMemoryModelResponseCache();
    const original = response();
    await cache.set("key", original);
    mutate(original);
    await expect(cache.get("key")).resolves.toEqual(response());
  });

  it("deep-copies every get so one reader cannot mutate later hits", async () => {
    const { InMemoryModelResponseCache } = api();
    const cache = new InMemoryModelResponseCache();
    await cache.set("key", response());
    const first = await cache.get("key");
    expect(first).toBeDefined();
    mutate(first!);
    const second = await cache.get("key");
    expect(second).toEqual(response());
    expect(second).not.toBe(first);
  });

  it("evicts the least recently read entry, not the oldest insertion", async () => {
    const { InMemoryModelResponseCache } = api();
    const cache = new InMemoryModelResponseCache({ maxEntries: 2 });
    await cache.set("a", { content: "A" });
    await cache.set("b", { content: "B" });
    await cache.get("a");
    await cache.get("absent");
    await cache.set("c", { content: "C" });
    await expect(cache.get("b")).resolves.toBeUndefined();
    await expect(cache.get("a")).resolves.toEqual({ content: "A" });
    await expect(cache.get("c")).resolves.toEqual({ content: "C" });
  });

  it("updating an entry refreshes its recency without using another slot", async () => {
    const { InMemoryModelResponseCache } = api();
    const cache = new InMemoryModelResponseCache({ maxEntries: 2 });
    await cache.set("a", { content: "A" });
    await cache.set("b", { content: "B" });
    await cache.set("a", { content: "updated" });
    await expect(cache.get("b")).resolves.toEqual({ content: "B" });
    // Update again after reading b so a is unambiguously most recent.
    await cache.set("a", { content: "latest" });
    await cache.set("c", { content: "C" });
    await expect(cache.get("b")).resolves.toBeUndefined();
    await expect(cache.get("a")).resolves.toEqual({ content: "latest" });
    await expect(cache.get("c")).resolves.toEqual({ content: "C" });
  });

  it("honors a one-entry capacity", async () => {
    const { InMemoryModelResponseCache } = api();
    const cache = new InMemoryModelResponseCache({ maxEntries: 1 });
    await cache.set("a", { content: "A" });
    await cache.set("b", { content: "B" });
    await expect(cache.get("a")).resolves.toBeUndefined();
    await expect(cache.get("b")).resolves.toEqual({ content: "B" });
  });

  it("does not read an inherited maxEntries option", async () => {
    const { InMemoryModelResponseCache } = api();
    const inherited = vi.fn(() => { throw new Error("inherited maxEntries was read"); });
    const options = Object.create(Object.defineProperty({}, "maxEntries", { get: inherited })) as { maxEntries?: number };
    const cache = new InMemoryModelResponseCache(options);
    await cache.set("key", { content: "ok" });
    await expect(cache.get("key")).resolves.toEqual({ content: "ok" });
    expect(inherited).not.toHaveBeenCalled();
  });
});

describe("withModelResponseCache request identity", () => {
  it("returns an identical response on a hit without recalling the provider", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const generate = vi.fn(async () => response());
    const wrapped = withModelResponseCache(provider(generate), new InMemoryModelResponseCache());
    const first = await wrapped.generate(request());
    const second = await wrapped.generate(request());
    expect(first).toEqual(response());
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  const changedFields: ReadonlyArray<readonly [string, () => ModelRequest]> = [
    ["agent.model", () => request({ agent: { ...request().agent, model: "another:model" } })],
    ["agent.instructions", () => request({ agent: { ...request().agent, instructions: "Different instructions." } })],
    ["agent.id", () => request({ agent: { ...request().agent, id: "other-agent" } })],
    ["messages", () => request({ messages: [{ role: "user", content: "Goodbye" }] })],
    ["message role", () => request({ messages: [{ role: "system", content: "Hello" }] })],
    ["message metadata", () => request({ messages: [{ role: "user", content: "Hello", metadata: { revision: 1 } }] })],
    ["tools", () => request({ tools: [{ name: "lookup", description: "Look up a fact", inputSchema: { type: "object" } }] })],
    ["toolChoice", () => request({ toolChoice: "none" })],
    ["named toolChoice", () => request({ toolChoice: { type: "tool", name: "lookup" } })],
    ["responseFormat (merged interface)", () => request({ responseFormat: { type: "json_schema", name: "answer", schema: { type: "object" } } })],
    ["temperature", () => request({ temperature: 0 })],
    ["parallelToolCalls", () => request({ parallelToolCalls: false })],
    ["maxOutputTokens", () => request({ maxOutputTokens: 64 })],
    ["reasoningEffort", () => request({ reasoningEffort: "high" })],
    ["modalities", () => request({ modalities: ["text", "image"] })],
    ["runtimeContinuation", () => request({ runtimeContinuation: "adversarial_verify" })],
    ["metadata", () => request({ metadata: { tenant: "other" } })],
    // Unknown own generation controls must participate too, without a field allowlist.
    ["extension topP", () => request({ topP: 0.7 })],
    ["extension topK", () => request({ topK: 20 })],
    ["extension seed", () => request({ seed: 42 })],
    ["extension stop", () => request({ stop: ["STOP"] })],
    ["extension generation options", () => request({ generation: { frequencyPenalty: 0.5, presencePenalty: 0.2 } })]
  ];
  it.each(changedFields)("misses when %s changes", async (_name, changed) => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const generate = vi.fn(async () => ({ content: "ok" }));
    const wrapped = withModelResponseCache(provider(generate), new InMemoryModelResponseCache());
    await wrapped.generate(request());
    await wrapped.generate(changed());
    await wrapped.generate(changed());
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("distinguishes changed tool schemas and structured-output schemas", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const generate = vi.fn(async () => ({ content: "ok" }));
    const wrapped = withModelResponseCache(provider(generate), new InMemoryModelResponseCache());
    const first = request({
      tools: [{ name: "lookup", description: "Look up", inputSchema: { type: "object", properties: { q: { type: "string" } } } }],
      responseFormat: { type: "json_schema", name: "answer", schema: { type: "object", required: ["a"] } }
    });
    const toolChanged = { ...first, tools: [{ ...first.tools[0]!, inputSchema: { type: "object", properties: { q: { type: "number" } } } }] };
    const formatChanged = { ...first, responseFormat: { ...first.responseFormat!, schema: { type: "object", required: ["b"] } } };
    for (const input of [first, toolChanged, formatChanged, first, toolChanged, formatChanged]) await wrapped.generate(input);
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it.each(["messages", "nested generation"])("distinguishes prompt A/B despite an inherited array map in %s", async (shape) => {
    const { withModelResponseCache } = api();
    const first = request({ messages: [{ role: "user", content: "A" }] });
    const second = request({ messages: [{ role: "user", content: "B" }] });
    const arrays = [first.messages, second.messages];
    const previous = arrays.map((array) => Object.getPrototypeOf(array));
    const map = vi.fn(() => []);
    const prototype = Object.assign(Object.create(Array.prototype) as object, { map });
    const cache = referenceCache();
    const generate = vi.fn(async (input: ModelRequest) => ({ content: String(input.messages[0]!.content) }));
    const wrapped = withModelResponseCache(provider(generate), cache);
    // The second shape reaches the poisoned array through both an object and another array.
    const inputs = shape === "messages" ? [first, second] : [
      request({ generation: { nested: [first.messages] } }),
      request({ generation: { nested: [second.messages] } })
    ];
    try {
      for (const array of arrays) Object.setPrototypeOf(array, prototype);
      const a = await wrapped.generate(inputs[0]!);
      const b = await wrapped.generate(inputs[1]!);
      expect(cache.get.mock.calls[0]?.[0]).not.toBe(cache.get.mock.calls[1]?.[0]);
      expect(generate).toHaveBeenCalledTimes(2);
      if (shape === "messages") {
        expect(a).toEqual({ content: "A" });
        expect(b).toEqual({ content: "B" });
      }
      expect(map).not.toHaveBeenCalled();
    } finally {
      arrays.forEach((array, index) => Object.setPrototypeOf(array, previous[index]));
    }
  });

  it("preserves canonical request semantics for nonarrays, sparse slots and cycles", async () => {
    const { withModelResponseCache } = api();
    const toJSON = vi.fn(() => "rewritten");
    const sparse = new Array<unknown>(3);
    sparse[1] = undefined;
    const shared = { value: [1, undefined, () => 0, Symbol("slot")] };
    const generation = {
      sparse, shared, repeated: shared, date: new Date(0), map: new Map([["a", 1]]), set: new Set([1]),
      instance: Object.assign(Object.create({ toJSON }) as object, { value: [2] }),
      omitted: undefined, fn: () => 0, symbol: Symbol("member")
    };
    const input = request({ generation });
    const cache = referenceCache();
    const wrapped = withModelResponseCache(provider(), cache);
    await wrapped.generate(input);
    // Sparse slots now participate as undefined/null rather than disappearing from the key.
    const normalized = { ...input, generation: { ...generation, sparse: [undefined, undefined, undefined] } };
    expect(cache.get.mock.calls[0]?.[0]).toBe(sha256Hex(canonicalJson({ providerId: "cache:provider", request: normalized })));
    expect(toJSON).not.toHaveBeenCalled();
    const cycle: unknown[] = [];
    cycle.push({ cycle });
    await expect(wrapped.generate(request({ generation: cycle }))).rejects.toThrow("canonicalJson: circular structure");
    await expect(wrapped.generate(request({ generation: [1n] }))).rejects.toThrow("canonicalJson: BigInt");
  });

  it("ignores nested inherited toJSON when computing canonical request keys", async () => {
    const { withModelResponseCache } = api();
    const toJSON = vi.fn(() => ({ value: "rewritten" }));
    const nested = Object.assign(Object.create({ toJSON }) as { value: string }, { value: "original" });
    const generate = vi.fn(async () => ({ content: "ok" }));
    const cache = referenceCache();
    const wrapped = withModelResponseCache(provider(generate), cache);
    await wrapped.generate(request({ metadata: { nested } }));
    await wrapped.generate(request({ metadata: { nested: { value: "original" } } }));
    await wrapped.generate(request({ metadata: { nested: { value: "rewritten" } } }));
    expect(cache.get.mock.calls[0]?.[0]).toBe(cache.get.mock.calls[1]?.[0]);
    expect(cache.get.mock.calls[2]?.[0]).not.toBe(cache.get.mock.calls[0]?.[0]);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(toJSON).not.toHaveBeenCalled();
  });

  it("canonicalizes reordered own object keys at every nesting level", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const generate = vi.fn(async () => ({ content: "ok" }));
    const wrapped = withModelResponseCache(provider(generate), new InMemoryModelResponseCache());
    const first = request({
      metadata: { z: 1, a: { right: 2, left: 1 } },
      tools: [{ name: "lookup", description: "Look up", inputSchema: { type: "object", properties: { z: { type: "number" }, a: { type: "string" } } } }],
      responseFormat: { type: "json_schema", name: "answer", schema: { type: "object", properties: { z: { type: "number" }, a: { type: "string" } } } }
    });
    const reordered: ModelRequest = {
      responseFormat: { schema: { properties: { a: { type: "string" }, z: { type: "number" } }, type: "object" }, name: "answer", type: "json_schema" },
      metadata: { a: { left: 1, right: 2 }, z: 1 },
      modalities: ["text"],
      tools: [{ inputSchema: { properties: { a: { type: "string" }, z: { type: "number" } }, type: "object" }, description: "Look up", name: "lookup" }],
      messages: [{ content: "Hello", role: "user" }],
      agent: { instructions: "Answer precisely.", model: "cache:model", name: "Cached", id: "cached" }
    };
    await wrapped.generate(first);
    await wrapped.generate(reordered);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("preserves array order in messages and generation controls", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const generate = vi.fn(async () => ({ content: "ok" }));
    const wrapped = withModelResponseCache(provider(generate), new InMemoryModelResponseCache());
    const messages: ModelRequest["messages"] = [{ role: "user", content: "one" }, { role: "assistant", content: "two" }];
    await wrapped.generate(request({ messages, stop: ["one", "two"] }));
    await wrapped.generate(request({ messages: [...messages].reverse(), stop: ["one", "two"] }));
    await wrapped.generate(request({ messages, stop: ["two", "one"] }));
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it("excludes signal identity from the key", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const generate = vi.fn(async () => ({ content: "ok" }));
    const wrapped = withModelResponseCache(provider(generate), new InMemoryModelResponseCache());
    await wrapped.generate(request({ signal: new AbortController().signal }));
    await wrapped.generate(request({ signal: new AbortController().signal }));
    await wrapped.generate(request());
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("isolates provider ids even when sharing a cache and agent.model", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const cache = new InMemoryModelResponseCache();
    const a = vi.fn(async () => ({ content: "A" }));
    const b = vi.fn(async () => ({ content: "B" }));
    const first = withModelResponseCache(provider(a, "provider-a"), cache);
    const second = withModelResponseCache(provider(b, "provider-b"), cache);
    for (let i = 0; i < 2; i += 1) {
      await expect(first.generate(request())).resolves.toEqual({ content: "A" });
      await expect(second.generate(request())).resolves.toEqual({ content: "B" });
    }
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("passes only a stable 64-character digest to the cache, not prompt or metadata text", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const first = withModelResponseCache(provider(), cache);
    const second = withModelResponseCache(provider(), cache);
    const input = request({ metadata: { sensitive: "private-fixture-value" } });
    await first.generate(input);
    await second.generate(input);
    const key = cache.get.mock.calls[0]?.[0];
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(key).not.toContain("private-fixture-value");
    expect(cache.get.mock.calls[1]?.[0]).toBe(key);
    expect(cache.set).toHaveBeenCalledTimes(1);
    expect(cache.set.mock.calls[0]?.[0]).toBe(key);
  });

  it("ignores inherited request fields without evaluating their getters", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const inherited = vi.fn(() => { throw new Error("inherited request field was read"); });
    const prototype = Object.defineProperties({}, {
      metadata: { enumerable: true, get: inherited },
      temperature: { enumerable: true, get: inherited },
      signal: { enumerable: true, get: inherited },
      vendorSetting: { enumerable: true, get: inherited }
    });
    const input = Object.assign(Object.create(prototype) as ModelRequest, request());
    const generate = vi.fn(async () => ({ content: "ok" }));
    const wrapped = withModelResponseCache(provider(generate), new InMemoryModelResponseCache());
    await wrapped.generate(input);
    await wrapped.generate(request());
    expect(generate).toHaveBeenCalledTimes(1);
    expect(inherited).not.toHaveBeenCalled();
  });

  it("handles null-prototype requests and includes an own __proto__ field in identity", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const generate = vi.fn(async () => ({ content: "ok" }));
    const wrapped = withModelResponseCache(provider(generate), new InMemoryModelResponseCache());
    const input = Object.assign(Object.create(null) as ModelRequest, request());
    await wrapped.generate(input);
    await wrapped.generate(request());
    Object.defineProperty(input, "__proto__", { value: { generation: "different" }, enumerable: true });
    await wrapped.generate(input);
    await wrapped.generate(input);
    expect(generate).toHaveBeenCalledTimes(2);
  });
});

describe("withModelResponseCache failures and policy", () => {
  it("propagates provider errors unchanged and never caches them", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const failure = new Error("provider failed");
    const generate = vi.fn(async () => ({ content: "recovered" })).mockRejectedValueOnce(failure);
    const wrapped = withModelResponseCache(provider(generate), cache);
    await expect(wrapped.generate(request())).rejects.toBe(failure);
    expect(cache.set).not.toHaveBeenCalled();
    await expect(wrapped.generate(request())).resolves.toEqual({ content: "recovered" });
    await expect(wrapped.generate(request())).resolves.toEqual({ content: "recovered" });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it("never caches a provider AbortError even without a request signal", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const abort = new DOMException("cancelled", "AbortError");
    const generate = vi.fn(async () => ({ content: "ok" })).mockRejectedValueOnce(abort);
    const wrapped = withModelResponseCache(provider(generate), cache);
    await expect(wrapped.generate(request())).rejects.toBe(abort);
    expect(cache.set).not.toHaveBeenCalled();
    await wrapped.generate(request());
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("rejects a pre-aborted request even when an identical response is cached", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const generate = vi.fn(async () => ({ content: "ok" }));
    const wrapped = withModelResponseCache(provider(generate), cache);
    await wrapped.generate(request());
    cache.get.mockClear();
    cache.set.mockClear();
    const controller = new AbortController();
    const reason = { cancelled: true };
    controller.abort(reason);
    await expect(wrapped.generate(request({ signal: controller.signal }))).rejects.toBe(reason);
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it.each(["hit", "miss"] as const)("rejects cancellation during a cache lookup on a %s", async (kind) => {
    const { withModelResponseCache } = api();
    const controller = new AbortController();
    const reason = new Error("cancelled during lookup");
    const cache = referenceCache();
    cache.get.mockImplementationOnce(async () => {
      controller.abort(reason);
      return kind === "hit" ? { content: "cached" } : undefined;
    });
    const generate = vi.fn(async () => ({ content: "ok" }));
    const wrapped = withModelResponseCache(provider(generate), cache);
    await expect(wrapped.generate(request({ signal: controller.signal }))).rejects.toBe(reason);
    expect(generate).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
    await wrapped.generate(request());
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("does not store a successful provider result after its request was aborted", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const controller = new AbortController();
    const reason = new Error("cancelled during provider call");
    const generate = vi.fn(async () => ({ content: "ok" })).mockImplementationOnce(async () => {
      controller.abort(reason);
      return { content: "late response" };
    });
    const wrapped = withModelResponseCache(provider(generate), cache);
    await expect(wrapped.generate(request({ signal: controller.signal }))).rejects.toBe(reason);
    expect(cache.set).not.toHaveBeenCalled();
    await expect(wrapped.generate(request())).resolves.toEqual({ content: "ok" });
    await wrapped.generate(request());
    expect(generate).toHaveBeenCalledTimes(2);
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it("shouldCache false bypasses both reads and writes, including already cached responses", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const generate = vi.fn(async () => ({ content: "live" }));
    const inner = provider(generate);
    const input = request();
    await withModelResponseCache(inner, cache).generate(input);
    cache.get.mockClear();
    cache.set.mockClear();
    generate.mockClear();
    const shouldCache = vi.fn((received: ModelRequest) => { expect(received).toBe(input); return false; });
    const wrapped = withModelResponseCache(inner, cache, { shouldCache });
    await wrapped.generate(input);
    await wrapped.generate(input);
    expect(shouldCache).toHaveBeenCalledTimes(2);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });

  it("supports a request-dependent predicate without disabling eligible hits", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const generate = vi.fn(async () => ({ content: "ok" }));
    const wrapped = withModelResponseCache(provider(generate), new InMemoryModelResponseCache(), {
      shouldCache: (input) => input.temperature === 0
    });
    for (let i = 0; i < 2; i += 1) {
      await wrapped.generate(request({ temperature: 0 }));
      await wrapped.generate(request({ temperature: 1 }));
    }
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it("does not read an inherited shouldCache option", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const inherited = vi.fn(() => { throw new Error("inherited shouldCache was read"); });
    const options = Object.create(Object.defineProperty({}, "shouldCache", { get: inherited })) as CacheOptions;
    const generate = vi.fn(async () => ({ content: "ok" }));
    const wrapped = withModelResponseCache(provider(generate), new InMemoryModelResponseCache(), options);
    await wrapped.generate(request());
    await wrapped.generate(request());
    expect(generate).toHaveBeenCalledTimes(1);
    expect(inherited).not.toHaveBeenCalled();
  });
});

describe("withModelResponseCache cloning", () => {
  it("isolates a custom reference-retaining cache from provider-owned responses", async () => {
    const { withModelResponseCache } = api();
    const original = response();
    const cache = referenceCache();
    const wrapped = withModelResponseCache(provider(async () => original), cache);
    await wrapped.generate(request());
    mutate(original);
    expect([...cache.entries.values()]).toEqual([response()]);
    await expect(wrapped.generate(request())).resolves.toEqual(response());
  });

  it("isolates stored responses from mutations to the initial miss result", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const wrapped = withModelResponseCache(provider(async () => response()), cache);
    const miss = await wrapped.generate(request());
    mutate(miss);
    expect([...cache.entries.values()]).toEqual([response()]);
    await expect(wrapped.generate(request())).resolves.toEqual(response());
  });

  it("isolates every cache hit when a custom cache returns the same reference", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const generate = vi.fn(async () => response());
    const wrapped = withModelResponseCache(provider(generate), cache);
    await wrapped.generate(request());
    const hit = await wrapped.generate(request());
    mutate(hit);
    expect([...cache.entries.values()]).toEqual([response()]);
    const next = await wrapped.generate(request());
    expect(next).toEqual(response());
    expect(next).not.toBe(hit);
    expect(generate).toHaveBeenCalledTimes(1);
  });
});

describe("withModelResponseCache streaming bypass", () => {
  it("forwards every stream event and this without reading or writing even a warm cache", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const input = request({ signal: new AbortController().signal });
    const chunks: ModelStreamEvent[] = [
      { kind: "model.stream.started", metadata: { fixture: true } },
      { kind: "model.stream.raw", raw: { sequence: 1 } },
      { kind: "model.stream.reasoning", content: "thinking" },
      { kind: "model.stream.delta", content: "answer" },
      { kind: "model.stream.tool_call", toolCall: { id: "call", name: "lookup", arguments: {} } },
      { kind: "model.stream.completed", response: response() }
    ];
    const inner: ModelProvider = {
      ...provider(vi.fn(async () => ({ content: "cached generate" }))),
      stream: vi.fn(function(this: ModelProvider, received: ModelRequest) {
        expect(this).toBe(inner);
        expect(received).toBe(input);
        return (async function* () { yield* chunks; })();
      })
    };
    const shouldCache = vi.fn(() => true);
    const wrapped = withModelResponseCache(inner, cache, { shouldCache });
    await wrapped.generate(input);
    cache.get.mockClear();
    cache.set.mockClear();
    shouldCache.mockClear();
    for (let i = 0; i < 2; i += 1) {
      const received = await events(wrapped, input);
      expect(received).toEqual(chunks);
      received.forEach((event, index) => { expect(event).toBe(chunks[index]); });
    }
    expect(inner.stream).toHaveBeenCalledTimes(2);
    expect(inner.generate).toHaveBeenCalledTimes(1);
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
    expect(shouldCache).not.toHaveBeenCalled();
  });

  it("propagates partial-stream failures unchanged and does not cache partial responses", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const failure = new Error("stream interrupted");
    const chunk: ModelStreamEvent = { kind: "model.stream.delta", content: "partial" };
    const stream = vi.fn(async function* () { yield chunk; throw failure; });
    const wrapped = withModelResponseCache({ ...provider(), stream }, cache);
    for (let i = 0; i < 2; i += 1) {
      const iterator = wrapped.stream!(request())[Symbol.asyncIterator]();
      expect(await iterator.next()).toEqual({ done: false, value: chunk });
      await expect(iterator.next()).rejects.toBe(failure);
    }
    expect(stream).toHaveBeenCalledTimes(2);
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });

  it("forwards failed events and propagates early stream closure to the provider", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const closed = vi.fn();
    const failed: ModelStreamEvent = { kind: "model.stream.failed", error: "fixture failure" };
    const inner: ModelProvider = { ...provider(), async *stream() {
      try { yield failed; yield { kind: "model.stream.delta", content: "unread" }; }
      finally { closed(); }
    } };
    const wrapped = withModelResponseCache(inner, cache);
    for await (const event of wrapped.stream!(request())) { expect(event).toBe(failed); break; }
    expect(closed).toHaveBeenCalledTimes(1);
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });
});

describe("withModelResponseCache provider wrapper conventions", () => {
  const optionalFields = ["supports", "toolResultMedia", "capabilities", "limits", "route", "billingSource",
    "billing", "hardBudget", "honorsMaxOutputTokens", "smokeContract", "stream", OMEGA_MODEL_PROVIDER_SPEND_BINDING] as const;

  it.each(optionalFields)("does not copy Object.prototype declaration %s", (key) => {
    const { withModelResponseCache } = api();
    const inner = { id: "bare", async generate() { return { content: "ok" }; } } as ModelProvider;
    const inherited = vi.fn(() => { throw new Error("Object.prototype declaration was read"); });
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
    let wrapped: ModelProvider;
    try {
      Object.defineProperty(Object.prototype, key, { configurable: true, get: inherited });
      wrapped = withModelResponseCache(inner, referenceCache());
      // Read live getters too, not just construction-time declarations.
      if (Object.hasOwn(wrapped, key)) Reflect.get(wrapped, key);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, key);
      else Object.defineProperty(Object.prototype, key, previous);
    }
    expect(inherited).not.toHaveBeenCalled();
    expect(Object.hasOwn(wrapped, key)).toBe(false);
  });

  it.each(["id", "generate"] as const)("rejects Object.prototype-only required %s without reading it", (key) => {
    const { withModelResponseCache } = api();
    const inner = provider();
    Reflect.deleteProperty(inner, key);
    const inherited = vi.fn(() => key === "id" ? "polluted" : async () => ({ content: "polluted" }));
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
    let failure: unknown;
    try {
      Object.defineProperty(Object.prototype, key, { configurable: true, get: inherited });
      try { withModelResponseCache(inner, referenceCache()); } catch (error) { failure = error; }
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, key);
      else Object.defineProperty(Object.prototype, key, previous);
    }
    expect(inherited).not.toHaveBeenCalled();
    expect(failure).toBeInstanceOf(TypeError);
  });

  it("preserves class prototype declarations and dispatch with the original receiver", async () => {
    const { withModelResponseCache } = api();
    class BaseProvider implements ModelProvider {
      get id() { return "class-provider"; }
      get supports(): ModelProvider["supports"] { return ["text"]; }
      get toolResultMedia(): ModelProvider["toolResultMedia"] { return ["image"]; }
      get billing() { return "free" as const; }
      get billingSource() { return "caller" as const; }
      get honorsMaxOutputTokens() { return true; }
      get hardBudget() { return { estimateInputTokens: () => 1 }; }
      get capabilities() { return unknownModelCapabilitySet(); }
      get limits() { return { outputTokens: { value: 64, source: "inferred" as const } }; }
      get route() { return { providerId: "test", endpointId: "default", modelId: "class" }; }
      get smokeContract() { return { description: "fixture", expectedResponse: () => "ok" }; }
      get [OMEGA_MODEL_PROVIDER_SPEND_BINDING]() {
        return { protocol: "omega-spend-budget/v1" as const, ledgerId: "class", ledger: {} };
      }
      async generate() { expect(this).toBe(inner); return { content: "ok" }; }
      async *stream(): AsyncIterable<ModelStreamEvent> {
        expect(this).toBe(inner);
        yield { kind: "model.stream.completed", response: { content: "ok" } };
      }
    }
    class Provider extends BaseProvider {}
    const inner = new Provider();
    const wrapped = withModelResponseCache(inner, referenceCache());
    expect(wrapped.id).toBe("class-provider");
    for (const key of optionalFields) expect(Object.hasOwn(wrapped, key)).toBe(true);
    expect(wrapped.billing).toBe("free");
    await expect(wrapped.generate(request())).resolves.toEqual({ content: "ok" });
    expect(await events(wrapped, request())).toEqual([{ kind: "model.stream.completed", response: { content: "ok" } }]);
  });

  it("preserves declarations, capabilities, spend binding, request identity and provider this", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const input = request();
    const inner: ModelProvider = {
      ...provider(), billing: "paid", billingSource: "caller", honorsMaxOutputTokens: true, requestModel: "cache-model",
      capabilities: unknownModelCapabilitySet(),
      limits: { outputTokens: { value: 2048, source: "inferred" } },
      route: { providerId: "test", endpointId: "default", modelId: "cache:model" },
      hardBudget: { estimateInputTokens: () => 1 }, toolResultMedia: ["image"],
      smokeContract: { description: "deterministic cache fixture", expectedResponse: () => "ok" },
      [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: { protocol: "omega-spend-budget/v1", ledgerId: "test", ledger: {} },
      generate: vi.fn(async function(this: ModelProvider, received: ModelRequest) {
        expect(this).toBe(inner);
        expect(received).toBe(input);
        return { content: "ok" };
      })
    };
    const wrapped = withModelResponseCache(inner, new InMemoryModelResponseCache());
    for (const key of ["id", "supports", "capabilities", "limits", "route", "requestModel", "billing", "billingSource", "honorsMaxOutputTokens", "hardBudget", "toolResultMedia", "smokeContract"] as const) {
      expect(wrapped[key]).toBe(inner[key]);
    }
    expect(wrapped[OMEGA_MODEL_PROVIDER_SPEND_BINDING]).toBe(inner[OMEGA_MODEL_PROVIDER_SPEND_BINDING]);
    expect(wrapped.stream).toBeUndefined();
    await expect(wrapped.generate(input)).resolves.toEqual({ content: "ok" });
    await wrapped.generate(input);
    expect(inner.generate).toHaveBeenCalledTimes(1);
  });

  it("does not invent optional declarations or streaming for a bare provider", () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const wrapped = withModelResponseCache(provider(), new InMemoryModelResponseCache());
    for (const key of ["capabilities", "limits", "route", "requestModel", "billingSource", "billing", "hardBudget", "honorsMaxOutputTokens", "smokeContract"] as const) {
      expect(Object.hasOwn(wrapped, key)).toBe(false);
    }
    expect(wrapped.stream).toBeUndefined();
  });

  it("keeps dynamic supports and tool-result-media declarations live", () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    let supports: ModelProvider["supports"] = ["text"];
    let media: ModelProvider["toolResultMedia"] = ["image"];
    const inner: ModelProvider = { ...provider(), get supports() { return supports; }, get toolResultMedia() { return media; } };
    const wrapped = withModelResponseCache(inner, new InMemoryModelResponseCache());
    supports = ["text", "image"];
    media = ["image", "audio"];
    expect(wrapped.supports).toBe(supports);
    expect(wrapped.toolResultMedia).toBe(media);
  });

  it("preserves a composite physical mapper and caching around the mapped provider", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const inner = provider();
    const composite = createRetryingModelProvider(inner, { maxRetries: 0 });
    const wrapped = withModelResponseCache(composite, new InMemoryModelResponseCache());
    const map = wrapped[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP];
    expect(map).toBeTypeOf("function");
    const generate = vi.fn(async () => ({ content: "mapped" }));
    const mapper = vi.fn((leaf: ModelProvider): ModelProvider => {
      expect(leaf).toBe(inner);
      return { ...leaf, generate };
    });
    const mapped = map!.call(wrapped, mapper);
    await expect(mapped.generate(request())).resolves.toEqual({ content: "mapped" });
    await expect(mapped.generate(request())).resolves.toEqual({ content: "mapped" });
    expect(mapper).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it.each(["plain", "composite"] as const)("composes with a physical rate limiter at the declared %s boundary", async (kind) => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const generate = vi.fn(async () => ({ content: "ok" }));
    const limiter = { acquire: vi.fn(async () => {}) };
    const inner = provider(generate);
    const source = kind === "plain" ? inner : createRetryingModelProvider(inner, { maxRetries: 0 });
    const wrapped = withModelRateLimit(withModelResponseCache(source, new InMemoryModelResponseCache()), limiter);
    await wrapped.generate(request());
    await wrapped.generate(request());
    expect(generate).toHaveBeenCalledTimes(1);
    // A plain cached leaf is opaque; only a declared composite map puts the limiter inside the cache.
    expect(limiter.acquire).toHaveBeenCalledTimes(kind === "plain" ? 2 : 1);
  });

  it("preserves a caller override over an inherited composite physical map", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const generate = vi.fn(async () => ({ content: "underlying" }));
    const composite = createRetryingModelProvider(provider(generate), { maxRetries: 0 });
    const opaque = Object.create(composite) as ModelProvider;
    opaque.generate = vi.fn(async () => ({ content: "override" }));
    const wrapped = withModelResponseCache(opaque, new InMemoryModelResponseCache());
    await expect(wrapped.generate(request())).resolves.toEqual({ content: "override" });
    await wrapped.generate(request());
    expect(opaque.generate).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
  });
});

describe("model response cache review regressions", () => {
  it("caches ordinary responses when WebAssembly is absent", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const cache = new InMemoryModelResponseCache();
    const generate = vi.fn(async () => response());
    const wrapped = withModelResponseCache(provider(generate), cache);
    vi.stubGlobal("WebAssembly", undefined);
    try {
      await cache.set("direct", response());
      await expect(cache.get("direct")).resolves.toEqual(response());
      await expect(wrapped.generate(request())).resolves.toEqual(response());
      await expect(wrapped.generate(request())).resolves.toEqual(response());
      expect(generate).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("materializes class response fields before cloning direct entries and wrapper hits", async () => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const original = response();
    class BaseResponse implements ModelResponse {
      get content() { return original.content; }
      get toolCalls() { return original.toolCalls; }
      get usage() { return original.usage; }
      get metadata() { return original.metadata; }
      get raw() { return original.raw; }
    }
    class Response extends BaseResponse {}
    const value = new Response();
    const memory = new InMemoryModelResponseCache();
    await memory.set("class", value);
    await expect(memory.get("class")).resolves.toEqual(response());
    const cache = referenceCache();
    const generate = vi.fn(async () => value);
    const wrapped = withModelResponseCache(provider(generate), cache);
    expect(await wrapped.generate(request())).toBe(value);
    await expect(wrapped.generate(request())).resolves.toEqual(response());
    expect(generate).toHaveBeenCalledTimes(1);
    cache.get.mockResolvedValue(value);
    const hit = await wrapped.generate(request());
    expect(hit).toEqual(response());
    mutate(hit);
    expect(original).toEqual(response());
  });

  it.each(["plain", "class"] as const)("preserves %s response root aliases across storage and wrapper hits", async (kind) => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    class Response implements ModelResponse {
      get content() { return "answer"; }
      get raw(): unknown { return this; }
    }
    const value: ModelResponse = kind === "class" ? new Response() : { content: "answer" };
    if (kind === "plain") value.raw = value;
    const links = {
      root: value,
      array: [value],
      map: new Map<unknown, unknown>([[value, value], ["root", value]]),
      set: new Set([value]),
      error: new Error("root cause", { cause: value })
    };
    Object.defineProperty(value, "links", { value: links, enumerable: true });
    const assertAliases = (hit: ModelResponse | undefined) => {
      expect(hit).toBeDefined();
      expect(hit).not.toBe(value);
      expect(hit!.content).toBe("answer");
      expect(hit!.raw).toBe(hit);
      const cloned = Reflect.get(hit!, "links") as typeof links;
      expect(cloned.root).toBe(hit);
      expect(cloned.root.content).toBe("answer");
      expect(cloned.array[0]).toBe(hit);
      expect(cloned.map.get(hit)).toBe(hit);
      expect(cloned.map.get("root")).toBe(hit);
      expect(cloned.set.has(hit!)).toBe(true);
      expect(cloned.error.cause).toBe(hit);
    };
    const memory = new InMemoryModelResponseCache();
    await memory.set("root", value);
    assertAliases(await memory.get("root"));
    const first = (await memory.get("root"))!;
    first.content = "mutated";
    assertAliases(await memory.get("root"));
    for (const cache of [referenceCache(), new InMemoryModelResponseCache()]) {
      const generate = vi.fn(async () => value);
      const wrapped = withModelResponseCache(provider(generate), cache);
      expect(await wrapped.generate(request())).toBe(value);
      const hit = await wrapped.generate(request());
      assertAliases(hit);
      hit.content = "mutated";
      assertAliases(await wrapped.generate(request()));
      expect(generate).toHaveBeenCalledTimes(1);
    }
  });

  it("does not materialize response declarations from Object.prototype", async () => {
    const { InMemoryModelResponseCache } = api();
    class Response implements ModelResponse { get content() { return "answer"; } }
    const inherited = vi.fn(() => { throw new Error("Object.prototype response metadata was read"); });
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "metadata");
    const cache = new InMemoryModelResponseCache();
    let hit: ModelResponse | undefined;
    try {
      Object.defineProperty(Object.prototype, "metadata", { configurable: true, get: inherited });
      await cache.set("class", new Response());
      hit = await cache.get("class");
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "metadata");
      else Object.defineProperty(Object.prototype, "metadata", previous);
    }
    expect(hit).toEqual({ content: "answer" });
    expect(Object.hasOwn(hit!, "metadata")).toBe(false);
    expect(inherited).not.toHaveBeenCalled();
  });

  it("distinguishes empty stop arrays from sparse stop arrays before lookup", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const generate = vi.fn(async () => ({ content: "ok" }));
    const wrapped = withModelResponseCache(provider(generate), cache);
    await wrapped.generate(request({ stop: [] }));
    await wrapped.generate(request({ stop: new Array<unknown>(1) }));
    await wrapped.generate(request({ stop: [undefined] }));
    expect(cache.get.mock.calls[0]?.[0]).not.toBe(cache.get.mock.calls[1]?.[0]);
    expect(cache.get.mock.calls[1]?.[0]).toBe(cache.get.mock.calls[2]?.[0]);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it.each(["generate", "stream", "physical map"] as const)("dispatches %s without reading caller function bind or call", async (kind) => {
    const { withModelResponseCache } = api();
    const inner: ModelProvider = {
      ...provider(),
      async generate() { expect(this).toBe(inner); return { content: "ok" }; },
      async *stream() { expect(this).toBe(inner); yield { kind: "model.stream.completed" as const, response: { content: "ok" } }; },
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP](map) { expect(this).toBe(inner); return map(provider()); }
    };
    const fn = kind === "generate" ? inner.generate : kind === "stream" ? inner.stream! : inner[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!;
    const previous = Object.getPrototypeOf(fn);
    const inherited = vi.fn(() => { throw new Error("caller function dispatch property was read"); });
    const prototype = Object.defineProperties(Object.create(previous) as object, {
      bind: { get: inherited }, call: { get: inherited }
    });
    try {
      Object.setPrototypeOf(fn, prototype);
      const wrapped = withModelResponseCache(inner, referenceCache());
      await expect(wrapped.generate(request())).resolves.toEqual({ content: "ok" });
      expect(await events(wrapped, request())).toEqual([{ kind: "model.stream.completed", response: { content: "ok" } }]);
      const map = wrapped[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!;
      const mapped = Reflect.apply(map, wrapped, [(leaf: ModelProvider) => leaf]) as ModelProvider;
      await expect(mapped.generate(request())).resolves.toEqual({ content: "ok" });
      expect(inherited).not.toHaveBeenCalled();
    } finally {
      Object.setPrototypeOf(fn, previous);
    }
  });

  it("keeps an opaque budgeted composite unresolved after caching for memory recall", async () => {
    const { withModelResponseCache } = api();
    const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (let index = 0; index < 4; index += 1) {
      await memory.put({ scope: "workspace", workspaceId: "cache-test", content: `orbit ledger ${index}`, tags: [], importance: 0.5 });
    }
    const generate = vi.fn(async () => ({ content: "[m4] [m1]" }));
    const inner: ModelProvider = { ...provider(generate), route: { providerId: "fixture", endpointId: "local", modelId: "cache:model" } };
    const composite = createRetryingModelProvider(inner, { maxRetries: 0 });
    const opaque = Object.create(composite) as ModelProvider;
    opaque.generate = generate;
    const budgeted = createSpendBudgetedModelProvider(opaque, createSpendBudgetLedger({ policy: { maxRunTokens: 10000 } }));
    expect(Object.hasOwn(budgeted, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP)).toBe(false);
    const cache = referenceCache();
    cache.get.mockResolvedValue({ content: "[m4] [m1]" });
    const wrapped = withModelResponseCache(budgeted, cache);
    const onEvent = vi.fn();
    const onSkipped = vi.fn();
    const recall = createAgentMemoryRecall({ agent: request().agent, provider: wrapped, onEvent, onSkipped });
    const selected = await recall!(memory, { text: "orbit ledger", scopes: ["workspace"], workspaceId: "cache-test", limit: 2 });
    expect(selected).toHaveLength(2);
    expect(generate).not.toHaveBeenCalled();
    expect(cache.get).not.toHaveBeenCalled();
    expect(onSkipped).toHaveBeenCalledWith(expect.objectContaining({ code: "route_unresolved" }));
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "memory.selection.fallback" }));
  });

  it("keeps a cached plain physical provider eligible for createAgentMemoryRecall", async () => {
    const { withModelResponseCache } = api();
    const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (let index = 0; index < 4; index += 1) {
      await memory.put({ scope: "workspace", workspaceId: "cache-test", content: `orbit ledger ${index}`, tags: [], importance: 0.5 });
    }
    const generate = vi.fn(async () => ({ content: "[m4] [m1]" }));
    const inner: ModelProvider = { ...provider(generate), route: { providerId: "fixture", endpointId: "local", modelId: "cache:model" } };
    const wrapped = withModelResponseCache(inner, referenceCache());
    const onEvent = vi.fn();
    const recall = createAgentMemoryRecall({ agent: request().agent, provider: wrapped, onEvent });
    const selected = await recall!(memory, { text: "orbit ledger", scopes: ["workspace"], workspaceId: "cache-test", limit: 2 });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(selected).toHaveLength(2);
    expect(onEvent).not.toHaveBeenCalled();
    expect(Object.hasOwn(wrapped, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP)).toBe(false);
    expect(wrapped.route).toBe(inner.route);
  });

  it("rejects shared WebAssembly.Memory on direct set and preserves the existing entry", async () => {
    const { InMemoryModelResponseCache } = api();
    const cache = new InMemoryModelResponseCache();
    const previous = response();
    await cache.set("key", previous);
    const raw = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    await expect(cache.set("key", { content: "unsafe", raw })).rejects.toThrow(
      new TypeError("Model response cache cannot isolate shared memory.")
    );
    await expect(cache.get("key")).resolves.toEqual(previous);
  });

  it("rejects shared WebAssembly.Memory on wrapper miss without storing", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const raw = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const generate = vi.fn(async (): Promise<ModelResponse> => ({ content: "unsafe", raw }));
    const wrapped = withModelResponseCache(provider(generate), cache);
    await expect(wrapped.generate(request())).rejects.toThrow(
      new TypeError("Model response cache cannot isolate shared memory.")
    );
    expect(generate).toHaveBeenCalledTimes(1);
    expect(cache.set).not.toHaveBeenCalled();
    expect(cache.entries.size).toBe(0);
  });

  it.each(["buffer", "view", "map", "set", "error cause"])("rejects shared memory in %s without changing storage", async (shape) => {
    const { InMemoryModelResponseCache, withModelResponseCache } = api();
    const shared = new SharedArrayBuffer(1);
    const raw = shape === "buffer" ? shared : shape === "view" ? new Uint8Array(shared)
      : shape === "map" ? new Map([[shared, "value"]]) : shape === "set" ? new Set([shared])
      : new Error("shared cause", { cause: shared });
    const unsafe: ModelResponse = { content: "unsafe", raw };
    const memory = new InMemoryModelResponseCache();
    await memory.set("key", { content: "previous" });
    await expect(memory.set("key", unsafe)).rejects.toThrow("shared memory");
    await expect(memory.get("key")).resolves.toEqual({ content: "previous" });
    const custom = referenceCache();
    await expect(withModelResponseCache(provider(async () => unsafe), custom).generate(request())).rejects.toThrow("shared memory");
    expect(custom.set).not.toHaveBeenCalled();
    custom.get.mockResolvedValue(unsafe);
    await expect(withModelResponseCache(provider(), custom).generate(request())).rejects.toThrow("shared memory");
  });

  it("retains isolated ordinary buffers and cyclic raw data", async () => {
    const { InMemoryModelResponseCache } = api();
    const bytes = new Uint8Array([1]);
    const raw: { bytes: Uint8Array; self?: unknown } = { bytes };
    raw.self = raw;
    const cache = new InMemoryModelResponseCache();
    await cache.set("key", { content: "ok", raw });
    bytes[0] = 2;
    const hit = (await cache.get("key"))!.raw as typeof raw;
    expect(hit.bytes[0]).toBe(1);
    expect(hit.self).toBe(hit);
    hit.bytes[0] = 3;
    expect(((await cache.get("key"))!.raw as typeof raw).bytes[0]).toBe(1);
  });

  it("handles a synchronous cache throw after abort without an unhandled rejection", async () => {
    const { withModelResponseCache } = api();
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const cache: Cache = { get() { controller.abort(reason); throw new Error("lookup failed"); }, async set() {} };
    await expect(withModelResponseCache(provider(), cache).generate(request({ signal: controller.signal }))).rejects.toBe(reason);
    // Vitest also reports unhandled rejections; allow Node's rejection reporting turn to run.
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it("cancels a pending write and observes its later rejection", async () => {
    const { withModelResponseCache } = api();
    const controller = new AbortController();
    let started!: () => void;
    const writeStarted = new Promise<void>((resolve) => { started = resolve; });
    let failWrite!: (error: Error) => void;
    const cache: Cache = {
      async get() { return undefined; },
      set() { started(); return new Promise<void>((_resolve, reject) => { failWrite = reject; }); }
    };
    const reason = new Error("cancelled writing");
    const pending = withModelResponseCache(provider(), cache).generate(request({ signal: controller.signal }));
    const rejected = expect(pending).rejects.toBe(reason);
    await writeStarted;
    controller.abort(reason);
    await rejected;
    failWrite(new Error("late write failure"));
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it.each(["hit", "miss"] as const)("bypasses a stale %s when messages change during lookup", async (kind) => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    let release!: (value: ModelResponse | undefined) => void;
    let entered!: () => void;
    const lookupStarted = new Promise<void>((resolve) => { entered = resolve; });
    cache.get.mockImplementationOnce(() => { entered(); return new Promise((resolve) => { release = resolve; }); });
    const generate = vi.fn(async (input: ModelRequest): Promise<ModelResponse> => ({ content: String(input.messages[0]!.content) }));
    const wrapped = withModelResponseCache(provider(generate), cache);
    const input = request({ messages: [{ role: "user", content: "A" }] });
    const pending = wrapped.generate(input);
    await lookupStarted;
    input.messages[0] = { role: "user", content: "B" };
    release(kind === "hit" ? { content: "A" } : undefined);
    await expect(pending).resolves.toEqual({ content: "B" });
    expect(cache.set).not.toHaveBeenCalled();
    await expect(wrapped.generate(request({ messages: [{ role: "user", content: "A" }] }))).resolves.toEqual({ content: "A" });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("does not store under an old digest when generation mutates the request", async () => {
    const { withModelResponseCache } = api();
    const cache = referenceCache();
    const generate = vi.fn(async (input: ModelRequest): Promise<ModelResponse> => {
      input.messages[0] = { role: "user", content: "B" };
      return { content: "B" };
    });
    const wrapped = withModelResponseCache(provider(generate), cache);
    await expect(wrapped.generate(request())).resolves.toEqual({ content: "B" });
    expect(cache.set).not.toHaveBeenCalled();
  });
});
