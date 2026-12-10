// Vectors are rows of `<prefix>_vectors` keyed by (space, rid); delete removes the record's rows
// in every space with one statement.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MySqlMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../concept-embedder.ts";
import { startMySqlStandIn } from "../../mysql-stand-in.ts";
import { main } from "./retrieval-legs.ts";

test("vectors per embedder space; delete clears them", async (t) => {
  const server = await startMySqlStandIn();
  t.after(() => server.close());
  const { indexed, semantic, multiHop, deleted } = await main(conceptEmbedder, { port: server.port, database: "omega" });
  assert.equal(indexed, 3);
  assert.equal(semantic[0]?.score.toFixed(2), "121.10");
  assert.deepEqual(multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  const vectors = server.tables.get("omega.omega_memory_vectors")!;
  assert.equal(vectors.length, 2);
  assert.ok(vectors.every((row) => row.cells.space === "concept-v1"));
  assert.equal(vectors.some((row) => row.cells.rid === deleted), false);
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async (t) => {
  const server = await startMySqlStandIn();
  t.after(() => server.close());
  let consulted = 0;
  let selected = 0;
  const store = await MySqlMemoryStore.open({
    mysql: { port: server.port, database: "omega" },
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
