import { traceInvoke } from "./retriever-tracing.js";

/** A retrievable document. Metadata must be structured-cloneable. */
export interface RetrieverDocument {
  /** Optional stable identity; the empty string is a valid identity. */
  id?: string;
  /** Text indexed by BM25, or used as the fallback ensemble identity. */
  pageContent: string;
  /** Caller-defined, structured-cloneable attributes. */
  metadata: Record<string, unknown>;
}

/** Structural asynchronous retrieval contract; invoke must be an own property. */
export interface Retriever {
  /** Return documents in descending relevance order for the query. */
  invoke(query: string): Promise<RetrieverDocument[]>;
}

/** Construction options for an in-memory Okapi BM25 index; inherited fields are ignored. */
export interface BM25RetrieverOptions {
  /** Maximum result count, a nonnegative safe integer. Defaults to 4; zero returns no results. */
  k?: number;
  /** Finite, nonnegative term saturation parameter. Defaults to 1.5; zero uses binary term presence. */
  k1?: number;
  /** Finite length normalization parameter in [0, 1]. Defaults to 0.75. */
  b?: number;
  /** Tokenize corpus and query text. Defaults to lowercase Unicode letter/number runs, without stemming. */
  tokenize?: (text: string) => string[];
}

/** Construction options for weighted reciprocal rank fusion; inherited fields are ignored. */
export interface EnsembleRetrieverOptions {
  /** One finite nonnegative weight per source. Defaults to equal weights; all-zero weights preserve first-seen order. */
  weights?: number[];
  /** Finite nonnegative rank offset. Defaults to 60. */
  c?: number;
  /** Override identity, receiving an isolated document copy. Defaults to own id, then pageContent. */
  idKey?: (doc: RetrieverDocument) => string;
}

function ownItems<T>(items: readonly T[]): T[] {
  if (!Array.isArray(items)) throw new TypeError("Expected an array");
  const result: T[] = [];
  for (let index = 0; index < items.length; index += 1) {
    if (!Object.hasOwn(items, index)) throw new TypeError("Sparse arrays are not supported");
    result.push(items[index]!);
  }
  return result;
}

function copyDocument(doc: RetrieverDocument): RetrieverDocument {
  const pageContent = Object.hasOwn(doc, "pageContent") ? doc.pageContent : undefined;
  const metadata = Object.hasOwn(doc, "metadata") ? doc.metadata : undefined;
  const id = Object.hasOwn(doc, "id") ? doc.id : undefined;
  if (typeof pageContent !== "string" || metadata === null || typeof metadata !== "object" || Array.isArray(metadata)
    || (id !== undefined && typeof id !== "string")) {
    throw new TypeError("Documents require own pageContent and metadata fields, and an optional string id");
  }
  return structuredClone({ ...(id === undefined ? {} : { id }), pageContent, metadata });
}

