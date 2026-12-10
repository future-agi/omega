import { getEventListeners } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EchoModelProvider } from "./models.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import type { Retriever, RetrieverDocument, MultiQueryRetrieverOptions } from "./multi-query-retriever.js";

let createMultiQueryRetriever: typeof import("./multi-query-retriever.js").createMultiQueryRetriever;
beforeEach(async () => {
  ({ createMultiQueryRetriever } = await import("./multi-query-retriever.js"));
});

function provider(content: ModelResponse["content"] = "alpha\nbeta\ngamma"): ModelProvider {
  return { id: "fixture", supports: ["text"], generate: vi.fn(async () => ({ content })) };
}
function base(): Retriever {
  return { invoke: vi.fn(async (query: string) => [doc(query)]) };
}
function doc(pageContent: string, metadata: Record<string, unknown> = {}, id?: string): RetrieverDocument {
  return { pageContent, metadata, ...(id === undefined ? {} : { id }) };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function unsafe<T>(value: unknown): T { return value as T; }

describe("multi-query retriever (offline fixtures)", () => {
  it("trims, strips numbering and bullets, drops blanks, dedupes case-insensitively and caps", async () => {
    const retriever = base();
    await createMultiQueryRetriever({ retriever, provider: provider(" 1. alpha \n\n- beta\n2) ALPHA\n* gamma\n• delta"), queryCount: 3 }).invoke("original");
    expect(vi.mocked(retriever.invoke).mock.calls).toEqual([["original"], ["alpha"], ["beta"], ["gamma"]]);
  });
  it("preserves numeric and signed query prefixes that are not list markers", async () => {
    const retriever = base();
    const queries = ["3.5mm headphone adapter", "192.168.1.1 configuration", "-10 degrees freezing point"];
    await createMultiQueryRetriever({ retriever, provider: provider(queries.join("\n")), includeOriginal: false }).invoke("original");
    expect(vi.mocked(retriever.invoke).mock.calls).toEqual(queries.map(query => [query]));
  });
  it("defaults to three variants, includes original first and avoids repeating it", async () => {
    const retriever = base();
    await createMultiQueryRetriever({ retriever, provider: provider("ORIGINAL\nalpha\nbeta\ngamma") }).invoke("original");
    expect(vi.mocked(retriever.invoke).mock.calls).toEqual([["original"], ["alpha"], ["beta"]]);
  });
  it("supports includeOriginal false and empty text without inventing queries", async () => {
    const retriever = base();
    const result = await createMultiQueryRetriever({ retriever, provider: provider(" \n"), includeOriginal: false }).invoke("original");
    expect(result).toEqual([]);
    expect(retriever.invoke).not.toHaveBeenCalled();
  });
  it("uses the provider request contract, custom prompt/model and method receivers", async () => {
    const signal = new AbortController().signal;
    const p: ModelProvider = { id: "fixture", supports: ["text"], async generate(request) {
      expect(this).toBe(p);
      expect(request).toMatchObject({ agent: { model: "chosen" }, messages: [{ role: "user", content: "custom original 2" }], tools: [], modalities: ["text"], signal });
      return { content: "alpha" };
    } };
    const retriever: Retriever = { async invoke() { expect(this).toBe(retriever); return []; } };
    const prompt = vi.fn((q: string, n: number) => `custom ${q} ${n}`);
    await createMultiQueryRetriever({ retriever, provider: p, model: "chosen", queryCount: 2, prompt, signal }).invoke("original");
    expect(prompt).toHaveBeenCalledWith("original", 2);
  });
  it("accepts a real EchoModelProvider and a class retriever with its receiver", async () => {
    class ClassRetriever implements Retriever {
      readonly queries: string[] = [];
      async invoke(query: string): Promise<RetrieverDocument[]> {
        this.queries.push(query);
        return [doc(query)];
      }
    }
    const retriever = new ClassRetriever();
    const result = await createMultiQueryRetriever({ provider: new EchoModelProvider(), retriever, prompt: () => "alpha\nbeta" }).invoke("original");
    expect(retriever.queries).toEqual(["original", "Echo: alpha", "beta"]);
    expect(result).toEqual(retriever.queries.map(query => doc(query)));
  });
  it("accepts inherited class provider identity and preserves the provider receiver", async () => {
    class ClassProvider implements ModelProvider {
      readonly supports = ["text"] as const;
      readonly route = "class-fixture";
      readonly requests: ModelRequest[] = [];
      get id(): string { return this.route; }
      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return { content: this.route };
      }
    }
    const p = new ClassProvider();
    const retriever = base();
    const onError = vi.fn();
    await createMultiQueryRetriever({ provider: p, retriever, includeOriginal: false, onError }).invoke("original");
    expect(p.requests[0]?.agent.model).toBe("class-fixture");
    expect(retriever.invoke).toHaveBeenCalledExactlyOnceWith("class-fixture");
    expect(onError).not.toHaveBeenCalled();
  });
  it.each(["generate", "invoke", "id"] as const)("rejects Object.prototype injection of dependency %s", (key) => {
    const p = provider(); const retriever = base();
    const dependency = key === "invoke" ? retriever : p;
    const original = Object.getOwnPropertyDescriptor(Object.prototype, key);
    const getter = vi.fn(() => key === "id" ? "injected" : async () => []);
    Reflect.deleteProperty(dependency, key);
    let thrown: unknown;
    try {
      Object.defineProperty(Object.prototype, key, { configurable: true, get: getter });
      try { createMultiQueryRetriever({ provider: p, retriever }); } catch (error) { thrown = error; }
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, key);
      else Object.defineProperty(Object.prototype, key, original);
    }
    expect(thrown).toBeInstanceOf(TypeError);
    expect(getter).not.toHaveBeenCalled();
  });
  it("defaults agent model to provider id", async () => {
    const p = provider();
    await createMultiQueryRetriever({ retriever: base(), provider: p }).invoke("original");
    expect(vi.mocked(p.generate).mock.calls[0]?.[0].agent.model).toBe("fixture");
  });
  it("concatenates structured text parts and ignores nontext parts", async () => {
    const retriever = base();
    await createMultiQueryRetriever({ retriever, provider: provider([{ type: "text", text: "al" }, { type: "image", url: "fixture" }, { type: "text", text: "pha\nbeta" }]), includeOriginal: false }).invoke("original");
    expect(vi.mocked(retriever.invoke).mock.calls).toEqual([["alpha"], ["beta"]]);
  });
  it("reports unknown content discriminators and falls back to the excluded original", async () => {
    const retriever = base(); const onError = vi.fn();
    const content = unsafe<ModelResponse["content"]>([{ type: "texxt", text: "alpha" }]);
    const result = await createMultiQueryRetriever({ retriever, provider: provider(content), includeOriginal: false, onError }).invoke("original");
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(TypeError));
    expect(retriever.invoke).toHaveBeenCalledExactlyOnceWith("original");
    expect(result).toEqual([doc("original")]);
  });
  it("ignores every legitimate nontext content kind without reporting an error", async () => {
    const retriever = base(); const onError = vi.fn();
    const content: ModelResponse["content"] = [
      { type: "image", url: "fixture" }, { type: "audio", data: "fixture" },
      { type: "video", url: "fixture" }, { type: "file", data: "fixture" },
      { type: "event", name: "fixture", payload: {} }
    ];
    expect(await createMultiQueryRetriever({ retriever, provider: provider(content), includeOriginal: false, onError }).invoke("original")).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
    expect(retriever.invoke).not.toHaveBeenCalled();
  });
  it("dispatches concurrently and unions by input order rather than completion order", async () => {
    const gates = [deferred<RetrieverDocument[]>(), deferred<RetrieverDocument[]>(), deferred<RetrieverDocument[]>()];
    const started = deferred<void>();
    let i = 0;
    const retriever: Retriever = { invoke: vi.fn(() => { const gate = gates[i++]!; if (i === 3) started.resolve(); return gate.promise; }) };
    const first = doc("first", {}, "same");
    const pending = createMultiQueryRetriever({ retriever, provider: provider("alpha\nbeta"), includeOriginal: true }).invoke("original");
    await started.promise;
    expect(retriever.invoke).toHaveBeenCalledTimes(3);
    gates[2]!.resolve([doc("last"), doc("duplicate", {}, "same")]);
    gates[1]!.resolve([doc("middle")]);
    gates[0]!.resolve([first]);
    expect(await pending).toEqual([first, doc("middle"), doc("last")]);
  });
  it("dedupes canonical nested metadata but separates ids, arrays and different content", async () => {
    const a = doc("a", { z: [1, { b: 2, a: 1 }], a: true });
    const duplicate = doc("a", { a: true, z: [1, { a: 1, b: 2 }] });
    const distinct = [doc("a", { z: [2, 1] }), doc("b", a.metadata), doc("a", a.metadata, ""), doc("a", a.metadata, "id")];
    const retriever: Retriever = { async invoke() { return [a, duplicate, ...distinct]; } };
    expect(await createMultiQueryRetriever({ retriever, provider: provider("") }).invoke("original")).toEqual([a, ...distinct]);
  });
  it.each(["data", "getter"] as const)("dedupes idless documents without Object.prototype.id %s", async (kind) => {
    const rows = [doc("first"), doc("second"), doc("first"), doc("first", { different: true }), doc("identified", {}, "own-id")];
    const retriever: Retriever = { async invoke() { return rows; } };
    const wrapped = createMultiQueryRetriever({ retriever, provider: provider("") });
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "id");
    const getter = vi.fn(() => "injected");
    let result: RetrieverDocument[];
    try {
      Object.defineProperty(Object.prototype, "id", kind === "data"
        ? { configurable: true, writable: true, value: "injected" }
        : { configurable: true, get: getter });
      result = await wrapped.invoke("original");
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "id");
      else Object.defineProperty(Object.prototype, "id", original);
    }
    expect(getter).not.toHaveBeenCalled();
    expect(result).toEqual([rows[0], rows[1], rows[3], rows[4]]);
    expect(Object.hasOwn(result[0]!, "id")).toBe(false);
  });
  it("does not mutate frozen queries, responses, documents or metadata", async () => {
    const d = Object.freeze(doc("text", Object.freeze({ nested: Object.freeze([1, 2]) })));
    const response = Object.freeze({ content: Object.freeze([Object.freeze({ type: "text", text: "alpha" })]) });
    const p = provider();
    p.generate = async () => unsafe<ModelResponse>(response);
    const options = Object.freeze({ provider: p, retriever: { invoke: async () => unsafe<RetrieverDocument[]>(Object.freeze([d])) } });
    expect(await createMultiQueryRetriever(options).invoke("original")).toEqual([d]);
    expect(response.content).toHaveLength(1);
  });
  it("falls back only to original on provider failure even when excluded, reporting error", async () => {
    const error = new Error("private detail");
    const p = provider(); p.generate = async () => { throw error; };
    const retriever = base(); const onError = vi.fn();
    expect(await createMultiQueryRetriever({ retriever, provider: p, includeOriginal: false, onError }).invoke("original")).toEqual([doc("original")]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(vi.mocked(retriever.invoke).mock.calls).toEqual([["original"]]);
  });
  it("reports opaque provider rejections without throwing during abort classification", async () => {
    let traps = 0;
    const opaque = new Proxy({}, { getPrototypeOf() { traps++; throw new Error("classification trap"); } });
    for (const error of [opaque, Object.create(DOMException.prototype) as unknown]) {
      const p = provider(); p.generate = async () => { throw error; };
      let reported: unknown;
      const retriever = base();
      const result = await createMultiQueryRetriever({ retriever, provider: p, onError: value => { reported = value; } }).invoke("original");
      expect(reported === error).toBe(true);
      expect(result).toEqual([doc("original")]);
    }
    expect(traps).toBe(0);
  });
  it("warns generically without disclosing the provider error or query", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const p = provider(); p.generate = async () => { throw new Error("secret-error"); };
      await createMultiQueryRetriever({ retriever: base(), provider: p }).invoke("secret-query");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]).toEqual([expect.any(String)]);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret-error|secret-query/);
    } finally { warn.mockRestore(); }
  });
  it("propagates reporting callback failures without retrieving", async () => {
    const p = provider(); p.generate = async () => { throw new Error("provider"); };
    const retriever = base(); const error = new Error("callback");
    await expect(createMultiQueryRetriever({ retriever, provider: p, onError: () => { throw error; } }).invoke("original")).rejects.toBe(error);
    expect(retriever.invoke).not.toHaveBeenCalled();
  });
  it("propagates retrieval rejection rather than falling back", async () => {
    const error = new Error("retrieval"); const onError = vi.fn();
    const retriever: Retriever = { async invoke() { throw error; } };
    await expect(createMultiQueryRetriever({ retriever, provider: provider(), onError }).invoke("original")).rejects.toBe(error);
    expect(onError).not.toHaveBeenCalled();
  });
  it("removes invocation abort listeners when retrieval fails with a pending sibling", async () => {
    const signal = new AbortController().signal;
    const sibling = deferred<RetrieverDocument[]>();
    const failure = new Error("retrieval failed");
    const retriever: Retriever = { invoke: vi.fn(async query => {
      if (query === "original") throw failure;
      return sibling.promise;
    }) };
    await expect(createMultiQueryRetriever({ retriever, provider: provider("alpha"), signal }).invoke("original")).rejects.toBe(failure);
    expect(retriever.invoke).toHaveBeenCalledTimes(2);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    // A late sibling rejection must remain observed after the invocation has failed.
    sibling.reject(new Error("late sibling failure"));
  });
  it.each([0, -1, 1.5, NaN, Infinity, "3", null])("rejects invalid queryCount %s", (queryCount) => {
    expect(() => createMultiQueryRetriever(unsafe<MultiQueryRetrieverOptions>({ retriever: base(), provider: provider(), queryCount }))).toThrow(/queryCount/);
  });
  it.each([{ includeOriginal: "yes" }, { model: "" }, { prompt: 3 }, { onError: 3 }, { signal: {} }, { retriever: {} }, { provider: {} }])("rejects invalid configuration %j", (extra) => {
    expect(() => createMultiQueryRetriever(unsafe<MultiQueryRetrieverOptions>({ retriever: base(), provider: provider(), ...extra }))).toThrow();
  });
  it("rejects nonstring and blank queries before calling dependencies", async () => {
    const p = provider();
    const r = createMultiQueryRetriever({ retriever: base(), provider: p });
    await expect(r.invoke(unsafe<string>(4))).rejects.toThrow(/query/);
    await expect(r.invoke("  ")).rejects.toThrow(/query/);
    expect(p.generate).not.toHaveBeenCalled();
  });
  it("ignores inherited configuration and accepts custom-prototype own fields", async () => {
    const getter = vi.fn(() => false);
    const proto = Object.defineProperty({}, "includeOriginal", { get: getter });
    const options = Object.assign(Object.create(proto), { provider: provider("alpha"), retriever: base() });
    await createMultiQueryRetriever(options).invoke("original");
    expect(getter).not.toHaveBeenCalled();
    expect(options.retriever.invoke).toHaveBeenCalledWith("original");
    expect(() => createMultiQueryRetriever(Object.create({ provider: provider(), retriever: base() }))).toThrow();
  });
  it("rejects own configuration getters without executing them", () => {
    const getter = vi.fn(() => 2);
    const options = Object.defineProperty({ provider: provider(), retriever: base() }, "queryCount", { get: getter });
    expect(() => createMultiQueryRetriever(options)).toThrow(/queryCount/);
    expect(getter).not.toHaveBeenCalled();
  });
  it("reports malformed provider content without reading inherited fields or getters", async () => {
    const getter = vi.fn(() => "leak");
    const responses = [Object.create({ content: "leak" }), { content: [Object.create({ type: "text", text: "leak" })] }, { content: [Object.defineProperty({ type: "text" }, "text", { get: getter })] }];
    for (const response of responses) {
      const p = provider(); p.generate = async () => response;
      const onError = vi.fn(); const retriever = base();
      await createMultiQueryRetriever({ retriever, provider: p, onError }).invoke("original");
      expect(onError).toHaveBeenCalledWith(expect.any(TypeError));
      expect(vi.mocked(retriever.invoke).mock.calls).toEqual([["original"]]);
    }
    expect(getter).not.toHaveBeenCalled();
  });
  it("rejects inherited array slots and ignores overridden array methods", async () => {
    const getter = vi.fn(() => ({ type: "text", text: "leak" }));
    const sparse = new Array(1);
    Object.setPrototypeOf(sparse, Object.defineProperty(Object.create(Array.prototype), "0", { get: getter }));
    const p = provider(unsafe<ModelResponse["content"]>(sparse)); const onError = vi.fn();
    await createMultiQueryRetriever({ provider: p, retriever: base(), onError }).invoke("original");
    expect(onError).toHaveBeenCalledWith(expect.any(TypeError));
    expect(getter).not.toHaveBeenCalled();
    const parts = [{ type: "text", text: "alpha" }];
    Object.defineProperty(parts, "map", { get: getter });
    Object.defineProperty(parts, Symbol.iterator, { get: getter });
    const retriever = base();
    await createMultiQueryRetriever({ provider: provider(unsafe<ModelResponse["content"]>(parts)), retriever, includeOriginal: false }).invoke("original");
    expect(retriever.invoke).toHaveBeenCalledExactlyOnceWith("alpha");
    expect(getter).not.toHaveBeenCalled();
  });
  it("normalizes custom and null-prototype metadata using only own data fields", async () => {
    const getter = vi.fn(() => "leak");
    const metadata = Object.assign(Object.create(Object.defineProperty({}, "secret", { get: getter })), { own: 1 });
    const nullRecord = Object.assign(Object.create(null), { own: 1 });
    const d = Object.assign(Object.create({ id: "inherited" }), doc("text", metadata));
    const retriever: Retriever = { async invoke() { return [d, doc("text", nullRecord)]; } };
    expect(await createMultiQueryRetriever({ provider: provider(""), retriever }).invoke("original")).toEqual([doc("text", { own: 1 })]);
    expect(getter).not.toHaveBeenCalled();
  });
  it.each([new Date(0), new Map(), new Set(), /x/, new Uint8Array(1), new Number(2), new URL("https://example.invalid"), NaN, Infinity, 1n, undefined, () => 1])("rejects non-JSON metadata value %s", async (bad) => {
    const retriever: Retriever = { async invoke() { return [doc("text", { bad })]; } };
    await expect(createMultiQueryRetriever({ provider: provider(""), retriever }).invoke("original")).rejects.toThrow(/metadata/);
  });
  it("rejects cycles, sparse metadata and own getters without executing getters", async () => {
    const getter = vi.fn(() => "leak"); const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    for (const metadata of [cycle, { sparse: new Array(1) }, Object.defineProperty({}, "field", { enumerable: true, get: getter })]) {
      const retriever: Retriever = { async invoke() { return [doc("text", metadata)]; } };
      await expect(createMultiQueryRetriever({ provider: provider(""), retriever }).invoke("original")).rejects.toThrow(/metadata/);
    }
    expect(getter).not.toHaveBeenCalled();
  });
  it("rejects malformed retrieval arrays and document fields", async () => {
    const getter = vi.fn(() => "leak");
    const rows = [null, new Array(1), [Object.create({ pageContent: "leak", metadata: {} })], [doc("x", unsafe<Record<string, unknown>>(null))], [Object.defineProperty({ metadata: {} }, "pageContent", { get: getter })], [{ ...doc("x"), id: 1 }]];
    for (const row of rows) {
      const retriever: Retriever = { async invoke() { return unsafe<RetrieverDocument[]>(row); } };
      await expect(createMultiQueryRetriever({ provider: provider(""), retriever }).invoke("original")).rejects.toThrow(/retriev|document|metadata/);
    }
    expect(getter).not.toHaveBeenCalled();
  });
  it("pre-abort rejects without invoking provider, prompt or retriever", async () => {
    const controller = new AbortController(); controller.abort();
    const p = provider(); const retriever = base(); const prompt = vi.fn(() => "prompt");
    await expect(createMultiQueryRetriever({ provider: p, retriever, prompt, signal: controller.signal }).invoke("original")).rejects.toMatchObject({ name: "AbortError" });
    expect(p.generate).not.toHaveBeenCalled(); expect(prompt).not.toHaveBeenCalled(); expect(retriever.invoke).not.toHaveBeenCalled();
  });
  it("aborts a pending uncooperative provider, cleans listener and never falls back", async () => {
    const controller = new AbortController(); const started = deferred<void>(); const gate = deferred<ModelResponse>();
    const add = vi.spyOn(controller.signal, "addEventListener"); const remove = vi.spyOn(controller.signal, "removeEventListener");
    const p = provider(); p.generate = async (request: ModelRequest) => { expect(request.signal).toBe(controller.signal); started.resolve(); return gate.promise; };
    const retriever = base(); const onError = vi.fn();
    const pending = createMultiQueryRetriever({ provider: p, retriever, onError, signal: controller.signal }).invoke("original");
    await started.promise; controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(retriever.invoke).not.toHaveBeenCalled(); expect(onError).not.toHaveBeenCalled();
    expect(remove.mock.calls[0]?.[1]).toBe(add.mock.calls[0]?.[1]);
    gate.resolve({ content: "alpha" });
  });
  it("rejects provider AbortError even without a signal", async () => {
    const error = new DOMException("cancelled", "AbortError"); const p = provider(); p.generate = async () => { throw error; };
    const onError = vi.fn(); const retriever = base();
    await expect(createMultiQueryRetriever({ provider: p, retriever, onError }).invoke("original")).rejects.toBe(error);
    expect(onError).not.toHaveBeenCalled(); expect(retriever.invoke).not.toHaveBeenCalled();
  });
  it.each(["ABORT_ERR", "ERR_ABORTED", "UND_ERR_ABORTED"])("rejects provider cancellation code %s without fallback", async (code) => {
    const error = Object.assign(new Error("cancelled"), { code });
    const p = provider(); p.generate = async () => { throw error; };
    const onError = vi.fn(); const retriever = base();
    await expect(createMultiQueryRetriever({ provider: p, retriever, onError }).invoke("original")).rejects.toBe(error);
    expect(onError).not.toHaveBeenCalled();
    expect(retriever.invoke).not.toHaveBeenCalled();
  });
  it("rejects an own-data AbortError name without fallback", async () => {
    const error = Object.assign(new Error("cancelled"), { name: "AbortError" });
    const p = provider(); p.generate = async () => { throw error; };
    const onError = vi.fn(); const retriever = base();
    await expect(createMultiQueryRetriever({ provider: p, retriever, onError }).invoke("original")).rejects.toBe(error);
    expect(onError).not.toHaveBeenCalled();
    expect(retriever.invoke).not.toHaveBeenCalled();
  });
  it("does not classify inherited or accessor cancellation fields as aborts", async () => {
    const getter = vi.fn(() => "ABORT_ERR");
    const errors: unknown[] = [
      Object.create({ code: "ABORT_ERR", name: "AbortError" }),
      Object.defineProperty(new Error("ordinary failure"), "code", { get: getter }),
      Object.defineProperty(new Error("ordinary failure"), "name", { get: getter })
    ];
    for (const error of errors) {
      const p = provider(); p.generate = async () => { throw error; };
      const retriever = base(); let reported: unknown;
      const result = await createMultiQueryRetriever({ provider: p, retriever, onError: value => { reported = value; } }).invoke("original");
      expect(reported === error).toBe(true);
      expect(result).toEqual([doc("original")]);
    }
    expect(getter).not.toHaveBeenCalled();
  });
  it("post-provider abort and abort in prompt prevent subsequent dispatch", async () => {
    for (const phase of ["prompt", "provider"]) {
      const controller = new AbortController(); const p = provider(); const retriever = base();
      p.generate = vi.fn(async () => { controller.abort(); return { content: "alpha" }; });
      const prompt = () => { if (phase === "prompt") controller.abort(); return "prompt"; };
      await expect(createMultiQueryRetriever({ provider: p, retriever, prompt, signal: controller.signal }).invoke("original")).rejects.toMatchObject({ name: "AbortError" });
      if (phase === "prompt") expect(p.generate).not.toHaveBeenCalled();
      expect(retriever.invoke).not.toHaveBeenCalled();
    }
  });
  it("aborts pending retrieval and prevents dispatch after synchronous retrieval abort", async () => {
    for (const synchronous of [false, true]) {
      const controller = new AbortController(); const started = deferred<void>(); const gate = deferred<RetrieverDocument[]>();
      const retriever: Retriever = { invoke: vi.fn(() => { started.resolve(); if (synchronous) controller.abort(); return gate.promise; }) };
      const pending = createMultiQueryRetriever({ provider: provider(), retriever, signal: controller.signal }).invoke("original");
      await started.promise; controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      if (synchronous) expect(retriever.invoke).toHaveBeenCalledTimes(1);
      gate.resolve([]);
    }
  });
  it("post-retrieval abort rejects and successful calls remove abort listeners", async () => {
    const controller = new AbortController();
    const retriever: Retriever = { async invoke() { controller.abort(); return []; } };
    await expect(createMultiQueryRetriever({ provider: provider(""), retriever, signal: controller.signal }).invoke("original")).rejects.toMatchObject({ name: "AbortError" });
    const signal = new AbortController().signal;
    const add = vi.spyOn(signal, "addEventListener"); const remove = vi.spyOn(signal, "removeEventListener");
    await createMultiQueryRetriever({ provider: provider(), retriever: base(), signal }).invoke("original");
    expect(add.mock.calls.length).toBeGreaterThan(0);
    expect(remove.mock.calls.length).toBe(add.mock.calls.length);
  });
});
