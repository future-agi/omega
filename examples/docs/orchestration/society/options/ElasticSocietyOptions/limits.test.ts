// maxMembers runs the overflow units in later waves, maxConcurrent serializes, minMembers repeats units up to its floor; the breaker,
// an absolute deadline and an aborted signal stop the loop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./limits.ts";

test("membership, concurrency and the three early stops", async () => {
  const result = await main();
  assert.deepEqual([result.defaults.peakMembers, result.defaults.peakInFlight, result.defaults.ran], [5, 5, "abcde"]);
  assert.deepEqual([result.capped.peakMembers, result.capped.peakInFlight, result.capped.ran], [3, 1, "abcde"]);
  assert.deepEqual([result.floor.peakMembers, result.floor.peakInFlight, result.floor.ran], [8, 8, "aabbccde"],
    "a floor of 8 over 5 units runs 8 members: a, b and c twice");
  assert.deepEqual([result.breaker.accepted, result.breaker.rounds], [false, 2]);
  assert.match(result.breaker.stoppedBecause, /after 2 consecutive rounds where every member failed/);
  assert.equal(result.beforeDeadline.accepted, true);
  assert.deepEqual([result.pastDeadline.accepted, result.pastDeadline.rounds], [false, 0]);
  assert.equal(result.aborted.stoppedBecause, "elastic society aborted by the caller");
});
