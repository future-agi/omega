---
"@omega/agent-server": minor
---

Added: an opt-in, in-process cache of document vectors for semantic search on the server's own store table, set with `memoryStore.embeddingCache: { maxEntries, maxBytes }` or with both `OMEGA_STORE_EMBEDDING_CACHE_ENTRIES` and `OMEGA_STORE_EMBEDDING_CACHE_BYTES` (the option wins). Without it nothing changes: every search embeds every selected field afresh. With it, a repeat search embeds only new or changed fields and the query. Query and degraded vectors are never cached, a search's new vectors are kept only after its checks pass, and embedders without `id` or `embedMany` skip the cache. A changed vector length under the same embedder `id` empties the cache; a model replaced under the same `id` with the same length is not noticed, so change the `id` with the model. Nothing is written to disk. New exported types: `ServeMemoryStoreEmbeddingCacheOptions` and `ServeMemoryStoreEmbeddingCacheSetting`.
