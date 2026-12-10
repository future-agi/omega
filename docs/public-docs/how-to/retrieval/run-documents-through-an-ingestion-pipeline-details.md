# Ingestion pipeline cache, limits and LlamaIndex mapping
<!-- page: type=reference status=ready backed-by=examples/docs/how-to/retrieval/ingestion-pipeline.ts applies-to=sdk -->

This page holds cache behavior, pipeline limits and LlamaIndex equivalents for [Run documents through an ingestion pipeline](run-documents-through-an-ingestion-pipeline.md).

## Cache and limits

The cache key is a SHA-256 hash of the namespace, the step's name and config, and the text and metadata of the node it receives. Node ids are not part of it. Each document goes through the steps on its own, so an edit invalidates only that document's entries. `InMemoryIngestionCache` keeps up to 1000 entries and 64 MiB by default and evicts the least recently used. `ingestionCacheFromByteStore` keeps at most 10000 entries of 4 MiB each, counted within its own namespace, so it can share a byte store with other caches; a larger write is skipped, and a stored value that is not valid nodes reads as a miss.

A run takes 1 to 100000 documents and 1 to 32 steps. A step returns at most 10000 nodes per document, and its config is at most 16384 bytes of lossless JSON. Metadata must be lossless JSON: no `Date`, `Map`, `undefined` or `NaN`. `signal`, on the pipeline or on `run`, stops the run with `aborted`.

## Coming from LlamaIndex

- `IngestionPipeline` is `createIngestionPipeline`; `IngestionCache` is an `IngestionCache` such as `InMemoryIngestionCache`.
- `docstore` and `DocstoreStrategy` are a `recordManager` and `strategy` here.
- The vector store embeds the nodes. To cache embeddings, wrap the embedder with `withEmbeddingCache`.
- The cache is keyed per document, not per batch.
- There is no `num_workers`: documents run one after another.
