// The default plane lets the review recall the research; sharedMemory: false turns recall off; a
// host-bound plane outlives the run; a policy that forbids writes degrades the plane, which fails a
// required plane and only marks an optional one; a tenant mismatch throws.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./memory.ts";

test("sharedMemory and memoryPolicy", async () => {
  const result = await main();
  // Society learning (on by default) writes a specialization flag for cy to the plane, so the review
  // recalls it beside the research artifact.
  assert.deepEqual(result.byDefault.seen, [
    "research recalled []",
    "review recalled [artifact: notes: research; society specialization flag cy: focus on review]"
  ]);
  assert.equal(result.byDefault.memory, "no receipt");
  assert.deepEqual(result.off.seen, ["research recalled []", "review recalled []"]);
  assert.equal(result.off.memory, "disabled, required=false");
  assert.equal(result.firstRun.memory, "active, required=true");
  const monday = "artifact: monday: research; artifact: monday: review";
  const readOnlySeen = [`research recalled [${monday}]`, `review recalled [${monday}]`];
  assert.deepEqual(result.readOnlyRequired.seen, readOnlySeen);
  assert.deepEqual(result.readOnlyOptional.seen, readOnlySeen);
  assert.deepEqual(result.secondRun.seen, [
    `research recalled [${monday}]`,
    `review recalled [${monday}; artifact: tuesday: research]`
  ]);
  assert.deepEqual(
    [result.readOnlyRequired.status, result.readOnlyRequired.terminatedBy, result.readOnlyRequired.memory],
    ["failed", "shared-memory-degraded:shared_memory_failed", "degraded, required=true"]
  );
  assert.deepEqual(
    [result.readOnlyOptional.status, result.readOnlyOptional.memory],
    ["completed", "degraded, required=false"]
  );
  assert.equal(result.mismatch, "Society managed shared memory tenant does not match the host-bound tree tenant.");
});
