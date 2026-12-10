// Each extra leg that scored a record gets its own row, the graph hop is named, and the rows add up
// to the ranker's score within the published rounding.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./legs.ts";

test("embedding, graph, bm25 and re-admission rows reconcile against the ranker's score", async (t) => {
  t.mock.method(console, "log", () => {});
  const explanation = await main();
  const [first, second, third] = explanation.surfaced;

  assert.equal(first!.content, "Vega Cluster runs the nightly ETL job.");
  assert.deepEqual(first!.contributions.map((term) => term.signal), [
    "keyword", "entity", "importance", "recency", "usageDecay", "embedding", "graph", "bm25"
  ]);
  assert.deepEqual(first!.association && [first!.association.hops, first!.association.viaEntity], [
    0, "ent:proper:vega cluster"
  ]);

  // Reached only through the graph (and the embedding leg): no keyword row, one re-admission row.
  assert.equal(second!.content, "The nightly ETL job feeds the pricing model.");
  assert.deepEqual(second!.contributions.map((term) => term.signal), ["embedding", "graph", "readmissionDecay"]);
  assert.equal(second!.association?.viaEntity, "ent:noun_phrase:nightly etl job");
  assert.equal(second!.association?.hops, 1);

  assert.equal(third!.content, "The Orion cluster hosts the staging database.");
  assert.ok(third!.contributions.some((term) => term.signal === "bm25" && term.raw < 1));
  for (const row of explanation.surfaced) {
    assert.equal(row.arithmeticReconciled, true);
    assert.ok(row.unaccountedScore !== 0 && Math.abs(row.unaccountedScore) < 1e-4);
  }
});
