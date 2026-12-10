import { describe, expect, it, vi } from "vitest";
import { markModelTransportFinal } from "./model-retry.js";
import { withModelRateLimit } from "./model-rate-limiter.js";
import { unknownModelCapabilitySet } from "./model-registry/capabilities.js";
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, OMEGA_MODEL_PROVIDER_SPEND_BINDING, type ModelProvider, type ModelRequest, type ModelStreamEvent } from "./types.js";

// A runtime import lets every named contract fail individually in the tests-only RED commit.
async function load() {
  const path = "./model-fallbacks.js";
  return await import(path) as typeof import("./model-fallbacks.js");
}
const request = { agent: {}, messages: [], tools: [], modalities: ["text"] } as unknown as ModelRequest;
const response = { content: "ok" };
const chunk: ModelStreamEvent = { kind: "model.stream.delta", content: "ok" };
function provider(id: string, error?: unknown): ModelProvider {
  return { id, supports: ["text"], generate: vi.fn(async () => { if (error !== undefined) throw error; return response; }) };
}
function streaming(id: string, error?: unknown, first?: ModelStreamEvent): ModelProvider {
  return { ...provider(id), stream: vi.fn(async function* () { if (first) yield first; if (error !== undefined) throw error; }) };
}
async function collect(p: ModelProvider, req = request) {
  const events: ModelStreamEvent[] = [];
  for await (const event of p.stream!(req)) events.push(event);
  return events;
}

