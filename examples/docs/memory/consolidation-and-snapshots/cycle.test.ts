import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cycle.ts";

test("the first run is due, the second is skipped, force runs anyway; receipts are held for evidence", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { first, saved } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "never_run: held",
    "not_due: skipped",
    "forced: held",
    "pressure: review_required; next: Create a consolidation receipt for the plan."
  ]);
  assert.equal(saved, 2, "one receipt per run that was due");
  assert.equal(first.receipt?.checks.find((check) => check.name === "eval_evidence")?.status, "pending");
  assert.ok(first.bundle, "the snapshot bundle is included by default");
});
