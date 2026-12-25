/**
 * ollama-embedder.ts — text embeddings from an Ollama server's native embedding route.
 *
 * Implements the memory layer's `MemoryEmbedder` port against
 *   POST <baseUrl>/api/embed
 *   body { model, input: string[], truncate?, keep_alive?, dimensions?, options? }
 *   resp { model, embeddings: number[][], prompt_eval_count? }   in input order
 * Fields as Ollama documents them:
 * https://github.com/ollama/ollama/blob/main/docs/api.md#generate-embeddings
 * Ollama needs no key; an optional `apiKey` is sent only as `Authorization: Bearer <key>`, for ollama.com or a proxy.
 *
 * `nomic-embed-text` is ASYMMETRIC: it expects `search_document: ` / `search_query: ` prefixes, which this embedder
 * adds by kind. The cache is keyed by kind exactly when the two prefixes differ.
 *
 * Errors are payload-free: a failed call reports its label, status and code, not the response body, the texts,
 * the prefixes, the model output or the key. A thrown `fetch` error is replaced by the `network_error` code.
 */

import type { MemoryEmbeddingKind } from "@omega/memory/machinery";
import { checkEmbeddingDimensions, createFailSoftEmbedder, embeddingTimeout } from "./fail-soft-embedder.js";
import { OLLAMA_DEFAULT_BASE_URL } from "./ollama-chat.js";
import { ownField } from "./own-fields.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

/** The model used when `model` is not set. */
export const OLLAMA_EMBEDDING_DEFAULT_MODEL = "nomic-embed-text" as const;

const KNOWN_DIMENSIONS: ReadonlyMap<string, number> = new Map([
  ["nomic-embed-text", 768],
  ["mxbai-embed-large", 1024],
  ["all-minilm", 384],
  ["snowflake-arctic-embed", 1024],
  ["bge-m3", 1024]
]);

const LATEST_TAG = ":latest";
const MAX_PREFIX_LENGTH = 256;
const DEFAULT_DOCUMENT_PREFIX = "search_document: ";
const DEFAULT_QUERY_PREFIX = "search_query: ";

/** The default vector length of an Ollama embedding model this embedder knows (with or without `:latest`), or `undefined`. */
export function ollamaEmbeddingDimensions(model: string): number | undefined {
  const name = model.trim();
  const bare = name.endsWith(LATEST_TAG) ? name.slice(0, name.length - LATEST_TAG.length) : name;
  return KNOWN_DIMENSIONS.get(bare);
}

/** Why an Ollama embedding call failed. */
export type OllamaEmbedErrorCode = "http_error" | "network_error" | "bad_response" | "wrong_count" | "invalid_input";

/** A failed Ollama embedding call. Its message holds the code and status only. */
export class OllamaEmbedError extends Error {
  readonly code: OllamaEmbedErrorCode;
  readonly status: number | undefined;
  constructor(code: OllamaEmbedErrorCode, status?: number) {
    super(`ollama embed failed: ${status === undefined ? "" : `${status} `}${code}`);
    this.name = "OllamaEmbedError";
    this.code = code;
    this.status = status;
  }
}

/** Options for {@link createOllamaEmbedder}. */
export interface OllamaEmbedderOptions {
  /** The embedding model, sent as `model`. @default "nomic-embed-text" */
  readonly model?: string;
  /** The server root that `/api/embed` is appended to; http or https, no credentials, query or fragment. @default "http://localhost:11434" */
  readonly baseUrl?: string;
  /** An optional key, sent only as `Authorization: Bearer <key>` (for ollama.com or a proxy). */
  readonly apiKey?: string;
  /** The length of each vector. Required for a model that is not in the known table. */
  readonly dimensions?: number;
  /** Whether a `dimensions` below the model's known length is sent as `dimensions`. @default true */
  readonly sendDimensions?: boolean;
  /** Whether Ollama may cut an input that is too long. Sent only when `false`. @default true */
  readonly truncate?: boolean;
  /** How long the model stays loaded after the request, sent as `keep_alive` (`"10m"`, `3600`, `-1`). */
  readonly keepAlive?: string | number;
  /** The context length, sent as `options.num_ctx`. */
  readonly numCtx?: number;
  /** Put before each stored text (at most 256 characters). `"search_document: "` for nomic-embed-text, else none; `""` turns a default off. */
  readonly documentPrefix?: string;
  /** Put before each search text (at most 256 characters). `"search_query: "` for nomic-embed-text, else none; `""` turns a default off. */
  readonly queryPrefix?: string;
  /** The most texts sent in one request, 1 to 512. @default 64 */
  readonly maxBatch?: number;
  /** How long one request may take, in milliseconds; 0 or less sets no deadline. @default 60000 */
  readonly timeoutMs?: number;
  /** The `fetch` implementation to call Ollama with. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Called with the reason when a request fails and fallback vectors are used instead. */
  readonly onFallback?: (reason: string) => void;
}