describe("withModelFallbacks", () => {
  it("returns primary success without touching fallbacks and preserves receiver/request", async () => {
    const { withModelFallbacks } = await load();
    const primary = provider("primary");
    primary.generate = vi.fn(async function(this: ModelProvider, req) { expect(this).toBe(primary); expect(req).toEqual(request); return response; });
    const fallback = provider("fallback");
    expect(await withModelFallbacks(primary, [fallback]).generate(request)).toBe(response);
    expect(fallback.generate).not.toHaveBeenCalled();
  });
  it("falls back in order after transient failures with one-based transition info", async () => {
    const { withModelFallbacks } = await load();
    const a = { status: 503 }; const b = { status: 429 };
    const onFallback = vi.fn();
    expect(await withModelFallbacks(provider("a", a), [provider("b", b), provider("c")], { onFallback }).generate(request)).toBe(response);
    expect(onFallback.mock.calls).toEqual([[{ from: "a", to: "b", error: a, attempt: 1 }], [{ from: "b", to: "c", error: b, attempt: 2 }]]);
  });
  it.each([{ status: 401 }, { status: 400, message: "context length exceeded" }, { status: 404, message: "unsupported model" }])("does not fall back on client error %j", async (error) => {
    const { withModelFallbacks } = await load(); const fallback = provider("b");
    await expect(withModelFallbacks(provider("a", error), [fallback]).generate(request)).rejects.toBe(error);
    expect(fallback.generate).not.toHaveBeenCalled();
  });
  it("allows custom shouldFallback and honors rejection", async () => {
    const { withModelFallbacks } = await load(); const error = { status: 400 }; const predicate = vi.fn(() => true);
    expect(await withModelFallbacks(provider("a", error), [provider("b")], { shouldFallback: predicate }).generate(request)).toBe(response);
    expect(predicate).toHaveBeenCalledWith(error);
    await expect(withModelFallbacks(provider("a", error), [provider("b")], { shouldFallback: () => false }).generate(request)).rejects.toBe(error);
  });
  it.each(["generate", "stream"] as const)("aborted signal prevents initial %s attempt", async (mode) => {
    const { withModelFallbacks } = await load(); const controller = new AbortController(); const reason = { stop: true }; controller.abort(reason);
    const primary = streaming("a"); const wrapped = withModelFallbacks(primary, [provider("b")]);
    await expect(mode === "generate" ? wrapped.generate({ ...request, signal: controller.signal }) : collect(wrapped, { ...request, signal: controller.signal })).rejects.toBe(reason);
    expect(primary.generate).not.toHaveBeenCalled(); expect(primary.stream).not.toHaveBeenCalled();
  });
  it.each(["predicate", "callback"] as const)("abort inside %s prevents next attempt", async (where) => {
    const { withModelFallbacks } = await load(); const controller = new AbortController(); const reason = new Error("stop"); const fallback = provider("b"); const callback = vi.fn();
    const wrapped = withModelFallbacks(provider("a", { status: 503 }), [fallback], {
      shouldFallback: () => { if (where === "predicate") controller.abort(reason); return true; },
      onFallback: () => { callback(); controller.abort(reason); }
    });
    await expect(wrapped.generate({ ...request, signal: controller.signal })).rejects.toBe(reason);
    expect(fallback.generate).not.toHaveBeenCalled(); expect(callback).toHaveBeenCalledTimes(where === "callback" ? 1 : 0);
  });
  it("abort during a failed attempt bypasses predicate and fallback", async () => {
    const { withModelFallbacks } = await load(); const controller = new AbortController(); const reason = new Error("stop"); const predicate = vi.fn(() => true);
    const primary = provider("a"); primary.generate = async () => { controller.abort(reason); throw reason; };
    await expect(withModelFallbacks(primary, [provider("b")], { shouldFallback: predicate }).generate({ ...request, signal: controller.signal })).rejects.toBe(reason);
    expect(predicate).not.toHaveBeenCalled();
  });
  it.each([markModelTransportFinal({ status: 503 }), new Error("outer", { cause: markModelTransportFinal({ status: 503 }) }), { name: "AbortError" }, { status: 503, replaySafe: false }])("terminal errors resist custom predicates: %j", async (error) => {
    const { withModelFallbacks } = await load(); const predicate = vi.fn(() => true); const fallback = provider("b");
    await expect(withModelFallbacks(provider("a", error), [fallback], { shouldFallback: predicate }).generate(request)).rejects.toBe(error);
    expect(predicate).not.toHaveBeenCalled(); expect(fallback.generate).not.toHaveBeenCalled();
  });
  it("aggregates exhausted providers structurally with a fixed public message", async () => {
    const { withModelFallbacks, ModelFallbackError } = await load();
    const a = { status: 503, message: "SECRET" }; const b = { status: 429 };
    const error = await withModelFallbacks(provider("SECRET-a", a), [provider("b", b)]).generate(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError); expect(error).toBeInstanceOf(ModelFallbackError);
    expect(error).toMatchObject({ message: "All model providers failed.", errors: [a, b], failures: [{ providerId: "SECRET-a", error: a }, { providerId: "b", error: b }] });
  });
  it("aggregates an empty fallback list only when primary failure is eligible", async () => {
    const { withModelFallbacks } = await load(); const error = { status: 503 };
    await expect(withModelFallbacks(provider("a", error), []).generate(request)).rejects.toMatchObject({ failures: [{ providerId: "a", error }] });
  });
  it("propagates a later non-transient failure unchanged", async () => {
    const { withModelFallbacks } = await load(); const error = { status: 400 };
    await expect(withModelFallbacks(provider("a", { status: 503 }), [provider("b", error)]).generate(request)).rejects.toBe(error);
  });
  it("stream falls back before first chunk preserving receiver and request", async () => {
    const { withModelFallbacks } = await load(); const fallback = streaming("b");
    fallback.stream = async function* (this: ModelProvider, req) { expect(this).toBe(fallback); expect(req).toEqual(request); yield chunk; };
    expect(await collect(withModelFallbacks(streaming("a", { status: 503 }), [fallback]))).toEqual([chunk]);
  });
  it.each(["model.stream.delta", "model.stream.started", "model.stream.raw"] as const)("never falls back after any emitted %s chunk", async (kind) => {
    const { withModelFallbacks } = await load(); const error = { status: 503 }; const fallback = streaming("b"); const predicate = vi.fn(() => true);
    const iterator = withModelFallbacks(streaming("a", error, { kind }), [fallback], { shouldFallback: predicate }).stream!(request)[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({ kind }); await expect(iterator.next()).rejects.toBe(error);
    expect(fallback.stream).not.toHaveBeenCalled(); expect(predicate).not.toHaveBeenCalled();
  });
  it("empty successful stream does not fall back", async () => {
    const { withModelFallbacks } = await load(); const fallback = streaming("b");
    expect(await collect(withModelFallbacks(streaming("a"), [fallback]))).toEqual([]); expect(fallback.stream).not.toHaveBeenCalled();
  });
  it("missing primary stream stays absent; missing fallback stream uses generate", async () => {
    const { withModelFallbacks } = await load();
    expect(withModelFallbacks(provider("a"), [streaming("b")]).stream).toBeUndefined();
    const fallback = provider("b"); expect(await collect(withModelFallbacks(streaming("a", { status: 503 }), [fallback]))).toEqual([{ kind: "model.stream.completed", response, metadata: { fallback: true } }]);
    expect(fallback.generate).toHaveBeenCalledWith(request);
  });
  it("aggregates stream and generate-only fallback failures", async () => {
    const { withModelFallbacks } = await load(); const a = { status: 503 }; const b = { status: 429 };
    await expect(collect(withModelFallbacks(streaming("a", a), [provider("b", b)]))).rejects.toMatchObject({ errors: [a, b] });
  });
  it("terminal stream failures resist custom predicates", async () => {
    const { withModelFallbacks } = await load(); const error = markModelTransportFinal({ status: 503 }); const fallback = streaming("b");
    await expect(collect(withModelFallbacks(streaming("a", error), [fallback], { shouldFallback: () => true }))).rejects.toBe(error); expect(fallback.stream).not.toHaveBeenCalled();
  });
  it("stream callback abort prevents fallback", async () => {
    const { withModelFallbacks } = await load(); const controller = new AbortController(); const reason = new Error("stop"); const fallback = streaming("b");
    await expect(collect(withModelFallbacks(streaming("a", { status: 503 }), [fallback], { onFallback: () => controller.abort(reason) }), { ...request, signal: controller.signal })).rejects.toBe(reason);
    expect(fallback.stream).not.toHaveBeenCalled();
  });
  it("declarations describe primary without claiming a composite spend binding", async () => {
    const { withModelFallbacks } = await load();
    const primary: ModelProvider = { ...provider("a"), capabilities: unknownModelCapabilitySet(), limits: { outputTokens: { value: 100, source: "inferred" } }, route: { providerId: "p", endpointId: "e", modelId: "m" }, billingSource: "caller", billing: "paid", honorsMaxOutputTokens: true, toolResultMedia: ["image"], hardBudget: { estimateInputTokens: () => 1 }, smokeContract: { description: "fixture", expectedResponse: () => "ok" }, [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: { protocol: "omega-spend-budget/v1", ledgerId: "test", ledger: {} } };
    const wrapped = withModelFallbacks(primary, [provider("b")]);
    expect(wrapped[OMEGA_MODEL_PROVIDER_SPEND_BINDING]).toBeUndefined();
    for (const key of ["id", "supports", "capabilities", "limits", "route", "billingSource", "billing", "honorsMaxOutputTokens", "toolResultMedia", "hardBudget", "smokeContract"] as const) expect(wrapped[key]).toBe(primary[key]);
  });
  it("ignores Object.prototype declaration pollution and inherited options getters", async () => {
    const { withModelFallbacks } = await load(); const getter = vi.fn(() => { throw new Error("polluted read"); });
    const keys = ["capabilities", "limits", "route", "billingSource", "billing", "hardBudget", "honorsMaxOutputTokens", "toolResultMedia", "smokeContract"] as const;
    const descriptors = keys.map(key => Object.getOwnPropertyDescriptor(Object.prototype, key));
    const options = Object.create(Object.defineProperties({}, { shouldFallback: { get: getter }, onFallback: { get: getter } })) as Parameters<typeof withModelFallbacks>[2];
    try {
      for (const key of keys) Object.defineProperty(Object.prototype, key, { get: getter, configurable: true });
      const wrapped = withModelFallbacks(provider("a", { status: 503 }), [provider("b")], options);
      for (const key of keys) expect(Object.hasOwn(wrapped, key)).toBe(false);
      expect(await wrapped.generate(request)).toBe(response); expect(getter).not.toHaveBeenCalled();
    } finally {
      keys.forEach((key, index) => {
        const descriptor = descriptors[index];
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      });
    }
  });
  it("physical mapping and outer rate limiting cover every attempted provider", async () => {
    const { withModelFallbacks } = await load(); const wrapped = withModelFallbacks(provider("a", { status: 503 }), [provider("b")]);
    const map = vi.fn((p: ModelProvider) => p); wrapped[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!(map); expect(map.mock.calls.map(([p]) => p.id)).toEqual(["a", "b"]);
    const acquire = vi.fn(async () => {}); expect(await withModelRateLimit(wrapped, { acquire }).generate(request)).toBe(response); expect(acquire).toHaveBeenCalledTimes(2);
  });
});


describe("fallback repair regressions", () => {
  it("retains class-prototype declarations including billing source", async () => {
    const { withModelFallbacks } = await load();
    const declarations = {
      capabilities: unknownModelCapabilitySet(), limits: { outputTokens: { value: 100, source: "inferred" } },
      route: { providerId: "p", endpointId: "e", modelId: "m" }, billingSource: "managed",
      billing: "paid", honorsMaxOutputTokens: true, toolResultMedia: ["image"],
      hardBudget: { estimateInputTokens: () => 1 }, smokeContract: { description: "fixture", expectedResponse: () => "ok" }
    } satisfies Partial<ModelProvider>;
    class DeclaredProvider implements ModelProvider {
      id = "class-primary";
      supports = ["text", "image"] as const;
      async generate() { return response; }
    }
    for (const [key, value] of Object.entries(declarations)) {
      Object.defineProperty(DeclaredProvider.prototype, key, { get() { expect(this).toBe(primary); return value; } });
    }
    const primary = new DeclaredProvider();
    const wrapped = withModelFallbacks(primary, []);
    for (const [key, value] of Object.entries(declarations)) expect(Reflect.get(wrapped, key)).toBe(value);
  });

  it("preserves the ChatCompletionsCompatibleProvider user-message image bridge in the runtime", async () => {
    const { withModelFallbacks } = await load();
    const { ChatCompletionsCompatibleProvider, ProviderRegistry } = await import("./models.js");
    const { OmegaRuntime } = await import("./runtime.js");
    const { ToolRegistry } = await import("./tools.js");
    const bodies: { messages: Array<{ role: string; content: unknown }> }[] = [];
    const primary = new ChatCompletionsCompatibleProvider({
      id: "bridge", model: "fixture-vision", baseUrl: "https://example.test/v1", toolResultImageBridge: "user-message",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ choices: [{ message: bodies.length === 1
          ? { content: "", tool_calls: [{ id: "snap-1", type: "function", function: { name: "snap", arguments: "{}" } }] }
          : { content: "image received" } }] });
      }
    });
    const execute = vi.fn((_input: unknown, context: Parameters<Parameters<ToolRegistry["register"]>[0]["execute"]>[1]) => {
      context.emitMedia?.([{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }]);
      return { attached: true };
    });
    const tools = new ToolRegistry().register({
      name: "snap", description: "Take a picture.", inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true, resultMedia: ["image"], approval: { mode: "never", reason: "Hermetic fixture." } }, execute
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(withModelFallbacks(primary, [])), tools, streaming: "off", maxTurns: 3 });
    const result = await runtime.run({ id: "bridge-agent", name: "Bridge", instructions: "Inspect once.", model: "bridge", modalities: ["text", "image"], tools: ["snap"], sandbox: { mode: "none" } }, { input: "Inspect it." });
    expect(result.content).toBe("image received");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]!.messages).toContainEqual(expect.objectContaining({ role: "user", content: expect.arrayContaining([
      expect.objectContaining({ type: "image_url", image_url: expect.objectContaining({ url: "data:image/png;base64,aW1hZ2U=" }) })
    ]) }));
  }, 30_000);

  it.each(["generate", "stream"] as const)("uses class-prototype billing sources for managed-to-managed velocity fallback in %s", async mode => {
    const { withModelFallbacks } = await load();
    const { OneKeyGatewayRefusalError } = await import("./one-key-gateway.js");
    const refusal = new OneKeyGatewayRefusalError({ providerId: "a", status: 429, gatewayCode: "managed_spend_velocity", code: "ONE_KEY_GATEWAY_REFUSED", retry: "retry-after", gatewayEvidence: { dispatched: false } });
    class ManagedProvider implements ModelProvider {
      id = "managed"; supports = ["text"] as const;
      get billingSource() { return "managed" as const; }
      async generate() { return response; }
      async *stream() { yield chunk; }
    }
    const a = new ManagedProvider(); const b = new ManagedProvider();
    a.generate = async () => { throw refusal; }; a.stream = async function* () { throw refusal; };
    const wrapped = withModelFallbacks(a, [b], { shouldFallback: () => true });
    expect(await (mode === "generate" ? wrapped.generate(request) : collect(wrapped))).toEqual(mode === "generate" ? response : [chunk]);
  });

  it.each([
    ["cause", "generate"], ["cause", "stream"], ["AggregateError", "generate"], ["AggregateError", "stream"]
  ] as const)("blocks wrapped velocity refusals through %s in %s", async (shape, mode) => {
    const { withModelFallbacks } = await load();
    const { OneKeyGatewayRefusalError } = await import("./one-key-gateway.js");
    const refusal = new OneKeyGatewayRefusalError({ providerId: "a", status: 429, gatewayCode: "managed_spend_velocity", code: "ONE_KEY_GATEWAY_REFUSED", retry: "retry-after", gatewayEvidence: { dispatched: false } });
    const caused = new Error("provider failed", { cause: refusal });
    const aggregate = new AggregateError([new Error("unrelated"), caused], "provider failed");
    Object.defineProperty(caused, "errors", { value: [aggregate] }); // Cycle plus a reachable refusal.
    const error = shape === "cause" ? caused : aggregate;
    for (const intermediate of [false, true]) {
      const a = { ...streaming("a", error), billingSource: "managed" as const }; a.generate = async () => { throw error; };
      const b = { ...streaming("b", { status: 503 }), billingSource: "managed" as const }; b.generate = async () => { throw { status: 503 }; };
      const c = { ...provider("c"), billingSource: "caller" as const };
      const wrapped = withModelFallbacks(a, intermediate ? [b, c] : [c], { shouldFallback: () => true });
      await expect(mode === "generate" ? wrapped.generate(request) : collect(wrapped)).rejects.toBe(refusal);
      expect(c.generate).not.toHaveBeenCalled();
    }
  });

  it("bounds velocity refusal traversal and ignores untyped or inherited array entries", async () => {
    const { withModelFallbacks } = await load();
    const { OneKeyGatewayRefusalError } = await import("./one-key-gateway.js");
    const refusal = new OneKeyGatewayRefusalError({ providerId: "a", status: 429, gatewayCode: "managed_spend_velocity", code: "ONE_KEY_GATEWAY_REFUSED", retry: "retry-after", gatewayEvidence: { dispatched: false } });
    let deep: Error = refusal;
    for (let i = 0; i < 9; i++) deep = new Error("wrapper", { cause: deep });
    const cycle = new Error("cycle"); Object.defineProperty(cycle, "cause", { value: cycle });
    const sparse: unknown[] = new Array(1);
    const prototype = Object.create(Array.prototype) as object;
    Object.defineProperty(prototype, "0", { value: refusal }); Object.setPrototypeOf(sparse, prototype);
    const aggregate = new AggregateError([], "sparse"); Object.defineProperty(aggregate, "errors", { value: sparse });
    for (const error of [deep, cycle, aggregate, { gatewayCode: "managed_spend_velocity", status: 429 }]) {
      const a = { ...provider("a", error), billingSource: "managed" as const };
      const b = { ...provider("b"), billingSource: "caller" as const };
      expect(await withModelFallbacks(a, [b], { shouldFallback: () => true }).generate(request)).toBe(response);
    }
  });

  it.each(["generate", "stream", "generate-only stream"] as const)("projects media per physical attempt and retains originals in %s", async mode => {
    const { withModelFallbacks } = await load();
    const req: ModelRequest = { ...request, messages: [
      { role: "assistant", content: "", toolCalls: [{ id: "snap-1", name: "snap", arguments: {} }] },
      { role: "tool", toolCallId: "snap-1", name: "snap", content: [{ type: "text", text: "capture" }, { type: "image", mimeType: "image/png", data: "aW1hZ2U=" }] }
    ], tools: [{ name: "snap", description: "Capture.", inputSchema: { type: "object" }, metadata: { annotations: { resultMedia: ["image"] } } }], modalities: ["text", "image"] };
    const original = structuredClone(req);
    for (const continueToImageProvider of [false, true]) {
      const seen: ModelRequest[] = [];
      const a: ModelProvider = { ...provider("a"), supports: ["text", "image"], toolResultMedia: ["image"] };
      a.generate = async r => { seen.push(r); throw { status: 503 }; };
      a.stream = async function* (r) { await a.generate(r); };
      const b = provider("b");
      b.generate = vi.fn(async r => {
        seen.push(r);
        if (Array.isArray(r.messages[1]!.content)) throw { status: 400, message: "unsupported image" };
        if (continueToImageProvider) throw { status: 503 };
        return response;
      });
      if (mode === "stream") b.stream = async function* (r) { await b.generate(r); yield chunk; };
      const c: ModelProvider = { ...provider("c"), supports: ["text", "image"], toolResultMedia: ["image"] };
      c.generate = async r => { seen.push(r); return response; };
      if (mode === "stream") c.stream = async function* (r) { await c.generate(r); yield chunk; };
      const wrapped = withModelFallbacks(a, continueToImageProvider ? [b, c] : [b]);
      const result = await (mode === "generate" ? wrapped.generate(req) : collect(wrapped, req));
      expect(result).toEqual(mode === "generate" ? response : mode === "stream" ? [chunk] : [{ kind: "model.stream.completed", response, metadata: { fallback: true } }]);
      expect(seen[0]).toEqual(original);
      expect(seen[1]!.messages[0]).toEqual(original.messages[0]);
      expect(seen[1]!.messages[1]).toMatchObject({ role: "tool", toolCallId: "snap-1", name: "snap", content: "capture\n[image:image/png omitted: unsupported transport]" });
      expect(seen[1]!.tools).toEqual([]);
      if (continueToImageProvider) expect(seen[2]).toEqual(original);
      expect(req).toEqual(original);
    }
  });
});


