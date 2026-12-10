import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RetrieverDocument } from "./compression-retriever.js";

let hosted: typeof import("./hosted-rerankers.js");
beforeEach(async () => {
  hosted = await import("./hosted-rerankers.js");
  vi.stubGlobal("fetch", () => { throw new Error("Unexpected global fetch"); });
});
afterEach(() => { vi.unstubAllGlobals(); });

const query = "find the migration guide";
const apiKey = "fixture-key-not-for-the-error";
const privateDocument = "fixture-document-not-for-the-error";

function documents(): RetrieverDocument[] {
  return ["overview", "appendix", "migration notes", "tutorial"].map((pageContent, i) => ({
    id: `doc-${i}`, pageContent, metadata: { chapter: i, secret: `metadata-${i}-not-for-the-wire` },
  }));
}

type Provider = "voyage" | "jina" | "pinecone";
const providers: Provider[] = ["voyage", "jina", "pinecone"];

interface Case {
  readonly provider: Provider;
  readonly create: (options: Record<string, unknown>) => import("./compression-retriever.js").DocumentCompressor;
  /** Build a response body in this vendor's shape from [index, score] pairs. */
  readonly respond: (rows: ReadonlyArray<readonly [unknown, unknown]>) => unknown;
  readonly url: string;
}

function cases(): Case[] {
  return [
    {
      provider: "voyage", url: "https://api.voyageai.com/v1/rerank",
      create: options => hosted.createVoyageReranker({ apiKey, ...options }),
      respond: rows => ({ data: rows.map(([index, relevance_score]) => ({ index, relevance_score })) }),
    },
    {
      provider: "jina", url: "https://api.jina.ai/v1/rerank",
      create: options => hosted.createJinaReranker({ apiKey, ...options }),
      respond: rows => ({ results: rows.map(([index, relevance_score]) => ({ index, relevance_score })) }),
    },
    {
      provider: "pinecone", url: "https://api.pinecone.io/rerank",
      create: options => hosted.createPineconeReranker({ apiKey, ...options }),
      respond: rows => ({ data: rows.map(([index, score]) => ({ index, score })) }),
    },
  ];
}

interface Recorded { readonly url: string; readonly method: string; readonly headers: Headers; readonly body: Record<string, unknown> }

function recorder(body: unknown, init?: ResponseInit): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl: typeof fetch = async (...args) => {
    const request = new Request(...args);
    calls.push({ url: request.url, method: request.method, headers: request.headers, body: await request.json() as Record<string, unknown> });
    return typeof body === "string" ? new Response(body, init) : Response.json(body, init);
  };
  return { fetch: fetchImpl, calls };
}

async function failureOf(call: Promise<unknown>): Promise<unknown> {
  return call.then(() => undefined, (error: unknown) => error);
}

