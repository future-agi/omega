// Both resumes run the same steps. With the defaults the output keeps only the given checkpoint;
// with the history passed, it keeps every earlier checkpoint too. A checkpoint that names steps the
// workflow lacks is refused before anything runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./history.ts";

test("previousSteps and previousCheckpoints carry the history", async () => {
  const { waiting, bare, full, foreign } = await main();
  assert.equal(bare.status, "succeeded");
  assert.equal(full.status, "succeeded");
  assert.deepEqual(bare.steps.map((s) => s.nodeId), full.steps.map((s) => s.nodeId));
  assert.equal(bare.checkpoints[0]!.id, waiting.checkpoints.at(-1)!.id);
  assert.equal(full.checkpoints.length - bare.checkpoints.length, waiting.checkpoints.length - 1);
  assert.match(foreign, /^Checkpoint workflow_checkpoint_\S+ references unknown workflow node: (prepare|sign)$/);
});
