# Run documents through an ingestion pipeline
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/ingestion-pipeline.ts applies-to=sdk -->

Chain document transformations, cache each step's output, and index the result through the record manager, so a re-run repeats only the work for documents that changed. Use it when you re-ingest the same pages on a schedule.

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md).
- Have an embedder with `embedBatch` and `dimensions` for the vector store ([Embeddings](../../memory/embeddings.md)). The check below uses a deterministic stand-in, so it needs no key and no network.

## Steps

<!-- steps -->
### Start from your documents

Give each document a `source` in its metadata, such as its file name. The default strategy uses it to find the nodes a changed document replaces.

<!-- include: examples/docs/how-to/retrieval/ingestion-pipeline.ts#L1-L14 -->
```ts
import { join } from "node:path";
import {
  createIngestionPipeline, ingestionCacheFromByteStore, InMemoryRecordManager, InMemoryVectorStore, LocalFileStore, splitterTransformation,
  type BatchMemoryEmbedder, type Doc, type IngestionTransformation,
} from "@omega/core";

/** The embedder surface a vector store reads: a batch method and the vector length. */
export type DocsEmbedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;

/** Two help pages. `source` names the page, so a changed page replaces only its own chunks. */
export const pages: Doc[] = [
  { pageContent: "Refunds are issued within 14 days.\n\nCancel a subscription from Billing.", metadata: { source: "billing.md" } },
  { pageContent: "Reset a password from Settings.\n\nTurn on two-step sign-in under Security.", metadata: { source: "account.md" } },
];
```

### Write a step

A step has a `name`, an optional `config` and a `transform` from nodes to nodes. The name and config are part of the cache key, so change one when the step behaves differently.

<!-- include: examples/docs/how-to/retrieval/ingestion-pipeline.ts#L16-L26 -->
```ts
/** A custom step: it labels each chunk and counts its calls, so a cache hit shows as no call. */
export function labelStep(calls: { count: number }): IngestionTransformation {
  return {
    name: "label",
    config: { label: "help" }, // part of the cache key: change it when the step changes
    transform: (nodes) => {
      calls.count += 1;
      return nodes.map((node) => ({ ...node, metadata: { ...node.metadata, label: "help" } }));
    },
  };
}
```

### Build the pipeline

`splitterTransformation` adapts `splitDocuments` (1). The cache keeps each step's output in files (2). The record manager remembers what is indexed (3), and the vector store embeds the nodes.

<!-- include: examples/docs/how-to/retrieval/ingestion-pipeline.ts#L28-L39 -->
```ts
/** Keep the index in memory and the step cache on disk, so a new pipeline reuses the first run's entries. */
export function openStack(embedder: DocsEmbedder, cacheDir: string, calls: { count: number }) {
  const recordManager = new InMemoryRecordManager({ namespace: "help-centre", clock: () => performance.now() });
  const vectorStore = new InMemoryVectorStore({ embedder });
  const open = () => createIngestionPipeline({
    transformations: [splitterTransformation({ chunkSize: 40, chunkOverlap: 0, separators: ["\n\n"] }), labelStep(calls)], // (1) split, then label
    cache: ingestionCacheFromByteStore(new LocalFileStore({ rootPath: join(cacheDir, "steps") }), { namespace: "help-v1" }), // (2) one file per step output
    recordManager, // (3) the document store: content hashes decide add, skip and delete
    vectorStore,
  });
  return { open, vectorStore };
}
```

### Run it, then run it again

Each run returns the nodes and the counts for the index and the cache.

<!-- include: examples/docs/how-to/retrieval/ingestion-pipeline.ts#L41-L61 -->
```ts
/** Run twice, edit one page, run again, and report what each run did. */
export async function main(embedder: DocsEmbedder, cacheDir: string) {
  const calls = { count: 0 };
  const { open, vectorStore } = openStack(embedder, cacheDir, calls);
  const report = (name: string, run: Awaited<ReturnType<ReturnType<typeof open>["run"]>>, before: number) =>
    console.log(`${name}: ${run.added} added, ${run.deleted} deleted, ${run.skipped} skipped, ${run.cacheHits} cache hits, ${calls.count - before} label calls`);
  const results = [];
  for (const [name, input] of [
    ["first run", pages],
    ["second run", pages],
    ["after an edit", [pages[0]!, { ...pages[1]!, pageContent: pages[1]!.pageContent.replace("Reset a password", "Change a password") }]],
  ] as const) {
    const before = calls.count;
    const run = await open().run([...input]);
    report(name, run, before);
    results.push(run);
  }
  const found = await vectorStore.similaritySearch("password", 1);
  console.log(`password: ${found[0]?.pageContent}`);
  return { results, calls, found };
}
```
<!-- /steps -->

<details><summary>Source</summary>

`createIngestionPipeline`, the caches and the two adapters are in `packages/core/src/ingestion-pipeline.ts`, with their cases in `packages/core/src/ingestion-pipeline.test.ts`. `indexDocuments` and the record managers are in `packages/core/src/vector-indexing.ts`.

</details>

