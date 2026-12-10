import { types } from "node:util";
import { canonicalJson } from "./canonical-json.js";
import { ownField } from "./own-fields.js";
import type { Retriever, RetrieverDocument } from "./bm25-retriever.js";
import type { ModelProvider, ModelRequest } from "./types.js";
import type { VectorStore } from "./vector-store.js";
import { traceRetrievalStep } from "./retriever-tracing.js";

/**
 * Default HyDE prompt. `{question}` is replaced with the user's question; the reply is used as one
 * hypothetical passage and searched for verbatim.
 */
export const HYDE_TEMPLATE =
  "Write a short passage, as it would appear in a reference document, that answers the question below. " +
  "Reply with the passage only.\n\nQuestion: {question}";

/**
 * Default step-back prompt. `{question}` is replaced with the user's question; the first nonempty
 * line of the reply is used as the more general question.
 */
export const STEP_BACK_TEMPLATE =
  "Rewrite the question below as one more general question about the underlying concept or principle, " +
  "so that background material can be found. Reply with the general question only.\n\nQuestion: {question}";

/**
 * Default rewrite prompt. `{question}` is replaced with the user's input; the first nonempty line of
 * the reply is used as the search query.
 */
export const REWRITE_TEMPLATE =
  "Rewrite the input below as one standalone search query: resolve pronouns and references, keep names, " +
  "codes and numbers, and drop greetings. Reply with the query only.\n\nInput: {question}";

/** Which query-transform retriever raised a {@link QueryTransformError}. */
export type QueryTransform = "hyde" | "step-back" | "rewrite";

/**
 * Why a query transform failed: the provider threw or returned malformed content (`model_failed`), or
 * every allowed model call returned no usable text (`empty_output`).
 */
export type QueryTransformErrorCode = "model_failed" | "empty_output";

/**
 * A model-side failure of a query-transform retriever. The message, code and fields never contain the
 * question, the prompt or the model's output, and the provider's error is not attached as `cause`.
 * Retriever and vector-store failures are not wrapped; they reject with their own error. Cancellation
 * rejects with the signal's reason.
 */
export class QueryTransformError extends Error {
  /** The failure class. */
  readonly code: QueryTransformErrorCode;
  /** The retriever that failed. */
  readonly transform: QueryTransform;
  /** Model calls made by the failed invocation, including the failing one. */
  readonly calls: number;

  /** Create a payload-free error; only the fixed code, transform and call count are recorded. */
  constructor(transform: QueryTransform, code: QueryTransformErrorCode, calls: number) {
    super(code === "model_failed"
      ? `${transform} retriever: the model call failed`
      : `${transform} retriever: the model returned no usable text in ${calls} call(s)`);
    this.name = "QueryTransformError";
    this.code = code;
    this.transform = transform;
    this.calls = calls;
  }
}

/** What one transformed retrieval did: the text the model generated, the documents, and the model calls made. */
export interface QueryTransformResult {
  /** The generated hypothetical passages, step-back question or rewritten query, in use order. */
  generated: string[];
  /** The merged, deduplicated documents, best first. */
  documents: RetrieverDocument[];
  /** Model calls made by this invocation. */
  modelCalls: number;
}

/** A retriever with the shared `invoke(query)` shape, plus `retrieve(query)` that also reports what was generated. */
export interface QueryTransformRetriever extends Retriever {
  /** Transform the query, retrieve, and return only the documents. */
  invoke(query: string): Promise<RetrieverDocument[]>;
  /** Transform the query, retrieve, and return the documents with the generated text. */
  retrieve(query: string): Promise<QueryTransformResult>;
}

/** Options every query-transform retriever shares. All fields must be own data properties. */
export interface QueryTransformModelOptions {
  /** Model provider that writes the transformed text. */
  provider: ModelProvider;
  /** Model id; defaults to the provider's id. */
  model?: string;
  /** Prompt template; must contain `{question}`, which is replaced by the query. Defaults to the transform's fixed template. */
  template?: string;
  /** Maximum model calls per invocation, a positive safe integer. Calls that return no usable text are retried until this cap. */
  maxCalls?: number;
  /** Cancels every invocation; no model call or search starts after it aborts. */
  signal?: AbortSignal;
}

