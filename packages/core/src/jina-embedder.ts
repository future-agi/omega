/**
 * jina-embedder.ts — task-typed text embeddings from Jina AI's embeddings API.
 *
 * Implements the memory layer's `MemoryEmbedder` port against
 *   POST <baseUrl>/embeddings   Authorization: Bearer <key>
 *   body { model, input: [...], task?, embedding_type: "float", dimensions? }
 *   resp { data: [{ index, embedding: number[] }, ...] }   matched to the input by `index`
 * Endpoint, auth, fields and the task list as Jina documents them: https://jina.ai/embeddings/ and
 * https://api.jina.ai/redoc. `jina-embeddings-v3` and `-v4` take a `task`; `jina-embeddings-v2-*` do not.
 *
 * The retrieval models are ASYMMETRIC: a stored text is sent with task `retrieval.passage` and a search with
 * `retrieval.query` (an omitted kind sends `retrieval.query`), so the cache is keyed by kind. `queryTask` and
 * `documentTask` override that mapping. A model without a task (v2) is symmetric. The shared fail-soft loop
 * (`fail-soft-embedder.ts`) supplies batching, lexical fallback and the length check.
 *
 * Errors are payload-free: an HTTP status at most, with no URL, body, text or key. Every request asks for
 * `embedding_type: "float"` so every answer is a `number[]`; there is no option for another type. Late chunking is
 * not offered: it makes a vector depend on the texts batched with it, which a cache keyed by text cannot honour.
 * Endpoint, fields, tasks, lengths and the batch cap follow the pages above but have not been re-checked against
 * them or a live call.
 */

import type { MemoryEmbeddingKind } from "@omega/memory/machinery";
import { createFailSoftEmbedder, embeddingTimeout } from "./fail-soft-embedder.js";
import { ownField } from "./own-fields.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

/** The model used when `model` is not set. */
export const JINA_EMBEDDING_DEFAULT_MODEL = "jina-embeddings-v3" as const;
/** The API root used when `baseUrl` is not set. */
export const JINA_EMBEDDING_DEFAULT_BASE_URL = "https://api.jina.ai/v1" as const;
/** The default `maxBatch`. Jina accepts up to 2,048 inputs in one request, but also caps tokens per request. */
export const JINA_EMBEDDING_DEFAULT_MAX_BATCH = 128 as const;
const JINA_MAX_BATCH_CAP = 2048;

/** The `task` values Jina's embedding models take. */
export type JinaEmbeddingTask =
  | "retrieval.query" | "retrieval.passage" | "separation" | "classification" | "text-matching" | "code.query" | "code.passage";

const V3_TASKS: readonly JinaEmbeddingTask[] = ["retrieval.query", "retrieval.passage", "separation", "classification", "text-matching"];
const V4_TASKS: readonly JinaEmbeddingTask[] = ["retrieval.query", "retrieval.passage", "text-matching", "code.query", "code.passage"];
const ALL_TASKS: readonly JinaEmbeddingTask[] = [...V3_TASKS, "code.query", "code.passage"];

interface ModelInfo { readonly dimensions: number; readonly tasks: readonly JinaEmbeddingTask[] }
const KNOWN: Readonly<Record<string, ModelInfo>> = {
  "jina-embeddings-v3": { dimensions: 1024, tasks: V3_TASKS },
  "jina-embeddings-v4": { dimensions: 2048, tasks: V4_TASKS },
  "jina-embeddings-v2-base-en": { dimensions: 768, tasks: [] }
};

/** The default vector length of a Jina embedding model this embedder knows, or `undefined`. */
export function jinaEmbeddingDimensions(model: string): number | undefined {
  const name = model.trim();
  return Object.hasOwn(KNOWN, name) ? KNOWN[name]!.dimensions : undefined;
}