describe("hosted rerankers", () => {
  it("voyage sends the query and document texts with the key only in the Authorization header", async () => {
    const [voyage] = cases();
    const { fetch: send, calls } = recorder(voyage!.respond([[2, 0.9], [0, 0.4]]));
    const input = documents();
    await voyage!.create({ fetch: send, topN: 2 }).compress(input, query);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://api.voyageai.com/v1/rerank");
    expect(call.method).toBe("POST");
    expect(call.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
    expect(call.headers.get("content-type")).toBe("application/json");
    expect(call.body).toMatchObject({ query, documents: input.map(d => d.pageContent), model: "rerank-2.5", top_k: 2 });
    expect(JSON.stringify(call.body)).not.toContain(apiKey);
    for (const [name, value] of call.headers) if (name !== "authorization") expect(value).not.toContain(apiKey);
    expect(input).toEqual(documents());
  });

  it("jina sends top_n and never asks for documents back", async () => {
    const jina = cases()[1]!;
    const { fetch: send, calls } = recorder(jina.respond([[3, 0.8], [1, 0.2]]));
    await jina.create({ fetch: send, topN: 2, model: "fixture-jina-model" }).compress(documents(), query);
    const call = calls[0]!;
    expect(call.url).toBe("https://api.jina.ai/v1/rerank");
    expect(call.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
    expect(call.body).toMatchObject({ model: "fixture-jina-model", query, top_n: 2, return_documents: false });
    expect(call.body.documents).toEqual(documents().map(d => d.pageContent));
  });

  it("pinecone sends the Api-Key and pinned API version headers", async () => {
    const pinecone = cases()[2]!;
    const { fetch: send, calls } = recorder(pinecone.respond([[1, 0.7]]));
    await pinecone.create({ fetch: send, topN: 1 }).compress(documents(), query);
    const call = calls[0]!;
    expect(call.url).toBe("https://api.pinecone.io/rerank");
    expect(call.headers.get("api-key")).toBe(apiKey);
    expect(call.headers.get("authorization")).toBeNull();
    expect(call.headers.get("x-pinecone-api-version")).toBe("2025-10");
    expect(call.body).toMatchObject({ model: "bge-reranker-v2-m3", query, top_n: 1, return_documents: false });
    expect(call.body.documents).toEqual(documents().map(d => ({ text: d.pageContent })));
    expect(hosted.createPineconeReranker).toBeTypeOf("function");
    const override = recorder(pinecone.respond([[0, 0.1]]));
    await pinecone.create({ fetch: override.fetch, apiVersion: "2099-01" }).compress(documents(), query);
    expect(override.calls[0]!.headers.get("x-pinecone-api-version")).toBe("2099-01");
  });

  it("each reranker returns documents in descending score order with the score in metadata", async () => {
    for (const c of cases()) {
      const { fetch: send } = recorder(c.respond([[1, 0.2], [3, 0.95], [2, 0.5]]));
      const input = documents();
      const result = await c.create({ fetch: send, topN: 3 }).compress(input, query);
      expect(result.map(d => d.id), c.provider).toEqual(["doc-3", "doc-2", "doc-1"]);
      expect(result.map(d => d.metadata.relevanceScore), c.provider).toEqual([0.95, 0.5, 0.2]);
      expect(result[0]).toEqual({ ...input[3], metadata: { ...input[3]!.metadata, relevanceScore: 0.95 } });
      expect(result[0]).not.toBe(input[3]);
      expect(input).toEqual(documents());
    }
  });

  it("each reranker refuses a response with an out-of-range or duplicate index", async () => {
    for (const c of cases()) {
      for (const rows of [[[4, 0.5]], [[-1, 0.5]], [[0, 0.5], [0, 0.4]], [[1.5, 0.5]], [["1", 0.5]]] as const) {
        const { fetch: send } = recorder(c.respond(rows));
        const error = await failureOf(c.create({ fetch: send, topN: 4 }).compress(documents(), query));
        expect(error, c.provider).toBeInstanceOf(hosted.HostedRerankError);
        expect(error).toMatchObject({ provider: c.provider, code: "invalid_response" });
      }
    }
  });

  it("each reranker refuses a non-finite score", async () => {
    for (const c of cases()) {
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "0.5", null]) {
        // JSON turns NaN and Infinity into null; a string and null are refused as well.
        const { fetch: send } = recorder(c.respond([[0, bad]]));
        const error = await failureOf(c.create({ fetch: send }).compress(documents(), query));
        expect(error).toMatchObject({ provider: c.provider, code: "invalid_response" });
      }
    }
  });

  it("errors carry provider, status and code only, never the body, query, documents or key", async () => {
    const input = [{ pageContent: privateDocument, metadata: {} }];
    for (const c of cases()) {
      const leaky = `${query} ${privateDocument} ${apiKey}`;
      const attempts: Array<[string, typeof fetch, unknown]> = [
        ["http", async () => new Response(leaky, { status: 429, statusText: apiKey }), { code: "http_error", status: 429 }],
        ["transport", async () => { throw new TypeError(leaky); }, { code: "request_failed" }],
        ["invalid json", async () => new Response(leaky), { code: "invalid_response" }],
        ["missing rows", async () => Response.json({ message: leaky }), { code: "invalid_response" }],
      ];
      for (const [name, send, expected] of attempts) {
        const error = await failureOf(c.create({ fetch: send }).compress(input, query));
        expect(error, `${c.provider} ${name}`).toBeInstanceOf(hosted.HostedRerankError);
        expect(error).toMatchObject({ provider: c.provider, ...(expected as object) });
        expect(error).not.toHaveProperty("cause");
        const rendered = inspect(error, { showHidden: true, depth: 8 });
        for (const sensitive of [query, privateDocument, apiKey]) expect(rendered, `${c.provider} ${name}`).not.toContain(sensitive);
      }
    }
  });

  it("refuses a baseUrl with a query, fragment or credentials, and a non-https URL except loopback", async () => {
    for (const c of cases()) {
      for (const baseUrl of [
        "https://proxy.invalid/?region=x", "https://proxy.invalid/#frag", "https://user:pass@proxy.invalid",
        "http://proxy.invalid", "ftp://proxy.invalid", "not a url",
      ]) {
        const send = vi.fn<typeof fetch>();
        expect(() => c.create({ baseUrl, fetch: send }), `${c.provider} ${baseUrl}`).toThrow(TypeError);
        expect(send).not.toHaveBeenCalled();
      }
      for (const baseUrl of ["http://localhost:8080/proxy/", "http://127.0.0.1:9000", "http://[::1]:9000", "https://proxy.invalid/base/"]) {
        const { fetch: send, calls } = recorder(c.respond([[0, 1]]));
        await c.create({ baseUrl, fetch: send }).compress(documents(), query);
        const expectedPath = new URL(c.url).pathname;
        const called = new URL(calls[0]!.url);
        expect(called.pathname.endsWith(expectedPath), `${c.provider} ${baseUrl}`).toBe(true);
        expect(called.origin).toBe(new URL(baseUrl).origin);
      }
    }
  });

  it("an aborted signal stops before the request and a timeout aborts the request", async () => {
    for (const c of cases()) {
      const controller = new AbortController();
      controller.abort();
      const send = vi.fn<typeof fetch>();
      await expect(c.create({ fetch: send, signal: controller.signal }).compress(documents(), query)).rejects.toMatchObject({ name: "AbortError" });
      expect(send).not.toHaveBeenCalled();

      let observed: AbortSignal | undefined;
      const hang: typeof fetch = async (...args) => {
        const signal = new Request(...args).signal;
        observed = signal;
        return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      };
      await expect(c.create({ fetch: hang, timeoutMs: 10 }).compress(documents(), query)).rejects.toMatchObject({ name: "TimeoutError" });
      expect(observed?.aborted).toBe(true);
      expect(() => c.create({ timeoutMs: 2 ** 31 })).toThrow(RangeError);
      expect(() => c.create({ topN: -1 })).toThrow(RangeError);
      expect(() => hosted.createVoyageReranker({ apiKey: " " })).toThrow(TypeError);
    }
  });

  it("ignores options inherited from an Object.create base", async () => {
    for (const c of cases()) {
      const inherited = Object.create({ apiKey, model: "inherited-model", topN: 1, baseUrl: "https://inherited.invalid", fetch: vi.fn() }) as Record<string, unknown>;
      const create = (options: object) => ({
        voyage: hosted.createVoyageReranker, jina: hosted.createJinaReranker, pinecone: hosted.createPineconeReranker,
      })[c.provider](options as never);
      expect(() => create(inherited)).toThrow(TypeError);
      const { fetch: send, calls } = recorder(c.respond([[0, 1], [1, 0.9], [2, 0.8]]));
      const options = Object.assign(Object.create({ model: "inherited-model", topN: 1, baseUrl: "https://inherited.invalid" }) as object, { apiKey, fetch: send });
      const result = await create(options).compress(documents(), query);
      expect(calls[0]!.url).toBe(c.url);
      expect(calls[0]!.body.model).not.toBe("inherited-model");
      expect(result).toHaveLength(3);
    }
  });

  it("sends only document text, never metadata", async () => {
    for (const c of cases()) {
      const { fetch: send, calls } = recorder(c.respond([[0, 1]]));
      const input = documents().map(d => ({ ...d, embedding: [0.25], source: "private-source-field" }));
      await c.create({ fetch: send }).compress(input, query);
      const wire = JSON.stringify(calls[0]!.body);
      for (const doc of input) {
        expect(wire, c.provider).toContain(doc.pageContent);
        expect(wire, c.provider).not.toContain(doc.id);
        expect(wire, c.provider).not.toContain(String(doc.metadata.secret));
      }
      expect(wire).not.toContain("private-source-field");
      expect(wire).not.toContain("metadata");
    }
  });

  it("refuses more documents than the vendor accepts in one request, before sending", async () => {
    for (const c of cases()) {
      const send = vi.fn<typeof fetch>();
      const many = Array.from({ length: 2049 }, (_, i) => ({ pageContent: `d${i}`, metadata: {} }));
      const error = await failureOf(c.create({ fetch: send }).compress(many, query));
      expect(error).toMatchObject({ provider: c.provider, code: "invalid_input" });
      expect(send).not.toHaveBeenCalled();
    }
  });

  it("returns nothing without a request for no documents or a zero topN", async () => {
    for (const c of cases()) {
      const send = vi.fn<typeof fetch>();
      expect(await c.create({ fetch: send }).compress([], query)).toEqual([]);
      expect(await c.create({ fetch: send, topN: 0 }).compress(documents(), query)).toEqual([]);
      expect(send).not.toHaveBeenCalled();
    }
  });

  it("keeps the fetch receiver when supplied as a method", async () => {
    class Options {
      readonly apiKey = apiKey;
      readonly calls: string[] = [];
      async fetch(...args: Parameters<typeof fetch>): Promise<Response> {
        this.calls.push(new Request(...args).url);
        return Response.json({ data: [{ index: 0, relevance_score: 1, score: 1 }], results: [{ index: 0, relevance_score: 1 }] });
      }
    }
    for (const create of [hosted.createVoyageReranker, hosted.createJinaReranker, hosted.createPineconeReranker]) {
      const options = new Options();
      await create(options).compress(documents(), query);
      expect(options.calls).toHaveLength(1);
    }
    expect(providers).toHaveLength(3);
  });
});
