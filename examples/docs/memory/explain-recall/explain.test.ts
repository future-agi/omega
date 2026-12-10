// The explanation reconstructs the ranker's score term by term, reconciles it, and reports the other
// tenant's record not at all: no id, no content, not even a count.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./explain.ts";

test("explain names every term of the score and leaves the other tenant's record out entirely", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const explanation = await main();

  const top = explanation.surfaced[0]!;
  assert.equal(top.content, "Invoices above 50,000 USD need a second signature.");
  assert.deepEqual(
    top.contributions.map((term) => [term.signal, term.raw, term.weight, term.points]),
    [["keyword", 2.75, 1.6, 4.4], ["tag", 1, 1.2, 1.2], ["importance", 0.9, 1, 0.9], ["recency", 1, 0.5, 0.5], ["usageDecay", 0.4, 0.25, 0.1]]
  );
  assert.equal(top.arithmeticReconciled, true);
  assert.ok(Math.abs(top.unaccountedScore) < 1e-6);
  // The other tenant's record is not counted at all: the explanation says nothing about its size.
  assert.equal(explanation.storeRecordCount, 1);
  assert.equal(explanation.admittedCount, 1);
  assert.deepEqual(explanation.withheldByGate, {});
  assert.equal(explanation.withheldCrossTenantCount, undefined);
  assert.deepEqual(explanation.withheld, []);
  const serialized = JSON.stringify(explanation);
  assert.equal(serialized.includes("TANGO-9"), false);
  assert.equal(serialized.includes("globex"), false);
  assert.equal(log.mock.calls.at(-1)?.arguments[0], "mentions TANGO-9: false");
});
