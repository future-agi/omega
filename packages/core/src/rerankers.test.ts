import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RetrieverDocument } from "./compression-retriever.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

let rerankers: typeof import("./rerankers.js");
beforeEach(async () => {
  rerankers = await import("./rerankers.js");
  vi.stubGlobal("fetch", () => { throw new Error("Unexpected global fetch"); });
});
afterEach(() => { vi.unstubAllGlobals(); });

const query = "find the migration guide";
const apiKey = "fixture-key-not-for-the-error";
function documents(): RetrieverDocument[] {
  return ["overview", "appendix", "migration notes", "tutorial"].map((pageContent, i) => ({
    id: `doc-${i}`, pageContent, metadata: { chapter: i },
  }));
}

class FakeProvider implements ModelProvider {
  readonly id = "fixture-provider";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(private readonly answer: string) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: this.answer };
  }
}

describe("score compressor", () => {
  it("scores the complete documents and returns three annotated copies with stable ties", async () => {
    const input = documents();
    const score = vi.fn(async (_query: string, _docs: RetrieverDocument[]) => [0.5, 0.1, 0.9, 0.5]);
    const result = await rerankers.createRerankCompressor({ score }).compress(input, query);
    expect(score).toHaveBeenCalledTimes(1);
    expect(score).toHaveBeenCalledWith(query, documents());
    expect(result).toEqual([2, 0, 3].map((i, rank) => ({
      ...input[i]!, metadata: { chapter: i, relevanceScore: [0.9, 0.5, 0.5][rank] },
    })));
    for (const doc of result) {
      const source = input.find(candidate => candidate.id === doc.id)!;
      expect(doc).not.toBe(source);
      expect(doc.metadata).not.toBe(source.metadata);
    }
    expect(input).toEqual(documents());
  });

  it("preserves extra own enumerable document fields for the scorer and ranked output", async () => {
    const doc = { ...documents()[0]!, embedding: [0.25, 0.75], source: "guide" };
    Object.setPrototypeOf(doc, { inherited: true });
    Object.defineProperty(doc, "hidden", { value: true });
    const score = vi.fn(async (_query: string, _docs: RetrieverDocument[]) => [0.9]);
    const [ranked] = await rerankers.createRerankCompressor({ score }).compress([doc], query);
    expect(score).toHaveBeenCalledWith(query, [{ ...doc }]);
    expect(ranked).toEqual({ ...doc, metadata: { chapter: 0, relevanceScore: 0.9 } });
    expect(ranked).not.toHaveProperty("hidden");
    expect(ranked).not.toHaveProperty("inherited");
    expect(doc.metadata).toEqual({ chapter: 0 });
  });

  it("includes documents exactly at minScore and excludes lower scores", async () => {
    const compressor = rerankers.createRerankCompressor({ score: async () => [0.4, 0.5, 0.3, 0.9], minScore: 0.5, topN: 4 });
    expect((await compressor.compress(documents(), query)).map(doc => doc.id)).toEqual(["doc-3", "doc-1"]);
  });

  it("applies an explicit topN after ordering the entire batch", async () => {
    const compressor = rerankers.createRerankCompressor({ score: async () => [0.1, 0.3, 0.2, 0.4], topN: 1 });
    expect((await compressor.compress(documents(), query)).map(doc => doc.id)).toEqual(["doc-3"]);
  });

  it("rejects a score count mismatch with TypeError", async () => {
    const compressor = rerankers.createRerankCompressor({ score: async () => [1] });
    await expect(compressor.compress(documents(), query)).rejects.toThrow(TypeError);
  });

  it("does not import an inherited document id or inherited metadata entries", async () => {
    const metadata = { chapter: 1 };
    Object.setPrototypeOf(metadata, { inherited: true });
    const doc = { pageContent: "guide", metadata };
    Object.setPrototypeOf(doc, { id: "inherited-id" });
    const compressor = rerankers.createRerankCompressor({ score: async () => [1] });
    const [result] = await compressor.compress([doc], query);
    expect(result?.id).toBeUndefined();
    expect(result?.metadata).toEqual({ chapter: 1, relevanceScore: 1 });
    expect(result?.metadata.inherited).toBeUndefined();
  });
});

