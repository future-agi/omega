// onEvent saw a checkpoint after every superstep and one when the courier step failed. The resume
// from that failed checkpoint ran only the courier step, with the input it had the first time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./checkpoints.ts";

test("a failed run resumes from its failed checkpoint and re-runs only the failed step", async () => {
  const { first, second, saved, calls } = await main();

  assert.equal(first.status, "failed");
  assert.deepEqual(first.output, { error: "courier API unavailable" });
  assert.deepEqual(saved.map((checkpoint) => [checkpoint.phase, checkpoint.superstep, checkpoint.nextNodeIds]), [
    ["after_superstep", 0, ["reserve"]],
    ["after_superstep", 1, ["charge"]],
    ["after_superstep", 2, ["ship"]],
    ["failed", 3, []]
  ]);
  // The saved checkpoints are the run's own.
  assert.deepEqual(saved.map((checkpoint) => checkpoint.id), first.checkpoints.map((checkpoint) => checkpoint.id));

  assert.equal(second.status, "succeeded");
  assert.deepEqual((second.output as { tracking: string }).tracking, "TRK-1");
  assert.deepEqual(calls, ["reserve_stock", "charge_card", "book_courier", "book_courier"]);
  // Superstep numbers continue from the checkpoint.
  const retried = second.steps.filter((step) => step.nodeId === "ship");
  assert.deepEqual(retried.map((step) => [step.status, step.superstep]), [["failed", 3], ["succeeded", 4]]);
});
