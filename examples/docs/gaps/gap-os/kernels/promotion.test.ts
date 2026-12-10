// Promotion and rollback, keyless: a real command oracle runs node, the promotion engine decides,
// and the ledger lives in a real SQLite file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./promotion.ts";

export const EXPECTED = [
  "receipt: passed from command-oracle",
  "decide: promote",
  "rollback: reject, links true",
  "second rollback: already_rolled_back",
  "reopened: 2 entries, rolled back by user:ana",
  "hash chain: intact"
];

test("a promotion is rolled back by a new linked decision that survives a reopen", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.receipt.status, "passed");
  assert.equal(result.rollback.rollbackRef, result.promoted.id);
  assert.equal(result.status?.rolledBack, true);
  assert.equal(result.status?.rollback?.reason, "error rate doubled");
  assert.equal(result.status?.decision.decision, "promote", "the original entry is never edited");
});
