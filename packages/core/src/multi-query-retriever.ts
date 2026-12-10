import { types } from "node:util";
import { canonicalJson } from "./canonical-json.js";
import { ownField } from "./own-fields.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import { traceInvoke, traceRetrievalStep } from "./retriever-tracing.js";

/** A retrieved text document. Metadata must contain only finite, acyclic JSON data. */
export type RetrieverDocument = {
  id?: string;
  pageContent: string;
  metadata: Record<string, unknown>;
};

/** Minimal structural retrieval interface; no provider or framework dependency required. */
export type Retriever = { invoke(query: string): Promise<RetrieverDocument[]> };

/** Configuration for a model-expanded, concurrent retriever. All configuration fields must be own data properties. */
export interface MultiQueryRetrieverOptions {
  /** Base retriever run once per generated query and for the original query when included. */
  retriever: Retriever;
  /** Model provider that writes the alternative queries. */
  provider: ModelProvider;
  /** Defaults to the provider's id, following AgentSpec.model routing conventions. */
  model?: string;
  /** Positive safe integer; maximum number of unique generated queries. Defaults to 3. */
  queryCount?: number;
  /** Retrieve the original query first (without counting it against queryCount). Defaults to true. */
  includeOriginal?: boolean;
  /** Override the single user-message prompt. Prompt failures reject, rather than falling back. */
  prompt?: (query: string, n: number) => string;
  /** Cancels the returned invocation even if a dependency ignores cancellation. */
  signal?: AbortSignal;
  /**
   * Reports provider failures or malformed provider responses before original-only fallback.
   * Without this callback, a generic console.warn is emitted without queries or error details.
   * Callback failures reject. Cancellation and retrieval failures never trigger fallback.
   */
  onError?: (error: unknown) => void | Promise<void>;
}

function invalid(label: string): never {
  throw new TypeError(`multi-query retriever: invalid ${label}`);
}

// Descriptors avoid evaluating accessors; checking ownership alone would not suffice.
function own(value: unknown, key: PropertyKey, label: string): unknown {
  if (value === null || typeof value !== "object" || types.isProxy(value)) invalid(label);
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalid(`${label} (accessor)`);
  return descriptor.value;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") invalid(label);
  return value;
}

function arrayItems(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || types.isProxy(value)) invalid(label);
  const length = own(value, "length", label) as number;
  const result: unknown[] = [];
  for (let i = 0; i < length; i++) {
    if (!Object.hasOwn(value, i)) invalid(`${label} (sparse array)`);
    result.push(own(value, i, label));
  }
  return result;
}

// Reject branded non-JSON objects rather than letting canonicalJson collapse them to {}.
// Inspect tags before Object#toString so even inherited Symbol.toStringTag getters never run.
function record(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(label);
  let prototype: object | null = value;
  while (prototype !== null) {
    if (types.isProxy(prototype) || Object.hasOwn(prototype, Symbol.toStringTag)) invalid(label);
    prototype = Object.getPrototypeOf(prototype) as object | null;
  }
  if (Object.prototype.toString.call(value) !== "[object Object]") invalid(label);
}

function jsonData(value: unknown, path = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || value === null || types.isProxy(value)) invalid("document metadata (non-JSON value)");
  if (path.has(value)) invalid("document metadata (cycle)");
  path.add(value);
  try {
    if (Array.isArray(value)) return arrayItems(value, "document metadata").map(item => jsonData(item, path));
    record(value, "document metadata (non-JSON object)");
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") invalid("document metadata (symbol key)");
      result[key] = jsonData(own(value, key, "document metadata"), path);
    }
    return result;
  } finally {
    path.delete(value);
  }
}

function documents(value: unknown): RetrieverDocument[] {
  return arrayItems(value, "retrieval result").map(item => {
    const pageContent = own(item, "pageContent", "document pageContent");
    if (typeof pageContent !== "string") invalid("document pageContent");
    const id = own(item, "id", "document id");
    if (id !== undefined && typeof id !== "string") invalid("document id");
    const metadata = own(item, "metadata", "document metadata");
    record(metadata, "document metadata");
    return {
      ...(id === undefined ? {} : { id }),
      pageContent,
      metadata: jsonData(metadata) as Record<string, unknown>
    };
  });
}

function responseText(response: unknown): string {
  const content = own(response, "content", "provider response content");
  if (typeof content === "string") return content;
  return arrayItems(content, "provider response content").map(part => {
    const type = own(part, "type", "provider content part type");
    if (type === "image" || type === "audio" || type === "video" || type === "file" || type === "event") return "";
    if (type !== "text") invalid("provider content part type");
    const value = own(part, "text", "provider content part text");
    if (typeof value !== "string") invalid("provider content part text");
    return value;
  }).join("");
}

function variants(content: string, count: number): string[] {
  const queries: string[] = [];
  const seen = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const query = line.trim().replace(/^(?:\d+[.)]|[-*•])(?:\s+|$)/, "").trim();
    if (!query || seen.has(query.toLowerCase())) continue;
    seen.add(query.toLowerCase());
    queries.push(query);
    if (queries.length === count) break;
  }
  return queries;
}