## Strategies

`strategy` picks what a run does with documents already indexed. All three skip a node whose content hash is already recorded.

| Strategy | `cleanup` it passes to `indexDocuments` | Effect |
| --- | --- | --- |
| `upserts` (default) | `incremental` | Adds the new nodes of a changed document and deletes its old ones. Every document needs a nonempty `source`. |
| `duplicates_only` | none | Adds new nodes and keeps the old ones. |
| `upserts_and_delete` | `full` | As `upserts`, and deletes the nodes of indexed documents that this run does not hold. |

A changed document counts as `added` for its new nodes and `deleted` for its old ones. `updated` counts only nodes that `forceUpdate: true` adds again. Clocks must advance between runs for a delete to apply, as for `indexDocuments`.

## Share the record manager across workers

`PostgresRecordManager` keeps index hashes in a table every ingestion worker reaches, so workers skip each other's hashes. Build it with `new PostgresRecordManager({ client: pool, connect: () => pool.connect(), namespace })`, run `createSchema()`, then pass it as `recordManager`. The default table is `omega_index_records`; `schema`, `table` and `createTable: false` change it. Timestamps use the database clock unless you pass `now`.

## Index a large or partial source

`indexDocuments` also takes an iterable, an async iterable or a loader function and reads it one batch at a time. An array is checked whole before any write. A streamed source is checked one batch at a time, so a document that fails the check stops the run after the earlier batches are written. `cleanup: "scoped_full"` deletes stale hashes after the last batch, only for the sources the run saw. It needs `sourceIdKey`.

<!-- include: examples/docs/how-to/retrieval/index-documents-scoped-full.ts#L1-L18 -->
```ts
import { indexDocuments, InMemoryRecordManager, InMemoryVectorStore, type Doc } from "@omega/core";

export async function main(embedder: ConstructorParameters<typeof InMemoryVectorStore>[0]["embedder"]) {
  let time = 0;
  const records = new InMemoryRecordManager({ namespace: "docs", clock: () => time });
  const vectors = new InMemoryVectorStore({ embedder });
  const options = { cleanup: "scoped_full", sourceIdKey: "source", batchSize: 50, cleanupBatchSize: 500 } as const;

  async function* pages(): AsyncGenerator<Doc> {
    yield { pageContent: "Refunds take five days.", metadata: { source: "faq" } };
    yield { pageContent: "Orders ship in two days.", metadata: { source: "shipping" } };
  }
  const first = await indexDocuments(pages(), records, vectors, options);

  time += 1; // a later run: the faq page changed and the shipping page is not in this batch
  const second = await indexDocuments([{ pageContent: "Refunds take three days.", metadata: { source: "faq" } }], records, vectors, options);
  return { first, second };
}
```

For transform caching, pipeline limits and LlamaIndex equivalents, see [Ingestion pipeline cache, limits and LlamaIndex mapping](run-documents-through-an-ingestion-pipeline-details.md).

## Check that it works

From the repository root, run the example. It prints what each run did:

<!-- verified-by: examples/docs/how-to/retrieval/ingestion-pipeline.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/ingestion-pipeline.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/ingestion-pipeline.test.ts --example -->
```text
first run: 4 added, 0 deleted, 0 skipped, 0 cache hits, 2 label calls
second run: 0 added, 0 deleted, 4 skipped, 4 cache hits, 0 label calls
after an edit: 1 added, 1 deleted, 3 skipped, 2 cache hits, 1 label calls
password: Change a password from Settings.
```

The second run makes no calls and skips every node. After the edit only the changed page runs its steps again. To run the assertions, omit `--example` and put `--test` before the test file path.

## If something goes wrong

Every failure is an `IngestionPipelineError` with a fixed message and a `code`; none carries node text, metadata or the provider's error. A boolean option (`forceUpdate`, `addStartIndex`, `stripWhitespace`, `overwrite`) that is not `true` or `false` throws a `TypeError` such as `createIngestionPipeline: forceUpdate must be true or false.` instead.

- **`invalid_option`:** an option is out of range or inconsistent, such as a `recordManager` without a `vectorStore`, a `cache` with no namespace, or a bad step name. `detail` names the option.
- **`invalid_document`:** a document is not a node with lossless JSON metadata, or lacks its `source` under `upserts`. `document` is its index.
- **`invalid_transform_output`:** a step returned something other than valid nodes. `step` and `document` locate it.
- **`transform_failed`:** a step threw or rejected. The original error is not attached.
- **`cache_failed`:** the cache threw on `get` or `put`.
- **`aborted`:** a signal fired. Steps already cached stay cached. An abort during indexing settles at once, while writes already started may still finish, so let them settle before running again on the same record manager.

## Related

<!-- cards -->
- [Enrich documents with metadata](enrich-documents-with-metadata.md): the extractors that `metadataTransformation` runs as a step.
- [Persist embedding caches and parent documents](persist-embedding-caches-and-parent-documents.md): the byte stores the cache can use.
- [Embeddings](../../memory/embeddings.md): the embedders a vector store can use.
<!-- /cards -->
