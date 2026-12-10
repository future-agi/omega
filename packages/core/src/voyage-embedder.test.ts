import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { lengthVector, startEmbeddingsServer, type EmbeddingsServer } from "../test/embeddings-server.js";
import * as core from "./index.js";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";
import { createVoyageEmbedder, voyageEmbeddingDimensions, type VoyageEmbedderOptions } from "./voyage-embedder.js";

/**
 * The Voyage embedder against a recording server on 127.0.0.1 that speaks Voyage's embeddings API
 * (https://docs.voyageai.com/reference/embeddings-api): no key, no internet.
 */

let server: EmbeddingsServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function voyageServer(options: { dims?: number; reverse?: boolean; status?: (index: number) => number | undefined } = {}) {
  const dims = options.dims ?? 4;
  server = await startEmbeddingsServer((request, index) => {
    const status = options.status?.(index);
    if (status !== undefined) return { status, json: { detail: "Provided API key is invalid." } };
    const input = request.body.input as string[];
    const data = input.map((text, position) => {
      const vector = lengthVector(text, dims);
      vector[1] = request.body.input_type === "query" ? 10 : 1;
      return { object: "embedding", embedding: vector, index: position };
    });
    return { json: { object: "list", data: options.reverse ? data.reverse() : data, model: request.body.model, usage: { total_tokens: 3 } } };
  });
  return server;
}

const build = (local: EmbeddingsServer, overrides: Partial<VoyageEmbedderOptions> = {}) =>
  createVoyageEmbedder({ apiKey: "pa-test", baseUrl: local.url, dimensions: 4, ...overrides });

describe("createVoyageEmbedder", () => {
  it("posts model, input and input_type to <baseUrl>/embeddings with a bearer key", async () => {
    const local = await voyageServer();
    const vectors = await build(local, { model: "voyage-3.5" }).embedBatch(["dog", "puppies"], "document");
    const [seen] = local.requests;
    expect(seen!.method).toBe("POST");
    expect(seen!.path).toBe("/embeddings");
    expect(seen!.headers.authorization).toBe("Bearer pa-test");
    expect(seen!.body).toEqual({ model: "voyage-3.5", input: ["dog", "puppies"], input_type: "document", output_dimension: 4 });
    expect(vectors).toEqual([lengthVector("dog", 4), lengthVector("puppies", 4)].map((v) => [v[0], 1, 0, 0]));
  });

  it("sends query for a query and for an unnamed side, and keys its cache by side", async () => {
    const local = await voyageServer();
    const voyage = build(local);
    const asDocument = await voyage.embed("refund policy", "document");
    const asQuery = await voyage.embed("refund policy", "query");
    const unnamed = await voyage.embed("refund policy");
    expect(local.requests.map((r) => r.body.input_type)).toEqual(["document", "query", "query"]);
    expect([asDocument[1], asQuery[1]]).toEqual([1, 10]);
    expect(unnamed).toEqual(asQuery);
  });

  it("knows model lengths, sends output_dimension only to change one, and needs dimensions for an unknown model", async () => {
    expect(voyageEmbeddingDimensions("voyage-3-large")).toBe(1024);
    expect(voyageEmbeddingDimensions("nope")).toBeUndefined();
    const local = await voyageServer({ dims: 1024 });
    const voyage = createVoyageEmbedder({ apiKey: "k", baseUrl: local.url });
    expect(voyage.id).toBe("voyage-embedder:voyage-3.5@1024");
    await voyage.embed("x");
    expect(local.requests[0]!.body).not.toHaveProperty("output_dimension");
    expect(() => createVoyageEmbedder({ apiKey: "k", model: "my-model" })).toThrow(/dimensions/);
    expect(() => createVoyageEmbedder({ apiKey: " " })).toThrow(/apiKey/);
  });

  it("splits into maxBatch requests, never sends an empty text, and matches vectors by index", async () => {
    const local = await voyageServer({ reverse: true });
    const texts = Array.from({ length: 5 }, (_, i) => `memory ${i}`);
    const vectors = await build(local, { maxBatch: 2 }).embedBatch([...texts, " "], "document");
    expect(local.requests.map((r) => (r.body.input as string[]).length)).toEqual([2, 2, 1]);
    expect(vectors.slice(0, 5).map((v) => v[0])).toEqual(texts.map((t) => t.length));
  });

  it("degrades a failed request to lexical vectors, says why, and retries on the next call", async () => {
    const local = await voyageServer({ status: (index) => (index === 0 ? 401 : undefined) });
    const reasons: string[] = [];
    const voyage = build(local, { onFallback: (r) => reasons.push(r) });
    const [first] = await voyage.embedMany!(["refund policy"], "document");
    expect(first).toEqual({ vector: lexicalFallbackEmbed("refund policy", 4), degraded: true });
    expect(reasons[0]).toMatch(/^voyage embed failed: 401 .*API key is invalid/);
    const [second] = await voyage.embedMany!(["refund policy"], "document");
    expect(second!.degraded).toBeUndefined();
  });

  it("treats a short answer or a wrong-length vector as a failure", async () => {
    server = await startEmbeddingsServer((_r, index) =>
      index === 0 ? { json: { data: [] } } : { json: { data: [{ index: 0, embedding: [1, 2] }] } }
    );
    const reasons: string[] = [];
    const voyage = build(server, { onFallback: (r) => reasons.push(r) });
    expect((await voyage.embedMany!(["one"]))[0]?.degraded).toBe(true);
    expect((await voyage.embedMany!(["two"]))[0]?.degraded).toBe(true);
    expect(reasons[0]).toContain("expected 1 embeddings, got 0");
    expect(reasons[1]).toContain("expected 4 dimensions, got 2");
  });

  it("keeps the key out of the object and is exported from the package index", () => {
    const voyage = createVoyageEmbedder({ apiKey: "pa-secret-value" });
    expect(JSON.stringify(voyage)).not.toContain("pa-secret-value");
    expect(inspect(voyage, { depth: 5 })).not.toContain("pa-secret-value");
    expect(core.createVoyageEmbedder).toBe(createVoyageEmbedder);
  });
});
