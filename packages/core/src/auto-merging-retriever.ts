import { createId } from "./id.js";
import { ownField } from "./own-fields.js";
import { InMemoryParentDocStore, type ParentDocStore } from "./parent-document-retriever.js";
import { splitTextRecursive } from "./text-splitters.js";
import type { Doc, VectorStore } from "./vector-store.js";
import { traceInvoke } from "./retriever-tracing.js";

/** Why an auto-merging retriever call was refused. */
export type AutoMergingRetrieverErrorCode = "invalid_options" | "missing_parent";

/** Typed error with a fixed message; it never carries document text or caller values. */
export class AutoMergingRetrieverError extends Error {
  /** Machine-readable reason. */
  readonly code: AutoMergingRetrieverErrorCode;
  /** Creates the error for a reason code. */
  constructor(code: AutoMergingRetrieverErrorCode, message?: string) {
    super(message ?? (code === "invalid_options" ? "invalid auto-merging retriever options" : "parent chunk is missing"));
    this.name = "AutoMergingRetrieverError";
    this.code = code;
  }
}

const MIN_CHUNK_SIZE = 16;
const MAX_LEVELS = 4;
const MAX_K = 100;
/** Most characters one document may hold; longer text is `invalid_options`, checked before any splitting. */
const MAX_DOCUMENT_CHARS = 1_000_000;
/** Most chunks (every level) one split or `addDocuments` call may make; the split stops at the first excess. */
const MAX_CHUNKS_PER_CALL = 10_000;

/** A chunk of one level; metadata holds `level`, `childIds`, and `parentId` for every chunk below the top level. */
export type HierarchicalChunk = Doc & { id: string };

/** Options for {@link splitHierarchical}. */
export interface SplitHierarchicalOptions {
  /** Chunk sizes from the largest level to the smallest: two to four whole numbers, strictly decreasing, each at least 16. */
  chunkSizes: number[];
  /** Overlap used by the default splitter inside each level; defaults to 0 and must be below the smallest size. */
  chunkOverlap?: number;
  /** Replaces the default recursive splitter. It must return nonempty pieces that are substrings of `text`. */
  splitter?: (text: string, size: number) => string[];
}

/** Reported when a merge could not happen; never thrown mid-query. */
export interface AutoMergingDiagnostic {
  /** Always "missing_parent": the doc store does not hold this parent, so its children were kept as they are. */
  code: "missing_parent";
  /** Id of the parent that could not be read. */
  parentId: string;
  /** Ids of the retrieved chunks that stayed unmerged. */
  childIds: string[];
}

/** Options for {@link createAutoMergingRetriever}. */
export interface AutoMergingRetrieverOptions {
  /** Vector store that indexes the leaf chunks only. */
  vectorStore: VectorStore;
  /** Store for every non-leaf chunk; defaults to a new InMemoryParentDocStore. */
  docStore?: ParentDocStore;
  /** Chunk sizes from largest to smallest; see {@link SplitHierarchicalOptions.chunkSizes}. */
  chunkSizes: number[];
  /** Overlap used by the default splitter; defaults to 0. */
  chunkOverlap?: number;
  /** Replaces the default recursive splitter; see {@link SplitHierarchicalOptions.splitter}. */
  splitter?: (text: string, size: number) => string[];
  /** Children are replaced by their parent when retrieved/total is strictly greater than this value, in (0, 1]; defaults to 0.5. A value of 1 therefore never merges. */
  mergeRatio?: number;
  /** Number of leaves searched, 1 to 100; defaults to 6. At most this many results come back. */
  k?: number;
  /** Most merge passes per query, 0 to levels - 1; defaults to levels - 1. */
  maxMergeRounds?: number;
  /** Called synchronously when a parent is missing from the doc store. */
  diagnostics?: (event: AutoMergingDiagnostic) => void;
}

/** A mutable hierarchical index that returns retrieved leaves, merged upward into their parents when enough siblings match. */
export interface AutoMergingRetriever {
  /** Splits, indexes and stores documents; resolves to the top-level chunk ids, which {@link deleteDocuments} accepts. `ids` names the source documents. */
  addDocuments(docs: Doc[], options?: { ids?: string[] }): Promise<string[]>;
  /** Removes the top-level chunks and every chunk below them that this instance indexed. */
  deleteDocuments(ids: string[]): Promise<void>;
  /** Returns merged and unmerged chunks, best score first, at most k. */
  invoke(query: string): Promise<Doc[]>;
}

