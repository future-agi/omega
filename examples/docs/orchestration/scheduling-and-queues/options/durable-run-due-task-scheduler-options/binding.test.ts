// Each due plan becomes one durable run carrying the schedule key and due state in its metadata;
// board-pack is submitted paused; a plan resolveRun cannot bind throws.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./binding.ts";

test("resolveRun binds each due plan to a durable run", async () => {
  const { runs, unresolved } = await main();
  assert.deepEqual(runs.map((run) => [run.input.input, run.status]), [
    ["Report for kpis-20260925T080000Z", "queued"],
    ["Report for board-pack-20260925T080000Z", "paused"]
  ]);
  const metadata = runs[0]!.metadata!;
  assert.equal(metadata.durableTaskScheduleRunKey, "daily-kpis::kpis::kpis-20260925T080000Z");
  assert.equal(metadata.team, "finance");
  assert.equal((metadata.durableTaskScheduleDueState as { reason: string }).reason, "never_run");
  assert.equal(runs[1]!.checkpoints[0]!.reason, "due: never_run");
  assert.equal(unresolved, "No durable run binding resolved for durable-task schedule x::unknown::unknown-20260925T080000Z.");
});
