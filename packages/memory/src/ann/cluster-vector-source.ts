import { embedTextsBatched, type MemoryEmbedder } from "../embedding.js";
import type { MemoryVectorSearchRequest, MemoryVectorSearchResponse, MemoryVectorSource } from "../memory-vector-capability.js";
import { createClusterIndex } from "./cluster-index.js";

/** Options for {@link createClusterIndexVectorSource}. Read as own data properties only. */
export interface ClusterIndexVectorSourceOptions {
  /** The store's own embedder. The query is embedded as kind "query", exactly as the in-process leg does. */
  readonly embedder: MemoryEmbedder;
  /** Decline (the store runs its in-process leg) below this many admitted ids. Default 2048. */
  readonly minAdmitted?: number;
  /** Matches returned above the gate: max(candidateLimit, request.limit). Default 64. */
  readonly candidateLimit?: number;
  /** Forwarded to `createClusterIndex`. */
  readonly clusterCount?: number;
  /** Forwarded to `createClusterIndex`. */
  readonly iterations?: number;
  /** `MemoryVectorSource.id`; default `embedder.id`. */
  readonly id?: string;
}

/**
 * The source, plus the explicit index maintenance a caller owns (the seam passes ids, never texts). The source
 * cannot see a record's text: the caller must `add()` the record again on EVERY update of it (or `remove()` it),
 * or the source keeps ranking the old vector.
 */
export interface ClusterIndexVectorSource extends MemoryVectorSource {
  /**
   * Index a DOCUMENT vector (the embedder's "document" vector of `memoryRecordEmbeddingText(record)`). Copied.
   * Call it again on every update of the record (the source never sees texts), or `remove()` the id.
   */
  add(id: string, vector: readonly number[]): void;
  /** Drop an id; true when it was indexed. */
  remove(id: string): boolean;
  /** Repartition after bulk ingest; see `createClusterIndex`. */
  rebuild(): void;
  /** Indexed ids. */
  readonly size: number;
  /**
   * The index stats of the latest-started `vectorSearch` (`scanned` member cosines out of `total` admitted indexed
   * ids), copied; `undefined` when that call declined or has not finished. An older call that finishes after a later
   * one started does not replace them. An exhaustive call reports every admitted vector as scanned. Each response
   * also carries its own call's stats as `indexStats`.
   */
  readonly lastSearch: { readonly scanned: number; readonly total: number; readonly clustersVisited: number } | undefined;
  /** Declines (`undefined`) or returns the exact cosine top-k over `request.recordIds`; never rejects. */
  vectorSearch(request: MemoryVectorSearchRequest): Promise<ClusterIndexVectorSearchResponse | undefined>;
}

/** A vector source response plus the index stats of the call that produced it. */
export interface ClusterIndexVectorSearchResponse extends MemoryVectorSearchResponse {
  /** The index stats of the call that produced this response (the same shape as `lastSearch`). */
  readonly indexStats: { readonly scanned: number; readonly total: number; readonly clustersVisited: number };
}

function ownData(value: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}
/** Dense own finite coordinates, read once as own data (as `createClusterIndex` reads them), else undefined. */
function ownCoordinates(vector: unknown): number[] | undefined {
  if (!Array.isArray(vector)) return undefined;
  const length = ownData(vector, "length") as number;
  const out: number[] = [];
  for (let i = 0; i < length; i += 1) {
    const value = ownData(vector, String(i));
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
    out.push(value);
  }
  return out;
}
function positive(options: object, key: string): number | undefined {
  const value = ownData(options, key);
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new RangeError(`Invalid ${key}`);
  return value;
}

/**
 * An opt-in `MemoryVectorSource` over the exact cluster index. Pass it as `vectorSource` to a store.
 *
 * Below `minAdmitted`, for any admitted id it has not indexed (checked again after the query embedding, as are
 * the indexed dimensions), and for a degraded, empty, all-zero, non-finite or wrong-dimension query embedding it
 * DECLINES, so the store runs its own in-process leg. A decline after
 * the query was embedded costs one extra embedder call (the store embeds the query again).
 * Above the gate the returned ids are the exact cosine top-k over the admitted ids (ties by ascending id).
 * The source ranks the vectors it was given: the caller must `add()` a record again on every update of it (or
 * `remove()` it), because the seam passes ids only and a changed text is invisible here.
 * Records outside that top-k get no semantic term, so the answer states `unreturnedCosineBound` (the last returned
 * cosine) and the store serves it only when it proves no left-out record can enter the served window; otherwise it
 * asks again with `exhaustive: true`, which returns every admitted indexed vector. The bound is omitted when every
 * admitted id is returned.
 */
