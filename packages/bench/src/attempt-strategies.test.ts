import { describe, expect, it } from "vitest";
import { createOmegaWorkerPatchCapture, evaluateOmegaWorkerPatchPolicy } from "@omega/core";
import {
  OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_FEEDBACK_PROTOCOL,
  OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_PROTOCOL,
  OMEGA_TERMINAL_BENCH_OFFICIAL_FAILURE_FEEDBACK_PROTOCOL,
  TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS,
  createTerminalBenchAttemptStrategyFeedback,
  createTerminalBenchOfficialFailureFeedback,
  parseTerminalBenchOfficialFailureFeedback,
  selectTerminalBenchAttemptStrategy,
  summarizeTerminalBenchAttemptStrategyFeedback,
  summarizeTerminalBenchOfficialFailureFeedback,
  terminalBenchAttemptFeedbackMatchesOfficialEvidence,
  terminalBenchAttemptFeedbackBridgeHint,
  terminalBenchAttemptStrategyFeedbackToJson,
  terminalBenchAttemptStrategyIdsFromFeedback,
  terminalBenchAttemptStrategyIdsEnv,
  terminalBenchOfficialFailureFeedbackToJson,
  terminalBenchAttemptStrategyPrompt
} from "./index.js";
import type {
  TerminalBenchFailureCategory,
  TerminalBenchOfficialFailureFeedback,
  TerminalBenchOfficialRunEvidence,
  TerminalBenchRepairRunRecord
} from "./index.js";