/** Options for {@link createHydeRetriever}. */
export interface HydeRetrieverOptions extends QueryTransformModelOptions {
  /** Store searched with each hypothetical passage, so the store's own embedder embeds it. */
  vectorStore: VectorStore;
  /** Documents returned, a positive safe integer. Defaults to 4. */
  k?: number;
  /** Documents fetched per search, a positive safe integer. Defaults to k. */
  fetchK?: number;
  /** Distinct passages to generate, one model call each, an integer in 1..5. Defaults to 1. */
  hypotheses?: number;
  /** Also search with the original question (first). Defaults to false. */
  includeQuery?: boolean;
  /**
   * How ranked lists merge. `"rrf"` (default) sums `1 / (60 + rank)` over the searches that returned a
   * document; `"max"` keeps each document's highest cosine score. Ties keep first-seen order.
   */
  merge?: "rrf" | "max";
  /** Defaults to `hypotheses`; must be at least `hypotheses`. */
  maxCalls?: number;
}

/** Options for {@link createStepBackRetriever}. */
export interface StepBackRetrieverOptions extends QueryTransformModelOptions {
  /** Retriever run for the original question and for the step-back question. */
  retriever: Retriever;
  /** Maximum documents returned, a positive safe integer. Defaults to every merged document. */
  k?: number;
}

/** Options for {@link createRewriteRetriever}. */
export interface RewriteRetrieverOptions extends QueryTransformModelOptions {
  /** Retriever run once with the rewritten query. */
  retriever: Retriever;
}

const RRF_C = 60;

function invalid(transform: QueryTransform, label: string): never {
  throw new TypeError(`${transform} retriever: invalid ${label}`);
}

// Configuration is data: read own data properties only, never accessors or inherited fields.
function own(transform: QueryTransform, value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") invalid(transform, "options");
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalid(transform, `${key} (accessor)`);
  return descriptor.value;
}

function integer(transform: QueryTransform, value: unknown, label: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) invalid(transform, label);
  return value;
}

function method(transform: QueryTransform, target: unknown, key: string, label: string): (...args: unknown[]) => unknown {
  if (target === null || typeof target !== "object") invalid(transform, label);
  const fn = ownField(target, key);
  if (typeof fn !== "function") invalid(transform, `${label}.${key}`);
  return fn as (...args: unknown[]) => unknown;
}

// JSON data only, as multi-query-retriever.ts requires: canonicalJson would otherwise throw a raw error
// (BigInt, cycles) or collapse branded objects such as Date to {}, merging documents that differ.
function isJsonData(value: unknown, path: Set<object>): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || types.isProxy(value) || path.has(value)) return false;
  path.add(value);
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, index);
        if (descriptor === undefined || !Object.hasOwn(descriptor, "value") || !isJsonData(descriptor.value, path)) return false;
      }
      return true;
    }
    // Inspect tags before Object#toString so even inherited Symbol.toStringTag getters never run.
    for (let prototype: object | null = value; prototype !== null; prototype = Object.getPrototypeOf(prototype) as object | null) {
      if (types.isProxy(prototype) || Object.hasOwn(prototype, Symbol.toStringTag)) return false;
    }
    if (Object.prototype.toString.call(value) !== "[object Object]") return false;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!Object.hasOwn(descriptor, "value") || !isJsonData(descriptor.value, path)) return false;
    }
    return true;
  } finally {
    path.delete(value);
  }
}

// A document with a string id merges by id; one without merges by its content and JSON metadata.
function documentKey(transform: QueryTransform, document: RetrieverDocument): string {
  const id = ownField(document, "id");
  if (typeof id === "string") return `id:${id}`;
  const metadata = ownField(document, "metadata");
  if (metadata !== undefined && !isJsonData(metadata, new Set())) invalid(transform, "retrieval document metadata");
  return `content:${canonicalJson([ownField(document, "pageContent"), metadata])}`;
}

