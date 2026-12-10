import { canonicalJson, sha256Hex } from "./canonical-json.js";
import type { Retriever } from "./bm25-retriever.js";
import { ownField, ownJsonCopy, setOwn } from "./own-fields.js";
import { promiseWithAbort } from "./streaming-abort.js";
import type { ModelProvider, ModelRequest, ModelUsage } from "./types.js";
import type { Doc } from "./vector-store.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

/**
 * The fixed prompt that summarizes one cluster. `{context}` is replaced by the cluster's passages, joined by a
 * `---` line and cut at `maxSummaryInputChars`. It is sent as one user message.
 */
export const RAPTOR_SUMMARY_PROMPT = "Summarize the passages below. Keep their key facts, names and numbers. Reply with the summary only.\n\nPassages:\n{context}";

/** One node of a {@link RaptorTree}: a chunk (level 0) or the summary of a cluster of nodes one level below. */
export interface RaptorNode {
  /** The leaf's document id, or `raptor:` and 16 hex characters of the hash of its level and children. */
  id: string;
  /** 0 for a leaf chunk, one more than its children's level for a summary. */
  level: number;
  /** The chunk text or the summary. */
  text: string;
  /** The embedding of `text`. A retriever leaves it out of its results. */
  vector: readonly number[];
  /** Ids of the nodes this summarizes, in input order; empty for a leaf. */
  children: readonly string[];
  /** Ids of the leaf chunks under this node, in input order. */
  sourceIds: readonly string[];
  /** A copy of the leaf's metadata at level 0, `{}` above. */
  metadata: Record<string, unknown>;
}

/** A summary tree as plain JSON-safe data: store it anywhere, and rebuild a retriever from it later. */
export interface RaptorTree {
  /** Format version. */
  version: 1;
  /** Length of every node vector. */
  dimensions: number;
  /** Number of levels, leaves included. */
  levels: number;
  /** Every node: the leaves in input order, then each summary level in cluster order. */
  nodes: readonly RaptorNode[];
  /** Ids of the nodes on the top level. */
  rootIds: readonly string[];
}

/** Options of {@link buildRaptorTree}. All are read as own data properties; inherited fields are ignored. */
export interface BuildRaptorTreeOptions {
  /** Model that writes each cluster summary. Only chunk and summary text is sent to it. */
  model: ModelProvider;
  /** Embeds the chunks and the summaries (`embedBatch(texts, "document")`). */
  embedder: Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;
  /** Model id on each request. Default: the provider's `id`. */
  modelId?: string;
  /** A cluster larger than this is split in two. 2 to 50, default 10. */
  clusterSize?: number;
  /** The highest summary level to build. 1 to 6, default 3. */
  maxLevels?: number;
  /** Most 2-means rounds per split. 1 to 50, default 10. */
  maxIterations?: number;
  /** Cluster text longer than this is cut before it is sent. 1,000 to 200,000, default 24,000. */
  maxSummaryInputChars?: number;
  /** A summary longer than this is cut. 50 to 10,000, default 2,000. */
  maxSummaryChars?: number;
  /** Most model calls. 1 to 10,000, default 1,000. */
  maxCalls?: number;
  /** Model calls in flight at once. 1 to 16, default 4. */
  concurrency?: number;
  /** Stops the build before the next model or embedder call. */
  signal?: AbortSignal;
}

/** What {@link buildRaptorTree} returns. */
export interface BuildRaptorTreeResult {
  /** The tree. */
  tree: RaptorTree;
  /** Model calls made: one per cluster per level. */
  calls: number;
  /** Token usage summed over the calls; a field is present only when some call reported it. */
  usage: ModelUsage;
  /** Clusters whose text was cut at `maxSummaryInputChars`. */
  truncatedClusters: number;
}

/** How a {@link RaptorRetriever} searches: over every node, or down from the roots. */
export type RaptorRetrieveMode = "collapsed" | "tree_traversal";

/** Options of {@link createRaptorRetriever}. All are read as own data properties; inherited fields are ignored. */
export interface RaptorRetrieverOptions {
  /** Embeds the query (`embedBatch([query], "query")`). It must match the one the tree was built with. */
  embedder: Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;
  /** `"collapsed"` (default) scores every node; `"tree_traversal"` descends from the roots. */
  mode?: RaptorRetrieveMode;
  /** Most documents returned. 1 to 100, default 5. */
  k?: number;
  /** Nodes kept per level in `"tree_traversal"`. 1 to 20, default 3. */
  branchK?: number;
  /** Copy the leaf's metadata into level-0 results. Default true. */
  includeLeafMetadata?: boolean;
}