describe("Terminal-Bench attempt strategies", () => {
  it("rotates default profiles by zero-based attempt index", () => {
    expect(TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS).toEqual([
      "baseline-repair",
      "test-first",
      "spec-audit",
      "dependency-scout",
      "adversarial-verifier"
    ]);

    expect(selectTerminalBenchAttemptStrategy({ attemptIndex: 0 })).toMatchObject({
      protocol: OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_PROTOCOL,
      profileIndex: 0,
      strategy: { id: "baseline-repair" }
    });
    expect(selectTerminalBenchAttemptStrategy({ attemptIndex: 4 })).toMatchObject({
      profileIndex: 4,
      strategy: { id: "adversarial-verifier" }
    });
    expect(selectTerminalBenchAttemptStrategy({ attemptIndex: 5 })).toMatchObject({
      profileIndex: 0,
      strategy: { id: "baseline-repair" }
    });
  });

  it("supports comma-separated subsets and explicit overrides", () => {
    expect(selectTerminalBenchAttemptStrategy({
      attemptIndex: "1",
      strategyIds: "test-first,adversarial-verifier"
    })).toMatchObject({
      profileIndex: 1,
      strategy: { id: "adversarial-verifier" },
      availableStrategyIds: ["test-first", "adversarial-verifier"]
    });

    expect(selectTerminalBenchAttemptStrategy({
      attemptIndex: 3,
      strategyId: "spec-audit",
      strategyIds: "test-first,adversarial-verifier"
    })).toMatchObject({
      profileIndex: 0,
      strategy: { id: "spec-audit" },
      availableStrategyIds: ["spec-audit"]
    });

    expect(selectTerminalBenchAttemptStrategy({
      attemptIndex: 0,
      strategyIds: "asset-verifier,test-first"
    })).toMatchObject({
      profileIndex: 0,
      strategy: { id: "asset-verifier" },
      availableStrategyIds: ["asset-verifier", "test-first"]
    });
  });

  it("formats strategy prompts and env lists without raw task data", () => {
    const selection = selectTerminalBenchAttemptStrategy({ attemptIndex: 2 });
    expect(terminalBenchAttemptStrategyPrompt(selection)).toContain("Attempt strategy: Specification Audit");
    expect(terminalBenchAttemptStrategyPrompt(selection)).toContain("exact formats and edge cases");
    expect(terminalBenchAttemptStrategyIdsEnv(["test-first", "test-first", "spec-audit"])).toBe("test-first,spec-audit");
  });

  it("rejects unknown strategy ids", () => {
    expect(() => selectTerminalBenchAttemptStrategy({ strategyIds: "missing" })).toThrow("Unsupported Terminal-Bench attempt strategy");
    expect(() => terminalBenchAttemptStrategyIdsEnv(["baseline-repair", "missing"])).toThrow("Unsupported Terminal-Bench attempt strategy");
  });

  it("summarizes clean feedback without an empty recommendation phrase", () => {
    const feedback = createTerminalBenchAttemptStrategyFeedback({
      createdAt: "2026-06-08T22:05:00.000Z"
    });

    expect(feedback.recommendedStrategyIds).toEqual([]);
    expect(feedback.findings).toEqual([]);
    expect(feedback.summary).toBe("no targeted attempt strategies; default pass@5 portfolio remains active from 0 official failure feedbacks, 0 repair runs, 0 patch captures, 0 patch policy evals, and 0 findings.");
    expect(feedback.summary).not.toContain("recommended  from");
  });

  it("turns blocked patch policy evidence into a safer strategy order", () => {
    const patch = createOmegaWorkerPatchCapture({
      captureId: "tb-risky-patch",
      files: [{ path: ".env.production", changeKind: "modified", insertions: 1, deletions: 0 }]
    });
    const patchPolicy = evaluateOmegaWorkerPatchPolicy(patch, {
      evalId: "tb-risky-patch-policy",
      evaluatedAt: "2026-06-03T12:00:00.000Z"
    });

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      taskId: "task-risky",
      createdAt: "2026-06-03T12:00:01.000Z",
      repairRecords: [repairRecord("repair-risky", "failed", "test_assertion")],
      patchCaptures: [patch],
      patchPolicyEvals: [patchPolicy]
    });

    expect(feedback).toMatchObject({
      protocol: OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_FEEDBACK_PROTOCOL,
      taskId: "task-risky",
      metrics: {
        repairRuns: 1,
        failedRuns: 1,
        patchCaptures: 1,
        patchPolicyEvals: 1,
        blockedPatchPolicyEvals: 1,
        maxPatchRiskLevel: "critical"
      }
    });
    expect(feedback.findings.map((finding) => finding.kind)).toEqual(expect.arrayContaining([
      "test_or_compile_failure",
      "risky_patch_policy"
    ]));
    expect(feedback.recommendedStrategyIds.slice(0, 4)).toEqual([
      "test-first",
      "adversarial-verifier",
      "spec-audit",
      "baseline-repair"
    ]);
    expect(terminalBenchAttemptStrategyIdsFromFeedback(feedback)).toEqual(feedback.recommendedStrategyIds);
    expect(terminalBenchAttemptStrategyIdsEnv(terminalBenchAttemptStrategyIdsFromFeedback(feedback))).toBe(feedback.recommendedStrategyIds.join(","));
    expect(terminalBenchAttemptStrategyFeedbackToJson(feedback)).toMatchObject({
      protocol: OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_FEEDBACK_PROTOCOL,
      feedbackId: feedback.feedbackId
    });
    expect(summarizeTerminalBenchAttemptStrategyFeedback(feedback)).toMatchObject({
      feedbackId: feedback.feedbackId,
      recommendedStrategyIds: feedback.recommendedStrategyIds,
      blockedPatchPolicyEvals: 1
    });
  });

  it("prioritizes implementation activation when failed repairs produced no patch", () => {
    const feedback = createTerminalBenchAttemptStrategyFeedback({
      repairRecords: [repairRecord("repair-no-patch", "failed", "insufficient_action")]
    });

    expect(feedback.findings.map((finding) => finding.kind)).toEqual(expect.arrayContaining([
      "spec_or_missing_artifact_failure",
      "no_effective_patch"
    ]));
    expect(feedback.recommendedStrategyIds.slice(0, 3)).toEqual([
      "spec-audit",
      "baseline-repair",
      "test-first"
    ]);
  });

  it("turns official failed trials into review-gated attempt feedback", () => {
    const evidence = officialEvidenceFixture();
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: ".omega/tbench-official-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-05T12:00:00.000Z"
    });

    expect(officialFeedback).toMatchObject({
      protocol: OMEGA_TERMINAL_BENCH_OFFICIAL_FAILURE_FEEDBACK_PROTOCOL,
      evidenceId: evidence.id,
      summary: {
        officialRuns: 1,
        totalTrials: 2,
        signalTrials: 1,
        unresolvedOfficialTrials: 1,
        bridgeVerificationMissing: 0,
        bridgeExecutedCommandMissing: 1
      },
      integrity: {
        benchmarkPrivate: true,
        rawTrialInstructionImported: false,
        promotionAllowed: false
      }
    });
    expect(officialFeedback.recommendedStrategyIds.slice(0, 2)).toEqual(["spec-audit", "test-first"]);
    expect(officialFeedback.trialSignals.map((signal) => signal.taskId)).toEqual(["task-b"]);
    expect(officialFeedback.trialSignals[0]).toMatchObject({
      taskId: "task-b",
      category: "missing_artifact",
      reasons: ["unresolved_official_trial", "bridge_executed_command_missing"],
      promotionAllowed: false,
      reviewRequired: true
    });
    expect(officialFeedback.trialSignals[0]?.blockedPromotionTags).toEqual(expect.arrayContaining(["hidden-tests"]));
    expect(officialFeedback.commands.repairs.map((command) => command.taskId)).toEqual(["task-b"]);
    const unresolvedRepairCommand = officialFeedback.commands.repairs.find((command) => command.taskId === "task-b");
    expect(unresolvedRepairCommand?.repair).toEqual(expect.arrayContaining([
      "omega",
      "bench",
      "repair",
      "<task-dir-for-task-b>",
      "--safe-integrity"
    ]));
    expect(unresolvedRepairCommand?.harborRepairProof).toEqual(expect.arrayContaining([
      "omega",
      "bench",
      "harbor-repair-proof",
      ".omega/tbench-official-evidence.json",
      "--task-id",
      "task-b",
      "--check"
    ]));
    expect(JSON.stringify(terminalBenchOfficialFailureFeedbackToJson(officialFeedback))).not.toContain("private task");
    expect(summarizeTerminalBenchOfficialFailureFeedback(officialFeedback)).toMatchObject({
      feedbackId: officialFeedback.feedbackId,
      unresolvedOfficialTrials: 1,
      bridgeVerificationMissing: 0
    });

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [officialFeedback]
    });

    expect(feedback.metrics).toMatchObject({
      officialFailureFeedbacks: 1,
      officialRuns: 1,
      unresolvedOfficialTrials: 1,
      officialBridgeVerificationMissing: 0,
      officialBridgeExecutedCommandMissing: 1,
      repairRuns: 0
    });
    expect(feedback.findings.map((finding) => finding.kind)).toEqual(expect.arrayContaining([
      "official_unresolved_trial",
      "official_bridge_verification_gap"
    ]));
    expect(feedback.sourceOfficialFailureFeedbackIds).toEqual([officialFeedback.feedbackId]);
    expect(feedback.sourceOfficialEvidenceIds).toEqual([officialFeedback.evidenceId]);
    expect(feedback.sourceOfficialRunIds).toEqual([officialFeedback.runId]);
    expect(terminalBenchAttemptStrategyFeedbackToJson(feedback)).toMatchObject({
      sourceOfficialEvidenceIds: [officialFeedback.evidenceId],
      sourceOfficialRunIds: [officialFeedback.runId]
    });
    expect(summarizeTerminalBenchAttemptStrategyFeedback(feedback)).toMatchObject({
      sourceOfficialEvidenceIds: [officialFeedback.evidenceId],
      sourceOfficialRunIds: [officialFeedback.runId]
    });
    expect(terminalBenchAttemptFeedbackMatchesOfficialEvidence(feedback, evidence)).toBe(true);
    expect(terminalBenchAttemptFeedbackMatchesOfficialEvidence(feedback, {
      ...evidence,
      id: "tb-official-evidence-new-import-same-run"
    })).toBe(false);
    expect(feedback.recommendedStrategyIds.slice(0, 2)).toEqual(["spec-audit", "test-first"]);
  });

  it("promotes unresolved private-probe bridge passes into verifier-gap strategy feedback", () => {
    const evidence = officialPrivateProbeGapEvidenceFixture();
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: ".omega/tbench-private-probe-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-05T12:15:00.000Z"
    });

    expect(officialFeedback.summary).toMatchObject({
      unresolvedOfficialTrials: 1,
      bridgeVerificationMissing: 0,
      bridgeVerificationFailed: 0,
      bridgeExecutedCommandMissing: 0,
      bridgeExecutedCommandFailed: 0,
      bridgePrivateProbeVerificationGaps: 1
    });
    expect(officialFeedback.trialSignals[0]).toMatchObject({
      taskId: "headless-terminal",
      category: "test_assertion",
      severity: "warning",
      reasons: expect.arrayContaining([
        "unresolved_official_trial",
        "private_probe_verification_gap"
      ]),
      bridgeVerificationStatus: "passed",
      bridgeExecutedCommandStatus: "matched",
      strategyIds: ["spec-audit", "adversarial-verifier", "test-first", "baseline-repair", "dependency-scout"]
    });
    expect(officialFeedback.trialSignals[0]?.lesson).toContain("non-implementation task contract sources");
    expect(officialFeedback.recommendedStrategyIds.slice(0, 3)).toEqual(["spec-audit", "adversarial-verifier", "test-first"]);
    expect(summarizeTerminalBenchOfficialFailureFeedback(officialFeedback)).toMatchObject({
      bridgePrivateProbeVerificationGaps: 1
    });

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [officialFeedback]
    });
    const proofFinding = feedback.findings.find((finding) => finding.kind === "official_bridge_verification_gap");

    expect(feedback.metrics).toMatchObject({
      officialBridgePrivateProbeVerificationGaps: 1,
      officialBridgeVerificationMissing: 0,
      officialBridgeVerificationFailed: 0
    });
    expect(proofFinding).toMatchObject({
      strategyIds: ["spec-audit", "adversarial-verifier", "test-first"],
      metadata: {
        bridgePrivateProbeVerificationGaps: 1
      }
    });
    expect(feedback.recommendedStrategyIds.slice(0, 3)).toEqual(["spec-audit", "adversarial-verifier", "test-first"]);
    expect(terminalBenchAttemptFeedbackBridgeHint(feedback)).toBe(
      "strategies=spec-audit,adversarial-verifier,test-first,baseline-repair,dependency-scout;findings=official_unresolved_trial,official_bridge_verification_gap;metrics=unresolved=1,private_probe_gap=1"
    );
  });

  it("turns generated-artifact stub signals into sharper attempt feedback", () => {
    const evidence = officialGeneratedArtifactStubEvidenceFixture();
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: ".omega/tbench-generated-stub-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-05T12:30:00.000Z"
    });

    expect(officialFeedback.summary).toMatchObject({
      officialRuns: 1,
      totalTrials: 1,
      signalTrials: 1,
      unresolvedOfficialTrials: 1,
      bridgeVerificationMissing: 1,
      generatedArtifactStubs: 1
    });
    expect(officialFeedback.trialSignals[0]).toMatchObject({
      taskId: "task-generated-stub",
      category: "insufficient_action",
      severity: "warning",
      reasons: expect.arrayContaining(["bridge_verification_missing", "generated_artifact_stub"]),
      generatedArtifactStubSignals: [
        {
          path: "/app/gpt2.c",
          contentSha256: "a".repeat(64),
          reason: "generated artifact appears to use fixed-zero or fake model values"
        }
      ],
      strategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first", "baseline-repair", "dependency-scout"],
      promotionAllowed: false,
      reviewRequired: true
    });
    expect(officialFeedback.trialSignals[0]?.lesson).toContain("generated artifacts");
    expect(officialFeedback.commands.repairs[0]).toMatchObject({
      taskId: "task-generated-stub",
      repairRunId: "tb_repair_task-generated-stub",
      repair: expect.arrayContaining([
        "omega",
        "bench",
        "repair",
        "<task-dir-for-task-generated-stub>",
        "--safe-integrity",
        "--capture-patch"
      ]),
      harborRepairProof: expect.arrayContaining([
        "omega",
        "bench",
        "harbor-repair-proof",
        ".omega/tbench-generated-stub-evidence.json",
        "--task-id",
        "task-generated-stub",
        "--check"
      ])
    });
    expect(summarizeTerminalBenchOfficialFailureFeedback(officialFeedback)).toMatchObject({
      generatedArtifactStubs: 1,
      bridgeVerificationMissing: 1
    });

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [officialFeedback]
    });
    const stubFinding = feedback.findings.find((finding) => finding.kind === "official_generated_artifact_stub");

    expect(feedback.metrics).toMatchObject({
      officialFailureFeedbacks: 1,
      officialRuns: 1,
      unresolvedOfficialTrials: 1,
      officialBridgeVerificationMissing: 1,
      officialGeneratedArtifactStubs: 1,
      repairRuns: 0
    });
    expect(stubFinding).toMatchObject({
      kind: "official_generated_artifact_stub",
      strategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"],
      metadata: { generatedArtifactStubs: 1 }
    });
    expect(stubFinding?.evidenceRefs).toEqual(expect.arrayContaining([
      `omega://terminal-bench-official-failure-feedback/${officialFeedback.feedbackId}`,
      `omega://terminal-bench/official-evidence/${evidence.id}/trials/task-generated-stub:task-generated-stub__attempt-1`
    ]));
    expect(feedback.findings.map((finding) => finding.kind)).toEqual(expect.arrayContaining([
      "official_generated_artifact_stub",
      "official_bridge_verification_gap"
    ]));
    expect(feedback.recommendedStrategyIds.slice(0, 4)).toEqual([
      "asset-verifier",
      "spec-audit",
      "adversarial-verifier",
      "test-first"
    ]);
    expect(summarizeTerminalBenchAttemptStrategyFeedback(feedback)).toMatchObject({
      officialGeneratedArtifactStubs: 1,
      officialBridgeVerificationMissing: 1
    });
  });

  it("turns missing discovered-asset grounding into asset-verifier feedback", () => {
    const evidence = officialAssetGroundingGapEvidenceFixture();
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: ".omega/tbench-asset-grounding-gap-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-05T12:35:00.000Z"
    });

    expect(officialFeedback.summary).toMatchObject({
      officialRuns: 1,
      totalTrials: 1,
      signalTrials: 1,
      unresolvedOfficialTrials: 1,
      bridgeVerificationMissing: 1,
      bridgeAssetGroundingExpectedTrials: 1,
      bridgeAssetGroundingMatchedTrials: 1,
      bridgeAssetGroundingMissingTrials: 1,
      bridgeAssetGroundingExpectedTokens: 2,
      bridgeAssetGroundingMatchedTokens: 1,
      bridgeAssetGroundingMissingTokens: 1
    });
    expect(officialFeedback.trialSignals[0]).toMatchObject({
      taskId: "task-asset-grounding-gap",
      category: "insufficient_action",
      severity: "warning",
      reasons: expect.arrayContaining(["bridge_verification_missing", "asset_grounding_gap"]),
      bridgeAssetGrounding: {
        expectedTokens: 2,
        matchedTokens: 1,
        missingTokens: 1
      },
      strategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first", "baseline-repair", "dependency-scout"],
      promotionAllowed: false,
      reviewRequired: true
    });
    expect(officialFeedback.trialSignals[0]?.lesson).toContain("discovered supplied assets");
    expect(officialFeedback.commands.repairs[0]).toMatchObject({
      taskId: "task-asset-grounding-gap",
      repairRunId: "tb_repair_task-asset-grounding-gap"
    });
    expect(JSON.stringify(terminalBenchOfficialFailureFeedbackToJson(officialFeedback))).not.toContain("gpt2-124M.ckpt");
    expect(summarizeTerminalBenchOfficialFailureFeedback(officialFeedback)).toMatchObject({
      bridgeAssetGroundingMissingTrials: 1,
      bridgeAssetGroundingMissingTokens: 1
    });

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [officialFeedback]
    });
    const assetFinding = feedback.findings.find((finding) => finding.kind === "official_asset_grounding_gap");

    expect(feedback.metrics).toMatchObject({
      officialFailureFeedbacks: 1,
      unresolvedOfficialTrials: 1,
      officialBridgeVerificationMissing: 1,
      officialBridgeAssetGroundingExpectedTrials: 1,
      officialBridgeAssetGroundingMatchedTrials: 1,
      officialBridgeAssetGroundingMissingTrials: 1,
      officialBridgeAssetGroundingExpectedTokens: 2,
      officialBridgeAssetGroundingMatchedTokens: 1,
      officialBridgeAssetGroundingMissingTokens: 1
    });
    expect(assetFinding).toMatchObject({
      kind: "official_asset_grounding_gap",
      strategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"],
      metadata: {
        bridgeAssetGroundingExpectedTrials: 1,
        bridgeAssetGroundingMatchedTrials: 1,
        bridgeAssetGroundingMissingTrials: 1,
        bridgeAssetGroundingExpectedTokens: 2,
        bridgeAssetGroundingMatchedTokens: 1,
        bridgeAssetGroundingMissingTokens: 1
      }
    });
    expect(assetFinding?.evidenceRefs).toEqual(expect.arrayContaining([
      `omega://terminal-bench-official-failure-feedback/${officialFeedback.feedbackId}`,
      `omega://terminal-bench/official-evidence/${evidence.id}/trials/task-asset-grounding-gap:task-asset-grounding-gap__attempt-1`
    ]));
    expect(feedback.findings.map((finding) => finding.kind)).toEqual(expect.arrayContaining([
      "official_asset_grounding_gap",
      "official_bridge_verification_gap"
    ]));
    expect(feedback.recommendedStrategyIds.slice(0, 4)).toEqual([
      "asset-verifier",
      "spec-audit",
      "adversarial-verifier",
      "test-first"
    ]);
    expect(terminalBenchAttemptFeedbackBridgeHint(feedback)).toBe(
      "strategies=asset-verifier,spec-audit,adversarial-verifier,test-first,baseline-repair,dependency-scout;findings=official_unresolved_trial,official_asset_grounding_gap,official_bridge_verification_gap;metrics=unresolved=1,bridge_missing=1,asset_grounding_missing=1,asset_grounding_missing_tokens=1"
    );
    expect(summarizeTerminalBenchAttemptStrategyFeedback(feedback)).toMatchObject({
      officialBridgeAssetGroundingMissingTrials: 1,
      officialBridgeAssetGroundingMissingTokens: 1,
      officialBridgeVerificationMissing: 1
    });
  });

  it("keeps asset-verifier first when asset grounding also exhausts bridge retry", () => {
    const base = officialAssetGroundingGapEvidenceFixture();
    const trial = base.trials[0]!;
    const evidence: TerminalBenchOfficialRunEvidence = {
      ...base,
      id: "tb-official-evidence-asset-grounding-retry-exhausted",
      summary: {
        ...base.summary,
        resolvedTrials: 0,
        unresolvedTrials: 1,
        accuracy: 0,
        resolvedTaskIds: [],
        unresolvedTaskIds: [trial.taskId],
        failureModeCounts: { RuntimeError: 1 },
        bridgeVerificationRetryPolicyTrials: 1,
        bridgeVerificationRetryPolicyPlanCount: 2,
        bridgeVerificationRetryPolicyRetriesUsed: 1,
        bridgeVerificationRetryPolicyExhausted: 1,
        bridgeVerificationRetryPolicyIntegrityBlocked: 0,
        bridgeVerificationRetryPolicyZeroBudgetBlocked: 0,
        bridgeVerificationRetryFocusCounts: { "asset-grounding": 2 },
        bridgeVerificationRetryStoppedReasonCounts: { "retry count exhausted": 1 }
      },
      trials: [
        {
          ...trial,
          isResolved: null,
          failureMode: "RuntimeError",
          bridgeVerificationRetryPolicy: {
            maxRetries: 1,
            retryMaxTurns: 4,
            retriesUsed: 1,
            planCount: 2,
            retryAttempted: true,
            retryExhausted: true,
            retryIntegrityBlocked: false,
            retryZeroBudgetBlocked: false,
            focusCounts: { "asset-grounding": 2 },
            stoppedReasonCounts: { "retry count exhausted": 1 },
            plans: [
              {
                shouldRetry: false,
                attemptOrdinal: 1,
                maxRetries: 1,
                maxTurns: 4,
                focus: "asset-grounding",
                stoppedReason: "retry count exhausted"
              }
            ]
          }
        }
      ]
    };

    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: ".omega/tbench-asset-grounding-retry-exhausted-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-05T12:36:00.000Z"
    });

    expect(officialFeedback.trialSignals[0]).toMatchObject({
      reasons: expect.arrayContaining(["asset_grounding_gap", "bridge_retry_exhausted"]),
      strategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first", "baseline-repair", "dependency-scout"]
    });
    expect(officialFeedback.recommendedStrategyIds.slice(0, 4)).toEqual([
      "asset-verifier",
      "spec-audit",
      "adversarial-verifier",
      "test-first"
    ]);
  });

  it("does not turn resolved official bridge diagnostics into repair feedback", () => {
    const base = officialAssetGroundingGapEvidenceFixture();
    const trial = base.trials[0]!;
    const evidence: TerminalBenchOfficialRunEvidence = {
      ...base,
      id: "tb-official-evidence-resolved-bridge-diagnostics",
      summary: {
        ...base.summary,
        resolvedTrials: 1,
        unresolvedTrials: 0,
        accuracy: 1,
        passAtK: { "1": 1 },
        resolvedTaskIds: [trial.taskId],
        unresolvedTaskIds: [],
        failureModeCounts: {},
        bridgeVerificationPassed: 1,
        bridgeVerificationMissing: 0,
        bridgeVerificationRetryPolicyTrials: 1,
        bridgeVerificationRetryPolicyPlanCount: 2,
        bridgeVerificationRetryPolicyRetriesUsed: 1,
        bridgeVerificationRetryPolicyExhausted: 1,
        bridgeVerificationRetryPolicyIntegrityBlocked: 0,
        bridgeVerificationRetryPolicyZeroBudgetBlocked: 0,
        bridgeVerificationRetryFocusCounts: { "asset-grounding": 2 },
        bridgeVerificationRetryStoppedReasonCounts: { "retry count exhausted": 1 }
      },
      trials: [
        {
          ...trial,
          isResolved: true,
          failureMode: "none",
          bridgeVerification: {
            ...trial.bridgeVerification!,
            status: "passed",
            passed: true,
            missingFields: []
          },
          bridgeVerificationRetryPolicy: {
            maxRetries: 1,
            retryMaxTurns: 4,
            retriesUsed: 1,
            planCount: 2,
            retryAttempted: true,
            retryExhausted: true,
            retryIntegrityBlocked: false,
            retryZeroBudgetBlocked: false,
            focusCounts: { "asset-grounding": 2 },
            stoppedReasonCounts: { "retry count exhausted": 1 },
            plans: [
              {
                shouldRetry: false,
                attemptOrdinal: 1,
                maxRetries: 1,
                maxTurns: 4,
                focus: "asset-grounding",
                stoppedReason: "retry count exhausted"
              }
            ]
          }
        }
      ]
    };

    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: ".omega/tbench-resolved-bridge-diagnostics-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-05T12:37:00.000Z"
    });

    expect(officialFeedback.summary).toMatchObject({
      signalTrials: 0,
      unresolvedOfficialTrials: 0,
      bridgeVerificationMissing: 0,
      bridgeAssetGroundingMissingTrials: 0,
      bridgeAssetGroundingMissingTokens: 0,
      bridgeRetryPolicyTrials: 0,
      bridgeRetryPolicyExhausted: 0
    });
    expect(officialFeedback.trialSignals).toEqual([]);
    expect(officialFeedback.recommendedStrategyIds).toEqual([]);
    expect(officialFeedback.commands.repairs).toEqual([]);

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [officialFeedback]
    });

    expect(feedback.metrics).toMatchObject({
      officialFailureFeedbacks: 1,
      unresolvedOfficialTrials: 0,
      officialBridgeVerificationMissing: 0,
      officialBridgeAssetGroundingMissingTrials: 0,
      officialBridgeAssetGroundingMissingTokens: 0,
      officialBridgeRetryPolicyTrials: 0,
      officialBridgeRetryPolicyExhausted: 0
    });
    expect(feedback.findings).toEqual([]);
    expect(feedback.recommendedStrategyIds).toEqual([]);
    expect(terminalBenchAttemptFeedbackBridgeHint(feedback)).toBeUndefined();
  });

  it("normalizes stale resolved official feedback before attempt strategy feedback", () => {
    const assetFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence: officialAssetGroundingGapEvidenceFixture(),
      evidencePath: ".omega/tbench-asset-grounding-gap-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-05T12:38:00.000Z"
    });
    const retryFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence: officialRetryExhaustedEvidenceFixture(),
      evidencePath: ".omega/tbench-retry-exhausted-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-05T12:39:00.000Z"
    });
    const staleAssetFeedback = staleResolvedOfficialFailureFeedback(assetFeedback);
    const staleRetryFeedback = staleResolvedOfficialFailureFeedback(retryFeedback);
    const parsedAssetFeedback = parseTerminalBenchOfficialFailureFeedback({
      failureFeedback: JSON.parse(JSON.stringify(staleAssetFeedback)) as unknown
    });

    expect(parsedAssetFeedback.summary).toMatchObject({
      signalTrials: 0,
      unresolvedOfficialTrials: 0,
      bridgeVerificationMissing: 0,
      bridgeAssetGroundingMissingTrials: 0,
      bridgeAssetGroundingMissingTokens: 0
    });
    expect(parsedAssetFeedback.trialSignals).toEqual([]);
    expect(parsedAssetFeedback.recommendedStrategyIds).toEqual([]);
    expect(parsedAssetFeedback.commands.repairs).toEqual([]);

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [parsedAssetFeedback, staleRetryFeedback]
    });

    expect(feedback.metrics).toMatchObject({
      officialFailureFeedbacks: 2,
      unresolvedOfficialTrials: 0,
      officialBridgeVerificationMissing: 0,
      officialBridgeAssetGroundingMissingTrials: 0,
      officialBridgeAssetGroundingMissingTokens: 0,
      officialBridgeRetryPolicyTrials: 0,
      officialBridgeRetryPolicyExhausted: 0
    });
    expect(feedback.findings).toEqual([]);
    expect(feedback.recommendedStrategyIds).toEqual([]);
    expect(terminalBenchAttemptFeedbackBridgeHint(feedback)).toBeUndefined();
  });

  it("turns future-intent final answers into unfinished-trajectory feedback", () => {
    const evidence = officialFutureIntentEvidenceFixture();
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: ".omega/tbench-future-intent-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-05T12:45:00.000Z"
    });

    expect(officialFeedback.summary).toMatchObject({
      officialRuns: 1,
      totalTrials: 1,
      signalTrials: 1,
      unresolvedOfficialTrials: 1,
      bridgeVerificationMissing: 1,
      futureIntentFinalAnswers: 1
    });
    expect(officialFeedback.trialSignals[0]).toMatchObject({
      taskId: "task-future-intent",
      category: "insufficient_action",
      severity: "warning",
      reasons: expect.arrayContaining(["bridge_verification_missing", "future_intent_final_answer"]),
      bridgeMissingFields: expect.arrayContaining(["futureIntentFinalAnswer"]),
      strategyIds: ["test-first", "baseline-repair", "adversarial-verifier", "spec-audit", "dependency-scout"],
      lesson: expect.stringContaining("execute the next concrete repair")
    });
    expect(officialFeedback.commands.repairs[0]).toMatchObject({
      taskId: "task-future-intent",
      repairRunId: "tb_repair_task-future-intent",
      repair: expect.arrayContaining(["omega", "bench", "repair", "<task-dir-for-task-future-intent>"])
    });
    expect(summarizeTerminalBenchOfficialFailureFeedback(officialFeedback)).toMatchObject({
      futureIntentFinalAnswers: 1,
      bridgeVerificationMissing: 1
    });

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [officialFeedback]
    });
    const unfinished = feedback.findings.find((finding) => finding.kind === "official_unfinished_trajectory");

    expect(feedback.metrics).toMatchObject({
      officialFailureFeedbacks: 1,
      unresolvedOfficialTrials: 1,
      officialBridgeVerificationMissing: 1,
      officialFutureIntentFinalAnswers: 1
    });
    expect(unfinished).toMatchObject({
      kind: "official_unfinished_trajectory",
      strategyIds: ["test-first", "baseline-repair", "adversarial-verifier", "spec-audit"],
      metadata: { futureIntentFinalAnswers: 1 }
    });
    expect(unfinished?.evidenceRefs).toEqual(expect.arrayContaining([
      `omega://terminal-bench-official-failure-feedback/${officialFeedback.feedbackId}`,
      `omega://terminal-bench/official-evidence/${evidence.id}/trials/task-future-intent:task-future-intent__attempt-1`
    ]));
    expect(feedback.findings.map((finding) => finding.kind)).toEqual(expect.arrayContaining([
      "official_unresolved_trial",
      "official_unfinished_trajectory",
      "official_bridge_verification_gap"
    ]));
    expect(feedback.recommendedStrategyIds.slice(0, 4)).toEqual([
      "test-first",
      "baseline-repair",
      "adversarial-verifier",
      "spec-audit"
    ]);
    expect(summarizeTerminalBenchAttemptStrategyFeedback(feedback)).toMatchObject({
      officialFutureIntentFinalAnswers: 1,
      officialBridgeVerificationMissing: 1
    });
  });

  it("turns adaptive retry fail-closed evidence into repair feedback", () => {
    const evidence = officialRetryExhaustedEvidenceFixture();
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: ".omega/tbench-retry-exhausted-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-06T09:20:00.000Z"
    });

    expect(officialFeedback.summary).toMatchObject({
      officialRuns: 1,
      totalTrials: 1,
      signalTrials: 1,
      unresolvedOfficialTrials: 1,
      bridgeRetryPolicyTrials: 1,
      bridgeRetryPolicyRetriesUsed: 2,
      bridgeRetryPolicyExhausted: 1,
      bridgeRetryPolicyIntegrityBlocked: 0,
      bridgeRetryPolicyZeroBudgetBlocked: 0
    });
    expect(officialFeedback.trialSignals[0]).toMatchObject({
      taskId: "task-retry-exhausted",
      category: "insufficient_action",
      severity: "warning",
      reasons: ["unresolved_official_trial", "bridge_retry_exhausted"],
      bridgeRetryPolicy: {
        retriesUsed: 2,
        planCount: 3,
        retryExhausted: true,
        retryIntegrityBlocked: false,
        retryZeroBudgetBlocked: false,
        focusCounts: {
          "proof-format": 1,
          verification: 2
        },
        stoppedReasonCounts: {
          "retry count exhausted": 1
        }
      },
      strategyIds: ["adversarial-verifier", "spec-audit", "test-first", "baseline-repair", "dependency-scout"],
      lesson: expect.stringContaining("adaptive bridge retries exhausted")
    });
    expect(officialFeedback.commands.repairs[0]).toMatchObject({
      taskId: "task-retry-exhausted",
      repairRunId: "tb_repair_task-retry-exhausted",
      repair: expect.arrayContaining([
        "omega",
        "bench",
        "repair",
        "<task-dir-for-task-retry-exhausted>",
        "--safe-integrity",
        "--capture-patch"
      ]),
      harborRepairProof: expect.arrayContaining([
        "omega",
        "bench",
        "harbor-repair-proof",
        ".omega/tbench-retry-exhausted-evidence.json",
        "--task-id",
        "task-retry-exhausted",
        "--check"
      ])
    });
    expect(summarizeTerminalBenchOfficialFailureFeedback(officialFeedback)).toMatchObject({
      bridgeRetryPolicyTrials: 1,
      bridgeRetryPolicyRetriesUsed: 2,
      bridgeRetryPolicyExhausted: 1
    });

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [officialFeedback]
    });
    const retryFinding = feedback.findings.find((finding) => finding.kind === "official_bridge_retry_fail_closed");

    expect(feedback.metrics).toMatchObject({
      officialFailureFeedbacks: 1,
      unresolvedOfficialTrials: 1,
      officialBridgeRetryPolicyTrials: 1,
      officialBridgeRetryPolicyRetriesUsed: 2,
      officialBridgeRetryPolicyExhausted: 1,
      officialBridgeRetryPolicyIntegrityBlocked: 0,
      officialBridgeRetryPolicyZeroBudgetBlocked: 0
    });
    expect(retryFinding).toMatchObject({
      kind: "official_bridge_retry_fail_closed",
      strategyIds: ["adversarial-verifier", "spec-audit", "test-first"],
      metadata: {
        bridgeRetryPolicyTrials: 1,
        bridgeRetryPolicyRetriesUsed: 2,
        bridgeRetryPolicyExhausted: 1,
        bridgeRetryPolicyIntegrityBlocked: 0,
        bridgeRetryPolicyZeroBudgetBlocked: 0
      }
    });
    expect(retryFinding?.evidenceRefs).toEqual(expect.arrayContaining([
      `omega://terminal-bench-official-failure-feedback/${officialFeedback.feedbackId}`,
      `omega://terminal-bench/official-evidence/${evidence.id}/trials/task-retry-exhausted:task-retry-exhausted__attempt-1`
    ]));
    expect(feedback.recommendedStrategyIds.slice(0, 3)).toEqual([
      "adversarial-verifier",
      "spec-audit",
      "test-first"
    ]);
    expect(summarizeTerminalBenchAttemptStrategyFeedback(feedback)).toMatchObject({
      officialBridgeRetryPolicyTrials: 1,
      officialBridgeRetryPolicyRetriesUsed: 2,
      officialBridgeRetryPolicyExhausted: 1
    });
  });

  it("turns last-command retry focus into implementation-repair feedback", () => {
    const evidence = officialLastCommandFailureEvidenceFixture();
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: ".omega/tbench-last-command-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-06T11:20:00.000Z"
    });

    expect(officialFeedback.summary).toMatchObject({
      signalTrials: 1,
      bridgeRetryPolicyTrials: 1,
      bridgeRetryPolicyRetriesUsed: 1,
      bridgeRetryPolicyExhausted: 1,
      bridgeRetryLastCommandFailures: 1
    });
    expect(officialFeedback.trialSignals[0]).toMatchObject({
      taskId: "task-last-command",
      reasons: expect.arrayContaining([
        "bridge_retry_last_command_failure",
        "bridge_retry_exhausted",
        "bridge_verification_missing",
        "unresolved_official_trial"
      ]),
      strategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit", "dependency-scout"],
      bridgeRetryPolicy: {
        retriesUsed: 1,
        focusCounts: {
          "last-command-failure": 1
        }
      },
      lesson: expect.stringContaining("last failed terminal command output")
    });

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [officialFeedback]
    });
    const finding = feedback.findings.find((item) => item.kind === "official_last_command_failure");

    expect(feedback.metrics).toMatchObject({
      officialBridgeRetryLastCommandFailures: 1,
      officialBridgeRetryPolicyExhausted: 1
    });
    expect(feedback.recommendedStrategyIds).toEqual(expect.arrayContaining([
      "baseline-repair",
      "test-first",
      "asset-verifier"
    ]));
    expect(finding).toMatchObject({
      kind: "official_last_command_failure",
      strategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"],
      metadata: {
        bridgeRetryLastCommandFailures: 1
      }
    });
    expect(summarizeTerminalBenchOfficialFailureFeedback(officialFeedback)).toMatchObject({
      bridgeRetryLastCommandFailures: 1
    });
  });

  it("turns dependency interpreter retry focus into dependency-scout feedback", () => {
    const evidence = officialDependencyInterpreterMismatchEvidenceFixture();
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: ".omega/tbench-dependency-interpreter-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-06T12:20:00.000Z"
    });

    expect(officialFeedback.summary).toMatchObject({
      signalTrials: 1,
      bridgeRetryPolicyTrials: 1,
      bridgeRetryPolicyRetriesUsed: 1,
      bridgeRetryPolicyExhausted: 1,
      bridgeRetryDependencyInterpreterMismatches: 1
    });
    expect(officialFeedback.trialSignals[0]).toMatchObject({
      taskId: "task-dependency-interpreter",
      category: "dependency_missing",
      severity: "warning",
      reasons: expect.arrayContaining([
        "bridge_retry_dependency_interpreter_mismatch",
        "bridge_retry_exhausted",
        "bridge_verification_missing",
        "unresolved_official_trial"
      ]),
      strategyIds: ["dependency-scout", "test-first", "baseline-repair", "spec-audit", "adversarial-verifier"],
      bridgeRetryPolicy: {
        retriesUsed: 1,
        focusCounts: {
          "dependency-interpreter-mismatch": 1
        }
      },
      lesson: expect.stringContaining("same interpreter")
    });

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [officialFeedback]
    });
    const finding = feedback.findings.find((item) => item.kind === "official_dependency_interpreter_mismatch");

    expect(feedback.metrics).toMatchObject({
      officialBridgeRetryDependencyInterpreterMismatches: 1,
      officialBridgeRetryPolicyExhausted: 1
    });
    expect(feedback.recommendedStrategyIds.slice(0, 3)).toEqual([
      "dependency-scout",
      "test-first",
      "baseline-repair"
    ]);
    expect(finding).toMatchObject({
      kind: "official_dependency_interpreter_mismatch",
      strategyIds: ["dependency-scout", "test-first", "baseline-repair", "spec-audit"],
      metadata: {
        bridgeRetryDependencyInterpreterMismatches: 1
      }
    });
    expect(summarizeTerminalBenchOfficialFailureFeedback(officialFeedback)).toMatchObject({
      bridgeRetryDependencyInterpreterMismatches: 1
    });
    expect(summarizeTerminalBenchAttemptStrategyFeedback(feedback)).toMatchObject({
      officialBridgeRetryDependencyInterpreterMismatches: 1
    });
  });

  it("turns bridge process failures into controller repair feedback", () => {
    const evidence = officialBridgeProcessFailureEvidenceFixture();
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: ".omega/tbench-bridge-process-failure-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-06T10:30:00.000Z"
    });

    expect(officialFeedback.summary).toMatchObject({
      signalTrials: 1,
      unresolvedOfficialTrials: 1,
      bridgeProcessFailures: 1,
      bridgeVerificationFailed: 1,
      bridgeRetryPolicyTrials: 1,
      bridgeRetryPolicyRetriesUsed: 0
    });
    expect(summarizeTerminalBenchOfficialFailureFeedback(officialFeedback)).toMatchObject({
      bridgeProcessFailures: 1,
      bridgeVerificationFailed: 1
    });
    expect(officialFeedback.trialSignals[0]).toMatchObject({
      taskId: "task-bridge-process",
      category: "controller_error",
      severity: "warning",
      reasons: expect.arrayContaining(["bridge_process_failed", "bridge_verification_failed", "unresolved_official_trial"]),
      suggestedScope: "procedural-review",
      bridgeRetryPolicy: {
        retriesUsed: 0,
        planCount: 1,
        retryExhausted: false,
        retryIntegrityBlocked: false,
        retryZeroBudgetBlocked: false,
        stoppedReasonCounts: {
          "bridge process failed before verification retry": 1
        }
      },
      lesson: expect.stringContaining("bridge process/runtime setup")
    });
    expect(officialFeedback.recommendedStrategyIds.slice(0, 4)).toEqual([
      "dependency-scout",
      "spec-audit",
      "baseline-repair",
      "test-first"
    ]);

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [officialFeedback]
    });
    const processFinding = feedback.findings.find((finding) => finding.kind === "official_bridge_process_failure");
    expect(feedback.metrics).toMatchObject({
      officialBridgeProcessFailures: 1,
      officialBridgeVerificationFailed: 1,
      officialBridgeRetryPolicyTrials: 1
    });
    expect(processFinding).toMatchObject({
      kind: "official_bridge_process_failure",
      strategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
      metadata: {
        bridgeProcessFailures: 1
      }
    });
    expect(processFinding?.evidenceRefs).toEqual(expect.arrayContaining([
      `omega://terminal-bench-official-failure-feedback/${officialFeedback.feedbackId}`,
      `omega://terminal-bench/official-evidence/${evidence.id}/trials/task-bridge-process:task-bridge-process__attempt-1`
    ]));
    expect(feedback.recommendedStrategyIds.slice(0, 4)).toEqual([
      "dependency-scout",
      "spec-audit",
      "baseline-repair",
      "test-first"
    ]);
    expect(summarizeTerminalBenchAttemptStrategyFeedback(feedback)).toMatchObject({
      officialBridgeProcessFailures: 1,
      officialBridgeVerificationFailed: 1
    });
  });

  it("specializes Docker Compose sidecar failures inside controller repair feedback", () => {
    const evidence = officialBridgeContainerSetupFailureEvidenceFixture();
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: ".omega/tbench-bridge-container-setup-evidence.json",
      repairStorePath: ".omega/bench-repairs.json",
      now: "2026-06-06T10:45:00.000Z"
    });

    expect(officialFeedback.summary).toMatchObject({
      signalTrials: 1,
      bridgeProcessFailures: 1,
      bridgeContainerSetupFailures: 1,
      bridgeVerificationFailed: 1
    });
    expect(summarizeTerminalBenchOfficialFailureFeedback(officialFeedback)).toMatchObject({
      bridgeProcessFailures: 1,
      bridgeContainerSetupFailures: 1
    });
    expect(officialFeedback.trialSignals[0]).toMatchObject({
      taskId: "task-bridge-container-setup",
      category: "controller_error",
      severity: "warning",
      reasons: expect.arrayContaining([
        "bridge_process_failed",
        "bridge_container_setup_failure",
        "bridge_verification_failed",
        "unresolved_official_trial"
      ]),
      suggestedScope: "procedural-review",
      lesson: expect.stringContaining("Docker/Compose container and sidecar setup")
    });

    const feedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [officialFeedback]
    });
    const containerFinding = feedback.findings.find((finding) => finding.kind === "official_bridge_container_setup_failure");
    expect(feedback.metrics).toMatchObject({
      officialBridgeProcessFailures: 1,
      officialBridgeContainerSetupFailures: 1,
      officialBridgeVerificationFailed: 1
    });
    expect(containerFinding).toMatchObject({
      kind: "official_bridge_container_setup_failure",
      summary: expect.stringContaining("Docker/Compose container"),
      strategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
      metadata: {
        bridgeContainerSetupFailures: 1
      }
    });
    expect(containerFinding?.evidenceRefs).toEqual(expect.arrayContaining([
      `omega://terminal-bench-official-failure-feedback/${officialFeedback.feedbackId}`,
      `omega://terminal-bench/official-evidence/${evidence.id}/trials/task-bridge-container-setup:task-bridge-container-setup__attempt-1`
    ]));
    expect(feedback.findings.map((finding) => finding.kind)).toEqual(expect.arrayContaining([
      "official_bridge_process_failure",
      "official_bridge_container_setup_failure"
    ]));
    expect(terminalBenchAttemptFeedbackBridgeHint(feedback)).toContain("bridge_container_setup=1");
    expect(summarizeTerminalBenchAttemptStrategyFeedback(feedback)).toMatchObject({
      officialBridgeProcessFailures: 1,
      officialBridgeContainerSetupFailures: 1
    });
  });
});

