// The governed process runs keyless: its check passes, the harness records a receipt and promotes
// the result, and the process ends stopped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./governed-process.ts";

test("the check's exit code becomes a receipt, and the harness promotes the verified result", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await main();

  assert.deepEqual(run.value, { verified: "passed" });
  assert.equal(run.receipts[0]?.status, "passed");
  assert.equal(run.promotions[0]?.decision, "promote");
  assert.equal(run.record.status, "stopped");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ['main returned {"verified":"passed"}', "promotion: promote"]);
});
