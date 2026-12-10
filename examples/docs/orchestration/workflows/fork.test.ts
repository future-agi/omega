// Two resumes of one waiting checkpoint are two independent runs, each with its own outcome.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fork.ts";

test("resuming one checkpoint twice forks the run", async () => {
  const { original, approved, declined } = await main();

  assert.equal(original.status, "waiting");
  assert.equal(approved.status, "succeeded");
  assert.equal(declined.status, "succeeded");
  assert.equal(new Set([original.id, approved.id, declined.id]).size, 3);
  const ran = (run: typeof approved) => run.steps.filter((step) => step.status === "succeeded").map((s) => s.nodeId);
  assert.deepEqual(ran(approved), ["input", "review", "refund", "final"]);
  assert.deepEqual(ran(declined), ["input", "review", "decline", "final"]);
  assert.deepEqual(approved.output, { approved: true });
  assert.deepEqual(declined.output, { approved: false });
  // A boolean decision is accepted as is. The original run still ends at its waiting checkpoint.
  assert.equal(original.checkpoints.at(-1)!.phase, "waiting");
});