function repairRecord(
  id: string,
  status: "passed" | "failed" | "error",
  category?: TerminalBenchFailureCategory
): TerminalBenchRepairRunRecord {
  return {
    id,
    taskId: "task-risky",
    status,
    createdAt: "2026-06-03T12:00:00.000Z",
    updatedAt: "2026-06-03T12:00:00.000Z",
    traceIds: [],
    runIds: [],
    iterationsCompleted: 1,
    inheritedSteps: 0,
    steps: 1,
    finalValidationPassed: status === "passed",
    ...(category !== undefined
      ? {
          failureAnalysis: {
            generatedAt: "2026-06-03T12:00:00.000Z",
            primaryCategory: category,
            findings: [],
            learningSignals: []
          }
        }
      : {}),
    result: {
      id,
      taskId: "task-risky",
      status,
      inheritedSteps: 0,
      startedAt: "2026-06-03T12:00:00.000Z",
      endedAt: "2026-06-03T12:00:01.000Z",
      durationMs: 1_000,
      iterationsCompleted: 1,
      steps: []
    }
  };
}

function staleResolvedOfficialFailureFeedback(
  feedback: TerminalBenchOfficialFailureFeedback
): TerminalBenchOfficialFailureFeedback {
  return {
    ...feedback,
    trialSignals: feedback.trialSignals.map((signal) => ({
      ...signal,
      isResolved: true,
      failureMode: "none"
    }))
  };
}

