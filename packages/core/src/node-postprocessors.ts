import type { DocumentCompressor, RetrieverDocument } from "./compression-retriever.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";

/** Where a chunk sits: the source it came from and its zero-based position in that source. */
export interface ChunkPosition {
  sourceId: string;
  chunkIndex: number;
}

/** Finds chunks by position. `get` returns a chunk or `undefined` when the source has no chunk at that index. */
export interface DocumentLookup {
  /** The chunk at `chunkIndex` of `sourceId`, or `undefined`. May be asynchronous. */
  get(sourceId: string, chunkIndex: number): Promise<RetrieverDocument | undefined> | RetrieverDocument | undefined;
  /** Optional: the position of a retrieved chunk that carries no `metadata.sourceId` and `metadata.chunkIndex`. */
  locate?(doc: RetrieverDocument): ChunkPosition | undefined;
}

/** Options for {@link keywordFilter}. At least one of `required` and `exclude` must hold a keyword. */
export interface KeywordFilterOptions {
  /** A document must contain every one of these keywords. */
  required?: string[];
  /** A document must contain none of these keywords. */
  exclude?: string[];
  /** Match letter case exactly. Defaults to false. */
  caseSensitive?: boolean;
}

/** Which neighbors {@link neighborExpander} adds. */
export type NeighborMode = "next" | "previous" | "both";

/** Options for {@link neighborExpander}. */
export interface NeighborExpanderOptions {
  /** Finds the neighboring chunks. */
  store: DocumentLookup;
  /** How many chunks to add on each requested side of a hit, from 0 to 100. Defaults to 1. */
  numNodes?: number;
  /** Add the following chunks, the preceding chunks, or both. Defaults to "next". */
  mode?: NeighborMode;
}

/** Options for {@link createInMemoryDocumentLookup}. */
export interface InMemoryDocumentLookupOptions {
  /**
   * Derive `sourceId` and `chunkIndex` from the order of the array instead of reading them from metadata.
   * Chunks are grouped by `metadata[sourceKey]`, and the position is the order within the group. The returned
   * lookup then also implements `locate`, matching a retrieved chunk by `id`, or by source and text. Defaults to false.
   */
  deriveFromOrder?: boolean;
  /** The metadata field that names a chunk's source when `deriveFromOrder` is set. Defaults to "source". */
  sourceKey?: string;
}

const MAX_NUM_NODES = 100;
const NEIGHBOR_MODES: readonly NeighborMode[] = ["next", "previous", "both"];

function object(value: unknown, label: string): asserts value is object {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
}

function list(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  return Array.from({ length: value.length }, (_, index) => {
    if (!Object.hasOwn(value, index)) throw new TypeError(`${label} must not have holes`);
    return value[index] as unknown;
  });
}

function flag(value: unknown, label: string): boolean {
  if (value !== undefined && typeof value !== "boolean") throw new TypeError(`${label} must be a boolean`);
  return value === true;
}

function keywords(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  return list(value, label).map((item) => {
    if (typeof item !== "string" || item.length === 0) throw new TypeError(`${label} must hold nonempty strings`);
    return item;
  });
}

function documents(value: unknown, label: string): RetrieverDocument[] {
  return list(value, label).map((item, index) => {
    object(item, `${label}[${index}]`);
    const pageContent: unknown = ownField(item, "pageContent");
    const metadata: unknown = ownField(item, "metadata");
    const id: unknown = ownField(item, "id");
    if (typeof pageContent !== "string") throw new TypeError(`${label}[${index}].pageContent must be a string`);
    if (metadata !== undefined) object(metadata, `${label}[${index}].metadata`);
    if (id !== undefined && typeof id !== "string") throw new TypeError(`${label}[${index}].id must be a string`);
    return { ...(id === undefined ? {} : { id }), pageContent, metadata: { ...(metadata as Record<string, unknown> | undefined) } };
  });
}

function copy(doc: RetrieverDocument): RetrieverDocument {
  return { ...(doc.id === undefined ? {} : { id: doc.id }), pageContent: doc.pageContent, metadata: { ...doc.metadata } };
}

const WORD = "[\\p{L}\\p{M}\\p{N}_]";

/** A matcher for one keyword as a whole word (or phrase), with every keyword character taken literally. */
function wholeWord(keyword: string, caseSensitive: boolean): RegExp {
  const literal = regExpReplace(keyword, /[\\^$.*+?()[\]{}|/]/gu, "\\$&");
  return new RegExp(`(?<!${WORD})${literal}(?!${WORD})`, caseSensitive ? "u" : "iu");
}

/**
 * Keeps the documents that contain every `required` keyword and none of the `exclude` keywords, in their
 * original order. A keyword matches as a whole word, so `cat` does not match `category`; a keyword with spaces
 * matches that exact phrase. Matching ignores letter case unless `caseSensitive` is true. The result can be empty.
 * Use it in `createQueryEngine({ postprocessors })` or a contextual compression retriever.
 *
 * @example
 * const filter = keywordFilter({ required: ["refund"], exclude: ["draft"] });
 */
