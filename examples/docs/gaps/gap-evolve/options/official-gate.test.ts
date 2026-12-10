// Options of the official gate: keyless and model-free; the printed lines pin each threshold's reason
// against the committed run fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";
import { privateCopy } from "../../../_shared/private-copy.ts";
import { main } from "./official-gate.ts";

export const EXPECTED = [
  "defaults                      fail: accuracy 0.7500 is below required 1.0000",
  "minAccuracy 0.7               pass",
  "minPassAtK                    fail: pass@1 0.7500 is below required 0.8000; pass@5 is missing",
  "minResolvedTrials 4           fail: resolved trials 3 is below required 4",
  "maxUnresolvedTrials 0         fail: unresolved trials 1 exceeds allowed 0",
  "requireLeaderboardCompatible  fail: official evidence is not marked leaderboard-compatible",
  "requireDatasetPinned          pass",
  "requireBridgeVerification     fail: bridge verification proof passed 0/4 trials; failed 0, missing 4",
  "requireBridgeExecutedCommand  fail: bridge executed-command proof matched 0/4 trials; " +
    "failed 0, missing 4",
  "allowedRunKinds               fail: run kind leaderboard is not allowed",
  "maxFailureModeCounts          fail: failure mode test_failed count 1 exceeds allowed 0",
  "minAccuracy 0.5, nightly-1    fail: integrity violations 1 exceeds allowed 0",
  "maxIntegrityViolations 1      pass",
  "eval result: terminal-bench-official-nightly-2, \"Nightly gate\", 3 passed, 1 failed"
];

test("each threshold fails with its own reason, and defaults demand a perfect score", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});

test("out-of-range thresholds and a missing results file are refused", async () => {
  const { createTerminalBenchOfficialGateResult, importTerminalBenchOfficialRunEvidence } =
    await import("@omega/bench");
  const runDir = await privateCopy(new URL("../fixtures/tb-official/nightly-2/", import.meta.url));
  const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });
  assert.throws(() => createTerminalBenchOfficialGateResult(evidence, { minAccuracy: 1.5 }),
    /minAccuracy must be between 0 and 1/);
  assert.throws(() => createTerminalBenchOfficialGateResult(evidence, { minPassAtK: { k5: 0.5 } }),
    /minPassAtK key must be a positive integer string/);
  assert.throws(() => createTerminalBenchOfficialGateResult(evidence, { minResolvedTrials: 0 }),
    /minResolvedTrials must be a positive integer/);
  const empty = await privateCopy(new URL("../fixtures/tb-official/", import.meta.url));
  await assert.rejects(importTerminalBenchOfficialRunEvidence({ runDir: empty }),
    /Terminal-Bench results not found/);
});

test("what makes a run leaderboard-incompatible, and the pass@5 strategy check", async () => {
  const {
    createTerminalBenchOfficialGateResult,
    createTerminalBenchOfficialRunManifest,
    importTerminalBenchOfficialRunEvidence
  } = await import("@omega/bench");
  const plan = { runner: "tb", agent: "terminus", model: "openai/gpt-4o-mini",
    dataset: "terminal-bench-core==0.1.1" } as const;
  assert.equal(createTerminalBenchOfficialRunManifest(plan).integrity.leaderboardCompatible, true);
  for (const variant of [{ taskIds: ["parse-logs"] }, { datasetPath: "./tasks" }, { extraArgs: ["--seed", "1"] }]) {
    const manifest = createTerminalBenchOfficialRunManifest({ ...plan, ...variant });
    assert.equal(manifest.integrity.leaderboardCompatible, false, JSON.stringify(variant));
  }
  const runDir = await privateCopy(new URL("../fixtures/tb-official/nightly-2/", import.meta.url));
  const evidence = await importTerminalBenchOfficialRunEvidence({
    runDir, manifest: createTerminalBenchOfficialRunManifest(plan)
  });
  const gate = createTerminalBenchOfficialGateResult(evidence, {
    minAccuracy: 0.7, requireLeaderboardCompatible: true, minPassAtK: { "5": 0.5 }
  });
  assert.deepEqual(gate.reasons, ["pass@5 is missing", "pass@5 attempt-strategy diversity proof is missing"]);
});
