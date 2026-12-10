import { describe, expect, it } from "vitest";
import {
  agentReleaseDelegatedWorkArtifactRecordToEvidence,
  createOmegaCodeWorkerPrototypeProof,
  createOmegaDelegatedWorkArtifactRecord,
  createOmegaNoUiPrototypeReadinessFromArtifacts,
  isOmegaNoUiPrototypeReadiness,
  omegaNoUiPrototypeReadinessConsistencyBlockers,
  omegaNoUiPrototypeReadinessExpectedFingerprint,
  type JsonObject,
  omegaNoUiPrototypeReadinessToJson,
  summarizeOmegaNoUiPrototypeReadiness
} from "./index.js";

describe("no-UI prototype readiness", () => {
  it("packages code-worker proof, release evidence, and benchmark dashboard into a ready packet", () => {
    const proof = prototypeProof("prototype-proof");
    const proofRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "prototype-proof-record",
      artifact: proof,
      source: "test"
    });
    const releaseEvidence = agentReleaseDelegatedWorkArtifactRecordToEvidence(proofRecord);
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness",
      generatedAt: "2026-06-04T12:05:00.000Z",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("terminal-bench-dashboard"),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("terminal-bench-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("terminal-bench-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("terminal-bench-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("terminal-bench-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("terminal-bench-dashboard"),
      benchmarkScoreLoopRepairChainReceipt: readyScoreLoopRepairChainReceipt("terminal-bench-dashboard"),
      benchmarkScoreLoopRepairCycleRunReceipt: readyScoreLoopRepairCycleRunReceipt("terminal-bench-dashboard"),
      benchmarkScoreLoopRepairCycleCompareReceipt: readyScoreLoopRepairCycleCompareReceipt("terminal-bench-dashboard"),
      benchmarkScoreLoopCycleRunReceipt: readyScoreLoopCycleRunReceipt("terminal-bench-dashboard"),
      requireBenchmarkReady: true
    });

    expect(isOmegaNoUiPrototypeReadiness(readiness)).toBe(true);
    expect(readiness).toMatchObject({
      protocol: "omega-no-ui-prototype-readiness/v0",
      readinessId: "prototype-readiness",
      status: "ready",
      ready: true,
      blockers: []
    });
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "code_worker_proof", status: "passed", required: true }),
      expect.objectContaining({ id: "proof_release_evidence", status: "passed", required: true }),
      expect.objectContaining({
        id: "benchmark_readiness",
        status: "passed",
        required: true,
        summary: expect.stringContaining("bridge verification 10 passed, 0 failed, 0 missing"),
        metadata: expect.objectContaining({
          bridgeVerificationPassed: 10,
          bridgeVerificationFailed: 0,
          bridgeVerificationMissing: 0,
          bridgeVerificationExecutedCommandMatched: 10,
          bridgeVerificationExecutedCommandMissing: 0,
          bridgeVerificationExecutedCommandFailed: 0,
          bridgeVerificationRetryPolicyTrials: 0,
          bridgeVerificationRetryPolicyPlanCount: 0,
          bridgeVerificationRetryPolicyRetriesUsed: 0,
          bridgeVerificationRetryPolicyExhausted: 0,
          bridgeVerificationRetryPolicyIntegrityBlocked: 0,
          bridgeVerificationRetryPolicyZeroBudgetBlocked: 0,
          bridgeVerificationAssetGroundingExpectedTrials: 10,
          bridgeVerificationAssetGroundingMatchedTrials: 10,
          bridgeVerificationAssetGroundingMissingTrials: 0,
          bridgeVerificationAssetGroundingExpectedTokens: 10,
          bridgeVerificationAssetGroundingMatchedTokens: 10,
          bridgeVerificationAssetGroundingMissingTokens: 0,
          bridgeProgressTrials: 10,
          bridgeProgressProcessRetries: 2,
          bridgeProgressAttemptTimeouts: 1,
          bridgeProgressBridgeRetries: 1,
          bridgeProgressDone: 10,
          bridgeProgressFailed: 0,
          scoringStatus: "ready",
          scoringTargetPresetId: "leaderboard-top5",
          scoringLeaderboardTargetReady: true,
          scoringMetric: "pass@5",
          scoringBestScore: 1,
          scoringRequiredScore: 0.8,
          scoringGapToRequired: 0
        })
      }),
      expect.objectContaining({
        id: "benchmark_top5_priority_plan",
        status: "passed",
        required: true,
        summary: expect.stringContaining("Terminal-Bench top-5 priority plan selects repair-lane-throughput"),
        metadata: expect.objectContaining({
          planId: "terminal-bench-dashboard-top5-priority-plan",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          targetPresetId: "leaderboard-top5",
          targetMetric: "pass@5",
          metricAvailable: true,
          firstMilestoneId: "terminal-bench-top5-no-ui",
          uiDeferred: true,
          priorityCount: 1,
          selectedModule: "repair-lane-throughput",
          selectedRecommendedCommandCount: 1,
          nextCommand: "omega bench score-loop-next /workspace/omega/.omega/terminal-bench-dashboard.score-loop.json --check --json",
          benchmarkPrivate: true,
          instructionsRedacted: true,
          rawTrialInstructionImported: false,
          promotionAllowed: false
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_ladder_run_chain_receipt",
        status: "passed",
        required: true,
        metadata: expect.objectContaining({
          receiptId: "terminal-bench-dashboard-ladder-run-chain-receipt",
          ladderPlanId: "terminal-bench-dashboard-score-ladder",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          ladderAction: "run-ladder-rung",
          selectedRungId: "public-5",
          executionMode: "dry-run",
          executed: false,
          chainStatus: "ready",
          stepCount: 7,
          stepReady: 7,
          attemptFeedbackStepIndex: 0,
          officialPlanStepIndex: 1,
          attemptFeedbackBeforeOfficialPlan: true,
          rawOutputStored: false
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_ladder_cycle_run_receipt",
        status: "passed",
        required: true,
        metadata: expect.objectContaining({
          receiptId: "terminal-bench-dashboard-ladder-cycle-run-receipt",
          ladderPlanId: "terminal-bench-dashboard-score-ladder",
          ladderAction: "run-ladder-rung",
          selectedRungId: "public-5",
          executionMode: "dry-run",
          cycleStatus: "ready",
          checkPassed: true,
          chainReceiptId: "terminal-bench-dashboard-ladder-run-chain-receipt",
          chainStatus: "ready",
          chainStepCount: 7,
          reentryAvailable: true,
          nextScoreLoopOut: "/workspace/omega/.omega/terminal-bench-dashboard.score-loop.json",
          nextLadderOut: "/workspace/omega/.omega/terminal-bench-dashboard.next-score-ladder.json",
          rawOutputStored: false
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_run_next_receipt",
        status: "passed",
        required: true,
        metadata: expect.objectContaining({
          receiptId: "terminal-bench-dashboard-run-next-receipt",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          decisionAction: "repair",
          executionMode: "dry-run",
          executed: false,
          executionStatus: "ready",
          strategySource: "score-loop-task-focus",
          recommendedStrategyIds: ["spec-audit", "test-first", "adversarial-verifier"],
          strategyEnv: "spec-audit,test-first,adversarial-verifier",
          strategyRationaleSummary: "score-loop-task-focus selected spec-audit, test-first, adversarial-verifier from 1 finding(s): official_bridge_verification_gap.",
          strategyFindingCount: 1,
          strategyFindingKinds: ["official_bridge_verification_gap"],
          strategyCauseCounts: {
            official_bridge_verification_gap: 1
          },
          strategyRationales: [
            expect.objectContaining({
              strategyId: "spec-audit",
              findingKinds: ["official_bridge_verification_gap"]
            })
          ],
          strategyEvidenceRefs: ["omega://terminal-bench/official-evidence/terminal-bench-dashboard/tasks/task-a"],
          strategySourceRefs: {
            officialEvidenceIds: ["terminal-bench-dashboard-evidence"],
            officialRunIds: ["terminal-bench-dashboard-run"]
          },
          rawOutputStored: false
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_run_chain_receipt",
        status: "passed",
        required: true,
        metadata: expect.objectContaining({
          receiptId: "terminal-bench-dashboard-run-chain-receipt",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          decisionAction: "repair",
          executionMode: "dry-run",
          executed: false,
          chainStatus: "ready",
          stepCount: 1,
          stepReady: 1,
          rawOutputStored: false
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_repair_chain_receipt",
        status: "passed",
        required: true,
        metadata: expect.objectContaining({
          receiptId: "terminal-bench-dashboard-repair-chain-receipt",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          decisionAction: "repair",
          requiredAction: "repair",
          executionMode: "dry-run",
          executed: false,
          chainStatus: "ready",
          stepCount: 3,
          repairStepCount: 3,
          stepReady: 3,
          stepIds: [
            "repair-dispatch-plan",
            "repair-worker-pool",
            "repair-worker-pool-eval"
          ],
          command: "bench score-loop-repair-chain",
          includeLearnedPolicy: false,
          rawOutputStored: false
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_repair_cycle_run_receipt",
        status: "passed",
        required: true,
        metadata: expect.objectContaining({
          receiptId: "terminal-bench-dashboard-repair-cycle-run-receipt",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          decisionAction: "repair",
          requiredAction: "repair",
          requiredActionPassed: true,
          executionMode: "dry-run",
          cycleStatus: "ready",
          checkPassed: true,
          repairChainReceiptId: "terminal-bench-dashboard-repair-chain-receipt",
          repairChainStatus: "ready",
          repairChainValid: true,
          repairChainStepCount: 3,
          reentryAvailable: true,
          nextScoreLoopOut: "/workspace/omega/.omega/terminal-bench-dashboard.feedback-score-loop.json",
          officialEvidencePath: "/workspace/omega/.omega/terminal-bench-dashboard.feedback-official-evidence.json",
          chainStatus: "ready",
          chainExecuted: false,
          stepCount: 8,
          stepReady: 8,
          rawOutputStored: false
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_repair_cycle_compare_receipt",
        status: "passed",
        required: true,
        metadata: expect.objectContaining({
          receiptId: "terminal-bench-dashboard-repair-cycle-compare-receipt",
          repairCycleRunReceiptId: "terminal-bench-dashboard-repair-cycle-run-receipt",
          repairCycleRunStatus: "ready",
          previousScoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          nextScoreLoopPlanId: "terminal-bench-dashboard-feedback-score-loop",
          comparisonStatus: "improved",
          metric: "pass@5",
          previousScore: 0.5,
          nextScore: 0.75,
          scoreDelta: 0.25,
          bestScoreDelta: 0.25,
          nextDecisionAction: "broaden-public-subset",
          nextReadyForBroaderRun: true,
          nextReadyForSubmissionDryRun: false,
          rawOutputStored: false
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_cycle_run_receipt",
        status: "passed",
        required: true,
        metadata: expect.objectContaining({
          receiptId: "terminal-bench-dashboard-cycle-run-receipt",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          cycleId: "terminal-bench-dashboard-score-loop-cycle",
          decisionAction: "repair",
          executionMode: "dry-run",
          cycleStatus: "ready",
          checkPassed: true,
          chainReceiptId: "terminal-bench-dashboard-run-chain-receipt",
          chainStatus: "ready",
          chainStepCount: 1,
          reentryAvailable: false,
          rawOutputStored: false
        })
      }),
      expect.objectContaining({ id: "realtime_speech_bootstrap", status: "not_required", required: false }),
      expect.objectContaining({ id: "agent_orchestration_receipt", status: "not_required", required: false }),
      expect.objectContaining({ id: "no_ui_contract", status: "passed", required: true })
    ]));
    expect(readiness.evidenceRefs).toEqual(expect.arrayContaining([
      "omega://agent-mailbox-sessions/omega-code-worker-continuity",
      "omega://delegated-work-artifact-records/prototype-proof-record",
      `omega://release-evidence/${releaseEvidence.id}`,
      "omega://terminal-bench/dashboards/terminal-bench-dashboard",
      "omega://terminal-bench/top5-priority/terminal-bench-dashboard-top5-priority-plan",
      "omega://terminal-bench/score-ladder-run-chain/terminal-bench-dashboard-ladder-run-chain-receipt",
      "omega://terminal-bench/score-ladder-cycle-run/terminal-bench-dashboard-ladder-cycle-run-receipt",
      "omega://terminal-bench/score-ladder/terminal-bench-dashboard-score-ladder",
      "omega://terminal-bench/score-loop-run-next/terminal-bench-dashboard-run-next-receipt",
      "omega://terminal-bench/score-loop-run-chain/terminal-bench-dashboard-run-chain-receipt",
      "omega://terminal-bench/score-loop-repair-chain/terminal-bench-dashboard-repair-chain-receipt",
      "omega://terminal-bench/score-loop-repair-cycle-run/terminal-bench-dashboard-repair-cycle-run-receipt",
      "omega://terminal-bench/score-loop-repair-cycle-compare/terminal-bench-dashboard-repair-cycle-compare-receipt",
      "omega://terminal-bench/score-loop/terminal-bench-dashboard-feedback-score-loop",
      "omega://terminal-bench/score-loop-cycle-run/terminal-bench-dashboard-cycle-run-receipt",
      "omega://terminal-bench/score-loop-cycle/terminal-bench-dashboard-score-loop-cycle",
      "omega://terminal-bench/score-loop/terminal-bench-dashboard-score-loop"
    ]));
    expect(summarizeOmegaNoUiPrototypeReadiness(readiness)).toMatchObject({
      readinessId: "prototype-readiness",
      status: "ready",
      ready: true,
      passedGates: 13,
      blockers: 0,
      benchmark: {
        gateStatus: "passed",
        required: true,
        bridgeVerification: {
          passed: 10,
          failed: 0,
          missing: 0,
          total: 10,
          complete: true,
          retryPolicy: {
            trials: 0,
            planCount: 0,
            retriesUsed: 0,
            exhausted: 0,
            integrityBlocked: 0,
            zeroBudgetBlocked: 0,
            failClosed: 0
          },
          executedCommand: {
            matched: 10,
            missing: 0,
            failed: 0,
            total: 10,
            complete: true
          },
          assetGrounding: {
            expectedTrials: 10,
            matchedTrials: 10,
            missingTrials: 0,
            expectedTokens: 10,
            matchedTokens: 10,
            missingTokens: 0,
            complete: true
          }
        },
        bridgeProgress: {
          trials: 10,
          processRetries: 2,
          attemptTimeouts: 1,
          bridgeRetries: 1,
          done: 10,
          failed: 0
        },
        scoring: {
          status: "ready",
          targetPresetId: "leaderboard-top5",
          metric: "pass@5",
          bestScore: 1,
          requiredScore: 0.8,
          gapToRequired: 0,
          gateAttached: true,
          gatePassed: true,
          bridgeVerificationComplete: true,
          bridgeExecutedCommandComplete: true,
          leaderboardTargetReady: true,
          blockers: [],
          nextAction: "Attach this dashboard, official evidence, and benchmark gate to release proof."
        },
        top5PriorityPlan: {
          gateStatus: "passed",
          required: true,
          planId: "terminal-bench-dashboard-top5-priority-plan",
          targetPresetId: "leaderboard-top5",
          selectedModule: "repair-lane-throughput",
          uiDeferred: true,
          selectedRecommendedCommandCount: 1
        },
        scoreLadderRunChain: {
          gateStatus: "passed",
          required: true,
          receiptId: "terminal-bench-dashboard-ladder-run-chain-receipt",
          ladderPlanId: "terminal-bench-dashboard-score-ladder",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          scoreLoopDecisionAction: "repair",
          ladderAction: "run-ladder-rung",
          ladderStatus: "ready",
          selectedRungId: "public-5",
          requiredActionPassed: true,
          executionMode: "dry-run",
          executed: false,
          chainStatus: "ready",
          stepCount: 7,
          stepReady: 7,
          stepIds: [
            "attempt-feedback",
            "official-plan",
            "official-preflight",
            "official-run",
            "official-gate",
            "dashboard",
            "score-loop"
          ],
          feedbackHandoffPresent: true,
          attemptFeedbackStepIndex: 0,
          officialPlanStepIndex: 1,
          attemptFeedbackBeforeOfficialPlan: true,
          attemptFeedbackCommandMatched: true,
          handoffOfficialPlanConsumesAttemptFeedback: true,
          handoffAttemptFeedbackOutputPath: "/workspace/omega/.omega/terminal-bench-dashboard.attempt-feedback.json",
          handoffOfficialPlanAttemptFeedbackPath: "/workspace/omega/.omega/terminal-bench-dashboard.attempt-feedback.json",
          handoffAttemptFeedbackPathsMatch: true,
          rawOutputStored: false,
          complete: true
        },
        scoreLadderCycleRun: {
          gateStatus: "passed",
          required: true,
          receiptId: "terminal-bench-dashboard-ladder-cycle-run-receipt",
          ladderPlanId: "terminal-bench-dashboard-score-ladder",
          ladderAction: "run-ladder-rung",
          cycleStatus: "ready",
          chainReceiptId: "terminal-bench-dashboard-ladder-run-chain-receipt",
          reentryAvailable: true,
          feedbackHandoffPresent: true,
          handoffBeforeOfficialPlan: true,
          handoffOfficialPlanConsumesAttemptFeedback: true,
          handoffAttemptFeedbackPathsMatch: true,
          nextLadderOut: "/workspace/omega/.omega/terminal-bench-dashboard.next-score-ladder.json",
          complete: true
        },
        scoreLoopRunNext: {
          gateStatus: "passed",
          required: true,
          receiptId: "terminal-bench-dashboard-run-next-receipt",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          decisionAction: "repair",
          strategySource: "score-loop-task-focus",
          recommendedStrategyIds: ["spec-audit", "test-first", "adversarial-verifier"],
          strategyEnv: "spec-audit,test-first,adversarial-verifier",
          strategyRationaleSummary: "score-loop-task-focus selected spec-audit, test-first, adversarial-verifier from 1 finding(s): official_bridge_verification_gap.",
          strategyFindingCount: 1,
          strategyFindingKinds: ["official_bridge_verification_gap"],
          strategyCauseCounts: {
            official_bridge_verification_gap: 1
          },
          strategyRationales: [
            expect.objectContaining({
              strategyId: "spec-audit",
              findingKinds: ["official_bridge_verification_gap"]
            })
          ],
          strategyEvidenceRefs: ["omega://terminal-bench/official-evidence/terminal-bench-dashboard/tasks/task-a"],
          strategySourceRefs: {
            officialEvidenceIds: ["terminal-bench-dashboard-evidence"],
            officialRunIds: ["terminal-bench-dashboard-run"]
          },
          commandAvailable: true,
          requiredActionPassed: true,
          executionMode: "dry-run",
          executed: false,
          executionStatus: "ready",
          rawOutputStored: false,
          argvCount: 5,
          complete: true
        },
        scoreLoopRunChain: {
          gateStatus: "passed",
          required: true,
          receiptId: "terminal-bench-dashboard-run-chain-receipt",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          decisionAction: "repair",
          executionMode: "dry-run",
          executed: false,
          chainStatus: "ready",
          stepCount: 1,
          stepReady: 1,
          stepIds: ["score-loop-dispatch"],
          rawOutputStored: false,
          complete: true
        },
        scoreLoopRepairChain: {
          gateStatus: "passed",
          required: true,
          receiptId: "terminal-bench-dashboard-repair-chain-receipt",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          decisionAction: "repair",
          executionMode: "dry-run",
          executed: false,
          chainStatus: "ready",
          stepCount: 3,
          stepReady: 3,
          stepIds: [
            "repair-dispatch-plan",
            "repair-worker-pool",
            "repair-worker-pool-eval"
          ],
          command: "bench score-loop-repair-chain",
          includeLearnedPolicy: false,
          repairStepCount: 3,
          missingRepairStepIds: [],
          rawOutputStored: false,
          complete: true
        },
        scoreLoopRepairCycleRun: {
          gateStatus: "passed",
          required: true,
          receiptId: "terminal-bench-dashboard-repair-cycle-run-receipt",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          decisionAction: "repair",
          requiredAction: "repair",
          requiredActionPassed: true,
          executionMode: "dry-run",
          cycleStatus: "ready",
          checkPassed: true,
          repairChainReceiptId: "terminal-bench-dashboard-repair-chain-receipt",
          repairChainStatus: "ready",
          repairChainValid: true,
          repairChainStepCount: 3,
          reentryAvailable: true,
          reentryExecuted: false,
          nextScoreLoopOut: "/workspace/omega/.omega/terminal-bench-dashboard.feedback-score-loop.json",
          officialEvidencePath: "/workspace/omega/.omega/terminal-bench-dashboard.feedback-official-evidence.json",
          officialFailureFeedbackPath: "/workspace/omega/.omega/terminal-bench-dashboard.feedback-official-failure-feedback.json",
          chainStatus: "ready",
          chainExecuted: false,
          stepCount: 8,
          stepReady: 8,
          stepIds: [
            "post-repair-attempt-feedback",
            "post-repair-official-plan",
            "post-repair-official-preflight",
            "post-repair-official-run",
            "post-repair-official-import",
            "post-repair-official-gate",
            "post-repair-dashboard",
            "post-repair-score-loop"
          ],
          rawOutputStored: false,
          complete: true
        },
        scoreLoopRepairCycleCompare: {
          gateStatus: "passed",
          required: true,
          receiptId: "terminal-bench-dashboard-repair-cycle-compare-receipt",
          comparisonStatus: "improved",
          metric: "pass@5",
          requiredScore: 0.7,
          previousScoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          nextScoreLoopPlanId: "terminal-bench-dashboard-feedback-score-loop",
          repairCycleRunReceiptId: "terminal-bench-dashboard-repair-cycle-run-receipt",
          repairCycleRunStatus: "ready",
          previousScore: 0.5,
          nextScore: 0.75,
          scoreDelta: 0.25,
          previousBestScore: 0.5,
          nextBestScore: 0.75,
          bestScoreDelta: 0.25,
          targetMetBefore: false,
          targetMetAfter: true,
          blockerDelta: -1,
          unresolvedDelta: -1,
          proofGapDelta: -2,
          unfinishedDelta: -1,
          integrityDelta: 0,
          nextDecisionAction: "broaden-public-subset",
          nextReadyForBroaderRun: true,
          nextReadyForSubmissionDryRun: false,
          rawOutputStored: false,
          complete: true
        },
        scoreLoopCycleRun: {
          gateStatus: "passed",
          required: true,
          receiptId: "terminal-bench-dashboard-cycle-run-receipt",
          scoreLoopPlanId: "terminal-bench-dashboard-score-loop",
          cycleId: "terminal-bench-dashboard-score-loop-cycle",
          decisionAction: "repair",
          executionMode: "dry-run",
          cycleStatus: "ready",
          checkPassed: true,
          chainReceiptId: "terminal-bench-dashboard-run-chain-receipt",
          chainStatus: "ready",
          chainExecuted: false,
          chainStepCount: 1,
          reentryAvailable: false,
          reentryExecuted: false,
          rawOutputStored: false,
          blockers: [
            "selected score-loop action is repair; run dispatch, worker-pool, worker-pool eval, and official rerun evidence before score-loop re-entry"
          ],
          complete: true
        }
      }
    });
    expect(omegaNoUiPrototypeReadinessToJson(readiness)).toMatchObject({
      protocol: "omega-no-ui-prototype-readiness/v0",
      status: "ready",
      ready: true
    });
    expect(omegaNoUiPrototypeReadinessExpectedFingerprint(readiness)).toBe(readiness.fingerprint);
  });

  it("enriches artifact producer plans with gate status and rejects forged plan state", () => {
    const proof = prototypeProof("artifact-plan-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-artifact-plan",
      generatedAt: "2026-06-04T12:06:00.000Z",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "artifact-plan-proof-record") } as unknown as JsonObject,
      requireBenchmarkReady: true,
      next: {
        artifactProducerPlan: {
          protocol: "omega-no-ui-artifact-producer-plan/v0",
          sequence: [
            {
              id: "benchmark-dashboard",
              gateId: "benchmark_readiness",
              commandKey: "benchmarkDashboardCommand",
              command: "omega bench dashboard --out .omega/bench-dashboard.json",
              required: true,
              summary: "Write the benchmark readiness dashboard."
            },
            {
              id: "release-import",
              gateId: "no_ui_contract",
              commandKey: "prototypeReleaseGateCommand",
              command: "omega release create --prototype-readiness .omega/no-ui-prototype-readiness.json",
              required: false,
              summary: "Import the prototype readiness packet."
            }
          ],
          required: [],
          optional: []
        }
      }
    });

    const plan = readiness.next.artifactProducerPlan as JsonObject;
    expect(plan).toMatchObject({
      protocol: "omega-no-ui-artifact-producer-plan/v0",
      status: "blocked",
      ready: false,
      requiredCount: 1,
      optionalCount: 1,
      requiredOpenCount: 1,
      requiredAttentionCount: 0,
      requiredSatisfiedCount: 0,
      requiredOpenCommandKeys: ["benchmarkDashboardCommand"],
      required: [
        expect.objectContaining({
          gateId: "benchmark_readiness",
          gateStatus: "missing",
          gateRequired: true,
          blocked: true,
          action: "run_required_command"
        })
      ],
      optional: [
        expect.objectContaining({
          gateId: "no_ui_contract",
          gateStatus: "passed",
          blocked: false,
          satisfied: true,
          action: "satisfied"
        })
      ]
    });
    expect(omegaNoUiPrototypeReadinessExpectedFingerprint(readiness)).toBe(readiness.fingerprint);

    const forgedPlan = {
      ...plan,
      status: "ready",
      ready: true,
      requiredOpenCount: 0,
      requiredOpenCommandKeys: []
    } as JsonObject;
    const forged = {
      ...readiness,
      next: {
        ...readiness.next,
        artifactProducerPlan: forgedPlan
      }
    } as typeof readiness;
    const fingerprintValid = {
      ...forged,
      fingerprint: omegaNoUiPrototypeReadinessExpectedFingerprint(forged)
    } as typeof readiness;

    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(fingerprintValid)).toEqual(expect.arrayContaining([
      "artifact_producer_plan: next.artifactProducerPlan does not match declared readiness gate state."
    ]));
  });

  it("passes required realtime speech when a redacted serve speech bootstrap config is attached", () => {
    const proof = prototypeProof("realtime-speech-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-realtime-speech",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "realtime-speech-proof-record") } as unknown as JsonObject,
      serveSpeechProvider: {
        protocol: "omega-serve-speech-provider/v0",
        providerId: "omega-speech",
        kind: "audio-compatible",
        credentialRef: "OMEGA_SPEECH_API_KEY",
        credentialAvailable: true,
        bufferedStreaming: true
      },
      requireRealtimeSpeech: true
    });

    expect(readiness.status).toBe("ready");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "realtime_speech_bootstrap",
        status: "passed",
        required: true,
        evidenceRefs: ["omega://serve/speech-providers/omega-speech"],
        metadata: expect.objectContaining({
          providerId: "omega-speech",
          credentialRef: "OMEGA_SPEECH_API_KEY",
          credentialAvailable: true,
          bufferedStreaming: true
        })
      })
    ]));
    expect(readiness.evidenceRefs).toContain("omega://serve/speech-providers/omega-speech");
    expect(JSON.stringify(readiness)).not.toContain("secret");
  });

  it("passes required speech provider conformance when a ready report is attached", () => {
    const proof = prototypeProof("speech-conformance-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-speech-conformance",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "speech-conformance-proof-record") } as unknown as JsonObject,
      serveSpeechProvider: {
        protocol: "omega-serve-speech-provider/v0",
        providerId: "omega-speech",
        kind: "audio-compatible",
        credentialRef: "OMEGA_SPEECH_API_KEY",
        credentialAvailable: true,
        bufferedStreaming: true
      },
      serveSpeechProviderConformance: readySpeechProviderConformance("omega-speech"),
      requireRealtimeSpeech: true,
      requireSpeechProviderConformanceReady: true
    });

    expect(readiness.status).toBe("ready");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "speech_provider_conformance",
        status: "passed",
        required: true,
        evidenceRefs: ["omega://serve/speech-providers/omega-speech/conformance"],
        metadata: expect.objectContaining({
          providerId: "omega-speech",
          status: "passed",
          ready: true,
          failedGates: 0,
          warningGates: 0,
          liveSmokeEnabled: false
        })
      })
    ]));
    expect(readiness.evidenceRefs).toContain("omega://serve/speech-providers/omega-speech/conformance");
    expect(summarizeOmegaNoUiPrototypeReadiness(readiness)).toMatchObject({
      speech: {
        conformance: {
          gateStatus: "passed",
          required: true,
          providerId: "omega-speech",
          status: "passed",
          ready: true
        }
      }
    });
  });

  it("blocks when speech provider conformance is required but missing", () => {
    const proof = prototypeProof("missing-speech-conformance-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-missing-speech-conformance",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "missing-speech-conformance-proof-record") } as unknown as JsonObject,
      requireSpeechProviderConformanceReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "speech_provider_conformance",
        status: "missing",
        required: true
      })
    ]));
    expect(readiness.blockers).toEqual([
      "speech_provider_conformance: Missing redacted omega-serve-speech-provider-conformance/v0 report."
    ]);
  });

  it("blocks when required speech provider conformance report is failed", () => {
    const proof = prototypeProof("failed-speech-conformance-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-failed-speech-conformance",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "failed-speech-conformance-proof-record") } as unknown as JsonObject,
      serveSpeechProviderConformance: {
        ...readySpeechProviderConformance("omega-speech"),
        status: "failed",
        ready: false,
        gates: [
          ...readySpeechProviderConformance("omega-speech").gates,
          {
            id: "streaming_synthesis",
            label: "Streaming Synthesis",
            status: "failed",
            summary: "Speech provider does not expose streaming synthesis."
          }
        ]
      } as unknown as JsonObject,
      requireSpeechProviderConformanceReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "speech_provider_conformance",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          failedGateIds: expect.arrayContaining(["streaming_synthesis"]),
          ready: false,
          status: "failed"
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("speech_provider_conformance: Speech provider conformance report is present but not release-ready")
    ]));
  });

  it("blocks when realtime speech is required but no serve speech config exists", () => {
    const proof = prototypeProof("missing-realtime-speech-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-missing-realtime-speech",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "missing-realtime-speech-proof-record") } as unknown as JsonObject,
      requireRealtimeSpeech: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.ready).toBe(false);
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "realtime_speech_bootstrap",
        status: "missing",
        required: true
      })
    ]));
    expect(readiness.blockers).toEqual([
      "realtime_speech_bootstrap: Missing redacted omega-serve-speech-provider/v0 bootstrap config."
    ]);
  });

  it("passes required agent orchestration when a ready team receipt is attached", () => {
    const proof = prototypeProof("agent-orchestration-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-agent-orchestration",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "agent-orchestration-proof-record") } as unknown as JsonObject,
      agentOrchestrationReceipt: readyAgentOrchestrationReceipt("prototype-team-receipt"),
      requireAgentOrchestrationReady: true
    });

    expect(readiness.status).toBe("ready");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "agent_orchestration_receipt",
        status: "passed",
        required: true,
        summary: "Agent orchestration receipt is ready with 2 completed, 2 reviewed, 2 merged, and 2 consolidated work items.",
        evidenceRefs: expect.arrayContaining([
          "omega://agent-orchestration-receipts/prototype-team-receipt",
          "omega://runtime-sessions/prototype-team-session"
        ]),
        metadata: expect.objectContaining({
          receiptId: "prototype-team-receipt",
          planId: "prototype-team-plan",
          status: "ready",
          workItems: 2,
          completedWorkItems: 2,
          reviewedWorkItems: 2,
          mergedWorkItems: 2,
          consolidatedWorkItems: 2,
          blockers: 0,
          warnings: 0
        })
      })
    ]));
    expect(summarizeOmegaNoUiPrototypeReadiness(readiness)).toMatchObject({
      status: "ready",
      ready: true,
      agentOrchestration: {
        gateStatus: "passed",
        required: true,
        receipt: {
          receiptId: "prototype-team-receipt",
          planId: "prototype-team-plan",
          status: "ready",
          workItems: 2,
          completedWorkItems: 2,
          reviewedWorkItems: 2,
          mergedWorkItems: 2,
          consolidatedWorkItems: 2,
          blockers: 0,
          warnings: 0,
          complete: true
        }
      }
    });
    expect(readiness.evidenceRefs).toEqual(expect.arrayContaining([
      "omega://agent-orchestration-receipts/prototype-team-receipt",
      "omega://runtime-sessions/prototype-team-session"
    ]));
  });

  it("blocks when agent orchestration readiness is required but no receipt exists", () => {
    const proof = prototypeProof("missing-agent-orchestration-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-missing-agent-orchestration",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "missing-agent-orchestration-proof-record") } as unknown as JsonObject,
      requireAgentOrchestrationReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.ready).toBe(false);
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "agent_orchestration_receipt",
        status: "missing",
        required: true
      })
    ]));
    expect(readiness.blockers).toEqual([
      "agent_orchestration_receipt: Missing omega-agent-orchestration-receipt/v0 team closure receipt."
    ]);
  });

  it("blocks agent orchestration receipts that are not fully reviewed, merged, and consolidated", () => {
    const proof = prototypeProof("blocked-agent-orchestration-proof");
    const receipt = {
      ...readyAgentOrchestrationReceipt("blocked-team-receipt"),
      status: "blocked",
      issues: [
        {
          code: "review_missing",
          severity: "blocker",
          message: "Work item needs review evidence before integration.",
          workItemId: "worker-implementation"
        }
      ],
      metrics: {
        ...(readyAgentOrchestrationReceipt("blocked-team-receipt").metrics as JsonObject),
        reviewedWorkItems: 1,
        consolidatedWorkItems: 1
      }
    } as unknown as JsonObject;
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-blocked-agent-orchestration",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "blocked-agent-orchestration-proof-record") } as unknown as JsonObject,
      agentOrchestrationReceipt: receipt,
      requireAgentOrchestrationReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "agent_orchestration_receipt",
        status: "failed",
        metadata: expect.objectContaining({
          blockers: 1,
          reasons: expect.arrayContaining([
            "status is blocked",
            "1 blocker issue",
            "reviewed 1/2 work items",
            "consolidated 1/2 work items"
          ])
        })
      })
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("Agent orchestration receipt is present but not release-ready")
    ]));
  });

  it("passes required native delegated-work dispatch and worker-pool evals", () => {
    const proof = prototypeProof("delegated-team-eval-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-delegated-team-evals",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "delegated-team-eval-proof-record") } as unknown as JsonObject,
      dispatchRunEval: {
        record: {
          id: "dispatch-run-eval-record",
          artifact: readyDispatchRunEval("prototype-dispatch-run-eval")
        }
      } as unknown as JsonObject,
      workerSupervisorPoolEval: readyWorkerSupervisorPoolEval("prototype-worker-pool-eval"),
      requireDispatchRunEvalReady: true,
      requireWorkerSupervisorPoolEvalReady: true
    });

    expect(readiness.status).toBe("ready");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "delegated_work_dispatch_run_eval",
        status: "passed",
        required: true,
        summary: "Delegated-work dispatch-run eval passed with 2/2 processed, 2 acknowledged, 2 workers, and score 1.",
        metadata: expect.objectContaining({
          evalId: "prototype-dispatch-run-eval",
          status: "passed",
          score: 1,
          dispatched: 2,
          processed: 2,
          acknowledged: 2,
          pending: 0,
          failed: 0,
          workerExecutor: "native_code_worker",
          workers: 2,
          blockingFindings: 0
        })
      }),
      expect.objectContaining({
        id: "delegated_worker_supervisor_pool_eval",
        status: "passed",
        required: true,
        summary: "Delegated-worker supervisor-pool eval passed with 2/2 ready workers, 2/2 processed, and score 1.",
        metadata: expect.objectContaining({
          evalId: "prototype-worker-pool-eval",
          status: "passed",
          score: 1,
          poolId: "prototype-native-code-worker-pool",
          workers: 2,
          readyWorkers: 2,
          dispatched: 2,
          processed: 2,
          acknowledged: 2,
          failed: 0,
          workerExecutor: "native_code_worker",
          blockingFindings: 0
        })
      })
    ]));
    expect(readiness.evidenceRefs).toEqual(expect.arrayContaining([
      "omega://delegated-work-artifact-records/prototype-dispatch-run-record",
      "omega://delegated-work-artifact-records/prototype-worker-pool-record"
    ]));
    expect(summarizeOmegaNoUiPrototypeReadiness(readiness)).toMatchObject({
      readinessId: "prototype-readiness-delegated-team-evals",
      status: "ready",
      delegatedWork: {
        dispatchRunEval: {
          gateStatus: "passed",
          required: true,
          eval: {
            evalId: "prototype-dispatch-run-eval",
            status: "passed",
            score: 1,
            workers: 2,
            dispatched: 2,
            processed: 2,
            acknowledged: 2,
            pending: 0,
            failed: 0,
            complete: true
          }
        },
        workerSupervisorPoolEval: {
          gateStatus: "passed",
          required: true,
          eval: {
            evalId: "prototype-worker-pool-eval",
            status: "passed",
            score: 1,
            workers: 2,
            readyWorkers: 2,
            dispatched: 2,
            processed: 2,
            acknowledged: 2,
            failed: 0,
            complete: true
          }
        }
      }
    });
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual([]);
  });

  it("blocks strict native delegated-work evals without native code-worker provenance", () => {
    const proof = prototypeProof("non-native-delegated-team-eval-proof");
    const dispatchRunEval = {
      ...readyDispatchRunEval("non-native-dispatch-run-eval"),
      metadata: {
        workerExecutor: "delegated_work_mailbox"
      }
    } as unknown as JsonObject;
    const workerSupervisorPoolEval = {
      ...readyWorkerSupervisorPoolEval("non-native-worker-pool-eval"),
      metadata: {
        workerExecutor: "delegated_work_mailbox"
      }
    } as unknown as JsonObject;
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-non-native-delegated-team-eval",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "non-native-delegated-team-eval-proof-record") } as unknown as JsonObject,
      dispatchRunEval,
      workerSupervisorPoolEval,
      requireDispatchRunEvalReady: true,
      requireWorkerSupervisorPoolEvalReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "delegated_work_dispatch_run_eval",
        status: "failed",
        metadata: expect.objectContaining({
          workerExecutor: "delegated_work_mailbox",
          reasons: expect.arrayContaining(["workerExecutor is delegated_work_mailbox, expected native_code_worker"])
        })
      }),
      expect.objectContaining({
        id: "delegated_worker_supervisor_pool_eval",
        status: "failed",
        metadata: expect.objectContaining({
          workerExecutor: "delegated_work_mailbox",
          reasons: expect.arrayContaining(["workerExecutor is delegated_work_mailbox, expected native_code_worker"])
        })
      })
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("delegated_work_dispatch_run_eval: Delegated-work dispatch-run eval is present but not release-ready: workerExecutor is delegated_work_mailbox, expected native_code_worker"),
      expect.stringContaining("delegated_worker_supervisor_pool_eval: Delegated-worker supervisor-pool eval is present but not release-ready: workerExecutor is delegated_work_mailbox, expected native_code_worker")
    ]));
  });

  it("blocks required native delegated-work evals with blocking findings", () => {
    const proof = prototypeProof("blocked-delegated-team-eval-proof");
    const dispatchRunEval = {
      ...readyDispatchRunEval("blocked-dispatch-run-eval"),
      status: "failed",
      score: 0.5,
      findings: [
        {
          id: "dispatch_pending",
          severity: "blocking",
          metric: "pending",
          summary: "One delivery was not acknowledged.",
          evidenceRefs: ["omega://agent-mailbox-deliveries/pending-delivery"]
        }
      ],
      metrics: {
        ...(readyDispatchRunEval("blocked-dispatch-run-eval").metrics as JsonObject),
        processed: 1,
        acknowledged: 1,
        pending: 1,
        completionRate: 0.5,
        acknowledgementRate: 0.5
      }
    } as unknown as JsonObject;
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-blocked-delegated-team-eval",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "blocked-delegated-team-eval-proof-record") } as unknown as JsonObject,
      dispatchRunEval,
      requireDispatchRunEvalReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "delegated_work_dispatch_run_eval",
        status: "failed",
        metadata: expect.objectContaining({
          status: "failed",
          score: 0.5,
          pending: 1,
          blockingFindings: 1,
          reasons: expect.arrayContaining([
            "status is failed",
            "1 blocking finding",
            "processed 1/2 deliveries",
            "1 pending delivery"
          ])
        })
      })
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("delegated_work_dispatch_run_eval: Delegated-work dispatch-run eval is present but not release-ready")
    ]));
  });

  it("passes required worker recovery execution when crash recovery is closed", () => {
    const proof = prototypeProof("worker-recovery-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-worker-recovery",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "worker-recovery-proof-record") } as unknown as JsonObject,
      workerRecoveryExecution: {
        record: {
          id: "prototype-worker-recovery-record",
          artifact: readyWorkerRecoveryExecution("prototype-worker-recovery-exec")
        }
      } as unknown as JsonObject,
      requireWorkerRecoveryExecutionReady: true
    });

    expect(readiness.status).toBe("ready");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "worker_recovery_execution",
        status: "passed",
        required: true,
        summary: "Worker recovery execution is closed for plan prototype-worker-recovery-plan with 0 resumed, 1 restarted, 1 redelivered, 0 already redelivered, and 0 missing.",
        evidenceRefs: expect.arrayContaining([
          "omega://delegated-work-artifact-records/prototype-worker-recovery-record",
          "omega://worker-recovery-executions/prototype-worker-recovery-exec",
          "omega://worker-recovery-plans/prototype-worker-recovery-plan"
        ]),
        metadata: expect.objectContaining({
          recordId: "prototype-worker-recovery-record",
          executionId: "prototype-worker-recovery-exec",
          planId: "prototype-worker-recovery-plan",
          at: "2026-06-04T12:08:00.000Z",
          restarted: 1,
          needsInput: 0,
          terminal: 0,
          transitionsApplied: 1,
          redelivered: 1,
          alreadyRedelivered: 0,
          missing: 0,
          redeliveryRecords: 1,
          sessionOutcomes: 1,
          reasonsCount: 1,
          reasons: []
        })
      })
    ]));
    expect(readiness.evidenceRefs).toEqual(expect.arrayContaining([
      "omega://delegated-work-artifact-records/prototype-worker-recovery-record",
      "omega://worker-recovery-executions/prototype-worker-recovery-exec",
      "omega://worker-recovery-plans/prototype-worker-recovery-plan"
    ]));
    expect(summarizeOmegaNoUiPrototypeReadiness(readiness)).toMatchObject({
      readinessId: "prototype-readiness-worker-recovery",
      status: "ready",
      delegatedWork: {
        workerRecoveryExecution: {
          gateStatus: "passed",
          required: true,
          execution: {
            executionId: "prototype-worker-recovery-exec",
            planId: "prototype-worker-recovery-plan",
            at: "2026-06-04T12:08:00.000Z",
            recordId: "prototype-worker-recovery-record",
            restarted: 1,
            needsInput: 0,
            terminal: 0,
            redelivered: 1,
            missing: 0,
            complete: true
          }
        }
      }
    });
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual([]);
  });

  it("blocks worker recovery execution with missing originals or sessions needing input", () => {
    const proof = prototypeProof("blocked-worker-recovery-proof");
    const baseExecution = readyWorkerRecoveryExecution("blocked-worker-recovery-exec");
    const blockedExecution = {
      ...baseExecution,
      counts: {
        ...(baseExecution.counts as JsonObject),
        needsInput: 1,
        missing: 1
      },
      redeliveries: [
        {
          deliveryId: "missing-original-delivery",
          outcome: "missing",
          reason: "original delivery could not be found"
        }
      ],
      sessionOutcomes: [
        {
          sessionId: "prototype-native-team-session",
          decision: "needs_input",
          applied: false
        }
      ],
      reasons: [
        "recovery plan needs operator input for missing-original-delivery"
      ]
    } as unknown as JsonObject;
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-blocked-worker-recovery",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "blocked-worker-recovery-proof-record") } as unknown as JsonObject,
      workerRecoveryExecution: {
        record: {
          id: "blocked-worker-recovery-record",
          artifact: blockedExecution
        }
      } as unknown as JsonObject,
      requireWorkerRecoveryExecutionReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "worker_recovery_execution",
        status: "failed",
        required: true,
        summary: expect.stringContaining("Worker recovery execution is present but not release-ready"),
        metadata: expect.objectContaining({
          executionId: "blocked-worker-recovery-exec",
          needsInput: 1,
          missing: 1,
          reasons: expect.arrayContaining([
            "1 missing original delivery",
            "1 recovery session need input"
          ])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("worker_recovery_execution: Worker recovery execution is present but not release-ready")
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("worker_recovery_execution: Worker recovery execution is present but not release-ready")
    ]));
  });

  it("blocks when benchmark readiness is required but no dashboard exists", () => {
    const proof = prototypeProof("proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-missing-benchmark",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "proof-record") } as unknown as JsonObject,
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.ready).toBe(false);
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_readiness",
        status: "missing",
        required: true
      }),
      expect.objectContaining({
        id: "benchmark_top5_priority_plan",
        status: "missing",
        required: true
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      "benchmark_readiness: Missing benchmark readiness dashboard.",
      "benchmark_top5_priority_plan: Missing Terminal-Bench top-5 priority plan.",
      "benchmark_score_ladder_run_chain_receipt: Missing Terminal-Bench score-ladder run-chain receipt.",
      "benchmark_score_ladder_cycle_run_receipt: Missing Terminal-Bench score-ladder cycle-run receipt.",
      "benchmark_score_loop_run_next_receipt: Missing Terminal-Bench score-loop run-next receipt.",
      "benchmark_score_loop_run_chain_receipt: Missing Terminal-Bench score-loop run-chain receipt.",
      "benchmark_score_loop_repair_chain_receipt: Missing Terminal-Bench score-loop repair-chain receipt.",
      "benchmark_score_loop_repair_cycle_run_receipt: Missing Terminal-Bench score-loop repair-cycle-run receipt.",
      "benchmark_score_loop_repair_cycle_compare_receipt: Missing Terminal-Bench score-loop repair-cycle compare receipt.",
      "benchmark_score_loop_cycle_run_receipt: Missing Terminal-Bench score-loop cycle-run receipt."
    ]));
  });

  it("blocks required benchmark readiness when the score-loop run-next receipt is unsafe", () => {
    const proof = prototypeProof("unsafe-score-loop-run-next-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-unsafe-score-loop-run-next",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "unsafe-score-loop-run-next-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("unsafe-score-loop-run-next-dashboard"),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("unsafe-score-loop-run-next-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("unsafe-score-loop-run-next-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("unsafe-score-loop-run-next-dashboard"),
      benchmarkScoreLoopRunNextReceipt: {
        ...readyScoreLoopRunNextReceipt("unsafe-score-loop-run-next-dashboard"),
        execution: {
          ...(readyScoreLoopRunNextReceipt("unsafe-score-loop-run-next-dashboard").execution as JsonObject),
          status: "failed",
          executed: true,
          exitCode: 1,
          stdout: {
            byteCount: 32,
            sha256: "unsafe-output",
            stored: true
          }
        },
        integrity: {
          benchmarkPrivate: true,
          rawOutputStored: true,
          promotionAllowed: false,
          antiLeakNotes: []
        }
      } as unknown as JsonObject,
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("unsafe-score-loop-run-next-dashboard"),
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_readiness",
        status: "passed",
        required: true
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_run_next_receipt",
        status: "failed",
        required: true,
        summary: expect.stringContaining("score-loop run-next receipt is present but not release-ready"),
        metadata: expect.objectContaining({
          executionStatus: "failed",
          rawOutputStored: true,
          reasons: expect.arrayContaining([
            "execution.status is failed",
            "integrity.rawOutputStored must be false",
            "stdout/stderr digests must be redacted with stored=false"
          ])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark_score_loop_run_next_receipt: Terminal-Bench score-loop run-next receipt is present but not release-ready")
    ]));
  });

  it("rejects top-5 priority plans that do not match attached score-loop evidence", () => {
    const proof = prototypeProof("mismatched-top5-priority-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-mismatched-top5-priority",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "mismatched-top5-priority-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("mismatched-top5-dashboard"),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("other-score-loop-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("mismatched-top5-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("mismatched-top5-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("mismatched-top5-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("mismatched-top5-dashboard"),
      benchmarkScoreLoopRepairChainReceipt: readyScoreLoopRepairChainReceipt("mismatched-top5-dashboard"),
      benchmarkScoreLoopRepairCycleRunReceipt: readyScoreLoopRepairCycleRunReceipt("mismatched-top5-dashboard"),
      benchmarkScoreLoopRepairCycleCompareReceipt: readyScoreLoopRepairCycleCompareReceipt("mismatched-top5-dashboard"),
      benchmarkScoreLoopCycleRunReceipt: readyScoreLoopCycleRunReceipt("mismatched-top5-dashboard"),
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_top5_priority_plan",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          scoreLoopPlanId: "other-score-loop-dashboard-score-loop",
          expectedScoreLoopPlanIds: expect.arrayContaining(["mismatched-top5-dashboard-score-loop"]),
          scoreLoopPlanBound: false,
          reasons: expect.arrayContaining([
            "scoreLoop.planId other-score-loop-dashboard-score-loop does not match attached score-loop evidence mismatched-top5-dashboard-feedback-score-loop, mismatched-top5-dashboard-score-loop"
          ])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark_top5_priority_plan: Terminal-Bench top-5 priority plan is present but not release-ready")
    ]));
  });

  it("rejects top-5 priority plans with stale score-loop fingerprints", () => {
    const proof = prototypeProof("stale-top5-priority-fingerprint-proof");
    const top5PriorityPlan = readyBenchmarkTop5PriorityPlan("stale-top5-fingerprint-dashboard");
    top5PriorityPlan.scoreLoop = {
      ...(top5PriorityPlan.scoreLoop as JsonObject),
      fingerprint: "stale-score-loop-fingerprint"
    };
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-stale-top5-priority-fingerprint",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "stale-top5-priority-fingerprint-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("stale-top5-fingerprint-dashboard"),
      benchmarkTop5PriorityPlan: top5PriorityPlan,
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("stale-top5-fingerprint-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("stale-top5-fingerprint-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("stale-top5-fingerprint-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("stale-top5-fingerprint-dashboard"),
      benchmarkScoreLoopRepairChainReceipt: readyScoreLoopRepairChainReceipt("stale-top5-fingerprint-dashboard"),
      benchmarkScoreLoopRepairCycleRunReceipt: readyScoreLoopRepairCycleRunReceipt("stale-top5-fingerprint-dashboard"),
      benchmarkScoreLoopRepairCycleCompareReceipt: readyScoreLoopRepairCycleCompareReceipt("stale-top5-fingerprint-dashboard"),
      benchmarkScoreLoopCycleRunReceipt: readyScoreLoopCycleRunReceipt("stale-top5-fingerprint-dashboard"),
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_top5_priority_plan",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          scoreLoopPlanId: "stale-top5-fingerprint-dashboard-score-loop",
          scoreLoopFingerprint: "stale-score-loop-fingerprint",
          expectedScoreLoopFingerprints: expect.arrayContaining(["stale-top5-fingerprint-dashboard-score-loop-fingerprint"]),
          scoreLoopPlanBound: true,
          scoreLoopFingerprintBound: false,
          reasons: expect.arrayContaining([
            expect.stringContaining("scoreLoop.fingerprint stale-score-loop-fingerprint does not match attached score-loop evidence")
          ])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark_top5_priority_plan: Terminal-Bench top-5 priority plan is present but not release-ready")
    ]));
  });

  it("rejects a score-ladder cycle-run receipt linked to a different run-chain", () => {
    const proof = prototypeProof("mismatched-ladder-cycle-run-proof");
    const cycleReceipt = readyScoreLadderCycleRunReceipt("mismatched-ladder-cycle-run-dashboard");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-mismatched-ladder-cycle-run",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "mismatched-ladder-cycle-run-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("mismatched-ladder-cycle-run-dashboard"),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("mismatched-ladder-cycle-run-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("mismatched-ladder-cycle-run-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: {
        ...cycleReceipt,
        chain: {
          ...(cycleReceipt.chain as JsonObject),
          receiptId: "other-ladder-run-chain-receipt"
        }
      } as unknown as JsonObject,
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("mismatched-ladder-cycle-run-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("mismatched-ladder-cycle-run-dashboard"),
      benchmarkScoreLoopRepairChainReceipt: readyScoreLoopRepairChainReceipt("mismatched-ladder-cycle-run-dashboard"),
      benchmarkScoreLoopRepairCycleRunReceipt: readyScoreLoopRepairCycleRunReceipt("mismatched-ladder-cycle-run-dashboard"),
      benchmarkScoreLoopRepairCycleCompareReceipt: readyScoreLoopRepairCycleCompareReceipt("mismatched-ladder-cycle-run-dashboard"),
      benchmarkScoreLoopCycleRunReceipt: readyScoreLoopCycleRunReceipt("mismatched-ladder-cycle-run-dashboard"),
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_score_ladder_cycle_run_receipt",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          linkBlockers: expect.arrayContaining([
            "benchmark_score_ladder_cycle_run_receipt: chain.receiptId other-ladder-run-chain-receipt does not match attached run-chain receipt value mismatched-ladder-cycle-run-dashboard-ladder-run-chain-receipt."
          ])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark_score_ladder_cycle_run_receipt: Terminal-Bench score-ladder cycle-run receipt is present but not release-ready")
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark_score_ladder_cycle_run_receipt: Terminal-Bench score-ladder cycle-run receipt is present but not release-ready")
    ]));
  });

  it("rejects a score-loop cycle-run receipt linked to a different run-chain", () => {
    const proof = prototypeProof("mismatched-score-loop-cycle-run-proof");
    const cycleReceipt = readyScoreLoopCycleRunReceipt("mismatched-score-loop-cycle-run-dashboard");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-mismatched-score-loop-cycle-run",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "mismatched-score-loop-cycle-run-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("mismatched-score-loop-cycle-run-dashboard"),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("mismatched-score-loop-cycle-run-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("mismatched-score-loop-cycle-run-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("mismatched-score-loop-cycle-run-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("mismatched-score-loop-cycle-run-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("mismatched-score-loop-cycle-run-dashboard"),
      benchmarkScoreLoopRepairChainReceipt: readyScoreLoopRepairChainReceipt("mismatched-score-loop-cycle-run-dashboard"),
      benchmarkScoreLoopRepairCycleRunReceipt: readyScoreLoopRepairCycleRunReceipt("mismatched-score-loop-cycle-run-dashboard"),
      benchmarkScoreLoopRepairCycleCompareReceipt: readyScoreLoopRepairCycleCompareReceipt("mismatched-score-loop-cycle-run-dashboard"),
      benchmarkScoreLoopCycleRunReceipt: {
        ...cycleReceipt,
        chain: {
          ...(cycleReceipt.chain as JsonObject),
          receiptId: "other-score-loop-run-chain-receipt"
        }
      } as unknown as JsonObject,
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_score_loop_cycle_run_receipt",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          linkBlockers: expect.arrayContaining([
            "benchmark_score_loop_cycle_run_receipt: chain.receiptId other-score-loop-run-chain-receipt does not match attached run-chain receipt value mismatched-score-loop-cycle-run-dashboard-run-chain-receipt."
          ])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark_score_loop_cycle_run_receipt: Terminal-Bench score-loop cycle-run receipt is present but not release-ready")
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark_score_loop_cycle_run_receipt: Terminal-Bench score-loop cycle-run receipt is present but not release-ready")
    ]));
  });

  it("rejects a repair-cycle compare receipt linked to a different repair-cycle run", () => {
    const proof = prototypeProof("mismatched-repair-cycle-compare-proof");
    const compareReceipt = readyScoreLoopRepairCycleCompareReceipt("mismatched-repair-cycle-compare-dashboard");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-mismatched-repair-cycle-compare",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "mismatched-repair-cycle-compare-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("mismatched-repair-cycle-compare-dashboard"),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("mismatched-repair-cycle-compare-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("mismatched-repair-cycle-compare-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("mismatched-repair-cycle-compare-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("mismatched-repair-cycle-compare-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("mismatched-repair-cycle-compare-dashboard"),
      benchmarkScoreLoopRepairChainReceipt: readyScoreLoopRepairChainReceipt("mismatched-repair-cycle-compare-dashboard"),
      benchmarkScoreLoopRepairCycleRunReceipt: readyScoreLoopRepairCycleRunReceipt("mismatched-repair-cycle-compare-dashboard"),
      benchmarkScoreLoopRepairCycleCompareReceipt: {
        ...compareReceipt,
        repairCycleRun: {
          ...(compareReceipt.repairCycleRun as JsonObject),
          receiptId: "other-repair-cycle-run-receipt"
        }
      } as unknown as JsonObject,
      benchmarkScoreLoopCycleRunReceipt: readyScoreLoopCycleRunReceipt("mismatched-repair-cycle-compare-dashboard"),
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_score_loop_repair_cycle_compare_receipt",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          linkBlockers: expect.arrayContaining([
            "benchmark_score_loop_repair_cycle_compare_receipt: repairCycleRun.receiptId other-repair-cycle-run-receipt does not match attached repair-cycle-run value mismatched-repair-cycle-compare-dashboard-repair-cycle-run-receipt."
          ])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark_score_loop_repair_cycle_compare_receipt: Terminal-Bench score-loop repair-cycle compare receipt is present but not release-ready")
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark_score_loop_repair_cycle_compare_receipt: Terminal-Bench score-loop repair-cycle compare receipt is present but not release-ready")
    ]));
  });

  it("rejects unchanged repair-cycle compare receipts that remain below target", () => {
    const proof = prototypeProof("unchanged-below-target-repair-cycle-compare-proof");
    const compareReceipt = readyScoreLoopRepairCycleCompareReceipt("unchanged-below-target-repair-cycle-compare-dashboard");
    const comparison = compareReceipt.comparison as JsonObject;
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-unchanged-below-target-repair-cycle-compare",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "unchanged-below-target-repair-cycle-compare-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("unchanged-below-target-repair-cycle-compare-dashboard"),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("unchanged-below-target-repair-cycle-compare-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("unchanged-below-target-repair-cycle-compare-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("unchanged-below-target-repair-cycle-compare-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("unchanged-below-target-repair-cycle-compare-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("unchanged-below-target-repair-cycle-compare-dashboard"),
      benchmarkScoreLoopRepairChainReceipt: readyScoreLoopRepairChainReceipt("unchanged-below-target-repair-cycle-compare-dashboard"),
      benchmarkScoreLoopRepairCycleRunReceipt: readyScoreLoopRepairCycleRunReceipt("unchanged-below-target-repair-cycle-compare-dashboard"),
      benchmarkScoreLoopRepairCycleCompareReceipt: {
        ...compareReceipt,
        checkPassed: true,
        comparison: {
          ...comparison,
          status: "unchanged",
          nextScore: comparison.previousScore,
          scoreDelta: 0,
          nextBestScore: comparison.previousBestScore,
          bestScoreDelta: 0,
          targetMetAfter: false,
          blockerDelta: 0,
          unresolvedDelta: 0,
          proofGapDelta: 0,
          unfinishedDelta: 0,
          integrityDelta: 0,
          reasons: []
        }
      } as unknown as JsonObject,
      benchmarkScoreLoopCycleRunReceipt: readyScoreLoopCycleRunReceipt("unchanged-below-target-repair-cycle-compare-dashboard"),
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_score_loop_repair_cycle_compare_receipt",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          comparisonStatus: "unchanged",
          targetMetAfter: false,
          reasons: expect.arrayContaining([
            "comparison.status is unchanged but comparison.targetMetAfter is not true"
          ])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark_score_loop_repair_cycle_compare_receipt: Terminal-Bench score-loop repair-cycle compare receipt is present but not release-ready")
    ]));
  });

  it("keeps benchmark dashboard optional before public proof phase", () => {
    const proof = prototypeProof("optional-benchmark-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: prototypeReleaseEvidence(proof, "optional-benchmark-proof-record") as unknown as JsonObject
    });

    expect(readiness.status).toBe("ready");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_readiness",
        status: "not_required",
        required: false
      }),
      expect.objectContaining({
        id: "agent_orchestration_receipt",
        status: "not_required",
        required: false
      })
    ]));
  });

  it("blocks public-subset dashboards when leaderboard benchmark readiness is required", () => {
    const proof = prototypeProof("leaderboard-required-benchmark-proof");
    const readyDashboard = readyBenchmarkDashboard("public-subset-dashboard");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "leaderboard-required-benchmark-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: publicSubsetBenchmarkDashboard(readyDashboard),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("public-subset-dashboard"),
      benchmarkTop5PriorityRunNextReceipt: executedBenchmarkTop5PriorityRunNextReceipt("public-subset-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("public-subset-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("public-subset-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("public-subset-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("public-subset-dashboard"),
      requireBenchmarkLeaderboardReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.ready).toBe(false);
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_readiness",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          requireLeaderboardTarget: true,
          scoringTargetPresetId: "public-subset",
          scoringTargetScope: "public-subset",
          scoringLeaderboardTargetReady: false,
          reasons: expect.arrayContaining([
            "benchmark scoring target public-subset (public-subset) is not leaderboard-top5 or leaderboard-strict"
          ])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark scoring target public-subset (public-subset) is not leaderboard-top5 or leaderboard-strict")
    ]));
    expect(summarizeOmegaNoUiPrototypeReadiness(readiness)).toMatchObject({
      benchmark: {
        scoring: {
          targetPresetId: "public-subset",
          targetScope: "public-subset",
          leaderboardCompatible: false,
          leaderboardTargetReady: false
        }
      }
    });
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark scoring target public-subset (public-subset) is not leaderboard-top5 or leaderboard-strict")
    ]));
  });

  it("requires executed controller receipts for leaderboard benchmark readiness", () => {
    const proof = prototypeProof("leaderboard-dry-run-controller-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-leaderboard-dry-run-controller",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "leaderboard-dry-run-controller-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("leaderboard-dry-run-controller-dashboard"),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("leaderboard-dry-run-controller-dashboard"),
      benchmarkTop5PriorityRunNextReceipt: readyBenchmarkTop5PriorityRunNextReceipt("leaderboard-dry-run-controller-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("leaderboard-dry-run-controller-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("leaderboard-dry-run-controller-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("leaderboard-dry-run-controller-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("leaderboard-dry-run-controller-dashboard"),
      benchmarkScoreLoopRepairChainReceipt: readyScoreLoopRepairChainReceipt("leaderboard-dry-run-controller-dashboard"),
      benchmarkScoreLoopRepairCycleRunReceipt: readyScoreLoopRepairCycleRunReceipt("leaderboard-dry-run-controller-dashboard"),
      benchmarkScoreLoopRepairCycleCompareReceipt: readyScoreLoopRepairCycleCompareReceipt("leaderboard-dry-run-controller-dashboard"),
      benchmarkScoreLoopCycleRunReceipt: readyScoreLoopCycleRunReceipt("leaderboard-dry-run-controller-dashboard"),
      requireBenchmarkLeaderboardReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_readiness",
        status: "passed",
        required: true
      }),
      expect.objectContaining({
        id: "benchmark_score_ladder_run_chain_receipt",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          requireExecuted: true,
          executionMode: "dry-run",
          executed: false,
          chainStatus: "ready",
          reasons: expect.arrayContaining([
            "leaderboard readiness requires chain.mode execute",
            "leaderboard readiness requires chain.executed true",
            "leaderboard readiness requires chain.status passed"
          ])
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_ladder_cycle_run_receipt",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          requireExecuted: true,
          executionMode: "dry-run",
          cycleStatus: "ready",
          chainExecuted: false,
          chainStatus: "ready",
          reasons: expect.arrayContaining([
            "leaderboard readiness requires executionMode execute",
            "leaderboard readiness requires status passed",
            "leaderboard readiness requires chain.executed true",
            "leaderboard readiness requires chain.status passed"
          ])
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_run_next_receipt",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          requireExecuted: true,
          executionMode: "dry-run",
          executed: false,
          executionStatus: "ready",
          reasons: expect.arrayContaining([
            "leaderboard readiness requires execution.mode execute",
            "leaderboard readiness requires execution.executed true",
            "leaderboard readiness requires execution.status passed"
          ])
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_run_chain_receipt",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          requireExecuted: true,
          executionMode: "dry-run",
          executed: false,
          chainStatus: "ready",
          reasons: expect.arrayContaining([
            "leaderboard readiness requires chain.mode execute",
            "leaderboard readiness requires chain.executed true",
            "leaderboard readiness requires chain.status passed"
          ])
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_repair_chain_receipt",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          requireExecuted: true,
          executionMode: "dry-run",
          executed: false,
          chainStatus: "ready",
          reasons: expect.arrayContaining([
            "leaderboard readiness requires chain.mode execute",
            "leaderboard readiness requires chain.executed true",
            "leaderboard readiness requires chain.status passed"
          ])
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_repair_cycle_run_receipt",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          requireExecuted: true,
          executionMode: "dry-run",
          cycleStatus: "ready",
          repairChainExecuted: false,
          chainExecuted: false,
          chainStatus: "ready",
          reentryExecuted: false,
          reasons: expect.arrayContaining([
            "leaderboard readiness requires executionMode execute",
            "leaderboard readiness requires status passed",
            "leaderboard readiness requires repairChain.status passed",
            "leaderboard readiness requires repairChain.executed true",
            "leaderboard readiness requires chain.mode execute",
            "leaderboard readiness requires chain.executed true",
            "leaderboard readiness requires chain.status passed",
            "leaderboard readiness requires reentry.executed true"
          ])
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_cycle_run_receipt",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          requireExecuted: true,
          executionMode: "dry-run",
          cycleStatus: "ready",
          chainExecuted: false,
          chainStatus: "ready",
          reentryExecuted: false,
          reasons: expect.arrayContaining([
            "leaderboard readiness requires executionMode execute",
            "leaderboard readiness requires status passed",
            "leaderboard readiness requires chain.executed true",
            "leaderboard readiness requires chain.status passed"
          ])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark_score_ladder_run_chain_receipt: Terminal-Bench score-ladder run-chain receipt is present but not release-ready"),
      expect.stringContaining("benchmark_score_ladder_cycle_run_receipt: Terminal-Bench score-ladder cycle-run receipt is present but not release-ready"),
      expect.stringContaining("benchmark_score_loop_run_next_receipt: Terminal-Bench score-loop run-next receipt is present but not release-ready"),
      expect.stringContaining("benchmark_score_loop_run_chain_receipt: Terminal-Bench score-loop run-chain receipt is present but not release-ready"),
      expect.stringContaining("benchmark_score_loop_repair_chain_receipt: Terminal-Bench score-loop repair-chain receipt is present but not release-ready"),
      expect.stringContaining("benchmark_score_loop_repair_cycle_run_receipt: Terminal-Bench score-loop repair-cycle-run receipt is present but not release-ready"),
      expect.stringContaining("benchmark_score_loop_cycle_run_receipt: Terminal-Bench score-loop cycle-run receipt is present but not release-ready")
    ]));
  });

  it("accepts executed controller timing receipts for leaderboard benchmark readiness", () => {
    const proof = prototypeProof("leaderboard-timed-controller-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-leaderboard-timed-controller",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "leaderboard-timed-controller-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("leaderboard-timed-controller-dashboard"),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("leaderboard-timed-controller-dashboard"),
      benchmarkTop5PriorityRunNextReceipt: executedBenchmarkTop5PriorityRunNextReceipt("leaderboard-timed-controller-dashboard"),
      benchmarkScoreLadderRunChainReceipt: executedScoreLadderRunChainReceipt("leaderboard-timed-controller-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: executedScoreLadderCycleRunReceipt("leaderboard-timed-controller-dashboard"),
      benchmarkScoreLoopRunNextReceipt: executedScoreLoopRunNextReceipt("leaderboard-timed-controller-dashboard"),
      benchmarkScoreLoopRunChainReceipt: executedScoreLoopRunChainReceipt("leaderboard-timed-controller-dashboard"),
      benchmarkScoreLoopRepairChainReceipt: executedScoreLoopRepairChainReceipt("leaderboard-timed-controller-dashboard"),
      benchmarkScoreLoopRepairCycleRunReceipt: executedScoreLoopRepairCycleRunReceipt("leaderboard-timed-controller-dashboard"),
      benchmarkScoreLoopRepairCycleCompareReceipt: executedScoreLoopRepairCycleCompareReceipt("leaderboard-timed-controller-dashboard"),
      benchmarkScoreLoopCycleRunReceipt: executedScoreLoopCycleRunReceipt("leaderboard-timed-controller-dashboard"),
      requireBenchmarkLeaderboardReady: true
    });

    expect(readiness.blockers).toEqual([]);
    expect(readiness.status).toBe("ready");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_score_ladder_run_chain_receipt",
        status: "passed",
        metadata: expect.objectContaining({
          requireExecuted: true,
          durationMs: 1_000
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_ladder_cycle_run_receipt",
        status: "passed",
        metadata: expect.objectContaining({
          requireExecuted: true,
          executionMode: "execute",
          cycleStatus: "passed",
          chainExecuted: true,
          chainStatus: "passed"
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_run_next_receipt",
        status: "passed",
        metadata: expect.objectContaining({
          requireExecuted: true,
          durationMs: 1_000
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_run_chain_receipt",
        status: "passed",
        metadata: expect.objectContaining({
          requireExecuted: true,
          durationMs: 1_000
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_repair_chain_receipt",
        status: "passed",
        metadata: expect.objectContaining({
          requireExecuted: true,
          durationMs: 1_000
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_repair_cycle_run_receipt",
        status: "passed",
        metadata: expect.objectContaining({
          requireExecuted: true,
          executionMode: "execute",
          cycleStatus: "passed",
          repairChainExecuted: true,
          chainExecuted: true,
          chainStatus: "passed",
          reentryExecuted: true,
          chainDurationMs: 1_000
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_cycle_run_receipt",
        status: "passed",
        metadata: expect.objectContaining({
          requireExecuted: true,
          executionMode: "execute",
          cycleStatus: "passed",
          chainExecuted: true,
          chainStatus: "passed"
        })
      })
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual([]);
  });

  it("requires score-ladder attempt-feedback handoff evidence for leaderboard benchmark readiness", () => {
    const fixtureId = "leaderboard-stale-ladder-handoff-dashboard";
    const proof = prototypeProof("leaderboard-stale-ladder-handoff-proof");
    const scoreLadderRunChainReceipt = executedScoreLadderRunChainReceipt(fixtureId);
    const staleRunChain = scoreLadderRunChainReceipt.chain as JsonObject;
    staleRunChain.steps = jsonObjectItems(staleRunChain.steps).filter((step) => jsonString(step, "id") !== "attempt-feedback");
    delete scoreLadderRunChainReceipt.feedbackHandoff;

    const scoreLadderCycleRunReceipt = executedScoreLadderCycleRunReceipt(fixtureId);
    const staleCycleChain = scoreLadderCycleRunReceipt.chain as JsonObject;
    staleCycleChain.stepCount = jsonObjectItems(staleRunChain.steps).length;
    delete staleCycleChain.feedbackHandoff;

    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-leaderboard-stale-ladder-handoff",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "leaderboard-stale-ladder-handoff-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard(fixtureId),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan(fixtureId),
      benchmarkTop5PriorityRunNextReceipt: executedBenchmarkTop5PriorityRunNextReceipt(fixtureId),
      benchmarkScoreLadderRunChainReceipt: scoreLadderRunChainReceipt,
      benchmarkScoreLadderCycleRunReceipt: scoreLadderCycleRunReceipt,
      benchmarkScoreLoopRunNextReceipt: executedScoreLoopRunNextReceipt(fixtureId),
      benchmarkScoreLoopRunChainReceipt: executedScoreLoopRunChainReceipt(fixtureId),
      benchmarkScoreLoopRepairChainReceipt: executedScoreLoopRepairChainReceipt(fixtureId),
      benchmarkScoreLoopRepairCycleRunReceipt: executedScoreLoopRepairCycleRunReceipt(fixtureId),
      benchmarkScoreLoopRepairCycleCompareReceipt: executedScoreLoopRepairCycleCompareReceipt(fixtureId),
      benchmarkScoreLoopCycleRunReceipt: executedScoreLoopCycleRunReceipt(fixtureId),
      requireBenchmarkLeaderboardReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_score_ladder_run_chain_receipt",
        status: "failed",
        metadata: expect.objectContaining({
          requireExecuted: true,
          stepCount: 6,
          officialPlanStepIndex: 0,
          attemptFeedbackBeforeOfficialPlan: false,
          reasons: expect.arrayContaining([
            "leaderboard readiness requires attempt-feedback before official-plan",
            "leaderboard readiness requires feedbackHandoff block"
          ])
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_ladder_cycle_run_receipt",
        status: "failed",
        metadata: expect.objectContaining({
          chainStepCount: 6,
          reasons: expect.arrayContaining([
            "leaderboard readiness requires chain.feedbackHandoff block"
          ])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("leaderboard readiness requires attempt-feedback before official-plan")
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("leaderboard readiness requires attempt-feedback before official-plan")
    ]));
  });

  it("requires timing evidence on executed controller receipts for leaderboard benchmark readiness", () => {
    const proof = prototypeProof("leaderboard-missing-timing-proof");
    const scoreLadderRunChainReceipt = executedScoreLadderRunChainReceipt("leaderboard-missing-timing-dashboard");
    const scoreLoopRunNextReceipt = executedScoreLoopRunNextReceipt("leaderboard-missing-timing-dashboard");
    const scoreLoopRunChainReceipt = executedScoreLoopRunChainReceipt("leaderboard-missing-timing-dashboard");
    delete (scoreLadderRunChainReceipt.chain as JsonObject).durationMs;
    delete (scoreLoopRunNextReceipt.execution as JsonObject).durationMs;
    const firstScoreLoopStep = jsonObjectItems((scoreLoopRunChainReceipt.chain as JsonObject).steps)[0];
    if (firstScoreLoopStep !== undefined) {
      delete firstScoreLoopStep.startedAt;
    }

    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-leaderboard-missing-timing",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "leaderboard-missing-timing-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("leaderboard-missing-timing-dashboard"),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("leaderboard-missing-timing-dashboard"),
      benchmarkTop5PriorityRunNextReceipt: executedBenchmarkTop5PriorityRunNextReceipt("leaderboard-missing-timing-dashboard"),
      benchmarkScoreLadderRunChainReceipt: scoreLadderRunChainReceipt,
      benchmarkScoreLadderCycleRunReceipt: executedScoreLadderCycleRunReceipt("leaderboard-missing-timing-dashboard"),
      benchmarkScoreLoopRunNextReceipt: scoreLoopRunNextReceipt,
      benchmarkScoreLoopRunChainReceipt: scoreLoopRunChainReceipt,
      benchmarkScoreLoopRepairChainReceipt: executedScoreLoopRepairChainReceipt("leaderboard-missing-timing-dashboard"),
      benchmarkScoreLoopRepairCycleRunReceipt: executedScoreLoopRepairCycleRunReceipt("leaderboard-missing-timing-dashboard"),
      benchmarkScoreLoopRepairCycleCompareReceipt: executedScoreLoopRepairCycleCompareReceipt("leaderboard-missing-timing-dashboard"),
      benchmarkScoreLoopCycleRunReceipt: executedScoreLoopCycleRunReceipt("leaderboard-missing-timing-dashboard"),
      requireBenchmarkLeaderboardReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_score_ladder_run_chain_receipt",
        status: "failed",
        metadata: expect.objectContaining({
          reasons: expect.arrayContaining([
            "chain.durationMs must be a non-negative number for leaderboard timing proof"
          ])
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_run_next_receipt",
        status: "failed",
        metadata: expect.objectContaining({
          reasons: expect.arrayContaining([
            "execution.durationMs must be a non-negative number for leaderboard timing proof"
          ])
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_run_chain_receipt",
        status: "failed",
        metadata: expect.objectContaining({
          reasons: expect.arrayContaining([
            "score-loop-dispatch: startedAt is required for leaderboard timing proof"
          ])
        })
      })
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("chain.durationMs must be a non-negative number for leaderboard timing proof"),
      expect.stringContaining("execution.durationMs must be a non-negative number for leaderboard timing proof"),
      expect.stringContaining("score-loop-dispatch: startedAt is required for leaderboard timing proof")
    ]));
  });

  it("passes required reviewed code-worker patch integration from the proof", () => {
    const proof = prototypeProofWithPatchIntegration("patch-integrated-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-patch-integrated",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "patch-integrated-proof-record") } as unknown as JsonObject,
      requireCodeWorkerPatchIntegrationReady: true
    });

    expect(readiness.status).toBe("ready");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "code_worker_patch_integration",
        status: "passed",
        required: true,
        summary: "Code-worker patch integration is reviewed and merged with 1 captured patch.",
        evidenceRefs: expect.arrayContaining([
          "omega://delegated-work-artifact-records/prototype-patch-record",
          "omega://delegated-work-artifact-records/prototype-patch-policy-record",
          "omega://delegated-work-artifact-records/prototype-review-record",
          "omega://delegated-work-artifact-records/prototype-merge-record"
        ]),
        metadata: expect.objectContaining({
          proofId: "patch-integrated-proof",
          sessionId: "omega-code-worker-continuity",
          patchIntegrationRequired: true,
          patchIntegrationStatus: "passed",
          patchIntegrationPassed: true,
          patchCaptures: 1,
          patchPolicyEvals: 1,
          patchPolicyPassed: true,
          codeReviewReceipts: 1,
          codeReviewApproved: true,
          mergeReceipts: 1,
          mergeAcceptedPatch: true,
          blockers: [],
          reasons: []
        })
      })
    ]));
    expect(summarizeOmegaNoUiPrototypeReadiness(readiness)).toMatchObject({
      readinessId: "prototype-readiness-patch-integrated",
      status: "ready",
      codeWorker: {
        patchIntegration: {
          gateStatus: "passed",
          required: true,
          proof: {
            proofId: "patch-integrated-proof",
            sessionId: "omega-code-worker-continuity",
            requiredInProof: true,
            status: "passed",
            passed: true,
            patchCaptures: 1,
            patchPolicyEvals: 1,
            patchPolicyPassed: true,
            codeReviewReceipts: 1,
            codeReviewApproved: true,
            mergeReceipts: 1,
            mergeAcceptedPatch: true,
            complete: true
          }
        }
      }
    });
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual([]);
  });

  it("blocks required code-worker patch lifecycle when reviewed proof has no consolidated release gate", () => {
    const proof = prototypeProofWithPatchIntegration("patch-integrated-no-lifecycle-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-patch-lifecycle-missing",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "patch-lifecycle-missing-proof-record") } as unknown as JsonObject,
      requireCodeWorkerPatchIntegrationReady: true,
      requireCodeWorkerPatchLifecycleReady: true,
      next: {
        artifactProducerPlan: {
          protocol: "omega-no-ui-artifact-producer-plan/v0",
          sequence: [
            {
              id: "code-worker-patch-capture",
              gateId: "code_worker_patch_integration",
              commandKey: "patchIntegrationWorkerCommand",
              command: "omega code-worker chat --capture-patch",
              required: true,
              summary: "Capture patch."
            },
            {
              id: "code-worker-patch-policy-eval",
              gateId: "code_worker_patch_integration",
              commandKey: "patchPolicyEvalCommand",
              command: "omega delegated-work patch-policy-eval code-worker-patch-capture",
              required: true,
              summary: "Evaluate patch policy."
            },
            {
              id: "code-worker-patch-review",
              gateId: "code_worker_patch_integration",
              commandKey: "codeReviewCommand",
              command: "omega delegated-work review code-worker-patch-session",
              required: true,
              summary: "Review patch."
            },
            {
              id: "code-worker-patch-merge",
              gateId: "code_worker_patch_integration",
              commandKey: "mergeReconciliationCommand",
              command: "omega delegated-work merge code-worker-patch-session",
              required: true,
              summary: "Merge patch."
            },
            {
              id: "code-worker-patch-rest-cycle",
              gateId: "code_worker_patch_integration",
              commandKey: "restCycleConsolidationCommand",
              command: "omega delegated-work rest code-worker-merge-reconciliation",
              required: true,
              summary: "Consolidate patch."
            },
            {
              id: "code-worker-patch-release-gate",
              gateId: "code_worker_patch_integration",
              commandKey: "patchReleaseGateCommand",
              command: "omega delegated-work patch-release-gate code-worker-patch-capture",
              required: true,
              summary: "Release-gate patch."
            }
          ]
        }
      }
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "code_worker_patch_integration",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          patchLifecycleRequired: true,
          reasons: expect.arrayContaining([
            "no ready rest-cycle consolidation closes the captured patch",
            "no consolidated code-worker patch release gate covers the captured patch"
          ])
        })
      })
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      "code_worker_patch_integration: Code-worker patch integration is present but not release-ready: no ready rest-cycle consolidation closes the captured patch; no consolidated code-worker patch release gate covers the captured patch."
    ]));
    expect(readiness.next.artifactProducerPlan).toMatchObject({
      protocol: "omega-no-ui-artifact-producer-plan/v0",
      status: "blocked",
      requiredCount: 6,
      requiredOpenCount: 2,
      requiredSatisfiedCount: 4,
      requiredOpenCommandKeys: [
        "restCycleConsolidationCommand",
        "patchReleaseGateCommand"
      ],
      requiredSatisfiedCommandKeys: [
        "patchIntegrationWorkerCommand",
        "patchPolicyEvalCommand",
        "codeReviewCommand",
        "mergeReconciliationCommand"
      ],
      required: expect.arrayContaining([
        expect.objectContaining({
          commandKey: "patchIntegrationWorkerCommand",
          gateStatus: "failed",
          blocked: false,
          satisfied: true,
          action: "satisfied"
        }),
        expect.objectContaining({
          commandKey: "restCycleConsolidationCommand",
          gateStatus: "failed",
          blocked: true,
          satisfied: false,
          action: "run_required_command"
        })
      ])
    });
  });

  it("passes required code-worker patch lifecycle from consolidated gate proof", () => {
    const proof = prototypeProofWithPatchIntegration("patch-lifecycle-proof", true);
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-patch-lifecycle",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "patch-lifecycle-proof-record") } as unknown as JsonObject,
      requireCodeWorkerPatchIntegrationReady: true,
      requireCodeWorkerPatchLifecycleReady: true
    });

    expect(readiness.status).toBe("ready");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "code_worker_patch_integration",
        status: "passed",
        required: true,
        summary: "Code-worker patch integration is reviewed, merged, and consolidated with 1 captured patch.",
        evidenceRefs: expect.arrayContaining([
          "omega://delegated-work-artifact-records/prototype-rest-record",
          "omega://delegated-work-artifact-records/prototype-patch-release-gate-record"
        ]),
        metadata: expect.objectContaining({
          patchLifecycleRequired: true,
          restCycleConsolidations: 1,
          restCycleReady: true,
          patchReleaseGates: 1,
          patchReleaseGateConsolidated: true,
          restCycleRecordRefs: ["omega://delegated-work-artifact-records/prototype-rest-record"],
          patchReleaseGateRecordRefs: ["omega://delegated-work-artifact-records/prototype-patch-release-gate-record"],
          reasons: []
        })
      })
    ]));
    expect(summarizeOmegaNoUiPrototypeReadiness(readiness)).toMatchObject({
      codeWorker: {
        patchIntegration: {
          proof: expect.objectContaining({
            lifecycleRequired: true,
            restCycleConsolidations: 1,
            restCycleReady: true,
            patchReleaseGates: 1,
            patchReleaseGateConsolidated: true,
            complete: true
          })
        }
      }
    });
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual([]);
  });

  it("blocks required reviewed patch integration when the code-worker proof only proves session readiness", () => {
    const proof = prototypeProof("patch-missing-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-patch-missing",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "patch-missing-proof-record") } as unknown as JsonObject,
      requireCodeWorkerPatchIntegrationReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "code_worker_patch_integration",
        status: "failed",
        required: true,
        summary: expect.stringContaining("Code-worker patch integration is present but not release-ready"),
        metadata: expect.objectContaining({
          proofId: "patch-missing-proof",
          reasons: expect.arrayContaining([
            "patch integration status is missing",
            "patch integration did not pass",
            "no captured worker patch record",
            "patch policy eval is missing or not passed",
            "no approved code review covers the captured patch",
            "no merge reconciliation accepts the captured patch"
          ])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("code_worker_patch_integration: Code-worker patch integration is present but not release-ready")
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("code_worker_patch_integration: Code-worker patch integration is present but not release-ready")
    ]));
  });

  it("blocks malformed code-worker proof stubs before release handoff", () => {
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: {
        protocol: "omega-code-worker-prototype-proof/v0",
        proofId: "proof",
        status: "passed",
        passed: true,
        readinessStatus: "ready"
      },
      proofReleaseEvidence: {
        id: "delegated_work_artifact_proof",
        kind: "delegated_work_artifact",
        status: "passed",
        passed: true
      }
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "code_worker_proof",
        status: "failed",
        required: true
      })
    ]));
  });

  it("accepts continued official-run steps in benchmark run-chain receipts", () => {
    const dashboardId = "continued-official-run-dashboard";
    const proof = prototypeProof("continued-official-run-proof");
    const ladderRunChain = continuedScoreLadderRunChainReceipt(dashboardId);
    const ladderRunChainChain = ladderRunChain.chain as JsonObject;
    const ladderCycleRun = readyScoreLadderCycleRunReceipt(dashboardId);
    const scoreLoopRunChain = continuedScoreLoopRunChainReceipt(dashboardId);
    const scoreLoopRunChainChain = scoreLoopRunChain.chain as JsonObject;
    const scoreLoopCycleRun = readyScoreLoopCycleRunReceipt(dashboardId);
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "prototype-readiness-continued-official-run",
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "continued-official-run-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard(dashboardId),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan(dashboardId),
      benchmarkScoreLadderRunChainReceipt: ladderRunChain,
      benchmarkScoreLadderCycleRunReceipt: {
        ...ladderCycleRun,
        chain: {
          ...(ladderCycleRun.chain as JsonObject),
          receiptId: ladderRunChain.receiptId,
          status: ladderRunChainChain.status,
          executed: ladderRunChainChain.executed,
          stepCount: jsonObjectItems(ladderRunChainChain.steps).length,
          continuedAfterFailureStepIds: ladderRunChainChain.continuedAfterFailureStepIds,
          feedbackHandoff: ladderRunChain.feedbackHandoff
        }
      } as unknown as JsonObject,
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt(dashboardId),
      benchmarkScoreLoopRunChainReceipt: scoreLoopRunChain,
      benchmarkScoreLoopRepairChainReceipt: readyScoreLoopRepairChainReceipt(dashboardId),
      benchmarkScoreLoopRepairCycleRunReceipt: readyScoreLoopRepairCycleRunReceipt(dashboardId),
      benchmarkScoreLoopRepairCycleCompareReceipt: readyScoreLoopRepairCycleCompareReceipt(dashboardId),
      benchmarkScoreLoopCycleRunReceipt: {
        ...scoreLoopCycleRun,
        decision: scoreLoopRunChain.decision,
        chain: {
          ...(scoreLoopCycleRun.chain as JsonObject),
          receiptId: scoreLoopRunChain.receiptId,
          status: scoreLoopRunChainChain.status,
          executed: scoreLoopRunChainChain.executed,
          stepCount: jsonObjectItems(scoreLoopRunChainChain.steps).length
        }
      } as unknown as JsonObject,
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("ready");
    expect(readiness.blockers).toEqual([]);
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_score_ladder_run_chain_receipt",
        status: "passed",
        metadata: expect.objectContaining({
          chainStatus: "passed",
          stepContinued: 1,
          continuedAfterFailureStepIds: ["official-run"]
        })
      }),
      expect.objectContaining({
        id: "benchmark_score_loop_run_chain_receipt",
        status: "passed",
        metadata: expect.objectContaining({
          chainStatus: "passed",
          stepContinued: 1,
          continuedAfterFailureStepIds: ["official-run"]
        })
      })
    ]));
  });

  it("blocks delegated-work release evidence without a release evidence id", () => {
    const proof = prototypeProof("missing-evidence-id-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: {
        kind: "delegated_work_artifact",
        status: "passed",
        passed: true
      }
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "proof_release_evidence",
        status: "failed",
        required: true
      })
    ]));
  });

  it("blocks proof release evidence that points at a different code-worker proof", () => {
    const proof = prototypeProof("expected-proof");
    const otherProof = prototypeProof("other-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(otherProof, "other-proof-record") } as unknown as JsonObject
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.ready).toBe(false);
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "proof_release_evidence",
        status: "failed",
        summary: expect.stringContaining("does not match code-worker proof expected-proof"),
        metadata: expect.objectContaining({
          proofId: "other-proof",
          expectedProofId: "expected-proof"
        })
      })
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("does not match code-worker proof expected-proof")
    ]));
  });

  it("detects tampered ready packets whose fingerprint no longer matches content", () => {
    const proof = prototypeProof("tamper-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "tamper-proof-record") } as unknown as JsonObject
    });
    const tampered = {
      ...readiness,
      summary: "ready: forged summary after generation."
    };

    expect(isOmegaNoUiPrototypeReadiness(tampered)).toBe(true);
    expect(omegaNoUiPrototypeReadinessExpectedFingerprint(tampered)).not.toBe(readiness.fingerprint);
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(tampered)).toEqual(expect.arrayContaining([
      expect.stringContaining("fingerprint: Packet fingerprint")
    ]));
  });

  it("rejects fingerprint-valid packets whose summary no longer matches declared state", () => {
    const proof = prototypeProof("summary-forgery-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "summary-forgery-proof-record") } as unknown as JsonObject
    });
    const forged = {
      ...readiness,
      summary: "ready: forged replay summary."
    };
    const fingerprintValid = {
      ...forged,
      fingerprint: omegaNoUiPrototypeReadinessExpectedFingerprint(forged)
    };

    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(fingerprintValid)).toEqual(expect.arrayContaining([
      expect.stringContaining("summary: Packet summary does not match declared readiness state")
    ]));
  });

  it("rejects fingerprint-valid packets whose blockers omit required gate blockers", () => {
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "missing-blockers-readiness"
    });
    const forged = {
      ...readiness,
      blockers: []
    };
    const fingerprintValid = {
      ...forged,
      fingerprint: omegaNoUiPrototypeReadinessExpectedFingerprint(forged)
    };

    expect(readiness.status).toBe("blocked");
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(fingerprintValid)).toEqual(expect.arrayContaining([
      expect.stringContaining("blockers: Packet blockers missing required blocker \"code_worker_proof: Missing omega-code-worker-prototype-proof/v0 readiness proof."),
      expect.stringContaining("blockers: Packet blockers missing required blocker \"proof_release_evidence: Missing release-importable delegated_work_artifact evidence for the code-worker proof.")
    ]));
  });

  it("rejects fingerprint-valid packets whose evidence refs omit gate evidence refs", () => {
    const proof = prototypeProof("evidence-ref-forgery-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "evidence-ref-forgery-proof-record") } as unknown as JsonObject
    });
    const forged = {
      ...readiness,
      evidenceRefs: []
    };
    const fingerprintValid = {
      ...forged,
      fingerprint: omegaNoUiPrototypeReadinessExpectedFingerprint(forged)
    };

    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(fingerprintValid)).toEqual(expect.arrayContaining([
      expect.stringContaining("evidence_refs: Packet evidenceRefs missing gate evidence ref omega://agent-mailbox-sessions/omega-code-worker-continuity"),
      expect.stringContaining("evidence_refs: Packet evidenceRefs missing gate evidence ref omega://delegated-work-artifact-records/evidence-ref-forgery-proof-record")
    ]));
  });

  it("rejects fingerprint-valid packets whose code-worker proof no longer recomputes ready", () => {
    const proof = prototypeProof("semantic-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "semantic-proof-record") } as unknown as JsonObject
    });
    const blockedProof = createOmegaCodeWorkerPrototypeProof({
      proofId: "semantic-proof",
      generatedAt: "2026-06-04T12:00:00.000Z",
      status: "blocked",
      passed: false,
      readinessStatus: "blocked",
      baseDir: "/workspace/omega",
      storePath: "/workspace/omega/.omega/delegated-work.json",
      mailboxStorePath: "/workspace/omega/.omega/agent-mailboxes.json",
      sessionId: "omega-code-worker-continuity",
      gates: {
        hasInteractiveSession: true,
        hasEval: false,
        evalPassed: false,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      },
      blockers: ["Missing session eval."]
    });
    const forged = {
      ...readiness,
      codeWorkerProof: blockedProof as unknown as JsonObject
    };
    const fingerprintValid = {
      ...forged,
      fingerprint: omegaNoUiPrototypeReadinessExpectedFingerprint(forged)
    };

    expect(fingerprintValid.fingerprint).not.toBe(readiness.fingerprint);
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(fingerprintValid)).toEqual(expect.arrayContaining([
      "code_worker_proof: Code-worker proof is present but not passed and ready."
    ]));
  });

  it("rejects fingerprint-valid packets whose required benchmark dashboard is forged", () => {
    const proof = prototypeProof("semantic-benchmark-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "semantic-benchmark-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("terminal-bench-dashboard"),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("terminal-bench-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("terminal-bench-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("terminal-bench-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("terminal-bench-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("terminal-bench-dashboard"),
      requireBenchmarkReady: true
    });
    const forged = {
      ...readiness,
      benchmarkDashboard: {
        status: "ready"
      } as unknown as JsonObject
    };
    const fingerprintValid = {
      ...forged,
      fingerprint: omegaNoUiPrototypeReadinessExpectedFingerprint(forged)
    };

    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(fingerprintValid)).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark_readiness: Benchmark dashboard is present but not release-ready")
    ]));
  });

  it("rejects ready benchmark dashboards that omit bridge-verification proof coverage", () => {
    const proof = prototypeProof("semantic-bridge-proof");
    const { official, ...dashboardBase } = readyBenchmarkDashboard("missing-bridge-dashboard");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "semantic-bridge-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: {
        ...dashboardBase,
        official: {
          ...(official as JsonObject),
          bridgeVerification: undefined
        }
      } as unknown as JsonObject,
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("missing-bridge-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("missing-bridge-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("missing-bridge-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("missing-bridge-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("missing-bridge-dashboard"),
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_readiness",
        status: "failed",
        metadata: expect.objectContaining({
          reasons: expect.arrayContaining(["missing bridge-verification proof summary"])
        })
      })
    ]));
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      expect.stringContaining("missing bridge-verification proof summary")
    ]));
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("missing bridge-verification proof summary")
    ]));
  });

  it("rejects leaderboard benchmark dashboards that have bridge packets without executed-command proof", () => {
    const proof = prototypeProof("semantic-bridge-executed-command-proof");
    const readyDashboard = readyBenchmarkDashboard("missing-executed-command-dashboard");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "semantic-bridge-executed-command-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: {
        ...readyDashboard,
        official: {
          ...(readyDashboard.official as JsonObject),
          bridgeVerification: {
            ...((readyDashboard.official as JsonObject).bridgeVerification as JsonObject),
            executedCommandMatched: 0,
            executedCommandMissing: 10,
            executedCommandFailed: 0
          }
        },
        scoring: {
          ...(readyDashboard.scoring as JsonObject),
          bridgeExecutedCommandComplete: false,
          blockers: ["Bridge executed-command proof is incomplete."],
          nextAction: "Rerun bridge verification from code-worker terminal.exec results so every trial has matched executed-command proof."
        }
      } as unknown as JsonObject,
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("missing-executed-command-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("missing-executed-command-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("missing-executed-command-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("missing-executed-command-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("missing-executed-command-dashboard"),
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_readiness",
        status: "failed",
        summary: expect.stringContaining("bridge executed-command proof"),
        metadata: expect.objectContaining({
          bridgeVerificationExecutedCommandMatched: 0,
          bridgeVerificationExecutedCommandMissing: 10,
          bridgeVerificationExecutedCommandFailed: 0,
          scoringBridgeExecutedCommandComplete: false,
          reasons: expect.arrayContaining([
            "10 bridge executed-command proofs missing",
            "benchmark scoring bridge executed-command proof is incomplete",
            "benchmark scoring blocker: Bridge executed-command proof is incomplete."
          ])
        })
      })
    ]));
    expect(summarizeOmegaNoUiPrototypeReadiness(readiness)).toMatchObject({
      benchmark: {
        gateStatus: "failed",
        bridgeVerification: {
          executedCommand: {
            matched: 0,
            missing: 10,
            failed: 0,
            total: 10,
            complete: false
          }
        },
        scoring: {
          bridgeExecutedCommandComplete: false
        }
      }
    });
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("10 bridge executed-command proofs missing"),
      expect.stringContaining("benchmark scoring bridge executed-command proof is incomplete")
    ]));
  });

  it("rejects ready-looking benchmark dashboards whose bridge retry policy failed closed", () => {
    const proof = prototypeProof("semantic-bridge-retry-policy-proof");
    const readyDashboard = readyBenchmarkDashboard("retry-policy-dashboard");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "semantic-bridge-retry-policy-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: {
        ...readyDashboard,
        official: {
          ...(readyDashboard.official as JsonObject),
          bridgeVerification: {
            ...((readyDashboard.official as JsonObject).bridgeVerification as JsonObject),
            retryPolicyTrials: 2,
            retryPolicyPlanCount: 4,
            retryPolicyRetriesUsed: 2,
            retryPolicyExhausted: 1,
            retryPolicyIntegrityBlocked: 1,
            retryPolicyZeroBudgetBlocked: 0
          }
        }
      } as unknown as JsonObject,
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("retry-policy-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("retry-policy-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("retry-policy-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("retry-policy-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("retry-policy-dashboard"),
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_readiness",
        status: "failed",
        summary: expect.stringContaining("bridge retry policy failed closed"),
        metadata: expect.objectContaining({
          bridgeVerificationRetryPolicyTrials: 2,
          bridgeVerificationRetryPolicyPlanCount: 4,
          bridgeVerificationRetryPolicyRetriesUsed: 2,
          bridgeVerificationRetryPolicyExhausted: 1,
          bridgeVerificationRetryPolicyIntegrityBlocked: 1,
          bridgeVerificationRetryPolicyZeroBudgetBlocked: 0,
          reasons: expect.arrayContaining([
            "bridge retry policy failed closed: exhausted=1 integrity_blocked=1 zero_budget=0"
          ])
        })
      })
    ]));
    expect(summarizeOmegaNoUiPrototypeReadiness(readiness)).toMatchObject({
      benchmark: {
        gateStatus: "failed",
        bridgeVerification: {
          retryPolicy: {
            trials: 2,
            planCount: 4,
            retriesUsed: 2,
            exhausted: 1,
            integrityBlocked: 1,
            zeroBudgetBlocked: 0,
            failClosed: 2
          }
        }
      }
    });
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("bridge retry policy failed closed: exhausted=1 integrity_blocked=1 zero_budget=0")
    ]));
  });

  it("rejects ready-looking benchmark dashboards whose scoring target still needs attention", () => {
    const proof = prototypeProof("semantic-scoring-proof");
    const readyDashboard = readyBenchmarkDashboard("scoring-gap-dashboard");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "semantic-scoring-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: {
        ...readyDashboard,
        scoring: {
          ...(readyDashboard.scoring as JsonObject),
          status: "attention_required",
          bestScore: 0.42,
          gatePassed: false,
          gapToRequired: 0.38,
          blockers: ["pass@5 0.4200 is below required 0.8000."],
          nextAction: "Use attempt feedback, repair proofs, and strategy diversification before broadening the next official run."
        }
      } as unknown as JsonObject,
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("scoring-gap-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("scoring-gap-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("scoring-gap-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("scoring-gap-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("scoring-gap-dashboard"),
      requireBenchmarkReady: true
    });

    expect(readiness.status).toBe("blocked");
    expect(readiness.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark_readiness",
        status: "failed",
        metadata: expect.objectContaining({
          scoringStatus: "attention_required",
          scoringMetric: "pass@5",
          scoringBestScore: 0.42,
          scoringRequiredScore: 0.8,
          scoringGapToRequired: 0.38,
          scoringGatePassed: false,
          scoringBlockers: ["pass@5 0.4200 is below required 0.8000."],
          reasons: expect.arrayContaining([
            "benchmark scoring status is attention_required",
            "benchmark scoring gate is not passed",
            "benchmark scoring blocker: pass@5 0.4200 is below required 0.8000.",
            "benchmark scoring pass@5 0.4200 is below required 0.8000"
          ])
        })
      })
    ]));
    expect(summarizeOmegaNoUiPrototypeReadiness(readiness)).toMatchObject({
      benchmark: {
        scoring: {
          status: "attention_required",
          metric: "pass@5",
          bestScore: 0.42,
          requiredScore: 0.8,
          gapToRequired: 0.38,
          gatePassed: false,
          blockers: ["pass@5 0.4200 is below required 0.8000."],
          nextAction: "Use attempt feedback, repair proofs, and strategy diversification before broadening the next official run."
        }
      }
    });
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual(expect.arrayContaining([
      expect.stringContaining("benchmark scoring status is attention_required")
    ]));
  });

  it("rejects fingerprint-valid packets whose declared gates disagree with recomputed gates", () => {
    const proof = prototypeProof("declared-gate-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "declared-gate-proof-record") } as unknown as JsonObject,
      benchmarkDashboard: readyBenchmarkDashboard("declared-gate-dashboard"),
      benchmarkTop5PriorityPlan: readyBenchmarkTop5PriorityPlan("declared-gate-dashboard"),
      benchmarkScoreLadderRunChainReceipt: readyScoreLadderRunChainReceipt("declared-gate-dashboard"),
      benchmarkScoreLadderCycleRunReceipt: readyScoreLadderCycleRunReceipt("declared-gate-dashboard"),
      benchmarkScoreLoopRunNextReceipt: readyScoreLoopRunNextReceipt("declared-gate-dashboard"),
      benchmarkScoreLoopRunChainReceipt: readyScoreLoopRunChainReceipt("declared-gate-dashboard"),
      benchmarkScoreLoopRepairChainReceipt: readyScoreLoopRepairChainReceipt("declared-gate-dashboard"),
      benchmarkScoreLoopRepairCycleRunReceipt: readyScoreLoopRepairCycleRunReceipt("declared-gate-dashboard"),
      benchmarkScoreLoopRepairCycleCompareReceipt: readyScoreLoopRepairCycleCompareReceipt("declared-gate-dashboard"),
      benchmarkScoreLoopCycleRunReceipt: readyScoreLoopCycleRunReceipt("declared-gate-dashboard"),
      requireBenchmarkReady: true
    });
    const forged = {
      ...readiness,
      gates: readiness.gates.map((gate) =>
        gate.id === "benchmark_readiness"
          ? { ...gate, status: "failed" as const, summary: "Forged benchmark failure that no longer matches embedded dashboard." }
          : gate
      )
    };
    const fingerprintValid = {
      ...forged,
      fingerprint: omegaNoUiPrototypeReadinessExpectedFingerprint(forged)
    };

    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(fingerprintValid)).toEqual(expect.arrayContaining([
      "readiness_state: Packet status ready does not match declared-gate status blocked.",
      "readiness_state: Packet ready true does not match declared-gate ready false.",
      "gate.benchmark_readiness: Packet gate summary does not match recomputed summary.",
      "gate.benchmark_readiness: Packet gate status failed does not match recomputed status passed."
    ]));
  });

  it("rejects fingerprint-valid packets whose declared gate summary is forged", () => {
    const proof = prototypeProof("declared-summary-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "declared-summary-proof-record") } as unknown as JsonObject
    });
    const forged = {
      ...readiness,
      gates: readiness.gates.map((gate) =>
        gate.id === "code_worker_proof"
          ? { ...gate, summary: "Forged proof gate summary." }
          : gate
      )
    };
    const fingerprintValid = {
      ...forged,
      fingerprint: omegaNoUiPrototypeReadinessExpectedFingerprint(forged)
    };

    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(fingerprintValid)).toEqual(expect.arrayContaining([
      "gate.code_worker_proof: Packet gate summary does not match recomputed summary."
    ]));
  });

  it("requires code-worker proof semantics even if a packet declares that gate optional", () => {
    const proof = prototypeProof("optional-forged-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "optional-forged-proof-record") } as unknown as JsonObject
    });
    const { codeWorkerProof: _omittedCodeWorkerProof, ...readinessWithoutProof } = readiness;
    const forged = {
      ...readinessWithoutProof,
      gates: readiness.gates.map((gate) =>
        gate.id === "code_worker_proof"
          ? { ...gate, required: false, status: "not_required" as const, summary: "Forged optional code-worker proof." }
          : gate
      )
    };
    const fingerprintValid = {
      ...forged,
      fingerprint: omegaNoUiPrototypeReadinessExpectedFingerprint(forged as typeof readiness)
    };

    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(fingerprintValid as typeof readiness)).toEqual(expect.arrayContaining([
      "code_worker_proof: Missing omega-code-worker-prototype-proof/v0 readiness proof.",
      "gate.code_worker_proof: Packet gate required false does not match recomputed required true.",
      "gate.code_worker_proof: Packet gate status not_required does not match recomputed status missing."
    ]));
  });

  it("enforces caller-required strict no-UI prototype gates over a base-ready packet", () => {
    const proof = prototypeProof("caller-strict-proof");
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      codeWorkerProof: proof as unknown as JsonObject,
      proofReleaseEvidence: { releaseEvidence: prototypeReleaseEvidence(proof, "caller-strict-proof-record") } as unknown as JsonObject
    });

    expect(readiness.ready).toBe(true);
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness)).toEqual([]);
    expect(omegaNoUiPrototypeReadinessConsistencyBlockers(readiness, {
      requireNoUiPrototypeReady: true
    })).toEqual(expect.arrayContaining([
      "readiness_state: Packet status ready does not match recomputed status blocked.",
      "readiness_state: Packet ready true does not match recomputed ready false.",
      expect.stringContaining("code_worker_patch_integration: Code-worker patch integration is present but not release-ready"),
      "code_worker_repl_session: Missing saved code-worker REPL session evidence.",
      "benchmark_readiness: Missing benchmark readiness dashboard.",
      "benchmark_top5_priority_plan: Missing Terminal-Bench top-5 priority plan.",
      "benchmark_score_ladder_run_chain_receipt: Missing Terminal-Bench score-ladder run-chain receipt.",
      "benchmark_score_ladder_cycle_run_receipt: Missing Terminal-Bench score-ladder cycle-run receipt.",
      "benchmark_score_loop_run_next_receipt: Missing Terminal-Bench score-loop run-next receipt.",
      "benchmark_score_loop_run_chain_receipt: Missing Terminal-Bench score-loop run-chain receipt.",
      "benchmark_score_loop_repair_chain_receipt: Missing Terminal-Bench score-loop repair-chain receipt.",
      "benchmark_score_loop_repair_cycle_run_receipt: Missing Terminal-Bench score-loop repair-cycle-run receipt.",
      "benchmark_score_loop_repair_cycle_compare_receipt: Missing Terminal-Bench score-loop repair-cycle compare receipt.",
      "benchmark_score_loop_cycle_run_receipt: Missing Terminal-Bench score-loop cycle-run receipt.",
      "realtime_speech_bootstrap: Missing redacted omega-serve-speech-provider/v0 bootstrap config.",
      "speech_provider_conformance: Missing redacted omega-serve-speech-provider-conformance/v0 report.",
      "agent_orchestration_receipt: Missing omega-agent-orchestration-receipt/v0 team closure receipt.",
      "delegated_work_dispatch_run_eval: Missing omega-delegated-work-dispatch-run-eval/v0 team execution eval.",
      "delegated_worker_supervisor_pool_eval: Missing omega-delegated-worker-supervisor-pool-eval/v0 supervisor pool eval.",
      "worker_recovery_execution: Missing omega-worker-recovery-execution/v0 crash-recovery execution receipt."
    ]));
  });
});

