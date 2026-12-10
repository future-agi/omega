// A failed proposer is recorded and the layer carries on; a whole failed layer stops before the
// aggregator; a failed aggregator keeps the layers and its error as the cause.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./failures.ts";

test("proposer, layer and aggregator failures", async () => {
  assert.deepEqual(await main(), {
    partial: {
      output: "editor ok",
      layers: [[{ agentId: "analyst", answer: "analyst ok" }]],
      failures: [{ layer: 1, agentId: "critic", error: "critic is down" }]
    },
    wholeLayer: { stage: "layer", layer: 1, failed: ["analyst", "critic"], answered: [[]], cause: undefined },
    aggregator: {
      stage: "aggregator",
      layer: undefined,
      failed: [],
      answered: [["analyst", "critic"]],
      cause: "editor is down"
    }
  });
});
