import { createId } from "./id.js";
import { compileFilterPredicate, whereExpression, type FilterExpr } from "./metadata-filters.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";
import { traceRetrievalStep } from "./retriever-tracing.js";

/** A structured-cloneable text document and its application metadata; shared backing memory is unsupported. */
export interface Doc {
  /** Stable identifier; assigned on insertion when absent. */
  id?: string;
  /** Text that is embedded and returned. */
  pageContent: string;
  /** Application metadata, stored and returned as a detached copy. */
  metadata: Record<string, unknown>;
}

/**
 * A predicate on a detached document, own metadata fields matched with strict equality, or
 * `{ where }` with a {@link FilterExpr} (operators `eq ne gt gte lt lte in nin contains`, nestable
 * with and/or/not).
 *
 * The in-memory store, PgVectorStore and QdrantVectorStore evaluate a `where` expression; the
 * last two also push it down to the database and recheck every hit. A store that can only push
 * down equality (Redis, the memory-backend store) evaluates the expression as a predicate over the
 * pages it reads. A record whose only key is `where`, holding an object, is read as an expression.
 */
export type VectorStoreFilter = ((doc: Doc) => boolean) | Record<string, unknown> | { where: FilterExpr };

/** Options for maximal marginal relevance (MMR) retrieval. */
export interface MmrSearchOptions {
  /** Maximum number of results; a nonnegative safe integer. */
  k: number;
  /** Candidate pool size, independent of k. Defaults to 20; zero returns no results. */
  fetchK?: number;
  /** Relevance weight in [0, 1]. Defaults to 0.5; the first result is always most relevant. */
  lambda?: number;
  /** Restricts candidates before ranking. */
  filter?: VectorStoreFilter;
}

/** A vector-backed document collection with cosine and diversity-aware retrieval. */
export interface VectorStore {
  /** Embeds and stores documents (an existing id is replaced); resolves to their ids in input order. */
  addDocuments(docs: Doc[], options?: { ids?: string[] }): Promise<string[]>;
  /** Removes the documents with these ids; unknown ids are ignored. */
  delete(ids: string[]): Promise<void>;
  /** k defaults to four; zero returns no results. */
  similaritySearch(query: string, k?: number, filter?: VectorStoreFilter): Promise<Doc[]>;
  /** Scores are cosine similarities in [-1, 1], with zero for zero vectors. */
  similaritySearchWithScore(query: string, k?: number, filter?: VectorStoreFilter): Promise<[Doc, number][]>;
  /** Returns up to k documents balancing relevance against diversity. */
  maxMarginalRelevanceSearch(query: string, options: MmrSearchOptions): Promise<Doc[]>;
}

/** Options captured when creating a retriever; omitted fields use similarity search and k = 4. */
export interface RetrieverOptions {
  /** Number of documents to return; defaults to 4. */
  k?: number;
  /** Restricts candidates before ranking. */
  filter?: VectorStoreFilter;
  /** Plain similarity, maximal marginal relevance, or similarity limited to scores at or above `scoreThreshold`. */
  searchType?: "similarity" | "mmr" | "similarity_score_threshold";
  /** Minimum score to keep; required, and valid only, for `similarity_score_threshold`. */
  scoreThreshold?: number;
  /** MMR candidate pool size; valid only for `mmr`. The store default applies when omitted. */
  fetchK?: number;
  /** MMR relevance weight in [0, 1]; valid only for `mmr`. The store default applies when omitted. */
  lambda?: number;
}

const RETRIEVER_ALIASES = [
  ["search_type", "searchType"], ["score_threshold", "scoreThreshold"], ["fetch_k", "fetchK"], ["lambda_mult", "lambda"]
] as const;

/** A query-only view of a vector store. */
export interface VectorStoreRetriever {
  /** Retrieves documents for a query using the captured options. */
  invoke(query: string): Promise<Doc[]>;
}

type Embedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;
type Entry = { doc: Doc; vector: number[] };
type Candidate = Entry & { score: number; order: number };

function object(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
}

// Deliberately stricter than ownField: caller-defined prototypes are not sources of fields.
function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function items(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  return Array.from({ length: value.length }, (_, index) => {
    if (!Object.hasOwn(value, index)) throw new TypeError(`${label} must not have holes`);
    return own(value, String(index));
  });
}

