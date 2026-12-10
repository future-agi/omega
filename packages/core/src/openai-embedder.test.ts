import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import { lengthVector, startEmbeddingsServer, type EmbeddingsServer, type RecordedEmbeddingsRequest } from "../test/embeddings-server.js";
import * as core from "./index.js";
import {
  OPENAI_EMBEDDING_DEFAULT_BASE_URL,
  OPENAI_EMBEDDING_DEFAULT_MODEL,
  createOpenAIEmbedder,
  openAIEmbeddingDimensions,
  type OpenAIEmbedderOptions
} from "./openai-embedder.js";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";

/**
 * The OpenAI-compatible embedder against a recording server on 127.0.0.1 that speaks
 * `POST /v1/embeddings` the way OpenAI, Ollama, LM Studio and vLLM do: no key, no internet.
 */

interface EmbeddingsBody {
  readonly model: string;
  readonly input: string[];
  readonly dimensions?: number;
}

let server: EmbeddingsServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** An OpenAI-shaped endpoint: each text's vector is [length, 1, 0, …] at `dims`, `data` reversed (order is by `index`). */
async function openAIServer(options: { dims?: number; fail?: (index: number) => number | undefined } = {}) {
  const dims = options.dims ?? 4;
  server = await startEmbeddingsServer((request: RecordedEmbeddingsRequest, index) => {
    const status = options.fail?.(index);
    if (status !== undefined) return { status, json: { error: { message: "rate limited", type: "requests" } } };
    const body = request.body as unknown as EmbeddingsBody;
    const data = body.input.map((text, position) => ({ object: "embedding", index: position, embedding: lengthVector(text, dims) }));
    return { json: { object: "list", data: data.reverse(), model: body.model, usage: { prompt_tokens: 3, total_tokens: 3 } } };
  });
  return server;
}

function embedder(local: EmbeddingsServer, overrides: Partial<OpenAIEmbedderOptions> = {}) {
  return createOpenAIEmbedder({ baseUrl: `${local.url}/v1`, apiKey: "sk-test", model: "text-embedding-3-small", dimensions: 4, ...overrides });
}

