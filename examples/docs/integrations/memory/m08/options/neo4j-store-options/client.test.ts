// The injected client carries every statement: two index statements and a sequence read at open,
// one MERGE per put, one record load per search. A `neo4j` block passed next to `client` is never
// used to build a second transport.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Neo4jMemoryStore } from "@omega/memory";
import { createCypherGraphStandIn, neo4jQueryApiFetch, withGlobalFetch } from "../../stand-ins-graph.ts";
import { main } from "./client.ts";

test("every statement goes through the injected client", async () => {
  const server = neo4jQueryApiFetch();
  const counts = await withGlobalFetch(server.fetch, () => main());
  assert.deepEqual(counts, { CREATE: 2, MATCH: 2, MERGE: 1 });
  assert.equal(server.requests.length, 5);
});

test("with client set, the neo4j block is ignored", async () => {
  const graph = createCypherGraphStandIn();
  const neverCalled = (async () => {
    throw new Error("the neo4j block must not be used when client is set");
  }) as typeof fetch;
  const store = await Neo4jMemoryStore.open({ client: graph, neo4j: { fetch: neverCalled } });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  assert.equal(graph.records.length, 1);
});