function isAbort(error: unknown): boolean {
  if (typeof error !== "object" || error === null || types.isProxy(error)) return false;
  try {
    const code = Object.getOwnPropertyDescriptor(error, "code");
    if (code !== undefined && Object.hasOwn(code, "value")
      && (code.value === "ABORT_ERR" || code.value === "ERR_ABORTED" || code.value === "UND_ERR_ABORTED")) return true;
    // DOMException.name is a platform accessor, unlike caller-owned data fields.
    if (error instanceof DOMException) {
      const getName = Object.getOwnPropertyDescriptor(DOMException.prototype, "name")?.get;
      return getName?.call(error) === "AbortError";
    }
    const descriptor = Object.getOwnPropertyDescriptor(error, "name");
    return descriptor !== undefined && Object.hasOwn(descriptor, "value") && descriptor.value === "AbortError";
  } catch {
    // Rejections can have hostile prototypes or imitate DOMException without its brand.
    return false;
  }
}

// The listener is installed before dispatch and removed on every settlement. Late rejections
// remain observed, but cancellation cannot stop a base retriever that offers no signal API.
async function cancellable<T>(work: () => T | PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (signal === undefined) return await work();
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      signal.throwIfAborted();
      Promise.resolve(work()).then(value => {
        if (signal.aborted) reject(signal.reason);
        else resolve(value);
      }, reject);
    });
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Expand one query with a single model call, then retrieve concurrently and return a stable union.
 * Original-first query order wins independently of completion order. Generated queries are capped
 * before combining with the original; comparisons are case-insensitive. Empty output generates
 * no variants. Provider failures (including malformed content) report and retrieve only the original,
 * even when includeOriginal is false. Invalid prompts, retrieval data, and aborts reject.
 *
 * Documents are detached JSON snapshots. Identity is id when present (including ""), otherwise
 * pageContent plus canonical metadata. Metadata accepts custom/null-prototype records, but rejects
 * accessors, sparse arrays, cycles, symbols and non-JSON values. Inherited data is never copied.
 */
export function createMultiQueryRetriever(options: MultiQueryRetrieverOptions): Retriever {
  const provider = own(options, "provider", "provider") as ModelProvider;
  const retriever = own(options, "retriever", "retriever") as Retriever;
  const generate = ownField(provider, "generate");
  const invoke = ownField(retriever, "invoke");
  if (typeof generate !== "function") invalid("provider.generate");
  if (typeof invoke !== "function") invalid("retriever.invoke");
  const providerId = text(ownField(provider, "id"), "provider.id");
  const modelOption = own(options, "model", "model");
  const model = modelOption === undefined ? providerId : text(modelOption, "model");
  const countOption = own(options, "queryCount", "queryCount");
  const queryCount = countOption === undefined ? 3 : countOption;
  if (typeof queryCount !== "number" || !Number.isSafeInteger(queryCount) || queryCount <= 0) invalid("queryCount (expected a positive safe integer)");
  const includeOption = own(options, "includeOriginal", "includeOriginal");
  const includeOriginal = includeOption === undefined ? true : includeOption;
  if (typeof includeOriginal !== "boolean") invalid("includeOriginal");
  const prompt = own(options, "prompt", "prompt") as MultiQueryRetrieverOptions["prompt"];
  const onError = own(options, "onError", "onError") as MultiQueryRetrieverOptions["onError"];
  if (prompt !== undefined && typeof prompt !== "function") invalid("prompt");
  if (onError !== undefined && typeof onError !== "function") invalid("onError");
  const signal = own(options, "signal", "signal") as AbortSignal | undefined;
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid("signal");

  return traceInvoke({
    async invoke(query: string): Promise<RetrieverDocument[]> {
      signal?.throwIfAborted();
      text(query, "query");
      const promptText = prompt === undefined
        ? `Generate ${queryCount} alternative search queries for the following query. Return only one query per line, without numbering.\n\n${query}`
        : text(prompt(query, queryCount), "prompt result");
      signal?.throwIfAborted();
      const request: ModelRequest = {
        agent: { id: "multi-query-retriever", name: "Multi-query retriever", instructions: "", model },
        messages: [{ role: "user", content: promptText }],
        tools: [],
        modalities: ["text"],
        ...(signal === undefined ? {} : { signal })
      };
      let queries: string[];
      try {
        queries = await traceRetrievalStep({ stage: "query_transform", retriever: "multi_query", query }, async () => {
          const response: ModelResponse = await cancellable(() => generate.call(provider, request), signal);
          signal?.throwIfAborted();
          const generated = variants(responseText(response), queryCount);
          return includeOriginal ? [query, ...generated.filter(item => item.toLowerCase() !== query.trim().toLowerCase())] : generated;
        }, (items) => items.length);
      } catch (error) {
        signal?.throwIfAborted();
        if (isAbort(error)) throw error;
        if (onError !== undefined) await cancellable(() => onError(error), signal);
        else console.warn("Multi-query generation failed; retrieving the original query only.");
        queries = [query];
      }
      signal?.throwIfAborted();
      // One aggregate listener is removed even when a sibling rejects while others hang.
      const batches = await cancellable(() => Promise.all(queries.map(async item => {
        signal?.throwIfAborted();
        return await invoke.call(retriever, item);
      })), signal);
      signal?.throwIfAborted();
      const result: RetrieverDocument[] = [];
      const seen = new Set<string>();
      for (const batch of batches) {
        for (const document of documents(batch)) {
          const id = own(document, "id", "document id");
          const key = id === undefined
            ? `content:${canonicalJson([document.pageContent, document.metadata])}`
            : `id:${id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          result.push(document);
        }
      }
      signal?.throwIfAborted();
      return result;
    }
  }, "multi_query");
}
