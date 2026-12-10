import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { lengthVector, startEmbeddingsServer, type EmbeddingsServer, type RecordedEmbeddingsRequest } from "../test/embeddings-server.js";
import * as core from "./index.js";
import {
  GEMINI_EMBEDDING_DEFAULT_BASE_URL,
  GEMINI_EMBEDDING_DEFAULT_MODEL,
  createGeminiEmbedder,
  type GeminiEmbedderOptions
} from "./gemini-embedder.js";
import { openAIEmbeddingDimensions } from "./openai-embedder.js";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";

/**
 * The Gemini API-key embedder against a recording server on 127.0.0.1 that answers
 * `POST /v1beta/openai/embeddings` the way the Gemini API's OpenAI-compatible endpoint does: no key,
 * no internet. Keys come from an injected `env`, never the process's.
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

/** A Gemini-shaped endpoint: each text's vector is [length, 1, 0, …] at `dims`, under `data` with its `index`. */
async function geminiServer(dims = 3072) {
  server = await startEmbeddingsServer((request: RecordedEmbeddingsRequest) => {
    const body = request.body as unknown as EmbeddingsBody;
    const data = body.input.map((text, index) => ({ object: "embedding", index, embedding: lengthVector(text, dims) }));
    return { json: { object: "list", data, model: body.model } };
  });
  return server;
}

function embedder(local: EmbeddingsServer, overrides: Partial<GeminiEmbedderOptions> = {}) {
  return createGeminiEmbedder({ baseUrl: `${local.url}/v1beta/openai`, env: { GEMINI_API_KEY: "gemini-test-key" }, ...overrides });
}