function officialEvidenceFixture(): TerminalBenchOfficialRunEvidence {
  return {
    id: "tb-official-evidence-feedback",
    importedAt: "2026-06-05T12:00:00.000Z",
    runDir: "/runs/tbench",
    resultsPath: "/runs/tbench/results.json",
    metadataPath: "/runs/tbench/run_metadata.json",
    metadata: {
      runId: "omega-feedback-run",
      datasetName: "terminal-bench",
      datasetVersion: "2.0",
      modelName: "futureagi/omega-terminal",
      taskIds: ["task-a", "task-b"],
      excludeTaskIds: []
    },
    summary: {
      totalTrials: 2,
      resolvedTrials: 1,
      unresolvedTrials: 1,
      accuracy: 0.5,
      passAtK: { "1": 0.5 },
      resolvedTaskIds: ["task-a"],
      unresolvedTaskIds: ["task-b"],
      failureModeCounts: { reward_0: 1 },
      integrityViolations: 0,
      bridgeVerificationPassed: 1,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 1,
      bridgeVerificationExecutedCommandMatched: 0,
      bridgeVerificationExecutedCommandMissing: 1,
      bridgeVerificationExecutedCommandFailed: 0,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      benchmarkPrivate: true
    },
    trials: [
      {
        trialName: "task-a__attempt-1",
        taskId: "task-a",
        instructionSha256: "redacted-a",
        instructionChars: 12,
        isResolved: true,
        failureMode: "none",
        parserStatusCounts: {},
        integrityViolations: 0
      },
      {
        trialName: "task-b__attempt-1",
        taskId: "task-b",
        instructionSha256: "redacted-b",
        instructionChars: 12,
        isResolved: false,
        failureMode: "reward_0",
        parserStatusCounts: {},
        integrityViolations: 0,
        bridgeVerification: {
          protocol: "omega-terminal-bench-bridge-verification/v0",
          status: "passed",
          passed: true,
          missingFields: [],
          verificationCommand: "bash run-tests.sh",
          observedOutput: "official verifier failed",
          assetGrounding: "public tests",
          notStubReason: "real task path"
        }
      }
    ],
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      leaderboardCompatible: false,
      runKind: "public-subset",
      bridgeIntegrityViolations: 0,
      antiLeakNotes: []
    }
  };
}

