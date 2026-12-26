/**
 * huggingface-embedder.ts — text embeddings from a Text Embeddings Inference (TEI) server or the Hugging Face
 * Inference API.
 *
 * Implements the memory layer's `MemoryEmbedder` port against
 *   TEI:           POST <baseUrl>/embed
 *                  body { inputs: [...], normalize, truncate, truncation_direction, prompt_name?, dimensions? }
 *   HF Inference:  POST <baseUrl>/<model>/pipeline/feature-extraction
 *                  body { inputs: [...], normalize, truncate, prompt_name? }
 *   both answer a bare `number[][]`, one vector per input, in input order.
 * Endpoint, fields and answer as the TEI OpenAPI documents them
 * (https://huggingface.github.io/text-embeddings-inference, `POST /embed`) and as the Hugging Face Inference
 * feature-extraction task documents them (https://huggingface.co/docs/inference-providers/tasks/feature-extraction,
 * served through https://router.huggingface.co/hf-inference/models/<model>/pipeline/feature-extraction).
 *
 * `prompt_name` selects one of the model's own prompts (for example `query` or `passage`), so a stored text and a
 * search can be embedded differently. When either prompt name is set the embedder is ASYMMETRIC and its cache is
 * keyed by kind; otherwise it is symmetric and the kind is ignored. The shared fail-soft loop
 * (`fail-soft-embedder.ts`) supplies batching, lexical fallback and the length check.
 *
 * Errors are payload-free: a provider, a code and an HTTP status, not a URL, body, input, model output or key.
 */

import type { MemoryEmbeddingKind } from "@omega/memory/machinery";
import { createFailSoftEmbedder } from "./fail-soft-embedder.js";
import { nativeRequestSignal } from "./native-provider-support.js";
import { ownField, setOwn } from "./own-fields.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

/** The model named in the embedder's `id` when `model` is not set. */
export const HUGGINGFACE_EMBEDDING_DEFAULT_MODEL = "BAAI/bge-small-en-v1.5" as const;
/** The Hugging Face Inference API root used when `baseUrl` is not set. */
export const HUGGINGFACE_INFERENCE_DEFAULT_BASE_URL = "https://router.huggingface.co/hf-inference/models" as const;
/** The default `maxBatch`: TEI's default `--max-client-batch-size`. */
export const HUGGINGFACE_EMBEDDING_DEFAULT_MAX_BATCH = 32 as const;

const KNOWN_DIMENSIONS: Readonly<Record<string, number>> = {
  "BAAI/bge-small-en-v1.5": 384,
  "BAAI/bge-base-en-v1.5": 768,
  "BAAI/bge-large-en-v1.5": 1024,
  "sentence-transformers/all-MiniLM-L6-v2": 384,
  "sentence-transformers/all-mpnet-base-v2": 768,
  "intfloat/multilingual-e5-large": 1024,
  "nomic-ai/nomic-embed-text-v1.5": 768
};

/** The default vector length of a Hugging Face embedding model this embedder knows, or `undefined`. */
export function huggingFaceEmbeddingDimensions(model: string): number | undefined {
  const name = model.trim();
  return Object.hasOwn(KNOWN_DIMENSIONS, name) ? KNOWN_DIMENSIONS[name] : undefined;
}

/** Which Hugging Face service an error came from. */
export type HuggingFaceEmbeddingProvider = "tei" | "hf-inference";

/**
 * Why a Hugging Face embedding step failed.
 * - `invalid_options`: the embedder could not be built (thrown when built).
 * - `invalid_response`: the answer was not one finite vector of the right length per input.
 * - `http_error`: the service answered with an unsuccessful status.
 * - `request_failed`: the request could not be completed (network, abort or timeout).
 */
export type HuggingFaceEmbeddingErrorCode = "invalid_options" | "invalid_response" | "http_error" | "request_failed";

/** A Hugging Face embedding failure; carries the service, a code and an HTTP status, and no URL, body, input, key or cause. */
export class HuggingFaceEmbeddingError extends Error {
  /** The service that was called or configured. */
  declare readonly provider: HuggingFaceEmbeddingProvider;
  /** The failure category. */
  declare readonly code: HuggingFaceEmbeddingErrorCode;
  /** The HTTP status for an unsuccessful response, when available. */
  readonly status?: number;
  /** Construct a payload-free failure; `option` names the rejected option for `invalid_options` (not its value). */
  constructor(provider: HuggingFaceEmbeddingProvider, code: HuggingFaceEmbeddingErrorCode, status?: number, option?: string) {
    const detail = typeof status === "number" ? `, HTTP ${status}` : typeof option === "string" ? `, option ${option}` : "";
    super(`${provider} embed failed (${code}${detail})`);
    this.name = "HuggingFaceEmbeddingError";
    setOwn(this, "provider", provider);
    setOwn(this, "code", code);
    if (typeof status === "number") setOwn(this, "status", status);
  }
}

