# Schedule runs and keep memory from code
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/schedule-and-store applies-to=sdk -->

Start runs of a deployed agent on a schedule, and keep JSON objects on the deployment that your code reads and searches later, with `connect`.

## When to use

- **A deployed agent should run at set times,** such as every weekday morning ([Create a cron](#create-a-cron)).
- **A schedule should stop for a while** without being lost ([Pause and resume a cron](#pause-and-resume-a-cron)).
- **Your code keeps small records on the deployment,** such as a user's preferences, and finds them by text or field ([Put an item and read it back](#put-an-item-and-read-it-back)).

## When not to use

- **You manage crons from a terminal** ([`omega deploy cron`](../../deploy/crons.md#omega-deploy-cron)).
- **You want one run on demand** ([Call a deployed agent from code](../../deploy/connect-to-a-deployment.md)).
- **You back up or restore memory files** ([Operate memory stores](../../deploy/memory-operations.md)).

## Before you start

- A deployment's URL and token ([Call a deployed agent from code](../../deploy/connect-to-a-deployment.md) shows where they come from), and `@omega/sdk` ([Installation](../../get-started/installation.md)).
- An entry to run. The examples use `support`, from the support-bot example.

## Steps

Each step takes the client `connect(url, { token })` returns. Each file's `main` connects and runs its steps; without arguments it reads `SUPPORT_BOT_URL` and `SUPPORT_BOT_TOKEN`.

<!-- steps -->
### Create a cron

<!-- include: examples/docs/how-to/deploy/schedule-and-store/schedule.ts#L3-L15 -->
```ts
import { connect, type RemoteAgentClient } from "@omega/sdk";

// Step 1: create a cron that runs the support entry at 09:00 Berlin time on weekdays.
export async function createCron(client: RemoteAgentClient) {
  const cron = await client.crons.create({
    entry: "support",
    schedule: "0 9 * * 1-5", // (1)
    timezone: "Europe/Berlin",
    input: "List the orders still open from yesterday."
  });
  console.log("created", cron.id, cron.schedule, cron.timezone);
  return cron;
}
```

<!-- annotations -->
1. Five fields (minute, hour, day of month, month, day of week) or `@hourly`, `@daily`, `@weekly`, `@monthly`, read in `timezone` (default UTC). At most once a minute.

Each firing starts a background run of the entry. The cron that comes back has its `id` and `nextRunAt`, not its `input`. For firings on one thread use `createForThread(threadId, request)`; for a new thread each time, add `newThread: true`.

### List the crons and the limit

<!-- include: examples/docs/how-to/deploy/schedule-and-store/schedule.ts#L17-L23 -->
```ts
// Step 2: list the deployment's crons, and the most it takes.
export async function listCrons(client: RemoteAgentClient) {
  const { crons, limit } = await client.crons.list();
  console.log(`${crons.length} of ${limit} crons`);
  for (const cron of crons) console.log(cron.id, cron.paused ? "paused" : "active");
  return { crons, limit };
}
```

`limit` is the most crons the deployment takes.

### Pause and resume a cron

<!-- include: examples/docs/how-to/deploy/schedule-and-store/schedule.ts#L25-L32 -->
```ts
// Step 3: pause the cron, then resume it.
export async function pauseAndResume(client: RemoteAgentClient, cronId: string) {
  const paused = await client.crons.pause(cronId);
  console.log("paused", paused.nextRunAt); // (1)
  const resumed = await client.crons.resume(cronId);
  console.log("resumed", resumed.paused);
  return { paused, resumed };
}
```

<!-- annotations -->
1. A paused cron fires nothing, and its `nextRunAt` is `null`. After `resume` it fires at its next scheduled time; a firing missed while paused is not run, and shows as `lastSkippedAt`.

### Delete a cron

<!-- include: examples/docs/how-to/deploy/schedule-and-store/schedule.ts#L34-L39 -->
```ts
// Step 4: delete the cron.
export async function deleteCron(client: RemoteAgentClient, cronId: string) {
  const deleted = await client.crons.delete(cronId);
  console.log("deleted", deleted.id);
  return deleted;
}
```

An unknown id is refused with 404 `not_found`.

### Run the cron steps

<!-- include: examples/docs/how-to/deploy/schedule-and-store/schedule.ts#L41-L52 -->
```ts
// Step 5: connect with the deployment's URL and token, then run the steps.
export async function main(
  url = process.env.SUPPORT_BOT_URL ?? "",
  token = process.env.SUPPORT_BOT_TOKEN ?? ""
) {
  const client = connect(url, { token });
  const cron = await createCron(client);
  const listed = await listCrons(client);
  const { paused, resumed } = await pauseAndResume(client, cron.id);
  const deleted = await deleteCron(client, cron.id);
  return { cron, listed, paused, resumed, deleted };
}
```

### Put an item and read it back

A namespace is an array of strings, such as `["users", "u1"]`, and a key names one item in it.

<!-- include: examples/docs/how-to/deploy/schedule-and-store/store.ts#L3-L14 -->
```ts
import { connect, type RemoteAgentClient } from "@omega/sdk";

// Step 1: put an item, then read it back.
export async function putAndGet(client: RemoteAgentClient) {
  const value = { language: "German", channel: "email" };
  const put = await client.store.putItem(["users", "u1"], "preferences", value, {
    ttlSeconds: 30 * 24 * 60 * 60 // (1)
  });
  const item = await client.store.getItem(["users", "u1"], "preferences");
  console.log(item.key, JSON.stringify(item.value));
  return { put, item };
}
```

<!-- annotations -->
1. Whole seconds before the item expires. Without it, the item stays unless deleted.

A put replaces the item under the same namespace and key. A missing or expired item is refused with 404 `not_found`.

### Search the store

<!-- include: examples/docs/how-to/deploy/schedule-and-store/store.ts#L16-L25 -->
```ts
// Step 2: search the items in every namespace that starts with "users".
export async function search(client: RemoteAgentClient) {
  const found = await client.store.searchItems(["users"], {
    query: "german", // (1)
    filter: { channel: "email" }, // (2)
    limit: 5
  });
  console.log(found.mode, found.items.map((item) => item.key).join(", "));
  return found;
}
```

<!-- annotations -->
1. Without an embedder on the server, a case-insensitive match against the stored JSON (`found.mode` is `lexical`); with one, `semantic`.
2. Top-level fields: a value, or `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte` (ordering on numbers only).

### List the namespaces

<!-- include: examples/docs/how-to/deploy/schedule-and-store/store.ts#L27-L32 -->
```ts
// Step 3: list the namespaces that hold items.
export async function listNamespaces(client: RemoteAgentClient) {
  const namespaces = await client.store.listNamespaces({ prefix: ["users"] });
  console.log(namespaces.map((namespace) => namespace.join("/")).join(", "));
  return namespaces;
}
```

Only namespaces holding live items are listed. In `prefix`, `"*"` matches any one part.

### Delete the item

<!-- include: examples/docs/how-to/deploy/schedule-and-store/store.ts#L34-L39 -->
```ts
// Step 4: delete the item.
export async function forget(client: RemoteAgentClient) {
  const deleted = await client.store.deleteItem(["users", "u1"], "preferences");
  console.log("deleted", deleted.deleted);
  return deleted;
}
```

### Run the store steps

<!-- include: examples/docs/how-to/deploy/schedule-and-store/store.ts#L41-L52 -->
```ts
// Step 5: connect with the deployment's URL and token, then run the steps.
export async function main(
  url = process.env.SUPPORT_BOT_URL ?? "",
  token = process.env.SUPPORT_BOT_TOKEN ?? ""
) {
  const client = connect(url, { token });
  const { put, item } = await putAndGet(client);
  const found = await search(client);
  const namespaces = await listNamespaces(client);
  const deleted = await forget(client);
  return { put, item, found, namespaces, deleted };
}
```
<!-- /steps -->

<details><summary>Source</summary>

The client's crons and store: `packages/sdk/src/remote/client.ts:1778-1950`; what a cron create takes and a cron shows: `packages/sdk/src/remote/types.ts:1549-1684`; the store's options: `packages/sdk/src/remote/types.ts:1810-1862`. The schedule aliases: `packages/studio-protocol/src/crons.ts:21-27`. Resume sets the next firing from the current time and records a missed one as skipped: `packages/studio/src/runs/crons-shared.ts:133-139`. The store's checks, put, listing, delete and search: `packages/agent-server/src/serve/memory-store.ts:358-599`.

</details>

## Check that it works

The test serves the support-bot example with `omega serve` on 127.0.0.1 and runs both files against it, with no API key:

<!-- verified-by: examples/docs/how-to/deploy/schedule-and-store/schedule-and-store.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/how-to/deploy/schedule-and-store/schedule-and-store.test.ts
```

It checks that the cron is created, listed as one of 50, paused with no next run, resumed and deleted, and that the item is read back, found by a `lexical` search, listed under `users/u1` and deleted.

## Limits

> [!WARNING]
> **Limits.**
> - The SDK’s `crons.create()` does not send an `Idempotency-Key`. Before retrying a timed-out SDK create, check `list()` for the schedule. When calling the [native HTTP API](../../deploy/crons.md) directly, send a key and reuse it on retries.
> - Both HTTP create routes, `POST /studio/v1/crons` and `POST /studio/v1/threads/{threadId}/crons`, take an `Idempotency-Key`. A create sent twice without one makes two crons.
> - A deployment takes at most the `limit` that `list()` returns (50 on `omega serve`); past it, a create is refused with 409 `cron_limit`.
> - A namespace is an array of up to 8 non-empty strings (128 bytes each), a key is 1 to 256 bytes, and a value is a JSON object. `ttlSeconds` runs from 1 to 31536000.
> - A `query` is semantic only when the server has an embedder (`OMEGA_STORE_EMBEDDER`, set to `./<file>.js#<export>`); otherwise it is a text match. `found.mode` says which ran.
> - For your own uncached embedder, `OMEGA_STORE_EMBEDDING_CACHE_ENTRIES` and `OMEGA_STORE_EMBEDDING_CACHE_BYTES` cache document vectors in memory; a new model needs another `id`.

<details><summary>Source</summary>

The SDK does not forward an Idempotency-Key on a cron create: `packages/sdk/src/remote/client.ts:1779-1782`, `packages/sdk/src/remote/types.ts:1698-1701`. The limit in `list()` and its refusal: `packages/agent-server/src/serve/crons.ts:531-538`, `packages/studio-protocol/src/crons.ts:29-30`, `packages/studio/src/runs/crons.ts:147-155`. Namespace, key, TTL and value checks: `packages/agent-server/src/serve/memory-store.ts:96-99`, `packages/agent-server/src/serve/memory-store.ts:400-411`. The search mode: `packages/agent-server/src/serve/memory-store.ts:571-571`; the embedder setting: `packages/agent-server/src/serve/memory-store-config.ts:12-32`. The vector cache: `packages/agent-server/src/serve/memory-store-embedding-cache.ts:22-44`, `packages/agent-server/src/serve/memory-store-config.ts:34-52`.

</details>

## If something goes wrong

- **409 `cron_limit`.** Delete crons you do not need anymore.
- **400 `invalid_cron`.** The schedule has six fields, fires more than once a minute or names another alias, or `timezone` is not an IANA name. The message says which.
- **A `lexical` search finds nothing.** The query must appear in the stored JSON, apart from case.
- **503 `embedding_unavailable`.** The server's embedder failed; search with `filter` alone, or fix it.
- **`invalid_request` with no status.** A namespace was a string; pass an array.
- **401 `invalid_token` on every call.** The token is not the server's.

## Related

<!-- cards -->
- [Crons](../../deploy/crons.md): the schedule rules, how a cron fires, and the `omega deploy cron` commands.
- [Call a deployed agent from code](../../deploy/connect-to-a-deployment.md): `connect`, runs and threads.
- [Payload-aware store policy](../../deploy/store-policy.md): limit callers to one subtree of namespaces.
- [SDK and core exports](../../reference/sdk-api.md): `connect` and the rest of `@omega/sdk`.
<!-- /cards -->