export function createClusterIndexVectorSource(options: ClusterIndexVectorSourceOptions): ClusterIndexVectorSource {
  const embedder = ownData(options, "embedder") as MemoryEmbedder | undefined;
  if (typeof embedder?.embed !== "function") throw new TypeError("embedder is required");
  const minAdmitted = positive(options, "minAdmitted") ?? 2048;
  const candidateLimit = positive(options, "candidateLimit") ?? 64;
  const clusterCount = positive(options, "clusterCount");
  const iterations = positive(options, "iterations");
  const id = ownData(options, "id") ?? embedder.id;
  if (id !== undefined && typeof id !== "string") throw new RangeError("Invalid id");
  const index = createClusterIndex({
    ...(clusterCount !== undefined ? { clusterCount } : {}),
    ...(iterations !== undefined ? { iterations } : {})
  });
  const vectors = new Map<string, number[]>();
  let lastSearch: { scanned: number; total: number; clustersVisited: number } | undefined;
  let latestCall = 0; // calls are numbered at entry; only the latest-started call writes `lastSearch`
  return {
    ...(id !== undefined ? { id } : {}),
    get size() { return index.size; },
    get lastSearch() { return lastSearch === undefined ? undefined : { ...lastSearch }; },
    add(recordId, vector) {
      // One own-data read feeds both copies, so the returned vector is the one the index ranks.
      const copy = ownCoordinates(vector);
      index.add(recordId, copy ?? vector); // throws (as createClusterIndex does) before anything changes
      vectors.set(recordId, copy!);
    },
    remove(recordId) {
      vectors.delete(recordId);
      return index.remove(recordId);
    },
    rebuild() { index.rebuild(); },
    async vectorSearch(request) {
      const call = (latestCall += 1);
      lastSearch = undefined;
      const recordIds = request.recordIds;
      if (recordIds.length < minAdmitted) return undefined;
      const indexed = () => recordIds.every((recordId) => vectors.has(recordId));
      const dimensionsNow = () => vectors.values().next().value?.length;
      if (!indexed()) return undefined;
      const dimensions = dimensionsNow();
      let query: number[] | undefined;
      try {
        const [embedded] = await embedTextsBatched(embedder, [request.text], "query");
        if (embedded !== undefined && embedded.degraded !== true) query = ownCoordinates(embedded.vector);
      } catch {
        return undefined;
      }
      // The index may have changed during the await: an admitted id removed, or every id re-added at other dimensions.
      if (!indexed() || dimensionsNow() !== dimensions) return undefined;
      if (query === undefined || query.length === 0 || query.length !== dimensions || query.every((value) => value === 0)) return undefined;
      if (request.exhaustive === true) {
        const indexStats = { scanned: recordIds.length, total: recordIds.length, clustersVisited: 0 };
        if (call === latestCall) lastSearch = { ...indexStats };
        return {
          queryEmbedding: query,
          matches: recordIds.map((recordId) => ({ id: recordId, vector: [...vectors.get(recordId)!] })),
          ...(embedder.id !== undefined ? { embedderId: embedder.id } : {}),
          indexStats
        };
      }
      const limit = request.limit !== undefined && Number.isSafeInteger(request.limit) ? request.limit : 0;
      const searched = index.search(query, Math.max(candidateLimit, limit), new Set(recordIds));
      const hits = searched.results;
      const indexStats = { ...searched.stats };
      if (call === latestCall) lastSearch = { ...indexStats };
      // The hits are the exact top-k by cosine, so every admitted id left out is at or below the last hit's cosine.
      const bound = hits.length < new Set(recordIds).size ? hits[hits.length - 1]?.score : undefined;
      return {
        queryEmbedding: query,
        matches: hits.map((hit) => ({ id: hit.id, vector: [...vectors.get(hit.id)!] })),
        ...(embedder.id !== undefined ? { embedderId: embedder.id } : {}),
        ...(bound !== undefined ? { unreturnedCosineBound: bound } : {}),
        indexStats
      };
    }
  };
}
