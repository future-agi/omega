// The pgvector options pass through: the tables carry the prefix, the ANN column and index exist,
// and the legs rank.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openSupabasePgVectorStore } from "@omega/memory";
import { conceptEmbedder } from "../../concept-embedder.ts";
import { pgStandIn } from "../../pgvector-stand-in.ts";
import { main } from "./pgvector-options.ts";

test("tablePrefix, ANN and the legs reach PgVectorMemoryStore unchanged", async () => {
  const client = pgStandIn();
  const hits = await main(conceptEmbedder, client);
  const sql = client.statements.map((statement) => statement.sql).join("\n");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS support_memory_records/);
  assert.match(sql, /approx vector\(3\)/);
  assert.match(sql, /support_memory_vectors_hnsw ON support_memory_vectors USING hnsw/);
  assert.match(sql, /LIMIT 16/);
  assert.equal(hits[0]?.record.content, "Refund requests over 500 EUR go to finance.");
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async () => {
  let consulted = 0;
  let selected = 0;
  const store = await openSupabasePgVectorStore({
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
  await store.close();
  assert.equal(consulted, 0);
  assert.equal(selected, 1);
});