// Inspect the thrown error including its non-enumerable message and any nested cause.
const privateDocument = "fixture-document-not-for-the-error";
const privateInput = [{ pageContent: privateDocument, metadata: {} }];
async function safeFailure(call: Promise<RetrieverDocument[]>): Promise<Error> {
  const failure: unknown = await call.then(() => undefined, (error: unknown) => error);
  expect(failure).toBeInstanceOf(rerankers.CohereRerankError);
  const rendered = inspect(failure, { showHidden: true, depth: 8 });
  for (const sensitive of [apiKey, privateDocument, query]) expect(rendered).not.toContain(sensitive);
  return failure as Error;
}

describe("Cohere reranker", () => {
  it("posts the configured request via a class fetch method and maps scores back by index", async () => {
    class Options {
      readonly apiKey = apiKey;
      readonly model = "fixture-rerank-model";
      readonly baseUrl = "https://cohere.invalid/proxy/";
      readonly topN = 2;
      readonly requests: Request[] = [];
      async fetch(...args: Parameters<typeof fetch>): Promise<Response> {
        this.requests.push(new Request(...args));
        return Response.json({ results: [{ index: 3, relevance_score: 0.99 }, { index: 1, relevance_score: 0.62 }] });
      }
    }
    const options = new Options();
    const input = documents();
    const result = await rerankers.createCohereReranker(options).compress(input, query);
    expect(options.requests).toHaveLength(1);
    const request = options.requests[0]!;
    expect(request.url).toBe("https://cohere.invalid/proxy/v2/rerank");
    expect(request.method).toBe("POST");
    expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
    expect(await request.json()).toEqual({ model: options.model, query, documents: input.map(d => d.pageContent), top_n: 2 });
    expect(result).toEqual([
      { ...input[3], metadata: { chapter: 3, relevanceScore: 0.99 } },
      { ...input[1], metadata: { chapter: 1, relevanceScore: 0.62 } },
    ]);
    expect(input).toEqual(documents());
  });

  it("appends the endpoint to the pathname or rejects a base URL containing a query or fragment", async () => {
    for (const suffix of ["?region=test", "#section"]) {
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ results: [{ index: 0, relevance_score: 1 }] }));
      const baseUrl = `https://cohere.invalid/proxy/${suffix}`;
      try {
        await rerankers.createCohereReranker({ apiKey, baseUrl, fetch: fetchImpl }).compress(privateInput, query);
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(fetchImpl).not.toHaveBeenCalled();
        continue;
      }
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const request = new Request(...fetchImpl.mock.calls[0]!);
      expect(new URL(request.url).pathname).toBe("/proxy/v2/rerank");
    }
  });

  it("sanitizes failures while extracting document fields before sending a request", async () => {
    const doc = { metadata: {}, get pageContent(): string { throw new Error(privateDocument); } };
    const fetchImpl = vi.fn<typeof fetch>();
    const compressor = rerankers.createCohereReranker({ apiKey, fetch: fetchImpl });
    const error = await safeFailure(compressor.compress([doc], query));
    expect(error).not.toHaveProperty("cause");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("defaults to rerank-v3.5 and top_n three", async () => {
    let body: unknown;
    const fetchImpl: typeof fetch = async (...args) => {
      body = await new Request(...args).json();
      return Response.json({ results: [2, 0, 1].map(index => ({ index, relevance_score: 0.5 })) });
    };
    await rerankers.createCohereReranker({ apiKey, fetch: fetchImpl }).compress(documents(), query);
    expect(body).toMatchObject({ model: "rerank-v3.5", top_n: 3 });
  });

  it("reports HTTP status without exposing the response body, reason phrase or key", async () => {
    const fetchImpl: typeof fetch = async () => new Response(`${query}: ${privateDocument}`, { status: 429, statusText: apiKey });
    const compressor = rerankers.createCohereReranker({ apiKey, fetch: fetchImpl });
    const error = await safeFailure(compressor.compress(privateInput, query));
    expect(error).toMatchObject({ status: 429 });
  });

  it("cancels an unsuccessful response body without waiting for it to end", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { status: 429 });
    const compressor = rerankers.createCohereReranker({ apiKey, timeoutMs: 0, fetch: async () => response });
    await expect(compressor.compress(privateInput, query)).rejects.toMatchObject({ status: 429 });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects deadlines too long for a Node timer rather than timing out immediately", () => {
    expect(() => rerankers.createCohereReranker({ apiKey, timeoutMs: 2 ** 31 })).toThrow(RangeError);
  });

  it("does not surface a transport error containing the request payload or key", async () => {
    const fetchImpl: typeof fetch = async () => { throw new TypeError(`${apiKey} ${privateDocument} ${query}`); };
    const compressor = rerankers.createCohereReranker({ apiKey, fetch: fetchImpl });
    await safeFailure(compressor.compress(privateInput, query));
  });

  it.each([
    ["invalid JSON", privateDocument],
    ["missing results", JSON.stringify({ message: privateDocument })],
    ["invalid index", JSON.stringify({ results: [{ index: 1, relevance_score: 0.2 }] })],
    ["non-numeric score", JSON.stringify({ results: [{ index: 0, relevance_score: privateDocument }] })],
  ])("rejects %s without exposing the malformed payload", async (_name, body) => {
    const compressor = rerankers.createCohereReranker({ apiKey, fetch: async () => new Response(body) });
    await safeFailure(compressor.compress(privateInput, query));
  });

  it.each(["caller abort", "deadline"] as const)("cancels the in-flight fetch on %s", async mode => {
    const controller = new AbortController();
    let observed: AbortSignal | undefined;
    const fetchImpl: typeof fetch = async (...args) => {
      const signal = new Request(...args).signal;
      observed = signal;
      if (mode === "caller abort") controller.abort();
      signal.throwIfAborted();
      return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const compressor = rerankers.createCohereReranker({ apiKey, fetch: fetchImpl, signal: controller.signal, timeoutMs: mode === "deadline" ? 10 : 60_000 });
    await expect(compressor.compress(documents(), query)).rejects.toThrow();
    expect(observed?.aborted).toBe(true);
  });
});