function officialPrivateProbeGapEvidenceFixture(): TerminalBenchOfficialRunEvidence {
  const command = "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_headless_terminal_test.py";
  return {
    id: "tb-official-evidence-private-probe-gap",
    importedAt: "2026-06-05T12:15:00.000Z",
    runDir: "/runs/tbench-private-probe",
    resultsPath: "/runs/tbench-private-probe/results.json",
    metadataPath: "/runs/tbench-private-probe/run_metadata.json",
    metadata: {
      runId: "omega-private-probe-run",
      datasetName: "terminal-bench",
      datasetVersion: "2.0",
      modelName: "futureagi/omega-terminal",
      taskIds: ["headless-terminal"],
      excludeTaskIds: []
    },
    summary: {
      totalTrials: 1,
      resolvedTrials: 0,
      unresolvedTrials: 1,
      accuracy: 0,
      passAtK: { "1": 0 },
      resolvedTaskIds: [],
      unresolvedTaskIds: ["headless-terminal"],
      failureModeCounts: { reward_0: 1 },
      integrityViolations: 0,
      bridgeVerificationPassed: 1,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 0,
      bridgeVerificationExecutedCommandMatched: 1,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 0,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      benchmarkPrivate: true
    },
    trials: [
      {
        trialName: "headless-terminal__attempt-1",
        taskId: "headless-terminal",
        instructionSha256: "redacted-headless-terminal",
        instructionChars: 12,
        isResolved: false,
        failureMode: "reward_0",
        parserStatusCounts: {},
        integrityViolations: 0,
        bridgeVerification: {
          protocol: "omega-terminal-bench-bridge-verification/v0",
          status: "passed",
          passed: true,
          missingFields: [],
          verificationCommand: command,
          observedOutput: "1 passed in 0.22s",
          assetGrounding: "README.md and provided interface were used to derive the private probe.",
          notStubReason: "real shell-backed terminal implementation",
          executedCommand: {
            commandSha256: "c".repeat(64),
            commandPreview: command,
            cwd: "/app",
            exitCode: 0,
            timedOut: false
          }
        }
      }
    ],
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      leaderboardCompatible: false,
      runKind: "public-subset",
      bridgeIntegrityViolations: 0,
      antiLeakNotes: []
    }
  };
}

