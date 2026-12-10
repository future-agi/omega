// consolidation_cycle (the default) blocks a merged item until learnedMemoryRefs are recorded;
// review_queue turns that into a warning, which still gates the scheduler; off skips the gate;
// cadence, memoryKinds and the rest are recorded, not acted on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./modes.ts";

test("the default loop blocks a merged item that recorded nothing learned", async () => {
  const { defaults } = await main();
  assert.deepEqual(
    [defaults.plan.learningLoop.mode, defaults.plan.learningLoop.cadence, defaults.plan.learningLoop.memoryKinds],
    ["consolidation_cycle", "after_merge", ["episodic", "procedural"]]
  );
  assert.equal(defaults.status, "gated");
  assert.equal(defaults.consolidate?.status, "blocked");
});

test("learnedMemoryRefs on the progress events clear the consolidate gate", async () => {
  const { learned } = await main();
  assert.equal(learned.consolidate?.status, "passed");
  assert.equal(learned.receipt, "ready");
  assert.equal(learned.status, "dispatched");
});

test("review_queue makes it a warning: the receipt needs review, and the scheduler still gates", async () => {
  const { reviewQueue } = await main();
  assert.equal(reviewQueue.consolidate?.status, "warning");
  assert.equal(reviewQueue.receipt, "needs_review");
  assert.equal(reviewQueue.status, "gated");
});

test("off skips the consolidate gate", async () => {
  const { off } = await main();
  assert.equal(off.consolidate?.status, "skipped");
  assert.equal(off.status, "dispatched");
});

test("cadence, memoryKinds, rehearsalEvalRefs, retentionPolicy and metadata are only recorded", async () => {
  const { described, learned } = await main();
  const loop = described.plan.learningLoop;
  assert.equal(loop.cadence, "nightly");
  assert.deepEqual(loop.memoryKinds, ["procedural"]);
  assert.deepEqual(loop.rehearsalEvalRefs, ["evals/release-notes.json"]);
  assert.deepEqual(loop.retentionPolicy, { keepDays: 90 });
  assert.deepEqual(loop.metadata, { owner: "docs" });
  // The gate reports the cadence in its metrics; the outcome is the same as with the defaults.
  assert.deepEqual(described.consolidate?.metrics, { consolidated: 1, mode: "consolidation_cycle", cadence: "nightly" });
  assert.equal(described.status, learned.status);
});