function count(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a nonnegative safe integer`);
  }
  return value;
}

function id(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError("ids must be nonempty strings");
  return value;
}

// Inspect the clone, not the input: structuredClone evaluates accessors and preserves shared memory.
function assertNoSharedMemory(value: unknown, seen = new WeakSet<object>()): void {
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer) {
    throw new TypeError("document.metadata must not contain shared backing memory");
  }
  if (ArrayBuffer.isView(value) || (typeof WebAssembly !== "undefined" && value instanceof WebAssembly.Memory)) {
    assertNoSharedMemory(value.buffer, seen);
  } else if (value instanceof Map) {
    for (const [key, entry] of value) {
      assertNoSharedMemory(key, seen);
      assertNoSharedMemory(entry, seen);
    }
  } else if (value instanceof Set) {
    for (const entry of value) assertNoSharedMemory(entry, seen);
  } else {
    // Include nonenumerable cloned fields, such as Error.cause.
    for (const key of Reflect.ownKeys(value)) {
      assertNoSharedMemory((value as Record<PropertyKey, unknown>)[key], seen);
    }
  }
}

function snapshotFilter(value: unknown): (doc: Doc) => boolean {
  if (value === undefined) return () => true;
  if (typeof value === "function") return (doc) => Boolean(value(structuredClone(doc)));
  object(value, "filter");
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError("filter must be a plain object or function");
  const where = whereExpression(value);
  if (where !== undefined) return compileFilterPredicate(where);
  const fields = Object.keys(value).map((key) => [key, own(value, key)] as const);
  return (doc) => fields.every(([key, expected]) => Object.hasOwn(doc.metadata, key) && own(doc.metadata, key) === expected);
}

// Normalize with scaling before squaring: finite very large/small coordinates must not overflow/underflow.
// The memory cosine utility silently returns zero on dimension mismatch; this API rejects that mismatch.
function normalized(value: unknown, dimensions: number): number[] {
  const coordinates = items(value, "embedding");
  if (coordinates.length !== dimensions) throw new TypeError("embedding dimensions do not match embedder.dimensions");
  let scale = 0;
  const vector = coordinates.map((coordinate) => {
    if (typeof coordinate !== "number" || !Number.isFinite(coordinate)) throw new TypeError("embedding coordinates must be finite numbers");
    scale = Math.max(scale, Math.abs(coordinate));
    return coordinate;
  });
  if (scale === 0) return vector;
  let squaredNorm = 0;
  for (let i = 0; i < vector.length; i += 1) {
    vector[i] = vector[i]! / scale;
    squaredNorm += vector[i]! * vector[i]!;
  }
  const norm = Math.sqrt(squaredNorm);
  return vector.map((coordinate) => coordinate / norm);
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i]! * b[i]!;
  return Math.max(-1, Math.min(1, dot));
}

/**
 * A process-local vector store with detached document snapshots and deterministic insertion-order ties.
 *
 * Explicit options.ids take precedence over document ids; missing ids use createId("doc"). Replacing
 * an id retains its original position; duplicate ids in a batch use the last document and first position.
 * Deleting then re-adding an id places it last. Concurrent writes commit in embedding-completion order.
 * A malformed embedding batch never partially updates the store. Searches snapshot the collection and
 * filter before awaiting embeddings. Callback filters receive disposable clones, never stored documents.
 *
 * Inputs must expose their fields as own properties. Object filters must be plain objects (including
 * null-prototype objects); only enumerable own string keys participate. Metadata values use ===, not
 * deep equality. Documents and metadata must support structuredClone. SharedArrayBuffer and views
 * backed by shared memory are unsupported anywhere in metadata; the entire batch rejects with TypeError.
 */
export class InMemoryVectorStore implements VectorStore {
  private readonly entries = new Map<string, Entry>();
  private readonly embedBatch: Embedder["embedBatch"];
  private readonly dimensions: number;

  /** Capture a batch embedder with positive integral dimensions and own callable embedBatch. */
  constructor(options: { embedder: Embedder }) {
    object(options, "options");
    const embedder = own(options, "embedder");
    object(embedder, "embedder");
    const dimensions = count(own(embedder, "dimensions"), "dimensions");
    if (dimensions === 0) throw new TypeError("dimensions must be positive");
    const embedBatch = own(embedder, "embedBatch");
    if (typeof embedBatch !== "function") throw new TypeError("embedder.embedBatch must be a function");
    this.dimensions = dimensions;
    this.embedBatch = (embedBatch as Embedder["embedBatch"]).bind(embedder);
  }

  /** Clone and embed a batch atomically, returning one effective id per input (including duplicates). */
  async addDocuments(docs: Doc[], options: { ids?: string[] } = {}): Promise<string[]> {
    object(options, "options");
    const inputs = items(docs, "docs");
    const supplied = own(options, "ids");
    const ids = supplied === undefined ? undefined : items(supplied, "ids").map(id);
    if (ids !== undefined && ids.length !== inputs.length) throw new TypeError("ids must match document count");
    const snapshots = inputs.map((input, index): Doc => {
      object(input, "document");
      const pageContent = own(input, "pageContent");
      const metadata = own(input, "metadata");
      if (typeof pageContent !== "string") throw new TypeError("document.pageContent must be a string");
      object(metadata, "document.metadata");
      const documentId = own(input, "id");
      const effectiveId = ids === undefined ? (documentId === undefined ? createId("doc") : id(documentId)) : ids[index]!;
      const snapshot = structuredClone({ id: effectiveId, pageContent, metadata });
      assertNoSharedMemory(snapshot.metadata);
      return snapshot;
    });
    if (snapshots.length === 0) return [];
    const vectors = this.validateBatch(await this.embedBatch(snapshots.map((doc) => doc.pageContent), "document"), snapshots.length);
    for (let i = 0; i < snapshots.length; i += 1) {
      const doc = snapshots[i]!;
      this.entries.set(doc.id!, { doc, vector: vectors[i]! });
    }
    return snapshots.map((doc) => doc.id!);
  }

  /** Delete known ids; unknown ids are no-ops. All ids are validated before any deletion. */
  async delete(ids: string[]): Promise<void> {
    const validated = items(ids, "ids").map(id);
    for (const key of validated) this.entries.delete(key);
  }

  /** Return at most k detached documents, ordered by descending cosine then insertion order. */
  async similaritySearch(query: string, k = 4, filter?: VectorStoreFilter): Promise<Doc[]> {
    return (await this.similaritySearchWithScore(query, k, filter)).map(([doc]) => doc);
  }

  /** Return detached documents with cosine scores; k must be a nonnegative safe integer. */
  async similaritySearchWithScore(query: string, k = 4, filter?: VectorStoreFilter): Promise<[Doc, number][]> {
    const ranked = await this.rank(query, count(k, "k"), snapshotFilter(filter));
    return ranked.map(({ doc, score }) => [structuredClone(doc), score]);
  }

  /**
   * Select the highest-query-cosine candidate first, then maximize lambda * relevance minus
   * (1 - lambda) * maximum cosine to a selected candidate. Ties use insertion order.
   * Results are capped by both k and fetchK; fetchK need not be at least k.
   */
  async maxMarginalRelevanceSearch(query: string, options: MmrSearchOptions): Promise<Doc[]> {
    object(options, "options");
    const k = count(own(options, "k"), "k");
    const fetchValue = own(options, "fetchK");
    const fetchK = count(fetchValue === undefined ? 20 : fetchValue, "fetchK");
    const lambdaValue = own(options, "lambda");
    const lambda = lambdaValue === undefined ? 0.5 : lambdaValue;
    if (typeof lambda !== "number" || !Number.isFinite(lambda) || lambda < 0 || lambda > 1) {
      throw new TypeError("lambda must be a finite number in [0, 1]");
    }
    const filter = snapshotFilter(own(options, "filter"));
    const candidates = await this.rank(query, k === 0 ? 0 : fetchK, filter);
    if (candidates.length === 0) return [];
    const selected = [candidates.shift()!];
    const redundancy = candidates.map((candidate) => cosine(candidate.vector, selected[0]!.vector));
    while (selected.length < k && candidates.length > 0) {
      let bestIndex = 0;
      let bestScore = -Infinity;
      for (let i = 0; i < candidates.length; i += 1) {
        const candidate = candidates[i]!;
        const score = lambda * candidate.score - (1 - lambda) * redundancy[i]!;
        if (score > bestScore || (score === bestScore && candidate.order < candidates[bestIndex]!.order)) {
          bestIndex = i;
          bestScore = score;
        }
      }
      const next = candidates.splice(bestIndex, 1)[0]!;
      redundancy.splice(bestIndex, 1);
      selected.push(next);
      for (let i = 0; i < candidates.length; i += 1) {
        redundancy[i] = Math.max(redundancy[i]!, cosine(candidates[i]!.vector, next.vector));
      }
    }
    return selected.map(({ doc }) => structuredClone(doc));
  }

  private validateBatch(value: unknown, expectedCount: number): number[][] {
    const batch = items(value, "embedding batch");
    if (batch.length !== expectedCount) throw new TypeError("embedding batch count does not match input count");
    return batch.map((vector) => normalized(vector, this.dimensions));
  }

  private async rank(query: string, k: number, filter: (doc: Doc) => boolean): Promise<Candidate[]> {
    if (typeof query !== "string") throw new TypeError("query must be a string");
    if (k === 0) return [];
    const candidates = Array.from(this.entries.values(), (entry, order) => ({ ...entry, order, score: 0 }))
      .filter(({ doc }) => filter(doc));
    if (candidates.length === 0) return [];
    const vector = this.validateBatch(await this.embedBatch([query], "query"), 1)[0]!;
    for (const candidate of candidates) candidate.score = cosine(candidate.vector, vector);
    return candidates.sort((a, b) => b.score - a.score || a.order - b.order).slice(0, k);
  }
}

/**
 * Capture validated search options in a query-only adapter. Object-filter fields are snapshotted;
 * callback closures remain caller-owned but receive detached documents. Later mutations to the
 * options object do not affect this retriever.
 *
 * `similarity_score_threshold` keeps the top k hits whose score is at least `scoreThreshold`, so it
 * can return fewer than k documents or none. The score is whatever the store's
 * `similaritySearchWithScore` returns: cosine similarity in [-1, 1] for `InMemoryVectorStore`, and
 * possibly a different scale for other stores. `mmr` forwards `fetchK` and `lambda` to the store;
 * omitted values use the store defaults. `scoreThreshold` applies only to threshold mode, and
 * `fetchK` and `lambda` apply only to `mmr`. Python-style names such as `search_type` throw.
 *
 * @example
 * const relevant = asRetriever(store, { searchType: "similarity_score_threshold", scoreThreshold: 0.8, k: 4 });
 * const varied = asRetriever(store, { searchType: "mmr", k: 4, fetchK: 20, lambda: 0.3 });
 * const docs = await relevant.invoke("How do I rotate a key?");
 */
export function asRetriever(store: VectorStore, options: RetrieverOptions = {}): VectorStoreRetriever {
  object(options, "options");
  for (const [alias, name] of RETRIEVER_ALIASES) {
    if (Object.hasOwn(options, alias)) throw new TypeError(`${alias} is not supported; use ${name}`);
  }
  const kValue = own(options, "k");
  const k = count(kValue === undefined ? 4 : kValue, "k");
  const typeValue = own(options, "searchType");
  const searchType = typeValue === undefined ? "similarity" : typeValue;
  if (searchType !== "similarity" && searchType !== "mmr" && searchType !== "similarity_score_threshold") {
    throw new TypeError("searchType must be similarity, mmr or similarity_score_threshold");
  }
  const thresholdValue = own(options, "scoreThreshold");
  const fetchValue = own(options, "fetchK");
  const lambdaValue = own(options, "lambda");
  let scoreThreshold = 0;
  if (searchType === "similarity_score_threshold") {
    if (typeof thresholdValue !== "number" || !Number.isFinite(thresholdValue)) {
      throw new TypeError("scoreThreshold must be a finite number when searchType is similarity_score_threshold");
    }
    scoreThreshold = thresholdValue;
  } else if (thresholdValue !== undefined) {
    throw new TypeError("scoreThreshold applies only when searchType is similarity_score_threshold");
  }
  const mmr: { fetchK?: number; lambda?: number } = {};
  if (searchType === "mmr") {
    if (fetchValue !== undefined) mmr.fetchK = count(fetchValue, "fetchK");
    if (lambdaValue !== undefined) {
      if (typeof lambdaValue !== "number" || !Number.isFinite(lambdaValue) || lambdaValue < 0 || lambdaValue > 1) {
        throw new TypeError("lambda must be a finite number in [0, 1]");
      }
      mmr.lambda = lambdaValue;
    }
  } else if (fetchValue !== undefined || lambdaValue !== undefined) {
    throw new TypeError(`${fetchValue !== undefined ? "fetchK" : "lambda"} applies only when searchType is mmr`);
  }
  const filter = snapshotFilter(own(options, "filter"));
  const search = (query: string): Promise<Doc[]> => {
    if (searchType === "mmr") return store.maxMarginalRelevanceSearch(query, { k, ...mmr, filter });
    if (searchType === "similarity") return store.similaritySearch(query, k, filter);
    return store.similaritySearchWithScore(query, k, filter)
      .then((hits) => hits.filter(([, score]) => score >= scoreThreshold).map(([found]) => found));
  };
  // The tracing contract names only similarity and mmr; threshold search is traced as similarity.
  const traced = searchType === "mmr" ? "mmr" : "similarity";
  return {
    invoke: (query) => traceRetrievalStep({ stage: "retrieve", retriever: "vector_store", query, k, searchType: traced }, () => search(query), (docs) => docs.length)
  };
}