interface CommonOptions {
  /** The model. For the Inference API it is part of the request path (`org/name`); for TEI it only labels the embedder's `id`. @default "BAAI/bge-small-en-v1.5" */
  readonly model?: string;
  /**
   * The length of each vector. When absent, the known length of `model`; an unknown model needs it. A known model
   * with a different length sends it as `dimensions` on TEI (for models that support it). The Inference API does not
   * take a length, so there a known model with a different length is refused when built.
   */
  readonly dimensions?: number;
  /** Whether the service L2-normalizes each vector. @default true */
  readonly normalize?: boolean;
  /** Whether a text longer than the model accepts is cut instead of refused. @default true */
  readonly truncate?: boolean;
  /** The `prompt_name` sent for a query. Setting this or `documentPromptName` makes the embedder asymmetric. */
  readonly queryPromptName?: string;
  /** The `prompt_name` sent for a stored document. Setting this or `queryPromptName` makes the embedder asymmetric. */
  readonly documentPromptName?: string;
  /** The most texts sent in one request, at most 512. @default 32 */
  readonly maxBatch?: number;
  /** How long one request may take, in milliseconds, at most 600000; 0 sets no deadline. @default 30000 */
  readonly timeoutMs?: number;
  /** Cancels outstanding and future requests from this embedder; they then fall back like any failed request. */
  readonly signal?: AbortSignal;
  /** The `fetch` implementation to call the service with. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Called with a payload-free reason when a request fails and fallback vectors are used instead. */
  readonly onFallback?: (reason: string) => void;
}

/** Settings for a self-hosted Text Embeddings Inference server (https://huggingface.github.io/text-embeddings-inference). */
export interface TeiEmbedderOptions extends CommonOptions {
  /** The server root that `/embed` is appended to. Required: there is no default host. https, or http for a loopback host. */
  readonly baseUrl: string;
  /** An optional key for a protected server (`--api-key`), sent only as `Authorization: Bearer <key>`. */
  readonly apiKey?: string;
  /** Which side of a cut text is dropped: `right` (default) keeps the start, `left` keeps the end. Sent as `Right` or `Left`. @default "right" */
  readonly truncationDirection?: "right" | "left";
}

/** Settings for the Hugging Face Inference API feature-extraction route. */
export interface HuggingFaceInferenceEmbedderOptions extends CommonOptions {
  /** The Hugging Face token (`HF_TOKEN`), sent only as `Authorization: Bearer <token>`. */
  readonly apiKey: string;
  /** The API root that `/<model>/pipeline/feature-extraction` is appended to. @default "https://router.huggingface.co/hf-inference/models" */
  readonly baseUrl?: string;
}

type Provider = HuggingFaceEmbeddingProvider;

// Own-property reads only: inherited configuration, including an Object.create base, is not trusted.
function field(value: unknown, key: string): unknown {
  return value != null && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function invalid(provider: Provider, option: string): never {
  throw new HuggingFaceEmbeddingError(provider, "invalid_options", undefined, option);
}

function flag(provider: Provider, options: unknown, name: string): boolean {
  const value = field(options, name);
  if (value === undefined) return true;
  if (typeof value !== "boolean") {
    throw new TypeError(`${provider === "tei" ? "createTeiEmbedder" : "createHuggingFaceInferenceEmbedder"}: ${name} must be true or false.`);
  }
  return value;
}

/** A key usable as a header value: at most 4096 characters, non-empty once trimmed, no control character. */
function usableKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 4096) return false;
  const key = value.trim();
  if (key.length === 0) return false;
  for (let i = 0; i < key.length; ++i) {
    const code = key.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function promptName(provider: Provider, options: unknown, name: string): string | undefined {
  const value = field(options, name);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 128) invalid(provider, name);
  return value;
}

function boundedInteger(provider: Provider, options: unknown, name: string, fallback: number, min: number, max: number): number {
  const value = field(options, name) ?? fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) invalid(provider, name);
  return value;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The service root, validated: https (or http on loopback), no query, fragment or credentials. */
