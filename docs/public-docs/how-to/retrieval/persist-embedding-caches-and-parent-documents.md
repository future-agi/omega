# Persist embedding caches and parent documents
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/kv-stores.ts applies-to=sdk -->

Keep cached embeddings and parent documents on disk, in SQLite or in Redis, so a restart does not pay for every embedding again. A byte store holds bytes under string keys; two adapters turn it into the store that `withEmbeddingCache` and the parent-document and multi-vector retrievers read.

## Before you start

- A built checkout ([Installation](../../get-started/installation.md)).
- Byte stores from `@omega/core`; the check below uses local stand-ins with no key or network.

## Choose a store

| Store | Constructor | Durable across restarts | Deletes opt-out | Caps |
| --- | --- | --- | --- | --- |
| `InMemoryByteStore` | `new InMemoryByteStore({ deletes?, maxValueBytes? })` | No | `deletes: false` | Value size |
| `LocalFileStore` | `new LocalFileStore({ rootPath, deletes?, maxValueBytes?, signal? })` | Yes, one file per key | `deletes: false` | Value size; encoded key name at most 255 characters |
| `SqliteByteStore` | `new SqliteByteStore(db, { table?, deletes?, maxValueBytes?, signal? })` | Yes, in your database | `deletes: false` | Value size |
| `RedisByteStore` | `new RedisByteStore(client, { keyPrefix?, ttlSeconds?, deletes?, maxValueBytes?, signal? })` | While Redis keeps the key; `ttlSeconds` expires writes | `deletes: false` | Value size |

Writes and deletes are on by default. `deletes: false` is the only opt-out: `mdelete` then fails with `deletes_disabled` and removes nothing. The stores add no agent tool, so there is no approval step; the code that calls them decides.

Every store has the same four methods: `mget(keys)` returns values in request order with `undefined` for a missing key, `mset(entries)` stores or replaces, `mdelete(keys)` ignores a missing key, and `yieldKeys(prefix?)` lists keys.

## Steps

<!-- steps -->
### Open durable stores

`LocalFileStore` atomically writes one file per key under `rootPath` via temp-file rename; adapters prefix keys with `namespace` (1). Reopening the same `rootPath` after restart reads the stored data.

<!-- include: examples/docs/how-to/retrieval/kv-stores.ts#L11-L18 -->
```ts
/** Open the two durable stores under one directory: cached vectors and parent documents. */
export function openStores(root: string) {
  return {
    // (1) one file per key; a new LocalFileStore on the same rootPath sees the same data
    vectors: embeddingCacheStoreFromByteStore(new LocalFileStore({ rootPath: join(root, "vectors") }), { namespace: "docs-v1" }),
    parents: docStoreFromByteStore(new LocalFileStore({ rootPath: join(root, "parents") }), { namespace: "docs-v1" }),
  };
}
```

### Cache embeddings across restarts

`embeddingCacheStoreFromByteStore` stores each vector as Float64 little-endian. Pass the result to `withEmbeddingCache` (2). Only texts the cache has not seen reach the embedder. `withEmbeddingCache` writes only results that come from `embedMany`, so an embedder with `embedBatch` alone reads the cache but does not fill it; see its TSDoc in `packages/core/src/cached-embedder.ts`. Change the `id` or the `namespace` whenever the embedding model changes.

<!-- include: examples/docs/how-to/retrieval/kv-stores.ts#L20-L23 -->
```ts
/** Embed through the durable cache: only texts the cache has not seen reach the embedder. */
export function cachedEmbedder(embedder: CountingEmbedder, root: string) {
  return withEmbeddingCache(embedder, openStores(root).vectors, { namespace: "tenant-a" }); // (2)
}
```

### Keep parent documents on disk

`docStoreFromByteStore` returns one object that satisfies both the parent-document and the multi-vector document store (3). It stores a document as JSON of its `pageContent`, `metadata` and `id`, so metadata must be plain JSON: strings, finite numbers, booleans, null, arrays and plain objects of those. A `Date`, `Map`, `Set`, `NaN` or `undefined` value is refused with `invalid_input`, so what you read back equals what you wrote. The child index in this example is in memory; only the parents survive a restart.

<!-- include: examples/docs/how-to/retrieval/kv-stores.ts#L25-L33 -->
```ts
/** Keep parent documents on disk while small child chunks are searched. */
export async function indexParents(embedder: CountingEmbedder, root: string, docs: Doc[]) {
  const retriever = createParentDocumentRetriever({
    vectorStore: new InMemoryVectorStore({ embedder }),
    docStore: openStores(root).parents, // (3) parents survive a restart; the child index here does not
    childSplitter: (doc) => doc.pageContent.split(". ").map((sentence) => ({ pageContent: sentence, metadata: {} })),
  });
  return retriever.addDocuments(docs);
}
```

### Use Redis or SQLite instead

`RedisByteStore` takes any client with a `command(args)` method, the same `RedisCommandClient` the Redis workflow and thread stores use. Keys are stored under `keyPrefix`, values travel as base64, and `ttlSeconds` expires every write (4). `SqliteByteStore` takes a `node:sqlite` `DatabaseSync` you open and close yourself and keeps its data in one table.