/** A retriever over a {@link RaptorTree}. */
export interface RaptorRetriever extends Retriever {
  /**
   * The best nodes for `query`, highest score first, as documents: the node id and text, plus `raptor_level`,
   * `raptor_node_id`, `raptor_source_ids` and `raptor_score` in the metadata (and the leaf's own metadata at level 0
   * unless `includeLeafMetadata` is false). Vectors are left out.
   */
  invoke(query: string, call?: { signal?: AbortSignal }): Promise<Doc[]>;
}

/** Why a RAPTOR build or retrieval failed. */
export type RaptorTreeErrorCode = "invalid_option" | "too_large" | "embedding_failed" | "model_failed" | "invalid_output" | "max_calls" | "aborted";

/** Where a {@link RaptorTreeError} happened. */
export type RaptorTreeStage = "embed" | "cluster" | "summarize" | "retrieve";

/**
 * A failure of {@link buildRaptorTree} or a {@link RaptorRetriever}. The message and fields carry only the fixed
 * code, the stage, the level and counts: no model reply, chunk text, query, id or vector, and the
 * provider's error is not attached as `cause`.
 */
export class RaptorTreeError extends Error {
  /** The failure class. */
  readonly code: RaptorTreeErrorCode;
  /** The step that failed, where one applies. */
  readonly stage: RaptorTreeStage | undefined;
  /** The summary level being built, where one applies. */
  readonly level: number | undefined;
  /** Model calls started before the failure, where known. */
  readonly calls: number | undefined;

  /** Create a payload-free error. */
  constructor(code: RaptorTreeErrorCode, stage?: RaptorTreeStage, level?: number, calls?: number) {
    super(`raptor tree: ${code}${stage === undefined ? "" : ` during ${stage}`}${level === undefined ? "" : ` at level ${level}`}`);
    this.name = "RaptorTreeError";
    this.code = code;
    this.stage = stage;
    this.level = level;
    this.calls = calls;
  }
}

const USAGE_FIELDS = ["inputTokens", "outputTokens", "reasoningTokens", "totalTokens", "cacheReadInputTokens", "cacheWriteInputTokens"] as const;
const MAX_LEAVES = 5000;
const MAX_LEAF_CHARS = 100_000;
const MAX_REPLY_CHARS = 64_000;
const MAX_QUERY_CHARS = 10_000;
const EMBED_BATCH = 256;
const SEPARATOR = "\n\n---\n\n";

function invalid(): never {
  throw new RaptorTreeError("invalid_option");
}

// Configuration is data: read own data properties only, never accessors or inherited fields.
// (Copied from metadata-extractors.ts, which this module does not edit.)
function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") invalid();
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalid();
  return descriptor.value;
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid();
  return value;
}

/** Cut to `max` UTF-16 code units without leaving half of a surrogate pair. */
function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

interface Embedder {
  embedBatch: BatchMemoryEmbedder["embedBatch"];
  dimensions: number;
  holder: object;
}

function readEmbedder(value: unknown): Embedder {
  if (value === null || typeof value !== "object") invalid();
  const embedBatch = ownField(value, "embedBatch");
  const dimensions = ownField(value, "dimensions");
  if (typeof embedBatch !== "function" || typeof dimensions !== "number" || !Number.isSafeInteger(dimensions) || dimensions < 1) invalid();
  return { embedBatch: embedBatch as BatchMemoryEmbedder["embedBatch"], dimensions, holder: value };
}

// A function call, so a flow analysis does not assume a signal stays unaborted across an await.
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

function aborted(stage: RaptorTreeStage, level?: number, calls?: number): RaptorTreeError {
  return new RaptorTreeError("aborted", stage, level, calls);
}