describe("fallback safety regressions", () => {
  it.each(["generate", "stream"] as const)("retains mask snapshots during credential rotation in %s", async mode => {
    const { withModelFallbacks } = await load();
    const { registerKnownSecretValuesSource, maskModelRequestForProvider } = await import("./provider-secret-mask.js");
    const secret = "synthetic-fallback-credential-12345";
    let values = [secret];
    const unregister = registerKnownSecretValuesSource(() => values);
    const req = { ...request, messages: [{ role: "tool", content: secret }] } as ModelRequest;
    const seen: unknown[] = [];
    const inspect = (r: ModelRequest) => { seen.push(maskModelRequestForProvider(r).messages[0]!.content); };
    const a = provider("a"); const b = provider("b");
    a.generate = async r => { inspect(r); values = []; throw { status: 503 }; };
    b.generate = async r => { inspect(r); return response; };
    a.stream = async function* (r) { await a.generate(r); };
    b.stream = async function* (r) { await b.generate(r); yield chunk; };
    try {
      const wrapped = withModelFallbacks(a, [b]);
      await (mode === "generate" ? wrapped.generate(req) : collect(wrapped, req));
      expect(seen).toHaveLength(2); expect(seen[0]).not.toBe(secret); expect(seen[1]).toBe(seen[0]);
      expect(req.messages[0]!.content).toBe(secret);
    } finally { unregister(); }
  });

  it.each(["generate", "construction", "pull", "cleanup"] as const)("retains physical dispatch authority through replacement errors at %s", async phase => {
    const { withModelFallbacks } = await load();
    const { startOneKeyGatewayAttempt, isOneKeyReplayForbidden } = await import("./one-key-gateway-evidence.js");
    const fail = () => { startOneKeyGatewayAttempt(x => x).response({ dispatched: true }); throw { status: 503 }; };
    const a = provider("a"); const b = provider("b"); a.generate = async () => fail();
    a.stream = () => {
      if (phase === "construction") fail();
      return { [Symbol.asyncIterator]() { return {
        async next() { if (phase === "pull") fail(); return { done: false as const, value: chunk }; },
        async return() { fail(); return { done: true as const, value: undefined }; }
      }; } };
    };
    const wrapped = withModelFallbacks(a, [b], { shouldFallback: () => true });
    const run = phase === "generate" ? wrapped.generate(request) : phase === "cleanup"
      ? (async () => { for await (const event of wrapped.stream!(request)) { void event; break; } })()
      : collect(wrapped);
    const error = await run.catch(e => e);
    expect(isOneKeyReplayForbidden(error)).toBe(true); expect(b.generate).not.toHaveBeenCalled();
  });

  it.each(["generate", "stream"] as const)("preserves velocity billing restrictions across managed failures in %s", async mode => {
    const { withModelFallbacks } = await load();
    const { OneKeyGatewayRefusalError } = await import("./one-key-gateway.js");
    const refusal = new OneKeyGatewayRefusalError({ providerId: "a", status: 429, gatewayCode: "managed_spend_velocity", code: "ONE_KEY_GATEWAY_REFUSED", retry: "retry-after", gatewayEvidence: { dispatched: false } });
    for (const intermediate of [false, true]) {
      const a = { ...streaming("a", refusal), billingSource: "managed" as const }; a.generate = async () => { throw refusal; };
      const b = { ...streaming("b", { status: 503 }), billingSource: "managed" as const }; b.generate = async () => { throw { status: 503 }; };
      const c = { ...provider("c"), billingSource: "caller" as const };
      const wrapped = withModelFallbacks(a, intermediate ? [b, c] : [c], { shouldFallback: () => true });
      await expect(mode === "generate" ? wrapped.generate(request) : collect(wrapped)).rejects.toBe(refusal);
      expect(c.generate).not.toHaveBeenCalled();
    }
  });

  it.each(["generate", "stream", "generate-only stream"] as const)("retains managed velocity restrictions in nested fallbacks without leaking across %s calls", async mode => {
    const { withModelFallbacks } = await load();
    const { OneKeyGatewayRefusalError } = await import("./one-key-gateway.js");
    const refusal = new OneKeyGatewayRefusalError({ providerId: "a", status: 429, gatewayCode: "managed_spend_velocity", code: "ONE_KEY_GATEWAY_REFUSED", retry: "retry-after", gatewayEvidence: { dispatched: false } });
    const a = { ...streaming("a", refusal), billingSource: "managed" as const };
    a.generate = async () => { throw refusal; };
    let entered!: () => void; let release!: () => void;
    const pending = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    let pause = true;
    class ManagedProvider implements ModelProvider {
      id = "b"; supports = ["text"] as const;
      get billingSource() { return "managed" as const; }
      async generate(): Promise<never> {
        if (pause) { pause = false; entered(); await resume; }
        throw { status: 503 };
      }
    }
    const b: ModelProvider = new ManagedProvider();
    if (mode === "stream") b.stream = async function* (req) { await b.generate(req); };
    const c = { ...streaming("c", undefined, chunk), billingSource: "caller" as const };
    const nested = withModelFallbacks(b, [c]);
    const outer = withModelFallbacks(a, [nested], { shouldFallback: () => true });
    const invoke = (p: ModelProvider) => mode === "generate" || mode === "generate-only stream" && p === nested ? p.generate(request) : collect(p);
    const restricted = invoke(outer).catch((error: unknown) => error);
    await pending;
    try {
      // The same composite and request can independently reach caller billing while the restricted call is suspended.
      expect(await invoke(nested)).toEqual(mode === "stream" ? [chunk] : response);
      expect(mode === "stream" ? c.stream : c.generate).toHaveBeenCalledTimes(1);
      vi.mocked(c.generate).mockClear(); vi.mocked(c.stream!).mockClear();
    } finally { release(); }
    expect(await restricted).toBe(refusal);
    expect(c.generate).not.toHaveBeenCalled(); expect(c.stream).not.toHaveBeenCalled();
    expect(await invoke(nested)).toEqual(mode === "stream" ? [chunk] : response);
  });

  it.each([
    ["cause", "generate"], ["cause", "stream"], ["AggregateError", "generate"], ["AggregateError", "stream"]
  ] as const)("wrapped mask refusal through %s bypasses predicate and fallback in %s", async (shape, mode) => {
    const { withModelFallbacks } = await load();
    const { registerKnownSecretValuesSource, maskModelRequestForProvider, isProviderMaskRefusal } = await import("./provider-secret-mask.js");
    const unregister = registerKnownSecretValuesSource(() => ["[redacted]-fixture-collision"]);
    let refusal: unknown;
    try { maskModelRequestForProvider({ ...request, messages: [{ role: "tool", content: "[redacted]-fixture-collision" }] } as ModelRequest); } catch (error) { refusal = error; } finally { unregister(); }
    expect(isProviderMaskRefusal(refusal)).toBe(true);
    const error = shape === "cause" ? new Error("provider failed", { cause: refusal }) : new AggregateError([refusal], "provider failed");
    const a = streaming("a", error); a.generate = async () => { throw error; };
    const b = streaming("b"); const predicate = vi.fn(() => true);
    const wrapped = withModelFallbacks(a, [b], { shouldFallback: predicate });
    await expect(mode === "generate" ? wrapped.generate(request) : collect(wrapped)).rejects.toBe(error);
    expect(predicate).not.toHaveBeenCalled(); expect(b.generate).not.toHaveBeenCalled(); expect(b.stream).not.toHaveBeenCalled();
  });

  it.each(["generate", "stream"] as const)("mask refusal cannot be overridden in %s", async mode => {
    const { withModelFallbacks } = await load();
    const { registerKnownSecretValuesSource, maskModelRequestForProvider, isProviderMaskRefusal } = await import("./provider-secret-mask.js");
    const unregister = registerKnownSecretValuesSource(() => ["[redacted]-fixture-collision"]);
    let refusal: unknown;
    try { maskModelRequestForProvider({ ...request, messages: [{ role: "tool", content: "[redacted]-fixture-collision" }] } as ModelRequest); } catch (e) { refusal = e; } finally { unregister(); }
    expect(isProviderMaskRefusal(refusal)).toBe(true);
    const a = streaming("a", refusal); a.generate = async () => { throw refusal; };
    const b = provider("b"); const predicate = vi.fn(() => true);
    const wrapped = withModelFallbacks(a, [b], { shouldFallback: predicate });
    await expect(mode === "generate" ? wrapped.generate(request) : collect(wrapped)).rejects.toBe(refusal);
    expect(predicate).not.toHaveBeenCalled(); expect(b.generate).not.toHaveBeenCalled();
  });

  it.each(["generate", "delta", "empty", "completed"] as const)("does not expose late success after cancellation: %s", async mode => {
    const { withModelFallbacks } = await load();
    const controller = new AbortController(); const reason = new Error("stop");
    const a = streaming("a", { status: 503 }); const b = provider("b");
    const succeed = async () => { await Promise.resolve(); controller.abort(reason); return response; };
    a.generate = succeed; b.generate = succeed;
    if (mode !== "completed") a.stream = async function* () { await succeed(); if (mode === "delta") yield chunk; };
    const wrapped = withModelFallbacks(a, [b]); const req = { ...request, signal: controller.signal };
    await expect(mode === "generate" ? wrapped.generate(req) : collect(wrapped, req)).rejects.toBe(reason);
  });

  it("maps fallback spend accounting even when the primary already has the same ledger", async () => {
    const { withModelFallbacks } = await load();
    const { createSpendBudgetedModelProvider, createSpendBudgetLedger } = await import("./spend-budget.js");
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 100, reserveOutputTokens: 10 } });
    const physical = (id: string): ModelProvider => ({ ...provider(id), billing: "free", honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 5 } });
    const a = physical("a"); a.generate = async () => { throw { status: 503 }; };
    const b = physical("b"); b.generate = async () => ({ content: "ok", usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } });
    const chain = withModelFallbacks(createSpendBudgetedModelProvider(a, ledger), [b]);
    expect(chain[OMEGA_MODEL_PROVIDER_SPEND_BINDING]).toBeUndefined();
    const budgeted = createSpendBudgetedModelProvider(chain, ledger);
    expect(budgeted).not.toBe(chain);
    await budgeted.generate(request);
    expect(ledger.snapshot().totalTokens).toBe(75);
  });
});
