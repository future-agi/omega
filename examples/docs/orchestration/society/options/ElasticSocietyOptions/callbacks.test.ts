// Round 1 runs a member per package and billing fails; the verifier's reason becomes round 2's
// feedback, which runs billing alone; onProgress sees scale, fork and verify each round.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./callbacks.ts";

test("the four callbacks and the feedback loop", async () => {
  const result = await main();
  assert.equal(result.accepted, true);
  assert.equal(result.rounds, 2);
  assert.equal(result.peakMembers, 3);
  assert.deepEqual(result.feedbackSeen, ["1: (none)", "2: missing: billing"]);
  assert.deepEqual(result.progress, [
    "society_scale round 1", "society_forked round 1", "society_verify round 1",
    "society_scale round 2", "society_forked round 2", "society_verify round 2"
  ]);
  assert.deepEqual(result.sections.sort(), ["api", "billing", "search"]);
});
