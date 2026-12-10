import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTerminalBenchOfficialRunManifest } from "./official-adapter.js";
import {
  createTerminalBenchOfficialCampaignPlan,
  expandTerminalBenchOfficialCampaignTrial
} from "./official-campaign-plan.js";
import { createTerminalBenchOfficialCampaignTrialReceipt } from "./official-campaign-receipt.js";
import { createTerminalBenchOfficialRunExecutionReceipt } from "./official-run-receipt.js";
import type {
  TerminalBenchOfficialAgentParityReceiptEvidence,
  TerminalBenchOfficialRunEvidence
} from "./types.js";

const PARITY_FINGERPRINT = "a".repeat(64);
const TASK_BINDING = "b".repeat(64);
const HANDOFF_FINGERPRINT = "c".repeat(64);
const CONTAINER_ID = "d".repeat(64);
const RUNTIME_BINDING = "e".repeat(64);

describe("Terminal-Bench official campaign handoff receipts", () => {
  it("accepts a finalized official-grader handoff projection as strict parity", () => {
    const fixture = handoffFixture();

    expect(() => createTerminalBenchOfficialCampaignTrialReceipt({
      plan: fixture.plan,
      trial: fixture.trial,
      executionMode: "official",
      result: fixture.result,
      now: "2026-07-23T12:01:00.000Z"
    })).not.toThrow();
  });

  it("accepts Harbor's dataset-qualified identity for the pinned release task", () => {
    const fixture = handoffFixture({}, "terminal-bench/task-a");

    expect(() => createTerminalBenchOfficialCampaignTrialReceipt({
      plan: fixture.plan,
      trial: fixture.trial,
      executionMode: "official",
      result: fixture.result,
      now: "2026-07-23T12:01:00.000Z"
    })).not.toThrow();
  });

  it.each([
    ["release task", { releaseTaskId: "different-task" }],
    ["task binding", { releaseTaskBindingSha256: "not-a-sha256" }],
    ["handoff fingerprint", { officialGraderHandoffFingerprint: "not-a-sha256" }],
    ["Harbor trial", { officialGraderTrialName: "different-trial" }],
    ["Harbor container", { officialGraderContainerId: "short-container-id" }],
    ["runtime binding", { officialGraderRuntimeBindingSha256: "not-a-sha256" }]
  ])("rejects a handoff with mismatched %s identity", (_label, parityOverride) => {
    const fixture = handoffFixture(parityOverride);

    expect(() => createTerminalBenchOfficialCampaignTrialReceipt({
      plan: fixture.plan,
      trial: fixture.trial,
      executionMode: "official",
      result: fixture.result,
      now: "2026-07-23T12:01:00.000Z"
    })).toThrow(/strict agent-parity evidence is invalid/i);
  });
});

