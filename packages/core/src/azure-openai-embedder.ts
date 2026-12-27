/**
 * azure-openai-embedder.ts — semantic text embeddings from an Azure OpenAI embedding deployment.
 *
 * Implements the memory layer's `MemoryEmbedder` port, like `createVertexEmbedder`, against
 *   POST <endpoint>/openai/deployments/<deployment>/embeddings?api-version=<version>   body { input: [...] }
 * or, on the v1 API, POST <endpoint>/openai/v1/embeddings with the deployment as `model`.
 * Response: { data: [{ index, embedding: number[] }, ...] }, matched to the input by `index`.
 *
 * It keeps the Vertex embedder's invariants, because the memory path must never break:
 *  - FAIL-SOFT: a network, HTTP or shape error degrades that chunk to `lexicalFallbackEmbed` at the
 *    same length, reports the reason to `onFallback`, and only admission refusals escape `embed`/`embedBatch`.
 *  - DEGRADATION IS DECLARED: `embedMany` marks fallback vectors `degraded: true`, and they are cached
 *    apart from real ones, so the next call retries the endpoint instead of pinning the fallback.
 *  - AN EMPTY TEXT IS NOT A CALL: it gets the zero vector, is not reported as a failure, and is never
 *    sent, so it cannot fail the chunk its neighbours are in.
 *  - A VECTOR OF THE WRONG LENGTH IS A FAILURE: a store must never hold two lengths, because cosine
 *    over mismatched vectors is 0.
 *
 * Azure's embedding models are symmetric: the same text gives the same vector as a document and as a
 * query, so the `MemoryEmbeddingKind` a caller passes is accepted and ignored, and the cache is keyed
 * by text alone.
 */

import type { MemoryEmbedding, MemoryEmbeddingKind } from "@omega/memory/machinery";
import {
  azureOpenAIAuthHeaders,
  resolveAzureOpenAIEndpoint,
  withAzureApiVersion,
  type AzureOpenAIAuth,
  type AzureOpenAIEndpointOptions
} from "./azure-openai-endpoint.js";
import { lexicalFallbackEmbed, type BatchMemoryEmbedder } from "./vertex-embedder.js";

/** The vector length assumed when `dimensions` is not set: that of `text-embedding-3-small` and `text-embedding-ada-002`. */
export const AZURE_OPENAI_DEFAULT_EMBEDDING_DIM = 1536 as const;

