// claimNext takes runs oldest first and stamps the worker and metadata; complete and fail record the
// outcome with their metadata; dispatchNext claims and runs in one call, and returns nothing when
// the queue is empty.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./drive.ts";

test("claim, complete, fail and dispatchNext", async () => {
  const { completed, failed, dispatched, empty } = await main();
  assert.equal(completed.status, "succeeded");
  assert.equal(completed.input.input, "first");
  assert.equal(completed.output!.content, "Echo: first");
  assert.deepEqual(
    [completed.metadata!.assignedWorkerId, completed.metadata!.region, completed.metadata!.costUsd],
    ["gpu-box", "eu", 0]
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "GPU out of memory");
  assert.equal(failed.metadata!.retryable, true);
  assert.equal(dispatched!.status, "succeeded");
  assert.equal(dispatched!.input.input, "third");
  assert.equal(empty, undefined);
});