function prototypeProof(proofId: string): ReturnType<typeof createOmegaCodeWorkerPrototypeProof> {
  return createOmegaCodeWorkerPrototypeProof({
    proofId,
    generatedAt: "2026-06-04T12:00:00.000Z",
    status: "passed",
    readinessStatus: "ready",
    baseDir: "/workspace/omega",
    storePath: "/workspace/omega/.omega/delegated-work.json",
    mailboxStorePath: "/workspace/omega/.omega/agent-mailboxes.json",
    sessionId: "omega-code-worker-continuity",
    gates: {
      hasInteractiveSession: true,
      hasEval: true,
      evalPassed: true,
      noPendingMailboxDeliveries: true,
      noUnresolvedWorkerAsks: true
    },
    evidenceRefs: ["omega://agent-mailbox-sessions/omega-code-worker-continuity"]
  });
}

function readySpeechProviderConformance(providerId: string): JsonObject {
  return {
    protocol: "omega-serve-speech-provider-conformance/v0",
    providerId,
    kind: "audio-compatible",
    status: "passed",
    ready: true,
    checkedAt: "2026-06-04T12:01:00.000Z",
    bootstrap: {
      protocol: "omega-serve-speech-provider/v0",
      providerId,
      kind: "audio-compatible",
      credentialRef: "OMEGA_SPEECH_API_KEY",
      credentialAvailable: true,
      bufferedStreaming: true
    },
    gates: [
      {
        id: "bootstrap_protocol",
        label: "Bootstrap Protocol",
        status: "passed",
        summary: "Speech provider bootstrap uses the expected protocol."
      },
      {
        id: "audio_text_modalities",
        label: "Audio/Text Modalities",
        status: "passed",
        summary: "Speech provider declares both audio and text modality support."
      },
      {
        id: "credential_available",
        label: "Credential Availability",
        status: "passed",
        summary: "Credential env ref OMEGA_SPEECH_API_KEY is present."
      },
      {
        id: "streaming_transcription",
        label: "Streaming Transcription",
        status: "passed",
        summary: "Speech provider exposes streaming transcription for live media-frame input."
      },
      {
        id: "media_frame_audio_stream",
        label: "Media-Frame Audio Stream",
        status: "passed",
        summary: "Speech provider can consume async audio chunks from realtime media frames."
      },
      {
        id: "streaming_synthesis",
        label: "Streaming Synthesis",
        status: "passed",
        summary: "Speech provider exposes streaming synthesis for low-latency audio output."
      },
      {
        id: "live_synthesis_smoke",
        label: "Live Synthesis Smoke",
        status: "skipped",
        summary: "Live synthesis smoke was not requested."
      },
      {
        id: "live_transcription_smoke",
        label: "Live Transcription Smoke",
        status: "skipped",
        summary: "Live transcription smoke was not requested."
      },
      {
        id: "no_secret_output",
        label: "No Secret Output",
        status: "passed",
        summary: "Conformance output does not contain configured forbidden secret substrings."
      }
    ],
    summary: `Speech provider ${providerId} passed realtime speech conformance.`,
    liveSmoke: {
      enabled: false
    }
  };
}

