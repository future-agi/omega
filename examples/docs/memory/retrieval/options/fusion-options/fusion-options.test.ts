// a and b tie in the keyword leg. average: both rank 1.5. position: a is 1, b is 2. A small k makes
// rank 1 worth far more than rank 2; limit keeps the first result only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fusion-options.ts";

test("k, ties and limit change the fused list", async (t) => {
  t.mock.method(console, "log", () => {});
  const fused = await main();
  const rrf = (k: number, ...ranks: number[]) => Number(ranks.reduce((s, x) => s + 1 / (k + x), 0).toFixed(8));
  assert.deepEqual(fused["defaults (rrf, k 60, average)"], [
    `b=${rrf(60, 1.5, 2)}`, `c=${rrf(60, 3, 1)}`, `a=${rrf(60, 1.5)}`
  ]);
  assert.deepEqual(fused["ties position"], [`c=${rrf(60, 3, 1)}`, `b=${rrf(60, 2, 2)}`, `a=${rrf(60, 1)}`]);
  assert.equal(fused["k 1"]![0], `c=${rrf(1, 3, 1)}`);
  assert.equal(fused["limit 1"]!.length, 1);
});
