// Writes go to `<controlBaseUrl>/v1/<indexName>:upsertDatapoints`; reads go to
// `<queryBaseUrl>/v1/<endpointName>:readIndexDatapoints` with the deployed index id in the body.
// Without controlBaseUrl the host comes from the index name's location, and an index name without a
// location cannot be opened without one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VertexVectorSearchMemoryStore } from "@omega/core";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { vertexIndexFor, vertexVectorSearchStandIn } from "../../stand-ins-saas.ts";
import { main } from "./control-plane.ts";

const tokenSource = async () => "token-for-tests";

test("writes go to controlBaseUrl, reads to queryBaseUrl", async () => {
  const vertex = vertexVectorSearchStandIn({
    aliases: { "https://us-central1-aiplatform.private.example.com": "https://us-central1-aiplatform.googleapis.com" }
  });
  const index = vertexIndexFor(vertex.service);
  const listed = await withGlobalFetch(vertex.fetch, () => main({ ...index, vertex: { tokenSource } }));

  assert.deepEqual(listed, ["Keep all receipts."]);
  const writes = vertex.seen.filter((request) => request.url.endsWith(":upsertDatapoints"));
  assert.ok(writes.length >= 2);
  assert.ok(writes.every((request) => request.url === `https://us-central1-aiplatform.private.example.com/v1/${index.indexName}:upsertDatapoints`));
  const reads = vertex.service.calls.filter((call) => call.url.endsWith(":readIndexDatapoints"));
  assert.ok(reads.every((call) => call.url === `${index.queryBaseUrl}/v1/${index.endpointName}:readIndexDatapoints`));
  assert.ok(reads.every((call) => (call.body as { deployedIndexId: string }).deployedIndexId === index.deployedIndexId));
});

test("an index name without a location needs controlBaseUrl", async () => {
  const vertex = vertexVectorSearchStandIn();
  await assert.rejects(
    VertexVectorSearchMemoryStore.open({ ...vertexIndexFor(vertex.service), indexName: "indexes/123", vertex: { tokenSource } }),
    /cannot derive a control-plane host from index name "indexes\/123"; pass controlBaseUrl/
  );
});
