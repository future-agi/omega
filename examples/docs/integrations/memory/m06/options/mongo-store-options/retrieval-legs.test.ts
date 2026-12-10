// Vectors are documents in `<prefix>_vectors`, one per (space, rid): the embedder's id in `space`,
// the vector as JSON text in `vector`. delete removes the record's vectors in every space at once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MongoDbMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../concept-embedder.ts";
import { startMongoStandIn } from "../../mongodb-stand-in.ts";
import { main } from "./retrieval-legs.ts";

test("vector documents carry the embedder's space, and delete clears them", async (t) => {
  const server = await startMongoStandIn();
  t.after(() => server.close());
  const { indexed, semantic, multiHop, deleted } = await main(conceptEmbedder, { port: server.port });

  assert.equal(indexed, 3);
  assert.equal(semantic[0]?.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.equal(semantic[0]?.score.toFixed(2), "121.10");
  assert.deepEqual(multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  const vectors = server.databases.get("omega_memory")!.get("omega_memory_vectors")!;
  assert.equal(vectors.length, 2);
  assert.ok(vectors.every((doc) => doc.space === "concept-v1" && typeof doc.vector === "string"));
  assert.equal(vectors.some((doc) => doc.rid === deleted), false);
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async (t) => {
  const server = await startMongoStandIn();
  t.after(() => server.close());
  let consulted = 0;
  let selected = 0;
  const store = await MongoDbMemoryStore.open({
    mongo: { port: server.port },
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
