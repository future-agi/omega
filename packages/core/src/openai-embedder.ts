/**
 * openai-embedder.ts — semantic text embeddings from any server that speaks OpenAI's embeddings API.
 *
 * Implements the memory layer's `MemoryEmbedder` port, like `createVertexEmbedder`, against
 *   POST <baseUrl>/embeddings   body { model, input: [...], dimensions? }
 *   resp { data: [{ index, embedding: number[] }, ...] }   matched to the input by `index`
 * which OpenAI serves, and so do Ollama (`http://localhost:11434/v1`), LM Studio
 * (`http://localhost:1234/v1`), vLLM and most gateways. Azure OpenAI has its own embedder
 * (`createAzureOpenAIEmbedder`), because its URL and key header differ. The Gemini API's
 * OpenAI-compatible endpoint is served by `createGeminiEmbedder` (`gemini-embedder.ts`), which builds
 * this embedder under its own id and error label.
 *
 * It keeps the Vertex embedder's invariants through `fail-soft-embedder.ts`: a failed request becomes
 * lexical fallback vectors marked `degraded`, an empty text is never sent, and a vector of the wrong
 * length is a failure.
 *
 * These models are symmetric: the same text gives the same vector as a document and as a query, so the
 * `MemoryEmbeddingKind` a caller passes is accepted and ignored, and the cache is keyed by text alone.
 */

import { checkEmbeddingDimensions, createFailSoftEmbedder, embeddingHttpError, embeddingTimeout } from "./fail-soft-embedder.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";
import { embeddingField } from "./trace-context/active-embedding-recorder.js";

/** The model used when `model` is not set. */
export const OPENAI_EMBEDDING_DEFAULT_MODEL = "text-embedding-3-small" as const;
/** The server used when `baseUrl` is not set: OpenAI's API. */
export const OPENAI_EMBEDDING_DEFAULT_BASE_URL = "https://api.openai.com/v1" as const;

/**
 * The vector length of embedding models whose length is fixed and known, so `dimensions` can be left
 * out for them. Local model names are matched without their `:tag`.
 */
const KNOWN_DIMENSIONS: Readonly<Record<string, number>> = {
  "text-embedding-3-small": 1536,
  "text-embedding-3-large": 3072,
  "text-embedding-ada-002": 1536,
  // The Gemini API's text embedding model, also served on its OpenAI-compatible endpoint.
  "gemini-embedding-001": 3072,
  // Ollama's library names.
  "nomic-embed-text": 768,
  "mxbai-embed-large": 1024,
  "all-minilm": 384,
  // Mistral's embed model (https://docs.mistral.ai/capabilities/embeddings/overview/), served at https://api.mistral.ai/v1.
  "mistral-embed": 1024,
  // Ollama's bge-m3, and the BAAI / sentence-transformers names Hugging Face text-embeddings-inference serves.
  "bge-m3": 1024,
  "BAAI/bge-small-en-v1.5": 384,
  "BAAI/bge-base-en-v1.5": 768,
  "sentence-transformers/all-MiniLM-L6-v2": 384,
  // The embedding model LM Studio ships with.
  "text-embedding-nomic-embed-text-v1.5": 768
};

/**
 * The vector length of a model this embedder knows (OpenAI's three embedding models, Gemini's
 * `gemini-embedding-001`, and `nomic-embed-text`, `mxbai-embed-large` and `all-minilm` as Ollama and
 * LM Studio name them), or `undefined`. A `:tag` suffix is ignored.
 */
export function openAIEmbeddingDimensions(model: string): number | undefined {
  const name = model.trim();
  return KNOWN_DIMENSIONS[name] ?? KNOWN_DIMENSIONS[name.replace(/:[^:/]*$/, "")];
}

export interface OpenAIEmbedderOptions {
  /**
   * The embedding model, sent as the request's `model`, such as `text-embedding-3-large`, or
   * `nomic-embed-text` on Ollama. It is part of the embedder's `id`.
   *
   * @default "text-embedding-3-small"
   */
  readonly model?: string;
  /**
   * The API key, sent as `Authorization: Bearer <key>`. When absent, no `authorization` header is sent,
   * which is what a local Ollama or LM Studio server expects.
   */
  readonly apiKey?: string;
  /**
   * The API root that `/embeddings` is appended to, such as `http://localhost:11434/v1` for Ollama or
   * `http://localhost:1234/v1` for LM Studio. A trailing `/` is ignored.
   *
   * @default "https://api.openai.com/v1"
   */
  readonly baseUrl?: string;
  /**
   * The length of each vector. When absent, the known length of `model`; a model whose length is not
   * known needs it, and building the embedder throws without it. A returned vector of another length
   * is treated as a failure. When set to a length other than the model's known one, it is also sent as
   * the request's `dimensions` field (OpenAI's third-generation models shorten their vectors to it)
   * unless `sendDimensions` is `false`.
   */
  readonly dimensions?: number;
  /**
   * Whether a `dimensions` that differs from the model's known length is sent as the request's
   * `dimensions` field. Set `false` for a server that rejects the field, such as vLLM serving a model
   * that cannot shorten its vectors.
   *
   * @default true
   */
  readonly sendDimensions?: boolean;
  /**
   * The most texts sent in one request.
   *
   * @default 64
   */
  readonly maxBatch?: number;
  /**
   * How long one request may take, in milliseconds, before it is aborted and its texts fall back. A
   * value of 0 or less sets no deadline.
   *
   * @default 30000
   */
  readonly timeoutMs?: number;
  /** The `fetch` implementation to call the server with, captured when the embedder is built. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
  /**
   * Called with the reason when a request fails and fallback vectors are used instead; the failure
   * itself is not thrown. Use it to report that search is running on the lexical fallback.
   */
  readonly onFallback?: (reason: string) => void;
}

