// In `ann` mode a search calls findNeighbors with neighborCount = annLimit, restricted to this
// prefix, vector datapoints, this embedder and the admitted ids. In `exact` mode it reads the
// admitted records' vectors by id and never calls findNeighbors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VertexVectorSearchMemoryStore } from "@omega/core";
import { conceptEmbedder } from "../../stand-ins-embedder.ts";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { vertexIndexFor, vertexVectorSearchStandIn } from "../../stand-ins-saas.ts";
import { main } from "./ann.ts";

const tokenSource = async () => "token-for-tests";

test("ann mode asks findNeighbors for annLimit candidates within the restricts", async () => {
  const vertex = vertexVectorSearchStandIn({ dimensions: 3 });
  const result = await withGlobalFetch(vertex.fetch, () =>
    main(conceptEmbedder(), { ...vertexIndexFor(vertex.service), vertex: { tokenSource } })
  );

  assert.deepEqual(result, {
    mode: "ann",
    hits: ["Invoices above 50,000 USD need a second signature.", "Signature cards are kept in the finance vault."]
  });
  const call = vertex.service.calls.find((entry) => entry.url.endsWith(":findNeighbors"));
  const query = (call?.body as { queries: { neighborCount: number; datapoint: { restricts: { namespace: string }[] } }[] }).queries[0]!;
  assert.equal(query.neighborCount, 16);
  assert.deepEqual(query.datapoint.restricts.map((r) => r.namespace), ["omega_ns", "omega_kind", "omega_space", "omega_id"]);
});

test("exact mode never calls findNeighbors", async () => {
  const vertex = vertexVectorSearchStandIn({ dimensions: 3 });
  await withGlobalFetch(vertex.fetch, async () => {
    const store = await VertexVectorSearchMemoryStore.open({ ...vertexIndexFor(vertex.service), vertex: { tokenSource }, embedder: conceptEmbedder() });
    await store.put({ scope: "global", content: "Invoices need a second signature.", tags: [], importance: 0.5 });
    await store.indexVectors();
    await store.search({ text: "who must sign the big bills", scopes: ["global"] });
  });
  assert.ok(!vertex.service.calls.some((entry) => entry.url.endsWith(":findNeighbors")));
});