/** Settings for the Jina AI embeddings endpoint. */
export interface JinaEmbedderOptions {
  /** The Jina API key (`JINA_API_KEY`), sent only as `Authorization: Bearer <key>` and not kept on the returned object. */
  readonly apiKey: string;
  /** The embedding model, sent as `model` and part of the embedder's `id`. @default "jina-embeddings-v3" */
  readonly model?: string;
  /** The API root that `/embeddings` is appended to: https, or http for a loopback host. @default "https://api.jina.ai/v1" */
  readonly baseUrl?: string;
  /**
   * The length of each vector. When absent, the known length of `model`; an unknown model needs it. A length shorter
   * than the model's default is sent as `dimensions` (v3 and v4 are Matryoshka models, so they can only shorten) unless
   * `sendDimensions` is `false`; a longer one is refused when built. `jina-embeddings-v2-*` has one length.
   */
  readonly dimensions?: number;
  /** Whether a `dimensions` that differs from the model's default is sent. @default true */
  readonly sendDimensions?: boolean;
  /** The `task` sent for a query. @default "retrieval.query" (none on a model without tasks) */
  readonly queryTask?: JinaEmbeddingTask;
  /** The `task` sent for a stored document. @default "retrieval.passage" (none on a model without tasks) */
  readonly documentTask?: JinaEmbeddingTask;
  /** The most texts sent in one request, 1 to 2,048. @default 128 */
  readonly maxBatch?: number;
  /** How long one request may take, in milliseconds; 0 or less sets no deadline. @default 30000 */
  readonly timeoutMs?: number;
  /** The `fetch` implementation to call Jina with. When absent, the global `fetch`. */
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
  const base = requested === undefined ? JINA_EMBEDDING_DEFAULT_BASE_URL : requested;
  if (typeof base !== "string") throw new TypeError("createJinaEmbedder: baseUrl must be a string.");
  const text = base.trim();
  if (text.length === 0 || text.length > 2048) throw new RangeError("createJinaEmbedder: baseUrl must be 1 to 2048 characters.");
  if (text.includes("?") || text.includes("#")) throw new TypeError("createJinaEmbedder: baseUrl must not contain a query or fragment.");
  let url: URL;
  try { url = new URL(text); } catch { throw new TypeError("createJinaEmbedder: baseUrl must be an absolute URL."); }
  if (url.search || url.hash) throw new TypeError("createJinaEmbedder: baseUrl must not contain a query or fragment.");
  if (url.username || url.password) throw new TypeError("createJinaEmbedder: baseUrl must not contain credentials.");
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopback) throw new TypeError("createJinaEmbedder: baseUrl must use https (http is allowed only for loopback).");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}/embeddings`;
}

function optionalBoolean(options: unknown, name: string): boolean | undefined {
  const value = field(options, name);
  if (value !== undefined && typeof value !== "boolean") throw new TypeError(`createJinaEmbedder: ${name} must be true or false.`);
  return value;
}

function taskOption(options: unknown, name: string, allowed: readonly JinaEmbeddingTask[], taskless: boolean): JinaEmbeddingTask | undefined {
  const value = field(options, name);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(ALL_TASKS as readonly string[]).includes(value)) throw new RangeError(`createJinaEmbedder: ${name} is not a Jina task.`);
  if (taskless || !(allowed as readonly string[]).includes(value)) throw new RangeError(`createJinaEmbedder: ${name} is not a task this model takes.`);
  return value as JinaEmbeddingTask;
}

function failure(what: string, status?: number): Error {
  return new Error(typeof status === "number" ? `jina embed failed: ${what} (HTTP ${status})` : `jina embed failed: ${what}`);
}

/**
 * Build a `MemoryEmbedder` backed by Jina AI. Its `id` is `jina-embedder:<model>@<length>`. Throws only when built:
 * for an empty `apiKey`, an unsafe `baseUrl`, a bad `dimensions`, `maxBatch`, `timeoutMs` or boolean, a task the model
 * does not take, or an unknown model without `dimensions`.
 */
export function createJinaEmbedder(options: JinaEmbedderOptions): BatchMemoryEmbedder {
  if (options === null || typeof options !== "object") throw new TypeError("createJinaEmbedder: options must be an object.");
  const label = "jina embed";
  const rawKey = field(options, "apiKey");
  if (typeof rawKey !== "string" || rawKey.trim().length === 0) throw new TypeError("createJinaEmbedder: apiKey must be a non-empty string.");
  const apiKey = rawKey.trim();
  const rawModel = field(options, "model") ?? JINA_EMBEDDING_DEFAULT_MODEL;
  if (typeof rawModel !== "string" || rawModel.trim().length === 0 || rawModel.length > 256) throw new TypeError("createJinaEmbedder: model must be a non-empty string of at most 256 characters.");
  const model = rawModel.trim();
  const info = Object.hasOwn(KNOWN, model) ? KNOWN[model] : undefined;
  const requested = field(options, "dimensions");
  if (requested !== undefined && (typeof requested !== "number" || !Number.isSafeInteger(requested) || requested <= 0)) {
    throw new RangeError("createJinaEmbedder: dimensions must be a positive integer.");
  }
  if (requested === undefined && info === undefined) {
    throw new RangeError("createJinaEmbedder: the vector length of this model is not known; set dimensions to the length it returns.");
  }
  const dimensions = (requested as number | undefined) ?? info!.dimensions;
  // Every jina-embeddings-v2-* model is taskless, listed in KNOWN or not.
  const taskless = info !== undefined ? info.tasks.length === 0 : model.startsWith("jina-embeddings-v2-");
  if (info !== undefined && taskless && requested !== undefined && requested !== info.dimensions) throw new RangeError("createJinaEmbedder: this model has one vector length.");
  if (info !== undefined && dimensions > info.dimensions) throw new RangeError(`createJinaEmbedder: dimensions must be at most ${info.dimensions} for this model.`);
  const sendFlag = optionalBoolean(options, "sendDimensions");
  const sendDimensions = !taskless && info !== undefined && dimensions !== info.dimensions && sendFlag !== false;
  const allowed = info?.tasks ?? ALL_TASKS;
  const queryTask = taskOption(options, "queryTask", allowed, taskless) ?? (taskless ? undefined : "retrieval.query");
  const documentTask = taskOption(options, "documentTask", allowed, taskless) ?? (taskless ? undefined : "retrieval.passage");
  const maxBatchValue = field(options, "maxBatch") ?? JINA_EMBEDDING_DEFAULT_MAX_BATCH;
  if (typeof maxBatchValue !== "number" || !Number.isInteger(maxBatchValue) || maxBatchValue < 1 || maxBatchValue > JINA_MAX_BATCH_CAP) {
    throw new RangeError(`createJinaEmbedder: maxBatch must be an integer from 1 to ${JINA_MAX_BATCH_CAP}.`);
  }
  const timeoutValue = field(options, "timeoutMs") ?? 30_000;
  if (typeof timeoutValue !== "number" || !Number.isFinite(timeoutValue)) throw new RangeError("createJinaEmbedder: timeoutMs must be a finite number.");
  const timeoutMs: number = timeoutValue;
  const url = endpoint(field(options, "baseUrl"));
  const customFetch = field(options, "fetch");
  if (customFetch !== undefined && typeof customFetch !== "function") throw new TypeError("createJinaEmbedder: fetch must be a function.");
  const fetchImpl = (customFetch as typeof fetch | undefined) ?? globalThis.fetch;
  const onFallback = field(options, "onFallback");
  if (onFallback !== undefined && typeof onFallback !== "function") throw new TypeError("createJinaEmbedder: onFallback must be a function.");

  async function request(texts: readonly string[], kind: MemoryEmbeddingKind | undefined, call?: EmbedCallOptions): Promise<number[][]> {
    const task = kind === "document" ? documentTask : queryTask;
    let response: Response;
    try {
      response = await sendEmbeddingRequest(fetchImpl, call, url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: wellFormedJson({
          model,
          input: texts,
          ...(task === undefined ? {} : { task }),
          embedding_type: "float",
          ...(sendDimensions ? { dimensions } : {})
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
    id: `jina-embedder:${model}@${dimensions}`,
    dimensions,
    maxBatch: maxBatchValue,
    asymmetric: !taskless,
    label,
    request,
    onFallback: onFallback as ((reason: string) => void) | undefined
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isEmbeddingSendRefusal, sendEmbeddingRequest, type EmbedCallOptions } from "./embedder-pre-send-gate.js";
import { wellFormedJson } from "./well-formed-json.js";
