// The legs work as on every store, and vectors are read by exact retrieval: no knn clause is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenSearchMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../concept-embedder.ts";
import { startSearchStandIn } from "../../search-stand-in.ts";
import { main } from "./retrieval-legs.ts";

test("semantic and multi-hop recall, with exact vector reads only", async (t) => {
  const server = await startSearchStandIn({ distribution: "opensearch" });
  t.after(() => server.close());
  const { indexed, semantic, multiHop } = await main(conceptEmbedder, { url: server.url });
  assert.equal(indexed, 3);
  assert.equal(semantic[0]?.score.toFixed(2), "121.10");
  assert.equal(multiHop[1]?.record.content, "The quarterly ledger reconciliation moved to the second week of March.");
  assert.ok(server.requests.every((request) => (request.body as { knn?: unknown })?.knn === undefined));
  const mappings = server.indices.get("omega_memory_vectors")!.mappings as { properties: Record<string, unknown> };
  assert.equal(mappings.properties.vec, undefined, "no dense_vector field");
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async (t) => {
  const server = await startSearchStandIn({ distribution: "opensearch" });
  t.after(() => server.close());
  let consulted = 0;
  let selected = 0;
  const store = await OpenSearchMemoryStore.open({
    opensearch: { url: server.url },
    vectorSource: { vectorSearch: () => { consulted += 1; return undefined; } },
    selector: { id: "pick-last", select: async (request) => { selected += 1; return { text: request.candidates[request.candidates.length - 1]!.id }; } }
  });
  await store.put({ scope: "global", content: "Invoices need a signature.", tags: [], importance: 0.5 });
  await store.put({ scope: "global", content: "Small invoices need no second signature.", tags: [], importance: 0.5 });
  const hits = await store.search({ text: "invoices", scopes: ["global"], limit: 1, retrieval: { answerTimeSelection: true } });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.selection?.selector, "pick-last");
  assert.equal(hits[0]!.selection?.retrievedRank, 1, "the selector's pick, not the retrieval order");
  await store.close();
  assert.equal(consulted, 0);
  assert.equal(selected, 1);
});
