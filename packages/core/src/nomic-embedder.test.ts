import { afterEach, describe, expect, it } from "vitest";
import { lengthVector, startEmbeddingsServer, type EmbeddingsServer } from "../test/embeddings-server.js";
import * as core from "./index.js";
import { createNomicEmbedder, nomicEmbeddingDimensions } from "./nomic-embedder.js";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";

/** The Nomic embedder against a recording server speaking Nomic Atlas's `POST /embedding/text`. */

let server: EmbeddingsServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function nomicServer(status?: (index: number) => number | undefined) {
  server = await startEmbeddingsServer((request, index) => {
    const code = status?.(index);
    if (code !== undefined) return { status: code, json: { detail: "Invalid API key" } };
    const texts = request.body.texts as string[];
    const embeddings = texts.map((text) => {
      const v = lengthVector(text, 4);
      v[1] = request.body.task_type === "search_query" ? 10 : 1;
      return v;
    });
    return { json: { embeddings, usage: { prompt_tokens: 3, total_tokens: 3 }, model: request.body.model } };
  });
  return server;
}

describe("createNomicEmbedder", () => {
  it("posts texts, model and task_type to <baseUrl>/embedding/text with a bearer key", async () => {
    const local = await nomicServer();
    const nomic = createNomicEmbedder({ apiKey: "nk-test", baseUrl: local.url, dimensions: 4 });
    await nomic.embedBatch(["dog", "puppies"], "document");
    const [seen] = local.requests;
    expect(seen!.path).toBe("/embedding/text");
    expect(seen!.headers.authorization).toBe("Bearer nk-test");
    expect(seen!.body).toEqual({ texts: ["dog", "puppies"], model: "nomic-embed-text-v1.5", task_type: "search_document", dimensionality: 4 });
  });

  it("sends search_query for queries and unnamed sides, with a cache per side", async () => {
    const local = await nomicServer();
    const nomic = createNomicEmbedder({ apiKey: "k", baseUrl: local.url, dimensions: 4 });
    await nomic.embed("a", "document");
    await nomic.embed("a", "query");
    await nomic.embed("a");
    expect(local.requests.map((r) => r.body.task_type)).toEqual(["search_document", "search_query", "search_query"]);
  });

  it("sends dimensionality only below the full length, and knows the 768 default", async () => {
    expect(nomicEmbeddingDimensions("nomic-embed-text-v1.5")).toBe(768);
    const local = await nomicServer();
    const full = createNomicEmbedder({ apiKey: "k", baseUrl: local.url });
    expect(full.id).toBe("nomic-embedder:nomic-embed-text-v1.5@768");
    await full.embed("x");
    expect(local.requests[0]!.body).not.toHaveProperty("dimensionality");
    expect(() => createNomicEmbedder({ apiKey: "k", model: "other" })).toThrow(/dimensions/);
    expect(() => createNomicEmbedder({ apiKey: "" })).toThrow(/apiKey/);
  });

  it("splits requests at maxBatch (32 by default)", async () => {
    const local = await nomicServer();
    const texts = Array.from({ length: 33 }, (_, i) => `t${i}`);
    await createNomicEmbedder({ apiKey: "k", baseUrl: local.url, dimensions: 4 }).embedBatch(texts, "document");
    expect(local.requests.map((r) => (r.body.texts as string[]).length)).toEqual([32, 1]);
  });

  it("degrades a refused request, names the status, and retries next time", async () => {
    const local = await nomicServer((i) => (i === 0 ? 401 : undefined));
    const reasons: string[] = [];
    const nomic = createNomicEmbedder({ apiKey: "k", baseUrl: local.url, dimensions: 4, onFallback: (r) => reasons.push(r) });
    const [first] = await nomic.embedMany!(["refund"], "document");
    expect(first).toEqual({ vector: lexicalFallbackEmbed("refund", 4), degraded: true });
    expect(reasons[0]).toMatch(/^nomic embed failed: 401 .*Invalid API key/);
    expect((await nomic.embedMany!(["refund"], "document"))[0]!.degraded).toBeUndefined();
  });

  it("is exported from the package index", () => {
    expect(core.createNomicEmbedder).toBe(createNomicEmbedder);
  });
});