function nonnegative(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} must be finite and nonnegative`);
}

/**
 * Build a cloned in-memory corpus scored with Okapi BM25:
 * `sum(log(1 + (N - df + 0.5)/(df + 0.5)) * tf*(k1+1)/(tf+k1*(1-b+b*dl/avgdl)))`.
 * Query token occurrences each contribute; scores of zero remain eligible and ties retain corpus order.
 * An empty corpus or tokenless query returns []; k caps results. Options are validated at construction.
 * Documents and every result are deep-cloned with structuredClone, which rejects uncloneable metadata.
 * Only own input fields are used; arrays must be dense. Invalid numeric options throw RangeError.
 */
export function createBM25Retriever(
  docs: readonly RetrieverDocument[],
  options: BM25RetrieverOptions = {}
): Retriever {
  const k = (Object.hasOwn(options, "k") ? options.k : undefined) ?? 4;
  const k1 = (Object.hasOwn(options, "k1") ? options.k1 : undefined) ?? 1.5;
  const b = (Object.hasOwn(options, "b") ? options.b : undefined) ?? 0.75;
  const tokenize = (Object.hasOwn(options, "tokenize") ? options.tokenize : undefined)
    ?? ((text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  if (!Number.isSafeInteger(k) || k < 0) throw new RangeError("k must be a nonnegative safe integer");
  nonnegative(k1, "k1");
  nonnegative(b, "b");
  if (b > 1) throw new RangeError("b must be at most one");
  const corpus = ownItems(docs).map(copyDocument);
  const frequencies = new Map<string, number>();
  const index = corpus.map((doc) => {
    const tokens = ownItems(tokenize(doc.pageContent));
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    for (const token of counts.keys()) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    return { counts, length: tokens.length };
  });
  const averageLength = index.reduce((sum, item) => sum + item.length, 0) / (corpus.length || 1);
  const idfs = new Map(Array.from(frequencies, ([token, count]) =>
    [token, Math.log(1 + (corpus.length - count + 0.5) / (count + 0.5))]));
  return traceInvoke({
    async invoke(query) {
      if (k === 0 || corpus.length === 0) return [];
      const tokens = ownItems(tokenize(query));
      if (tokens.length === 0) return [];
      const scored = index.map((item, position) => {
        let score = 0;
        const norm = 1 - b + b * item.length / (averageLength || 1);
        for (const token of tokens) {
          const tf = item.counts.get(token) ?? 0;
          if (tf === 0) continue;
          // Dividing by k1 first when large avoids overflowing tf*(k1+1).
          const saturation = k1 > 1
            ? tf * (1 + 1 / k1) / (tf / k1 + norm)
            : tf * (k1 + 1) / (tf + k1 * norm);
          score += (idfs.get(token) ?? 0) * saturation;
        }
        return { position, score };
      });
      scored.sort((left, right) => right.score - left.score || left.position - right.position);
      return scored.slice(0, k).map(({ position }) => copyDocument(corpus[position]!));
    }
  }, "bm25", { k });
}

/**
 * Fuse concurrent retrievers using `sum(weight / (c + rank))`, with ranks starting at one.
 * Each identity contributes only at its first occurrence within each list; later duplicates still
 * occupy their original rank positions. First-seen source/list order breaks ties and selects the
 * representative document, independent of completion order. All sources run, including zero-weight
 * sources, and any failure rejects the invocation. No sources returns []; queries pass through unchanged.
 * Source/weight arrays are snapshotted. Documents and outputs are cloned; idKey receives a separate copy.
 * Only own option/document/invoke fields are used and arrays must be dense. Invalid weights/c throw RangeError.
 */
export function createEnsembleRetriever(
  retrievers: readonly Retriever[],
  options: EnsembleRetrieverOptions = {}
): Retriever {
  const sources = ownItems(retrievers).map((source) => {
    const invoke = Object.hasOwn(source, "invoke") ? source.invoke : undefined;
    if (typeof invoke !== "function") throw new TypeError("Retriever requires an own invoke function");
    return (query: string) => invoke.call(source, query);
  });
  const suppliedWeights = Object.hasOwn(options, "weights") ? options.weights : undefined;
  const weights = suppliedWeights === undefined ? sources.map(() => 1 / sources.length) : ownItems(suppliedWeights);
  if (weights.length !== sources.length) throw new RangeError("weights must match the number of retrievers");
  for (const weight of weights) nonnegative(weight, "weight");
  // A common positive scale preserves ordering while keeping finite accepted weights
  // from overflowing during fusion. Keep all-zero weights unchanged for stable ties.
  const weightScale = weights.reduce((largest, weight) => Math.max(largest, weight), 0) || 1;
  const scaledWeights = weights.map((weight) => weight / weightScale);
  const c = (Object.hasOwn(options, "c") ? options.c : undefined) ?? 60;
  nonnegative(c, "c");
  const idKey = Object.hasOwn(options, "idKey") ? options.idKey : undefined;
  return traceInvoke({
    async invoke(query) {
      const lists = await Promise.all(sources.map(async (invoke) => ownItems(await invoke(query)).map(copyDocument)));
      const fused = new Map<string, { doc: RetrieverDocument; score: number; order: number }>();
      lists.forEach((list, sourceIndex) => {
        const seen = new Set<string>();
        list.forEach((doc, rankIndex) => {
          const key = idKey === undefined
            ? ((Object.hasOwn(doc, "id") ? doc.id : undefined) ?? doc.pageContent)
            : idKey(copyDocument(doc));
          if (seen.has(key)) return;
          seen.add(key);
          let entry = fused.get(key);
          if (entry === undefined) {
            entry = { doc, score: 0, order: fused.size };
            fused.set(key, entry);
          }
          entry.score += scaledWeights[sourceIndex]! / (c + rankIndex + 1);
        });
      });
      return Array.from(fused.values())
        .sort((left, right) => right.score - left.score || left.order - right.order)
        .map((entry) => copyDocument(entry.doc));
    }
  }, "ensemble");
}
