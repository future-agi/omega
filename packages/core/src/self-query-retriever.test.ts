import { describe, expect, it, vi } from "vitest";
import { InMemoryVectorStore, type Doc, type VectorStoreFilter } from "./vector-store.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import type { FilterExpr, SelfQueryRetrieverOptions } from "./self-query-retriever.js";

// Dynamic import keeps the tests-only RED commit at named failures, not collection failure.
const modulePath = "./self-query-retriever.js";
const load = () => import(modulePath) as Promise<typeof import("./self-query-retriever.js")>;
const attributes: SelfQueryRetrieverOptions["attributes"] = [
  { name: "genre", description: "Film genre", type: "string" },
  { name: "year", description: "Release year", type: "number" },
  { name: "approved", description: "Editorial approval", type: "boolean" },
  { name: "released", description: "Release instant", type: "date" }
];
const docs: Doc[] = [
  { id: "a", pageContent: "first", metadata: { genre: "science fiction", year: 2000, approved: true, released: "2000-01-01" } },
  { id: "b", pageContent: "second", metadata: { genre: "comedy", year: 2010, approved: false, released: Date.UTC(2010, 0, 1) } },
  { id: "c", pageContent: "third", metadata: { genre: "science fiction", year: 2020, approved: true, released: "2020-01-01T00:00:00.000Z" } },
  { id: "d", pageContent: "fourth", metadata: {} },
  { id: "e", pageContent: "fifth", metadata: { genre: 7, year: "2020", approved: "true", released: "yesterday" } }
];
const comparison = (op: string, attribute: string, value: unknown) => ({ op, attribute, value });
const ids = (results: Doc[]) => results.map((doc) => doc.id);
async function fixture(output: unknown = { query: "semantic" }, overrides: Partial<SelfQueryRetrieverOptions> = {}) {
  const { createSelfQueryRetriever } = await load();
  const embedBatch = vi.fn(async (texts: readonly string[]) => texts.map(() => [1, 0]));
  const vectorStore = new InMemoryVectorStore({ embedder: { dimensions: 2, embedBatch } });
  await vectorStore.addDocuments(docs);
  const search = vi.spyOn(vectorStore, "similaritySearch");
  const generate = vi.fn(async (_request: ModelRequest): Promise<ModelResponse> => ({ content: JSON.stringify(output) }));
  const provider: ModelProvider = { id: "fake-model", supports: ["text"], generate };
  const onError = vi.fn();
  const options: SelfQueryRetrieverOptions = { vectorStore, provider, documentContents: "Movie summaries", attributes, onError, ...overrides };
  const retriever = createSelfQueryRetriever(options);
  return { retriever, options, vectorStore, generate, onError, embedBatch, search };
}

