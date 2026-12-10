// Without recovery the orphaned run is never picked up. With recoverStaleAfterMs the worker requeues
// it with a checkpoint saying so and runs it; the record names both workers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./stale-recovery.ts";

test("a stale running run is requeued and run again", async () => {
  const { idle, rescue, record } = await main();
  assert.equal(idle.dispatched, 0);
  assert.equal(rescue.dispatched, 1);
  assert.equal(record.status, "succeeded");
  assert.deepEqual(record.checkpoints.map((c) => [c.status, c.reason]), [
    ["queued", "Recovered stale running job for redispatch."]
  ]);
  assert.equal(record.checkpoints[0]!.metadata!.recoveredByWorkerId, "worker-b");
  assert.equal(record.metadata!.assignedWorkerId, "worker-b");
  assert.equal(record.output!.content, "Echo: Summarize last night's alerts.");
});
