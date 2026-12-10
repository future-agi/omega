// retrievalMode "ann" adds a dense_vector mapping of vectorDimensions, writes it beside the exact
// vector, and sends a knn clause with k = annLimit; records outside the k get no semantic term.
// Without vectorDimensions the store refuses to open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ElasticMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../concept-embedder.ts";
import { startSearchStandIn } from "../../search-stand-in.ts";
import { main } from "./ann.ts";
import { http, liveSkip } from "../../../m07/live-server.ts";

test("ann mode maps dense_vector, sends knn with k = annLimit, and scores only the k", async (t) => {
  const server = await startSearchStandIn();
  t.after(() => server.close());
  const hits = await main(conceptEmbedder, { url: server.url });

  const mappings = server.indices.get("omega_memory_vectors")!.mappings as { properties: Record<string, unknown> };
  assert.deepEqual(mappings.properties.vec, { type: "dense_vector", dims: 3, index: true, similarity: "cosine" });
  const knn = server.requests.map((request) => (request.body as { knn?: Record<string, unknown> })?.knn).find(Boolean)!;
  assert.equal(knn.k, 1);
  assert.equal(knn.num_candidates, 64);
  assert.equal(hits[0]?.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.match(hits[0]?.reason ?? "", /Semantic similarity 1\.00/);
  const second = hits.find((hit) => hit.record.content.startsWith("Large invoices"));
  assert.doesNotMatch(second?.reason ?? "", /Semantic similarity/, "outside the k: no semantic term");
});

test("ann mode without vectorDimensions is refused", async (t) => {
  const server = await startSearchStandIn();
  t.after(() => server.close());
  await assert.rejects(
    ElasticMemoryStore.open({ elastic: { url: server.url }, retrievalMode: "ann" }),
    /needs `vectorDimensions`/
  );
  assert.equal(server.requests.length, 0, "refused before any request");
});

// Live: OMEGA_TEST_ELASTIC_URL=http://127.0.0.1:9200 node scripts/docs/run-snippets.mjs --only elastic-store-options/ann
test(
  "live: a real Elasticsearch knn search scores only the annLimit nearest records",
  { skip: liveSkip("OMEGA_TEST_ELASTIC_URL", "elasticsearch:8.15.3 on port 9200, security off") },
  async (t) => {
    const url = process.env.OMEGA_TEST_ELASTIC_URL!.replace(/\/$/, "");
    const indices = ["omega_memory_records", "omega_memory_vectors"];
    for (const name of indices) {
      const { status } = await http("HEAD", `${url}/${name}`, undefined, [404]);
      assert.equal(status, 404, `${name} already exists on ${url}; use an empty cluster`);
    }
    t.after(async () => {
      for (const name of indices) await http("DELETE", `${url}/${name}`, undefined, [404]);
    });
    const hits = await main(conceptEmbedder, { url });
    const mapping = (await http("GET", `${url}/omega_memory_vectors/_mapping`)).json as {
      omega_memory_vectors: { mappings: { properties: Record<string, unknown> } };
    };
    const vec = mapping.omega_memory_vectors.mappings.properties.vec as Record<string, unknown>;
    assert.deepEqual([vec.type, vec.dims, vec.index, vec.similarity], ["dense_vector", 3, true, "cosine"]);
    assert.equal(hits[0]?.record.content, "Invoices above 50,000 USD need a second signature.");
    assert.match(hits[0]?.reason ?? "", /Semantic similarity 1\.00/);
    const second = hits.find((hit) => hit.record.content.startsWith("Large invoices"));
    assert.doesNotMatch(second?.reason ?? "", /Semantic similarity/, "outside the k: no semantic term");
  }
);
