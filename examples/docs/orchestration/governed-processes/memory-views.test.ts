// A memory view shows observations and promoted claims, and hides a claim nobody has promoted until
// includeUnverified is set; the promotion is a ledger decision backed by a passing receipt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./memory-views.ts";

test("the default view hides the unpromoted claim; includeUnverified shows it, labelled", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { decision, trusted, review } = await main();

  assert.equal(decision.decision, "promote");
  assert.deepEqual(trusted.map((entry) => entry.text), ["Invoices go out on the 1st.", "Charges retry 3 times."]);
  assert.equal(trusted[1]!.promotionDecisionId, decision.id);
  assert.deepEqual(review.map((entry) => entry.text), [
    "Invoices go out on the 1st.",
    "Charges retry 3 times.",
    "Billing runs in us-east-1."
  ]);
  assert.deepEqual(review[2]!.labels, ["unverified"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "facts:  Invoices go out on the 1st. (observe, unverified)",
    "facts:  Charges retry 3 times. (claim, durable)",
    "review: Invoices go out on the 1st. (observe, unverified)",
    "review: Charges retry 3 times. (claim, durable)",
    "review: Billing runs in us-east-1. (claim, unverified, label unverified)"
  ]);
});
