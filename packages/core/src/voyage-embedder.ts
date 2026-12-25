/**
 * voyage-embedder.ts — semantic text embeddings from Voyage AI's embeddings API.
 *
 * Implements the memory layer's `MemoryEmbedder` port against
 *   POST <baseUrl>/embeddings   Authorization: Bearer <key>
 *   body { model, input: [...], input_type: "query" | "document", output_dimension? }
 *   resp { data: [{ index, embedding: number[] }, ...] }   matched to the input by `index`
 * Endpoint, auth, fields, model lengths and allowed `output_dimension` values (256, 512, 1024, 2048 for
 * the 4-series, voyage-3.5, voyage-3.5-lite, voyage-3-large and voyage-code-3) as Voyage documents them:
 * https://docs.voyageai.com/reference/embeddings-api and https://docs.voyageai.com/docs/embeddings
 *
 * Voyage's models are ASYMMETRIC: `input_type` makes the model prepend a retrieval prompt, so a stored
 * text is sent as `document` and a search as `query` (an omitted kind sends `query`). The cache is keyed
 * by kind. The shared fail-soft loop (`fail-soft-embedder.ts`) supplies batching, lexical fallback and
 * the length check.
 */

import type { MemoryEmbeddingKind } from "@omega/memory/machinery";
import { checkEmbeddingDimensions, createFailSoftEmbedder, embeddingHttpError, embeddingTimeout } from "./fail-soft-embedder.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

/** The model used when `model` is not set. */
export const VOYAGE_EMBEDDING_DEFAULT_MODEL = "voyage-3.5" as const;
/** The API root used when `baseUrl` is not set. */
export const VOYAGE_EMBEDDING_DEFAULT_BASE_URL = "https://api.voyageai.com/v1" as const;
/** The default `maxBatch`. Voyage takes up to 1,000 inputs, but also caps tokens per request per model. */
export const VOYAGE_EMBEDDING_DEFAULT_MAX_BATCH = 128 as const;

const KNOWN_DIMENSIONS: Readonly<Record<string, number>> = {
  "voyage-4-large": 1024,
  "voyage-4": 1024,
  "voyage-4-lite": 1024,
  "voyage-code-4": 1024,
  "voyage-3.5": 1024,
  "voyage-3.5-lite": 1024,
  "voyage-3-large": 1024,
  "voyage-code-3": 1024,
  "voyage-finance-2": 1024,
  "voyage-law-2": 1024,
  "voyage-multilingual-2": 1024
};

/** The default vector length of a Voyage embedding model this embedder knows, or `undefined`. */
export function voyageEmbeddingDimensions(model: string): number | undefined {
  return KNOWN_DIMENSIONS[model.trim()];
}

export interface VoyageEmbedderOptions {
  /** The Voyage API key (`VOYAGE_API_KEY`), sent as `Authorization: Bearer <key>`. */
  readonly apiKey: string;
  /** The embedding model, sent as `model` and part of the embedder's `id`. @default "voyage-3.5" */
  readonly model?: string;
  /** The API root that `/embeddings` is appended to. @default "https://api.voyageai.com/v1" */
  readonly baseUrl?: string;
  /**
   * The length of each vector. When absent, the known length of `model`; an unknown model needs it.
   * A length other than the model's default is sent as `output_dimension` (256, 512, 1024 or 2048 on
   * the models that support it) unless `sendDimensions` is `false`.
   */
  readonly dimensions?: number;
  /** Whether a `dimensions` that differs from the model's default is sent as `output_dimension`. @default true */
  readonly sendDimensions?: boolean;
  /** The most texts sent in one request. @default 128 */
  readonly maxBatch?: number;
  /** How long one request may take, in milliseconds; 0 or less sets no deadline. @default 30000 */
  readonly timeoutMs?: number;
  /** The `fetch` implementation to call Voyage with. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Called with the reason when a request fails and fallback vectors are used instead. */
  readonly onFallback?: (reason: string) => void;
}

interface VoyageResponse {
  readonly data?: ReadonlyArray<{ readonly index?: number; readonly embedding?: readonly number[] }>;
}

/**
 * Build a `MemoryEmbedder` backed by Voyage AI. Its `id` is `voyage-embedder:<model>@<length>`. Throws
 * only when built: for an empty `apiKey`, a bad `dimensions`, or an unknown model without `dimensions`.
 */
export function createVoyageEmbedder(options: VoyageEmbedderOptions): BatchMemoryEmbedder {
  const label = "voyage embed";
  const apiKey = (options.apiKey ?? "").trim();
  if (apiKey.length === 0) throw new Error("createVoyageEmbedder: apiKey must not be empty.");
  const model = (options.model ?? VOYAGE_EMBEDDING_DEFAULT_MODEL).trim();
  const known = voyageEmbeddingDimensions(model);
  if (options.dimensions === undefined && known === undefined) {
    throw new RangeError(`createVoyageEmbedder: the vector length of "${model}" is not known; set dimensions to the length it returns.`);
  }
  const dimensions = checkEmbeddingDimensions("createVoyageEmbedder", options.dimensions ?? known);
  const sendDimensions = options.dimensions !== undefined && options.dimensions !== known && options.sendDimensions !== false;
  const url = `${(options.baseUrl ?? VOYAGE_EMBEDDING_DEFAULT_BASE_URL).trim().replace(/\/+$/, "")}/embeddings`;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchImpl = options.fetch ?? fetch;

  async function request(texts: readonly string[], kind: MemoryEmbeddingKind | undefined, call?: EmbedCallOptions): Promise<number[][]> {
    const response = await sendEmbeddingRequest(fetchImpl, call, url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: wellFormedJson({
        model,
        input: texts,
        input_type: kind === "document" ? "document" : "query",
        ...(sendDimensions ? { output_dimension: dimensions } : {})
      }),
      ...embeddingTimeout(timeoutMs)
    });
    if (!response.ok) throw await embeddingHttpError(label, response);
    const data = ((await readModelJson(response)) as VoyageResponse).data;
    const entries = Array.isArray(data) ? data : [];
    if (entries.length !== texts.length) throw new Error(`${label}: expected ${texts.length} embeddings, got ${entries.length}`);
    const vectors = new Array<number[] | undefined>(texts.length);
    entries.forEach((entry, position) => {
      const index = typeof entry.index === "number" ? entry.index : position;
      if (!Array.isArray(entry.embedding) || index < 0 || index >= texts.length) {
        throw new Error(`${label}: embedding ${position} has no values or a bad index`);
      }
      vectors[index] = entry.embedding as number[];
    });
    return vectors.map((vector, index) => {
      if (vector === undefined) throw new Error(`${label}: no embedding for input ${index}`);
      return vector;
    });
  }

  return createFailSoftEmbedder({
    id: `voyage-embedder:${model}@${dimensions}`,
    dimensions,
    maxBatch: options.maxBatch ?? VOYAGE_EMBEDDING_DEFAULT_MAX_BATCH,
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
