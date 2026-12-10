// Keyed on the goal alone, Tuesday's basket recalls Monday's total, which fails the check, so it is
// solved; keyed with contextOf, the same basket is recalled and a changed basket is solved again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./memory.ts";

test("memory and contextOf", async () => {
  const result = await main();
  assert.deepEqual(result.goalOnly.tuesday, { total: 8, recalled: false, solveCalls: 1 });
  assert.deepEqual(result.withContext.again, { total: 5, recalled: true, solveCalls: 0 });
  assert.deepEqual(result.withContext.changed, { total: 8, recalled: false, solveCalls: 1 });
  assert.equal(result.saved, 2);
});