function prototypeProofWithPatchIntegration(
  proofId: string,
  includeLifecycle = false
): ReturnType<typeof createOmegaCodeWorkerPrototypeProof> {
  const lifecycleEvidenceRefs = includeLifecycle
    ? [
        "omega://delegated-work-artifact-records/prototype-rest-record",
        "omega://delegated-work-artifact-records/prototype-patch-release-gate-record"
      ]
    : [];
  return createOmegaCodeWorkerPrototypeProof({
    proofId,
    generatedAt: "2026-06-04T12:00:00.000Z",
    status: "passed",
    readinessStatus: "ready",
    baseDir: "/workspace/omega",
    storePath: "/workspace/omega/.omega/delegated-work.json",
    mailboxStorePath: "/workspace/omega/.omega/agent-mailboxes.json",
    sessionId: "omega-code-worker-continuity",
    gates: {
      hasInteractiveSession: true,
      hasEval: true,
      evalPassed: true,
      noPendingMailboxDeliveries: true,
      noUnresolvedWorkerAsks: true,
      patchIntegrationRequired: true,
      ...(includeLifecycle ? { patchLifecycleRequired: true } : {}),
      patchIntegrationStatus: "passed",
      patchIntegrationPassed: true,
      patchCaptures: 1,
      patchPolicyPassed: true,
      codeReviewApproved: true,
      mergeAcceptedPatch: true,
      ...(includeLifecycle
        ? {
            restCycleReady: true,
            patchReleaseGateConsolidated: true
          }
        : {}),
      patchIntegration: {
        required: true,
        ...(includeLifecycle ? { lifecycleRequired: true } : {}),
        status: "passed",
        passed: true,
        patchCaptures: 1,
        capturedPatchRecordRefs: ["omega://delegated-work-artifact-records/prototype-patch-record"],
        patchPolicyEvals: 1,
        patchPolicyRecordRefs: ["omega://delegated-work-artifact-records/prototype-patch-policy-record"],
        patchPolicyPassed: true,
        codeReviewReceipts: 1,
        codeReviewRecordRefs: ["omega://delegated-work-artifact-records/prototype-review-record"],
        reviewApproved: true,
        mergeReceipts: 1,
        mergeRecordRefs: ["omega://delegated-work-artifact-records/prototype-merge-record"],
        mergeAcceptedPatch: true,
        ...(includeLifecycle
          ? {
              restCycleConsolidations: 1,
              restCycleReady: true,
              patchReleaseGates: 1,
              patchReleaseGateConsolidated: true,
              restCycleRecordRefs: ["omega://delegated-work-artifact-records/prototype-rest-record"],
              patchReleaseGateRecordRefs: ["omega://delegated-work-artifact-records/prototype-patch-release-gate-record"]
            }
          : {}),
        evidenceRefs: [
          "omega://delegated-work-artifact-records/prototype-patch-record",
          "omega://delegated-work-artifact-records/prototype-patch-policy-record",
          "omega://delegated-work-artifact-records/prototype-review-record",
          "omega://delegated-work-artifact-records/prototype-merge-record",
          ...lifecycleEvidenceRefs
        ],
        blockers: []
      }
    },
    evidenceRefs: [
      "omega://agent-mailbox-sessions/omega-code-worker-continuity",
      "omega://delegated-work-artifact-records/prototype-patch-record",
      "omega://delegated-work-artifact-records/prototype-patch-policy-record",
      "omega://delegated-work-artifact-records/prototype-review-record",
      "omega://delegated-work-artifact-records/prototype-merge-record",
      ...lifecycleEvidenceRefs
    ]
  });
}

