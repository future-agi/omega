// Vectors are rows of `<prefix>_vectors`: the embedder's id and the exact float64 array. The legs
// rank as on every store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PgVectorMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../concept-embedder.ts";
import { pgStandIn } from "../../pgvector-stand-in.ts";
import { main } from "./retrieval-legs.ts";

test("vectors are stored per embedder, and the legs rank as documented", async () => {
  const client = pgStandIn();
  const { indexed, semantic, multiHop } = await main(conceptEmbedder, client);
  assert.equal(indexed, 3);
  const rows = [...client.vectors.get("omega_memory_vectors")!.values()];
  assert.ok(rows.every((row) => row.embedderId === "concept-v1"));
  assert.equal(semantic[0]?.score.toFixed(2), "121.10");
  assert.deepEqual(multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async () => {
  let consulted = 0;
  let selected = 0;
  const store = await PgVectorMemoryStore.open({
    client: pgStandIn(),
    vectorSource: { vectorSearch: () => { consulted += 1; return undefined; } },
    selector: { id: "pick-last", select: async (request) => { selected += 1; return { text: request.candidates[request.candidates.length - 1]!.id }; } }
  });
  await store.put({ scope: "global", content: "Invoices need a signature.", tags: [], importance: 0.5 });
  await store.put({ scope: "global", content: "Small invoices need no second signature.", tags: [], importance: 0.5 });
  const hits = await store.search({ text: "invoices", scopes: ["global"], limit: 1, retrieval: { answerTimeSelection: true } });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.selection?.selector, "pick-last");
  assert.equal(hits[0]!.selection?.retrievedRank, 1, "the selector's pick, not the retrieval order");
  assert.equal(consulted, 0);
  assert.equal(selected, 1);
});
