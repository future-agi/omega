// A budget kills the process on the recordSpend call that crosses it: that page is never noted,
// start() resolves (it does not reject) with the killed record and the budget_exceeded error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./budget.ts";

test("page 3 takes the spend to $0.06 and kills the scanner before its note is written", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, notes } = await main();

  assert.equal(result.record.status, "killed");
  assert.equal(result.record.endReasonCategory, "budget");
  assert.equal((result.error as { code?: string }).code, "budget_exceeded");
  assert.equal(result.value, undefined);
  assert.equal(result.record.spend.costUsd.toFixed(2), "0.06");
  assert.deepEqual(notes, ["scanned page 1", "scanned page 2"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "status: killed (budget)",
    "error: budget_exceeded",
    "spent: $0.06",
    "pages noted: 2"
  ]);
});
