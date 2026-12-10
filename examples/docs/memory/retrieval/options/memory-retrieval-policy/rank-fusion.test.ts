// Additive: the cosine term (weight 120) puts the paraphrase second. RRF: a record returned by both
// legs beats one returned only by the embedding leg, so the paraphrase drops to last.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./rank-fusion.ts";

test("rankFusion changes the order the legs produce", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.match(ranked["rankFusion: false"]![1]!, /Money back/);
  assert.match(ranked["rankFusion: rrf"]!.at(-1)!, /^0\.0163  Money back/);
  assert.match(ranked["rankFusion: rrf"]![0]!, /^0\.0327  Refund approval/);
  assert.match(ranked["rankFusion: linear"]![0]!, /^2\.0000  Refund approval/);
  assert.match(ranked["rankFusion: linear"]!.at(-1)!, /^0\.0000  /);
});