function invalid(): never {
  throw new AutoMergingRetrieverError("invalid_options");
}
function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  return Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}
function items(value: unknown): unknown[] {
  if (!Array.isArray(value)) invalid();
  return Array.from({ length: value.length }, (_, i) => {
    if (!Object.hasOwn(value, i)) invalid();
    return ownField(value, String(i));
  });
}
function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) invalid();
  return value;
}
function sizesOf(value: unknown): number[] {
  const sizes = items(value);
  if (sizes.length < 2 || sizes.length > MAX_LEVELS) invalid();
  let previous = Number.POSITIVE_INFINITY;
  for (const size of sizes) {
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < MIN_CHUNK_SIZE || size >= previous) invalid();
    previous = size;
  }
  return sizes as number[];
}
function overlapOf(value: unknown, smallest: number): number {
  const overlap = value ?? 0;
  if (typeof overlap !== "number" || !Number.isSafeInteger(overlap) || overlap < 0 || overlap >= smallest) invalid();
  return overlap;
}
function splitterOf(value: unknown): ((text: string, size: number) => string[]) | undefined {
  if (value !== undefined && typeof value !== "function") invalid();
  return value as ((text: string, size: number) => string[]) | undefined;
}
function method<T extends object, K extends keyof T>(target: T, key: K): T[K] {
  const value = ownField(target, key);
  if (typeof value !== "function") invalid();
  return ((...args: unknown[]) => Reflect.apply(value, target, args)) as T[K];
}
function metadataOf(doc: unknown): Record<string, unknown> {
  const metadata = own(doc, "metadata");
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) invalid();
  return metadata as Record<string, unknown>;
}
function stringList(value: unknown): string[] {
  return Array.isArray(value) ? items(value).filter((entry): entry is string => typeof entry === "string") : [];
}

function pieces(parent: string, size: number, overlap: number, splitter: SplitHierarchicalOptions["splitter"]): string[] {
  const parts = splitter ? items(splitter(parent, size)) : splitTextRecursive(parent, { chunkSize: size, chunkOverlap: overlap });
  if (parts.length === 0) invalid();
  for (const part of parts) if (typeof part !== "string" || part.length === 0 || !parent.includes(part)) invalid();
  return parts as string[];
}

function cloneable<T>(value: T): T {
  try { return structuredClone(value); } catch { throw new AutoMergingRetrieverError("invalid_options", "metadata must be cloneable."); }
}

/** Chunks plus the source id of each top-level chunk, so callers never re-derive a source from id text. */
interface Split { chunks: HierarchicalChunk[]; rootSource: Map<string, string> }

function split(docs: unknown, options: unknown, sourceIds: readonly (string | undefined)[] = []): Split {
  const sizes = sizesOf(own(options, "chunkSizes"));
  const overlap = overlapOf(own(options, "chunkOverlap"), sizes[sizes.length - 1]!);
  const splitter = splitterOf(own(options, "splitter"));
  const chunks: HierarchicalChunk[] = [];
  const rootSource = new Map<string, string>();
  const sources = items(docs);
  for (const source of sources) {
    const length = own(source, "pageContent");
    if (typeof length === "string" && length.length > MAX_DOCUMENT_CHARS) invalid();
  }
  sources.forEach((source, index) => {
    const content = own(source, "pageContent");
    if (typeof content !== "string") invalid();
    const sourceMetadata = cloneable(metadataOf(source));
    const sourceId = sourceIds[index] ?? (own(source, "id") === undefined ? `doc${index}` : text(own(source, "id")));
    let level: HierarchicalChunk[] = [];
    for (let depth = 0; depth < sizes.length; depth += 1) {
      const next: HierarchicalChunk[] = [];
      const parents: (HierarchicalChunk | undefined)[] = depth === 0 ? [undefined] : level;
      for (const parent of parents) {
        const parts = depth === 0 ? (content.trim().length === 0 ? [] : pieces(content, sizes[0]!, overlap, splitter)) : pieces(parent!.pageContent, sizes[depth]!, overlap, splitter);
        for (const part of parts) {
          const chunk: HierarchicalChunk = {
            id: `${sourceId}:L${depth}:${next.length}`,
            pageContent: part,
            metadata: { ...cloneable(sourceMetadata), level: depth, ...(parent ? { parentId: parent.id } : {}), childIds: [] }
          };
          if (parent) (parent.metadata.childIds as string[]).push(chunk.id);
          else rootSource.set(chunk.id, sourceId);
          next.push(chunk);
          if (chunks.length + next.length > MAX_CHUNKS_PER_CALL) invalid();
        }
      }
      chunks.push(...next);
      level = next;
    }
  });
  // Level-major within each source: all of a document's top chunks first, then its next level, and so on.
  return { chunks, rootSource };
}

