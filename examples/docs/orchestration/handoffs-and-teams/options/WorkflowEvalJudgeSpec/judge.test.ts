// Two of three stances give a score of 0.67: below the default threshold of 1 it fails, above 0.6 it
// passes; id, weight and required are carried onto the result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./judge.ts";

test("threshold, id, weight and required on a judge", async () => {
  assert.deepEqual(await main(), [
    "workflow.agent.deliberation: score 0.67, passed=false, weight 1, required=true",
    "workflow.agent.deliberation: score 0.67, passed=true, weight 1, required=true",
    "council.talk: score 0.67, passed=false, weight 2, required=false"
  ]);
});