function officialGeneratedArtifactStubEvidenceFixture(): TerminalBenchOfficialRunEvidence {
  return {
    id: "tb-official-evidence-generated-stub",
    importedAt: "2026-06-05T12:30:00.000Z",
    runDir: "/runs/tbench-generated-stub",
    resultsPath: "/runs/tbench-generated-stub/results.json",
    metadataPath: "/runs/tbench-generated-stub/run_metadata.json",
    metadata: {
      runId: "omega-generated-stub-run",
      datasetName: "terminal-bench",
      datasetVersion: "2.0",
      modelName: "futureagi/omega-terminal",
      taskIds: ["task-generated-stub"],
      excludeTaskIds: []
    },
    summary: {
      totalTrials: 1,
      resolvedTrials: 0,
      unresolvedTrials: 1,
      accuracy: 0,
      passAtK: { "1": 0 },
      resolvedTaskIds: [],
      unresolvedTaskIds: ["task-generated-stub"],
      failureModeCounts: { reward_0: 1 },
      integrityViolations: 0,
      bridgeVerificationPassed: 0,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 1,
      bridgeVerificationExecutedCommandMatched: 1,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 0,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      benchmarkPrivate: true
    },
    trials: [
      {
        trialName: "task-generated-stub__attempt-1",
        taskId: "task-generated-stub",
        instructionSha256: "redacted-generated-stub",
        instructionChars: 12,
        isResolved: false,
        failureMode: "reward_0",
        parserStatusCounts: {},
        integrityViolations: 0,
        bridgeVerification: {
          protocol: "omega-terminal-bench-bridge-verification/v0",
          status: "missing",
          passed: false,
          missingFields: ["generatedArtifactAdmitsStub"],
          verificationCommand: "bash run-tests.sh",
          observedOutput: "exit code 0 from bash run-tests.sh; generated output matched public fixture",
          assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran generated output smoke.",
          notStubReason: "Implementation reads the supplied checkpoint and vocabulary.",
          executedCommand: {
            commandSha256: "b".repeat(64),
            commandPreview: "bash run-tests.sh",
            cwd: ".",
            exitCode: 0,
            timedOut: false
          },
          generatedArtifactStubSignals: [
            {
              path: "/app/gpt2.c",
              contentSha256: "a".repeat(64),
              reason: "generated artifact appears to use fixed-zero or fake model values"
            }
          ]
        }
      }
    ],
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      leaderboardCompatible: false,
      runKind: "public-subset",
      bridgeIntegrityViolations: 0,
      antiLeakNotes: []
    }
  };
}

