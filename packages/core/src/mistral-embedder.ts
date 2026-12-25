/**
 * mistral-embedder.ts — text embeddings from Mistral AI's embeddings API.
 *
 * Implements the memory layer's `MemoryEmbedder` port against
 *   POST <baseUrl>/embeddings   Authorization: Bearer <key>
 *   body { model, input: [...], output_dtype: "float", output_dimension? }
 *   resp { data: [{ index, embedding: number[] }, ...] }   matched to the input by `index`
 * Endpoint, auth, fields and model lengths as Mistral documents them: https://docs.mistral.ai/api/endpoint/embeddings
 * and https://docs.mistral.ai/capabilities/embeddings/overview/. `mistral-embed` returns 1,024 values;
 * `codestral-embed` returns 1,536 by default and accepts `output_dimension` up to 3,072.
 *
 * Mistral's embeddings are SYMMETRIC: one vector per text whichever side asks, so the kind is ignored and the
 * cache is keyed by text. `output_dtype` is `"float"` on every request; another dtype would not be a `number[]`, so
 * there is no option for it. The shared fail-soft loop (`fail-soft-embedder.ts`) supplies batching, lexical fallback
 * and the length check.
 *
 * Errors are payload-free: an HTTP status at most, with no URL, body, text or key. Endpoint, fields, lengths and the
 * batch cap follow the pages above but have not been re-checked against them or a live call.
 */

import { createFailSoftEmbedder, embeddingTimeout } from "./fail-soft-embedder.js";
import { ownField } from "./own-fields.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

/** The model used when `model` is not set. */
export const MISTRAL_EMBEDDING_DEFAULT_MODEL = "mistral-embed" as const;
/** The API root used when `baseUrl` is not set. */
export const MISTRAL_EMBEDDING_DEFAULT_BASE_URL = "https://api.mistral.ai/v1" as const;
/** The default `maxBatch`. Mistral accepts up to 512 inputs in one request, but also caps tokens per request. */
export const MISTRAL_EMBEDDING_DEFAULT_MAX_BATCH = 64 as const;
const MISTRAL_MAX_BATCH_CAP = 512;
const CODESTRAL_MAX_DIMENSIONS = 3072;

interface ModelInfo { readonly dimensions: number; readonly flexible: boolean }
const KNOWN: Readonly<Record<string, ModelInfo>> = {
  "mistral-embed": { dimensions: 1024, flexible: false },
  "codestral-embed": { dimensions: 1536, flexible: true },
  "codestral-embed-2505": { dimensions: 1536, flexible: true }
};

/** The default vector length of a Mistral embedding model this embedder knows, or `undefined`. */
export function mistralEmbeddingDimensions(model: string): number | undefined {
  const name = model.trim();
  return Object.hasOwn(KNOWN, name) ? KNOWN[name]!.dimensions : undefined;
}

/** Settings for the Mistral AI embeddings endpoint. */
export interface MistralEmbedderOptions {
  /** The Mistral API key (`MISTRAL_API_KEY`), sent only as `Authorization: Bearer <key>` and not kept on the returned object. */
  readonly apiKey: string;
  /** The embedding model, sent as `model` and part of the embedder's `id`. @default "mistral-embed" */
  readonly model?: string;
  /** The API root that `/embeddings` is appended to: https, or http for a loopback host. @default "https://api.mistral.ai/v1" */
  readonly baseUrl?: string;
  /**
   * The length of each vector. When absent, the known length of `model`; an unknown model needs it. On
   * `codestral-embed` a length other than 1,536, up to 3,072, is sent as `output_dimension` unless `sendDimensions`
   * is `false`. `mistral-embed` has one length (1,024) and refuses another.
   */
  readonly dimensions?: number;
  /** Whether a `dimensions` that differs from the model's default is sent as `output_dimension`. @default true */
  readonly sendDimensions?: boolean;
  /** The most texts sent in one request, 1 to 512. @default 64 */
  readonly maxBatch?: number;
  /** How long one request may take, in milliseconds; 0 or less sets no deadline. @default 30000 */
  readonly timeoutMs?: number;
  /** The `fetch` implementation to call Mistral with. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Called with a payload-free reason when a request fails and fallback vectors are used instead. */
  readonly onFallback?: (reason: string) => void;
}