describe("createOpenAIEmbedder", () => {
  it("posts model and input to <baseUrl>/embeddings with a bearer key, and puts vectors back in input order", async () => {
    const local = await openAIServer();
    const openai = embedder(local);
    const vectors = await openai.embedBatch(["dog", "puppies"]);
    expect(local.requests).toHaveLength(1);
    const [seen] = local.requests;
    expect(seen!.method).toBe("POST");
    expect(seen!.path).toBe("/v1/embeddings");
    expect(seen!.headers.authorization).toBe("Bearer sk-test");
    expect(seen!.headers["content-type"]).toBe("application/json");
    expect(seen!.body).toEqual({ model: "text-embedding-3-small", input: ["dog", "puppies"], dimensions: 4 });
    expect(vectors).toEqual([lengthVector("dog", 4), lengthVector("puppies", 4)]);
  });

  it("sends no authorization header without a key, as a local Ollama or LM Studio server expects", async () => {
    const local = await openAIServer({ dims: 768 });
    const ollama = createOpenAIEmbedder({ baseUrl: `${local.url}/v1/`, model: "nomic-embed-text" });
    expect(ollama.dimensions).toBe(768);
    expect(ollama.id).toBe("openai-embedder:nomic-embed-text@768");
    const [vector] = await ollama.embedBatch(["hello"]);
    expect(local.requests[0]!.path).toBe("/v1/embeddings");
    expect(local.requests[0]!.headers).not.toHaveProperty("authorization");
    // A known model's length is not sent: older models and local servers reject the field.
    expect(local.requests[0]!.body).toEqual({ model: "nomic-embed-text", input: ["hello"] });
    expect(vector).toEqual(lengthVector("hello", 768));
  });

  it("sends at most maxBatch texts per request, embeds a repeated text once, and never sends an empty one", async () => {
    const local = await openAIServer();
    const openai = embedder(local, { maxBatch: 2 });
    const vectors = await openai.embedBatch(["a", "bb", "", "a", "ccc", "  ", "dddd", "eeeee"]);
    expect(local.requests.map((request) => (request.body as unknown as EmbeddingsBody).input)).toEqual([
      ["a", "bb"],
      ["ccc", "dddd"],
      ["eeeee"]
    ]);
    expect(vectors[0]).toEqual(lengthVector("a", 4));
    expect(vectors[3]).toEqual(lengthVector("a", 4));
    expect(vectors[2]).toEqual([0, 0, 0, 0]);
    expect(vectors[5]).toEqual([0, 0, 0, 0]);
    expect(vectors[7]).toEqual(lengthVector("eeeee", 4));
  });

  it("serves a repeated text from its cache, whichever side of retrieval asks", async () => {
    const local = await openAIServer();
    const openai = embedder(local);
    await openai.embed("refund policy", "document");
    await openai.embed("refund policy", "query");
    await openai.embedBatch(["refund policy"]);
    expect(local.requests).toHaveLength(1);
  });

  it("sends dimensions when set, leaves it out when sendDimensions is false, and needs it for a model of unknown length", async () => {
    const local = await openAIServer({ dims: 256 });
    await createOpenAIEmbedder({ baseUrl: `${local.url}/v1`, model: "text-embedding-3-large", dimensions: 256 }).embed("x");
    expect(local.requests[0]!.body).toEqual({ model: "text-embedding-3-large", input: ["x"], dimensions: 256 });
    await createOpenAIEmbedder({ baseUrl: `${local.url}/v1`, model: "my-vllm-model", dimensions: 256, sendDimensions: false }).embed("y");
    expect(local.requests[1]!.body).toEqual({ model: "my-vllm-model", input: ["y"] });
    await createOpenAIEmbedder({ baseUrl: `${local.url}/v1`, model: "text-embedding-ada-002", dimensions: 1536 }).embed("z");
    expect(local.requests[2]!.body).toEqual({ model: "text-embedding-ada-002", input: ["z"] }); // its own length: not sent
    expect(() => createOpenAIEmbedder({ model: "my-vllm-model" })).toThrow(/dimensions/);
    expect(() => createOpenAIEmbedder({ model: "text-embedding-3-small", dimensions: 0 })).toThrow(RangeError);
  });

  it("knows the length of the common hosted and local models, with or without a tag", () => {
    expect(openAIEmbeddingDimensions(OPENAI_EMBEDDING_DEFAULT_MODEL)).toBe(1536);
    expect(openAIEmbeddingDimensions("text-embedding-3-large")).toBe(3072);
    expect(openAIEmbeddingDimensions("text-embedding-ada-002")).toBe(1536);
    expect(openAIEmbeddingDimensions("nomic-embed-text:latest")).toBe(768);
    expect(openAIEmbeddingDimensions("mxbai-embed-large")).toBe(1024);
    expect(openAIEmbeddingDimensions("all-minilm:l6-v2")).toBe(384);
    expect(openAIEmbeddingDimensions("text-embedding-nomic-embed-text-v1.5")).toBe(768);
    expect(openAIEmbeddingDimensions("something-else")).toBeUndefined();
  });

  it("defaults to OpenAI's API and text-embedding-3-small at 1536 numbers", () => {
    const openai = createOpenAIEmbedder({ apiKey: "sk-test" });
    expect(OPENAI_EMBEDDING_DEFAULT_BASE_URL).toBe("https://api.openai.com/v1");
    expect(openai.id).toBe("openai-embedder:text-embedding-3-small@1536");
    expect(openai.dimensions).toBe(1536);
  });

  it("degrades a failed request to lexical vectors, says why, and retries on the next call", async () => {
    const local = await openAIServer({ fail: (index) => (index === 0 ? 429 : undefined) });
    const reasons: string[] = [];
    const openai = embedder(local, { onFallback: (reason) => reasons.push(reason) });
    const first = await openai.embedMany!(["refund policy"], "document");
    expect(first).toEqual([{ vector: lexicalFallbackEmbed("refund policy", 4), degraded: true }]);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/^openai embed failed: 429 .*rate limited/);
    const second = await openai.embedMany!(["refund policy"], "document");
    expect(second).toEqual([{ vector: lengthVector("refund policy", 4) }]);
    expect(local.requests).toHaveLength(2);
  });

  it("treats a vector of the wrong length as a failure, so a store never holds two lengths", async () => {
    const local = await openAIServer({ dims: 8 });
    const reasons: string[] = [];
    const openai = embedder(local, { onFallback: (reason) => reasons.push(reason) });
    const [result] = await openai.embedMany!(["dog"]);
    expect(result).toEqual({ vector: lexicalFallbackEmbed("dog", 4), degraded: true });
    expect(reasons[0]).toContain("expected 4 dimensions, got 8");
  });

  it("degrades a malformed answer and a missing index", async () => {
    server = await startEmbeddingsServer((_request, index) =>
      index === 0 ? { json: { data: [] } } : { json: { data: [{ index: 7, embedding: [1, 2, 3, 4] }] } }
    );
    const reasons: string[] = [];
    const openai = embedder(server, { onFallback: (reason) => reasons.push(reason) });
    await openai.embed("one");
    await openai.embed("two");
    expect(reasons[0]).toContain("expected 1 embeddings, got 0");
    expect(reasons[1]).toContain("bad index");
  });

  it("aborts a request that takes longer than timeoutMs and falls back", async () => {
    server = await startEmbeddingsServer(() => "hang");
    const reasons: string[] = [];
    const openai = embedder(server, { timeoutMs: 50, onFallback: (reason) => reasons.push(reason) });
    const [result] = await openai.embedMany!(["slow"]);
    expect(result?.degraded).toBe(true);
    expect(reasons).toHaveLength(1);
  });

  it("never throws for an unreachable server", async () => {
    const openai = createOpenAIEmbedder({ baseUrl: "http://127.0.0.1:9/v1", model: "text-embedding-3-small", dimensions: 4 });
    await expect(openai.embed("x")).resolves.toEqual(lexicalFallbackEmbed("x", 4));
  });

  it("keeps the key out of the embedder object", async () => {
    const openai = createOpenAIEmbedder({ apiKey: "sk-secret-value" });
    expect(JSON.stringify(openai)).not.toContain("sk-secret-value");
    expect(inspect(openai, { depth: 5 })).not.toContain("sk-secret-value");
  });

  it("ranks a store's records by the returned vectors", async () => {
    // Vectors that mark two topics, so the store's embedding leg has something to rank by.
    server = await startEmbeddingsServer((request) => {
      const body = request.body as unknown as EmbeddingsBody;
      const topic = (text: string) => [/revenue|business|churn/i.test(text) ? 1 : 0, /office|floor/i.test(text) ? 1 : 0, 0.01];
      return { json: { data: body.input.map((text, index) => ({ index, embedding: topic(text) })) } };
    });
    const openai = createOpenAIEmbedder({ baseUrl: `${server.url}/v1`, model: "nomic-embed-text", dimensions: 3, sendDimensions: false });
    const store = new InMemoryMemoryStore({ embedder: openai });
    const org = { scope: "org" as const, orgId: "acme", tags: [], importance: 0.5 };
    await store.put({ ...org, content: "Quarterly revenue was 2.3M USD." });
    await store.put({ ...org, content: "The office moves to a new floor in May." });
    const [top] = await store.search({ text: "How is the business doing?", scopes: ["org"], orgId: "acme", retrieval: { mode: "hybrid" } });
    expect(top?.record.content).toBe("Quarterly revenue was 2.3M USD.");
    expect(top?.signals?.embedderId).toBe("openai-embedder:nomic-embed-text@3");
  });

  it("is exported from the package index", () => {
    expect(core.createOpenAIEmbedder).toBe(createOpenAIEmbedder);
    expect(core.OPENAI_EMBEDDING_DEFAULT_MODEL).toBe("text-embedding-3-small");
  });
});
