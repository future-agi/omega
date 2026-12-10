// Every call goes through the injected transport: the manifest read at open, the record and
// manifest writes for one put, and one read of the records for the search. A `vertex` block passed
// next to `transport` is never used to build a second transport.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VertexVectorSearchMemoryStore } from "@omega/core";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { vertexIndexFor, vertexVectorSearchStandIn } from "../../stand-ins-saas.ts";
import { main } from "./transport.ts";

test("every call goes through the injected transport", async () => {
  const vertex = vertexVectorSearchStandIn();
  const counts = await withGlobalFetch(vertex.fetch, () => main(vertexIndexFor(vertex.service), async () => "token-for-tests"));
  assert.deepEqual(counts, { readIndexDatapoints: 2, upsertDatapoints: 2 });
});

test("with transport set, the vertex block is ignored", async () => {
  const vertex = vertexVectorSearchStandIn();
  const store = await VertexVectorSearchMemoryStore.open({
    ...vertexIndexFor(vertex.service),
    transport: vertex.service.transport,
    vertex: { serviceAccountPath: "/nonexistent/key.json" }
  });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  assert.equal((await store.list()).length, 1);
});
