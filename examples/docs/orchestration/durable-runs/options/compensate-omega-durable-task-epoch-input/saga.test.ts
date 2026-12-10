// The failed car step makes the plan ask for compensation. The compensator undoes the hotel, then
// the flight; the journal marks both compensated, so a second pass has nothing left to undo.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./saga.ts";

test("compensation undoes succeeded steps newest first, once", async () => {
  const { epoch, plan, undone, compensation, again } = await main();
  assert.equal(epoch.status, "failed");
  assert.equal(plan.decision, "needs_compensation");
  assert.deepEqual(plan.rollbackStepIds, ["flight", "hotel"]);
  assert.deepEqual(undone, ["cancel-hotel:H-5", "cancel-flight:QX12"]);
  assert.equal(compensation.compensated, 2);
  assert.equal(compensation.at, "2026-09-25T10:00:00.000Z");
  assert.deepEqual(compensation.metadata, { reason: "car step failed" });
  assert.deepEqual(compensation.steps.map((s) => s.compensationResult), [{ cancelled: "hotel" }, { cancelled: "flight" }]);
  assert.equal(again.compensated, 0);
});
