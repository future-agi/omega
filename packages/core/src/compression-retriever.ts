import type { BatchMemoryEmbedder } from "./vertex-embedder.js";
import { traceInvoke, traceRetrievalStep } from "./retriever-tracing.js";

/** A retrieved document. Copies retain nested metadata values by reference. */
export type RetrieverDocument = { id?: string; pageContent: string; metadata: Record<string, unknown> };
/** A query-to-documents retrieval port. */
export type Retriever = { invoke(query: string): Promise<RetrieverDocument[]> };
/** A query-aware document transformation port. */
export type DocumentCompressor = { compress(docs: RetrieverDocument[], query: string): Promise<RetrieverDocument[]> };
type Embedder = Pick<BatchMemoryEmbedder, "embedBatch">;
function own<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  return value != null && Object.hasOwn(value, key) ? value[key] : undefined;
}
function dense<T>(value: T[]): T[] {
  if (!Array.isArray(value)) throw new TypeError("Expected an array");
  const result: T[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) throw new TypeError("Sparse arrays are not supported");
    result.push(value[i]!);
  }
  return result;
}
function copies(docs: RetrieverDocument[]): RetrieverDocument[] {
  return dense(docs).map(doc => {
    const pageContent = own(doc, "pageContent");
    const metadata = own(doc, "metadata");
    const id = own(doc, "id");
    if (typeof pageContent !== "string") throw new TypeError("Expected pageContent");
    if (metadata !== undefined && (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))) throw new TypeError("Expected metadata object");
    if (id !== undefined && typeof id !== "string") throw new TypeError("Expected string id");
    return { ...(id === undefined ? {} : { id }), pageContent, metadata: { ...metadata } };
  });
}
function threshold(value: number | undefined): void {
  if (value !== undefined && (!Number.isFinite(value) || value < -1 || value > 1)) throw new RangeError("Threshold must be finite and in [-1, 1]");
}
function embedding(embedder: Embedder): Embedder["embedBatch"] {
  const method = own(embedder, "embedBatch");
  if (typeof method !== "function") throw new TypeError("Expected own embedBatch method");
  return method.bind(embedder);
}
function vectors(raw: number[][], count: number): number[][] {
  const rows = dense(raw);
  if (rows.length !== count) throw new TypeError("Embedding count mismatch");
  return rows.map(row => {
    const values = dense(row);
    let scale = 0;
    for (const v of values) {
      if (typeof v !== "number" || !Number.isFinite(v)) throw new TypeError("Expected finite vector components");
      scale = Math.max(scale, Math.abs(v));
    }
    if (scale === 0) return values;
    const scaled = values.map(v => v / scale);
    const norm = Math.sqrt(scaled.reduce((sum, v) => sum + v * v, 0));
    return scaled.map(v => v / norm);
  });
}
function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length) throw new TypeError("Embedding dimension mismatch");
  return Math.max(-1, Math.min(1, a.reduce((sum, v, i) => sum + v * b[i]!, 0)));
}
/** Filter by inclusive cosine threshold, then stable score-ranked top-k. Outputs are shallow copies. */
export function createEmbeddingsFilter(options: { embedder: Embedder; similarityThreshold?: number; k?: number }): DocumentCompressor {
  const t = own(options, "similarityThreshold");
  const k = own(options, "k");
  threshold(t);
  if (k !== undefined && (!Number.isInteger(k) || k < 0)) throw new RangeError("k must be a nonnegative integer");
  if (t === undefined && k === undefined) throw new RangeError("Specify threshold or k");
  const embed = embedding(own(options, "embedder")!);
  return { async compress(input, query) {
    const docs = copies(input);
    if (!docs.length) return [];
    const q = vectors(await embed([query], "query"), 1)[0]!;
    const rows = vectors(await embed(docs.map(d => d.pageContent), "document"), docs.length);
    const scored = docs.map((doc, i) => ({ doc, score: cosine(q, rows[i]!), i }));
    const kept = scored.filter(d => t === undefined || d.score >= t - 1e-12);
    kept.sort((a, b) => b.score - a.score || a.i - b.i);
    return kept.slice(0, k).map(({ doc, score }) => ({ ...doc, metadata: { ...doc.metadata, relevanceScore: score } }));
  } };
}
/** Drop later near-duplicates against earlier kept documents; return shallow copies. */
export function createRedundantFilter(options: { embedder: Embedder; similarityThreshold?: number }): DocumentCompressor {
  const configuredThreshold = own(options, "similarityThreshold");
  const t = configuredThreshold === undefined ? 0.95 : configuredThreshold;
  threshold(t);
  const embed = embedding(own(options, "embedder")!);
  return { async compress(input) {
    const docs = copies(input);
    if (!docs.length) return [];
    const rows = vectors(await embed(docs.map(d => d.pageContent), "document"), docs.length);
    const kept: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      if (rows[i]!.length !== rows[0]!.length) throw new TypeError("Embedding dimension mismatch");
      if (!kept.some(j => cosine(rows[i]!, rows[j]!) >= t - 1e-12)) kept.push(i);
    }
    return kept.map(i => docs[i]!);
  } };
}
/** Run compressors in order, isolating document and metadata shells at each boundary (nested values are shared). */
export function createCompressorPipeline(compressors: DocumentCompressor[]): DocumentCompressor {
  const steps = dense(compressors).map(c => {
    const method = own(c, "compress");
    if (typeof method !== "function") throw new TypeError("Expected own compress method");
    return method.bind(c);
  });
  return { async compress(input, query) {
    let docs = copies(input);
    for (const step of steps) docs = copies(await step(copies(docs), query));
    return docs;
  } };
}
/** Wrap retrieval with compression; document and metadata shells are copied, nested metadata is shared. */
export function createContextualCompressionRetriever(options: { baseRetriever: Retriever; compressor: DocumentCompressor }): Retriever {
  const base = own(options, "baseRetriever")!;
  const invoke = own(base, "invoke");
  if (typeof invoke !== "function") throw new TypeError("Expected own invoke method");
  const pipeline = createCompressorPipeline([own(options, "compressor")!]);
  return traceInvoke({ async invoke(query) {
    const found = await invoke.call(base, query);
    return traceRetrievalStep({ stage: "rerank", retriever: "contextual_compression", query, ...(Array.isArray(found) ? { inputCount: found.length } : {}) },
      () => pipeline.compress(found, query), (kept) => kept.length);
  } }, "contextual_compression");
}