/**
 * Splits documents into nested chunk levels. Each chunk gets a deterministic id
 * `<source id>:L<level>:<position>` (source id is the document's own id, or `doc<index>`), and metadata
 * `{ ...source metadata, level, parentId?, childIds }`. Every chunk's text is contained in its parent's text.
 * Only own properties of the inputs and options are read. At most four levels, each at least 16 long.
 */
export function splitHierarchical(docs: Doc[], options: SplitHierarchicalOptions): HierarchicalChunk[] {
  return split(docs, options).chunks;
}

/** The chunks that have no children: the smallest level, which is what the retriever embeds. */
export function leafChunks(chunks: readonly HierarchicalChunk[]): HierarchicalChunk[] {
  return chunks.filter(chunk => stringList(chunk.metadata.childIds).length === 0);
}

interface Candidate {
  doc: Doc;
  score: number;
  order: number;
  from: string[];
}

/**
 * Index only the smallest chunks, and when more than `mergeRatio` of one parent's children match a query,
 * return that parent instead of its children (repeating upward for at most `maxMergeRounds` passes).
 * Retrieved results carry `metadata.merged` and `metadata.mergedFrom` (the ids of the chunks they replaced);
 * a merged chunk scores as its best child. Results are deduplicated, ordered by score then first hit, and at most k.
 *
 * A parent missing from the doc store keeps its children and is reported through `diagnostics`; the query never throws for it.
 * Calls are serialized per instance. Tracking of what was indexed (needed by deleteDocuments) is process-local.
 * Re-adding a top-level id replaces the chunks this instance indexed under it. Non-transactional external stores
 * can be left partially written by a failing call.
 */