function prototypeReleaseEvidence(
  proof: ReturnType<typeof createOmegaCodeWorkerPrototypeProof>,
  recordId: string
): ReturnType<typeof agentReleaseDelegatedWorkArtifactRecordToEvidence> {
  return agentReleaseDelegatedWorkArtifactRecordToEvidence(createOmegaDelegatedWorkArtifactRecord({
    id: recordId,
    artifact: proof,
    source: "test"
  }));
}

function readyAgentOrchestrationReceipt(receiptId: string): JsonObject {
  return {
    protocol: "omega-agent-orchestration-receipt/v0",
    receiptId,
    planId: "prototype-team-plan",
    fingerprint: "prototype-team-receipt-fingerprint",
    generatedAt: "2026-06-04T12:04:00.000Z",
    status: "ready",
    objective: "Close no-UI prototype team work with review, merge, and consolidation.",
    traceId: "prototype-team-trace",
    conversationId: "prototype-team-session",
    gates: [
      {
        phase: "review",
        status: "passed",
        summary: "Review evidence covers required work.",
        evidenceRefs: ["omega://agent-orchestration-receipts/prototype-team-receipt-review"]
      },
      {
        phase: "integrate",
        status: "passed",
        summary: "Merge evidence covers required work.",
        evidenceRefs: ["omega://agent-orchestration-receipts/prototype-team-receipt-merge"]
      }
    ],
    issues: [],
    metrics: {
      participantCount: 4,
      requiredParticipantCount: 3,
      workItemCount: 2,
      delegatedWorkItems: 2,
      completedWorkItems: 2,
      failedWorkItems: 0,
      reviewedWorkItems: 2,
      mergedWorkItems: 2,
      consolidatedWorkItems: 2,
      contextLeaseCount: 2,
      commitmentCount: 2,
      fulfilledCommitments: 2,
      openCommitments: 0,
      dependencyViolations: 0,
      expectedEvidenceRefs: 2,
      observedEvidenceRefs: 4
    },
    evidenceRefs: [
      "omega://runtime-sessions/prototype-team-session",
      "omega://agent-orchestration-receipts/prototype-team-receipt-review",
      "omega://agent-orchestration-receipts/prototype-team-receipt-merge"
    ],
    nextActions: []
  };
}

