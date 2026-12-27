import { createHash } from "node:crypto";
import {
  embedTextsBatched,
  type MemoryEmbedder,
  type MemoryEmbedding,
  type MemoryEmbeddingKind,
} from "@omega/core";

/** Both bounds of the opt-in in-process document-vector cache. Each must be a positive safe integer. */
export interface ServeMemoryStoreEmbeddingCacheOptions {
  /** The most vectors held at once. */
  readonly maxEntries: number;
  /**
   * The most bytes held at once, counted as 8 per vector number plus the key and a fixed overhead per entry. The
   * vectors live on the JavaScript heap, so keep this well below the heap limit of the server process.
   */
  readonly maxBytes: number;
}

/** The cache field of `ServeMemoryStoreOptions`. */
export interface ServeMemoryStoreEmbeddingCacheSetting {
  /**
   * Opt-in, in-process cache of DOCUMENT vectors for semantic search on this server's own store table. When it is
   * absent (the default) every search embeds the selected fields of every admitted row afresh, exactly as before.
   *
   * When set, a search embeds only texts this process has not seen under the same row namespace, embedder `id`,
   * declared `dimensions` and text. Nothing is written to disk. Query vectors and degraded vectors are never cached,
   * nor are vectors from the one-by-one fallback for an `embedMany` that answered the wrong number of results. The
   * cache is skipped (the uncached call is made) for an embedder without an `id`, or without `embedMany`, which is the
   * only way an embedder can report a degraded vector. A search's new vectors are kept only after the route's
   * usability and identity checks pass. A failed provider call keeps nothing and drops nothing.
   *
   * It is for an embedder of your own that keeps no vectors itself. It does nothing for the text embedders of
   * `@omega/core`: they keep their vectors already, so the uncached call is made and nothing is held twice. An embedder
   * of your own that caches per text gains nothing either, and its vectors are then held twice.
   *
   * The embedder's `id` must change whenever its vectors change. A changed vector length under the same `id` is
   * noticed: that search answers 503, the whole cache is emptied and the next search embeds afresh. A model replaced
   * under the same `id` with the same vector length cannot be noticed: old and new vectors are then ranked together
   * until the old ones are evicted or the server restarts.
   *
   * Size it as rows x indexed fields x dimensions x 8 bytes. Vectors of deleted or expired rows stay in memory until
   * evicted. It does not cover projects whose store is a Python LangGraph bridge Store.
   * `OMEGA_STORE_EMBEDDING_CACHE_ENTRIES` and `OMEGA_STORE_EMBEDDING_CACHE_BYTES` set it from the environment (both are
   * required); this option wins over them.
   */
  readonly embeddingCache?: ServeMemoryStoreEmbeddingCacheOptions | undefined;
}

/** One search's use of the cache. A search that calls neither method keeps nothing and drops nothing. */
export interface ServeEmbeddingCachePass {
  /** The document vectors, one per text in order: hits from the cache, misses embedded in one batched call. */
  readonly documents: Promise<readonly MemoryEmbedding[]>;
  /** Keeps this search's new vectors. Call only after the route's checks pass. */
  commit(): void;
  /**
   * Keeps nothing. Call when the route's checks fail, with the query's own embedding. A usable query vector of another
   * length than a cached vector this search read shows that the space changed under this `id`. The whole cache is then
   * emptied, other namespaces included, and a search that began before keeps nothing either.
   */
  refuse(query: MemoryEmbedding): void;
}

/** The cache the store route holds. `open` returns undefined when the embedder cannot use it. */
export interface ServeEmbeddingCache {
  open(
    embedder: MemoryEmbedder,
    identity: string | undefined,
    items: ReadonlyArray<readonly [namespace: string, text: string]>,
  ): ServeEmbeddingCachePass | undefined;
}

const KEY_VERSION = "serve-memory-store-document-vector-v1";
const ENTRY_OVERHEAD_BYTES = 160;
const BOUNDS_ERROR = "Invalid memory store embedding cache bounds";
/** Set by `@omega/core` on an embedder that keeps its vectors per text (`embedder-keeps-vectors.ts` there). */
const KEEPS_VECTORS = Symbol.for("omega.embedder.keeps-vectors");

