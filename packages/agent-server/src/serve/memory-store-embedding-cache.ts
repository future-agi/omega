import { createHash } from "node:crypto";
import { embedTextsBatched, type MemoryEmbedder, type MemoryEmbedding } from "@omega/core";

/** Both bounds of the opt-in in-process document-vector cache. Each must be a positive safe integer. */
export interface ServeMemoryStoreEmbeddingCacheOptions {
  /** The most vectors held at once. */
  readonly maxEntries: number;
  /** The most bytes held at once, counted as 8 per vector number plus the key and a fixed overhead per entry. */
  readonly maxBytes: number;
}

/** The cache field of `ServeMemoryStoreOptions`. */
export interface ServeMemoryStoreEmbeddingCacheSetting {
  /**
   * Opt-in, in-process cache of DOCUMENT vectors for semantic search on this server's own store table. When it is
   * absent (the default) every search embeds the selected fields of every admitted row afresh, exactly as before.
   *
   * When set, a search embeds only texts this process has not seen under the same row namespace, embedder `id`,
   * declared `dimensions` and text. Nothing is written to disk. Query vectors and degraded vectors are never cached.
   * The cache is skipped (the uncached call is made) for an embedder without an `id`, or without `embedMany`, which is
   * the only way an embedder can report a degraded vector. A search's new vectors are kept only after the route's
   * usability and identity checks pass; a search that answers 503 keeps nothing and drops every vector it read, so a
   * changed embedding space under an unchanged `id` costs at most one 503.
   *
   * Size it as rows x indexed fields x dimensions x 8 bytes. Vectors of deleted or expired rows stay in memory until
   * evicted. It does not cover projects whose store is a Python LangGraph bridge Store. Do not turn it on over an
   * embedder that already caches per text (such as core's Vertex or Azure OpenAI embedders): the win there is nil and
   * the vectors are held twice. `OMEGA_STORE_EMBEDDING_CACHE_ENTRIES` and `OMEGA_STORE_EMBEDDING_CACHE_BYTES` set it from
   * the environment (both are required); this option wins over them.
   */
  readonly embeddingCache?: ServeMemoryStoreEmbeddingCacheOptions | undefined;
}

/** One search's use of the cache. Exactly one of commit or abandon takes effect; later calls do nothing. */
export interface ServeEmbeddingCachePass {
  /** The document vectors, one per text in order: hits from the cache, misses embedded in one batched call. */
  readonly documents: Promise<readonly MemoryEmbedding[]>;
  /** Keeps this search's new vectors. Call only after the route's checks pass. */
  commit(): void;
  /** Keeps nothing and drops every entry this search read or wrote. */
  abandon(): void;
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

interface Entry {
  readonly vector: readonly number[];
  readonly bytes: number;
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Builds the cache from the option, or returns undefined when the option is absent. Throws on bad bounds. */
export function serveEmbeddingCache(
  options: ServeMemoryStoreEmbeddingCacheOptions | undefined,
): ServeEmbeddingCache | undefined {
  if (options === undefined) return undefined;
  if (
    options === null ||
    typeof options !== "object" ||
    !positiveSafeInteger(options.maxEntries) ||
    !positiveSafeInteger(options.maxBytes)
  ) {
    throw new TypeError(BOUNDS_ERROR);
  }
  const { maxEntries, maxBytes } = options;
  const entries = new Map<string, Entry>();
  let bytes = 0;
  const drop = (key: string) => {
    const entry = entries.get(key);
    if (entry === undefined) return;
    entries.delete(key);
    bytes -= entry.bytes;
  };
  const store = (key: string, vector: readonly number[]) => {
    const size = 8 * vector.length + 2 * key.length + ENTRY_OVERHEAD_BYTES;
    if (size > maxBytes) return;
    drop(key);
    entries.set(key, { vector, bytes: size });
    bytes += size;
    for (const oldest of entries.keys()) {
      if (entries.size <= maxEntries && bytes <= maxBytes) break;
      drop(oldest);
    }
  };
  return {
    open(embedder, identity, items) {
      if (
        typeof identity !== "string" ||
        identity.length === 0 ||
        typeof embedder.embedMany !== "function"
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
      const read = new Set<string>();
      const results: Array<MemoryEmbedding | undefined> = keys.map((key) => {
        const entry = entries.get(key);
        if (entry === undefined) return undefined;
        entries.delete(key); // Least recently used first: a read moves the entry to the end.
        entries.set(key, entry);
        read.add(key);
        return { vector: entry.vector as number[] };
      });
      const missing = new Map<string, number[]>();
      keys.forEach((key, index) => {
        if (results[index] === undefined) missing.set(key, [...(missing.get(key) ?? []), index]);
      });
      const missingKeys = [...missing.keys()];
      let fresh: readonly MemoryEmbedding[] = [];
      let settled = false;
      const documents = (async () => {
        fresh =
          missingKeys.length === 0
            ? []
            : await embedTextsBatched(
                embedder,
                missingKeys.map((key) => items[missing.get(key)![0]!]![1]),
                "document",
              );
        if (fresh.length !== missingKeys.length)
          throw new Error("Embedder returned the wrong number of vectors.");
        missingKeys.forEach((key, i) => {
          for (const index of missing.get(key)!) results[index] = fresh[i];
        });
        return results as MemoryEmbedding[];
      })();
      return {
        documents,
        commit() {
          if (settled) return;
          settled = true;
          missingKeys.forEach((key, i) => {
            const embedding = fresh[i];
            if (embedding !== undefined && embedding.degraded !== true)
              store(key, [...embedding.vector]);
          });
        },
        abandon() {
          if (settled) return;
          settled = true;
          for (const key of read) drop(key);
          for (const key of missingKeys) drop(key);
        },
      };
    },
  };
}
