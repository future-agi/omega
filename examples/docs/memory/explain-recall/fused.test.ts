// Under rank fusion the rows are the per-leg shares the ranker published, and they reconcile.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fused.ts";

test("a fused score is explained by its per-leg reciprocal-rank shares", async (t) => {
  t.mock.method(console, "log", () => {});
  const explanation = await main();
  const top = explanation.surfaced[0]!;
  assert.match(top.content, /net45/);
  assert.deepEqual(top.contributions.map((term) => term.signal).sort(), ["fusion.bm25", "fusion.lexical"]);
  assert.ok(top.contributions.every((term) => term.weight === 1 && Math.abs(term.points - 1 / 61) < 1e-6));
  assert.ok(explanation.surfaced.every((row) => row.arithmeticReconciled));
  assert.ok(top.score < 0.05, "a fused score is a sum of reciprocal ranks, not the additive total");
});
