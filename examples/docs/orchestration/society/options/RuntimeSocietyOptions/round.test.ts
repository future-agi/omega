// A duplicate id and a blank id are dropped and at most three are formed; maxMembers is clamped to 2-3;
// roleConfidence orders the merge, with 0.5 for an unlisted role; an empty task or a single member
// does not run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./round.ts";

test("forming, asking and merging a runtime society round", async () => {
  const result = await main();
  assert.deepEqual(result.defaults.asked, ["ana", "cy", "raj"]);
  assert.deepEqual(result.pair.asked, ["ana", "cy"], "maxMembers 1 is raised to 2");
  assert.deepEqual(result.weighted.order, ["cy", "ana", "raj"], "critic 0.9, implementer 0.5, tester 0.2");
  assert.deepEqual([result.noTask.ran, result.noTask.asked], [false, []]);
  assert.equal(result.alone.summary, "too few members to form a society (have 1, need 2)");
});
