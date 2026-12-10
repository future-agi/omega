// The query shares no word with any record, so the default floor returns nothing; the negative floor
// returns the whole admitted set at score 0, and the custom leg keeps only the freeze record.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./extend-leg.ts";

test("a negative minScore exposes the admitted set to a leg of your own", async (t) => {
  t.mock.method(console, "log", () => {});
  const { floorZero, everything, reranked } = await main();
  assert.equal(floorZero.length, 0);
  assert.equal(everything.length, 3);
  assert.ok(everything.every((result) => result.score === 0));
  assert.deepEqual(reranked.map((result) => [result.score, result.record.content]), [
    [5, "Deploy freezes apply from December 20 to January 3."]
  ]);
});