function readyDispatchRunEval(evalId: string): JsonObject {
  return {
    protocol: "omega-delegated-work-dispatch-run-eval/v0",
    evalId,
    fingerprint: `${evalId}-fingerprint`,
    evaluatedAt: "2026-06-04T12:06:00.000Z",
    status: "passed",
    score: 1,
    receiptId: "prototype-dispatch-run-receipt",
    planId: "prototype-native-team-plan",
    sessionId: "prototype-native-team-session",
    dispatchRunRecordId: "prototype-dispatch-run-record",
    dispatchRunRecordRef: "omega://delegated-work-artifact-records/prototype-dispatch-run-record",
    metrics: {
      dispatched: 2,
      processed: 2,
      acknowledged: 2,
      pending: 0,
      failed: 0,
      workers: 2,
      workerFailures: 0,
      patchCaptures: 2,
      patchFilesChanged: 3,
      patchInsertions: 24,
      patchDeletions: 4,
      patchBinaryFiles: 0,
      patchCaptureRate: 1,
      completionRate: 1,
      acknowledgementRate: 1,
      nonFailureRate: 1,
      evidenceCoverageRate: 1
    },
    findings: [],
    evidenceRefs: [
      "omega://delegated-work-artifact-records/prototype-dispatch-run-record",
      "omega://delegated-work-artifact-records/prototype-worker-impl-record",
      "omega://delegated-work-artifact-records/prototype-worker-review-record"
    ],
    metadata: {
      workerExecutor: "native_code_worker"
    },
    summary: "Dispatch run eval passed."
  };
}

