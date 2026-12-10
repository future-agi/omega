// checkRequirement turns a missing host capability into skipped tasks; without it every requirement
// is assumed met. onAttempt sees each attempt; now fixes the run id and times.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { scoreRun } from "@omega/agent-harness";
import { main } from "./requirements-and-progress.ts";

test("requirements, progress and the clock", async (t) => {
  const { unprobed, probed, watched, seen } = await main();
  t.after(() => {
    for (const run of [unprobed, probed, watched]) rmSync(run.config.outDir, { recursive: true, force: true });
  });

  assert.equal(unprobed.attempts.length, 1, "no probe: the Docker requirement is assumed met and the task runs");
  assert.deepEqual(unprobed.skipped, []);

  assert.equal(probed.attempts.length, 0);
  assert.deepEqual(probed.skipped, [{ taskId: "answer-pong", reason: "missing host requirement: docker" }]);
  const scored = await scoreRun(probed);
  assert.deepEqual([scored.rollup.passRate, scored.rollup.infraSkipped], [null, 1], "a skip is not a zero");

  assert.deepEqual(seen.map((a) => a.taskId), ["answer-pong"]);
  assert.equal(watched.runId, "smoke-2026-09-25T00-00-00-000Z");
  assert.deepEqual([watched.startedAtMs, watched.endedAtMs], [Date.UTC(2026, 8, 25), Date.UTC(2026, 8, 25)]);
});
