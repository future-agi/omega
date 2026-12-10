// `results` is explained as given: the one result the caller kept, without the diagnostics a plain
// keyword search omits, so it cannot reconcile. Omitted, explain searches again with diagnostics on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./results.ts";

test("results are explained verbatim; without them explain re-runs the search with diagnostics", async (t) => {
  t.mock.method(console, "log", () => {});
  const { verbatim, rerun } = await main();

  assert.equal(verbatim.surfaced.length, 1);
  assert.deepEqual(verbatim.surfaced[0]!.contributions, []);
  assert.equal(verbatim.surfaced[0]!.arithmeticReconciled, false);
  assert.equal(verbatim.surfaced[0]!.unaccountedScore, verbatim.surfaced[0]!.score);

  assert.equal(rerun.surfaced.length, 2);
  assert.equal(rerun.arithmeticReconciled, true);
  assert.deepEqual(rerun.surfaced[0]!.contributions.map((term) => [term.signal, term.weight]), [
    ["keyword", 2],
    ["importance", 1],
    ["recency", 1]
  ]);
});