function readyWorkerSupervisorPoolEval(evalId: string): JsonObject {
  return {
    protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
    evalId,
    fingerprint: `${evalId}-fingerprint`,
    evaluatedAt: "2026-06-04T12:07:00.000Z",
    status: "passed",
    score: 1,
    receiptId: "prototype-worker-pool-receipt",
    poolId: "prototype-native-code-worker-pool",
    planId: "prototype-native-team-plan",
    sessionId: "prototype-native-team-session",
    supervisorPoolRecordId: "prototype-worker-pool-record",
    supervisorPoolRecordRef: "omega://delegated-work-artifact-records/prototype-worker-pool-record",
    metrics: {
      workers: 2,
      readyWorkers: 2,
      blockedWorkers: 0,
      dispatched: 2,
      processed: 2,
      acknowledged: 2,
      failed: 0,
      retried: 0,
      completionRate: 1,
      acknowledgementRate: 1,
      evidenceCoverageRate: 1,
      retryRate: 0,
      averageAttemptsPerWorker: 1,
      recoveredWorkers: 0,
      recoveryRate: 0
    },
    findings: [],
    evidenceRefs: [
      "omega://delegated-work-artifact-records/prototype-worker-pool-record",
      "omega://delegated-work-artifact-records/prototype-worker-impl-record",
      "omega://delegated-work-artifact-records/prototype-worker-review-record"
    ],
    metadata: {
      workerExecutor: "native_code_worker"
    },
    summary: "Worker supervisor pool eval passed."
  };
}

