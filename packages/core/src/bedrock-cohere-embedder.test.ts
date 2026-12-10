import { afterEach, describe, expect, it } from "vitest";
import { lengthVector, startEmbeddingsServer, type EmbeddingsServer } from "../test/embeddings-server.js";
import { bedrockEmbeddingDimensions, createBedrockEmbedder } from "./bedrock-embedder.js";

/** Cohere Embed through the Bedrock embedder: one InvokeModel call carries up to 96 texts and an input_type. */

let server: EmbeddingsServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const ENV = { AWS_BEARER_TOKEN_BEDROCK: "bk-test", AWS_REGION: "us-east-1" };
const noFiles = async () => undefined;

async function cohereBedrock(typed = false) {
  server = await startEmbeddingsServer((request) => {
    const texts = request.body.texts as string[];
    const vectors = texts.map((t) => lengthVector(t, 4));
    return { json: { id: "x", response_type: typed ? "embeddings_by_type" : "embeddings_floats", embeddings: typed ? { float: vectors } : vectors, texts } };
  });
  return server;
}

describe("createBedrockEmbedder with Cohere Embed", () => {
  it("knows the Cohere model lengths", () => {
    expect(bedrockEmbeddingDimensions("cohere.embed-english-v3")).toBe(1024);
    expect(bedrockEmbeddingDimensions("cohere.embed-multilingual-v3")).toBe(1024);
    expect(bedrockEmbeddingDimensions("cohere.embed-v4:0")).toBe(1536);
  });

  it("posts texts and input_type to /model/<id>/invoke, per side, in batches of 96", async () => {
    const local = await cohereBedrock();
    const bedrock = createBedrockEmbedder({ model: "cohere.embed-english-v3", dimensions: 4, endpoint: local.url, env: ENV, readFile: noFiles });
    const texts = Array.from({ length: 97 }, (_, i) => `memory ${i}`);
    const records = await bedrock.embedMany!(texts, "document");
    expect(local.requests.map((r) => r.path)).toEqual(Array(2).fill("/model/cohere.embed-english-v3/invoke"));
    expect(local.requests.map((r) => (r.body.texts as string[]).length)).toEqual([96, 1]);
    expect(local.requests[0]!.body).toMatchObject({ input_type: "search_document" });
    expect(local.requests[0]!.headers.authorization).toBe("Bearer bk-test");
    expect(records[96]).toEqual({ vector: lengthVector("memory 96", 4) });
    await bedrock.embed("memory 0", "query");
    expect(local.requests[2]!.body).toMatchObject({ input_type: "search_query", texts: ["memory 0"] });
  });

  it("recognises a geography-prefixed Cohere id, with its known length", async () => {
    const local = await cohereBedrock(false);
    const prefixed = createBedrockEmbedder({ model: "us.cohere.embed-v4:0", endpoint: local.url, env: ENV, readFile: noFiles });
    expect(prefixed.dimensions).toBe(1536);
    await prefixed.embed("ab", "document").catch(() => undefined);
    expect(local.requests[0]!.body).toHaveProperty("texts");
    expect(local.requests[0]!.body).not.toHaveProperty("inputText");
  });

  it("reads a typed answer, and sends output_dimension only for v4 at another length", async () => {
    const local = await cohereBedrock(true);
    const v4 = createBedrockEmbedder({ model: "cohere.embed-v4:0", dimensions: 4, endpoint: local.url, env: ENV, readFile: noFiles });
    expect(await v4.embed("ab", "document")).toEqual(lengthVector("ab", 4));
    expect(local.requests[0]!.body).toMatchObject({ output_dimension: 4 });
    const v3 = createBedrockEmbedder({ model: "cohere.embed-multilingual-v3", dimensions: 4, endpoint: local.url, env: ENV, readFile: noFiles });
    await v3.embed("ab", "document");
    expect(local.requests[1]!.body).not.toHaveProperty("output_dimension");
  });
});