function documentList(transform: QueryTransform, value: unknown): RetrieverDocument[] {
  if (!Array.isArray(value)) invalid(transform, "retrieval result");
  return Array.from({ length: value.length }, (_, index) => {
    const item: unknown = Object.hasOwn(value, index) ? value[index] : undefined;
    if (item === null || typeof item !== "object" || typeof ownField(item, "pageContent") !== "string") invalid(transform, "retrieval document");
    return item as RetrieverDocument;
  });
}

// Reciprocal rank fusion with first-seen ties: rank, then list order, decides equal scores.
// A document repeated within one list counts once; ranks are positions after removing the repeats.
function fuse(transform: QueryTransform, lists: RetrieverDocument[][], k: number | undefined): RetrieverDocument[] {
  const merged = new Map<string, { document: RetrieverDocument; score: number; first: number }>();
  const unique = lists.map(list => {
    const seen = new Set<string>();
    return list.flatMap(document => {
      const key = documentKey(transform, document);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ document, key }];
    });
  });
  const longest = Math.max(0, ...unique.map(list => list.length));
  let order = 0;
  for (let rank = 0; rank < longest; rank += 1) {
    for (const list of unique) {
      const item = list[rank];
      if (item === undefined) continue;
      const { document, key } = item;
      const entry = merged.get(key);
      if (entry === undefined) merged.set(key, { document, score: 1 / (RRF_C + rank + 1), first: order++ });
      else entry.score += 1 / (RRF_C + rank + 1);
    }
  }
  const ranked = [...merged.values()].sort((a, b) => b.score - a.score || a.first - b.first).map(entry => entry.document);
  return k === undefined ? ranked : ranked.slice(0, k);
}

// The listener is removed on every settlement; aborting rejects even if the dependency ignores the signal.
async function cancellable<T>(work: () => T | PromiseLike<T>, signal: AbortSignal | undefined): Promise<T> {
  signal?.throwIfAborted();
  if (signal === undefined) return await work();
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      // Deferred so a synchronous throw rejects, but re-checked: an abort in between must stop the call.
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return work();
      }).then(value => {
        if (signal.aborted) reject(signal.reason);
        else resolve(value);
      }, reject);
    });
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

function responseText(response: unknown): string | undefined {
  if (response === null || typeof response !== "object") return undefined;
  const content = ownField(response, "content");
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  let text = "";
  for (let index = 0; index < content.length; index++) {
    if (!Object.hasOwn(content, index)) return undefined;
    const part: unknown = content[index];
    if (part === null || typeof part !== "object") return undefined;
    const type = ownField(part, "type");
    if (type !== "text") continue;
    const value = ownField(part, "text");
    if (typeof value !== "string") return undefined;
    text += value;
  }
  return text;
}

function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}

type Generator = (query: string, want: number, pick: (text: string) => string) => Promise<{ outputs: string[]; calls: number }>;

// Shared model plumbing: validates the provider options once and makes sequential, capped calls.
function generator(transform: QueryTransform, options: unknown, defaultTemplate: string, minCalls: number): { generate: Generator; signal: AbortSignal | undefined } {
  const provider = own(transform, options, "provider");
  const generate = method(transform, provider, "generate", "provider");
  const providerId = ownField(provider as object, "id");
  const modelOption = own(transform, options, "model");
  const model = modelOption === undefined ? providerId : modelOption;
  if (typeof model !== "string" || model.trim() === "") invalid(transform, "model");
  const templateOption = own(transform, options, "template");
  const template = templateOption === undefined ? defaultTemplate : templateOption;
  if (typeof template !== "string" || !template.includes("{question}")) invalid(transform, "template (must contain {question})");
  const maxCalls = integer(transform, own(transform, options, "maxCalls"), "maxCalls", minCalls);
  if (maxCalls < minCalls) invalid(transform, "maxCalls (below the calls the options need)");
  const signal = own(transform, options, "signal");
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid(transform, "signal");
  const agent = { id: `${transform}-retriever`, name: `${transform} retriever`, instructions: "", model };

  const untraced: { signal: AbortSignal | undefined; generate: Generator } = {
    signal,
    async generate(query, want, pick) {
      const content = template.split("{question}").join(query);
      const outputs: string[] = [];
      const seen = new Set<string>();
      let calls = 0;
      while (outputs.length < want && calls < maxCalls) {
        signal?.throwIfAborted();
        const request: ModelRequest = {
          agent,
          messages: [{ role: "user", content }],
          tools: [],
          modalities: ["text"],
          ...(signal === undefined ? {} : { signal })
        };
        calls += 1;
        let text: string | undefined;
        try {
          text = responseText(await cancellable(() => Reflect.apply(generate, provider, [request]), signal));
        } catch {
          signal?.throwIfAborted();
          throw new QueryTransformError(transform, "model_failed", calls);
        }
        if (text === undefined) throw new QueryTransformError(transform, "model_failed", calls);
        const output = pick(text);
        if (output === "" || seen.has(output.toLowerCase())) continue;
        seen.add(output.toLowerCase());
        outputs.push(output);
      }
      signal?.throwIfAborted();
      if (outputs.length === 0) throw new QueryTransformError(transform, "empty_output", calls);
      return { outputs, calls };
    }
  };
  return {
    signal,
    generate: (query, want, pick) => traceRetrievalStep({ stage: "query_transform", retriever: transform.replaceAll("-", "_"), query },
      () => untraced.generate(query, want, pick), (generated) => generated.outputs.length)
  };
}