export interface AzureOpenAIEmbedderOptions extends AzureOpenAIEndpointOptions, AzureOpenAIAuth {
  /**
   * The name of the model the deployment serves, as the Azure portal shows it. It is not sent, as the
   * deployment chooses the model; it is folded into the embedder's `id`
   * (`azure-openai-embedder:<deployment>/<model>@<length>`), so pointing the deployment at another
   * model of the same length starts a new vector space. When absent, the id names only the deployment
   * and the length: give the deployment a new name when you change the model behind it.
   */
  readonly model?: string;
  /**
   * The length of each vector. When set, it is also sent as the request's `dimensions` field, which
   * third-generation embedding deployments honor and older models reject. When absent,
   * {@link AZURE_OPENAI_DEFAULT_EMBEDDING_DIM} and no field. A returned vector of another length is
   * treated as a failure.
   */
  readonly dimensions?: number;
  /**
   * The most texts sent in one request.
   *
   * @default 64
   */
  readonly maxBatch?: number;
  /**
   * How long one request may take, in milliseconds, before it is aborted and its chunk falls back. A
   * value of 0 or less sets no deadline.
   *
   * @default 30000
   */
  readonly timeoutMs?: number;
  /** The `fetch` implementation to call Azure with, captured when the embedder is built. When absent, the global `fetch`. */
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
 * Build a `MemoryEmbedder` backed by an Azure OpenAI embedding deployment, with batching,
 * per-text caching and fail-soft degradation to a deterministic lexical fallback. Throws only when it
 * is built, for an endpoint or deployment it cannot use.
 */
export function createAzureOpenAIEmbedder(options: AzureOpenAIEmbedderOptions): BatchMemoryEmbedder {
  const deployment = options.deployment.trim();
  const label = `azure-openai-embedder:${deployment}`;
  const endpoint = resolveAzureOpenAIEndpoint(options, label);
  const url = withAzureApiVersion(`${endpoint.baseUrl}/embeddings`, endpoint.apiVersion);
  const dimensions = options.dimensions ?? AZURE_OPENAI_DEFAULT_EMBEDDING_DIM;
  if (!Number.isSafeInteger(dimensions) || dimensions <= 0) {
    throw new RangeError(`${label}: dimensions must be a positive integer; got ${String(options.dimensions)}.`);
  }
  const maxBatch = Math.max(1, Math.floor(options.maxBatch ?? 64));
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchImpl = options.fetch ?? fetch;
  // The key stays in this closure: nothing on the returned object holds it.
  const auth: AzureOpenAIAuth = {
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    ...(options.token !== undefined ? { token: options.token } : {})
  };
  /** Real model vectors only; the only cache a durable store downstream may trust. */
  const cache = new Map<string, number[]>();
  /** Fallback vectors from failed calls, kept apart so a degraded text stays a cache miss. */
  const degradedCache = new Map<string, number[]>();
  /** The vector space: a new deployment, model or length is a new space a durable index must not mix. */
  const model = options.model?.trim() ?? "";
  const id = `${label}${model.length > 0 ? `/${model}` : ""}@${dimensions}`;

  function fallback(text: string): number[] {
    return degradedCache.get(text) ?? lexicalFallbackEmbed(text, dimensions);
  }

  async function embedChunk(texts: readonly string[], call?: EmbedCallOptions): Promise<number[][]> {
    const observation = observeEmbeddingRequest("azure", model || deployment, texts.length, call);
    try {
      const result = await embeddingRequest(texts, observation.call);
      await observation.finish(result.inputTokens, false);
      return result.vectors;
    } catch (error) { if (!isEmbeddingSendRefusal(error)) await observation.finish(undefined, true); throw error; }
  }

  async function embeddingRequest(texts: readonly string[], call?: EmbedCallOptions): Promise<{ vectors: number[][]; inputTokens: unknown }> {
    const response = await sendEmbeddingRequest(fetchImpl, call, url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(await azureOpenAIAuthHeaders(auth)) },
      body: wellFormedJson({
        input: texts,
        ...(endpoint.api === "v1" ? { model: deployment } : {}),
        ...(options.dimensions !== undefined ? { dimensions } : {})
      }),
      ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {})
    });
    if (!response.ok) {
      const body = sentHeadersMasked(response, await response.text().catch(() => ""));
      throw new Error(`azure embed failed: ${response.status} ${body.slice(0, 200)}`);
    }
    const json = (await readModelJson(response)) as EmbeddingsResponse;
    const data = Array.isArray(json.data) ? json.data : [];
    if (data.length !== texts.length) {
      throw new Error(`azure embed: expected ${texts.length} embeddings, got ${data.length}`);
    }
    const vectors = new Array<number[] | undefined>(texts.length);
    data.forEach((entry, position) => {
      const index = typeof entry.index === "number" ? entry.index : position;
      const values = entry.embedding;
      if (!Array.isArray(values) || index < 0 || index >= texts.length) {
        throw new Error(`azure embed: embedding ${position} has no values or a bad index`);
      }
      if (values.length !== dimensions) {
        throw new Error(`azure embed: expected ${dimensions} dimensions, got ${values.length}`);
      }
      if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) {
        throw new Error(`azure embed: embedding ${position} is not a list of numbers`);
      }
      vectors[index] = [...values];
    });
    // A plain loop: `Array.prototype.map` skips the holes a repeated `index` leaves in a sparse array.
    const ordered: number[][] = [];
    for (let index = 0; index < texts.length; index += 1) {
      const vector = vectors[index];
      if (vector === undefined) throw new Error(`azure embed: no embedding for input ${index}`);
      ordered.push(vector);
    }
    return { vectors: ordered, inputTokens: embeddingField(embeddingField(json, "usage"), "prompt_tokens") };
  }

  async function embedMany(texts: readonly string[], _kind?: MemoryEmbeddingKind, call?: EmbedCallOptions): Promise<MemoryEmbedding[]> {
    const result = new Array<MemoryEmbedding>(texts.length);
    const missIndexes = new Map<string, number[]>();
    const misses: string[] = [];
    texts.forEach((text, index) => {
      const cached = cache.get(text);
      if (cached !== undefined) {
        result[index] = { vector: cached };
      } else if (text.trim().length === 0) {
        result[index] = { vector: lexicalFallbackEmbed(text, dimensions) };
      } else if (missIndexes.has(text)) {
        missIndexes.get(text)!.push(index);
      } else {
        missIndexes.set(text, [index]);
        misses.push(text);
      }
    });
    for (let start = 0; start < misses.length; start += maxBatch) {
      const chunk = misses.slice(start, start + maxBatch);
      let vectors: number[][];
      let degraded = false;
      try {
        vectors = await embedChunk(chunk, call);
      } catch (error) { if (isEmbeddingSendRefusal(error)) throw error;
        options.onFallback?.(error instanceof Error ? error.message : String(error));
        vectors = chunk.map(fallback);
        degraded = true;
      }
      chunk.forEach((text, position) => {
        const vector = vectors[position] ?? fallback(text);
        if (degraded) {
          degradedCache.set(text, vector);
        } else {
          cache.set(text, vector);
          degradedCache.delete(text);
        }
        for (const index of missIndexes.get(text) ?? []) {
          result[index] = degraded ? { vector, degraded: true } : { vector };
        }
      });
    }
    return result;
  }

  async function embedBatch(texts: readonly string[], kind?: MemoryEmbeddingKind, call?: EmbedCallOptions): Promise<number[][]> {
    const annotated = await embedMany(texts, kind, call);
    return annotated.map((entry, index) => entry?.vector ?? fallback(texts[index] ?? ""));
  }

  async function embed(text: string, kind?: MemoryEmbeddingKind, call?: EmbedCallOptions): Promise<number[]> {
    const [vector] = await embedBatch([text], kind, call);
    return vector ?? fallback(text);
  }

  return keepsVectors({ id, dimensions, embed, embedBatch, embedMany });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { sendEmbeddingRequest, isEmbeddingSendRefusal, type EmbedCallOptions } from "./embedder-pre-send-gate.js";
import { embeddingField, observeEmbeddingRequest } from "./trace-context/active-embedding-recorder.js";
import { wellFormedJson } from "./well-formed-json.js";
import { readModelJson, sentHeadersMasked } from "./sent-key-mask.js";
import { keepsVectors } from "./embedder-keeps-vectors.js";