function optionalString(options: OllamaEmbedderOptions, key: keyof OllamaEmbedderOptions): string | undefined {
  const value = ownField(options, key);
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new TypeError(`createOllamaEmbedder: ${key} must be a string.`);
  return value;
}

function optionalBoolean(options: OllamaEmbedderOptions, key: keyof OllamaEmbedderOptions): boolean | undefined {
  const value = ownField(options, key);
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new TypeError(`createOllamaEmbedder: ${key} must be true or false.`);
  return value;
}

function optionalInteger(options: OllamaEmbedderOptions, key: keyof OllamaEmbedderOptions, min: number, max: number): number | undefined {
  const value = ownField(options, key);
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`createOllamaEmbedder: ${key} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function prefixOption(options: OllamaEmbedderOptions, key: "documentPrefix" | "queryPrefix", fallback: string): string {
  const value = optionalString(options, key);
  if (value === undefined) return fallback;
  if (value.length > MAX_PREFIX_LENGTH) throw new RangeError(`createOllamaEmbedder: ${key} must be at most ${MAX_PREFIX_LENGTH} characters.`);
  return value;
}

/** The server root without trailing slashes; throws a `TypeError` naming `baseUrl` when it is not a plain http(s) root. */
function checkedBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TypeError("createOllamaEmbedder: baseUrl must be an http or https URL.");
  }
  // An empty query or fragment ("?" or "#" alone) parses as "", so the raw text is checked too.
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username !== "" || parsed.password !== "" || trimmed.includes("?") || trimmed.includes("#")) {
    throw new TypeError("createOllamaEmbedder: baseUrl must be an http or https URL without credentials, a query or a fragment.");
  }
  // Built from the parsed URL, so a backslash path ("http://h:11434\\") reads as the "/" it parses to.
  const text = `${parsed.origin}${parsed.pathname}`;
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 47) end -= 1;
  return text.slice(0, end);
}

/** The trimmed key; throws a `TypeError` naming only `apiKey` when it holds a character outside visible ASCII. */
function checkedApiKey(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const key = raw.trim();
  for (let index = 0; index < key.length; index += 1) {
    const code = key.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) throw new TypeError("createOllamaEmbedder: apiKey must hold visible ASCII characters only.");
  }
  return key;
}

function finiteTimeout(options: OllamaEmbedderOptions): number {
  const value = ownField(options, "timeoutMs");
  if (value === undefined) return 60_000;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new RangeError("createOllamaEmbedder: timeoutMs must be a finite number.");
  return value;
}

/**
 * Build a `MemoryEmbedder` backed by an Ollama server. Its `id` is `ollama-embedder:<model>@<length>`. Throws only when
 * built: for an unknown model without `dimensions`, or an option of the wrong type or range (the message names the
 * option, not its value). `nomic-embed-text` documents and queries get its `search_document: ` / `search_query: `
 * prefixes by default.
 */
export function createOllamaEmbedder(options: OllamaEmbedderOptions = {}): BatchMemoryEmbedder {
  const model = (optionalString(options, "model") ?? OLLAMA_EMBEDDING_DEFAULT_MODEL).trim();
  const known = ollamaEmbeddingDimensions(model);
  const given = ownField(options, "dimensions");
  if (given === undefined && known === undefined) {
    throw new RangeError("createOllamaEmbedder: the vector length of model is not known; set dimensions.");
  }
  const dimensions = checkEmbeddingDimensions("createOllamaEmbedder", given ?? known);
  const sendDimensionsOption = optionalBoolean(options, "sendDimensions");
  const sendDimensions = given !== undefined && known !== undefined && dimensions < known && sendDimensionsOption !== false;
  const baseUrl = checkedBaseUrl(optionalString(options, "baseUrl") ?? OLLAMA_DEFAULT_BASE_URL);
  const url = `${baseUrl}/api/embed`;
  const apiKey = checkedApiKey(optionalString(options, "apiKey"));
  const truncate = optionalBoolean(options, "truncate");
  const keepAliveRaw = ownField(options, "keepAlive");
  if (keepAliveRaw !== undefined && typeof keepAliveRaw !== "string" && !(typeof keepAliveRaw === "number" && Number.isFinite(keepAliveRaw))) {
    throw new TypeError("createOllamaEmbedder: keepAlive must be a string or a finite number.");
  }
  const numCtx = optionalInteger(options, "numCtx", 1, Number.MAX_SAFE_INTEGER);
  const nomic = known !== undefined && model.startsWith("nomic-embed-text");
  const documentPrefix = prefixOption(options, "documentPrefix", nomic ? DEFAULT_DOCUMENT_PREFIX : "");
  const queryPrefix = prefixOption(options, "queryPrefix", nomic ? DEFAULT_QUERY_PREFIX : "");
  const maxBatch = optionalInteger(options, "maxBatch", 1, 512) ?? 64;
  const timeoutMs = finiteTimeout(options);
  const fetchOption = ownField(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createOllamaEmbedder: fetch must be a function.");
  const fetchImpl: typeof fetch = fetchOption === undefined ? fetch : ((input, init) => fetchOption.call(options, input, init));
  const onFallback = ownField(options, "onFallback");
  if (onFallback !== undefined && typeof onFallback !== "function") throw new TypeError("createOllamaEmbedder: onFallback must be a function.");

  async function request(texts: readonly string[], kind: MemoryEmbeddingKind | undefined, call?: EmbedCallOptions): Promise<number[][] & { inputTokens?: number }> {
    const prefix = kind === "document" ? documentPrefix : queryPrefix;
    let response: Response;
    try {
      response = await sendEmbeddingRequest(fetchImpl, call, url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(apiKey !== undefined && apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: wellFormedJson({
          model,
          input: texts.map((text) => `${prefix}${text}`),
          ...(truncate === false ? { truncate: false } : {}),
          ...(keepAliveRaw !== undefined ? { keep_alive: keepAliveRaw } : {}),
          ...(sendDimensions ? { dimensions } : {}),
          ...(numCtx !== undefined ? { options: { num_ctx: numCtx } } : {})
        }),
        ...embeddingTimeout(timeoutMs)
      });
    } catch (error) {
      // A fetch error's message can quote the URL, headers or key; only the code leaves this function.
      if (isEmbeddingSendRefusal(error)) throw error;
      throw new OllamaEmbedError("network_error");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new OllamaEmbedError("http_error", response.status);
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new OllamaEmbedError("bad_response");
    }
    const embeddings = typeof json === "object" && json !== null ? ownField(json, "embeddings") : undefined;
    if (!Array.isArray(embeddings)) throw new OllamaEmbedError("bad_response");
    if (embeddings.length !== texts.length) throw new OllamaEmbedError("wrong_count");
    if (!embeddings.every((vector) => Array.isArray(vector) && vector.every((value) => typeof value === "number" && Number.isFinite(value)))) {
      throw new OllamaEmbedError("bad_response");
    }
    const ordered: number[][] & { inputTokens?: number } = embeddings as number[][];
    const tokens = ownField(json as object, "prompt_eval_count");
    if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0) {
      Object.defineProperty(ordered, "inputTokens", { value: tokens, enumerable: false });
    }
    return ordered;
  }

  return createFailSoftEmbedder({
    id: `ollama-embedder:${model}@${dimensions}`,
    dimensions,
    maxBatch,
    asymmetric: documentPrefix !== queryPrefix,
    label: "ollama embed",
    request,
    onFallback
  });
}

// Imported last (imports are hoisted), as in nomic-embedder.ts.
import { isEmbeddingSendRefusal, sendEmbeddingRequest, type EmbedCallOptions } from "./embedder-pre-send-gate.js";
import { wellFormedJson } from "./well-formed-json.js";
