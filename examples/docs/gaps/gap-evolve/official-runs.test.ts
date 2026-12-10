// The official-runs example: keyless and model-free. The two run directories are committed
// fixtures in the legacy runner's output format (run_metadata.json and results.json); no benchmark,
// Docker or model runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createTerminalBenchOfficialRunExecutionReceipt,
  createTerminalBenchScoreLoopRunNextReceipt
} from "@omega/bench";
import { main } from "./official-runs.ts";

export const EXPECTED = [
  "plan: tb run --dataset terminal-bench-core==0.1.1 --model openai/gpt-4o-mini --agent terminus " +
    "(leaderboard run)",
  "nightly-1: accuracy 0.5, runner succeeded, grading timeout_failure, gate fail " +
    "(accuracy 0.5000 is below required 0.7000; integrity violations 1 exceeds allowed 0)",
  "nightly-2: accuracy 0.75, runner succeeded, grading failed, gate pass",
  "score loop: improved 0.5 -> 0.75 (target 0.9), next action: repair",
  "  newly passing parse-logs; failing twice build-cache",
  "  blocker: latest run has attention proof posture from missing bridge or executed-command proof",
  "  blocker: 4 score-loop repair task(s) remain",
  "  blocker: latest accuracy 0.7500 is below target 0.9000",
  "  blocker: no clean proof-grade score run exists yet",
  "run-next dry-run: ready, omega bench score-loop-dispatch score-loop.json",
  "run-next execute: passed, stdout kept as a 26-byte hash"
];

test("receipts keep execution and grading apart; the score loop reads the history", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { manifest, history, plan } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);

  const latest = history[1]!;
  assert.equal(latest.integrity.instructionsRedacted, true);
  const passed = createTerminalBenchOfficialRunExecutionReceipt({
    manifest, evidence: latest, exitCode: 0,
    startedAt: "2026-09-21T01:00:00Z", endedAt: "2026-09-21T02:05:00Z"
  });
  assert.equal(passed.status, "succeeded");
  assert.deepEqual(passed.metadata?.["grading"], { status: "failed", agentParityStatus: "not_requested" },
    "a runner that exits 0 is recorded apart from the grade");
  assert.equal(passed.durationMs, 65 * 60_000);

  const crashed = createTerminalBenchOfficialRunExecutionReceipt({ // a failed attempt still gets one
    manifest, exitCode: 2, previousReceipt: passed,
    startedAt: "2026-09-22T01:00:00Z", endedAt: "2026-09-22T01:01:00Z"
  });
  assert.equal(crashed.status, "failed");
  assert.equal(crashed.integrity.imported, false);
  assert.deepEqual(crashed.metadata?.["grading"], { status: "not_imported", agentParityStatus: "not_requested" });
  assert.equal(crashed.lineage?.parentReceiptId, passed.id);
  assert.equal(crashed.lineage?.resumeDepth, 1);

  assert.equal(plan.integrity.promotionAllowed, false);
  assert.equal(plan.runs.bestRunId, "nightly-2");
  const wrongAction = createTerminalBenchScoreLoopRunNextReceipt({
    scoreLoopPlan: plan, requiredAction: "submission-dry-run", requiredActionPassed: false,
    commandAvailable: true, executionMode: "execute", executed: false
  });
  assert.equal(wrongAction.execution.status, "blocked", "a plan whose action differs is not run");
  const executed = createTerminalBenchScoreLoopRunNextReceipt({
    scoreLoopPlan: plan, requiredActionPassed: true, commandAvailable: true,
    executionMode: "execute", executed: true, exitCode: 1, stdout: "private task output"
  });
  assert.equal(executed.execution.status, "failed");
  assert.doesNotMatch(JSON.stringify(executed), /private task output/, "only a hash of the output is kept");
});
