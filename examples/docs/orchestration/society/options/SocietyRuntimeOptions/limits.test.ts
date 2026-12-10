// Each guard stops the run its own way: maxRounds before the second wave, maxSubtaskRuns and maxMessages
// before the review is dispatched,
// perSubtaskMs by failing the slow subtask, maxWallClockMs and maxStallRounds by name in
// terminatedBy, getWorkBlockReason with its own reason, and an aborted signal by rejecting.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./limits.ts";

test("termination, getWorkBlockReason and signal", async () => {
  const result = await main();
  const stopped = { status: "partial", runs: ["research:ana:done", "review:cy:pending"] };
  assert.deepEqual(result.maxRounds, { ...stopped, terminatedBy: "maxRounds:1" });
  assert.deepEqual(result.maxSubtaskRuns, { ...stopped, terminatedBy: "maxSubtaskRuns:1" });
  assert.deepEqual(result.maxMessages, { ...stopped, terminatedBy: "maxMessages:1" });
  assert.deepEqual(result.perSubtaskMs, {
    status: "failed",
    terminatedBy: "-",
    runs: ["research:ana:failed", "review:cy:failed"]
  });
  assert.deepEqual(result.maxWallClockMs, {
    status: "failed",
    terminatedBy: "maxWallClockMs:1000",
    runs: ["research:ana:failed", "review:cy:pending"]
  });
  assert.deepEqual(result.maxStallRounds, {
    status: "failed",
    terminatedBy: "maxStallRounds:1",
    runs: ["research:ana:failed", "review:cy:pending"]
  });
  assert.deepEqual(result.blocked, { ...stopped, terminatedBy: "desk closed" });
  assert.equal(result.aborted, "AbortError; snapshot failed");
});
