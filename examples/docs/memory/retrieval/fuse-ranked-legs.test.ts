// RRF: 2/(60+1) + 1/(60+3) puts c first. Linear: the worst hit of each leg contributes exactly 0,
// the same as a leg that never returned the record.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fuse-ranked-legs.ts";

test("fuseRankedLegs ranks by position under rrf and by min-max score under linear", async (t) => {
  t.mock.method(console, "log", () => {});
  const { rrf, linear } = await main();
  assert.deepEqual(rrf.map((hit) => hit.id), ["c", "a", "b"]);
  assert.equal(rrf[0]!.score, Number((2 / 61 + 1 / 63).toFixed(8)));
  assert.deepEqual(rrf[2]!.legs.map((leg) => leg.leg), ["keyword"]);
  assert.deepEqual(linear.map((hit) => [hit.id, hit.score]), [["c", 2], ["a", 1], ["b", 0.5]]);
  assert.equal(linear[0]!.legs.find((leg) => leg.leg === "keyword")!.contribution, 0);
});