/** Embed `texts` in batches of at most 256, checking count, length and finiteness as InMemoryVectorStore does. */
async function embedAll(embedder: Embedder, texts: readonly string[], kind: "document" | "query", signal: AbortSignal | undefined, level?: number): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH) {
    if (isAborted(signal)) throw aborted("embed", level);
    const batch = texts.slice(start, start + EMBED_BATCH);
    let result: unknown;
    try {
      // Dispatch synchronously after the abort check; the executor turns a synchronous throw into a rejection.
      const work = new Promise<unknown>(resolve => { resolve(Reflect.apply(embedder.embedBatch, embedder.holder, [batch, kind])); });
      result = await promiseWithAbort(work, signal, () => aborted("embed", level));
    } catch {
      throw isAborted(signal) ? aborted("embed", level) : new RaptorTreeError("embedding_failed", "embed", level);
    }
    if (isAborted(signal)) throw aborted("embed", level);
    if (!Array.isArray(result) || result.length !== batch.length) throw new RaptorTreeError("embedding_failed", "embed", level);
    for (const entry of result as unknown[]) {
      if (!Array.isArray(entry) || entry.length !== embedder.dimensions) throw new RaptorTreeError("embedding_failed", "embed", level);
      const vector: number[] = [];
      for (const value of entry as unknown[]) {
        if (typeof value !== "number" || !Number.isFinite(value)) throw new RaptorTreeError("embedding_failed", "embed", level);
        vector.push(value);
      }
      vectors.push(vector);
    }
  }
  return vectors;
}

function norm(vector: readonly number[]): number {
  let sum = 0;
  for (const value of vector) sum += value * value;
  return Math.sqrt(sum);
}

function unit(vector: readonly number[]): number[] {
  const length = norm(vector);
  return length === 0 ? vector.map(() => 0) : vector.map(value => value / length);
}

/** Cosine similarity; a zero vector on either side scores 0. */
function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let index = 0; index < a.length; index += 1) {
    const x = a[index]!;
    const y = b[index]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function mean(vectors: readonly (readonly number[])[], members: readonly number[], dimensions: number): number[] {
  const sum = new Array<number>(dimensions).fill(0);
  for (const member of members) {
    const vector = vectors[member]!;
    for (let axis = 0; axis < dimensions; axis += 1) sum[axis] = sum[axis]! + vector[axis]!;
  }
  return sum.map(value => value / members.length);
}

/** Split one cluster in two by 2-means on cosine distance, deterministically. `members` is in input order. */
function bisect(units: readonly (readonly number[])[], members: readonly number[], dimensions: number, maxIterations: number, signal: AbortSignal | undefined): [number[], number[]] {
  const distance = (a: readonly number[], b: readonly number[]): number => 1 - cosine(a, b);
  const centroid = mean(units, members, dimensions);
  let seedA = members[0]!;
  let far = -Infinity;
  for (const member of members) {
    const d = distance(units[member]!, centroid);
    if (d > far) { far = d; seedA = member; }
  }
  let seedB = -1;
  far = -Infinity;
  for (const member of members) {
    if (member === seedA) continue;
    const d = distance(units[member]!, units[seedA]!);
    if (d > far) { far = d; seedB = member; }
  }
  let centerA = units[seedA]!;
  let centerB = units[seedB]!;
  let previous: boolean[] | undefined;
  let sideA: number[] = [];
  let sideB: number[] = [];
  for (let round = 0; round < maxIterations; round += 1) {
    if (isAborted(signal)) throw aborted("cluster");
    const toA = members.map(member => distance(units[member]!, centerA) <= distance(units[member]!, centerB));
    sideA = members.filter((_, index) => toA[index]);
    sideB = members.filter((_, index) => !toA[index]);
    if (sideA.length === 0 || sideB.length === 0) break;
    if (previous !== undefined && previous.every((value, index) => value === toA[index])) break;
    previous = toA;
    centerA = mean(units, sideA, dimensions);
    centerB = mean(units, sideB, dimensions);
  }
  if (sideA.length === 0 || sideB.length === 0) {
    const half = Math.ceil(members.length / 2);
    return [members.slice(0, half), members.slice(half)];
  }
  return [sideA, sideB];
}

/** Cluster `vectors` into groups of at most `clusterSize` (a lone member rejoins its nearest cluster). */
function cluster(vectors: readonly (readonly number[])[], clusterSize: number, maxIterations: number, dimensions: number, signal: AbortSignal | undefined): number[][] {
  const everyone = vectors.map((_, index) => index);
  if (vectors.length <= clusterSize) return [everyone];
  const units = vectors.map(unit);
  const done: number[][] = [];
  const pending: number[][] = [everyone];
  while (pending.length > 0) {
    const members = pending.pop()!;
    if (members.length <= clusterSize) { done.push(members); continue; }
    const [a, b] = bisect(units, members, dimensions, maxIterations, signal);
    // Depth first, lower input indices first: push b, then a.
    pending.push(b, a);
  }
  done.sort((x, y) => x[0]! - y[0]!);
  const lone = done.filter(members => members.length === 1);
  if (lone.length === done.length) return [everyone];
  let kept = done.filter(members => members.length > 1);
  for (const single of lone) {
    const center = mean(units, single, dimensions);
    let best = 0;
    let bestScore = -Infinity;
    kept.forEach((members, index) => {
      const score = cosine(center, mean(units, members, dimensions));
      if (score > bestScore) { bestScore = score; best = index; }
    });
    kept = kept.map((members, index) => index === best ? [...members, ...single].sort((x, y) => x - y) : members);
  }
  return kept.sort((x, y) => x[0]! - y[0]!);
}

function replyText(response: unknown): string | undefined {
  if (response === null || typeof response !== "object") return undefined;
  const content = Object.getOwnPropertyDescriptor(response, "content")?.value as unknown;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  let text = "";
  for (let index = 0; index < content.length; index += 1) {
    const part = Object.hasOwn(content, index) ? (content[index] as unknown) : undefined;
    if (part === null || typeof part !== "object") continue;
    if (Object.getOwnPropertyDescriptor(part, "type")?.value !== "text") continue;
    const value = Object.getOwnPropertyDescriptor(part, "text")?.value as unknown;
    if (typeof value === "string") text += value;
  }
  return text;
}

function addUsage(total: Record<string, number>, response: unknown): void {
  const usage = response !== null && typeof response === "object" ? (Object.getOwnPropertyDescriptor(response, "usage")?.value as unknown) : undefined;
  if (usage === null || typeof usage !== "object") return;
  for (const field of USAGE_FIELDS) {
    const value = Object.getOwnPropertyDescriptor(usage, field)?.value as unknown;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) total[field] = (total[field] ?? 0) + value;
  }
}