export function keywordFilter(options: KeywordFilterOptions): DocumentCompressor {
  object(options, "options");
  const required = keywords(ownField(options, "required"), "required");
  const exclude = keywords(ownField(options, "exclude"), "exclude");
  if (required.length === 0 && exclude.length === 0) throw new TypeError("options must give at least one keyword in required or exclude");
  const caseSensitive = flag(ownField(options, "caseSensitive"), "caseSensitive");
  const needs = required.map((keyword) => wholeWord(keyword, caseSensitive));
  const bans = exclude.map((keyword) => wholeWord(keyword, caseSensitive));
  return {
    compress: async (docs) => {
      documents(docs, "docs");
      return docs.filter((doc) => needs.every((pattern) => regExpTest(pattern, doc.pageContent)) && !bans.some((pattern) => regExpTest(pattern, doc.pageContent)));
    }
  };
}

function position(sourceId: unknown, chunkIndex: unknown): ChunkPosition | undefined {
  return typeof sourceId === "string" && sourceId.length > 0 && typeof chunkIndex === "number" && Number.isSafeInteger(chunkIndex) && chunkIndex >= 0
    ? { sourceId, chunkIndex }
    : undefined;
}

// Length-prefixed so two different positions never share a key.
const textKey = (source: string, text: string): string => `${source.length}:${source}:${text}`;
const keyOf = ({ sourceId, chunkIndex }: ChunkPosition): string => textKey(sourceId, String(chunkIndex));

/**
 * A lookup over a fixed array of chunks. By default each chunk carries `metadata.sourceId` and `metadata.chunkIndex`;
 * with `deriveFromOrder` the positions come from the order of the array within each source instead. The lookup
 * copies its input and returns copies, so later changes on either side do not reach the other.
 *
 * @example
 * const store = createInMemoryDocumentLookup(chunks, { deriveFromOrder: true, sourceKey: "path" });
 */
export function createInMemoryDocumentLookup(chunks: RetrieverDocument[], options: InMemoryDocumentLookupOptions = {}): DocumentLookup {
  const input = documents(chunks, "documents");
  object(options, "options");
  const derive = flag(ownField(options, "deriveFromOrder"), "deriveFromOrder");
  const keyValue: unknown = ownField(options, "sourceKey");
  if (keyValue !== undefined && (typeof keyValue !== "string" || keyValue.length === 0)) throw new TypeError("sourceKey must be a nonempty string");
  const sourceKey = keyValue === undefined ? "source" : keyValue;
  const stored = new Map<string, RetrieverDocument>();
  const byId = new Map<string, ChunkPosition>();
  const byText = new Map<string, ChunkPosition>();
  const counts = new Map<string, number>();
  input.forEach((doc, index) => {
    let at: ChunkPosition | undefined;
    if (derive) {
      const source: unknown = ownField(doc.metadata, sourceKey);
      if (typeof source !== "string") throw new TypeError(`documents[${index}].metadata.${sourceKey} must be a string`);
      const next = counts.get(source) ?? 0;
      counts.set(source, next + 1);
      at = { sourceId: source, chunkIndex: next };
      if (doc.id !== undefined && !byId.has(doc.id)) byId.set(doc.id, at);
      const textAt = textKey(source, doc.pageContent);
      if (!byText.has(textAt)) byText.set(textAt, at);
    } else {
      at = position(ownField(doc.metadata, "sourceId"), ownField(doc.metadata, "chunkIndex"));
      if (at === undefined) throw new TypeError(`documents[${index}].metadata needs a sourceId string and a chunkIndex nonnegative integer`);
      if (stored.has(keyOf(at))) throw new TypeError(`documents[${index}] repeats sourceId and chunkIndex`);
    }
    stored.set(keyOf(at), doc);
  });
  const lookup: DocumentLookup = {
    get: (sourceId, chunkIndex) => {
      const at = position(sourceId, chunkIndex);
      const found = at === undefined ? undefined : stored.get(keyOf(at));
      return found === undefined ? undefined : copy(found);
    }
  };
  if (derive) {
    lookup.locate = (doc) => {
      const id: unknown = ownField(doc, "id");
      if (typeof id === "string" && byId.has(id)) return byId.get(id);
      const metadata: unknown = ownField(doc, "metadata");
      const source: unknown = metadata === null || typeof metadata !== "object" ? undefined : ownField(metadata, sourceKey);
      const text: unknown = ownField(doc, "pageContent");
      return typeof source === "string" && typeof text === "string" ? byText.get(textKey(source, text)) : undefined;
    };
  }
  return lookup;
}

