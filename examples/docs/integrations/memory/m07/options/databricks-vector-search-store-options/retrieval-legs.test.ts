// With an embedder, `indexVectors()` writes one row per record into the vectors index, keyed by the
// embedder's space digest, and the semantic question finds the invoice rule. The graph leg reaches
// the schedule record. `embeddingWeight` scales the semantic term, and `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabricksVectorSearchMemoryStore, databricksVectorId } from "@omega/memory";
import { DATABRICKS_URL, RECORDS_INDEX, VECTORS_INDEX, databricksWorkspace } from "../../databricks-indexes.ts";
import { conceptEmbedder, withServed } from "../../wire.ts";
import { main } from "./retrieval-legs.ts";

const indexes = { recordsIndex: RECORDS_INDEX, vectorsIndex: VECTORS_INDEX };

test("vectors live in the vectors index, and the legs rank what the page says", async () => {
  const workspace = databricksWorkspace();
  const { result } = await withServed(DATABRICKS_URL, (method, path, body) => workspace.request(method, path, body), () =>
    main(conceptEmbedder, { workspaceUrl: DATABRICKS_URL, token: "docs-example-token" })
  );
  assert.equal(result.indexed, 3);
  const rows = [...workspace.rows(VECTORS_INDEX).values()];
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.id, databricksVectorId("concept-v1", String(row.record_id)));
    assert.equal(row.embedder_id, "concept-v1");
    assert.equal(typeof row.exact, "string", "the exact vector rides as JSON text");
  }
  assert.equal(result.semantic[0]!.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.equal(result.semantic[0]!.score.toFixed(2), "121.10");
  assert.deepEqual(result.multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  assert.match(String(result.multiHop[1]!.reason), /1 hop away/);
});

test("before indexVectors() the embedding leg has no vector to read", async () => {
  const store = await DatabricksVectorSearchMemoryStore.open({ client: databricksWorkspace(), ...indexes, embedder: conceptEmbedder });
  await store.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
  const query = { text: "who must sign the big bills", scopes: ["global" as const] };
  assert.deepEqual(await store.search(query), []);
  assert.equal(await store.indexVectors(), 1);
  assert.equal(await store.indexVectors(), 0);
  assert.equal((await store.search(query))[0]!.score.toFixed(2), "121.10");
});

test("embeddingWeight scales the semantic term; 0 removes it", async () => {
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const store = await DatabricksVectorSearchMemoryStore.open({ client: databricksWorkspace(), ...indexes, embedder: conceptEmbedder, embeddingWeight: weight });
    await store.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
    await store.indexVectors();
    scores[String(weight)] = (await store.search({ text: "who must sign the big bills", scopes: ["global"] }))[0]?.score.toFixed(2);
  }
  assert.deepEqual(scores, { "120": "121.10", "30": "31.10", "0": undefined });
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async () => {
  let consulted = 0;
  let selected = 0;
  const store = await DatabricksVectorSearchMemoryStore.open({
    client: databricksWorkspace(),
    ...indexes,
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
