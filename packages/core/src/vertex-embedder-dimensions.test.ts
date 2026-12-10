import { describe, expect, it } from "vitest";
import {
  DEFAULT_VERTEX_EMBEDDING_DIM,
  DEFAULT_VERTEX_EMBEDDING_MODEL,
  createVertexEmbedder,
  vertexEmbeddingDimensions
} from "./index.js";

/**
 * The Vertex AI embedder neither asks for a vector length nor checks the one it gets back, so a caller
 * that builds it for another model must pass that model's length. `vertexEmbeddingDimensions` is the
 * table the CLI builds it from; `createVertexEmbedder` itself is unchanged.
 */
describe("vertexEmbeddingDimensions", () => {
  it("knows the length of Google's text embedding models, and nothing else", () => {
    expect(vertexEmbeddingDimensions(DEFAULT_VERTEX_EMBEDDING_MODEL)).toBe(DEFAULT_VERTEX_EMBEDDING_DIM);
    expect(vertexEmbeddingDimensions("text-embedding-005")).toBe(768);
    expect(vertexEmbeddingDimensions("text-multilingual-embedding-002")).toBe(768);
    expect(vertexEmbeddingDimensions("gemini-embedding-001")).toBe(3072);
    expect(vertexEmbeddingDimensions(" gemini-embedding-001 ")).toBe(3072);
    expect(vertexEmbeddingDimensions("my-tuned-embedder")).toBeUndefined();
  });

  it("is not read by createVertexEmbedder, whose length stays 768 unless dimensions is passed", () => {
    const model = "gemini-embedding-001";
    expect(createVertexEmbedder({ getToken: () => "t", project: "p", model }).dimensions).toBe(768);
    expect(createVertexEmbedder({ getToken: () => "t", project: "p", model, dimensions: vertexEmbeddingDimensions(model) }).dimensions).toBe(3072);
  });
});
