// Vectors are rows of `omega_vectors` in the (prefix, space) partition; the embedder is registered
// in `omega_spaces`, and delete removes the record's vector in every registered space.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CassandraMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../concept-embedder.ts";
import { startCassandraStandIn } from "../../cassandra-stand-in.ts";
import { main } from "./retrieval-legs.ts";

test("vectors in the embedder's partition; delete clears them", async (t) => {
  const server = await startCassandraStandIn();
  t.after(() => server.close());
  const { indexed, semantic, multiHop, deleted } = await main(conceptEmbedder, { port: server.port });
  assert.equal(indexed, 3);
  assert.equal(semantic[0]?.score.toFixed(2), "121.10");
  assert.deepEqual(multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  const vectors = server.tables.get("omega_memory.omega_vectors")!;
  assert.equal(vectors.length, 2);
  assert.ok(vectors.every((row) => row.space === "concept-v1" && row.prefix === "omega_memory"));
  assert.equal(vectors.some((row) => row.id === deleted), false);
  assert.deepEqual(server.tables.get("omega_memory.omega_spaces"), [{ prefix: "omega_memory", space: "concept-v1" }]);
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async (t) => {
  const server = await startCassandraStandIn();
  t.after(() => server.close());
  let consulted = 0;
  let selected = 0;
  const store = await CassandraMemoryStore.open({
    cassandra: { port: server.port },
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
