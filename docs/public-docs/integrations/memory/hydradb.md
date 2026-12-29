# HydraDB
<!-- page: type=integration status=ready evidence=daemon vendor=hydradb package=@omega/memory import=@omega/memory live=live-pass live-checked=2026-12-28 -->

Keep agent memory in a HydraDB graph with `HydraDbMemoryStore`: each record is a node that holds its exact JSON, and each stored vector is a node linked to its record. The store talks to HydraDB over its HTTP query API with `fetch`, so there is no driver package to install.

## When to use

- **You already run HydraDB**, reached over the HTTP query API with no driver package ([Minimal example](#minimal-example)).
- **Answers depend on linked facts**: with `graph: true`, a question about a person reaches the project they lead ([Minimal example](#minimal-example)).
- **Tenants share one graph**, one `keyPrefix` each ([Memory backends](index.md)).

## When not to use

- **You run Neo4j**: use [Neo4j](neo4j.md), over its HTTP Query API.
- **You run Memgraph**: use [Memgraph](memgraph.md), over Bolt.
- **Several writers, or a large corpus**: use [pgvector](pgvector.md), which orders writes and has ANN mode.

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Records stored verbatim | yes | One `OmegaRecord` node per record, holding its exact `JSON.stringify` text |
| Embedding leg served from HydraDB | yes | `indexVectors()` writes one `OmegaVector` node per record and embedder |
| Graph and BM25 legs | yes | Computed in your process from the loaded records, not by Cypher traversal |
| Tenants on one graph | yes | `keyPrefix`, sent as a query parameter |
| ANN retrieval mode | no | Exact retrieval only; HydraDB has no vector index |
| Blocks, links and the operation log | no | Records and vectors only |

- **Import:** `import { HydraDbMemoryStore } from "@omega/memory"`. The same class is exported by `@omega/memory/backends` and `@omega/core`.
- **Needs:** a HydraDB server with the HTTP query API, port 8443 by default, a bearer token, graph id `default` and cell id `cell-0` unless you set others.
- **Reads environment variables as fallbacks:** `HYDRADB_URL`, `HYDRADB_TOKEN` and `HYDRADB_GRAPH` when the matching option is omitted.
- **Reference:** [Memory stores](../../memory/stores.md) documents the `MemoryStore` methods every backend shares. [Neo4j](neo4j.md) stores a similar graph shape over HTTP.

## Set up

<!-- steps -->
### Start HydraDB

For a local server, run the official image. The image defaults to `GRAPH_CYPHER_ENGINE=experimental`. Not run by CI:

<!-- verified-by: packages/memory/src/backends/memory-hydradb.docker.test.ts -->
```text
mkdir -p .hydradb/store .hydradb/cache
printf '%s\n' 'local-development-token-32-bytes' > .hydradb/auth-token
chmod 600 .hydradb/auth-token
docker run -d --name hydradb --user "$(id -u):$(id -g)" \
  -p 127.0.0.1:7687:7687 -p 127.0.0.1:8443:8443 -p 127.0.0.1:9090:9090 \
  -v "$PWD/.hydradb:/hydradb" \
  -e CLOUD_PROVIDER=local -e LOCAL_PATH=/hydradb/store \
  -e GRAPH_DATA_CACHE_DIR=/hydradb/cache \
  -e GRAPH_NAMESPACE=default -e GRAPH_ID=default \
  -e GRAPH_CELL_ID=cell-0 -e GRAPH_CELLS=cell-0 -e GRAPH_NODE_ID=node-0 \
  -e GRAPH_AUTH_TOKEN_FILE=/hydradb/auth-token -e GRAPH_ALLOW_PLAINTEXT=true \
  -e GRAPH_CYPHER_ENGINE=experimental \
  ghcr.io/hydra-db/hydradb:latest
```

### Point the store at the HTTP query API

`open` defaults to `http://127.0.0.1:8443`, graph `default`, cell `cell-0`, and the local development token when none is passed. Pass `url`, `token`, `graphId` and `cellId` for any other server.

### Open the store once per process

`open` sends no index DDL. It reads the insertion order of the records already stored and backfills tenant buckets. Keep one store per process and prefix: it assigns insertion order itself, so two processes writing one prefix can give two records the same position.
<!-- /steps -->

## Minimal example

Three facts go into HydraDB, and a question about Priya reaches the launch date through the project she leads:

<!-- include: examples/docs/integrations/memory/m08/hydradb.ts#L3-L32 -->
```ts
import { HydraDbMemoryStore, type HydraDbStoreOptions } from "@omega/memory";

const FACTS = [
  "Priya Raman leads Project Atlas.",
  "Project Atlas ships to customers in October.",
  "Espresso machines get descaled every March.",
];
const ACME = { scope: "workspace", workspaceId: "acme" } as const;

const LOCAL: HydraDbStoreOptions = {
  url: "http://127.0.0.1:8443",
  token: "local-development-token-32-bytes",
}; // (1)

export async function main(connection = LOCAL) {
  const store = await HydraDbMemoryStore.open({ ...connection, graph: true }); // (2)
  for (const content of FACTS) {
    await store.put({ ...ACME, content, tags: [], importance: 0.5 });
  }
  const hits = await store.search({
    text: "What is Priya Raman working on?",
    scopes: ["workspace"],
    workspaceId: "acme",
  });
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`); // (3)
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. A local server with the development token.
2. `graph: true` turns on the graph leg, which links records through the entities they name.
3. Prints each hit's score and text, as shown below.

Run against a local HydraDB server, it prints the two records it found, each with its score:

```text
9.50 Priya Raman leads Project Atlas.
2.80 Project Atlas ships to customers in October.
```

## How the data is stored

The store writes two kinds of node, both carrying a `prefix` property:

- `(:OmegaRecord {id, prefix, rid, rec, seq, bucket})`: HydraDB node `id` is a hashed integer derived from the prefix and the string record id. `rid` is the record id, `rec` its exact JSON text, `seq` its insertion position and `bucket` the tenant bucket. Replacing a record keeps its position.
- `(:OmegaVector {id, prefix, space, vec})-[:VECTOR_OF]->(:OmegaRecord)`: one node per record and embedder, with the embedder's `id` in `space` and the vector as JSON text in `vec`.

Record writes use HydraDB's UNWIND vertex upsert: `MERGE` on `id`, then `SET` one label and the properties. The vector edge is written with `MERGE` of the labelled path, because HydraDB's mutation engine rejects `MATCH` followed by relationship `MERGE`. `search` reads the admitted records under the prefix and asks HydraDB only for those records' vectors in the current embedder's space. Ranking, the graph leg and BM25 run in your process. `delete` probes the record, removes its vectors, then removes the record. Every value, the prefix included, is sent as a query parameter.

## Options

`HydraDbMemoryStore.open(options)` takes one options object.

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `client` | `HydraDbQueryClient` | No | — | The transport. Omit it to call the HTTP query API. |
| `url` | `string` | No | `"http://127.0.0.1:8443"` | Base URL of the HTTP query API. Falls back to `HYDRADB_URL`. |
| `token` | `string` | No | local development token | Bearer token. Falls back to `HYDRADB_TOKEN`. |
| `graphId` | `string` | No | `"default"` | Graph id in the request path. Falls back to `HYDRADB_GRAPH`. |
| `cellId` | `string` | No | `"cell-0"` | Cell id sent in every request body. |
| `namespace` | `string` | No | — | Sent as `X-Graph-Namespace` only when set. |
| `keyPrefix` | `string` | No | `"omega_memory"` | Tenancy prefix, sent as a query parameter. |
| `fetch` | `typeof fetch` | No | global `fetch` | Fetch implementation for the default HTTP transport. |
| `embedder` | `MemoryEmbedder` \| `null` | No | — | Text embedder for the embedding leg. |
| `graph` | `boolean` \| object | No | `false` | Turns on the graph leg. |
| `lexical` | `boolean` \| object \| `null` | No | `false` | Turns on the BM25 leg. |

`put` does not embed. Call `indexVectors()` after writing.

## Run the test

CI runs this page's example against an in-process stand-in. `memory-hydradb.docker.test.ts` runs the conformance kit when `GET /healthz` answers. The kit passed against `ghcr.io/hydra-db/hydradb:latest` on 2026-12-28. Not run by CI:

<!-- verified-by: examples/docs/integrations/memory/m08/hydradb.docker.test.ts -->
```text
pnpm --filter @omega/memory exec vitest run src/backends/memory-hydradb.docker.test.ts
```

## Limits

> [!WARNING]
> **Limits.**
> - HydraDB node ids are non-negative integers. This store hashes the string record id; two different ids that hash to the same integer would collide.
> - JavaScript numbers cannot hold every 63-bit integer, so the hash is kept inside the safe-integer range.
> - `search` reads the admitted records under the prefix on each call.
> - Retrieval is exact only.
> - Insertion order is assigned by the process that holds the store.
> - Each HTTP request is one statement.
> - The store keeps records and vectors only.
> - `vectorSource` is accepted and ignored.

## Related

<!-- cards -->
- [Memory stores](../../memory/stores.md): the `MemoryStore` methods and the built-in stores.
- [Neo4j](neo4j.md): a similar graph shape over Neo4j's HTTP Query API.
- [Memgraph](memgraph.md): the same graph shape over Bolt.
- [Memory backends](index.md): every backend compared, and how to choose one.
- [Custom backends](custom-backend.md): write your own store and hold it to the conformance kit.
<!-- /cards -->
