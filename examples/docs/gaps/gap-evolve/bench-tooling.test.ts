// The benchmark tooling example: pure and keyless. The test also plans a real 1-trial official
// campaign stage (a dry plan; nothing runs) and shows the 10-trial stage refused without a receipt.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createTerminalBenchOfficialCampaignExactParityProof,
  createTerminalBenchOfficialCampaignStagePlan,
  createTerminalBenchOfficialRunManifest
} from "@omega/bench";
import { main } from "./bench-tooling.ts";

export const EXPECTED = [
  "presets: local-smoke, public-subset, release-candidate, leaderboard-top5, leaderboard-strict",
  "campaign stages: 1, 10 (needs the 1-trial receipt), 100 (needs the 10-trial receipt), " +
    "1000 (needs the 100-trial receipt), 10000 (needs the 1000-trial receipt)",
  "  orchestrator_kill_after_claim         ready",
  "  recovery_reconciler_restart           ready",
  "  mailbox_missing_original              blocked  1 original delivery reference(s) were missing; " +
    "recovery must block instead of silently succeeding.",
  "  unsafe_replan_after_partial_recovery  blocked  1 original delivery reference(s) have duplicate " +
    "recovery children; possible double execution.",
  "passed: 4/4 worker-recovery chaos scenarios met expectation; 2 ready, 2 blocked."
];

test("presets, the campaign ladder and the chaos suite run offline", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const chaos = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(chaos.status, "passed");
  assert.equal(chaos.scenarios.find((s) => s.kind === "mailbox_missing_original")?.metrics.dataLossDetected, true);
});

test("a stage plan needs the previous stage's receipt; the first stage plans one trial", () => {
  const manifest = createTerminalBenchOfficialRunManifest({
    runner: "harbor", harborExecutable: process.execPath, agent: "omega", model: "openai/test",
    dataset: "terminal-bench@2.0", outputPath: "jobs/docs", taskIds: ["task-a", "task-b"],
    nConcurrent: 1, nAttempts: 1, agentKwargs: ["omega_agent_parity=1", "omega_runtime_mode=standard"],
    agentEnv: ["OMEGA_TB_AGENT_PARITY=1"]
  });
  const exactParityProof = createTerminalBenchOfficialCampaignExactParityProof({
    receiptProtocol: "omega-agent-parity-receipt/v1", profileId: "alpha-parity-v1",
    sharedFingerprint: "a".repeat(64), backend: "openai", provider: "openai", providerId: "openai/test",
    model: "openai/test", openAiOAuthUsed: true, standardBridge: true, singleRelay: true,
    replayDisabled: true, rsiEnabled: false, unboundedRuntime: true, runtimeCapsApplied: false,
    successfulControllerRuns: 1, benchmarkSideExtras: 0
  }, "docs fixture", manifest);
  const base = { campaignId: "docs", manifest, concurrency: 1, exactParityProof, now: "2026-09-27T00:00:00.000Z" };
  const first = createTerminalBenchOfficialCampaignStagePlan({ ...base, stage: 1 });
  assert.equal(first.trials.length, 1);
  assert.equal(first.integrity.oneOfficialGradePerTrial, true);
  assert.throws(() => createTerminalBenchOfficialCampaignStagePlan({ ...base, stage: 10 }),
    /The 10-trial campaign requires the completed 1-trial receipt\./);
});