function checkQuery(transform: QueryTransform, query: unknown): asserts query is string {
  if (typeof query !== "string" || query.trim() === "") invalid(transform, "query");
}

/**
 * Hypothetical document embeddings (HyDE): ask the model for a passage that would answer the question,
 * then search the vector store with that passage instead of (or as well as) the question. A passage
 * reads like the documents, so it often lands nearer the answer than a short question does.
 *
 * Each invocation makes one model call per hypothesis, sequentially, retrying empty or duplicate
 * passages while `maxCalls` allows. If fewer distinct passages than `hypotheses` arrive, the ones that
 * did are used; none rejects with `empty_output`. Searches use `similaritySearch` (`similaritySearchWithScore`
 * for `merge: "max"`) with `fetchK`, run concurrently, and merge by document id (or content plus
 * metadata when there is no id). The top `k` are returned.
 */
export function createHydeRetriever(options: HydeRetrieverOptions): QueryTransformRetriever {
  const transform = "hyde";
  const store = own(transform, options, "vectorStore");
  const k = integer(transform, own(transform, options, "k"), "k", 4);
  const fetchK = integer(transform, own(transform, options, "fetchK"), "fetchK", k);
  const hypotheses = integer(transform, own(transform, options, "hypotheses"), "hypotheses (expected 1..5)", 1, 5);
  const includeOption = own(transform, options, "includeQuery");
  if (includeOption !== undefined && typeof includeOption !== "boolean") invalid(transform, "includeQuery");
  const includeQuery = includeOption === true;
  const mergeOption = own(transform, options, "merge");
  const merge = mergeOption === undefined ? "rrf" : mergeOption;
  if (merge !== "rrf" && merge !== "max") invalid(transform, "merge");
  const search = method(transform, store, merge === "max" ? "similaritySearchWithScore" : "similaritySearch", "vectorStore");
  const { generate, signal } = generator(transform, options, HYDE_TEMPLATE, hypotheses);

  async function retrieveUntraced(query: string): Promise<QueryTransformResult> {
    checkQuery(transform, query);
    const { outputs, calls } = await generate(query, hypotheses, text => text.trim());
    // A passage that echoes the question is not searched a second time (it would double its weight in fusion).
    const echo = query.trim().toLowerCase();
    const searches = includeQuery ? [query, ...outputs.filter(text => text.toLowerCase() !== echo)] : outputs;
    const lists = await cancellable(() => Promise.all(searches.map(async text => {
      signal?.throwIfAborted();
      return await Reflect.apply(search, store, [text, fetchK]) as unknown;
    })), signal);
    let documents: RetrieverDocument[];
    if (merge === "rrf") {
      documents = fuse(transform, lists.map(list => documentList(transform, list)), k);
    } else {
      const best = new Map<string, { document: RetrieverDocument; score: number; first: number }>();
      let order = 0;
      for (const list of lists) {
        if (!Array.isArray(list)) invalid(transform, "retrieval result");
        for (const pair of list as unknown[]) {
          if (!Array.isArray(pair) || !Object.hasOwn(pair, 0) || !Object.hasOwn(pair, 1) || typeof pair[1] !== "number" || !Number.isFinite(pair[1])) {
            invalid(transform, "scored retrieval result");
          }
          const [document] = documentList(transform, [pair[0]]);
          const key = documentKey(transform, document!);
          const entry = best.get(key);
          if (entry === undefined) best.set(key, { document: document!, score: pair[1], first: order++ });
          else if (pair[1] > entry.score) entry.score = pair[1];
        }
      }
      documents = [...best.values()].sort((a, b) => b.score - a.score || a.first - b.first).slice(0, k).map(entry => entry.document);
    }
    signal?.throwIfAborted();
    return { generated: outputs, documents, modelCalls: calls };
  }
  const retrieve = (query: string): Promise<QueryTransformResult> => traceRetrievalStep({ stage: "retrieve", retriever: "hyde", query, k },
    () => retrieveUntraced(query), (found) => found.documents.length);
  return { retrieve, invoke: async query => (await retrieve(query)).documents };
}