/** A JSON-safe own copy of `metadata`; a value that cannot be cloned is `invalid_option`, with no cause attached. */
function copyMetadata(metadata: unknown): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  try {
    for (const [key, value] of Object.entries(ownJsonCopy(metadata) as Record<string, unknown>)) setOwn(copy, key, structuredClone(value));
  } catch {
    invalid();
  }
  return copy;
}

function readLeaves(docs: unknown): { id: string; text: string; metadata: Record<string, unknown> }[] {
  if (!Array.isArray(docs) || docs.length < 1) invalid();
  if (docs.length > MAX_LEAVES) throw new RaptorTreeError("too_large");
  const seen = new Set<string>();
  const leaves = Array.from({ length: docs.length }, (_, index) => {
    if (!Object.hasOwn(docs, index)) invalid();
    const doc: unknown = docs[index];
    const text = own(doc, "pageContent");
    if (typeof text !== "string" || text.length < 1) invalid();
    if (text.length > MAX_LEAF_CHARS) throw new RaptorTreeError("too_large");
    const idValue = own(doc, "id");
    if (idValue !== undefined && (typeof idValue !== "string" || idValue.length < 1)) invalid();
    const metadata = own(doc, "metadata");
    if (metadata !== undefined && (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))) invalid();
    const copy = copyMetadata(metadata ?? {});
    const id = (idValue as string | undefined) ?? `leaf:${sha256Hex(text).slice(0, 16)}`;
    if (seen.has(id)) invalid();
    seen.add(id);
    return { id, text, metadata: copy };
  });
  return leaves;
}

/**
 * Build a RAPTOR summary tree over `docs`: embed the chunks, cluster them, summarize each cluster with the model,
 * then repeat on the summaries until one root remains or `maxLevels` is reached.
 *
 * Clustering is deterministic bisecting 2-means on cosine distance (not the paper's UMAP and Gaussian mixture).
 * The model sees only chunk and summary text; metadata stays out. There is no write, send or exec path: only the model
 * and the embedder are called, and the result is plain data. To persist it, pass {@link raptorTreeDocs} to a vector
 * store. Failures are {@link RaptorTreeError}s with no payload.
 */
