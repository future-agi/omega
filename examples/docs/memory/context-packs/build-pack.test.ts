// The pack keeps results in rank order until the budget would be passed, cites each one, and counts
// the rest as omitted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./build-pack.ts";

test("buildContextPack keeps two ranked records under a 30-token budget and omits the third", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const pack = await main();

  assert.equal(pack.query, "refund approval");
  assert.deepEqual(pack.entries.map((entry) => entry.record.content), [
    "Refund approval: a manager signs any refund over 500 USD.",
    // Equal scores are ordered by a hash of the content, not by insertion order.
    "The refund window closes after 90 days."
  ]);
  assert.deepEqual(pack.entries.map((entry) => entry.estimatedTokens), [15, 10]);
  assert.equal(pack.totalEstimatedTokens, 25);
  assert.equal(pack.omitted, 1);
  assert.equal(pack.tokenBudget, 30);
  assert.ok(pack.entries.every((entry) => entry.citation === `mem:${entry.record.id}`));
  assert.match(pack.version.id, /^ctxv_[0-9a-f]+$/);
  assert.equal(pack.strategy?.strategy, "focused");
  const printed = String(log.mock.calls[0]?.arguments[0]);
  assert.match(printed, /^Memory context \(ctxv_[0-9a-f]+, estimated 25 tokens\):\nRelevant memory: facts you already know about this user and their organization, each tagged with its source record\. Answer from them, and do not say you have no information when one of them answers the question\. If records conflict, the one with the newest written= date is current:\n/);
  assert.match(printed, /\nOmitted memories due to budget: 1$/);
});
