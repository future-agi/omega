// Passing `gist` turns the rescue on: the reply, ranked third on wording, has the best gist cosine
// and moves behind rank 1. Without a gist vector it cannot be rescued, and the best record that has
// one is stamped instead.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./gist-leg.ts";

test("searchMemoryRecords rescues from precomputed gist vectors", async (t) => {
  t.mock.method(console, "log", () => {});
  const runs = await main();
  assert.deepEqual(runs["no gist leg"], [
    "We start kayak trips at the north dock.",
    "We open the kayak rental desk at nine.",
    "Lee: in the end we took the one Sam liked."
  ]);
  assert.deepEqual(runs["gist vectors for all three"], [
    "We start kayak trips at the north dock.",
    "Lee: in the end we took the one Sam liked.  (gist 1, from #3)",
    "We open the kayak rental desk at nine."
  ]);
  assert.deepEqual(runs["no gist vector for the reply"], [
    "We start kayak trips at the north dock.",
    "We open the kayak rental desk at nine.  (gist 0.6, from #2)",
    "Lee: in the end we took the one Sam liked."
  ]);
});