export async function buildRaptorTree(docs: readonly Doc[], input: BuildRaptorTreeOptions): Promise<BuildRaptorTreeResult> {
  const signalOption = own(input, "signal");
  if (signalOption !== undefined && !(signalOption instanceof AbortSignal)) invalid();
  const signal = signalOption;
  const provider = own(input, "model");
  if (provider === null || typeof provider !== "object") invalid();
  const generate = ownField(provider, "generate");
  if (typeof generate !== "function") invalid();
  const modelOption = own(input, "modelId");
  const modelFallback = ownField(provider, "id");
  const modelId = modelOption === undefined ? modelFallback : modelOption;
  if (typeof modelId !== "string" || modelId.length < 1 || modelId === "__proto__") invalid();
  const embedder = readEmbedder(own(input, "embedder"));
  const clusterSize = integer(own(input, "clusterSize"), 10, 2, 50);
  const maxLevels = integer(own(input, "maxLevels"), 3, 1, 6);
  const maxIterations = integer(own(input, "maxIterations"), 10, 1, 50);
  const maxSummaryInputChars = integer(own(input, "maxSummaryInputChars"), 24_000, 1000, 200_000);
  const maxSummaryChars = integer(own(input, "maxSummaryChars"), 2000, 50, 10_000);
  const maxCalls = integer(own(input, "maxCalls"), 1000, 1, 10_000);
  const concurrency = integer(own(input, "concurrency"), 4, 1, 16);
  const leaves = readLeaves(docs);
  if (isAborted(signal)) throw aborted("embed");

  const nodes: RaptorNode[] = [];
  const vectors = await embedAll(embedder, leaves.map(leaf => leaf.text), "document", signal, 0);
  leaves.forEach((leaf, index) => {
    nodes.push({ id: leaf.id, level: 0, text: leaf.text, vector: vectors[index]!, children: [], sourceIds: [leaf.id], metadata: leaf.metadata });
  });

  const usage: Record<string, number> = {};
  let calls = 0;
  let truncatedClusters = 0;
  let current: RaptorNode[] = [...nodes];
  let level = 0;
  while (current.length > 1 && level < maxLevels) {
    level += 1;
    const here = level;
    if (isAborted(signal)) throw aborted("cluster", here, calls);
    const groups = cluster(current.map(node => node.vector), clusterSize, maxIterations, embedder.dimensions, signal);
    const internal = new AbortController();
    const stop = signal === undefined ? internal.signal : AbortSignal.any([signal, internal.signal]);
    const summaries = new Array<string>(groups.length);
    let failure: RaptorTreeError | undefined;
    let next = 0;
    const fail = (error: RaptorTreeError): void => {
      failure ??= error;
      internal.abort();
    };
    const run = async (index: number): Promise<void> => {
      if (stop.aborted) return;
      if (calls >= maxCalls) { fail(new RaptorTreeError("max_calls", "summarize", here, calls)); return; }
      let context = groups[index]!.map(member => current[member]!.text).join(SEPARATOR);
      if (context.length > maxSummaryInputChars) { context = cap(context, maxSummaryInputChars); truncatedClusters += 1; }
      calls += 1;
      const request: ModelRequest = {
        agent: { id: "omega-raptor-tree", name: "RAPTOR tree", instructions: "", model: modelId },
        messages: [{ role: "user", content: RAPTOR_SUMMARY_PROMPT.replace("{context}", () => context) }],
        tools: [],
        modalities: ["text"],
        signal: stop
      };
      let response: unknown;
      try {
        const work = new Promise<unknown>(resolve => { resolve(Reflect.apply(generate, provider, [request])); });
        response = await promiseWithAbort(work, stop, () => aborted("summarize", here, calls));
      } catch {
        if (!stop.aborted) fail(new RaptorTreeError("model_failed", "summarize", here, calls));
        return;
      }
      if (stop.aborted) return;
      addUsage(usage, response);
      const reply = replyText(response);
      if (reply === undefined || reply.length > MAX_REPLY_CHARS) { fail(new RaptorTreeError("invalid_output", "summarize", here, calls)); return; }
      const summary = cap(reply.trim(), maxSummaryChars).trim();
      if (summary.length === 0) { fail(new RaptorTreeError("invalid_output", "summarize", here, calls)); return; }
      summaries[index] = summary;
    };
    const worker = async (): Promise<void> => {
      while (!stop.aborted && next < groups.length) await run(next++);
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, groups.length) }, worker));
    if (failure !== undefined) throw failure;
    if (isAborted(signal)) throw aborted("summarize", here, calls);

    const vectorsAbove = await embedAll(embedder, summaries, "document", signal, here);
    const created = groups.map((members, index): RaptorNode => {
      const children = members.map(member => current[member]!.id);
      const sourceIds: string[] = [];
      for (const member of members) sourceIds.push(...current[member]!.sourceIds);
      return {
        id: `raptor:${sha256Hex(canonicalJson([here, children])).slice(0, 16)}`,
        level: here, text: summaries[index]!, vector: vectorsAbove[index]!, children, sourceIds, metadata: {}
      };
    });
    nodes.push(...created);
    current = created;
  }
  return {
    tree: { version: 1, dimensions: embedder.dimensions, levels: level + 1, nodes, rootIds: current.map(node => node.id) },
    calls,
    usage: usage as ModelUsage,
    truncatedClusters
  };
}

