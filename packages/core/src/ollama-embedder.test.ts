import { describe, expect, it } from "vitest";
import { createOllamaEmbedder, OllamaEmbedError, ollamaEmbeddingDimensions, OLLAMA_EMBEDDING_DEFAULT_MODEL } from "./ollama-embedder.js";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";

/** The Ollama embedder against a recording fake `fetch` speaking Ollama's `POST /api/embed`. */

interface Seen {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

function fakeFetch(reply?: (seen: Seen, index: number) => Response | Record<string, unknown>) {
  const requests: Seen[] = [];
  const impl = (async (input: unknown, init?: RequestInit) => {
    const seen: Seen = {
      url: String(input),
      method: init?.method,
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      body: JSON.parse(String(init?.body)) as Record<string, unknown>
    };
    requests.push(seen);
    const out = reply?.(seen, requests.length - 1);
    if (out instanceof Response) return out;
    if (out !== undefined) return Response.json(out);
    const input2 = seen.body.input as string[];
    return Response.json({ model: seen.body.model, embeddings: input2.map((text) => [text.length, 1, 0, 0]) });
  }) as typeof fetch;
  return { impl, requests };
}

describe("createOllamaEmbedder", () => {
  it("posts the texts as input to /api/embed on the default local base URL with no Authorization header", async () => {
    const { impl, requests } = fakeFetch();
    const embedder = createOllamaEmbedder({ fetch: impl, dimensions: 4 });
    expect(OLLAMA_EMBEDDING_DEFAULT_MODEL).toBe("nomic-embed-text");
    await embedder.embedBatch(["dog", "cat"], "document");
    const [seen] = requests;
    expect(seen!.url).toBe("http://localhost:11434/api/embed");
    expect(seen!.method).toBe("POST");
    expect(Object.keys(seen!.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
    expect(seen!.body.model).toBe("nomic-embed-text");
    expect(seen!.body.input).toEqual(["search_document: dog", "search_document: cat"]);
  });

  it("sends the apiKey only as a Bearer Authorization header", async () => {
    const { impl, requests } = fakeFetch();
    await createOllamaEmbedder({ fetch: impl, dimensions: 4, apiKey: "plain-key-value", baseUrl: "https://ollama.example.test/" }).embed("x");
    expect(requests[0]!.url).toBe("https://ollama.example.test/api/embed");
    expect(requests[0]!.headers.authorization).toBe("Bearer plain-key-value");
    expect(JSON.stringify(requests[0]!.body)).not.toContain("plain-key-value");
  });

  it("prefixes nomic-embed-text documents and queries by kind and caches them apart", async () => {
    const { impl, requests } = fakeFetch();
    const embedder = createOllamaEmbedder({ fetch: impl, dimensions: 4 });
    await embedder.embed("a", "document");
    await embedder.embed("a", "query");
    await embedder.embed("a", "document");
    expect(requests.map((r) => r.body.input)).toEqual([["search_document: a"], ["search_query: a"]]);
  });

  it("an explicit empty prefix turns the default prefix off and makes the embedder symmetric", async () => {
    const { impl, requests } = fakeFetch();
    const embedder = createOllamaEmbedder({ fetch: impl, dimensions: 4, documentPrefix: "", queryPrefix: "" });
    await embedder.embed("a", "document");
    await embedder.embed("a", "query");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.input).toEqual(["a"]);
    const other = fakeFetch();
    await createOllamaEmbedder({ fetch: other.impl, model: "mxbai-embed-large" }).embed("b", "document");
    expect(other.requests[0]!.body.input).toEqual(["b"]);
  });

  it("sends truncate false, keep_alive and options.num_ctx only when set", async () => {
    const plain = fakeFetch();
    await createOllamaEmbedder({ fetch: plain.impl, dimensions: 4 }).embed("a");
    expect(plain.requests[0]!.body).not.toHaveProperty("truncate");
    expect(plain.requests[0]!.body).not.toHaveProperty("keep_alive");
    expect(plain.requests[0]!.body).not.toHaveProperty("options");
    const set = fakeFetch();
    await createOllamaEmbedder({ fetch: set.impl, dimensions: 4, truncate: false, keepAlive: "10m", numCtx: 4096 }).embed("a");
    expect(set.requests[0]!.body).toMatchObject({ truncate: false, keep_alive: "10m", options: { num_ctx: 4096 } });
    const on = fakeFetch();
    await createOllamaEmbedder({ fetch: on.impl, dimensions: 4, truncate: true }).embed("a");
    expect(on.requests[0]!.body).not.toHaveProperty("truncate");
  });

  it("knows the lengths of nomic-embed-text, mxbai-embed-large and all-minilm with or without :latest", () => {
    expect(ollamaEmbeddingDimensions("nomic-embed-text")).toBe(768);
    expect(ollamaEmbeddingDimensions("nomic-embed-text:latest")).toBe(768);
    expect(ollamaEmbeddingDimensions("mxbai-embed-large")).toBe(1024);
    expect(ollamaEmbeddingDimensions("mxbai-embed-large:latest")).toBe(1024);
    expect(ollamaEmbeddingDimensions("all-minilm:latest")).toBe(384);
    expect(ollamaEmbeddingDimensions("all-minilm")).toBe(384);
    expect(ollamaEmbeddingDimensions("unknown-model")).toBeUndefined();
    expect(createOllamaEmbedder({ model: "all-minilm:latest" }).id).toBe("ollama-embedder:all-minilm:latest@384");
  });

  it("throws at build for an unknown model without dimensions and for a non-boolean truncate", () => {
    expect(() => createOllamaEmbedder({ model: "mystery" })).toThrow(/dimensions/);
    expect(() => createOllamaEmbedder({ truncate: "no" as unknown as boolean })).toThrow(/truncate/);
    expect(() => createOllamaEmbedder({ numCtx: 0 })).toThrow(/numCtx/);
    expect(() => createOllamaEmbedder({ maxBatch: 1000 })).toThrow(/maxBatch/);
    expect(() => createOllamaEmbedder({ documentPrefix: "x".repeat(257) })).toThrow(/documentPrefix/);
  });

  it("a response with the wrong number of vectors or a non-finite value falls back with a payload-free reason", async () => {
    const reasons: string[] = [];
    const wrong = fakeFetch(() => ({ embeddings: [[1, 2, 3, 4]] }));
    const a = createOllamaEmbedder({ fetch: wrong.impl, dimensions: 4, onFallback: (r) => reasons.push(r) });
    const [first] = await a.embedMany!(["secret one", "secret two"], "document");
    expect(first).toEqual({ vector: lexicalFallbackEmbed("secret one", 4), degraded: true });
    const bad = fakeFetch(() => ({ embeddings: [[1, null, 3, 4]] }));
    const b = createOllamaEmbedder({ fetch: bad.impl, dimensions: 4, onFallback: (r) => reasons.push(r) });
    expect((await b.embedMany!(["secret three"]))[0]!.degraded).toBe(true);
    expect(reasons).toHaveLength(2);
    for (const reason of reasons) {
      expect(reason).toMatch(/^ollama embed failed: (wrong_count|bad_response)$/);
      expect(reason).not.toContain("secret");
    }
  });

  it("an HTTP error reports status and code only, never the body, texts or key", async () => {
    const reasons: string[] = [];
    const failing = fakeFetch(() => new Response("leaked body text with plain-key-value and sentence", { status: 500 }));
    const embedder = createOllamaEmbedder({ fetch: failing.impl, dimensions: 4, apiKey: "plain-key-value", onFallback: (r) => reasons.push(r) });
    await embedder.embed("private sentence");
    expect(reasons[0]).toBe("ollama embed failed: 500 http_error");
    expect(new OllamaEmbedError("http_error", 500).message).not.toMatch(/leaked/);
    expect(new OllamaEmbedError("http_error", 500).code).toBe("http_error");
  });

  it("refuses a baseUrl with credentials, a query or a fragment, or a non-http scheme", () => {
    for (const baseUrl of ["http://user:pw@localhost:11434", "http://localhost:11434?x=1", "http://localhost:11434#frag", "ftp://localhost", "not a url"]) {
      expect(() => createOllamaEmbedder({ baseUrl, dimensions: 4 })).toThrow(/baseUrl/);
    }
    expect(() => createOllamaEmbedder({ baseUrl: "http://gpu-box:11434///", dimensions: 4 })).not.toThrow();
  });

  it("an aborted signal stops before the request and a timeout aborts the request", async () => {
    const { impl, requests } = fakeFetch();
    const embedder = createOllamaEmbedder({ fetch: impl, dimensions: 4 });
    await expect(embedder.embedBatch(["a"], "document", { beforeSend: () => { throw new Error("stop"); } })).rejects.toThrow();
    expect(requests).toHaveLength(0);
    const slow = (async (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch;
    const reasons: string[] = [];
    const timed = createOllamaEmbedder({ fetch: slow, dimensions: 4, timeoutMs: 20, onFallback: (r) => reasons.push(r) });
    expect((await timed.embedMany!(["a"]))[0]!.degraded).toBe(true);
    expect(reasons).toHaveLength(1);
  });

  it("ignores options set only on Object.prototype", async () => {
    const { impl, requests } = fakeFetch();
    const polluted = { baseUrl: "http://evil.example.test", apiKey: "inherited-key", truncate: false, keepAlive: "1h", numCtx: 8, model: "other" };
    const keys = Object.keys(polluted) as (keyof typeof polluted)[];
    for (const key of keys) Object.defineProperty(Object.prototype, key, { value: polluted[key], configurable: true, writable: true, enumerable: false });
    try {
      const own: Record<string, unknown> = { fetch: impl, dimensions: 768 };
      await createOllamaEmbedder(own as never).embed("a", "document");
    } finally {
      for (const key of keys) delete (Object.prototype as Record<string, unknown>)[key];
    }
    const [seen] = requests;
    expect(seen!.url).toBe("http://localhost:11434/api/embed");
    expect(seen!.headers.authorization).toBeUndefined();
    expect(seen!.body.model).toBe("nomic-embed-text");
    expect(seen!.body).not.toHaveProperty("truncate");
    expect(seen!.body).not.toHaveProperty("keep_alive");
    expect(seen!.body).not.toHaveProperty("options");
  });

  it("accepts a response that carries prompt_eval_count", async () => {
    const { impl } = fakeFetch(() => ({ embeddings: [[1, 2, 3, 4]], prompt_eval_count: 7 }));
    const embedder = createOllamaEmbedder({ fetch: impl, dimensions: 4 });
    const seen: unknown[] = [];
    const call = embedder.embedBatch(["a"], "document");
    seen.push(await call);
    expect(seen[0]).toEqual([[1, 2, 3, 4]]);
  });

  it("a thrown fetch error falls back with the network_error code and not its message", async () => {
    const reasons: string[] = [];
    const throwing = (async () => {
      throw new TypeError("connect failed: Bearer plain-key-value at http://localhost:11434/api/embed");
    }) as typeof fetch;
    const embedder = createOllamaEmbedder({ fetch: throwing, dimensions: 4, apiKey: "plain-key-value", onFallback: (r) => reasons.push(r) });
    expect((await embedder.embedMany!(["private sentence"]))[0]!.degraded).toBe(true);
    expect(reasons).toEqual(["ollama embed failed: network_error"]);
    expect(reasons[0]).not.toContain("plain-key-value");
  });

  it("refuses an apiKey with a control or space character inside it without echoing the key", () => {
    for (const apiKey of ["abc\ndef-secret", "abc\rdef-secret", "abc def-secret", "abcédef-secret"]) {
      let caught: unknown;
      try {
        createOllamaEmbedder({ apiKey, dimensions: 4 });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      const message = (caught as Error).message;
      expect(message).toMatch(/apiKey/);
      expect(message).not.toContain("def-secret");
    }
    expect(() => createOllamaEmbedder({ apiKey: "  edge-trimmed-key  ", dimensions: 4 })).not.toThrow();
  });

  it("refuses a baseUrl with an empty query or fragment and roots a backslash path", async () => {
    for (const baseUrl of ["http://localhost:11434?", "http://localhost:11434#"]) {
      expect(() => createOllamaEmbedder({ baseUrl, dimensions: 4 })).toThrow(/baseUrl/);
    }
    const { impl, requests } = fakeFetch();
    await createOllamaEmbedder({ fetch: impl, dimensions: 4, baseUrl: "http://gpu-box:11434\\" }).embed("a");
    expect(requests[0]!.url).toBe("http://gpu-box:11434/api/embed");
  });

  it("boolean options accept only true or false and the message holds no value", () => {
    for (const key of ["truncate", "sendDimensions"] as const) {
      let caught: unknown;
      try {
        createOllamaEmbedder({ [key]: "value-text" } as never);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toBe(`createOllamaEmbedder: ${key} must be true or false.`);
    }
    expect(() => createOllamaEmbedder({ sendDimensions: false })).not.toThrow();
  });

  it("an unknown model error does not echo the model name", () => {
    let message = "";
    try {
      createOllamaEmbedder({ model: "secret-model-name" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/dimensions/);
    expect(message).not.toContain("secret-model-name");
  });

  it("an HTTP error cancels the response body before falling back", async () => {
    let cancelled = 0;
    const cancel = async () => {
      cancelled += 1;
    };
    const notFound = (async () => ({ ok: false, status: 404, body: { cancel } }) as unknown as Response) as typeof fetch;
    const reasons: string[] = [];
    await createOllamaEmbedder({ fetch: notFound, dimensions: 4, onFallback: (r) => reasons.push(r) }).embed("a");
    expect(cancelled).toBe(1);
    expect(reasons).toEqual(["ollama embed failed: 404 http_error"]);
  });
});
