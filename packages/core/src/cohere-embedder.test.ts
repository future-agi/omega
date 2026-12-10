import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { lengthVector, startEmbeddingsServer, type EmbeddingsServer } from "../test/embeddings-server.js";
import {
  COHERE_EMBEDDING_DEFAULT_MODEL,
  cohereEmbeddingDimensions,
  createCohereEmbedder,
  type CohereEmbedderOptions
} from "./cohere-embedder.js";
import * as core from "./index.js";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";

/**
 * The Cohere embedder against a recording server on 127.0.0.1 that speaks Cohere's v2 Embed API
 * (`POST /v2/embed`): no key, no internet. Cohere embeds a stored text and a search differently, so
 * the side of retrieval travels as `input_type`.
 */

interface EmbedBody {
  readonly model: string;
  readonly texts: string[];
  readonly input_type: string;
  readonly embedding_types: string[];
  readonly output_dimension?: number;
}

let server: EmbeddingsServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** A Cohere-shaped endpoint: each text's vector is [length, 1, 0, …] at `dims`, plus 10 for a query. */
async function cohereServer(options: { dims?: number; status?: (index: number) => number | undefined } = {}) {
  const dims = options.dims ?? 4;
  server = await startEmbeddingsServer((request, index) => {
    const status = options.status?.(index);
    if (status !== undefined) return { status, json: { message: "invalid api token" } };
    const body = request.body as unknown as EmbedBody;
    const float = body.texts.map((text) => {
      const vector = lengthVector(text, dims);
      vector[1] = body.input_type === "search_query" ? 10 : 1;
      return vector;
    });
    return { json: { id: "e1", embeddings: { float }, texts: body.texts, meta: { billed_units: { input_tokens: 3 } } } };
  });
  return server;
}

function embedder(local: EmbeddingsServer, overrides: Partial<CohereEmbedderOptions> = {}) {
  return createCohereEmbedder({ apiKey: "co-test", baseUrl: local.url, model: "embed-english-v3.0", dimensions: 4, ...overrides });
}

describe("createCohereEmbedder", () => {
  it("posts model, texts, input_type and float embedding_types to <baseUrl>/v2/embed with a bearer key", async () => {
    const local = await cohereServer();
    const cohere = embedder(local);
    const vectors = await cohere.embedBatch(["dog", "puppies"], "document");
    expect(local.requests).toHaveLength(1);
    const [seen] = local.requests;
    expect(seen!.path).toBe("/v2/embed");
    expect(seen!.headers.authorization).toBe("Bearer co-test");
    expect(seen!.body).toEqual({
      model: "embed-english-v3.0",
      texts: ["dog", "puppies"],
      input_type: "search_document",
      embedding_types: ["float"],
      output_dimension: 4
    });
    expect(vectors).toEqual([lengthVector("dog", 4), lengthVector("puppies", 4)]);
  });

  it("sends search_query for a query and for an unnamed side, and keys its cache by side", async () => {
    const local = await cohereServer();
    const cohere = embedder(local);
    const asDocument = await cohere.embed("refund policy", "document");
    const asQuery = await cohere.embed("refund policy", "query");
    const unnamed = await cohere.embed("refund policy");
    await cohere.embed("refund policy", "query");
    expect(local.requests.map((request) => (request.body as unknown as EmbedBody).input_type)).toEqual([
      "search_document",
      "search_query",
      "search_query"
    ]);
    expect(asDocument[1]).toBe(1);
    expect(asQuery[1]).toBe(10);
    expect(unnamed).toEqual(asQuery);
  });

  it("sends at most maxBatch texts per request, 96 by default, and never an empty one", async () => {
    const local = await cohereServer();
    const texts = Array.from({ length: 100 }, (_, index) => `memory ${index}`);
    await embedder(local).embedBatch([...texts, " "], "document");
    expect(local.requests.map((request) => (request.body as unknown as EmbedBody).texts.length)).toEqual([96, 4]);
    await embedder(local, { maxBatch: 3 }).embedBatch(["a", "b", "c", "d"], "query");
    expect(local.requests.slice(2).map((request) => (request.body as unknown as EmbedBody).texts)).toEqual([["a", "b", "c"], ["d"]]);
  });

  it("knows the length of Cohere's embed models, sends output_dimension only to change it, and needs it for an unknown model", async () => {
    expect(cohereEmbeddingDimensions(COHERE_EMBEDDING_DEFAULT_MODEL)).toBe(1536);
    expect(cohereEmbeddingDimensions("embed-multilingual-v3.0")).toBe(1024);
    expect(cohereEmbeddingDimensions("embed-english-light-v3.0")).toBe(384);
    expect(cohereEmbeddingDimensions("something-else")).toBeUndefined();
    const local = await cohereServer({ dims: 1536 });
    const cohere = createCohereEmbedder({ apiKey: "co-test", baseUrl: local.url });
    expect(cohere.id).toBe("cohere-embedder:embed-v4.0@1536");
    expect(cohere.dimensions).toBe(1536);
    await cohere.embed("x", "query");
    expect(local.requests[0]!.body).not.toHaveProperty("output_dimension");
    expect(() => createCohereEmbedder({ apiKey: "k", model: "my-fine-tune" })).toThrow(/dimensions/);
    expect(() => createCohereEmbedder({ apiKey: " " })).toThrow(/apiKey/);
  });

  it("degrades a failed request to lexical vectors, says why, and retries on the next call", async () => {
    const local = await cohereServer({ status: (index) => (index === 0 ? 401 : undefined) });
    const reasons: string[] = [];
    const cohere = embedder(local, { onFallback: (reason) => reasons.push(reason) });
    const [first] = await cohere.embedMany!(["refund policy"], "document");
    expect(first).toEqual({ vector: lexicalFallbackEmbed("refund policy", 4), degraded: true });
    expect(reasons[0]).toMatch(/^cohere embed failed: 401 .*invalid api token/);
    const [second] = await cohere.embedMany!(["refund policy"], "document");
    expect(second).toEqual({ vector: lengthVector("refund policy", 4) });
  });

  it("treats a missing float list or a vector of the wrong length as a failure", async () => {
    server = await startEmbeddingsServer((_request, index) =>
      index === 0 ? { json: { embeddings: { int8: [[1, 2, 3, 4]] } } } : { json: { embeddings: { float: [[1, 2]] } } }
    );
    const reasons: string[] = [];
    const cohere = embedder(server, { onFallback: (reason) => reasons.push(reason) });
    expect((await cohere.embedMany!(["one"]))[0]?.degraded).toBe(true);
    expect((await cohere.embedMany!(["two"]))[0]?.degraded).toBe(true);
    expect(reasons[0]).toContain("expected 1 embeddings, got 0");
    expect(reasons[1]).toContain("expected 4 dimensions, got 2");
  });

  it("keeps the key out of the embedder object, and is exported from the package index", () => {
    const cohere = createCohereEmbedder({ apiKey: "co-secret-value" });
    expect(JSON.stringify(cohere)).not.toContain("co-secret-value");
    expect(inspect(cohere, { depth: 5 })).not.toContain("co-secret-value");
    expect(core.createCohereEmbedder).toBe(createCohereEmbedder);
  });
});
