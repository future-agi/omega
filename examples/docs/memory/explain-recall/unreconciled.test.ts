// An exact lookup with a custom exactPhraseWeight: the explainer names only the default weight, so the
// difference is reported as unaccounted and the row is not reconciled.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./unreconciled.ts";

test("a term the explainer cannot name leaves the row unreconciled", async (t) => {
  t.mock.method(console, "log", () => {});
  const explanation = await main();
  const row = explanation.surfaced[0]!;
  assert.deepEqual(row.contributions.map((term) => [term.signal, term.weight]), [
    ["exactPhrase", 1.5], ["importance", 1], ["recency", 1]
  ]);
  assert.equal(row.score, 4.6);
  assert.equal(row.accountedScore, 3.1);
  assert.equal(row.unaccountedScore, 1.5);
  assert.equal(row.arithmeticReconciled, false);
  assert.equal(explanation.arithmeticReconciled, false);
});
