// With association on, the reconciliation date follows its owner; with it off, the query does not
// move anything; an embedder with association off puts the most similar note first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./graph-and-embedder.ts";

const [OWNS, REFUND, RESTART, MOVED] = [
  "Marisol owns the quarterly ledger reconciliation.",
  "Refund invoices go to finance.",
  "Restart the queue worker with the drain flag.",
  "The quarterly ledger reconciliation moved to the second week of March."
];

test("graph and embedder change the order of a query recall", async () => {
  const result = await main();
  assert.deepEqual(result.association, [OWNS, MOVED, REFUND, RESTART]);
  assert.deepEqual(result.noAssociation, [OWNS, REFUND, RESTART, MOVED]);
  assert.deepEqual(result.noLegs, [OWNS, REFUND, RESTART, MOVED]);
  assert.equal(result.embedderOnly[0], RESTART);
});
