// ctx.verify turns an exit code into a receipt (0 passed, anything else failed), and the harness
// records one promotion decision per receipt: reject for the failed one, promote for the passing
// one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./receipts.ts";

test("a failing check is rejected and a passing check is promoted, both in the ledger", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();

  assert.equal(result.record.status, "stopped");
  assert.deepEqual(result.value, ["failed", "passed"]);
  assert.deepEqual(result.promotions.map((decision) => decision.decision), ["reject", "promote"]);
  assert.match(result.promotions[0]!.reason, /codes=\[failed_receipt\]/);
  assert.deepEqual(result.receipts.map((receipt) => receipt.verifier.trustTier), ["strong", "strong"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "receipts: failed, passed",
    "decisions: reject, promote",
    "ledger: 2 decisions"
  ]);
});
