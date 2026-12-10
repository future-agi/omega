// A week after the last run the schedule is due, and the next epoch is named after the due time with
// the prefix. A two-week interval given to the planner makes it not due; metadata is merged. With no
// scheduleId, the planner names the schedule after the task.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./schedule.ts";

test("schedule fields, planner overrides and defaults", async () => {
  const { plan, overridden, bare } = await main();
  assert.deepEqual([plan.due, plan.dueReason, plan.nextEpochId], [true, "interval_elapsed", "billing-20260925T060000Z"]);
  assert.equal(plan.lastEpochId, "billing-20260918T060000Z");
  assert.deepEqual(plan.expectedStepIds, ["collect", "invoice", "email"]);
  assert.deepEqual(plan.metadata, { owner: "finance" });
  assert.deepEqual([overridden.due, overridden.dueReason], [false, "not_due"]);
  assert.equal(overridden.dueState.nextRunAt, "2026-10-02T06:00:00.000Z");
  assert.deepEqual(overridden.metadata, { owner: "finance", run: "manual-check" });
  assert.equal(bare.scheduleId, "cleanup-schedule");
  assert.deepEqual([bare.due, bare.dueReason], [true, "never_run"]);
  assert.match(plan.planId, /^dtsp-[0-9a-f]{16}$/);
});
