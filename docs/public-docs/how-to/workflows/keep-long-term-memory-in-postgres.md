# Keep long-term memory in PostgreSQL
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/workflows/pgstore/long-term-store.ts evidence=ci applies-to=sdk -->

Store cross-thread memory in a PostgreSQL table, so it survives a restart, every process reads the same records, and short-lived records expire.

## When to use

- **Memory shared across threads** that must outlive the process: user facts, preferences, notes ([steps](#steps)).
- **Memory with a lifetime,** such as a mood or a session note that should lapse after an hour ([expire it](#expire-short-lived-memory)).
- **You are moving from LangGraph's `PostgresStore`** ([mapping](keep-long-term-memory-in-postgres-details.md#langgraph-mapping)).

## When not to use

- **Memory that lives for one process.** `InMemoryWorkflowStore` needs no database.
- **One process on one machine.** `SqliteWorkflowStore` keeps the same records in a local file.
- **Workflow checkpoints or run records.** Use [your own checkpoint store](save-checkpoints-to-your-own-store.md) or the run store.

## Before you start

- A built checkout (`pnpm build`), and a PostgreSQL database you can write to. Any client with a `query(text, values)` method works, including a `pg` Client or Pool. The store adds no dependency.
- `PostgresWorkflowStore` and its error class, `PostgresWorkflowStoreError`, come from `@omega/core`.
- The test here uses a recording stand-in for the client, so it needs no server.

## Steps

<!-- steps -->
### Open the store on your client

The store creates its table and two indexes the first time it runs a query. Pass `schema` and `table` to change the names. The schema must already exist.

<details><summary>Imports</summary>

<!-- include: examples/docs/how-to/workflows/pgstore/long-term-store.ts#L1-L2 -->
```ts
import { PostgresWorkflowStore, bindWorkflowStore } from "@omega/core";
import type { PostgresQueryable, WorkflowStore } from "@omega/core";
```

</details>

<!-- include: examples/docs/how-to/workflows/pgstore/long-term-store.ts#L5-L8 -->
```ts
// Step 1: open the store on a PostgreSQL client. A `pg` Client or Pool fits `PostgresQueryable`.
export function openStore(client: PostgresQueryable): PostgresWorkflowStore {
  return new PostgresWorkflowStore({ client, table: "omega_workflow_store" }); // (1)
}
```

<!-- annotations -->
1. Give a pool as `connect` (for example `() => pool.connect()`) to run each operation on its own connection. Without it, the store runs one statement at a time on `client`.

### Bind it to a tenant and write

`bindWorkflowStore` puts every namespace under a partition made from `orgId` and `workspaceId`, so each tenant reads only its own records.

<!-- include: examples/docs/how-to/workflows/pgstore/long-term-store.ts#L10-L17 -->
```ts
// Step 2: bind the store to one tenant, then write memory that any thread of the tenant can read.
export async function remember(store: WorkflowStore, orgId: string, workspaceId: string) {
  const memory = bindWorkflowStore(store, { orgId, workspaceId }); // (1)
  await memory.put(["users", "ada"], "diet", { text: "vegetarian", source: "chat" });
  await memory.put(["users", "ada"], "city", { text: "Lisbon", source: "profile" });
  await memory.put(["users", "grace"], "diet", { text: "vegan", source: "chat" });
  return memory;
}
```

<!-- annotations -->
1. The host must authenticate both ids. A namespace tuple is not an authorization check.

### Read it from another process

A new store on the same table reads what the first one wrote. `search` matches a namespace prefix, filters on exact top-level field values, and returns the newest update first.

<!-- include: examples/docs/how-to/workflows/pgstore/long-term-store.ts#L19-L25 -->
```ts
// Step 3: later, in a new process, open the same table and read what the first process wrote.
export async function recall(store: WorkflowStore, orgId: string, workspaceId: string) {
  const memory = bindWorkflowStore(store, { orgId, workspaceId });
  const ada = await memory.search(["users", "ada"], { filter: { source: "chat" } }); // (1)
  const users = await memory.listNamespaces({ prefix: ["users"], maxDepth: 2 });
  return { diet: ada.map((item) => item.value.text), users: users.map((ns) => ns.join("/")) };
}
```

<!-- annotations -->
1. A filter compares a whole field by value. `{ source: "chat" }` matches only that string, and an object filter must equal the stored object. To compare instead, give a field an object of operators: `{ score: { $gt: 4.99 } }` keeps items whose `score` is a number above 4.99, and `{ score: { $gte: 1, $lt: 5 } }` needs both. `$eq` and `$ne` compare by value, and `$gt`, `$gte`, `$lt` and `$lte` take a number or a string and match a field of the same type. A field that is absent satisfies only `$ne`.

### Expire short-lived memory

Give a write `ttlSeconds` and the item stops being returned once that time has passed. `sweep()` then deletes the expired rows.

<!-- include: examples/docs/how-to/workflows/pgstore/long-term-store.ts#L27-L35 -->
```ts
// Step 4: keep short-lived memory for an hour, and delete expired rows on a schedule.
export async function noteMood(store: WorkflowStore, orgId: string, workspaceId: string) {
  const memory = bindWorkflowStore(store, { orgId, workspaceId });
  await memory.put(["users", "ada"], "mood", { text: "busy" }, { ttlSeconds: 3600 }); // (1)
}

export async function cleanUp(store: PostgresWorkflowStore): Promise<number> {
  return store.sweep(); // (2)
}
```

<!-- annotations -->
1. Counts from this write (or falls back to `defaultTtlSeconds`; `ttlSeconds: null` keeps the item). To refresh expiry on read, open the store with `refreshTtlOnRead: true` and pass `{ refreshTtl: true }` — see [TTL refresh rules and store limits](keep-long-term-memory-in-postgres-details.md#ttl-refresh-and-store-limits).
2. `get`, `search` and `listNamespaces` skip expired items immediately, so `sweep()` reclaims storage and returns the deleted row count.
<!-- /steps -->

## Check that it works

The check writes three records, opens a second store on the same table, reads them back for two tenants, writes one record with a one-hour ttl and sweeps:

<!-- verified-by: examples/docs/how-to/workflows/pgstore/long-term-store.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/pgstore/long-term-store.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/pgstore/long-term-store.ts -->
```text
diet: vegetarian
users: users/ada, users/grace
other tenant sees: 0 users
expired rows deleted: 0
```

The second tenant sees nothing, because its partition differs. The sweep deletes nothing at this point, because the hour has not passed; the test moves the store's clock past it and the sweep deletes one row.

For custom table DDL, semantic indexing, LangGraph mapping, TTL refresh rules and limits, see [PostgreSQL workflow store: schema, TTL rules and limits](keep-long-term-memory-in-postgres-details.md).

## If something goes wrong

- **`Workflow store put failed.`** (or `get`, `search`, `listNamespaces`, `sweep`). The database rejected the statement. The error carries only an SQLSTATE in `sqlState`; read the server log for the cause.
- **`Workflow store initialize failed.`** The table or an index could not be created, or the table cannot be read. Check that the schema exists and that the user may create tables in it, or pass `createTable: false` and create them yourself.
- **`Workflow store get found a corrupt item.`** A row in the table is not a valid record, for example a hand-edited `value`. Fix or delete the row.
- **`Workflow store JSON cannot contain NUL (U+0000) characters`.** PostgreSQL `jsonb` cannot store U+0000. Remove it from the value before `put`.
- **An item is gone before you expected.** Its `ttlSeconds`, or the store's `defaultTtlSeconds`, has passed. Write it again with `ttlSeconds: null` to keep it with no expiry.

For namespace, size, collation and clock limits, see [TTL refresh rules and store limits](keep-long-term-memory-in-postgres-details.md#ttl-refresh-and-store-limits).

## Related

<!-- cards -->
- [Save checkpoints to your own store](save-checkpoints-to-your-own-store.md): keep workflow checkpoints in a database.
- [Isolate tenants](../memory/isolate-tenants.md): keep each tenant's memory apart.
- [Migrate from LangGraph](../../get-started/migrate/from-langgraph.md): the concept map.
<!-- /cards -->
