// replan adds the terms after the first failed check and reorganize assigns them; a fan-out decision
// splits the root before any solve; the policy, the resource units and the deadline bound or refuse it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./dynamic.ts";

test("replan, reorganize and pre-solve fan-out", async () => {
  const result = await main();
  assert.deepEqual(result.replanned, {
    verified: true,
    rootAttempts: 1,
    events: ["tree_add: +3 under n1", "decompose_decided: replan: new sub-steps"],
    assigned: ["worker-2", "worker-3", "worker-4"]
  });
  assert.equal(result.fanOut.rootAttempts, 0);
  assert.equal(result.fanOut.events[0], "fanout_decided: children=3/3 concurrency=3 parallel=true");
  assert.equal(result.fanOutOneAtATime.events[0], "fanout_decided: children=3/3 concurrency=1 parallel=true");
  assert.equal(result.fanOutNoBudget.events[0], "fanout_skipped: reason=resource-budget proposed=3");
  assert.equal(result.fanOutNoBudget.rootAttempts, 2);
  assert.equal(result.fanOutTooLate.events[0], "fanout_skipped: reason=deadline proposed=3");
});
