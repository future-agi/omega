// With equal similarity, the key decides; with applyPerfBias, the track record does, and a steeper
// exponent punishes failures harder. A repeated key is refused; lineage walks back to the root.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./library.ts";

test("performance bias and the append input", async () => {
  assert.deepEqual(await main(), {
    byKey: ["fetch_pdf:v1 1.00", "fetch_pdf:v2 1.00"],
    byTrackRecord: ["fetch_pdf:v2 1.00", "fetch_pdf:v1 0.50"],
    steeper: ["fetch_pdf:v2 1.00", "fetch_pdf:v1 0.25"],
    duplicate: "duplicate_key",
    lineage: ["fetch_pdf:v1", "fetch_pdf:v2"],
    v1Defaults: { scope: "private", authorAgentId: "" }
  });
});