describe("LLM listwise reranker", () => {
  it("requests a full JSON permutation once and keeps the first topN indices", async () => {
    const provider = new FakeProvider("[2,3,0,1]");
    const input = documents();
    const result = await rerankers.createLlmListwiseReranker({ provider, model: "rank-model", topN: 2 }).compress(input, query);
    expect(provider.requests).toHaveLength(1);
    const request = provider.requests[0]!;
    expect(request.agent.model).toBe("rank-model");
    const prompt = request.messages.map(message => JSON.stringify(message.content)).join(" ");
    for (const text of [query, ...input.map(doc => doc.pageContent)]) expect(prompt).toContain(text);
    expect(prompt).toMatch(/json/i);
    expect(prompt).toMatch(/permutation|every|exactly once|each|all\b/i);
    expect(result.map(doc => doc.id)).toEqual(["doc-2", "doc-3"]);
  });

  it.each([
    ["invalid JSON", "not json"], ["partial ranking", "[2,1]"], ["duplicate index", "[2,1,2,0]"],
    ["out-of-range index", "[4,0,2,1]"], ["non-integer index", "[1.5,0,2,3]"],
  ])("falls back to the original topN and reports %s", async (_name, answer) => {
    const onError = vi.fn();
    const compressor = rerankers.createLlmListwiseReranker({ provider: new FakeProvider(answer), topN: 2, onError });
    expect(await compressor.compress(documents(), query)).toEqual(documents().slice(0, 2));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("returns fresh payload-free AbortErrors for pre-abort, in-flight cancellation and provider abort", async () => {
    const messages: string[] = [];
    for (const mode of ["pre-abort", "in-flight", "provider-name", "provider-code"] as const) {
      const controller = new AbortController();
      const reason = new Error(`${mode}: ${query}`, { cause: privateDocument });
      if (mode === "pre-abort") controller.abort(reason);
      const generate = vi.fn(async () => {
        if (mode === "in-flight") controller.abort(reason);
        if (mode === "provider-name") throw Object.assign(reason, { name: "AbortError" });
        if (mode === "provider-code") throw Object.assign(reason, { code: "ABORT_ERR" });
        return { content: "[0]" };
      });
      const provider: ModelProvider = { id: "cancel", supports: ["text"], generate };
      const onError = vi.fn();
      const compressor = rerankers.createLlmListwiseReranker({ provider, signal: controller.signal, onError });
      const error: unknown = await compressor.compress(privateInput, query).catch((failure: unknown) => failure);
      expect(error).toMatchObject({ name: "AbortError", message: expect.any(String) });
      expect(error).not.toBe(reason);
      expect(error).not.toHaveProperty("cause");
      const rendered = inspect(error, { showHidden: true, depth: 8 });
      for (const sensitive of [privateDocument, query]) expect(rendered).not.toContain(sensitive);
      messages.push((error as Error).message);
      expect(generate).toHaveBeenCalledTimes(mode === "pre-abort" ? 0 : 1);
      expect(onError).not.toHaveBeenCalled();
    }
    expect(new Set(messages).size).toBe(1);
  });

  it("falls back and reports once when a provider rejection has an unreadable name or code", async () => {
    for (const key of ["name", "code"]) {
      const rejection = { get [key](): string { throw new Error(privateDocument); } };
      const provider: ModelProvider = {
        id: "rejecting-provider", supports: ["text"], async generate() { throw rejection; },
      };
      const onError = vi.fn<(error: unknown) => void>();
      const compressor = rerankers.createLlmListwiseReranker({ provider, onError, topN: 2 });
      await expect(compressor.compress(documents(), query)).resolves.toEqual(documents().slice(0, 2));
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]![0]).not.toBe(rejection);
      expect(inspect(onError.mock.calls[0]![0], { showHidden: true })).not.toContain(privateDocument);
    }
  });

  it("rejects cancellation triggered while reading an otherwise valid model ranking", async () => {
    const controller = new AbortController();
    const provider: ModelProvider = {
      id: "response-getter", supports: ["text"],
      async generate() { return { get content() { controller.abort(); return "[2,3,0,1]"; } }; },
    };
    const onError = vi.fn();
    const compressor = rerankers.createLlmListwiseReranker({ provider, signal: controller.signal, onError });
    await expect(compressor.compress(documents(), query)).rejects.toMatchObject({ name: "AbortError" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects a provider abort instead of returning the fallback", async () => {
    const provider: ModelProvider = {
      id: "aborting-provider", supports: ["text"],
      async generate() { throw new DOMException("cancelled", "AbortError"); },
    };
    const compressor = rerankers.createLlmListwiseReranker({ provider });
    await expect(compressor.compress(documents(), query)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops waiting for a provider that ignores cancellation, without reporting a fallback", async () => {
    const controller = new AbortController();
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const onError = vi.fn();
    const provider: ModelProvider = {
      id: "unresponsive", supports: ["text"],
      generate() { markStarted(); return new Promise<ModelResponse>(() => {}); },
    };
    const result = rerankers.createLlmListwiseReranker({ provider, signal: controller.signal, onError }).compress(documents(), query);
    await started;
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("forwards caller cancellation to the model request", async () => {
    const controller = new AbortController();
    let observed: AbortSignal | undefined;
    const provider: ModelProvider = {
      id: "signal-provider", supports: ["text"],
      async generate(request) {
        observed = request.signal;
        controller.abort();
        request.signal?.throwIfAborted();
        return { content: "[0,1,2,3]" };
      },
    };
    const compressor = rerankers.createLlmListwiseReranker({ provider, signal: controller.signal });
    await expect(compressor.compress(documents(), query)).rejects.toThrow();
    expect(observed?.aborted).toBe(true);
  });
});

it("short-circuits all three backends for empty input", async () => {
  const score = vi.fn(async () => []);
  const fetchImpl = vi.fn<typeof fetch>();
  const provider = new FakeProvider("[]");
  for (const compressor of [
    rerankers.createRerankCompressor({ score }), rerankers.createCohereReranker({ apiKey, fetch: fetchImpl }),
    rerankers.createLlmListwiseReranker({ provider }),
  ]) expect(await compressor.compress([], query)).toEqual([]);
  expect(score).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(provider.requests).toHaveLength(0);
});
