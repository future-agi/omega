// No worker: refused. placeholderWorkers: placeholder artifacts and a "completed" run. A criterion verifier turns an unproven
// artifact into a degraded subtask and a partial run. Under a hard spend budget, the executor must
// name the ledger and every paid provider must share it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./workers.ts";

test("who runs a member, what counts as done, and the spend-ledger checks", async () => {
  const result = await main();
  assert.match(String(result.refused), /needs a workerProvider or a workerExecutor/);
  assert.deepEqual(result.nobody, {
    status: "completed",
    merged: ["artifact:research:ana", "artifact:review:cy"]
  });
  assert.deepEqual(result.checked, {
    status: "partial",
    runs: ["research:ana:done", "review:cy:degraded"],
    receipts: ["research:verified", "review:unverified"]
  });
  assert.match(String(result.unproven), /did not prove participation in the shared hard-budget ledger/);
  assert.match(String(result.unboundPlanner), /not bound to shared spend ledger research-budget/);
  assert.deepEqual(result.proven, ["research:ana:done", "review:cy:done"]);
});