function handoffFixture(
  parityOverride: Record<string, unknown> = {},
  officialTaskId?: string
) {
  const manifest = createTerminalBenchOfficialRunManifest({
    runner: "harbor",
    harborExecutable: process.execPath,
    agent: "omega",
    model: "openai/test",
    dataset: "terminal-bench@2.0",
    outputPath: "jobs/handoff-campaign",
    taskIds: ["task-a"],
    agentKwargs: ["omega_agent_parity=1", "omega_runtime_mode=standard"]
  });
  const plan = createTerminalBenchOfficialCampaignPlan({
    campaignId: "handoff-alpha",
    manifest,
    totalTrials: 1,
    concurrency: 1,
    expectedAgentParityFingerprint: PARITY_FINGERPRINT,
    now: "2026-07-23T12:00:00.000Z"
  });
  const trial = expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[0]!);
  const trialName = `${trial.taskId}__${trial.id}`;
  const agentParity = {
    protocol: "omega-alpha-parity-official-grader-handoff/v1",
    sharedFingerprint: PARITY_FINGERPRINT,
    profileId: "alpha-parity-v1",
    executionMode: {
      bridge: "standard",
      relay: "single",
      replay: "none"
    },
    declaredSurface: {
      surfaceName: "terminal-bench-official",
      promptHash: PARITY_FINGERPRINT,
      toolInventoryHash: HANDOFF_FINGERPRINT,
      sandboxId: CONTAINER_ID,
      approvalMode: "official-grader",
      durabilityBackend: "omega-run-memory/v1",
      rsiEnabled: false
    },
    releaseTaskId: trial.taskId,
    releaseTaskBindingSha256: TASK_BINDING,
    officialGraderHandoffFingerprint: HANDOFF_FINGERPRINT,
    officialGraderTrialName: trialName,
    officialGraderContainerId: CONTAINER_ID,
    officialGraderContainerName: `harbor-${trial.taskId}`,
    officialGraderRuntimeBindingSha256: RUNTIME_BINDING,
    ...parityOverride
  } as unknown as TerminalBenchOfficialAgentParityReceiptEvidence;
  const evidence: TerminalBenchOfficialRunEvidence = {
    id: `evidence-${trial.id}`,
    importedAt: "2026-07-23T12:00:59.000Z",
    runDir: trial.expectedRunDir,
    resultsPath: path.join(trial.expectedRunDir, "result.json"),
    metadataPath: path.join(trial.expectedRunDir, "config.json"),
    manifest: trial.manifest,
    metadata: {
      runId: trial.jobName,
      taskIds: [trial.taskId],
      excludeTaskIds: [],
      nAttempts: 1,
      nConcurrentTrials: 1
    },
    summary: {
      totalTrials: 1,
      resolvedTrials: 1,
      unresolvedTrials: 0,
      accuracy: 1,
      passAtK: {},
      resolvedTaskIds: [trial.taskId],
      unresolvedTaskIds: [],
      failureModeCounts: { none: 1 },
      integrityViolations: 0,
      blockedIntegrityAttempts: 0,
      agentParityStatus: "passed",
      agentParityTrialCount: 1,
      agentParityMissingCount: 0,
      agentParityInvalidCount: 0,
      agentParityDistinctFingerprints: [PARITY_FINGERPRINT],
      agentParityExpectedAlphaFingerprint: PARITY_FINGERPRINT,
      agentParityExpectedAlphaFingerprintConsistent: true,
      agentParityAttemptCount: 1,
      agentParityAttemptCountViolations: 0,
      agentParityBenchmarkSideExtraViolations: 0,
      bridgeVerificationPassed: 1,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 0,
      bridgeVerificationExecutedCommandMatched: 1,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 0
    },
    trials: [{
      id: `harbor-${trial.id}`,
      trialName,
      taskId: officialTaskId ?? trial.taskId,
      attemptIndex: 0,
      isResolved: true,
      failureMode: "none",
      parserStatusCounts: {},
      integrityViolations: 0,
      blockedIntegrityAttempts: 0,
      agentParityStatus: "present",
      agentParity,
      parityMode: {
        profileId: "alpha-parity-v1",
        attemptCount: 1,
        benchmarkSide: {
          decomposition: false,
          adversarialVerification: false,
          proofSearch: false,
          processRetry: false,
          replay: false,
          multiModelRelay: false
        }
      },
      bridgeVerification: {
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "passed",
        passed: true,
        missingFields: [],
        verificationCommand: "python3 /tmp/omega_probe_task.py",
        observedOutput: "OMEGA_PROBE_PASS: task=complete assertions=3",
        assetGrounding: "Task source and observed output match the official probe.",
        notStubReason: "The implementation executes the real task path.",
        executedCommand: {
          commandSha256: "f".repeat(64),
          commandPreview: "python3 /tmp/omega_probe_task.py",
          cwd: "/app",
          exitCode: 0,
          timedOut: false,
          outputPreview: "OMEGA_PROBE_PASS: task=complete assertions=3"
        }
      }
    }],
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      leaderboardCompatible: false,
      runKind: "public-subset",
      bridgeIntegrityViolations: 0,
      bridgeBlockedIntegrityAttempts: 0,
      agentParity: { required: true, status: "passed" },
      antiLeakNotes: []
    }
  };
  const receipt = createTerminalBenchOfficialRunExecutionReceipt({
    manifest: trial.manifest,
    startedAt: "2026-07-23T12:00:00.000Z",
    endedAt: "2026-07-23T12:00:58.000Z",
    exitCode: 0,
    expectedRunDir: trial.expectedRunDir,
    importAttempted: true,
    evidence,
    evidencePath: path.join(trial.expectedRunDir, "omega-official-evidence.json")
  });

  return {
    plan,
    trial,
    result: { receipt, evidence }
  };
}
