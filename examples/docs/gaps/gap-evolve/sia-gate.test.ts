// The SIA evidence example: pure and keyless; the inspection and the import read committed fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./sia-gate.ts";

export const EXPECTED = [
  "plan: sia --task_dir triage-qa --max_gen 4 --run_id 7 --backend claude " +
    "--task_model claude-sonnet-4-6",
  "task triage-qa: ready true, public files evaluate.py, task.md, tickets.json, private data present",
  "imported run 7: gen 0 evaluated, gen 1 evaluated, gen 2 evaluated, gen 3 executed",
  "  accuracy (higher-is-better): first 0.4, latest 0.6, best 0.8 at gen 1",
  "release gate: pass",
  "strict gate: fail; generations 4 is below required 5; best accuracy 0.8000 is below required 0.9000"
];

test("the import keeps metrics and hashes, and each gate names every reason it fails", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const evidence = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);

  const text = JSON.stringify(evidence);
  assert.doesNotMatch(text, /def label|charged twice|"billing", "bug"/,
    "no agent source, task data or private label is copied into the evidence");
  assert.equal(evidence.manifest?.integrity.commandIsDryPlan, true, "the manifest runs nothing");
  const gen1 = evidence.generations[1]!;
  assert.equal(gen1.executionLog.format, "multi-trajectory");
  assert.equal(gen1.executionLog.trajectoryCount, 2);
  assert.equal(gen1.targetAgent?.sha256.length, 64);
  assert.equal(evidence.generations[3]!.results, undefined, "gen 3 ran but was never evaluated");
  assert.ok(Math.abs(evidence.summary.improvementDelta! - 0.2) < 1e-9, "latest minus first");
  assert.equal(evidence.integrity.publicPrivateSplitPresent, true);
});