/**
 * Each node of `tree` as a {@link Doc}, ready for any `VectorStore.addDocuments`. Vectors are not included.
 * Throws a {@link RaptorTreeError} with code `invalid_option` for a malformed tree.
 */
export function raptorTreeDocs(tree: RaptorTree): Doc[] {
  return checkTree(tree).nodes.map(node => ({
    id: node.id,
    pageContent: node.text,
    metadata: {
      ...structuredClone(node.metadata),
      raptor_level: node.level,
      raptor_node_id: node.id,
      raptor_children: [...node.children],
      raptor_source_ids: [...node.sourceIds]
    }
  }));
}

/** An array of strings, read by own index. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) invalid();
  const list: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = Object.hasOwn(value, index) ? (value[index] as unknown) : undefined;
    if (typeof item !== "string") invalid();
    list.push(item);
  }
  return list;
}

/**
 * Check a stored tree and return normalized copies of its nodes. Ids are unique, every child sits on a lower level
 * than its parent (so the graph has no cycles), and vectors hold finite numbers. Anything else is `invalid_option`.
 */
function checkTree(tree: unknown): { nodes: RaptorNode[]; byId: Map<string, RaptorNode>; rootIds: string[]; dimensions: number; topLevel: number } {
  if (tree === null || typeof tree !== "object") invalid();
  if (own(tree, "version") !== 1) invalid();
  const dimensions = own(tree, "dimensions");
  const list = own(tree, "nodes");
  if (typeof dimensions !== "number" || !Number.isSafeInteger(dimensions) || dimensions < 1) invalid();
  if (!Array.isArray(list)) invalid();
  const rootIds = stringList(own(tree, "rootIds"));
  const nodes: RaptorNode[] = [];
  const byId = new Map<string, RaptorNode>();
  let topLevel = 0;
  for (let index = 0; index < list.length; index += 1) {
    const node = Object.hasOwn(list, index) ? (list[index] as unknown) : undefined;
    const id = own(node, "id");
    const level = own(node, "level");
    const text = own(node, "text");
    const vectorValue = own(node, "vector");
    const metadataValue = own(node, "metadata");
    if (typeof id !== "string" || byId.has(id) || typeof text !== "string") invalid();
    if (typeof level !== "number" || !Number.isSafeInteger(level) || level < 0) invalid();
    if (!Array.isArray(vectorValue) || vectorValue.length !== dimensions) invalid();
    const vector: number[] = [];
    for (let axis = 0; axis < dimensions; axis += 1) {
      const value = Object.hasOwn(vectorValue, axis) ? (vectorValue[axis] as unknown) : undefined;
      if (typeof value !== "number" || !Number.isFinite(value)) invalid();
      vector.push(value);
    }
    if (metadataValue === null || typeof metadataValue !== "object" || Array.isArray(metadataValue)) invalid();
    const checked: RaptorNode = {
      id, level, text, vector,
      children: stringList(own(node, "children")),
      sourceIds: stringList(own(node, "sourceIds")),
      metadata: copyMetadata(metadataValue)
    };
    nodes.push(checked);
    byId.set(id, checked);
    if (level > topLevel) topLevel = level;
  }
  for (const node of nodes) {
    for (const child of node.children) {
      const below = byId.get(child);
      if (below === undefined || below.level >= node.level) invalid();
    }
  }
  for (const root of rootIds) if (!byId.has(root)) invalid();
  return { nodes, byId, rootIds, dimensions, topLevel };
}