interface EmbeddingsResponse {
  readonly data?: ReadonlyArray<{ readonly index?: number; readonly embedding?: readonly number[] }>;
}

/**
 * Build a `MemoryEmbedder` backed by an OpenAI-compatible embeddings endpoint (OpenAI, Ollama, LM
 * Studio, vLLM), with batching, per-text caching and fail-soft degradation to a deterministic lexical
 * fallback. Its `id` is `openai-embedder:<model>@<length>`. Throws only when it is built: for a
 * `dimensions` that is not a positive integer, or a model whose length is unknown and not given.
 */
export function createOpenAIEmbedder(options: OpenAIEmbedderOptions = {}): BatchMemoryEmbedder {
  return buildOpenAICompatibleEmbedder(options, { builder: "createOpenAIEmbedder", label: "openai embed", idPrefix: "openai-embedder" });
}

/**
 * How an embedder built on this one names itself: the function named in a build error, the prefix of
 * a request failure's reason, and the part of the `id` before `:<model>@<length>`.
 *
 * Internal: not exported from the package index.
 */
export interface OpenAICompatibleNaming {
  readonly builder: string;
  readonly label: string;
  readonly idPrefix: string;
}

/**
 * The body of {@link createOpenAIEmbedder}, under another vendor's names: `createGeminiEmbedder` builds
 * the Gemini API's OpenAI-compatible endpoint with it.
 *
 * Internal: not exported from the package index.
 */
export function buildOpenAICompatibleEmbedder(options: OpenAIEmbedderOptions, naming: OpenAICompatibleNaming): BatchMemoryEmbedder {
  const model = ((Object.hasOwn(options, "model") ? options.model : undefined) ?? OPENAI_EMBEDDING_DEFAULT_MODEL).trim();
  const { builder, label } = naming;
  if (model.length === 0) throw new Error(`${builder}: model must not be empty.`);
  const known = openAIEmbeddingDimensions(model);
  if (options.dimensions === undefined && known === undefined) {
    throw new RangeError(
      `${builder}: the vector length of "${model}" is not known; set dimensions to the length the model returns.`
    );
  }
  const dimensions = checkEmbeddingDimensions(builder, options.dimensions ?? known);
  // A length equal to the model's own is not sent: it changes nothing, and older models reject the field.
  const sendDimensions = options.dimensions !== undefined && options.dimensions !== known && options.sendDimensions !== false;
  const url = `${(options.baseUrl ?? OPENAI_EMBEDDING_DEFAULT_BASE_URL).trim().replace(/\/+$/, "")}/embeddings`;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchImpl = options.fetch ?? fetch;
  // The key stays in this closure: nothing on the returned object holds it.
  const apiKey = options.apiKey?.trim() ?? "";

  async function request(texts: readonly string[], _kind: import("@omega/memory/machinery").MemoryEmbeddingKind | undefined, call?: EmbedCallOptions): Promise<number[][]> {
    const response = await sendEmbeddingRequest(fetchImpl, call, url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: wellFormedJson({ model, input: texts, ...(sendDimensions ? { dimensions } : {}) }),
      ...embeddingTimeout(timeoutMs)
    });
    if (!response.ok) throw await embeddingHttpError(label, response);
    const json = (await readModelJson(response)) as EmbeddingsResponse;
    const data = Array.isArray(json.data) ? json.data : [];
    if (data.length !== texts.length) {
      throw new Error(`${label}: expected ${texts.length} embeddings, got ${data.length}`);
    }
    const vectors = new Array<number[] | undefined>(texts.length);
    data.forEach((entry, position) => {
      const index = typeof entry.index === "number" ? entry.index : position;
      if (!Array.isArray(entry.embedding) || index < 0 || index >= texts.length) {
        throw new Error(`${label}: embedding ${position} has no values or a bad index`);
      }
      vectors[index] = entry.embedding as number[];
    });
    // A plain loop: `Array.prototype.map` skips the holes a repeated `index` leaves in a sparse array.
    const ordered: number[][] & { inputTokens?: number } = [];
    for (let index = 0; index < texts.length; index += 1) {
      const vector = vectors[index];
      if (vector === undefined) throw new Error(`${label}: no embedding for input ${index}`);
      ordered.push(vector);
    }
    const inputTokens = embeddingField(embeddingField(json, "usage"), "prompt_tokens");
    if (typeof inputTokens === "number" && Number.isSafeInteger(inputTokens) && inputTokens >= 0) {
      Object.defineProperty(ordered, "inputTokens", { value: inputTokens, enumerable: false });
    }
    return ordered;
  }

  return createFailSoftEmbedder({
    id: `${naming.idPrefix}:${model}@${dimensions}`,
    dimensions,
    maxBatch: options.maxBatch ?? 64,
    asymmetric: false,
    label,
    request,
    onFallback: options.onFallback
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { sendEmbeddingRequest, type EmbedCallOptions } from "./embedder-pre-send-gate.js";
import { wellFormedJson } from "./well-formed-json.js";
import { readModelJson } from "./sent-key-mask.js";