describe("createGeminiEmbedder", () => {
  it("posts model and input to <baseUrl>/embeddings with the key as a bearer token, and nothing else", async () => {
    const local = await geminiServer();
    const gemini = embedder(local);
    const vectors = await gemini.embedBatch(["dog", "puppies"]);
    expect(local.requests).toHaveLength(1);
    const [seen] = local.requests;
    expect(seen!.method).toBe("POST");
    expect(seen!.path).toBe("/v1beta/openai/embeddings");
    expect(seen!.headers.authorization).toBe("Bearer gemini-test-key");
    expect(seen!.headers["content-type"]).toBe("application/json");
    // Google's OpenAI-compatibility page documents `model` and `input` for embeddings; nothing else is sent.
    expect(seen!.body).toEqual({ model: "gemini-embedding-001", input: ["dog", "puppies"] });
    expect(vectors).toEqual([lengthVector("dog", 3072), lengthVector("puppies", 3072)]);
  });

  it("defaults to gemini-embedding-001 at 3,072 numbers on the Gemini API's OpenAI-compatible endpoint", () => {
    const gemini = createGeminiEmbedder({ apiKey: "k" });
    expect(GEMINI_EMBEDDING_DEFAULT_MODEL).toBe("gemini-embedding-001");
    expect(GEMINI_EMBEDDING_DEFAULT_BASE_URL).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(gemini.id).toBe("gemini-embedder:gemini-embedding-001@3072");
    expect(gemini.dimensions).toBe(3072);
    expect(openAIEmbeddingDimensions("gemini-embedding-001")).toBe(3072);
  });

  it("sends at most maxBatch texts per request, embeds a repeated text once, and never sends an empty one", async () => {
    const local = await geminiServer(4);
    const gemini = embedder(local, { dimensions: 4, maxBatch: 2 });
    const vectors = await gemini.embedBatch(["a", "bb", "", "a", "ccc", "dddd", "eeeee"]);
    expect(local.requests.map((request) => (request.body as unknown as EmbeddingsBody).input)).toEqual([
      ["a", "bb"],
      ["ccc", "dddd"],
      ["eeeee"]
    ]);
    expect(vectors[3]).toEqual(lengthVector("a", 4));
    expect(vectors[2]).toEqual([0, 0, 0, 0]);
  });

  it("sends 64 texts per request unless maxBatch is set", async () => {
    const local = await geminiServer(8);
    const gemini = embedder(local, { dimensions: 8 });
    await gemini.embedBatch(Array.from({ length: 65 }, (_, index) => `text ${index}`));
    expect(local.requests.map((request) => (request.body as unknown as EmbeddingsBody).input.length)).toEqual([64, 1]);
  });

  it("sends dimensions only when the caller sets a length other than the model's own", async () => {
    const local = await geminiServer(768);
    const short = embedder(local, { dimensions: 768 });
    expect(short.id).toBe("gemini-embedder:gemini-embedding-001@768");
    await short.embed("x");
    expect(local.requests[0]!.body).toEqual({ model: "gemini-embedding-001", input: ["x"], dimensions: 768 });
    await embedder(local, { dimensions: 3072 }).embed("y");
    expect(local.requests[1]!.body).toEqual({ model: "gemini-embedding-001", input: ["y"] });
  });

  it("needs dimensions for a model whose length it does not know, and refuses a length that is not a positive integer", () => {
    expect(() => createGeminiEmbedder({ apiKey: "k", model: "gemini-embedding-2" })).toThrow(/createGeminiEmbedder: .*dimensions/);
    expect(createGeminiEmbedder({ apiKey: "k", model: "gemini-embedding-2", dimensions: 3072 }).id).toBe("gemini-embedder:gemini-embedding-2@3072");
    expect(() => createGeminiEmbedder({ apiKey: "k", dimensions: 0 })).toThrow(RangeError);
  });

  it("treats a vector of the wrong length as a failure, so a store never holds two lengths", async () => {
    const local = await geminiServer(768);
    const reasons: string[] = [];
    const gemini = embedder(local, { onFallback: (reason) => reasons.push(reason) });
    const [result] = await gemini.embedMany!(["dog"]);
    expect(result).toEqual({ vector: lexicalFallbackEmbed("dog", 3072), degraded: true });
    expect(reasons).toEqual(["gemini embed: expected 3072 dimensions, got 768"]);
  });

  it("degrades an error answer to lexical vectors and names Gemini in the reason", async () => {
    server = await startEmbeddingsServer(() => ({ status: 400, json: { error: { message: "API key not valid", status: "INVALID_ARGUMENT" } } }));
    const reasons: string[] = [];
    const gemini = embedder(server, { dimensions: 4, onFallback: (reason) => reasons.push(reason) });
    const [result] = await gemini.embedMany!(["refund policy"], "document");
    expect(result).toEqual({ vector: lexicalFallbackEmbed("refund policy", 4), degraded: true });
    expect(reasons[0]).toMatch(/^gemini embed failed: 400 .*API key not valid/);
  });

  it("takes the key from apiKey, then GEMINI_API_KEY, then GOOGLE_API_KEY", async () => {
    const local = await geminiServer(4);
    const keyUsed = async (options: Partial<GeminiEmbedderOptions>, text: string) => {
      await embedder(local, { dimensions: 4, ...options }).embed(text);
      return local.requests.at(-1)!.headers.authorization;
    };
    const both = { GEMINI_API_KEY: "from-gemini", GOOGLE_API_KEY: "from-google" };
    expect(await keyUsed({ apiKey: "from-option", env: both }, "a")).toBe("Bearer from-option");
    expect(await keyUsed({ env: both }, "b")).toBe("Bearer from-gemini");
    expect(await keyUsed({ env: { GOOGLE_API_KEY: "from-google" } }, "c")).toBe("Bearer from-google");
    // A blank value counts as unset.
    expect(await keyUsed({ apiKey: " ", env: { GEMINI_API_KEY: "", GOOGLE_API_KEY: "from-google" } }, "d")).toBe("Bearer from-google");
  });

  it("throws when it is built with no key, naming both variables, instead of sending requests Google refuses", () => {
    expect(() => createGeminiEmbedder({ env: {} })).toThrow("createGeminiEmbedder: no API key; pass apiKey, or set GEMINI_API_KEY or GOOGLE_API_KEY.");
    expect(() => createGeminiEmbedder({ env: { GEMINI_API_KEY: "  " } })).toThrow(/GEMINI_API_KEY or GOOGLE_API_KEY/);
  });

  it("keeps the key out of the embedder object", () => {
    const gemini = createGeminiEmbedder({ apiKey: "gemini-secret-value" });
    expect(JSON.stringify(gemini)).not.toContain("gemini-secret-value");
    expect(inspect(gemini, { depth: 5 })).not.toContain("gemini-secret-value");
  });

  it("is exported from the package index", () => {
    expect(core.createGeminiEmbedder).toBe(createGeminiEmbedder);
    expect(core.GEMINI_EMBEDDING_DEFAULT_MODEL).toBe("gemini-embedding-001");
    expect(core.GEMINI_EMBEDDING_DEFAULT_BASE_URL).toBe(GEMINI_EMBEDDING_DEFAULT_BASE_URL);
  });
});