describe("createSelfQueryRetriever", () => {
  it.each([
    ["eq", "year", 2010, ["b"]], ["ne", "year", 2010, ["a", "c"]],
    ["gt", "year", 2010, ["c"]], ["gte", "year", 2010, ["b", "c"]],
    ["lt", "year", 2010, ["a"]], ["lte", "year", 2010, ["a", "b"]],
    ["contains", "genre", "fiction", ["a", "c"]], ["in", "year", [2000, 2020], ["a", "c"]],
    ["eq", "approved", false, ["b"]], ["in", "approved", [true], ["a", "c"]],
    ["gt", "genre", "comedy", ["a", "c"]], ["in", "genre", ["comedy"], ["b"]],
    ["ne", "genre", "comedy", ["a", "c"]], ["contains", "genre", "Fiction", []],
    ["in", "year", [], []]
  ])("applies %s on %s with %j through the real vector store", async (op, attribute, value, expected) => {
    const { retriever, onError } = await fixture({ query: "semantic", filter: comparison(op as string, attribute as string, value) });
    expect(ids(await retriever.invoke("original"))).toEqual(expected);
    expect(onError).not.toHaveBeenCalled();
  });

  it("applies nested and/or/not and exposes a normalized plan without searching", async () => {
    const filter: FilterExpr = { op: "and", args: [
      { op: "or", args: [{ op: "eq", attribute: "year", value: 2000 }, { op: "eq", attribute: "year", value: 2010 }] },
      { op: "not", arg: { op: "eq", attribute: "approved", value: false } }
    ] };
    const { retriever, embedBatch } = await fixture({ query: "semantic", filter });
    expect(await retriever.plan("original")).toEqual({ query: "semantic", filter });
    expect(embedBatch).toHaveBeenCalledTimes(1);
    expect(ids(await retriever.invoke("original"))).toEqual(["a"]);
  });

  it.each([
    ["eq", "2010-01-01T00:00:00Z", ["b"]],
    ["ne", Date.UTC(2010, 0, 1), ["a", "c"]],
    ["gt", "2010-01-01", ["c"]], ["gte", Date.UTC(2010, 0, 1), ["b", "c"]],
    ["lt", "2010-01-01T00:00:00.000Z", ["a"]], ["lte", "2010-01-01", ["a", "b"]],
    ["in", ["2000-01-01", Date.UTC(2020, 0, 1)], ["a", "c"]]
  ])("compares ISO and epoch dates consistently with %s", async (op, value, expected) => {
    const { retriever } = await fixture({ query: "semantic", filter: comparison(op as string, "released", value) });
    expect(ids(await retriever.invoke("original"))).toEqual(expected);
  });

  it.each([
    comparison("eq", "unknown", 1), comparison("approximately", "year", 2000),
    comparison("eq", "year", "2000"), comparison("eq", "approved", "true"),
    comparison("gt", "approved", true), comparison("contains", "year", 2),
    comparison("contains", "released", "2000"), comparison("eq", "genre", null),
    comparison("in", "year", 2000), comparison("in", "year", [2000, "2010"]),
    comparison("eq", "released", "2020-02-30"), comparison("eq", "released", "01/01/2020"),
    comparison("eq", "released", 1e20), comparison("eq", "released", true),
    { op: "eq", attribute: "year" }, { ...comparison("eq", "year", 2000), extra: true },
    { op: "and", args: [] }, { op: "or", args: "bad" }, { op: "not", args: [] },
    { op: "not", arg: comparison("eq", "year", 2000), extra: true },
    { op: "and", args: [comparison("eq", "year", 2000), comparison("eq", "unknown", 1)] },
    { op: "or", args: [comparison("eq", "year", 2000), null] },
    { op: "not", arg: comparison("eq", "year", "2000") }, null, [], "bad"
  ].map((filter) => ({ filter })))("drops the entire invalid filter $filter while preserving the valid query", async ({ filter }) => {
    const { retriever, onError, embedBatch } = await fixture({ query: "semantic", filter });
    expect(await retriever.plan("original")).toEqual({ query: "semantic" });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(Error);
    expect(ids(await retriever.invoke("original"))).toEqual(["a", "b", "c", "d"]);
    expect(embedBatch).toHaveBeenLastCalledWith(["semantic"], "query");
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it.each(["not JSON", "```json\n{}\n```", "[]", "null", "{}", '{"query":3}', '{"query":"   "}', '{"query":"ok","extra":1}'])
  ("falls back to the original question for malformed plan %s", async (content) => {
    const { retriever, generate, onError, embedBatch } = await fixture();
    generate.mockResolvedValue({ content });
    expect(await retriever.plan("original")).toEqual({ query: "original" });
    expect(onError).toHaveBeenCalledTimes(1);
    await retriever.invoke("original");
    expect(embedBatch).toHaveBeenLastCalledWith(["original"], "query");
  });

  it.each([0, 1, 3, 6])("honors enabled limit %s instead of k", async (limit) => {
    const { retriever } = await fixture({ query: "semantic", limit }, { enableLimit: true, k: 2 });
    expect(await retriever.plan("q")).toEqual({ query: "semantic", limit });
    expect(await retriever.invoke("q")).toHaveLength(Math.min(limit, 5));
  });

  it.each([-1, 1.5, "2", null, Number.MAX_SAFE_INTEGER + 1])("reports invalid enabled limit %j and uses k", async (limit) => {
    const { retriever, onError } = await fixture({ query: "semantic", limit }, { enableLimit: true, k: 2 });
    expect(await retriever.plan("q")).toEqual({ query: "semantic" });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(await retriever.invoke("q")).toHaveLength(2);
  });

  it("ignores disabled limits even when malformed and defaults k to four", async () => {
    const { retriever, onError } = await fixture({ query: "semantic", limit: "bad" });
    expect(await retriever.plan("q")).toEqual({ query: "semantic" });
    expect(await retriever.invoke("q")).toHaveLength(4);
    expect(onError).not.toHaveBeenCalled();
    expect(await (await fixture({ query: "semantic" }, { k: 0 })).retriever.invoke("q")).toEqual([]);
  });

  it("uses class provider/store methods with binding and captures them once", async () => {
    const { createSelfQueryRetriever } = await load();
    class Provider implements ModelProvider {
      readonly id = "class-model";
      readonly supports = ["text"] as const;
      calls: ModelRequest[] = [];
      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.calls.push(request);
        return { content: [{ type: "text", text: '{"query":' }, { type: "text", text: '"semantic"}' }] };
      }
    }
    class Store extends InMemoryVectorStore {
      queries: string[] = [];
      override async similaritySearch(query: string, k?: number, filter?: VectorStoreFilter): Promise<Doc[]> {
        this.queries.push(query);
        return super.similaritySearch(query, k, filter);
      }
    }
    const provider = new Provider();
    const vectorStore = new Store({ embedder: { dimensions: 1, embedBatch: async (texts) => texts.map(() => [1]) } });
    await vectorStore.addDocuments(docs);
    const retriever = createSelfQueryRetriever({ provider, vectorStore, documentContents: "Movies", attributes });
    provider.generate = async () => { throw new Error("replaced"); };
    vectorStore.similaritySearch = async () => { throw new Error("replaced"); };
    expect(await retriever.invoke("original")).toEqual(docs.slice(0, 4));
    expect(vectorStore.queries).toEqual(["semantic"]);
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]!.agent.model).toBe("class-model");
  });

  it("defaults the model from a receiver-bound class provider id getter", async () => {
    class Provider implements ModelProvider {
      private readonly modelId = "getter-model";
      get id(): string { return this.modelId; }
      readonly supports = ["text"] as const;
      readonly generate = vi.fn(async (_request: ModelRequest): Promise<ModelResponse> => ({ content: '{"query":"semantic"}' }));
    }
    const provider = new Provider();
    expect(Object.hasOwn(provider, "id")).toBe(false);
    const { retriever } = await fixture(undefined, { provider });
    expect(await retriever.plan("original")).toEqual({ query: "semantic" });
    expect(provider.generate.mock.calls[0]![0].agent.model).toBe("getter-model");
  });

  it("isolates async error observer rejections without blocking fallback", async () => {
    const onError = vi.fn(async () => { throw new Error("async observer failed"); });
    const { retriever, generate } = await fixture(undefined, { onError });
    generate.mockResolvedValue({ content: "not JSON" });
    expect(await retriever.plan("original")).toEqual({ query: "original" });
    expect(await retriever.invoke("original")).toHaveLength(4);
    // Allow unhandled-rejection reporting to run; Vitest fails this test run if diagnostics leak.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it("documents the full grammar and attributes in one tool-free provider request", async () => {
    const calls: ModelRequest[] = [];
    const provider: ModelProvider = { id: "fake", supports: ["text"], generate: async (request) => {
      calls.push(request);
      return { content: '{"query":"semantic"}' };
    } };
    const { retriever } = await fixture(undefined, { provider, model: "chosen", enableLimit: true });
    await retriever.plan("find recent movies");
    expect(calls).toHaveLength(1);
    const request = calls[0]!;
    expect(request.agent.model).toBe("chosen");
    expect(request.tools).toEqual([]);
    expect(request.modalities).toEqual(["text"]);
    expect(request.messages.at(-1)).toEqual({ role: "user", content: "find recent movies" });
    const prompt = request.agent.instructions + JSON.stringify(request.messages.slice(0, -1));
    for (const text of ["Movie summaries", "Film genre", "Release year", "Editorial approval", "Release instant", "string", "number", "boolean", "date", "eq", "ne", "gt", "gte", "lt", "lte", "contains", "in", "and", "or", "not", "attribute", "value", "args", "arg", "limit", "Example"]) {
      expect(prompt).toContain(text);
    }
  });

  it("reads optional settings only from own fields and snapshots caller attributes", async () => {
    const { createSelfQueryRetriever } = await load();
    const base = await fixture({ query: "semantic", limit: 1 });
    const inheritedError = vi.fn();
    const ownAttributes = attributes.map((attribute) => ({ ...attribute }));
    const options = Object.assign(Object.create({ k: 0, enableLimit: true, model: "inherited", onError: inheritedError }) as SelfQueryRetrieverOptions,
      { vectorStore: base.vectorStore, provider: base.options.provider, documentContents: "Movies", attributes: ownAttributes });
    const retriever = createSelfQueryRetriever(options);
    ownAttributes[0]!.name = "changed";
    options.k = 0;
    expect(await retriever.invoke("q")).toHaveLength(4);
    base.generate.mockResolvedValue({ content: JSON.stringify({ query: "semantic", filter: comparison("eq", "genre", "comedy") }) });
    expect(ids(await retriever.invoke("q"))).toEqual(["b"]);
    base.generate.mockResolvedValue({ content: "bad" });
    await retriever.plan("q");
    expect(inheritedError).not.toHaveBeenCalled();
  });

  it("rejects inherited required options and attribute data", async () => {
    const { createSelfQueryRetriever } = await load();
    const { options } = await fixture();
    expect(() => createSelfQueryRetriever(Object.create(options) as SelfQueryRetrieverOptions)).toThrow(TypeError);
    expect(() => createSelfQueryRetriever({ ...options, attributes: [Object.create(attributes[0]) as typeof attributes[number]] })).toThrow(TypeError);
  });

  it("does not read inherited document metadata, values or response text", async () => {
    const { createSelfQueryRetriever } = await load();
    const { options, generate, onError } = await fixture();
    const documents: Doc[] = [
      Object.assign(Object.create({ metadata: { year: 2000 } }) as Doc, { pageContent: "inherited metadata" }),
      { pageContent: "inherited year", metadata: Object.create({ year: 2000 }) as Record<string, unknown> },
      docs[0]!
    ];
    const similaritySearch = vi.fn(async (_query: string, _k?: number, filter?: VectorStoreFilter) => documents.filter((doc) => typeof filter !== "function" || filter(doc)));
    const retriever = createSelfQueryRetriever({ ...options, vectorStore: { ...options.vectorStore, similaritySearch } });
    generate.mockResolvedValue({ content: JSON.stringify({ query: "semantic", filter: comparison("eq", "year", 2000) }) });
    expect(await retriever.invoke("q")).toEqual([docs[0]]);
    generate.mockResolvedValue(Object.create({ content: '{"query":"inherited"}' }) as ModelResponse);
    expect(await retriever.plan("original")).toEqual({ query: "original" });
    expect(onError).toHaveBeenCalledTimes(1);
    generate.mockResolvedValue({ content: [Object.create({ type: "text", text: '{"query":"inherited"}' }) as { type: "text"; text: string }] });
    expect(await retriever.plan("original")).toEqual({ query: "original" });
  });

  it("ignores Object.prototype option, plan and metadata pollution", async () => {
    const { createSelfQueryRetriever } = await load();
    const { options, generate } = await fixture({ query: "semantic" });
    const keys = { k: 0, enableLimit: true, limit: 0, filter: comparison("eq", "year", 999), year: 2000 };
    const originals = Object.getOwnPropertyDescriptors(Object.prototype);
    try {
      for (const [key, value] of Object.entries(keys)) Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
      const retriever = createSelfQueryRetriever(options);
      expect(await retriever.plan("q")).toEqual({ query: "semantic" });
      expect(await retriever.invoke("q")).toHaveLength(4);
      generate.mockResolvedValue({ content: JSON.stringify({ query: "semantic", filter: comparison("eq", "year", 2000) }) });
      expect(ids(await retriever.invoke("q"))).toEqual(["a"]);
    } finally {
      for (const key of Object.keys(keys)) {
        const descriptor = Object.hasOwn(originals, key) ? originals[key] : undefined;
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      }
    }
  });

  it.each([
    ["AbortError", new DOMException("cancelled", "AbortError")],
    ...["ABORT_ERR", "ERR_ABORTED", "UND_ERR_ABORTED"].map((code) => [code, Object.assign(new Error("cancelled"), { code })])
  ])("propagates provider cancellation %s without searching", async (_label, error) => {
    const { retriever, generate, search, onError } = await fixture();
    generate.mockRejectedValue(error);
    await expect(retriever.invoke("q")).rejects.toBe(error);
    expect(search).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it.each(["construction", "call"])("rejects a pre-aborted %s signal before planning", async (source) => {
    const reason = new Error("cancelled");
    const signal = AbortSignal.abort(reason);
    const { retriever, generate, search } = await fixture(undefined, source === "construction" ? { signal } : {});
    await expect(retriever.invoke("q", source === "call" ? { signal } : {})).rejects.toBe(reason);
    expect(generate).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it.each(["construction", "call"])("forwards %s cancellation and skips search even if the provider returns a plan", async (source) => {
    const lifetime = new AbortController();
    const call = new AbortController();
    const reason = new Error("stopped during planning");
    const { retriever, generate, search } = await fixture(undefined, { signal: lifetime.signal });
    generate.mockImplementation(async () => {
      (source === "construction" ? lifetime : call).abort(reason);
      return { content: '{"query":"semantic"}' };
    });
    await expect(retriever.invoke("q", { signal: call.signal })).rejects.toBe(reason);
    expect(generate.mock.calls[0]?.[0].signal?.reason).toBe(reason);
    expect(search).not.toHaveBeenCalled();
  });

  it.each(["filter", "limit"])("defines the optional %s as own plan data without calling inherited setters", async (key) => {
    const output = { query: "semantic", filter: comparison("eq", "year", 2000), limit: 1 };
    const { retriever } = await fixture(output, { enableLimit: true });
    const original = Object.getOwnPropertyDescriptor(Object.prototype, key);
    let setterCalls = 0;
    let plan;
    try {
      Object.defineProperty(Object.prototype, key, { configurable: true, set() { setterCalls++; } });
      plan = await retriever.plan("q");
    } finally {
      if (original) Object.defineProperty(Object.prototype, key, original);
      else Reflect.deleteProperty(Object.prototype, key);
    }
    expect(setterCalls).toBe(0);
    expect(Object.hasOwn(plan, key)).toBe(true);
    expect(plan).toEqual(output);
  });

  it("reports provider failures, isolates onError failures, and propagates store failures", async () => {
    const { retriever, generate, onError } = await fixture();
    const error = new Error("provider failed");
    generate.mockRejectedValue(error);
    expect(await retriever.plan("original")).toEqual({ query: "original" });
    expect(onError).toHaveBeenCalledWith(error);
    onError.mockImplementation(() => { throw new Error("observer failed"); });
    expect(await retriever.invoke("original")).toHaveLength(4);
    const { createSelfQueryRetriever } = await load();
    const base = await fixture();
    base.vectorStore.similaritySearch = async () => { throw new Error("store failed"); };
    await expect(createSelfQueryRetriever(base.options).invoke("q")).rejects.toThrow("store failed");
    expect(base.onError).not.toHaveBeenCalled();
  });

  it.each([-1, 1.1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])("rejects invalid default k %s at construction", async (k) => {
    await expect(fixture(undefined, { k })).rejects.toThrow(TypeError);
  });
});
