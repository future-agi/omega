// With `vectorDimensions`, the vectors collection is created with a sized cosine vector and each
// vector point carries the native vector. `exact` scrolls the admitted points; `ann` sends one
// `points/search` with `limit: annLimit`, so only the nearest record keeps its semantic term.
// Without `vectorDimensions`, `ann` has no index to ask and scrolls instead.
import assert from "node:assert/strict";
import { test } from "node:test";
import { QdrantMemoryStore } from "@omega/memory";
import { createQdrantStandIn } from "../../qdrant-server.ts";
import { conceptEmbedder, withServed } from "../../wire.ts";
import { http, liveSkip } from "../../live-server.ts";
import { main } from "./ann.ts";

const URL_DEFAULT = "http://127.0.0.1:6333";
const EXACT = [
  "121.10 Invoices above 50,000 USD need a second signature.",
  "74.78 Bills are paid on the fifth of each month.",
  "3.50 The espresso machine is descaled every March."
];
const ANN = [
  "121.10 Invoices above 50,000 USD need a second signature.",
  "5.50 Bills are paid on the fifth of each month.",
  "3.50 The espresso machine is descaled every March."
];

test("retrievalMode, annLimit and vectorDimensions", async () => {
  const qdrant = createQdrantStandIn();
  const { result, calls } = await withServed(URL_DEFAULT, (m, p, b) => qdrant.handle(m, p, b), () =>
    main(conceptEmbedder, { url: URL_DEFAULT })
  );
  const created = calls.find((call) => call.method === "PUT" && call.path === "/collections/omega_memory_vectors");
  assert.deepEqual(created?.body, { vectors: { size: 4, distance: "Cosine" } });
  assert.deepEqual(result.exact, EXACT);
  assert.deepEqual(result.ann, ANN);
  const searches = calls.filter((call) => call.path === "/collections/omega_memory_vectors/points/search");
  assert.equal(searches.length, 1);
  assert.equal((searches[0]!.body as { limit: number }).limit, 1);
});

test("ann without vectorDimensions scrolls, as exact does", async () => {
  const qdrant = createQdrantStandIn();
  const { calls } = await withServed(URL_DEFAULT, (m, p, b) => qdrant.handle(m, p, b), async () => {
    const store = await QdrantMemoryStore.open({ qdrant: { url: URL_DEFAULT }, embedder: conceptEmbedder, retrievalMode: "ann" });
    await store.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
    await store.indexVectors();
    await store.search({ text: "who must sign the big bills", scopes: ["global"] });
  });
  assert.equal(calls.filter((call) => call.path.endsWith("/points/search")).length, 0);
});

// Live: docker run -d --name omega-qdrant -p 6333:6333 qdrant/qdrant:v1.15.1
//       OMEGA_TEST_QDRANT_URL=http://127.0.0.1:6333 node scripts/docs/run-snippets.mjs --only qdrant-store-options/ann
test(
  "live: a real Qdrant HNSW search gives the semantic term to the annLimit nearest records only",
  { skip: liveSkip("OMEGA_TEST_QDRANT_URL", "docker run -p 6333:6333 qdrant/qdrant:v1.15.1") },
  async (t) => {
    const url = process.env.OMEGA_TEST_QDRANT_URL!.replace(/\/$/, "");
    const names = ["omega_memory_records", "omega_memory_vectors"];
    for (const name of names) {
      const exists = (await http("GET", `${url}/collections/${name}/exists`)).json as { result: { exists: boolean } };
      assert.equal(exists.result.exists, false, `${name} already exists on ${url}; use an empty server`);
    }
    t.after(async () => {
      for (const name of names) await http("DELETE", `${url}/collections/${name}`, undefined, [404]);
    });
    const result = await main(conceptEmbedder, { url });
    const info = (await http("GET", `${url}/collections/omega_memory_vectors`)).json as {
      result: { config: { params: { vectors: unknown } } };
    };
    assert.deepEqual(info.result.config.params.vectors, { size: 4, distance: "Cosine" });
    assert.deepEqual(result.exact, EXACT);
    assert.deepEqual(result.ann, ANN, "only the nearest record keeps its semantic term");
  }
);