function readyWorkerRecoveryExecution(executionId: string): JsonObject {
  return {
    protocol: "omega-worker-recovery-execution/v0",
    executionId,
    fingerprint: `${executionId}-fingerprint`,
    at: "2026-06-04T12:08:00.000Z",
    planId: "prototype-worker-recovery-plan",
    planFingerprint: "prototype-worker-recovery-plan-fingerprint",
    counts: {
      resumed: 0,
      restarted: 1,
      needsInput: 0,
      terminal: 0,
      transitionsApplied: 1,
      redelivered: 1,
      alreadyRedelivered: 0,
      missing: 0
    },
    redeliveries: [
      {
        deliveryId: "prototype-stale-delivery",
        outcome: "redelivered",
        redeliveryId: "prototype-redelivery",
        reason: "re-delivered orphaned work"
      }
    ],
    sessionOutcomes: [
      {
        sessionId: "prototype-native-team-session",
        decision: "restart",
        applied: true
      }
    ],
    reasons: [
      "applied recovery plan prototype-worker-recovery-plan: 0 resumed, 1 restarted, 0 needs-input, 0 terminal"
    ]
  };
}

function readyBenchmarkDashboard(id: string): JsonObject {
  return {
    id,
    generatedAt: "2026-06-04T12:03:00.000Z",
    status: "ready",
    reasons: [],
    recommendations: [],
    official: {
      evidenceCount: 1,
      totalTrials: 10,
      resolvedTrials: 10,
      unresolvedTrials: 0,
      bestAccuracy: 1,
      latestAccuracy: 1,
      leaderboardCompatibleRuns: 1,
      publicSubsetRuns: 0,
      bridgeVerification: {
        passed: 10,
        failed: 0,
        missing: 0,
        executedCommandMatched: 10,
        executedCommandMissing: 0,
        executedCommandFailed: 0,
        retryPolicyTrials: 0,
        retryPolicyPlanCount: 0,
        retryPolicyRetriesUsed: 0,
        retryPolicyExhausted: 0,
        retryPolicyIntegrityBlocked: 0,
        retryPolicyZeroBudgetBlocked: 0,
        assetGroundingExpectedTrials: 10,
        assetGroundingMatchedTrials: 10,
        assetGroundingMissingTrials: 0,
        assetGroundingExpectedTokens: 10,
        assetGroundingMatchedTokens: 10,
        assetGroundingMissingTokens: 0,
        progressTrials: 10,
        progressProcessRetries: 2,
        progressAttemptTimeouts: 1,
        progressBridgeRetries: 1,
        progressDone: 10,
        progressFailed: 0
      },
      datasets: ["terminal-bench@2.0"],
      runKinds: {
        leaderboard: 1
      }
    },
    gates: {
      total: 1,
      passed: 1,
      failed: 0,
      presetCounts: {
        "leaderboard-top5": 1
      },
      failedReasons: []
    },
    scoring: {
      targetPresetId: "leaderboard-top5",
      targetScope: "leaderboard",
      metric: "pass@5",
      currentScore: 1,
      bestScore: 1,
      requiredScore: 0.8,
      gapToRequired: 0,
      status: "ready",
      gateAttached: true,
      gatePassed: true,
      leaderboardCompatible: true,
      datasetPinned: true,
      bridgeVerificationComplete: true,
      bridgeExecutedCommandComplete: true,
      unresolvedTrials: 0,
      blockers: [],
      nextAction: "Attach this dashboard, official evidence, and benchmark gate to release proof."
    },
    repairs: {
      total: 0,
      passed: 0,
      failed: 0,
      error: 0,
      failureCategoryCounts: {}
    },
    checkpoints: {
      total: 0,
      resumable: 0,
      withWorkspaceSnapshots: 0
    },
    snapshots: {
      total: 0,
      fileCount: 0,
      skippedCount: 0,
      totalBytes: 0
    },
    scheduledRuns: {
      total: 0,
      skipped: 0,
      planned: 0,
      started: 0,
      completed: 0,
      failed: 0,
      due: 0,
      presetCounts: {},
      dueReasonCounts: {}
    },
    harborRepairProofs: {
      total: 0,
      passed: 0,
      ready: 0,
      failed: 0,
      blocked: 0,
      failedReasons: [],
      safeRuntimeRequired: 0,
      missingSafeRuntime: 0
    }
  };
}

function readyBenchmarkTop5PriorityPlan(id: string): JsonObject {
  const nextCommand = `omega bench score-loop-next /workspace/omega/.omega/${id}.score-loop.json --check --json`;
  const priority = {
    rank: 1,
    id: `${id}-priority-1`,
    module: "repair-lane-throughput",
    title: "Close the next Terminal-Bench repair lane",
    urgency: "critical",
    priorityScore: 100,
    reason: "Top-5 progress depends on turning score-loop repair evidence into repeated executed improvements before any UI work.",
    blockerCount: 0,
    evidenceRefs: [`omega://terminal-bench/score-loop/${id}-score-loop`],
    recommendedCommands: [nextCommand],
    exitEvidence: ["updated score-loop receipt and refreshed benchmark dashboard"],
    nonGoals: ["do not start UI before the no-UI benchmark proof is usable"]
  };
  return {
    protocol: "omega-terminal-bench-top5-priority-plan/v0",
    planId: `${id}-top5-priority-plan`,
    fingerprint: `${id}-top5-priority-plan-fingerprint`,
    createdAt: "2026-06-04T12:03:30.000Z",
    scoreLoop: {
      planId: `${id}-score-loop`,
      fingerprint: `${id}-score-loop-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-loop.json`,
      decisionAction: "repair",
      decisionCommandAvailable: true
    },
    target: {
      presetId: "leaderboard-top5",
      metric: "pass@5",
      requiredScore: 0.8,
      latestScore: 1,
      bestScore: 1,
      gapToRequired: 0,
      metricAvailable: true
    },
    firstMilestone: {
      id: "terminal-bench-top5-no-ui",
      summary: "Ship the no-UI prototype toward Terminal-Bench top-5 before UI work.",
      uiDeferred: true
    },
    priorities: [priority],
    selectedPriority: priority,
    nextCommand,
    nextActions: ["Run the selected repair-lane-throughput command and feed the result back into the score loop."],
    integrity: {
      benchmarkPrivate: true,
      instructionsRedacted: true,
      rawTrialInstructionImported: false,
      promotionAllowed: false,
      antiLeakNotes: ["Priority plans rank modules from redacted benchmark metadata only."]
    },
    summary: "Terminal-Bench top-5 remains the first no-UI milestone."
  };
}

function readyBenchmarkTop5PriorityRunNextReceipt(id: string): JsonObject {
  const priorityPlan = readyBenchmarkTop5PriorityPlan(id);
  const selectedPriority = priorityPlan.selectedPriority as JsonObject;
  const nextCommand = String(priorityPlan.nextCommand);
  const argv = nextCommand.split(" ");
  return {
    protocol: "omega-terminal-bench-top5-priority-run-next/v0",
    receiptId: `${id}-top5-priority-run-next-receipt`,
    fingerprint: `${id}-top5-priority-run-next-fingerprint`,
    createdAt: "2026-06-04T12:03:45.000Z",
    priorityPlan: {
      planId: priorityPlan.planId,
      fingerprint: priorityPlan.fingerprint,
      path: `/workspace/omega/.omega/${id}.top5-priority-plan.json`
    },
    scoreLoop: priorityPlan.scoreLoop,
    selectedPriority: {
      id: selectedPriority.id,
      module: selectedPriority.module,
      rank: selectedPriority.rank,
      urgency: selectedPriority.urgency,
      priorityScore: selectedPriority.priorityScore,
      requiredModule: selectedPriority.module,
      requiredModulePassed: true,
      requiredPriorityId: selectedPriority.id,
      requiredPriorityIdPassed: true
    },
    command: {
      command: nextCommand,
      commandAvailable: true,
      commandRecommended: true,
      executable: "omega",
      argv,
      argc: argv.length
    },
    execution: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      cwd: "/workspace/omega"
    },
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: ["Top-5 priority run-next receipts store argv and output hashes only."]
    }
  };
}

function executedBenchmarkTop5PriorityRunNextReceipt(id: string): JsonObject {
  const receipt = readyBenchmarkTop5PriorityRunNextReceipt(id);
  receipt.execution = {
    ...(receipt.execution as JsonObject),
    mode: "execute",
    executed: true,
    status: "passed",
    startedAt: "2026-06-04T12:03:45.000Z",
    endedAt: "2026-06-04T12:03:46.000Z",
    durationMs: 1_000,
    exitCode: 0,
    stdout: {
      stored: false,
      sha256: `${id}-top5-priority-run-next-stdout`
    },
    stderr: {
      stored: false,
      sha256: `${id}-top5-priority-run-next-stderr`
    }
  };
  return receipt;
}

function readyScoreLoopRunNextReceipt(id: string): JsonObject {
  return {
    protocol: "omega-terminal-bench-score-loop-run-next/v0",
    receiptId: `${id}-run-next-receipt`,
    fingerprint: `${id}-run-next-fingerprint`,
    createdAt: "2026-06-04T12:04:00.000Z",
    scoreLoop: {
      planId: `${id}-score-loop`,
      fingerprint: `${id}-score-loop-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-loop.json`
    },
    decision: {
      action: "repair",
      requiredAction: "repair",
      requiredActionPassed: true,
      commandAvailable: true,
      command: `omega bench score-loop-dispatch /workspace/omega/.omega/${id}.score-loop.json --json`
    },
    command: {
      executable: "omega",
      argv: [
        "omega",
        "bench",
        "score-loop-dispatch",
        `/workspace/omega/.omega/${id}.score-loop.json`,
        "--json"
      ],
      argc: 5
    },
    strategy: {
      source: "score-loop-task-focus",
      recommendedStrategyIds: ["spec-audit", "test-first", "adversarial-verifier"],
      strategyEnv: "spec-audit,test-first,adversarial-verifier",
      rationaleSummary: "score-loop-task-focus selected spec-audit, test-first, adversarial-verifier from 1 finding(s): official_bridge_verification_gap.",
      findingKinds: ["official_bridge_verification_gap"],
      findingCount: 1,
      causeCounts: {
        official_bridge_verification_gap: 1
      },
      strategyRationales: [
        {
          rank: 1,
          strategyId: "spec-audit",
          findingKinds: ["official_bridge_verification_gap"],
          evidenceRefs: [`omega://terminal-bench/official-evidence/${id}/tasks/task-a`],
          summary: "spec-audit is selected from official_bridge_verification_gap."
        }
      ],
      evidenceRefs: [`omega://terminal-bench/official-evidence/${id}/tasks/task-a`],
      sourceRefs: {
        officialEvidenceIds: [`${id}-evidence`],
        officialRunIds: [`${id}-run`]
      }
    },
    execution: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      cwd: "/workspace/omega"
    },
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-loop run-next receipts store command argv and output hashes, not raw child stdout or stderr."
      ]
    }
  };
}

function executedScoreLoopRunNextReceipt(id: string): JsonObject {
  const receipt = readyScoreLoopRunNextReceipt(id);
  receipt.execution = {
    ...(receipt.execution as JsonObject),
    mode: "execute",
    executed: true,
    status: "passed",
    exitCode: 0,
    startedAt: "2026-06-04T12:04:00.000Z",
    endedAt: "2026-06-04T12:04:01.000Z",
    durationMs: 1_000,
    cwd: "/workspace/omega",
    stdout: {
      stored: false,
      sha256: `${id}-score-loop-run-next-stdout`
    },
    stderr: {
      stored: false,
      sha256: `${id}-score-loop-run-next-stderr`
    }
  };
  return receipt;
}

function readyScoreLoopRunChainReceipt(id: string): JsonObject {
  const runNext = readyScoreLoopRunNextReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-loop-run-chain/v0",
    receiptId: `${id}-run-chain-receipt`,
    fingerprint: `${id}-run-chain-fingerprint`,
    createdAt: "2026-06-04T12:04:30.000Z",
    scoreLoop: runNext.scoreLoop,
    decision: {
      action: "repair",
      requiredAction: "repair",
      requiredActionPassed: true
    },
    strategy: runNext.strategy,
    chain: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      steps: [
        {
          id: "score-loop-dispatch",
          command: `omega bench score-loop-dispatch /workspace/omega/.omega/${id}.score-loop.json --json`,
          executable: "omega",
          argv: [
            "omega",
            "bench",
            "score-loop-dispatch",
            `/workspace/omega/.omega/${id}.score-loop.json`,
            "--json"
          ],
          argc: 5,
          required: true,
          status: "ready",
          executed: false,
          cwd: "/workspace/omega"
        }
      ]
    },
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-loop run-chain receipts store command argv and output hashes, not raw child stdout or stderr."
      ]
    }
  };
}

function executedScoreLoopRunChainReceipt(id: string): JsonObject {
  const receipt = readyScoreLoopRunChainReceipt(id);
  receipt.chain = executedRunChain(receipt.chain, id, 1_000);
  return receipt;
}

function continuedScoreLoopRunChainReceipt(id: string): JsonObject {
  const runNext = readyScoreLoopRunNextReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-loop-run-chain/v0",
    receiptId: `${id}-continued-run-chain-receipt`,
    fingerprint: `${id}-continued-run-chain-fingerprint`,
    createdAt: "2026-06-04T12:04:32.000Z",
    scoreLoop: runNext.scoreLoop,
    decision: {
      action: "rerun-feedback",
      requiredAction: "rerun-feedback",
      requiredActionPassed: true
    },
    strategy: runNext.strategy,
    chain: continuedOfficialRunChain([
      "attempt-feedback",
      "official-plan",
      "official-preflight",
      "official-run",
      "official-import",
      "official-gate",
      "dashboard"
    ], id),
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-loop run-chain receipts store command argv and output hashes, not raw child stdout or stderr."
      ]
    }
  };
}

function readyScoreLadderRunChainReceipt(id: string): JsonObject {
  const runNext = readyScoreLoopRunNextReceipt(id);
  const attemptFeedbackPath = scoreLadderAttemptFeedbackPath(id);
  const stepIds = [
    "attempt-feedback",
    "official-plan",
    "official-preflight",
    "official-run",
    "official-gate",
    "dashboard",
    "score-loop"
  ];
  return {
    protocol: "omega-terminal-bench-score-ladder-run-chain/v0",
    receiptId: `${id}-ladder-run-chain-receipt`,
    fingerprint: `${id}-ladder-run-chain-fingerprint`,
    createdAt: "2026-06-04T12:04:20.000Z",
    ladderPlan: {
      planId: `${id}-score-ladder`,
      fingerprint: `${id}-score-ladder-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-ladder.json`
    },
    scoreLoop: {
      planId: `${id}-score-loop`,
      fingerprint: `${id}-score-loop-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-loop.json`,
      decisionAction: "repair"
    },
    decision: {
      action: "run-ladder-rung",
      status: "ready",
      selectedRungId: "public-5",
      inferredCompletedRungId: "smoke-1",
      requiredAction: "run-ladder-rung",
      requiredActionPassed: true,
      blockers: []
    },
    chain: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      steps: stepIds.map((stepId) => readyScoreLadderRunChainStep(id, stepId, attemptFeedbackPath, "ready", false))
    },
    feedbackHandoff: scoreLadderFeedbackHandoff(id, "ready", false),
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-ladder run-chain receipts store command argv and output hashes, not raw child stdout or stderr."
      ]
    },
    metadata: {
      source: "omega-cli",
      command: "bench score-ladder-run-chain",
      scoreLoopReceiptId: runNext.receiptId
    }
  };
}

function executedScoreLadderRunChainReceipt(id: string): JsonObject {
  const receipt = readyScoreLadderRunChainReceipt(id);
  receipt.chain = executedRunChain(receipt.chain, id, 1_000);
  receipt.feedbackHandoff = scoreLadderFeedbackHandoff(id, "passed", true);
  return receipt;
}

function continuedScoreLadderRunChainReceipt(id: string): JsonObject {
  const receipt = readyScoreLadderRunChainReceipt(id);
  receipt.chain = continuedOfficialRunChain([
    "attempt-feedback",
    "official-plan",
    "official-preflight",
    "official-run",
    "official-gate",
    "dashboard",
    "score-loop"
  ], id);
  receipt.feedbackHandoff = scoreLadderFeedbackHandoff(id, "passed", true);
  return receipt;
}

function readyScoreLadderRunChainStep(
  fixtureId: string,
  stepId: string,
  attemptFeedbackPath: string,
  status: string,
  executed: boolean
): JsonObject {
  if (stepId === "attempt-feedback") {
    return {
      id: stepId,
      command: `omega bench attempt-feedback --official-feedback /workspace/omega/.omega/${fixtureId}.official-failure-feedback.json --out ${attemptFeedbackPath} --json`,
      executable: "omega",
      argv: [
        "omega",
        "bench",
        "attempt-feedback",
        "--official-feedback",
        `/workspace/omega/.omega/${fixtureId}.official-failure-feedback.json`,
        "--out",
        attemptFeedbackPath,
        "--json"
      ],
      argc: 8,
      required: true,
      status,
      executed,
      cwd: "/workspace/omega"
    };
  }
  if (stepId === "official-plan") {
    return {
      id: stepId,
      command: `omega bench official-plan /workspace/omega/.omega/${fixtureId}.score-ladder.json --omega-attempt-feedback ${attemptFeedbackPath} --json`,
      executable: "omega",
      argv: [
        "omega",
        "bench",
        "official-plan",
        `/workspace/omega/.omega/${fixtureId}.score-ladder.json`,
        "--omega-attempt-feedback",
        attemptFeedbackPath,
        "--json"
      ],
      argc: 7,
      required: true,
      status,
      executed,
      cwd: "/workspace/omega"
    };
  }
  return {
    id: stepId,
    command: `omega bench ${stepId} /workspace/omega/.omega/${fixtureId}.score-ladder.json --json`,
    executable: "omega",
    argv: [
      "omega",
      "bench",
      stepId,
      `/workspace/omega/.omega/${fixtureId}.score-ladder.json`,
      "--json"
    ],
    argc: 5,
    required: true,
    status,
    executed,
    cwd: "/workspace/omega"
  };
}

function scoreLadderFeedbackHandoff(id: string, status: string, executed: boolean): JsonObject {
  const attemptFeedbackPath = scoreLadderAttemptFeedbackPath(id);
  return {
    required: true,
    attemptFeedbackStepId: "attempt-feedback",
    attemptFeedbackStepIndex: 0,
    attemptFeedbackStepStatus: status,
    attemptFeedbackStepExecuted: executed,
    attemptFeedbackCommandMatched: true,
    attemptFeedbackOutputPath: attemptFeedbackPath,
    officialPlanStepId: "official-plan",
    officialPlanStepIndex: 1,
    officialPlanAttemptFeedbackPath: attemptFeedbackPath,
    beforeOfficialPlan: true,
    officialPlanConsumesAttemptFeedback: true
  };
}

function scoreLadderAttemptFeedbackPath(id: string): string {
  return `/workspace/omega/.omega/${id}.attempt-feedback.json`;
}

