// The precomputed graph leg adds weight x proximity: 4 x 1 to the record that names Vega Cluster,
// 4 x 0.5 to the record one hop away, which it also admits. Raising `weight` to 12 triples both.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./graph-leg.ts";

test("searchMemoryRecords adds the precomputed graph leg at its weight", async (t) => {
  t.mock.method(console, "log", () => {});
  const { leg, runs } = await main();
  assert.deepEqual(leg.seedEntities, ["vega cluster"]);
  assert.equal(leg.extractorId, "omega-deterministic-graph-extractor/v0");
  assert.deepEqual(leg.hops, [0, 1]);
  assert.deepEqual(runs["no graph leg"], ["6.7000  Vega Cluster runs the nightly ETL job."]);
  assert.deepEqual(runs["graph leg"], [
    "10.7000  Vega Cluster runs the nightly ETL job.",
    "3.1000  The nightly ETL job feeds the pricing model."
  ]);
  assert.deepEqual(runs["graph leg, weight 12"], [
    "18.7000  Vega Cluster runs the nightly ETL job.",
    "7.1000  The nightly ETL job feeds the pricing model."
  ]);
});