function officialAssetGroundingGapEvidenceFixture(): TerminalBenchOfficialRunEvidence {
  return {
    id: "tb-official-evidence-asset-grounding-gap",
    importedAt: "2026-06-05T12:35:00.000Z",
    runDir: "/runs/tbench-asset-grounding-gap",
    resultsPath: "/runs/tbench-asset-grounding-gap/results.json",
    metadataPath: "/runs/tbench-asset-grounding-gap/run_metadata.json",
    metadata: {
      runId: "omega-asset-grounding-gap-run",
      datasetName: "terminal-bench",
      datasetVersion: "2.0",
      modelName: "futureagi/omega-terminal",
      taskIds: ["task-asset-grounding-gap"],
      excludeTaskIds: []
    },
    summary: {
      totalTrials: 1,
      resolvedTrials: 0,
      unresolvedTrials: 1,
      accuracy: 0,
      passAtK: { "1": 0 },
      resolvedTaskIds: [],
      unresolvedTaskIds: ["task-asset-grounding-gap"],
      failureModeCounts: { reward_0: 1 },
      integrityViolations: 0,
      bridgeVerificationPassed: 0,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 1,
      bridgeVerificationExecutedCommandMatched: 1,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 0,
      bridgeVerificationAssetGroundingExpectedTrials: 1,
      bridgeVerificationAssetGroundingMatchedTrials: 1,
      bridgeVerificationAssetGroundingMissingTrials: 1,
      bridgeVerificationAssetGroundingExpectedTokens: 2,
      bridgeVerificationAssetGroundingMatchedTokens: 1,
      bridgeVerificationAssetGroundingMissingTokens: 1,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      benchmarkPrivate: true
    },
    trials: [
      {
        trialName: "task-asset-grounding-gap__attempt-1",
        taskId: "task-asset-grounding-gap",
        instructionSha256: "redacted-asset-grounding-gap",
        instructionChars: 12,
        isResolved: false,
        failureMode: "reward_0",
        parserStatusCounts: {},
        integrityViolations: 0,
        bridgeVerification: {
          protocol: "omega-terminal-bench-bridge-verification/v0",
          status: "missing",
          passed: false,
          missingFields: ["assetGroundingDiscoveredAsset"],
          verificationCommand: "bash run-tests.sh",
          observedOutput: "exit code 0 from bash run-tests.sh; generated output matched public fixture",
          assetGrounding: "Inspected vocab.bpe but did not prove checkpoint-backed generation.",
          assetGroundingExpectedTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
          assetGroundingMatchedTokens: ["vocab.bpe"],
          notStubReason: "Implementation uses the supplied vocabulary but still needs checkpoint-backed proof.",
          executedCommand: {
            commandSha256: "d".repeat(64),
            commandPreview: "bash run-tests.sh",
            cwd: ".",
            exitCode: 0,
            timedOut: false
          }
        }
      }
    ],
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      leaderboardCompatible: false,
      runKind: "public-subset",
      bridgeIntegrityViolations: 0,
      antiLeakNotes: []
    }
  };
}

function officialFutureIntentEvidenceFixture(): TerminalBenchOfficialRunEvidence {
  return {
    id: "tb-official-evidence-future-intent",
    importedAt: "2026-06-05T12:45:00.000Z",
    runDir: "/runs/tbench-future-intent",
    resultsPath: "/runs/tbench-future-intent/results.json",
    metadataPath: "/runs/tbench-future-intent/run_metadata.json",
    metadata: {
      runId: "omega-future-intent-run",
      datasetName: "terminal-bench",
      datasetVersion: "2.0",
      modelName: "futureagi/omega-terminal",
      taskIds: ["task-future-intent"],
      excludeTaskIds: []
    },
    summary: {
      totalTrials: 1,
      resolvedTrials: 0,
      unresolvedTrials: 1,
      accuracy: 0,
      passAtK: { "1": 0 },
      resolvedTaskIds: [],
      unresolvedTaskIds: ["task-future-intent"],
      failureModeCounts: { reward_0: 1 },
      integrityViolations: 0,
      bridgeVerificationPassed: 0,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 1,
      bridgeVerificationExecutedCommandMatched: 0,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 0,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      benchmarkPrivate: true
    },
    trials: [
      {
        trialName: "task-future-intent__attempt-1",
        taskId: "task-future-intent",
        instructionSha256: "redacted-future-intent",
        instructionChars: 12,
        isResolved: false,
        failureMode: "reward_0",
        parserStatusCounts: {},
        integrityViolations: 0,
        bridgeVerification: {
          protocol: "omega-terminal-bench-bridge-verification/v0",
          status: "missing",
          passed: false,
          missingFields: [
            "verificationCommand",
            "observedOutput",
            "assetGrounding",
            "notStubReason",
            "futureIntentFinalAnswer"
          ],
          failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: futureIntentFinalAnswer"
        }
      }
    ],
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      leaderboardCompatible: false,
      runKind: "public-subset",
      bridgeIntegrityViolations: 0,
      antiLeakNotes: []
    }
  };
}

function officialRetryExhaustedEvidenceFixture(): TerminalBenchOfficialRunEvidence {
  return {
    id: "tb-official-evidence-retry-exhausted",
    importedAt: "2026-06-06T09:20:00.000Z",
    runDir: "/runs/tbench-retry-exhausted",
    resultsPath: "/runs/tbench-retry-exhausted/results.json",
    metadataPath: "/runs/tbench-retry-exhausted/run_metadata.json",
    metadata: {
      runId: "omega-retry-exhausted-run",
      datasetName: "terminal-bench",
      datasetVersion: "2.0",
      modelName: "futureagi/omega-terminal",
      taskIds: ["task-retry-exhausted"],
      excludeTaskIds: []
    },
    summary: {
      totalTrials: 1,
      resolvedTrials: 0,
      unresolvedTrials: 1,
      accuracy: 0,
      passAtK: { "5": 0 },
      resolvedTaskIds: [],
      unresolvedTaskIds: ["task-retry-exhausted"],
      failureModeCounts: { reward_0: 1 },
      integrityViolations: 0,
      bridgeVerificationPassed: 1,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 0,
      bridgeVerificationExecutedCommandMatched: 1,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 0,
      bridgeVerificationRetryPolicyTrials: 1,
      bridgeVerificationRetryPolicyPlanCount: 3,
      bridgeVerificationRetryPolicyRetriesUsed: 2,
      bridgeVerificationRetryPolicyExhausted: 1,
      bridgeVerificationRetryPolicyIntegrityBlocked: 0,
      bridgeVerificationRetryPolicyZeroBudgetBlocked: 0,
      bridgeVerificationRetryFocusCounts: {
        "proof-format": 1,
        verification: 2
      },
      bridgeVerificationRetryStoppedReasonCounts: {
        "retry count exhausted": 1
      },
      totalInputTokens: 10,
      totalOutputTokens: 5,
      benchmarkPrivate: true
    },
    trials: [
      {
        trialName: "task-retry-exhausted__attempt-1",
        taskId: "task-retry-exhausted",
        instructionSha256: "redacted-retry-exhausted",
        instructionChars: 12,
        isResolved: false,
        failureMode: "reward_0",
        parserStatusCounts: {},
        integrityViolations: 0,
        bridgeVerification: {
          protocol: "omega-terminal-bench-bridge-verification/v0",
          status: "passed",
          passed: true,
          missingFields: [],
          verificationCommand: "bash run-tests.sh",
          observedOutput: "exit code 0 from bash run-tests.sh",
          assetGrounding: "public tests",
          notStubReason: "real task path",
          executedCommand: {
            commandSha256: "c".repeat(64),
            commandPreview: "bash run-tests.sh",
            cwd: ".",
            exitCode: 0,
            timedOut: false
          }
        },
        bridgeVerificationRetryPolicy: {
          maxRetries: 2,
          retryMaxTurns: 12,
          retriesUsed: 2,
          planCount: 3,
          retryAttempted: true,
          retryExhausted: true,
          retryIntegrityBlocked: false,
          retryZeroBudgetBlocked: false,
          focusCounts: {
            "proof-format": 1,
            verification: 2
          },
          stoppedReasonCounts: {
            "retry count exhausted": 1
          },
          plans: [
            {
              protocol: "omega-terminal-bench-bridge-retry-plan/v0",
              shouldRetry: true,
              attemptOrdinal: 0,
              nextAttemptOrdinal: 1,
              maxRetries: 2,
              maxTurns: 12,
              focus: "proof-format"
            },
            {
              protocol: "omega-terminal-bench-bridge-retry-plan/v0",
              shouldRetry: true,
              attemptOrdinal: 1,
              nextAttemptOrdinal: 2,
              maxRetries: 2,
              maxTurns: 12,
              focus: "verification"
            },
            {
              protocol: "omega-terminal-bench-bridge-retry-plan/v0",
              shouldRetry: false,
              attemptOrdinal: 2,
              maxRetries: 2,
              maxTurns: 12,
              focus: "verification",
              stoppedReason: "retry count exhausted"
            }
          ]
        }
      }
    ],
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      leaderboardCompatible: false,
      runKind: "public-subset",
      bridgeIntegrityViolations: 0,
      antiLeakNotes: []
    }
  };
}

