// Seeded teams run under the root; a seed with no depth left is dropped; the width limits and a bad
// wall clock throw before any work; the whole-tree wall clock ends a slow tree.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./shape.ts";

test("the shape of a tree", async () => {
  const result = await main();
  assert.equal(result.rootOnly, "1 nodes, 0 teams, succeeded");
  assert.equal(result.seeded, "3 nodes, 2 teams, succeeded");
  assert.match(result.seedWithoutDepth, /^RangeError: Society tree initialSubSocietyCharters\[0\] \("Research Postgres"\) has no depth left/);
  assert.match(result.tooManyTeams, /^RangeError: Society tree initial child phase exceeds spanOfControl/);
  assert.equal(result.tooManyRoles, "RangeError: Society tree flat role phase exceeds maxFlatRoleSlots.");
  assert.match(result.badWallClock, /^RangeError: Society tree maxWallClockMs must be an integer/);
  assert.equal(result.outOfTime, "1 nodes, 0 teams, terminated: maxWallClockMs:50");
});