/**
 * Adds the neighboring chunks of each hit, found by `metadata.sourceId` and `metadata.chunkIndex` (or by the
 * store's `locate`). Hits keep their order. Each hit's neighbors are placed around it in chunk order. A chunk
 * that is itself a hit appears at that hit's own turn, and any other chunk that two hits share appears once, at
 * its first position. A side stops at the first missing chunk or the edge of the source. A hit with no usable position
 * passes through unchanged. Neighbors carry only their stored metadata, so put score-based processors before
 * this one. The query engine fails with `postprocess_failed` if the result is longer than `maxSources`.
 *
 * @example
 * const expand = neighborExpander({ store: createInMemoryDocumentLookup(chunks), numNodes: 1, mode: "both" });
 */
export function neighborExpander(options: NeighborExpanderOptions): DocumentCompressor {
  object(options, "options");
  const store: unknown = ownField(options, "store");
  if (store === null || typeof store !== "object") throw new TypeError("store must be a document lookup with a get method");
  const get: unknown = (store as { get?: unknown }).get;
  const locate: unknown = (store as { locate?: unknown }).locate;
  if (typeof get !== "function") throw new TypeError("store must be a document lookup with a get method");
  if (locate !== undefined && typeof locate !== "function") throw new TypeError("store.locate must be a function");
  const numValue: unknown = ownField(options, "numNodes");
  if (numValue !== undefined && (typeof numValue !== "number" || !Number.isSafeInteger(numValue) || numValue < 0 || numValue > MAX_NUM_NODES)) {
    throw new TypeError(`numNodes must be an integer from 0 to ${MAX_NUM_NODES}`);
  }
  const numNodes = numValue === undefined ? 1 : numValue;
  const modeValue: unknown = ownField(options, "mode");
  if (modeValue !== undefined && !NEIGHBOR_MODES.includes(modeValue as NeighborMode)) throw new TypeError(`mode must be ${NEIGHBOR_MODES.join(", ")}`);
  const mode = modeValue === undefined ? "next" : (modeValue as NeighborMode);

  const fetch = async (at: ChunkPosition): Promise<RetrieverDocument | undefined> => {
    const found: unknown = await (get as DocumentLookup["get"]).call(store, at.sourceId, at.chunkIndex);
    if (found === undefined) return undefined;
    return documents([found], "store.get result")[0];
  };
  const find = async (doc: RetrieverDocument): Promise<ChunkPosition | undefined> => {
    const metadata: unknown = ownField(doc, "metadata");
    const own = metadata === null || typeof metadata !== "object" ? undefined : position(ownField(metadata, "sourceId"), ownField(metadata, "chunkIndex"));
    if (own !== undefined || locate === undefined) return own;
    const found: unknown = await (locate as NonNullable<DocumentLookup["locate"]>).call(store, doc);
    if (found === undefined) return undefined;
    const at = found === null || typeof found !== "object" ? undefined : position(ownField(found, "sourceId"), ownField(found, "chunkIndex"));
    if (at === undefined) throw new TypeError("store.locate must return a sourceId string and a chunkIndex nonnegative integer");
    return at;
  };

  return {
    compress: async (docs) => {
      documents(docs, "docs");
      const hits = docs;
      const positions = await Promise.all(hits.map(find));
      const hitAt = new Map<string, RetrieverDocument>();
      positions.forEach((at, index) => { if (at !== undefined && !hitAt.has(keyOf(at))) hitAt.set(keyOf(at), hits[index]!); });
      const seen = new Set<string>();
      const result: RetrieverDocument[] = [];
      const neighbor = async (at: ChunkPosition): Promise<RetrieverDocument | undefined> => hitAt.get(keyOf(at)) ?? await fetch(at);
      for (const [index, hit] of hits.entries()) {
        const at = positions[index];
        if (at === undefined) { result.push(hit); continue; }
        const before: [ChunkPosition, RetrieverDocument][] = [];
        const after: [ChunkPosition, RetrieverDocument][] = [];
        if (mode !== "next") {
          for (let step = 1; step <= numNodes && at.chunkIndex - step >= 0; step++) {
            const where = { sourceId: at.sourceId, chunkIndex: at.chunkIndex - step };
            const found = await neighbor(where);
            if (found === undefined) break;
            before.unshift([where, found]);
          }
        }
        if (mode !== "previous") {
          for (let step = 1; step <= numNodes; step++) {
            const where = { sourceId: at.sourceId, chunkIndex: at.chunkIndex + step };
            const found = await neighbor(where);
            if (found === undefined) break;
            after.push([where, found]);
          }
        }
        const own = keyOf(at);
        for (const [where, doc] of [...before, [at, hit] as [ChunkPosition, RetrieverDocument], ...after]) {
          const key = keyOf(where);
          // Another hit appears at its own turn, so hit order holds; a chunk already placed is not placed again.
          if (seen.has(key) || (key !== own && hitAt.has(key))) continue;
          seen.add(key);
          result.push(doc);
        }
      }
      return result;
    }
  };
}
