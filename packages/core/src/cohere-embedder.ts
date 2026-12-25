/**
 * cohere-embedder.ts — semantic text embeddings from Cohere's v2 Embed API.
 *
 * Implements the memory layer's `MemoryEmbedder` port, like `createVertexEmbedder`, against
 *   POST <baseUrl>/v2/embed   Authorization: Bearer <key>
 *   body { model, texts: [...], input_type, embedding_types: ["float"], output_dimension? }
 *   resp { embeddings: { float: number[][] } }   in input order
 * on the same API root and key as the `cohere:` chat route (`cohere-chat.ts`).
 *
 * Cohere's embed models are ASYMMETRIC: a stored text and a search are embedded with different
 * `input_type`s. The memory seam's `MemoryEmbeddingKind` maps to it: `"document"` sends
 * `search_document`; `"query"`, and an omitted kind, send `search_query`. One kind per request, as the
 * seam guarantees, and the cache is keyed by kind, so one side's vector is never served to the other.
 *
 * It keeps the Vertex embedder's invariants through `fail-soft-embedder.ts`: a failed request becomes
 * lexical fallback vectors marked `degraded`, an empty text is never sent, and a vector of the wrong
 * length is a failure.
 */

import type { MemoryEmbeddingKind } from "@omega/memory/machinery";
import { COHERE_DEFAULT_BASE_URL } from "./cohere-chat.js";
import { checkEmbeddingDimensions, createFailSoftEmbedder, embeddingHttpError, embeddingTimeout } from "./fail-soft-embedder.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

/** The model used when `model` is not set. */
export const COHERE_EMBEDDING_DEFAULT_MODEL = "embed-v4.0" as const;
/** The most texts Cohere's Embed API takes in one request, and the default `maxBatch`. */
export const COHERE_EMBEDDING_MAX_BATCH = 96 as const;

const KNOWN_DIMENSIONS: Readonly<Record<string, number>> = {
  "embed-v4.0": 1536,
  "embed-english-v3.0": 1024,
  "embed-multilingual-v3.0": 1024,
  "embed-english-light-v3.0": 384,
  "embed-multilingual-light-v3.0": 384
};

/** The default vector length of a Cohere embed model this embedder knows, or `undefined`. */
export function cohereEmbeddingDimensions(model: string): number | undefined {
  return KNOWN_DIMENSIONS[model.trim()];
}

export interface CohereEmbedderOptions {
  /** The Cohere API key, sent as `Authorization: Bearer <key>`. */
  readonly apiKey: string;
  /**
   * The embed model, sent as the request's `model`, such as `embed-multilingual-v3.0`. It is part of
   * the embedder's `id`.
   *
   * @default "embed-v4.0"
   */
  readonly model?: string;
  /**
   * The API root that `/v2/embed` is appended to. Set it for a private deployment or a proxy.
   *
   * @default "https://api.cohere.com"
   */
  readonly baseUrl?: string;
  /**
   * The length of each vector. When absent, the known length of `model`; a model whose length is not
   * known needs it, and building the embedder throws without it. A returned vector of another length
   * is treated as a failure. When set to a length other than the model's known one, it is also sent as
   * the request's `output_dimension` (`embed-v4.0` takes 256, 512, 1024 or 1536) unless
   * `sendDimensions` is `false`.
   */
  readonly dimensions?: number;
  /**
   * Whether a `dimensions` that differs from the model's known length is sent as `output_dimension`.
   *
   * @default true
   */
  readonly sendDimensions?: boolean;
  /**
   * The most texts sent in one request. Cohere takes at most 96.
   *
   * @default 96
   */
  readonly maxBatch?: number;
  /**
   * How long one request may take, in milliseconds, before it is aborted and its texts fall back. A
   * value of 0 or less sets no deadline.
   *
   * @default 30000
   */
  readonly timeoutMs?: number;
  /** The `fetch` implementation to call Cohere with, captured when the embedder is built. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
  /**
   * Called with the reason when a request fails and fallback vectors are used instead; the failure
   * itself is not thrown. Use it to report that search is running on the lexical fallback.
   */
  readonly onFallback?: (reason: string) => void;
}

interface EmbedResponse {
  readonly embeddings?: { readonly float?: ReadonlyArray<readonly number[]> };
}

/**
 * Build a `MemoryEmbedder` backed by Cohere's Embed API, with batching, per-text caching keyed by
 * side, and fail-soft degradation to a deterministic lexical fallback. Its `id` is
 * `cohere-embedder:<model>@<length>`. Throws only when it is built: for an empty `apiKey`, a
 * `dimensions` that is not a positive integer, or a model whose length is unknown and not given.
 */
export function createCohereEmbedder(options: CohereEmbedderOptions): BatchMemoryEmbedder {
  const label = "cohere embed";
  // The key stays in this closure: nothing on the returned object holds it.
  const apiKey = (options.apiKey ?? "").trim();
  if (apiKey.length === 0) throw new Error("createCohereEmbedder: apiKey must not be empty.");
  const model = (options.model ?? COHERE_EMBEDDING_DEFAULT_MODEL).trim();
  const known = cohereEmbeddingDimensions(model);
  if (options.dimensions === undefined && known === undefined) {
    throw new RangeError(`createCohereEmbedder: the vector length of "${model}" is not known; set dimensions to the length it returns.`);
  }
  const dimensions = checkEmbeddingDimensions("createCohereEmbedder", options.dimensions ?? known);
  const sendDimensions = options.dimensions !== undefined && options.dimensions !== known && options.sendDimensions !== false;
  const url = `${(options.baseUrl ?? COHERE_DEFAULT_BASE_URL).trim().replace(/\/+$/, "")}/v2/embed`;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchImpl = options.fetch ?? fetch;

  async function request(texts: readonly string[], kind: MemoryEmbeddingKind | undefined, call?: EmbedCallOptions): Promise<ReadonlyArray<readonly number[]>> {
    const response = await sendEmbeddingRequest(fetchImpl, call, url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${apiKey}` },
      body: wellFormedJson({
        model,
        texts,
        input_type: kind === "document" ? "search_document" : "search_query",
        embedding_types: ["float"],
        ...(sendDimensions ? { output_dimension: dimensions } : {})
      }),
      ...embeddingTimeout(timeoutMs)
    });
    if (!response.ok) throw await embeddingHttpError(label, response);
    const json = (await readModelJson(response)) as EmbedResponse;
    return Array.isArray(json.embeddings?.float) ? json.embeddings.float : [];
  }

  return createFailSoftEmbedder({
    id: `cohere-embedder:${model}@${dimensions}`,
    dimensions,
    maxBatch: Math.min(options.maxBatch ?? COHERE_EMBEDDING_MAX_BATCH, COHERE_EMBEDDING_MAX_BATCH),
    asymmetric: true,
    label,
    request,
    onFallback: options.onFallback
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { sendEmbeddingRequest, type EmbedCallOptions } from "./embedder-pre-send-gate.js";
import { wellFormedJson } from "./well-formed-json.js";
import { readModelJson } from "./sent-key-mask.js";
