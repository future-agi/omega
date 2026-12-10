import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./promote-a-claim.ts";

test("a claim is unverified until a promote event carries a passing decision", async (t) => {
  t.mock.method(console, "log", () => {});
  const { before, after, receipt, decision, log } = await main();
  assert.equal(before, "unverified");
  assert.equal(receipt.status, "passed", "the status is derived from the checks");
  assert.equal(decision.decision, "promote");
  assert.equal(after, "durable");
  assert.equal(log.list().length, 2, "promotion is an appended event; the claim is not edited");
  assert.equal(log.verifyChain().ok, true);
});
