// Pins the "What happens" table: cost first, then the lower awarded load, then the higher confidence,
// then the first bid seen; majority needs more than half the weight, byzantine two thirds; fusion
// orders by confidence. An empty bid list throws.
import assert from "node:assert/strict";
import { test } from "node:test";
import { consensus, selectBid } from "@omega/core";
import { main } from "./what-happens.ts";

test("the table the page shows", async () => {
  assert.deepEqual(await main(), [
    "selectBid",
    "  lowest cost wins: cy",
    "  tie on cost: higher confidence: cy",
    "  tie on cost: less-loaded first: ana",
    "  full tie: first seen: ana",
    "consensus",
    "  majority: true",
    "  byzantine: false",
    'weightedFusion: "Draft B\\n---\\nDraft A"'
  ]);
});

test("edge cases", () => {
  assert.throws(() => selectBid([]), /bids must not be empty/);
  assert.equal(consensus([]), false);
  assert.equal(consensus([{ agentId: "a", approve: true, weight: 0 }]), false);
});
