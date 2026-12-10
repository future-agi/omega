// An unusable plan is replaced by fallback lanes (three with minimumSubtasks: 3) and noted in the
// diagnostics; with decompositionAuthority "fixed" the run refuses instead. The planner's prompt
// carries successCriteria and the child handoffs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./plan.ts";

test("fallback lanes, a fixed-plan refusal, and what the planner is told", async () => {
  const result = await main();
  assert.deepEqual(result.replacedLanes, ["subtask-1", "subtask-2", "subtask-3"]);
  assert.deepEqual(result.diagnostics, ["decomposition-substituted"]);
  assert.equal(result.refused, "society decomposition refused");
  assert.equal(result.plannerSawCriteria, true);
  assert.equal(result.plannerSawChild, true);
});