function root(provider: Provider, requested: unknown, fallback: string | undefined): string {
  const base = requested === undefined ? fallback : requested;
  if (typeof base !== "string") return invalid(provider, "baseUrl");
  const text = base.trim();
  if (text.length === 0 || text.length > 2048 || text.includes("?") || text.includes("#")) return invalid(provider, "baseUrl");
  let url: URL;
  try { url = new URL(text); } catch { return invalid(provider, "baseUrl"); }
  if (url.search || url.hash || url.username || url.password) return invalid(provider, "baseUrl");
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopback) return invalid(provider, "baseUrl");
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function dotsOnly(segment: string): boolean {
  for (let i = 0; i < segment.length; ++i) if (segment[i] !== ".") return false;
  return segment.length > 0;
}

/** The model id as a request path: one or two non-empty segments, each percent-encoded; no dot segments. */
function modelPath(model: string): string | undefined {
  const segments = model.split("/");
  if (segments.length > 2) return undefined;
  const encoded: string[] = [];
  for (const segment of segments) {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { /* an undecodable segment is encoded as written */ }
    if (segment.length === 0 || dotsOnly(segment) || dotsOnly(decoded) || decoded.includes("/")) return undefined;
    encoded.push(encodeURIComponent(segment));
  }
  return encoded.join("/");
}

function build(provider: Provider, options: unknown, settings: (model: string) => { readonly url: string; readonly headers: Record<string, string>; readonly sendDimensions: boolean; readonly direction: string | undefined }): BatchMemoryEmbedder {
  if (options === null || typeof options !== "object") return invalid(provider, "options");
  const rawModel = field(options, "model") ?? HUGGINGFACE_EMBEDDING_DEFAULT_MODEL;
  if (typeof rawModel !== "string" || rawModel.trim().length === 0 || rawModel.length > 256) return invalid(provider, "model");
  const model = rawModel.trim();
  const known = huggingFaceEmbeddingDimensions(model);
  const requestedDimensions = field(options, "dimensions");
  if (requestedDimensions !== undefined && (typeof requestedDimensions !== "number" || !Number.isSafeInteger(requestedDimensions) || requestedDimensions <= 0)) return invalid(provider, "dimensions");
  const dimensions = (requestedDimensions as number | undefined) ?? known;
  if (dimensions === undefined) return invalid(provider, "dimensions");
  const normalize = flag(provider, options, "normalize"), truncate = flag(provider, options, "truncate");
  const queryPrompt = promptName(provider, options, "queryPromptName"), documentPrompt = promptName(provider, options, "documentPromptName");
  const maxBatch = boundedInteger(provider, options, "maxBatch", HUGGINGFACE_EMBEDDING_DEFAULT_MAX_BATCH, 1, 512);
  const timeoutMs = boundedInteger(provider, options, "timeoutMs", 30_000, 0, 600_000);
  const customFetch = field(options, "fetch");
  if (customFetch !== undefined && typeof customFetch !== "function") return invalid(provider, "fetch");
  const send = (customFetch as typeof fetch | undefined) ?? globalThis.fetch;
  const rawSignal = field(options, "signal");
  if (rawSignal !== undefined && !(rawSignal instanceof AbortSignal)) return invalid(provider, "signal");
  const signal: AbortSignal | undefined = rawSignal;
  const onFallback = field(options, "onFallback");
  if (onFallback !== undefined && typeof onFallback !== "function") return invalid(provider, "onFallback");
  const resolved = settings(model);
  // A route that cannot send the length gets the model's own; a different requested length would fail every reply.
  if (!resolved.sendDimensions && requestedDimensions !== undefined && known !== undefined && requestedDimensions !== known) return invalid(provider, "dimensions");
  const sendDimensions = resolved.sendDimensions && requestedDimensions !== undefined && known !== undefined && requestedDimensions !== known;
  const label = `${provider} embed`;

  async function request(texts: readonly string[], kind: MemoryEmbeddingKind | undefined, call?: EmbedCallOptions): Promise<number[][]> {
    if (signal?.aborted) throw new HuggingFaceEmbeddingError(provider, "request_failed");
    const prompt = kind === "document" ? documentPrompt : queryPrompt;
    const requestSignal = nativeRequestSignal(signal, timeoutMs);
    let response: Response;
    try {
      response = await sendEmbeddingRequest(send, call, resolved.url, {
        method: "POST",
        headers: { ...resolved.headers, "content-type": "application/json" },
        body: wellFormedJson({
          inputs: texts,
          normalize,
          truncate,
          ...(resolved.direction === undefined ? {} : { truncation_direction: resolved.direction }),
          ...(prompt === undefined ? {} : { prompt_name: prompt }),
          ...(sendDimensions ? { dimensions } : {})
        }),
        ...(requestSignal === undefined ? {} : { signal: requestSignal })
      });
    } catch (error) {
      if (isEmbeddingSendRefusal(error)) throw error;
      throw new HuggingFaceEmbeddingError(provider, "request_failed");
    }
    if (!response.ok) {
      // Release the connection without reading error text, which may echo the input or the key.
      void response.body?.cancel().catch(() => {});
      const status = response.status;
      throw new HuggingFaceEmbeddingError(provider, "http_error", Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined);
    }
    let data: unknown;
    try { data = await response.json(); } catch { throw new HuggingFaceEmbeddingError(provider, "invalid_response"); }
    if (!Array.isArray(data) || data.length !== texts.length) throw new HuggingFaceEmbeddingError(provider, "invalid_response");
    return data.map((vector: unknown) => {
      if (!Array.isArray(vector) || vector.length !== dimensions || !vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
        throw new HuggingFaceEmbeddingError(provider, "invalid_response");
      }
      return [...(vector as number[])];
    });
  }

  return createFailSoftEmbedder({
    id: `${provider === "tei" ? "tei" : "hf-inference"}-embedder:${model}@${dimensions}`,
    dimensions,
    maxBatch,
    asymmetric: queryPrompt !== undefined || documentPrompt !== undefined,
    label,
    request,
    onFallback: onFallback as ((reason: string) => void) | undefined
  });
}

