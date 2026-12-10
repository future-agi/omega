// One minute after it started, the compute step is not stale yet: resume. Thirty minutes after, it
// is (default 300,000 ms), and a stale compute step is restarted. A one-hour staleAfterMs brings back
// resume. The replay lists the interrupted step and the missing one as failed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./plan.ts";

test("at, staleAfterMs, planId, metadata and expectedStepIds", async () => {
  const { soon, later, named, replay } = await main();
  assert.deepEqual([soon.decision, soon.nextStepId, soon.pendingStepIds], ["resume", "render", ["render", "upload"]]);
  assert.deepEqual([later.decision, later.recoveryStatus], ["restart", "degraded"]);
  assert.equal(later.staleAfterMs, 300_000);
  assert.equal(named.decision, "resume");
  assert.equal(named.planId, "export-e7-recovery");
  assert.deepEqual(named.metadata, { host: "worker-3" });
  assert.match(soon.planId, /^dtrp-/);
  assert.equal(replay.status, "failed");
  assert.deepEqual(replay.steps.map((s) => [s.stepId, s.status]), [["fetch", "succeeded"], ["render", "failed"], ["upload", "failed"]]);
  assert.equal(replay.steps[2]!.error, "Missing journal record for expected durable-task step upload.");
  assert.equal(replay.at, "2026-09-25T10:30:00.000Z");
});
