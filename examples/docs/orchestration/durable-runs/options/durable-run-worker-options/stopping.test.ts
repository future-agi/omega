// maxRuns 2 stops after two runs and leaves the third queued; the default worker drains it and stops
// at its first empty poll; idleTimeoutMs keeps polling an empty queue until the timeout.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./stopping.ts";

test("maxRuns, the default one-pass drain and idleTimeoutMs", async () => {
  const { capped, drained, polling } = await main();
  assert.equal(capped.stoppedReason, "max-runs");
  assert.equal(capped.dispatched, 2);
  assert.deepEqual(capped.runs.map((run) => run.metadata!.assignedWorkerId), ["batch-1", "batch-1"]);
  assert.deepEqual(capped.runs.map((run) => run.metadata!.pool), ["nightly", "nightly"]);
  assert.equal(capped.runs[0]!.output!.content, "Echo: job 1");

  assert.equal(drained.stoppedReason, "idle");
  assert.equal(drained.dispatched, 1);
  assert.equal(drained.idlePolls, 1);
  assert.match(drained.workerId, /^worker_/);

  assert.equal(polling.stoppedReason, "idle-timeout");
  assert.equal(polling.dispatched, 0);
  assert.ok(polling.idlePolls >= 2, `polled ${polling.idlePolls} times`);
  assert.ok(polling.durationMs >= 120);
});
