// Decay alone ranks the fresh, unrelated memory first. The graph lifts the record that names Vega
// Cluster and, one hop further, the record joined to it through "nightly ETL job". Depth 0 lifts only
// the seed's record; a tiny weight gives the order back to decay.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./graph.ts";

test("graph proximity re-ranks by association, bounded by graphDepth and graphWeight", async () => {
  const vega = "Vega Cluster runs the nightly ETL job.";
  const etl = "The nightly ETL job feeds the pricing model.";
  const cake = "There is cake in the break room.";
  assert.deepEqual(await main(), {
    decayOnly: [cake, vega, etl],
    withGraph: [vega, etl, cake],
    seedsOnly: [vega, cake, etl],
    light: [cake, vega, etl]
  });
});