/**
 * Build a `MemoryEmbedder` backed by a Text Embeddings Inference server. Its `id` is `tei-embedder:<model>@<length>`.
 * Throws a `HuggingFaceEmbeddingError` (`invalid_options`) only when built: for a missing or unsafe `baseUrl`, an
 * unknown model without `dimensions`, an `apiKey` with a control character, or another bad option. A `normalize` or
 * `truncate` that is not `true` or `false` throws a `TypeError`. A failed request later falls back to lexical vectors.
 */
export function createTeiEmbedder(options: TeiEmbedderOptions): BatchMemoryEmbedder {
  const provider: Provider = "tei";
  return build(provider, options, () => {
    const base = root(provider, field(options, "baseUrl"), undefined);
    const apiKey = field(options, "apiKey");
    if (apiKey !== undefined && !usableKey(apiKey)) invalid(provider, "apiKey");
    const direction = field(options, "truncationDirection") ?? "right";
    if (direction !== "right" && direction !== "left") invalid(provider, "truncationDirection");
    return {
      url: `${base}/embed`,
      headers: typeof apiKey === "string" ? { authorization: `Bearer ${apiKey.trim()}` } : {},
      sendDimensions: true,
      direction: direction === "left" ? "Left" : "Right"
    };
  });
}

/**
 * Build a `MemoryEmbedder` backed by the Hugging Face Inference API. Its `id` is `hf-inference-embedder:<model>@<length>`.
 * Throws a `HuggingFaceEmbeddingError` (`invalid_options`) only when built: for an empty `apiKey` or one with a control
 * character, a `model` that is not `name` or `org/name`, an unknown model without `dimensions`, a known model with a
 * different `dimensions`, or another bad option. A `normalize` or `truncate` that is not `true` or `false` throws a `TypeError`.
 */
export function createHuggingFaceInferenceEmbedder(options: HuggingFaceInferenceEmbedderOptions): BatchMemoryEmbedder {
  const provider: Provider = "hf-inference";
  return build(provider, options, (model) => {
    const apiKey = field(options, "apiKey");
    if (!usableKey(apiKey)) invalid(provider, "apiKey");
    const base = root(provider, field(options, "baseUrl"), HUGGINGFACE_INFERENCE_DEFAULT_BASE_URL);
    const path = modelPath(model);
    if (path === undefined) invalid(provider, "model");
    return {
      url: `${base}/${path}/pipeline/feature-extraction`,
      headers: { authorization: `Bearer ${apiKey.trim()}` },
      sendDimensions: false,
      direction: undefined
    };
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isEmbeddingSendRefusal, sendEmbeddingRequest, type EmbedCallOptions } from "./embedder-pre-send-gate.js";
import { wellFormedJson } from "./well-formed-json.js";