function readyScoreLadderCycleRunReceipt(id: string): JsonObject {
  const runChain = readyScoreLadderRunChainReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-ladder-cycle-run/v0",
    id: `${id}-ladder-cycle-run-receipt`,
    fingerprint: `${id}-ladder-cycle-run-fingerprint`,
    createdAt: "2026-06-04T12:04:35.000Z",
    ladderPlan: {
      planId: `${id}-score-ladder`,
      fingerprint: `${id}-score-ladder-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-ladder.json`
    },
    decision: {
      action: "run-ladder-rung",
      status: "ready",
      selectedRungId: "public-5",
      requiredAction: "run-ladder-rung",
      requiredActionPassed: true,
      blockers: []
    },
    executionMode: "dry-run",
    status: "ready",
    checkPassed: true,
    blockers: [],
    chain: {
      command: `omega bench score-ladder-run-chain /workspace/omega/.omega/${id}.score-ladder.json --out /workspace/omega/.omega/${id}.score-ladder-run-chain.receipt.json --json`,
      receiptPath: `/workspace/omega/.omega/${id}.score-ladder-run-chain.receipt.json`,
      receiptId: runChain.receiptId,
      status: "ready",
      executed: false,
      stepCount: 7,
      feedbackHandoff: scoreLadderFeedbackHandoff(id, "ready", false)
    },
    reentry: {
      available: true,
      nextScoreLoopOut: `/workspace/omega/.omega/${id}.score-loop.json`,
      nextLadderOut: `/workspace/omega/.omega/${id}.next-score-ladder.json`,
      nextLadderCommand: `omega bench score-ladder-plan /workspace/omega/.omega/${id}.score-loop.json --out /workspace/omega/.omega/${id}.next-score-ladder.json --json`,
      scoreLoopStepIncluded: true
    },
    postStepCommands: [
      `omega bench score-ladder-run-chain /workspace/omega/.omega/${id}.score-ladder.json --out /workspace/omega/.omega/${id}.score-ladder-run-chain.receipt.json --json`,
      `omega bench score-ladder-plan /workspace/omega/.omega/${id}.score-loop.json --out /workspace/omega/.omega/${id}.next-score-ladder.json --json`
    ],
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-ladder cycle receipts store artifact ids, paths, statuses, and commands only."
      ]
    }
  };
}

function executedScoreLadderCycleRunReceipt(id: string): JsonObject {
  const receipt = readyScoreLadderCycleRunReceipt(id);
  const runChain = executedScoreLadderRunChainReceipt(id);
  receipt.executionMode = "execute";
  receipt.status = "passed";
  receipt.chain = {
    ...((isPlainJsonObject(receipt.chain) ? receipt.chain : {}) as JsonObject),
    receiptId: runChain.receiptId,
    status: "passed",
    executed: true,
    stepCount: jsonObjectItems((runChain.chain as JsonObject).steps).length,
    feedbackHandoff: runChain.feedbackHandoff
  };
  receipt.reentry = {
    ...((isPlainJsonObject(receipt.reentry) ? receipt.reentry : {}) as JsonObject),
    nextScoreLoopPlanId: `${id}-score-loop`,
    nextScoreLoopFingerprint: `${id}-score-loop-fingerprint`,
    nextLadderPlanId: `${id}-next-score-ladder`,
    nextLadderFingerprint: `${id}-next-score-ladder-fingerprint`,
    nextLadderAction: "repair"
  };
  return receipt;
}

function readyScoreLoopRepairChainReceipt(id: string): JsonObject {
  const runNext = readyScoreLoopRunNextReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-loop-run-chain/v0",
    receiptId: `${id}-repair-chain-receipt`,
    fingerprint: `${id}-repair-chain-fingerprint`,
    createdAt: "2026-06-04T12:04:45.000Z",
    scoreLoop: runNext.scoreLoop,
    decision: {
      action: "repair",
      requiredAction: "repair",
      requiredActionPassed: true
    },
    strategy: runNext.strategy,
    chain: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      steps: [
        repairChainStep("repair-dispatch-plan", "delegated-work dispatch-plan", id),
        repairChainStep("repair-worker-pool", "delegated-work worker-pool", id),
        repairChainStep("repair-worker-pool-eval", "delegated-work worker-pool-eval", id)
      ]
    },
    metadata: {
      command: "bench score-loop-repair-chain",
      includeLearnedPolicy: false
    },
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-loop repair-chain receipts store command argv and output hashes, not raw child stdout or stderr."
      ]
    }
  };
}

function executedScoreLoopRepairChainReceipt(id: string): JsonObject {
  const receipt = readyScoreLoopRepairChainReceipt(id);
  receipt.chain = executedRunChain(receipt.chain, id, 1_000);
  return receipt;
}

function repairChainStep(id: string, commandName: string, fixtureId: string): JsonObject {
  return {
    id,
    command: `omega ${commandName} /workspace/omega/.omega/${fixtureId}.score-loop-dispatch.json --json`,
    executable: "omega",
    argv: [
      "omega",
      ...commandName.split(" "),
      `/workspace/omega/.omega/${fixtureId}.score-loop-dispatch.json`,
      "--json"
    ],
    argc: 5,
    required: true,
    status: "ready",
    executed: false,
    cwd: "/workspace/omega",
    stdout: {
      stored: false,
      sha256: `${fixtureId}-${id}-stdout`
    },
    stderr: {
      stored: false,
      sha256: `${fixtureId}-${id}-stderr`
    }
  };
}

function executedRunChain(chainValue: unknown, fixtureId: string, durationMs: number): JsonObject {
  const chain = isPlainJsonObject(chainValue) ? chainValue : {};
  const steps = jsonObjectItems(chain.steps);
  return {
    ...chain,
    mode: "execute",
    executed: true,
    status: "passed",
    durationMs,
    steps: steps.map((step, index) => ({
      ...step,
      status: "passed",
      executed: true,
      exitCode: 0,
      startedAt: `2026-06-04T12:04:${String(index).padStart(2, "0")}.000Z`,
      endedAt: `2026-06-04T12:04:${String(index + 1).padStart(2, "0")}.000Z`,
      durationMs: Math.max(1, Math.floor(durationMs / Math.max(1, steps.length))),
      stdout: isPlainJsonObject(step.stdout) ? step.stdout : {
        stored: false,
        sha256: `${fixtureId}-${jsonString(step, "id") ?? `step-${index}`}-stdout`
      },
      stderr: isPlainJsonObject(step.stderr) ? step.stderr : {
        stored: false,
        sha256: `${fixtureId}-${jsonString(step, "id") ?? `step-${index}`}-stderr`
      }
    }))
  };
}

function continuedOfficialRunChain(stepIds: readonly string[], fixtureId: string): JsonObject {
  return {
    mode: "execute",
    executed: true,
    status: "passed",
    durationMs: 1_000,
    continuedAfterFailureStepIds: ["official-run"],
    steps: stepIds.map((stepId, index) => ({
      id: stepId,
      command: `omega bench ${stepId} /workspace/omega/.omega/${fixtureId}.score-loop.json --json`,
      executable: "omega",
      argv: [
        "omega",
        "bench",
        stepId,
        `/workspace/omega/.omega/${fixtureId}.score-loop.json`,
        "--json"
      ],
      argc: 5,
      required: true,
      status: stepId === "official-run" ? "continued" : "passed",
      executed: true,
      exitCode: stepId === "official-run" ? 9 : 0,
      cwd: "/workspace/omega",
      startedAt: `2026-06-04T12:04:${String(index).padStart(2, "0")}.000Z`,
      endedAt: `2026-06-04T12:04:${String(index + 1).padStart(2, "0")}.000Z`,
      durationMs: 100,
      stdout: {
        stored: false,
        sha256: `${fixtureId}-${stepId}-stdout`
      },
      stderr: {
        stored: false,
        sha256: `${fixtureId}-${stepId}-stderr`
      }
    }))
  };
}

function jsonObjectItems(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isPlainJsonObject) : [];
}

function isPlainJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonString(value: JsonObject, key: string): string | undefined {
  const item = value[key];
  return typeof item === "string" ? item : undefined;
}

function readyScoreLoopRepairCycleRunReceipt(id: string): JsonObject {
  const runNext = readyScoreLoopRunNextReceipt(id);
  const repairChain = readyScoreLoopRepairChainReceipt(id);
  const nextScoreLoopOut = `/workspace/omega/.omega/${id}.feedback-score-loop.json`;
  const officialEvidencePath = `/workspace/omega/.omega/${id}.feedback-official-evidence.json`;
  const officialFailureFeedbackPath = `/workspace/omega/.omega/${id}.feedback-official-failure-feedback.json`;
  return {
    protocol: "omega-terminal-bench-score-loop-repair-cycle-run/v0",
    id: `${id}-repair-cycle-run-receipt`,
    fingerprint: `${id}-repair-cycle-run-fingerprint`,
    createdAt: "2026-06-04T12:04:55.000Z",
    scoreLoop: runNext.scoreLoop,
    decision: {
      action: "repair",
      requiredAction: "repair",
      requiredActionPassed: true
    },
    executionMode: "dry-run",
    status: "ready",
    checkPassed: true,
    blockers: [],
    repairChain: {
      receiptPath: `/workspace/omega/.omega/${id}.score-loop-repair-chain.receipt.json`,
      receiptId: repairChain.receiptId,
      status: "ready",
      executed: false,
      valid: true,
      stepCount: 3,
      reasons: []
    },
    reentry: {
      available: true,
      nextCommands: {
        attemptFeedback: `omega bench attempt-feedback --official-feedback /workspace/omega/.omega/${id}.official-failure-feedback.json --out /workspace/omega/.omega/${id}.attempt-feedback.json --json`,
        officialPlan: `omega bench official-plan --omega-agent --omega-attempt-feedback /workspace/omega/.omega/${id}.attempt-feedback.json --json`,
        officialPreflight: `omega bench schedule-preflight --schedule-id ${id}-feedback-preflight --json`,
        officialRun: `omega bench official-run --manifest /workspace/omega/.omega/${id}.feedback-manifest.json --run-dir /workspace/omega/.omega/${id}.feedback-run --json`,
        officialImport: `omega bench official-import /workspace/omega/.omega/${id}.feedback-run --manifest /workspace/omega/.omega/${id}.feedback-manifest.json --out ${officialEvidencePath} --feedback-out ${officialFailureFeedbackPath} --json`,
        officialGate: `omega bench official-gate ${officialEvidencePath} --json`,
        dashboard: `omega bench dashboard --official-evidence ${officialEvidencePath} --out /workspace/omega/.omega/${id}.feedback-dashboard.json --json`,
        scoreLoop: `omega bench score-loop --official-evidence ${officialEvidencePath} --official-feedback ${officialFailureFeedbackPath} --out ${nextScoreLoopOut} --json`
      },
      nextScoreLoopCommand: `omega bench score-loop --official-evidence ${officialEvidencePath} --official-feedback ${officialFailureFeedbackPath} --out ${nextScoreLoopOut} --json`,
      nextScoreLoopOut,
      nextScoreLoopPlanId: `${id}-feedback-score-loop`,
      nextScoreLoopFingerprint: `${id}-feedback-score-loop-fingerprint`,
      officialEvidencePath,
      officialFailureFeedbackPath,
      executed: false
    },
    chain: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      steps: [
        repairCycleStep("post-repair-attempt-feedback", id),
        repairCycleStep("post-repair-official-plan", id),
        repairCycleStep("post-repair-official-preflight", id),
        repairCycleStep("post-repair-official-run", id),
        repairCycleStep("post-repair-official-import", id),
        repairCycleStep("post-repair-official-gate", id),
        repairCycleStep("post-repair-dashboard", id),
        repairCycleStep("post-repair-score-loop", id)
      ]
    },
    postStepCommands: [
      `omega bench attempt-feedback --official-feedback /workspace/omega/.omega/${id}.official-failure-feedback.json --out /workspace/omega/.omega/${id}.attempt-feedback.json --json`,
      `omega bench score-loop --official-evidence ${officialEvidencePath} --official-feedback ${officialFailureFeedbackPath} --out ${nextScoreLoopOut} --json`
    ],
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Repair-cycle receipts store command argv, artifact ids, paths, statuses, and output digests only."
      ]
    }
  };
}

function executedScoreLoopRepairCycleRunReceipt(id: string): JsonObject {
  const receipt = readyScoreLoopRepairCycleRunReceipt(id);
  const repairChain = executedScoreLoopRepairChainReceipt(id);
  receipt.executionMode = "execute";
  receipt.status = "passed";
  receipt.repairChain = {
    ...((isPlainJsonObject(receipt.repairChain) ? receipt.repairChain : {}) as JsonObject),
    receiptId: repairChain.receiptId,
    status: "passed",
    executed: true,
    valid: true,
    stepCount: jsonObjectItems((repairChain.chain as JsonObject).steps).length,
    reasons: []
  };
  receipt.reentry = {
    ...((isPlainJsonObject(receipt.reentry) ? receipt.reentry : {}) as JsonObject),
    executed: true,
    nextScoreLoopPlanId: `${id}-feedback-score-loop`,
    nextScoreLoopFingerprint: `${id}-feedback-score-loop-fingerprint`
  };
  receipt.chain = executedRunChain(receipt.chain, id, 1_000);
  return receipt;
}

function readyScoreLoopRepairCycleCompareReceipt(id: string): JsonObject {
  const runNext = readyScoreLoopRunNextReceipt(id);
  const repairCycleRun = readyScoreLoopRepairCycleRunReceipt(id);
  const previousScoreLoop = runNext.scoreLoop as JsonObject;
  const nextScoreLoopPath = `/workspace/omega/.omega/${id}.feedback-score-loop.json`;
  return {
    protocol: "omega-terminal-bench-score-loop-repair-cycle-compare/v0",
    id: `${id}-repair-cycle-compare-receipt`,
    fingerprint: `${id}-repair-cycle-compare-fingerprint`,
    createdAt: "2026-06-04T12:04:58.000Z",
    checkPassed: true,
    repairCycleRun: {
      receiptPath: `/workspace/omega/.omega/${id}.score-loop-repair-cycle-run.receipt.json`,
      receiptId: repairCycleRun.id,
      fingerprint: repairCycleRun.fingerprint,
      status: repairCycleRun.status,
      checkPassed: repairCycleRun.checkPassed,
      valid: true
    },
    previousScoreLoop: {
      planId: previousScoreLoop.planId,
      fingerprint: previousScoreLoop.fingerprint,
      path: previousScoreLoop.path
    },
    nextScoreLoop: {
      planId: `${id}-feedback-score-loop`,
      fingerprint: `${id}-feedback-score-loop-fingerprint`,
      path: nextScoreLoopPath
    },
    comparison: {
      status: "improved",
      metric: "pass@5",
      requiredScore: 0.7,
      previousScore: 0.5,
      nextScore: 0.75,
      scoreDelta: 0.25,
      previousBestScore: 0.5,
      nextBestScore: 0.75,
      bestScoreDelta: 0.25,
      targetMetBefore: false,
      targetMetAfter: true,
      blockerDelta: -1,
      unresolvedDelta: -1,
      proofGapDelta: -2,
      unfinishedDelta: -1,
      integrityDelta: 0,
      nextDecisionAction: "broaden-public-subset",
      nextReadyForBroaderRun: true,
      nextReadyForSubmissionDryRun: false,
      recommendations: ["Broaden the public subset after the repair improved measured pass@5."],
      reasons: []
    },
    nextCommands: {
      scoreLoopNext: `omega bench score-loop-next ${nextScoreLoopPath} --check --json`,
      decisionCommand: `omega bench score-loop-next ${nextScoreLoopPath} --check --json`
    },
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Repair-cycle comparison receipts store score-loop ids, scores, deltas, decisions, and blocker counts only."
      ]
    }
  };
}

function executedScoreLoopRepairCycleCompareReceipt(id: string): JsonObject {
  const receipt = readyScoreLoopRepairCycleCompareReceipt(id);
  const repairCycleRun = executedScoreLoopRepairCycleRunReceipt(id);
  receipt.repairCycleRun = {
    ...((isPlainJsonObject(receipt.repairCycleRun) ? receipt.repairCycleRun : {}) as JsonObject),
    receiptId: repairCycleRun.id,
    fingerprint: repairCycleRun.fingerprint,
    status: "passed",
    checkPassed: true,
    valid: true
  };
  return receipt;
}

function repairCycleStep(id: string, fixtureId: string): JsonObject {
  return {
    id,
    command: `omega bench ${id.replace(/^post-repair-/, "")} /workspace/omega/.omega/${fixtureId}.score-loop.json --json`,
    executable: "omega",
    argv: [
      "omega",
      "bench",
      id.replace(/^post-repair-/, ""),
      `/workspace/omega/.omega/${fixtureId}.score-loop.json`,
      "--json"
    ],
    argc: 5,
    required: true,
    status: "ready",
    executed: false,
    cwd: "/workspace/omega",
    stdout: {
      stored: false,
      sha256: `${fixtureId}-${id}-stdout`
    },
    stderr: {
      stored: false,
      sha256: `${fixtureId}-${id}-stderr`
    }
  };
}

function readyScoreLoopCycleRunReceipt(id: string): JsonObject {
  const runNext = readyScoreLoopRunNextReceipt(id);
  const runChain = readyScoreLoopRunChainReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-loop-cycle-run/v0",
    id: `${id}-cycle-run-receipt`,
    fingerprint: `${id}-cycle-run-fingerprint`,
    createdAt: "2026-06-04T12:05:00.000Z",
    scoreLoop: runNext.scoreLoop,
    cyclePlan: {
      cycleId: `${id}-score-loop-cycle`,
      fingerprint: `${id}-score-loop-cycle-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-loop-cycle.json`
    },
    decision: runNext.decision,
    executionMode: "dry-run",
    status: "ready",
    checkPassed: true,
    blockers: [
      "selected score-loop action is repair; run dispatch, worker-pool, worker-pool eval, and official rerun evidence before score-loop re-entry"
    ],
    chain: {
      command: `omega bench score-loop-run-chain /workspace/omega/.omega/${id}.score-loop.json --out /workspace/omega/.omega/${id}.score-loop-run-chain.receipt.json --json`,
      receiptPath: `/workspace/omega/.omega/${id}.score-loop-run-chain.receipt.json`,
      receiptId: runChain.receiptId,
      status: "ready",
      executed: false,
      stepCount: 1
    },
    reentry: {
      available: false,
      executed: false
    },
    postStepCommands: [
      `omega bench score-loop-run-chain /workspace/omega/.omega/${id}.score-loop.json --out /workspace/omega/.omega/${id}.score-loop-run-chain.receipt.json --json`
    ],
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Cycle-run receipts store command argv, artifact ids, paths, statuses, and output digests only."
      ]
    }
  };
}

function executedScoreLoopCycleRunReceipt(id: string): JsonObject {
  const receipt = readyScoreLoopCycleRunReceipt(id);
  const runChain = executedScoreLoopRunChainReceipt(id);
  receipt.executionMode = "execute";
  receipt.status = "passed";
  receipt.chain = {
    ...((isPlainJsonObject(receipt.chain) ? receipt.chain : {}) as JsonObject),
    receiptId: runChain.receiptId,
    status: "passed",
    executed: true,
    stepCount: jsonObjectItems((runChain.chain as JsonObject).steps).length
  };
  return receipt;
}

function publicSubsetBenchmarkDashboard(dashboard: JsonObject): JsonObject {
  return {
    ...dashboard,
    official: {
      ...(dashboard.official as JsonObject),
      leaderboardCompatibleRuns: 0,
      publicSubsetRuns: 1,
      runKinds: {
        "public-subset": 1
      }
    },
    gates: {
      ...(dashboard.gates as JsonObject),
      presetCounts: {
        "public-subset": 1
      }
    },
    scoring: {
      ...(dashboard.scoring as JsonObject),
      targetPresetId: "public-subset",
      targetScope: "public-subset",
      metric: "accuracy",
      currentScore: 1,
      bestScore: 1,
      requiredScore: 0.8,
      gapToRequired: 0,
      leaderboardCompatible: false
    }
  };
}
