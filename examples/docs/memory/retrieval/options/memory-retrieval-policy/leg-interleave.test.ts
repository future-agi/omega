// The store keeps the additive head and moves the embedding leg's best match up to second place. The
// pure function keeps the first ranking's head and alternates the second ranking into every second slot.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./leg-interleave.ts";

test("legInterleave reorders a store search below rank 1; interleaveRankings alternates two orders", async (t) => {
  t.mock.method(console, "log", () => {});
  const { search, interleaved } = await main();
  assert.deepEqual(search.off, [
    "Refund approval needs a manager.",
    "Refund disputes are rare.",
    "Refund emails use the billing template.",
    "Money back requests need a sign off from the finance lead."
  ]);
  assert.deepEqual(search.on, [
    "Refund approval needs a manager.",
    "Money back requests need a sign off from the finance lead.",
    "Refund disputes are rare.",
    "Refund emails use the billing template."
  ]);
  assert.deepEqual(interleaved, ["a", "d", "b", "c"]);
});