/**
 * Step-back prompting: ask the model for one more general question, retrieve for the original and the
 * step-back question concurrently, and merge the two lists by reciprocal rank fusion. A document both
 * return adds both ranks' scores; on equal scores the original question's results come first. A step-back
 * question equal to the original (ignoring case) retrieves once.
 */
export function createStepBackRetriever(options: StepBackRetrieverOptions): QueryTransformRetriever {
  const transform = "step-back";
  const retriever = own(transform, options, "retriever");
  const invoke = method(transform, retriever, "invoke", "retriever");
  const kOption = own(transform, options, "k");
  const k = kOption === undefined ? undefined : integer(transform, kOption, "k", 1);
  const { generate, signal } = generator(transform, options, STEP_BACK_TEMPLATE, 1);

  async function retrieveUntraced(query: string): Promise<QueryTransformResult> {
    checkQuery(transform, query);
    const { outputs, calls } = await generate(query, 1, firstLine);
    const stepBack = outputs[0]!;
    const queries = stepBack.toLowerCase() === query.trim().toLowerCase() ? [query] : [query, stepBack];
    const lists = await cancellable(() => Promise.all(queries.map(async text => {
      signal?.throwIfAborted();
      return documentList(transform, await Reflect.apply(invoke, retriever, [text]));
    })), signal);
    signal?.throwIfAborted();
    return { generated: outputs, documents: fuse(transform, lists, k), modelCalls: calls };
  }
  const retrieve = (query: string): Promise<QueryTransformResult> => traceRetrievalStep({ stage: "retrieve", retriever: "step_back", query, ...(k === undefined ? {} : { k }) },
    () => retrieveUntraced(query), (found) => found.documents.length);
  return { retrieve, invoke: async query => (await retrieve(query)).documents };
}

/**
 * Query rewriting: one model call turns the input (for example a follow-up such as "and for
 * Germany?") into a standalone search query, then the retriever runs once with it. `retrieve`
 * reports the rewritten query in `generated[0]`; documents are returned in the retriever's order.
 */
export function createRewriteRetriever(options: RewriteRetrieverOptions): QueryTransformRetriever {
  const transform = "rewrite";
  const retriever = own(transform, options, "retriever");
  const invoke = method(transform, retriever, "invoke", "retriever");
  const { generate, signal } = generator(transform, options, REWRITE_TEMPLATE, 1);

  async function retrieveUntraced(query: string): Promise<QueryTransformResult> {
    checkQuery(transform, query);
    const { outputs, calls } = await generate(query, 1, firstLine);
    const documents = await cancellable(async () => documentList(transform, await Reflect.apply(invoke, retriever, [outputs[0]!])), signal);
    signal?.throwIfAborted();
    return { generated: outputs, documents, modelCalls: calls };
  }
  const retrieve = (query: string): Promise<QueryTransformResult> => traceRetrievalStep({ stage: "retrieve", retriever: "rewrite", query },
    () => retrieveUntraced(query), (found) => found.documents.length);
  return { retrieve, invoke: async query => (await retrieve(query)).documents };
}