/**
 * A retriever over `tree`: `"collapsed"` scores every node by cosine similarity and returns the top `k`;
 * `"tree_traversal"` scores the roots, keeps the top `branchK`, scores their children, and so on down to the
 * leaves, then returns every kept node, highest score first (ties: higher level, then node order), cut to `k`.
 * Throws a {@link RaptorTreeError} with code `invalid_option` for a bad option or a malformed tree, and a `TypeError`
 * when `includeLeafMetadata` is not `true` or `false`.
 */
export function createRaptorRetriever(tree: RaptorTree, input: RaptorRetrieverOptions): RaptorRetriever {
  const embedder = readEmbedder(own(input, "embedder"));
  const modeOption = own(input, "mode");
  if (modeOption !== undefined && modeOption !== "collapsed" && modeOption !== "tree_traversal") invalid();
  const mode: RaptorRetrieveMode = modeOption ?? "collapsed";
  const k = integer(own(input, "k"), 5, 1, 100);
  const branchK = integer(own(input, "branchK"), 3, 1, 20);
  const includeValue = own(input, "includeLeafMetadata");
  if (includeValue !== undefined && includeValue !== true && includeValue !== false) throw new TypeError("createRaptorRetriever: includeLeafMetadata must be true or false.");
  const includeLeafMetadata = includeValue !== false;
  const { nodes, byId, rootIds, dimensions, topLevel } = checkTree(tree);
  if (dimensions !== embedder.dimensions) invalid();
  const order = new Map(nodes.map((node, index) => [node, index] as const));

  const toDoc = (node: RaptorNode, score: number): Doc => {
    const metadata: Record<string, unknown> = {};
    if (node.level === 0 && includeLeafMetadata) {
      for (const [key, value] of Object.entries(node.metadata)) setOwn(metadata, key, structuredClone(value));
    }
    setOwn(metadata, "raptor_level", node.level);
    setOwn(metadata, "raptor_node_id", node.id);
    setOwn(metadata, "raptor_source_ids", [...node.sourceIds]);
    setOwn(metadata, "raptor_score", score);
    return { id: node.id, pageContent: node.text, metadata };
  };

  return {
    async invoke(query: string, call?: { signal?: AbortSignal }): Promise<Doc[]> {
      if (typeof query !== "string" || query.length < 1 || query.length > MAX_QUERY_CHARS) throw new RaptorTreeError("invalid_option", "retrieve");
      const signalValue = call === undefined ? undefined : own(call, "signal");
      if (signalValue !== undefined && !(signalValue instanceof AbortSignal)) throw new RaptorTreeError("invalid_option", "retrieve");
      if (isAborted(signalValue)) throw aborted("retrieve");
      let embedded: number[][];
      try {
        embedded = await embedAll(embedder, [query], "query", signalValue);
      } catch (error) {
        throw error instanceof RaptorTreeError ? new RaptorTreeError(error.code, "retrieve") : error;
      }
      const queryVector = embedded[0]!;
      const score = (node: RaptorNode): number => cosine(queryVector, node.vector);
      const rank = (list: readonly RaptorNode[]): { node: RaptorNode; score: number }[] =>
        list.map(node => ({ node, score: score(node) })).sort((a, b) => b.score - a.score || order.get(a.node)! - order.get(b.node)!);

      if (mode === "collapsed") return rank(nodes).slice(0, k).map(entry => toDoc(entry.node, entry.score));

      const kept: { node: RaptorNode; score: number }[] = [];
      let frontier: RaptorNode[] = rootIds.map(id => byId.get(id)!);
      // Children sit on lower levels, so the walk ends within topLevel + 1 rounds; the cap is a backstop.
      for (let round = 0; frontier.length > 0 && round <= topLevel; round += 1) {
        const top = rank(frontier).slice(0, branchK);
        kept.push(...top);
        const seen = new Set<RaptorNode>();
        for (const entry of top) for (const child of entry.node.children) seen.add(byId.get(child)!);
        frontier = [...seen];
      }
      kept.sort((a, b) => b.score - a.score || b.node.level - a.node.level || order.get(a.node)! - order.get(b.node)!);
      return kept.slice(0, k).map(entry => toDoc(entry.node, entry.score));
    }
  };
}