// Own-property reads only: inherited configuration, including an Object.create base, is not trusted.
function field(value: unknown, key: string): unknown {
  return value != null && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function endpoint(requested: unknown): string {
  const base = requested === undefined ? MISTRAL_EMBEDDING_DEFAULT_BASE_URL : requested;
  if (typeof base !== "string") throw new TypeError("createMistralEmbedder: baseUrl must be a string.");
  const text = base.trim();
  if (text.length === 0 || text.length > 2048) throw new RangeError("createMistralEmbedder: baseUrl must be 1 to 2048 characters.");
  if (text.includes("?") || text.includes("#")) throw new TypeError("createMistralEmbedder: baseUrl must not contain a query or fragment.");
  let url: URL;
  try { url = new URL(text); } catch { throw new TypeError("createMistralEmbedder: baseUrl must be an absolute URL."); }
  if (url.search || url.hash) throw new TypeError("createMistralEmbedder: baseUrl must not contain a query or fragment.");
  if (url.username || url.password) throw new TypeError("createMistralEmbedder: baseUrl must not contain credentials.");
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopback) throw new TypeError("createMistralEmbedder: baseUrl must use https (http is allowed only for loopback).");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}/embeddings`;
}

function failure(what: string, status?: number): Error {
  return new Error(typeof status === "number" ? `mistral embed failed: ${what} (HTTP ${status})` : `mistral embed failed: ${what}`);
}

/**
 * Build a `MemoryEmbedder` backed by Mistral AI. Its `id` is `mistral-embedder:<model>@<length>`. Throws only when
 * built: for an empty `apiKey`, an unsafe `baseUrl`, a bad `dimensions`, `maxBatch`, `timeoutMs` or boolean, a length
 * `mistral-embed` cannot return, or an unknown model without `dimensions`.
 */
export function createMistralEmbedder(options: MistralEmbedderOptions): BatchMemoryEmbedder {
  if (options === null || typeof options !== "object") throw new TypeError("createMistralEmbedder: options must be an object.");
  const label = "mistral embed";
  const rawKey = field(options, "apiKey");
  if (typeof rawKey !== "string" || rawKey.trim().length === 0) throw new TypeError("createMistralEmbedder: apiKey must be a non-empty string.");
  const apiKey = rawKey.trim();
  const rawModel = field(options, "model") ?? MISTRAL_EMBEDDING_DEFAULT_MODEL;
  if (typeof rawModel !== "string" || rawModel.trim().length === 0 || rawModel.length > 256) throw new TypeError("createMistralEmbedder: model must be a non-empty string of at most 256 characters.");
  const model = rawModel.trim();
  const info = Object.hasOwn(KNOWN, model) ? KNOWN[model] : undefined;
  const requested = field(options, "dimensions");
  if (requested !== undefined && (typeof requested !== "number" || !Number.isSafeInteger(requested) || requested <= 0)) {
    throw new RangeError("createMistralEmbedder: dimensions must be a positive integer.");
  }
  if (requested === undefined && info === undefined) {
    throw new RangeError("createMistralEmbedder: the vector length of this model is not known; set dimensions to the length it returns.");
  }
  const dimensions = (requested as number | undefined) ?? info!.dimensions;
  if (info !== undefined && dimensions !== info.dimensions) {
    if (!info.flexible) throw new RangeError("createMistralEmbedder: this model has one vector length; output_dimension is not available.");
    if (dimensions > CODESTRAL_MAX_DIMENSIONS) throw new RangeError(`createMistralEmbedder: dimensions must be at most ${CODESTRAL_MAX_DIMENSIONS} for this model.`);
  }
  const sendFlag = field(options, "sendDimensions");
  if (sendFlag !== undefined && typeof sendFlag !== "boolean") throw new TypeError("createMistralEmbedder: sendDimensions must be true or false.");
  const sendDimensions = info?.flexible === true && dimensions !== info.dimensions && sendFlag !== false;
  const maxBatch = field(options, "maxBatch") ?? MISTRAL_EMBEDDING_DEFAULT_MAX_BATCH;
  if (typeof maxBatch !== "number" || !Number.isInteger(maxBatch) || maxBatch < 1 || maxBatch > MISTRAL_MAX_BATCH_CAP) {
    throw new RangeError(`createMistralEmbedder: maxBatch must be an integer from 1 to ${MISTRAL_MAX_BATCH_CAP}.`);
  }
  const timeoutValue = field(options, "timeoutMs") ?? 30_000;
  if (typeof timeoutValue !== "number" || !Number.isFinite(timeoutValue)) throw new RangeError("createMistralEmbedder: timeoutMs must be a finite number.");
  const timeoutMs: number = timeoutValue;
  const url = endpoint(field(options, "baseUrl"));
  const customFetch = field(options, "fetch");
  if (customFetch !== undefined && typeof customFetch !== "function") throw new TypeError("createMistralEmbedder: fetch must be a function.");
  const fetchImpl = (customFetch as typeof fetch | undefined) ?? globalThis.fetch;
  const onFallback = field(options, "onFallback");
  if (onFallback !== undefined && typeof onFallback !== "function") throw new TypeError("createMistralEmbedder: onFallback must be a function.");

  async function request(texts: readonly string[], _kind: unknown, call?: EmbedCallOptions): Promise<number[][]> {
    let response: Response;
    try {
      response = await sendEmbeddingRequest(fetchImpl, call, url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: wellFormedJson({
          model,
          input: texts,
          output_dtype: "float",
          ...(sendDimensions ? { output_dimension: dimensions } : {})
        }),
        ...embeddingTimeout(timeoutMs)
      });
    } catch (error) {
      if (isEmbeddingSendRefusal(error)) throw error;
      throw failure("request failed");
    }
    if (!response.ok) {
      // Release the connection without reading error text, which may echo the texts or the key.
      void response.body?.cancel().catch(() => {});
      throw failure("unsuccessful response", response.status);
    }
    let data: unknown;
    try { data = ((await response.json()) as { data?: unknown }).data; } catch { throw failure("unreadable response"); }
    const entries = Array.isArray(data) ? data as Array<{ index?: unknown; embedding?: unknown }> : [];
    if (entries.length !== texts.length) throw failure(`expected ${texts.length} embeddings, got ${entries.length}`);
    const vectors = new Array<number[] | undefined>(texts.length);
    entries.forEach((entry, position) => {
      const index = typeof entry?.index === "number" ? entry.index : position;
      if (!Array.isArray(entry?.embedding) || !Number.isInteger(index) || index < 0 || index >= texts.length || vectors[index] !== undefined) {
        throw failure(`embedding ${position} has no values or a bad index`);
      }
      vectors[index] = entry.embedding as number[];
    });
    return vectors.map((vector, index) => {
      if (vector === undefined) throw failure(`no embedding for input ${index}`);
      return vector;
    });
  }

  return createFailSoftEmbedder({
    id: `mistral-embedder:${model}@${dimensions}`,
    dimensions,
    maxBatch,
    asymmetric: false,
    label,
    request,
    onFallback: onFallback as ((reason: string) => void) | undefined
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isEmbeddingSendRefusal, sendEmbeddingRequest, type EmbedCallOptions } from "./embedder-pre-send-gate.js";
import { wellFormedJson } from "./well-formed-json.js";