function officialLastCommandFailureEvidenceFixture(): TerminalBenchOfficialRunEvidence {
  const base = officialRetryExhaustedEvidenceFixture();
  const trial = base.trials[0]!;
  const retryPolicy = trial.bridgeVerificationRetryPolicy!;
  return {
    ...base,
    id: "tb-official-evidence-last-command-failure",
    runDir: "/runs/tbench-last-command-failure",
    resultsPath: "/runs/tbench-last-command-failure/results.json",
    metadataPath: "/runs/tbench-last-command-failure/run_metadata.json",
    metadata: {
      ...base.metadata,
      runId: "omega-last-command-failure-run",
      taskIds: ["task-last-command"]
    },
    summary: {
      ...base.summary,
      resolvedTrials: 0,
      unresolvedTrials: 1,
      accuracy: 0,
      passAtK: { "5": 0 },
      resolvedTaskIds: [],
      unresolvedTaskIds: ["task-last-command"],
      failureModeCounts: { reward_0: 1 },
      bridgeVerificationPassed: 0,
      bridgeVerificationMissing: 1,
      bridgeVerificationExecutedCommandMatched: 0,
      bridgeVerificationRetryPolicyRetriesUsed: 1,
      bridgeVerificationRetryPolicyPlanCount: 2,
      bridgeVerificationRetryFocusCounts: {
        "last-command-failure": 1
      }
    },
    trials: [
      {
        ...trial,
        trialName: "task-last-command__attempt-1",
        taskId: "task-last-command",
        instructionSha256: "redacted-last-command",
        isResolved: false,
        failureMode: "reward_0",
        bridgeVerification: {
          protocol: "omega-terminal-bench-bridge-verification/v0",
          status: "missing",
          passed: false,
          missingFields: [
            "verificationCommand",
            "observedOutput",
            "assetGrounding",
            "notStubReason"
          ],
          failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block"
        },
        bridgeVerificationRetryPolicy: {
          ...retryPolicy,
          maxRetries: 1,
          retriesUsed: 1,
          planCount: 2,
          focusCounts: {
            "last-command-failure": 1
          },
          plans: [
            {
              protocol: "omega-terminal-bench-bridge-retry-plan/v0",
              shouldRetry: true,
              attemptOrdinal: 0,
              nextAttemptOrdinal: 1,
              maxRetries: 1,
              maxTurns: 12,
              focus: "last-command-failure"
            },
            {
              protocol: "omega-terminal-bench-bridge-retry-plan/v0",
              shouldRetry: false,
              attemptOrdinal: 1,
              maxRetries: 1,
              maxTurns: 12,
              focus: "last-command-failure",
              stoppedReason: "retry count exhausted"
            }
          ]
        }
      }
    ]
  };
}

function officialDependencyInterpreterMismatchEvidenceFixture(): TerminalBenchOfficialRunEvidence {
  const base = officialRetryExhaustedEvidenceFixture();
  const trial = base.trials[0]!;
  const retryPolicy = trial.bridgeVerificationRetryPolicy!;
  return {
    ...base,
    id: "tb-official-evidence-dependency-interpreter",
    runDir: "/runs/tbench-dependency-interpreter",
    resultsPath: "/runs/tbench-dependency-interpreter/results.json",
    metadataPath: "/runs/tbench-dependency-interpreter/run_metadata.json",
    metadata: {
      ...base.metadata,
      runId: "omega-dependency-interpreter-run",
      taskIds: ["task-dependency-interpreter"]
    },
    summary: {
      ...base.summary,
      resolvedTrials: 0,
      unresolvedTrials: 1,
      accuracy: 0,
      passAtK: { "5": 0 },
      resolvedTaskIds: [],
      unresolvedTaskIds: ["task-dependency-interpreter"],
      failureModeCounts: { RuntimeError: 1 },
      bridgeVerificationPassed: 0,
      bridgeVerificationMissing: 1,
      bridgeVerificationExecutedCommandMatched: 0,
      bridgeVerificationRetryPolicyRetriesUsed: 1,
      bridgeVerificationRetryPolicyPlanCount: 2,
      bridgeVerificationRetryFocusCounts: {
        "dependency-interpreter-mismatch": 1
      }
    },
    trials: [
      {
        ...trial,
        trialName: "task-dependency-interpreter__attempt-1",
        taskId: "task-dependency-interpreter",
        instructionSha256: "redacted-dependency-interpreter",
        isResolved: false,
        failureMode: "RuntimeError",
        bridgeVerification: {
          protocol: "omega-terminal-bench-bridge-verification/v0",
          status: "missing",
          passed: false,
          missingFields: [
            "verificationCommand",
            "observedOutput",
            "assetGrounding",
            "notStubReason"
          ],
          failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block"
        },
        bridgeVerificationRetryPolicy: {
          ...retryPolicy,
          maxRetries: 1,
          retriesUsed: 1,
          planCount: 2,
          focusCounts: {
            "dependency-interpreter-mismatch": 1
          },
          plans: [
            {
              protocol: "omega-terminal-bench-bridge-retry-plan/v0",
              shouldRetry: true,
              attemptOrdinal: 0,
              nextAttemptOrdinal: 1,
              maxRetries: 1,
              maxTurns: 12,
              focus: "dependency-interpreter-mismatch"
            },
            {
              protocol: "omega-terminal-bench-bridge-retry-plan/v0",
              shouldRetry: false,
              attemptOrdinal: 1,
              maxRetries: 1,
              maxTurns: 12,
              focus: "dependency-interpreter-mismatch",
              stoppedReason: "retry count exhausted"
            }
          ]
        }
      }
    ]
  };
}

function officialBridgeProcessFailureEvidenceFixture(): TerminalBenchOfficialRunEvidence {
  return {
    id: "tb-official-evidence-bridge-process-failure",
    importedAt: "2026-06-06T10:30:00.000Z",
    runDir: "/runs/tbench-bridge-process-failure",
    resultsPath: "/runs/tbench-bridge-process-failure/results.json",
    metadataPath: "/runs/tbench-bridge-process-failure/run_metadata.json",
    metadata: {
      runId: "omega-bridge-process-failure-run",
      datasetName: "terminal-bench",
      datasetVersion: "2.0",
      modelName: "futureagi/omega-terminal",
      taskIds: ["task-bridge-process"],
      excludeTaskIds: []
    },
    summary: {
      totalTrials: 1,
      resolvedTrials: 0,
      unresolvedTrials: 1,
      accuracy: 0,
      passAtK: { "5": 0 },
      resolvedTaskIds: [],
      unresolvedTaskIds: ["task-bridge-process"],
      failureModeCounts: { bridge_failed: 1 },
      integrityViolations: 0,
      bridgeVerificationPassed: 0,
      bridgeVerificationFailed: 1,
      bridgeVerificationMissing: 0,
      bridgeVerificationExecutedCommandMatched: 0,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 1,
      bridgeVerificationRetryPolicyTrials: 1,
      bridgeVerificationRetryPolicyPlanCount: 1,
      bridgeVerificationRetryPolicyRetriesUsed: 0,
      bridgeVerificationRetryPolicyExhausted: 0,
      bridgeVerificationRetryPolicyIntegrityBlocked: 0,
      bridgeVerificationRetryPolicyZeroBudgetBlocked: 0,
      bridgeVerificationRetryFocusCounts: { verification: 1 },
      bridgeVerificationRetryStoppedReasonCounts: {
        "bridge process failed before verification retry": 1
      },
      totalInputTokens: 10,
      totalOutputTokens: 5,
      benchmarkPrivate: true
    },
    trials: [
      {
        trialName: "task-bridge-process__attempt-1",
        taskId: "task-bridge-process",
        instructionSha256: "redacted-bridge-process",
        instructionChars: 12,
        isResolved: false,
        failureMode: "bridge_failed",
        parserStatusCounts: {},
        integrityViolations: 0,
        bridgeVerification: {
          protocol: "omega-terminal-bench-bridge-verification/v0",
          status: "failed",
          passed: false,
          missingFields: [],
          failureReason: "Omega bridge failed before verification proof: native code-worker exited with 1"
        },
        bridgeVerificationRetryPolicy: {
          maxRetries: 2,
          retryMaxTurns: 12,
          retriesUsed: 0,
          planCount: 1,
          retryAttempted: false,
          retryExhausted: false,
          retryIntegrityBlocked: false,
          retryZeroBudgetBlocked: false,
          focusCounts: { verification: 1 },
          stoppedReasonCounts: {
            "bridge process failed before verification retry": 1
          },
          plans: [
            {
              protocol: "omega-terminal-bench-bridge-retry-plan/v0",
              shouldRetry: false,
              attemptOrdinal: 0,
              maxRetries: 2,
              maxTurns: 12,
              focus: "verification",
              stoppedReason: "bridge process failed before verification retry"
            }
          ]
        }
      }
    ],
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      leaderboardCompatible: false,
      runKind: "public-subset",
      bridgeIntegrityViolations: 0,
      antiLeakNotes: []
    }
  };
}

function officialBridgeContainerSetupFailureEvidenceFixture(): TerminalBenchOfficialRunEvidence {
  const base = officialBridgeProcessFailureEvidenceFixture();
  return {
    ...base,
    id: "tb-official-evidence-bridge-container-setup",
    runDir: "/runs/tbench-bridge-container-setup",
    resultsPath: "/runs/tbench-bridge-container-setup/results.json",
    metadataPath: "/runs/tbench-bridge-container-setup/run_metadata.json",
    metadata: {
      ...base.metadata,
      runId: "omega-bridge-container-setup-run",
      taskIds: ["task-bridge-container-setup"]
    },
    summary: {
      ...base.summary,
      unresolvedTaskIds: ["task-bridge-container-setup"],
      failureModeCounts: { docker_compose_sidecar_missing: 1 }
    },
    trials: base.trials.map((trial) => ({
      ...trial,
      trialName: "task-bridge-container-setup__attempt-1",
      taskId: "task-bridge-container-setup",
      instructionSha256: "redacted-bridge-container-setup",
      failureMode: "docker_compose_sidecar_missing",
      bridgeVerification: {
        ...trial.bridgeVerification!,
        failureReason: "Omega bridge failed before verification proof: Docker Compose sidecar service 'db' was not reachable; docker exec target main container not found"
      }
    }))
  };
}
