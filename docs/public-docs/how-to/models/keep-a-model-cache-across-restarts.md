# Keep a model cache across restarts
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm1/keep-a-model-cache-across-restarts/model-cache.ts evidence=ci applies-to=sdk -->

Store model responses in SQLite or Redis, so a repeated request is answered without a model call after a restart or on another worker.

## When to use

- **One machine, restarts.** A SQLite file keeps the cache between runs ([steps](#steps)).
- **Many workers.** A Redis cache is shared by every worker that uses the same client and namespace ([Variations](#variations)).

<details><summary>Source</summary>

`InMemoryModelResponseCache` loses its entries when the process ends (`packages/core/src/model-response-cache.ts`). The persistent stores implement the same `ModelResponseCache` interface (`packages/core/src/model-response-cache.ts`).

</details>

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- [Models and providers](../../components/models-and-providers.md): the [provider](../../reference/glossary.md#provider) the cache wraps.
- The stores are exported from `@omega/core`; the example imports them from there.

## Steps

<!-- steps -->
### Store responses in SQLite

`SqliteModelResponseCache` writes each response to a table in a `node:sqlite` database you own.

<!-- include: examples/docs/how-to/models/hm1/keep-a-model-cache-across-restarts/model-cache.ts#L38-L45 -->
```ts
export function sqliteCache(database: DatabaseSync) {
  return new SqliteModelResponseCache({
    database, // (1)
    namespace: "tenant-a", // (2)
    ttlSeconds: 3_600, // (3)
    maxEntries: 10_000 // (4)
  });
}
```

<!-- annotations -->
1. Open the handle yourself and close it when you are done. The table is created on first use.
2. Caches with different namespaces on one database do not see each other's entries. Use one per tenant.
3. An entry older than this is a miss and is deleted when read. The default is one week.
4. Past this many entries in the namespace, the oldest writes are deleted. The default is 100,000.

### Put the cache in front of the provider

<!-- include: examples/docs/how-to/models/hm1/keep-a-model-cache-across-restarts/model-cache.ts#L48-L50 -->
```ts
export function cached(provider: ModelProvider, database: DatabaseSync) {
  return withModelResponseCache(provider, sqliteCache(database));
}
```

### Ask twice

A second provider and cache on the same database stand in for a restart.

<!-- include: examples/docs/how-to/models/hm1/keep-a-model-cache-across-restarts/model-cache.ts#L57-L67 -->
```ts
export async function main() {
  const database = new DatabaseSync(":memory:"); // (1) a file path keeps it across restarts
  const { provider, calls } = standInProvider();
  const first = await cached(provider, database).generate(request);
  // A new provider and a new cache on the same database stand in for a restart.
  const second = await cached(provider, database).generate(request);
  console.log(`first: ${first.content}`);
  console.log(`second: ${second.content}`);
  console.log(`model calls: ${calls.count}`);
  return { first, second, calls: calls.count };
}
```

<!-- annotations -->
1. `":memory:"` keeps the example self-contained. Give `DatabaseSync` a file path to keep entries across restarts.
<!-- /steps -->

<details><summary>Source</summary>

`get` returns a miss for an expired row and deletes it; `set` replaces the row, deletes expired rows, and trims the namespace to `maxEntries` in one transaction (`packages/core/src/persistent-response-cache.ts`). Keys and namespaces reach the database only as SHA-256 digests (`packages/core/src/persistent-response-cache.ts`).

</details>

## Check that it works

The script uses a stand-in provider that counts its calls, and needs no key.

<!-- verified-by: examples/docs/how-to/models/hm1/keep-a-model-cache-across-restarts/model-cache.test.ts -->
```bash
node --import tsx examples/docs/how-to/models/hm1/keep-a-model-cache-across-restarts/model-cache.ts 2>/dev/null
```

<!-- output-of: node --import tsx examples/docs/how-to/models/hm1/keep-a-model-cache-across-restarts/model-cache.ts 2>/dev/null -->
```text
first: Lisbon (answer 1)
second: Lisbon (answer 1)
model calls: 1
```

The second answer is the first one, read back from SQLite.

## Variations

**Share the cache between workers.** `RedisModelResponseCache` takes any client with a `command(args)` method and stores each response with one `SET key json EX ttl`:

<!-- include: examples/docs/how-to/models/hm1/keep-a-model-cache-across-restarts/model-cache.ts#L53-L55 -->
```ts
export function redisCache(client: PersistentCacheRedisClient) {
  return new RedisModelResponseCache({ client, namespace: "tenant-a", ttlSeconds: 3_600 });
}
```

`prefix` (default `omega`) and `namespace` (default `default`) keep two caches on one Redis apart.

**Fail closed.** By default a database or Redis failure is a miss on read and a no-op on write, so a broken cache does not fail a model call. Set `failOpen: false` to throw `PersistentResponseCacheError` with code `store_failed` instead. A stored value that is not a response is a miss, or `corrupt_entry` with `failOpen: false`.

**Similar prompts.** `RedisSemanticCacheStore` and `SqliteSemanticCacheStore` keep responses by embedding vector in a partition and return the nearest ones above a cosine `minScore`. The wrapper that calls them ships separately.

**Size and errors.** A response over `maxResponseBytes` (1 MiB by default) or one that is not plain JSON is not stored, and the call still succeeds. Invalid options throw `invalid_option` when you construct the cache; a `failOpen` or `createTable` that is not `true` or `false` throws a `TypeError` that names the class and the option. Errors do not contain a key, prompt or response.

<details><summary>Source</summary>

Option bounds and defaults: `packages/core/src/persistent-response-cache.ts`. Redis writes: `packages/core/src/persistent-response-cache.ts`. The failure policy: `packages/core/src/persistent-response-cache.ts`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A cache hit skips the model, so a changed prompt template or model setting that does not change the request still returns the old answer for as long as the entry has not expired.
> - SQLite writes run in their own transaction: do not call `set` inside your own open transaction.
> - Semantic search scans at most `maxEntriesPerPartition` entries in JavaScript; there is no vector index.

## If something goes wrong

- **`Persistent response cache get failed: store_failed`.** The database or Redis rejected the command, and `failOpen` is `false`. Check the handle is open and the table name is not taken by a different table.
- **`invalid_option` at construction.** A namespace, prefix or table name holds a character outside letters, digits, `_`, `-` and `:` (table: letters, digits and `_`), or a number is out of range.
- **`failOpen must be true or false` at construction.** Pass the boolean `true` or `false`, not a string such as `"false"`; the same holds for `createTable`.
- **Every call still reaches the model.** The request differs each time: any field of it, such as a timestamp in a message, changes the key. Under the default `failOpen`, a failing store looks the same: set `failOpen: false` for a moment to see `store_failed` or `corrupt_entry`.

## Related

<!-- cards -->
- [Retry failed model calls](retry-failed-model-calls.md): wrap the same provider so rate limits delay a run.
- [Fall back between models](fall-back-between-models.md): send a call to another model when one fails.
- [Models and providers](../../components/models-and-providers.md): every provider wrapper.
- [Cap spend](cap-spend.md): bound what a run can cost.
<!-- /cards -->