interface Entry {
  readonly vector: readonly number[];
  readonly bytes: number;
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Throws the fixed bounds error unless both bounds are positive safe integers. */
export function assertEmbeddingCacheBounds(options: ServeMemoryStoreEmbeddingCacheOptions): void {
  if (
    options === null ||
    typeof options !== "object" ||
    !positiveSafeInteger(options.maxEntries) ||
    !positiveSafeInteger(options.maxBytes)
  ) {
    throw new TypeError(BOUNDS_ERROR);
  }
}

/**
 * The same embedder, telling whether `embedMany` answered one result per text. `embedTextsBatched` drops any other
 * answer and asks `embedBatch` or `embed`, whose vectors cannot say that they are degraded.
 */
function watched(embedder: MemoryEmbedder, answered: (exact: boolean) => void): MemoryEmbedder {
  const batch = embedder as {
    embedBatch?(texts: readonly string[], kind?: MemoryEmbeddingKind): Promise<number[][]>;
  };
  return {
    embed: (text, kind) => embedder.embed(text, kind),
    embedMany: async (texts, kind) => {
      const results = await embedder.embedMany!(texts, kind);
      answered(results.length === texts.length);
      return results;
    },
    ...(typeof batch.embedBatch === "function"
      ? {
          embedBatch: (texts: readonly string[], kind?: MemoryEmbeddingKind) =>
            batch.embedBatch!(texts, kind),
        }
      : {}),
  };
}

/** Builds the cache from the option, or returns undefined when the option is absent. Throws on bad bounds. */
export function serveEmbeddingCache(
  options: ServeMemoryStoreEmbeddingCacheOptions | undefined,
): ServeEmbeddingCache | undefined {
  if (options === undefined) return undefined;
  assertEmbeddingCacheBounds(options);
  const { maxEntries, maxBytes } = options;
  const entries = new Map<string, Entry>();
  let bytes = 0;
  let emptied = 0; // How often the cache was emptied: a search from before that may hold vectors of the old space.
  const drop = (key: string) => {
    const entry = entries.get(key);
    if (entry === undefined) return;
    entries.delete(key);
    bytes -= entry.bytes;
  };
  const store = (key: string, vector: readonly number[], oldest: Iterator<string>) => {
    const size = 8 * vector.length + 2 * key.length + ENTRY_OVERHEAD_BYTES;
    if (size > maxBytes) return;
    drop(key);
    while (entries.size >= maxEntries || bytes + size > maxBytes) {
      const next = oldest.next();
      if (next.done === true) return;
      drop(next.value);
    }
    entries.set(key, { vector: vector.slice(), bytes: size });
    bytes += size;
  };
  return {
    open(embedder, identity, items) {
      if (
        typeof identity !== "string" ||
        identity.length === 0 ||
        typeof embedder.embedMany !== "function" ||
        (embedder as { readonly [KEEPS_VECTORS]?: unknown })[KEEPS_VECTORS] === true
      )
        return undefined;
      const declared = (embedder as { readonly dimensions?: unknown }).dimensions;
      const dimensions = positiveSafeInteger(declared) ? String(declared) : "";
      const keys = items.map(([namespace, text]) => {
        const hash = createHash("sha256");
        // Length-prefixed UTF-16 code units: no two part lists give the same input, lone surrogates included.
        for (const part of [KEY_VERSION, namespace, identity, dimensions, "document", text])
          hash.update(`${part.length}:`).update(part, "utf16le");
        return hash.digest("hex");
      });
      const began = emptied;
      const read: Entry[] = [];
      const missing = new Map<string, number[]>();
      const results: Array<MemoryEmbedding | undefined> = keys.map((key, index) => {
        const entry = entries.get(key);
        if (entry === undefined) {
          const indexes = missing.get(key);
          if (indexes === undefined) missing.set(key, [index]);
          else indexes.push(index);
          return undefined;
        }
        entries.delete(key); // Least recently used first: a read moves the entry to the end.
        entries.set(key, entry);
        read.push(entry);
        return { vector: entry.vector as number[] };
      });
      const missingKeys = [...missing.keys()];
      let fresh: readonly MemoryEmbedding[] = [];
      let exact = false;
      const documents = (async () => {
        if (missingKeys.length > 0)
          fresh = await embedTextsBatched(
            watched(embedder, (value) => {
              exact = value;
            }),
            missingKeys.map((key) => items[missing.get(key)![0]!]![1]),
            "document",
          );
        missingKeys.forEach((key, i) => {
          for (const index of missing.get(key)!) results[index] = fresh[i];
        });
        return results as MemoryEmbedding[];
      })();
      return {
        documents,
        commit() {
          if (!exact || began !== emptied) return;
          // One live iterator for the whole commit: a new one per eviction walks over every removed entry again.
          const oldest = entries.keys();
          missingKeys.forEach((key, i) => {
            const embedding = fresh[i];
            if (embedding !== undefined && embedding.degraded !== true)
              store(key, embedding.vector, oldest);
          });
        },
        refuse({ vector, degraded }) {
          const norm = vector.reduce((sum, value) => sum + value * value, 0);
          if (degraded === true || !Number.isFinite(norm) || norm <= 0) return;
          if (read.every((entry) => entry.vector.length === vector.length)) return;
          entries.clear();
          bytes = 0;
          emptied += 1;
        },
      };
    },
  };
}