<!-- include: examples/docs/how-to/retrieval/kv-stores.ts#L35-L38 -->
```ts
/** The same contract over Redis: a key prefix and an expiry for every write. */
export function redisStore(client: RedisCommandClient) {
  return new RedisByteStore(client, { keyPrefix: "app:kv:", ttlSeconds: 3600 }); // (4)
}
```

### Run it twice

<!-- include: examples/docs/how-to/retrieval/kv-stores.ts#L40-L57 -->
```ts
/** Run twice over one directory, as a restart would, and print what the second run did not have to redo. */
export async function main(root: string, embedder: CountingEmbedder, client: RedisCommandClient) {
  const texts = ["Refunds take 14 days.", "Cancel from Billing."];
  await cachedEmbedder(embedder, root).embedBatch(texts, "document");
  const first = embedder.callCount();
  await cachedEmbedder(embedder, root).embedBatch(texts, "document");
  const second = embedder.callCount() - first;
  const [parentId] = await indexParents(embedder, root, [{ pageContent: "Refunds take 14 days. Cancel from Billing.", metadata: { page: "help" } }]);
  const [kept] = await openStores(root).parents.mget([parentId!]);
  const store = redisStore(client);
  await store.mset([["note:1", new TextEncoder().encode("hello")]]);
  const keys: string[] = [];
  for await (const key of store.yieldKeys("note:")) keys.push(key);
  console.log(`first run: ${first} embedder call(s); after a restart: ${second}`);
  console.log(`parent after a restart: ${kept?.pageContent}`);
  console.log(`redis keys: ${keys.join(", ")}`);
  return { first, second, kept, keys };
}
```
<!-- /steps -->

<details><summary>Source</summary>

The stores, adapters and `KeyValueStoreError` are in `packages/core/src/kv-stores.ts`, with their cases in `packages/core/src/kv-stores.test.ts`. `withEmbeddingCache` is in `packages/core/src/cached-embedder.ts`, and `RedisCommandClient` in `packages/core/src/redis-stores.ts`.

</details>

## Limits

- A key is 1 to 512 characters with no NUL byte. A byte store call takes at most 1,000 keys. The two adapters take larger batches and split them into calls of 1,000.
- `maxValueBytes` defaults to 16 MiB. A larger value is refused with `value_too_large` and is not truncated; a batch with one such value writes nothing.
- `yieldKeys` stops after 100,000 keys.
- `LocalFileStore` refuses a key with `/`, `\`, a `..` segment or a leading `.` with `invalid_key`. It does not follow symbolic links.
- `RedisByteStore` with `ttlSeconds` writes each batch with one `EVAL`, so other commands on a shared client cannot interleave. A `SCAN` that ends before the cursor returns to `0` fails with `backend_error`, so a partial listing does not look complete.
- `SqliteByteStore.mset` is one transaction: every entry is stored or none is.

## Errors

Every failure is a `KeyValueStoreError` with a `code` and an `operation`. It contains no key, no value, no path, no SQL and none of the backend's message, and it has no `cause`, so it is safe to log.

| Code | Meaning |
| --- | --- |
| `invalid_input` | A bad option, a bad argument, more than 1,000 keys in a byte store call, or a value that is not bytes or not plain JSON. |
| `invalid_key` | A key that is empty, over 512 characters, holds a NUL or a path escape. |
| `value_too_large` | A value over `maxValueBytes`. |
| `corrupt_value` | A stored value that does not decode: bad base64, bad JSON, or a vector length that is not a multiple of 8. It is reported, not skipped. |
| `deletes_disabled` | `mdelete` on a store built with `deletes: false`. |
| `backend_error` | The file system, database or Redis client failed. |
| `aborted` | The `signal` you passed to the store was aborted. |

Options are read as own properties; an inherited option is ignored, and an unknown option fails with `invalid_input`. A `deletes` value that is not `true` or `false` throws a `TypeError` (`LocalFileStore: deletes must be true or false.`) that does not echo the value.

## Check that it works

From the repository root, run the example with the test's stand-in embedder and Redis client. This prints the lines without running the assertions:

<!-- verified-by: examples/docs/how-to/retrieval/kv-stores.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/kv-stores.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/kv-stores.test.ts --example -->
```text
first run: 1 embedder call(s); after a restart: 0
parent after a restart: Refunds take 14 days. Cancel from Billing.
redis keys: note:1
```

The second run reads both vectors from disk, so the embedder is not called again. To run the assertions, omit `--example` and put `--test` before the test file path.

## If something goes wrong

- **`corrupt_value` on a read:** the stored bytes are damaged or were written by something else under the same key. Delete the key, or use a new `namespace`.
- **The embedder is called every time:** the embedder has no `embedMany`, so nothing is written, or the `id` or `namespace` changed.
- **`invalid_key` for a file store:** the key has a path character or a leading dot, or its encoded file name is over 255 characters. Hash long keys first.

## Related

<!-- cards -->
- [Improve recall with query transforms](improve-recall-with-query-transforms.md): reshape the question before you search.
- [Embeddings](../../memory/embeddings.md): the embedders a vector store can use.
<!-- /cards -->
