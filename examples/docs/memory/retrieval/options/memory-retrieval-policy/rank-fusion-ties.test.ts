// Records 2 and 3 tie in both legs. average: each gets rank 2.5 (2/62.5). competition: both get
// rank 2 (2/62). position: insertion order decides, ranks 2 and 3 (2/62, 2/63).
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./rank-fusion-ties.ts";

test("rankFusionTies decides the rank tied records get inside a leg", async (t) => {
  t.mock.method(console, "log", () => {});
  const scores = await main();
  const rrf = (...ranks: number[]) => ranks.reduce((sum, rank) => sum + 1 / (60 + rank), 0).toFixed(6);
  assert.deepEqual(scores.average, [rrf(1, 1), rrf(2.5, 2.5), rrf(2.5, 2.5)]);
  assert.deepEqual(scores.competition, [rrf(1, 1), rrf(2, 2), rrf(2, 2)]);
  assert.deepEqual(scores.position, [rrf(1, 1), rrf(2, 2), rrf(3, 3)]);
});