export function createAutoMergingRetriever(options: AutoMergingRetrieverOptions): AutoMergingRetriever {
  const vectorStore = own(options, "vectorStore") as VectorStore;
  if (vectorStore === null || typeof vectorStore !== "object") invalid();
  const docStore = (own(options, "docStore") ?? new InMemoryParentDocStore()) as ParentDocStore;
  const sizes = sizesOf(own(options, "chunkSizes"));
  const splitOptions = { chunkSizes: sizes, chunkOverlap: overlapOf(own(options, "chunkOverlap"), sizes[sizes.length - 1]!), splitter: splitterOf(own(options, "splitter")) };
  const mergeRatio = own(options, "mergeRatio") ?? 0.5;
  if (typeof mergeRatio !== "number" || !(mergeRatio > 0 && mergeRatio <= 1)) invalid();
  const k = own(options, "k") ?? 6;
  if (typeof k !== "number" || !Number.isSafeInteger(k) || k < 1 || k > MAX_K) invalid();
  const rounds = own(options, "maxMergeRounds") ?? sizes.length - 1;
  if (typeof rounds !== "number" || !Number.isSafeInteger(rounds) || rounds < 0 || rounds > sizes.length - 1) invalid();
  const diagnostics = own(options, "diagnostics");
  if (diagnostics !== undefined && typeof diagnostics !== "function") invalid();
  const add = method(vectorStore, "addDocuments");
  const remove = method(vectorStore, "delete");
  const search = method(vectorStore, "similaritySearchWithScore");
  const get = method(docStore, "mget");
  const set = method(docStore, "mset");
  const drop = method(docStore, "mdelete");
  const tracked = new Map<string, { leaves: string[]; parents: string[] }>();
  const sourceRoots = new Map<string, string[]>();
  let pending: Promise<unknown> = Promise.resolve();
  function queue<T>(operation: () => Promise<T>): Promise<T> {
    const next = pending.then(operation);
    pending = next.catch(() => undefined);
    return next;
  }
  async function forget(rootIds: string[]): Promise<void> {
    const leaves = rootIds.flatMap(id => tracked.get(id)?.leaves ?? []);
    const parents = rootIds.flatMap(id => tracked.get(id)?.parents ?? []);
    if (leaves.length) await remove(leaves);
    if (parents.length) await drop(parents);
    for (const id of rootIds) tracked.delete(id);
    for (const [source, list] of sourceRoots) sourceRoots.set(source, list.filter(id => !rootIds.includes(id)));
  }
  return traceInvoke({
    async addDocuments(docs, addOptions = {}) {
      const supplied = own(addOptions, "ids");
      const explicit = supplied === undefined ? undefined : items(supplied).map(text);
      const sources = items(docs);
      if (explicit && explicit.length !== sources.length) invalid();
      const sourceIds = sources.map((source, i) => explicit?.[i] ?? (own(source, "id") === undefined ? createId("doc") : text(own(source, "id"))));
      if (new Set(sourceIds).size !== sourceIds.length) invalid();
      const { chunks, rootSource } = split(sources, splitOptions, sourceIds);
      return queue(async () => {
        const leaves = leafChunks(chunks);
        const leafIds = new Set(leaves.map(chunk => chunk.id));
        const parents = chunks.filter(chunk => !leafIds.has(chunk.id));
        const roots = chunks.filter(chunk => chunk.metadata.level === 0).map(chunk => chunk.id);
        // Replace first so a re-added source never leaves stale chunks behind.
        await forget(sourceIds.flatMap(id => sourceRoots.get(id) ?? []));
        if (leaves.length) {
          const stored = await add(leaves.map(chunk => structuredClone(chunk)), { ids: leaves.map(chunk => chunk.id) });
          if (items(stored).length !== leaves.length) invalid();
        }
        if (parents.length) await set(parents.map(chunk => [chunk.id, structuredClone(chunk)] as [string, Doc]));
        const parentOf = new Map(chunks.map(chunk => [chunk.id, chunk.metadata.parentId as string | undefined]));
        const rootOf = (id: string): string => {
          let current = id;
          for (let up = parentOf.get(current); up !== undefined; up = parentOf.get(current)) current = up;
          return current;
        };
        for (const root of roots) tracked.set(root, { leaves: [], parents: [] });
        for (const chunk of chunks) tracked.get(rootOf(chunk.id))![leafIds.has(chunk.id) ? "leaves" : "parents"].push(chunk.id);
        sourceIds.forEach(id => sourceRoots.set(id, []));
        for (const root of roots) sourceRoots.get(rootSource.get(root)!)!.push(root);
        return roots;
      });
    },
    async deleteDocuments(ids) {
      const roots = items(ids).map(text);
      return queue(() => forget(roots));
    },
    async invoke(query) {
      if (typeof query !== "string") invalid();
      return queue(async () => {
        const hits = items(await search(query, k));
        let current = new Map<string, Candidate>();
        hits.forEach((hit, order) => {
          const pair = items(hit);
          const doc = pair[0] as Doc;
          const id = own(doc, "id");
          if (typeof id !== "string" || typeof pair[1] !== "number" || current.has(id)) return;
          current.set(id, { doc: structuredClone(doc), score: pair[1], order, from: [] });
        });
        const reported = new Set<string>();
        for (let round = 0; round < rounds; round += 1) {
          const groups = new Map<string, Candidate[]>();
          for (const candidate of current.values()) {
            const parentId = metadataOf(candidate.doc).parentId;
            if (typeof parentId === "string") groups.set(parentId, [...(groups.get(parentId) ?? []), candidate]);
          }
          if (groups.size === 0) break;
          const parentIds = [...groups.keys()];
          const found = items(await get(parentIds));
          if (found.length !== parentIds.length) invalid();
          const next = new Map(current);
          let merged = false;
          parentIds.forEach((parentId, i) => {
            const children = groups.get(parentId)!;
            const parent = found[i] as Doc | undefined;
            if (parent === undefined) {
              if (!reported.has(parentId) && typeof diagnostics === "function") diagnostics({ code: "missing_parent", parentId, childIds: children.map(child => child.doc.id!) });
              reported.add(parentId);
              return;
            }
            const total = stringList(metadataOf(parent).childIds).length;
            if (total === 0 || children.length / total <= mergeRatio) return;
            for (const child of children) next.delete(child.doc.id!);
            next.set(parentId, {
              doc: structuredClone({ ...parent, id: parentId }),
              score: Math.max(...children.map(child => child.score)),
              order: Math.min(...children.map(child => child.order)),
              from: children.map(child => child.doc.id!)
            });
            merged = true;
          });
          current = next;
          if (!merged) break;
        }
        return [...current.values()]
          .sort((a, b) => b.score - a.score || a.order - b.order)
          .map(({ doc, from }) => ({ ...doc, metadata: { ...doc.metadata, merged: from.length > 0, mergedFrom: from } }));
      });
    }
  }, "auto_merging", { k });
}
