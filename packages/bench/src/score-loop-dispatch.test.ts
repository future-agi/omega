import { describe, expect, it } from "vitest";
import {
  createTerminalBenchScoreLoopDispatchPlan,
  terminalBenchScoreLoopDispatchPlanToJson,
  type TerminalBenchScoreLoopPlan
} from "./index.js";

describe("Terminal-Bench score-loop dispatch", () => {
  it("defaults to a small parallel repair team when workers are not supplied", () => {
    const plan = createTerminalBenchScoreLoopDispatchPlan({
      scoreLoopPlan: scoreLoopPlanFixture(),
      createdAt: "2026-06-05T13:05:00.000Z"
    });

    expect(plan.participants.filter((participant) => participant.role === "worker").map((participant) => participant.endpoint.id)).toEqual([
      "agent:tbench-repair-a",
      "agent:tbench-repair-b",
      "agent:tbench-repair-c"
    ]);
    expect(plan.workItems.map((item) => item.to.id)).toEqual([
      "agent:tbench-repair-a",
      "agent:tbench-repair-b"
    ]);
    expect(plan.metadata).toMatchObject({
      queueItems: 2,
      scoreLoopDecisionAction: "repair",
      scoreLoopDecisionBlockers: 1,
      scoreLoopReadyForBroaderRun: false,
      scoreLoopReadyForSubmissionDryRun: false,
      benchmarkPrivate: true,
      promotionAllowed: false
    });
  });

  it("converts repairQueue items into worker-claimable delegated-work items", () => {
    const attemptFeedbackBridgeHint = "strategies=test-first,adversarial-verifier;findings=official_unfinished_trajectory;metrics=unresolved=1";
    const scoreLoopPlan = {
      ...scoreLoopPlanFixture(),
      metadata: {
        attemptFeedbackBridgeHint,
        attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${attemptFeedbackBridgeHint}`
      }
    };
    const plan = createTerminalBenchScoreLoopDispatchPlan({
      scoreLoopPlan,
      workerIds: ["subagent:tbench-repair-a", "agent:tbench-repair-b"],
      createdAt: "2026-06-05T13:00:00.000Z",
      evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest"],
      metadata: {
        attemptFeedbackBridgeHint: "omega-secret private task instruction from solution.sh raw terminal log",
        attemptFeedbackBridgeHintEnv: "OMEGA_TB_ATTEMPT_FEEDBACK_HINT=omega-secret",
        operatorNote: "kept"
      }
    });

    expect(plan).toMatchObject({
      protocol: "omega-delegated-work-dispatch-plan/v0",
      planId: "tb-score-loop-dispatch-tb-score-loop-fixture",
      sessionId: "dispatch_tb-score-loop-fixture_repair_queue",
      objective: "Dispatch 2 Terminal-Bench score-loop repair items for tb-score-loop-fixture.",
      workItems: [
        expect.objectContaining({
          workItemId: "tb-score-loop-tb-score-loop-fixture-task-b",
          to: expect.objectContaining({ id: "subagent:tbench-repair-a", kind: "subagent" }),
          content: expect.stringContaining("Terminal-Bench score-loop repair item #1: task-b"),
          evidenceRefs: expect.arrayContaining([
            "omega://terminal-bench/score-loop/tb-score-loop-fixture",
            "omega://terminal-bench/official-evidence/tb-latest/trials/task-b:b"
          ]),
          capabilities: expect.arrayContaining([
            "terminal-bench-repair",
            "safe-integrity",
            "pristine-validation",
            "harbor-repair-proof",
            "proof-contract:harbor-repair-check",
            "zero-integrity-repair",
            "continue-execution-repair",
            "attempt-strategy:test-first"
          ]),
          metadata: expect.objectContaining({
            benchmarkPrivate: true,
            promotionAllowed: false,
            taskId: "task-b",
            priority: 1,
            scoreLoopDecisionAction: "repair",
            scoreLoopDecisionBlockers: 1,
            workerHint: "continue-execution-repair",
            issueKinds: ["unfinished-trajectory", "unresolved", "proof-gap"],
            attemptFeedbackBridgeHint,
            attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${attemptFeedbackBridgeHint}`,
            proofContract: expect.objectContaining({
              safeIntegrityRequired: true,
              pristineValidationRequired: true,
              harborRepairProofCheckRequired: true,
              capturePatchRequired: true,
              zeroIntegrityViolationsRequired: true,
              satisfied: true,
              commandGaps: []
            }),
            repairCommandArgs: expect.arrayContaining(["omega", "bench", "repair", "<task-dir-for-task-b>", "--safe-integrity", "--capture-patch", "--json"])
          })
        }),
        expect.objectContaining({
          workItemId: "tb-score-loop-tb-score-loop-fixture-task-a",
          to: expect.objectContaining({ id: "agent:tbench-repair-b", kind: "agent" }),
          content: expect.stringContaining("Generated-artifact stub signals: path=/app/gpt2.c sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa reason=generated artifact appears to use fixed-zero or fake model values"),
          metadata: expect.objectContaining({
            generatedArtifactStubSignals: [
              {
                path: "/app/gpt2.c",
                contentSha256: "a".repeat(64),
                reason: "generated artifact appears to use fixed-zero or fake model values"
              }
            ]
          })
        })
      ],
      evidenceRefs: expect.arrayContaining([
        "omega://terminal-bench/score-loop/tb-score-loop-fixture",
        "omega://terminal-bench/official-evidence/tb-latest"
      ]),
      metadata: expect.objectContaining({
        source: "terminal-bench-score-loop",
        benchmarkPrivate: true,
        promotionAllowed: false,
        scoreLoopDecisionAction: "repair",
        scoreLoopDecisionBlockers: 1,
        scoreLoopReadyForBroaderRun: false,
        scoreLoopReadyForSubmissionDryRun: false,
        attemptFeedbackBridgeHint,
        attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${attemptFeedbackBridgeHint}`,
        operatorNote: "kept",
        queueItems: 2
      })
    });
    expect(terminalBenchScoreLoopDispatchPlanToJson(plan)).toMatchObject({
      planId: plan.planId,
      workItems: expect.arrayContaining([
        expect.objectContaining({ workItemId: "tb-score-loop-tb-score-loop-fixture-task-b" })
      ])
    });
    expect(plan.workItems[0]?.content).toContain("Unfinished-trajectory repair: do not write another action plan.");
    expect(plan.workItems[0]?.content).toContain("Score-loop decision: repair (1 blocker)");
    expect(plan.workItems[0]?.content).toContain("Repair lane: execution-continuation");
    expect(plan.workItems[0]?.content).toContain(`Attempt feedback hint env: OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${attemptFeedbackBridgeHint}`);
    expect(plan.workItems[0]?.content).toContain("Proof contract: safeIntegrity=required pristineValidation=required harborProofCheck=required capturePatch=required zeroIntegrityViolations=required commandContract=satisfied");
    expect(plan.workItems[0]?.content).toContain("Completion contract: produce safe-integrity repair evidence, pass pristine final validation");
    expect(plan.workItems[0]?.metadata).toMatchObject({
      repairLane: "execution-continuation",
      attemptFeedbackBridgeHint
    });
    expect(plan.workItems[1]?.metadata).toMatchObject({
      repairLane: "artifact-verification"
    });
    expect(plan.metadata).toMatchObject({
      repairLanes: ["artifact-verification", "execution-continuation"],
      repairLaneCounts: {
        "artifact-verification": 1,
        "execution-continuation": 1
      }
    });
    expect(plan.workItems[1]?.content).toContain("Proof command gaps: repair command not attached; harbor repair proof command not attached");
    expect(JSON.stringify(plan)).not.toContain("omega-secret-task-text");
    expect(JSON.stringify(plan.metadata)).not.toContain("omega-secret");
    expect(JSON.stringify(plan.metadata)).not.toContain("private task instruction");
    expect(JSON.stringify(plan)).not.toContain("solution.sh");
    expect(JSON.stringify(plan)).not.toContain("raw terminal log");
  });

  it("routes asset-grounding gaps into asset-grounded worker dispatch", () => {
    const base = scoreLoopPlanFixture();
    const scoreLoopPlan: TerminalBenchScoreLoopPlan = {
      ...base,
      latest: {
        ...base.latest,
        generatedArtifactStubs: 0,
        bridgeAssetGroundingExpectedTrials: 1,
        bridgeAssetGroundingMatchedTrials: 1,
        bridgeAssetGroundingMissingTrials: 1,
        bridgeAssetGroundingExpectedTokens: 2,
        bridgeAssetGroundingMatchedTokens: 1,
        bridgeAssetGroundingMissingTokens: 1
      },
      taskFocus: {
        ...base.taskFocus,
        unresolvedTaskIds: [],
        unfinishedTrajectoryTaskIds: [],
        proofGapTaskIds: ["task-asset"],
        assetGroundingGapTaskIds: ["task-asset"],
        generatedArtifactStubTaskIds: []
      },
      repairQueue: [
        {
          priority: 1,
          taskId: "task-asset",
          trialNames: ["asset"],
          issueKinds: ["asset-grounding-gap", "proof-gap"],
          severity: "warning",
          category: "insufficient_action",
          recurrent: false,
          regressed: false,
          resolvedInLatest: true,
          recommendedStrategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"],
          reasons: ["asset_grounding_gap", "bridge_verification_missing"],
          evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest/trials/task-asset:asset"],
          repairCommandArgs: [
            "omega",
            "bench",
            "repair",
            "<task-dir-for-task-asset>",
            "--safe-integrity",
            "--repair-store",
            ".omega/bench-repairs.json",
            "--repair-run-id",
            "tb_repair_task-asset",
            "--checkpoint-store",
            ".omega/bench-repair-checkpoints.json",
            "--snapshot-store",
            ".omega/bench-workspace-snapshots.json",
            "--capture-patch",
            "--json"
          ],
          harborRepairProofCommandArgs: [
            "omega",
            "bench",
            "harbor-repair-proof",
            "latest.json",
            "--task-id",
            "task-asset",
            "--repair-store",
            ".omega/bench-repairs.json",
            "--repair-run-id",
            "tb_repair_task-asset",
            "--check",
            "--json"
          ],
          proofContract: proofContractFixture({ satisfied: true }),
          workerHint: "asset-grounded-implementation",
          lesson: "Inspect discovered supplied assets before proof."
        }
      ]
    };

    const plan = createTerminalBenchScoreLoopDispatchPlan({
      scoreLoopPlan,
      workerIds: ["agent:tbench-asset-repair"],
      createdAt: "2026-06-05T13:10:00.000Z"
    });

    expect(plan.workItems[0]).toMatchObject({
      to: expect.objectContaining({ id: "agent:tbench-asset-repair" }),
      capabilities: expect.arrayContaining([
        "repair-lane:asset-grounding",
        "asset-grounded-implementation",
        "asset-verifier",
        "asset-grounded-verification",
        "attempt-strategy:asset-verifier"
      ]),
      metadata: expect.objectContaining({
        repairLane: "asset-grounding",
        workerHint: "asset-grounded-implementation",
        issueKinds: ["asset-grounding-gap", "proof-gap"],
        reasons: ["asset_grounding_gap", "bridge_verification_missing"]
      })
    });
    expect(plan.workItems[0]?.content).toContain("Asset-grounding repair: inspect discovered supplied assets");
  });

  it("specializes bridge process failures into a controller-runtime repair lane", () => {
    const scoreLoopPlan = controllerRuntimeScoreLoopPlanFixture();
    const plan = createTerminalBenchScoreLoopDispatchPlan({
      scoreLoopPlan,
      workerIds: ["subagent:tbench-controller", "subagent:tbench-task"],
      createdAt: "2026-06-06T10:50:00.000Z"
    });

    expect(plan.metadata).toMatchObject({
      repairLanes: ["controller-runtime"],
      repairLaneCounts: {
        "controller-runtime": 1
      }
    });
    expect(plan.workItems).toHaveLength(1);
    expect(plan.workItems[0]).toMatchObject({
      workItemId: "tb-score-loop-tb-score-loop-controller-runtime-fixture-task-bridge-process",
      to: expect.objectContaining({ id: "subagent:tbench-controller", kind: "subagent" }),
      capabilities: expect.arrayContaining([
        "repair-lane:controller-runtime",
        "controller-runtime-repair",
        "bridge-process-repair",
        "runtime-env-diagnostics",
        "container-resolution",
        "attempt-strategy:dependency-scout"
      ]),
      metadata: expect.objectContaining({
        taskId: "task-bridge-process",
        repairLane: "controller-runtime",
        workerHint: "controller-repair",
        issueKinds: ["bridge-process-failure", "unresolved", "proof-gap"],
        reasons: expect.arrayContaining(["bridge_process_failed", "bridge_verification_failed"]),
        bridgeRetryPolicySignals: [
          expect.objectContaining({
            retriesUsed: 0,
            planCount: 1,
            retryExhausted: false,
            retryIntegrityBlocked: false,
            retryZeroBudgetBlocked: false,
            stoppedReasonCounts: {
              "bridge process failed before verification retry": 1
            }
          })
        ]
      })
    });
    expect(plan.workItems[0]?.content).toContain("Repair lane: controller-runtime");
    expect(plan.workItems[0]?.content).toContain("Bridge process/runtime repair: validate Omega bridge startup");
    expect(plan.workItems[0]?.content).toContain("Bridge retry policy signals: retries_used=0 plans=1 exhausted=false integrity_blocked=false zero_budget=false");
    expect(JSON.stringify(plan)).not.toContain("raw terminal log");
  });

  it("adds container setup repair capabilities to controller-runtime dispatch", () => {
    const scoreLoopPlan = containerSetupScoreLoopPlanFixture();
    const plan = createTerminalBenchScoreLoopDispatchPlan({
      scoreLoopPlan,
      workerIds: ["subagent:tbench-controller", "subagent:tbench-task"],
      createdAt: "2026-06-06T10:55:00.000Z"
    });

    expect(plan.metadata).toMatchObject({
      repairLanes: ["controller-runtime"],
      repairLaneCounts: {
        "controller-runtime": 1
      },
      scoreLoopStrategyFindingKinds: expect.arrayContaining([
        "official_bridge_container_setup_failure",
        "official_bridge_process_failure"
      ])
    });
    expect(plan.workItems).toHaveLength(1);
    expect(plan.workItems[0]).toMatchObject({
      workItemId: "tb-score-loop-tb-score-loop-container-setup-fixture-task-bridge-container-setup",
      to: expect.objectContaining({ id: "subagent:tbench-controller", kind: "subagent" }),
      capabilities: expect.arrayContaining([
        "repair-lane:controller-runtime",
        "controller-runtime-repair",
        "bridge-process-repair",
        "container-setup-repair",
        "compose-sidecar-repair",
        "docker-exec-target-repair",
        "container-resolution",
        "attempt-strategy:dependency-scout"
      ]),
      metadata: expect.objectContaining({
        taskId: "task-bridge-container-setup",
        repairLane: "controller-runtime",
        workerHint: "controller-repair",
        issueKinds: ["bridge-container-setup-failure", "bridge-process-failure", "unresolved", "proof-gap"],
        reasons: expect.arrayContaining([
          "bridge_container_setup_failure",
          "bridge_process_failed",
          "bridge_verification_failed"
        ])
      })
    });
    expect(plan.workItems[0]?.content).toContain("Container setup repair: validate Docker/Compose services");
    expect(plan.workItems[0]?.content).toContain("docker exec targets");
    expect(plan.workItems[0]?.content).toContain("Bridge process/runtime repair: validate Omega bridge startup");
  });

  it("adds retry fail-closed guidance to delegated repair work", () => {
    const scoreLoopPlan = retryScoreLoopPlanFixture();
    const plan = createTerminalBenchScoreLoopDispatchPlan({
      scoreLoopPlan,
      workerIds: ["agent:tbench-retry-repair"],
      createdAt: "2026-06-06T09:30:00.000Z"
    });

    expect(plan.workItems).toHaveLength(1);
    expect(plan.workItems[0]).toMatchObject({
      workItemId: "tb-score-loop-tb-score-loop-retry-fixture-task-retry",
      to: expect.objectContaining({ id: "agent:tbench-retry-repair" }),
      capabilities: expect.arrayContaining([
        "terminal-bench-repair",
        "bridge-retry-repair",
        "bridge-retry:exhausted",
        "proof-repair",
        "attempt-strategy:adversarial-verifier"
      ]),
      metadata: expect.objectContaining({
        taskId: "task-retry",
        issueKinds: ["retry-exhausted"],
        reasons: ["bridge_retry_exhausted"],
        retryFailClosed: true,
        strategySource: "official-failure-feedback",
        strategyFindingKinds: ["official_bridge_retry_fail_closed"],
        strategyCauseCounts: {
          official_bridge_retry_fail_closed: 1
        },
        strategyRationales: [
          expect.objectContaining({
            strategyId: "adversarial-verifier",
            findingKinds: ["official_bridge_retry_fail_closed"]
          }),
          expect.objectContaining({
            strategyId: "spec-audit",
            findingKinds: ["official_bridge_retry_fail_closed"]
          }),
          expect.objectContaining({
            strategyId: "test-first",
            findingKinds: ["official_bridge_retry_fail_closed"]
          })
        ],
        bridgeRetryPolicySignals: [
          expect.objectContaining({
            retriesUsed: 2,
            planCount: 3,
            retryExhausted: true,
            retryIntegrityBlocked: false,
            retryZeroBudgetBlocked: false,
            maxRetries: 2,
            retryMaxTurns: 12,
            retryAttempted: true,
            focusCounts: {
              "proof-format": 1,
              verification: 2
            },
            stoppedReasonCounts: {
              "retry count exhausted": 1,
              "[redacted-private-instruction]": 1
            }
          })
        ],
        workerHint: "proof-repair",
        proofContract: expect.objectContaining({
          satisfied: true
        })
      })
    });
    expect(plan.workItems[0]?.content).toContain("Bridge retry policy signals: retries_used=2 plans=3 exhausted=true integrity_blocked=false zero_budget=false max_retries=2 retry_max_turns=12 retry_attempted=true focus=proof-format:1,verification:2 stopped=[redacted-private-instruction]:1,retry count exhausted:1");
    expect(plan.workItems[0]?.content).toContain("Strategy rationale: official-failure-feedback selected adversarial-verifier, spec-audit, test-first from 1 finding(s): official_bridge_retry_fail_closed.");
    expect(plan.workItems[0]?.content).toContain("Strategy rationale map: adversarial-verifier<-official_bridge_retry_fail_closed, spec-audit<-official_bridge_retry_fail_closed, test-first<-official_bridge_retry_fail_closed");
    expect(plan.workItems[0]?.content).toContain("Bridge retry exhausted repair: inspect why bounded proof retries exhausted");
    expect(plan.workItems[0]?.content).toContain("Harbor repair proof command: omega bench harbor-repair-proof retry-evidence.json --task-id task-retry");
    expect(plan.workItems[0]?.content).toContain("Completion contract: produce safe-integrity repair evidence");
    expect(JSON.stringify(plan)).not.toContain("private retry instruction");
  });

  it("dispatches last-command retry failures as task repair with captured-output guidance", () => {
    const scoreLoopPlan = lastCommandFailureScoreLoopPlanFixture();
    const plan = createTerminalBenchScoreLoopDispatchPlan({
      scoreLoopPlan,
      workerIds: ["agent:tbench-last-command-repair"],
      createdAt: "2026-06-06T11:30:00.000Z"
    });

    expect(plan.workItems).toHaveLength(1);
    expect(plan.workItems[0]).toMatchObject({
      workItemId: "tb-score-loop-tb-score-loop-last-command-fixture-task-last-command",
      capabilities: expect.arrayContaining([
        "task-repair",
        "test-first-repair",
        "bridge-retry-repair",
        "bridge-retry:last-command-failure",
        "last-command-output-repair",
        "attempt-strategy:baseline-repair"
      ]),
      metadata: expect.objectContaining({
        taskId: "task-last-command",
        repairLane: "task-repair",
        workerHint: "task-repair",
        issueKinds: ["last-command-failure", "retry-exhausted", "unresolved", "proof-gap"],
        reasons: expect.arrayContaining(["bridge_retry_last_command_failure"]),
        retryFailClosed: true,
        bridgeRetryPolicySignals: [
          expect.objectContaining({
            retryExhausted: true,
            focusCounts: {
              "last-command-failure": 1
            }
          })
        ]
      })
    });
    expect(plan.workItems[0]?.content).toContain("Last-command failure repair: use the captured terminal stdout/stderr as the primary clue");
    expect(plan.workItems[0]?.content).toContain("Bridge retry last-command repair: preserve the captured failure output");
  });

  it("dispatches semantic verifier retry failures as task repair with verifier guidance", () => {
    const scoreLoopPlan = semanticVerifierFailureScoreLoopPlanFixture();
    const plan = createTerminalBenchScoreLoopDispatchPlan({
      scoreLoopPlan,
      workerIds: ["agent:tbench-semantic-verifier-repair"],
      createdAt: "2026-06-09T12:20:00.000Z"
    });

    expect(plan.workItems).toHaveLength(1);
    expect(plan.workItems[0]).toMatchObject({
      workItemId: "tb-score-loop-tb-score-loop-semantic-verifier-fixture-task-semantic-verifier",
      capabilities: expect.arrayContaining([
        "task-repair",
        "test-first-repair",
        "bridge-retry-repair",
        "bridge-retry:semantic-verifier-failure",
        "semantic-verifier-output-repair",
        "attempt-strategy:baseline-repair"
      ]),
      metadata: expect.objectContaining({
        taskId: "task-semantic-verifier",
        repairLane: "task-repair",
        workerHint: "task-repair",
        issueKinds: ["semantic-verifier-failure", "retry-exhausted", "unresolved", "proof-gap"],
        reasons: expect.arrayContaining(["bridge_retry_semantic_verifier_failure"]),
        retryFailClosed: true,
        bridgeRetryPolicySignals: [
          expect.objectContaining({
            retryExhausted: true,
            focusCounts: {
              "semantic-verifier-failure": 1
            }
          })
        ]
      })
    });
    expect(plan.workItems[0]?.content).toContain("Semantic verifier failure repair: the task-shaped verifier itself failed or timed out");
    expect(plan.workItems[0]?.content).toContain("Bridge retry semantic-verifier repair: repair the behavior that made the verifier command fail or time out");
  });

  it("fails closed when the score-loop has no repairQueue work", () => {
    expect(() => createTerminalBenchScoreLoopDispatchPlan({
      scoreLoopPlan: {
        ...scoreLoopPlanFixture(),
        repairQueue: []
      }
    })).toThrow("requires at least one repairQueue item");
  });

  it("fails closed when the score-loop decision does not select repair", () => {
    expect(() => createTerminalBenchScoreLoopDispatchPlan({
      scoreLoopPlan: {
        ...scoreLoopPlanFixture(),
        decision: {
          ...scoreLoopPlanFixture().decision,
          action: "broaden-public-subset",
          readyForBroaderRun: true,
          blockers: []
        }
      }
    })).toThrow("requires score-loop decision action repair; got broaden-public-subset");
  });
});

function scoreLoopPlanFixture(): TerminalBenchScoreLoopPlan {
  return {
    protocol: "omega-terminal-bench-score-loop/v0",
    planId: "tb-score-loop-fixture",
    fingerprint: "score-loop-fingerprint",
    createdAt: "2026-06-05T12:00:00.000Z",
    target: {
      presetId: "leaderboard-top5",
      metric: "pass@5",
      requiredScore: 0.83
    },
    runs: {
      count: 1,
      latestRunId: "tb-latest"
    },
    scoring: {
      latestScore: 0.5,
      bestScore: 0.5,
      gapToRequired: 0.33,
      metricAvailable: true
    },
    latest: {
      evidenceId: "tb-latest-evidence",
      totalTrials: 2,
      resolvedTrials: 1,
      unresolvedTrials: 1,
      accuracy: 0.5,
      passAtK: { "5": 0.5 },
      bridgeVerificationPassed: 1,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 1,
      bridgeExecutedCommandMissing: 0,
      bridgeExecutedCommandFailed: 0,
      generatedArtifactStubs: 1,
      bridgeRetryPolicyTrials: 0,
      bridgeRetryPolicyPlanCount: 0,
      bridgeRetryPolicyRetriesUsed: 0,
      bridgeRetryPolicyExhausted: 0,
      bridgeRetryPolicyIntegrityBlocked: 0,
      bridgeRetryPolicyZeroBudgetBlocked: 0,
      bridgeRetryFocusCounts: {},
      bridgeRetryStoppedReasonCounts: {},
      bridgeAssetGroundingExpectedTrials: 0,
      bridgeAssetGroundingMatchedTrials: 0,
      bridgeAssetGroundingMissingTrials: 0,
      bridgeAssetGroundingExpectedTokens: 0,
      bridgeAssetGroundingMatchedTokens: 0,
      bridgeAssetGroundingMissingTokens: 0,
      integrityViolations: 0
    },
    history: {
      metric: "pass@5",
      count: 1,
      bestRunId: "tb-latest",
      bestScore: 0.5,
      latestTrend: "first",
      cleanRuns: 0,
      attentionRuns: 0,
      blockedRuns: 1,
      runs: []
    },
    decision: {
      action: "repair",
      readyForBroaderRun: false,
      readyForSubmissionDryRun: false,
      latestProofPosture: "blocked",
      latestRunKind: "public-subset",
      latestLeaderboardCompatible: false,
      latestScoreMeetsTarget: false,
      bestCleanScore: 0,
      bestCleanScoreMeetsTarget: false,
      latestScoreNewBest: true,
      latestCleanScoreNewBest: false,
      blockers: ["2 score-loop repair task(s) remain"],
      recommendations: ["Dispatch the score-loop repair queue before spending more broad public-subset or leaderboard budget."]
    },
    taskFocus: {
      unresolvedTaskIds: ["task-b"],
      recurrentUnresolvedTaskIds: [],
      newlyResolvedTaskIds: [],
      regressedTaskIds: [],
      unfinishedTrajectoryTaskIds: ["task-b"],
      proofGapTaskIds: ["task-a", "task-b"],
      generatedArtifactStubTaskIds: ["task-a"],
      integrityViolationTaskIds: [],
      retryLastCommandFailureTaskIds: [],
      retryExhaustedTaskIds: [],
      retryIntegrityBlockedTaskIds: [],
      retryZeroBudgetBlockedTaskIds: [],
      retryFailClosedTaskIds: []
    },
    repairQueue: [
      {
        priority: 1,
        taskId: "task-b",
        trialNames: ["b"],
        issueKinds: ["unfinished-trajectory", "unresolved", "proof-gap"],
        severity: "warning",
        category: "test_assertion",
        recurrent: false,
        regressed: false,
        resolvedInLatest: false,
        recommendedStrategyIds: ["test-first", "adversarial-verifier"],
        reasons: ["future_intent_final_answer", "unresolved_official_trial", "bridge_verification_missing"],
        evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest/trials/task-b:b"],
        repairCommandArgs: [
          "omega",
          "bench",
          "repair",
          "<task-dir-for-task-b>",
          "--safe-integrity",
          "--repair-store",
          ".omega/bench-repairs.json",
          "--repair-run-id",
          "tb_repair_task-b",
          "--checkpoint-store",
          ".omega/bench-repair-checkpoints.json",
          "--snapshot-store",
          ".omega/bench-workspace-snapshots.json",
          "--capture-patch",
          "--json"
        ],
        repairCommand: "omega bench repair <task-dir-for-task-b> --safe-integrity --repair-store .omega/bench-repairs.json --repair-run-id tb_repair_task-b --checkpoint-store .omega/bench-repair-checkpoints.json --snapshot-store .omega/bench-workspace-snapshots.json --capture-patch --json",
        harborRepairProofCommandArgs: [
          "omega",
          "bench",
          "harbor-repair-proof",
          "latest.json",
          "--task-id",
          "task-b",
          "--repair-store",
          ".omega/bench-repairs.json",
          "--repair-run-id",
          "tb_repair_task-b",
          "--check",
          "--json"
        ],
        harborRepairProofCommand: "omega bench harbor-repair-proof latest.json --task-id task-b --repair-store .omega/bench-repairs.json --repair-run-id tb_repair_task-b --check --json",
        proofContract: proofContractFixture({ satisfied: true }),
        workerHint: "continue-execution-repair",
        lesson: "Resume execution from the last concrete blocker, not omega-secret-task-text or raw terminal log from solution.sh."
      },
      {
        priority: 2,
        taskId: "task-a",
        trialNames: ["a"],
        issueKinds: ["generated-artifact-stub", "proof-gap"],
        severity: "warning",
        recurrent: false,
        regressed: false,
        resolvedInLatest: true,
        recommendedStrategyIds: ["spec-audit", "test-first"],
        reasons: ["generated_artifact_stub", "bridge_verification_missing"],
        generatedArtifactStubSignals: [
          {
            path: "/app/gpt2.c",
            contentSha256: "a".repeat(64),
            reason: "generated artifact appears to use fixed-zero or fake model values"
          }
        ],
        evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest/trials/task-a:a"],
        proofContract: proofContractFixture({
          satisfied: false,
          commandGaps: ["repair command not attached", "harbor repair proof command not attached"]
        }),
        workerHint: "artifact-verification-repair",
        lesson: "Replace placeholder generated artifacts before proof."
      }
    ],
    strategy: {
      source: "attempt-feedback",
      recommendedStrategyIds: ["test-first", "adversarial-verifier"],
      strategyEnv: "test-first,adversarial-verifier"
    },
    commands: {
      repairCommands: []
    },
    nextActions: ["Dispatch repair queue."],
    integrity: {
      benchmarkPrivate: true,
      instructionsRedacted: true,
      rawTrialInstructionImported: false,
      promotionAllowed: false,
      antiLeakNotes: []
    },
    summary: "fixture score loop"
  };
}

function retryScoreLoopPlanFixture(): TerminalBenchScoreLoopPlan {
  return {
    ...scoreLoopPlanFixture(),
    planId: "tb-score-loop-retry-fixture",
    fingerprint: "score-loop-retry-fingerprint",
    latest: {
      ...scoreLoopPlanFixture().latest,
      totalTrials: 1,
      resolvedTrials: 1,
      unresolvedTrials: 0,
      accuracy: 1,
      passAtK: { "5": 0.9 },
      bridgeVerificationPassed: 1,
      bridgeVerificationMissing: 0,
      generatedArtifactStubs: 0,
      bridgeRetryPolicyTrials: 1,
      bridgeRetryPolicyPlanCount: 3,
      bridgeRetryPolicyRetriesUsed: 2,
      bridgeRetryPolicyExhausted: 1,
      bridgeRetryPolicyIntegrityBlocked: 0,
      bridgeRetryPolicyZeroBudgetBlocked: 0,
      bridgeRetryFocusCounts: {
        "proof-format": 1,
        verification: 2
      },
      bridgeRetryStoppedReasonCounts: {
        "retry count exhausted": 1
      }
    },
    taskFocus: {
      unresolvedTaskIds: [],
      recurrentUnresolvedTaskIds: [],
      newlyResolvedTaskIds: [],
      regressedTaskIds: [],
      unfinishedTrajectoryTaskIds: [],
      proofGapTaskIds: [],
      generatedArtifactStubTaskIds: [],
      integrityViolationTaskIds: [],
      retryLastCommandFailureTaskIds: [],
      retryExhaustedTaskIds: ["task-retry"],
      retryIntegrityBlockedTaskIds: [],
      retryZeroBudgetBlockedTaskIds: [],
      retryFailClosedTaskIds: ["task-retry"]
    },
    repairQueue: [
      {
        priority: 1,
        taskId: "task-retry",
        trialNames: ["task-retry__attempt-1"],
        issueKinds: ["retry-exhausted"],
        severity: "warning",
        category: "insufficient_action",
        recurrent: false,
        regressed: false,
        resolvedInLatest: true,
        recommendedStrategyIds: ["adversarial-verifier", "spec-audit", "test-first"],
        reasons: ["bridge_retry_exhausted"],
        bridgeRetryPolicySignals: [
          {
            retriesUsed: 2,
            planCount: 3,
            retryExhausted: true,
            retryIntegrityBlocked: false,
            retryZeroBudgetBlocked: false,
            maxRetries: 2,
            retryMaxTurns: 12,
            retryAttempted: true,
            focusCounts: {
              "proof-format": 1,
              verification: 2
            },
            stoppedReasonCounts: {
              "retry count exhausted": 1,
              "private retry instruction": 1
            }
          }
        ],
        evidenceRefs: ["omega://terminal-bench/official-evidence/retry/trials/task-retry:task-retry__attempt-1"],
        repairCommandArgs: [
          "omega",
          "bench",
          "repair",
          "<task-dir-for-task-retry>",
          "--safe-integrity",
          "--repair-store",
          ".omega/bench-repairs.json",
          "--repair-run-id",
          "tb_repair_task-retry",
          "--checkpoint-store",
          ".omega/bench-repair-checkpoints.json",
          "--snapshot-store",
          ".omega/bench-workspace-snapshots.json",
          "--capture-patch",
          "--json"
        ],
        harborRepairProofCommandArgs: [
          "omega",
          "bench",
          "harbor-repair-proof",
          "retry-evidence.json",
          "--task-id",
          "task-retry",
          "--repair-store",
          ".omega/bench-repairs.json",
          "--repair-run-id",
          "tb_repair_task-retry",
          "--check",
          "--json"
        ],
        proofContract: proofContractFixture({ satisfied: true }),
        workerHint: "proof-repair",
        lesson: "Inspect why adaptive bridge retries exhausted, not private retry instruction."
      }
    ],
    strategy: {
      source: "official-failure-feedback",
      recommendedStrategyIds: ["adversarial-verifier", "spec-audit", "test-first"],
      strategyEnv: "adversarial-verifier,spec-audit,test-first",
      rationale: {
        source: "official-failure-feedback",
        summary: "official-failure-feedback selected adversarial-verifier, spec-audit, test-first from 1 finding(s): official_bridge_retry_fail_closed.",
        findingKinds: ["official_bridge_retry_fail_closed"],
        findings: [
          {
            kind: "official_bridge_retry_fail_closed",
            summary: "Fail-closed bridge retry evidence makes proof-path repair and adversarial verification lead before broad pass@5 reruns.",
            strategyIds: ["adversarial-verifier", "spec-audit", "test-first"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/retry/trials/task-retry:task-retry__attempt-1"],
            metadata: {
              count: 1,
              bridgeRetryPolicyExhausted: 1
            }
          }
        ],
        strategyRationales: [
          {
            rank: 1,
            strategyId: "adversarial-verifier",
            findingKinds: ["official_bridge_retry_fail_closed"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/retry/trials/task-retry:task-retry__attempt-1"],
            summary: "adversarial-verifier is selected from official_bridge_retry_fail_closed."
          },
          {
            rank: 2,
            strategyId: "spec-audit",
            findingKinds: ["official_bridge_retry_fail_closed"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/retry/trials/task-retry:task-retry__attempt-1"],
            summary: "spec-audit is selected from official_bridge_retry_fail_closed."
          },
          {
            rank: 3,
            strategyId: "test-first",
            findingKinds: ["official_bridge_retry_fail_closed"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/retry/trials/task-retry:task-retry__attempt-1"],
            summary: "test-first is selected from official_bridge_retry_fail_closed."
          }
        ],
        causeCounts: {
          official_bridge_retry_fail_closed: 1
        },
        evidenceRefs: ["omega://terminal-bench/official-evidence/retry/trials/task-retry:task-retry__attempt-1"],
        sourceRefs: {
          officialFailureFeedbackIds: ["tb-official-failure-feedback-retry"],
          officialEvidenceIds: ["tb-latest-retry"],
          officialRunIds: ["omega-public-subset-retry"]
        }
      }
    },
    summary: "retry fixture score loop"
  };
}

function lastCommandFailureScoreLoopPlanFixture(): TerminalBenchScoreLoopPlan {
  const retryPlan = retryScoreLoopPlanFixture();
  const retryItem = retryPlan.repairQueue[0]!;
  return {
    ...retryPlan,
    planId: "tb-score-loop-last-command-fixture",
    fingerprint: "score-loop-last-command-fingerprint",
    latest: {
      ...retryPlan.latest,
      resolvedTrials: 0,
      unresolvedTrials: 1,
      accuracy: 0,
      passAtK: { "5": 0 },
      bridgeVerificationPassed: 0,
      bridgeVerificationMissing: 1,
      bridgeRetryPolicyRetriesUsed: 1,
      bridgeRetryPolicyPlanCount: 2,
      bridgeRetryFocusCounts: {
        "last-command-failure": 1
      }
    },
    taskFocus: {
      ...retryPlan.taskFocus,
      unresolvedTaskIds: ["task-last-command"],
      proofGapTaskIds: ["task-last-command"],
      retryLastCommandFailureTaskIds: ["task-last-command"],
      retryExhaustedTaskIds: ["task-last-command"],
      retryFailClosedTaskIds: ["task-last-command"]
    },
    repairQueue: [
      {
        ...retryItem,
        taskId: "task-last-command",
        trialNames: ["task-last-command__attempt-1"],
        issueKinds: ["last-command-failure", "retry-exhausted", "unresolved", "proof-gap"],
        resolvedInLatest: false,
        recommendedStrategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"],
        reasons: ["bridge_retry_last_command_failure", "bridge_retry_exhausted", "unresolved_official_trial", "bridge_verification_missing"],
        bridgeRetryPolicySignals: [
          {
            retriesUsed: 1,
            planCount: 2,
            retryExhausted: true,
            retryIntegrityBlocked: false,
            retryZeroBudgetBlocked: false,
            maxRetries: 1,
            retryMaxTurns: 12,
            retryAttempted: true,
            focusCounts: {
              "last-command-failure": 1
            },
            stoppedReasonCounts: {
              "retry count exhausted": 1
            }
          }
        ],
        evidenceRefs: ["omega://terminal-bench/official-evidence/last-command/trials/task-last-command:task-last-command__attempt-1"],
        repairCommandArgs: retryItem.repairCommandArgs?.map((part) => part.replace(/task-retry/g, "task-last-command")),
        harborRepairProofCommandArgs: retryItem.harborRepairProofCommandArgs?.map((part) => part.replace(/task-retry/g, "task-last-command").replace("retry-evidence.json", "last-command-evidence.json")),
        workerHint: "task-repair",
        lesson: "Repair implementation behavior from the last failed terminal output."
      }
    ],
    strategy: {
      source: "score-loop-task-focus",
      recommendedStrategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"],
      strategyEnv: "baseline-repair,test-first,asset-verifier,adversarial-verifier,spec-audit",
      rationale: {
        source: "score-loop-task-focus",
        summary: "score-loop-task-focus selected baseline-repair, test-first, asset-verifier, adversarial-verifier, spec-audit from 1 finding(s): official_last_command_failure.",
        findingKinds: ["official_last_command_failure"],
        findings: [
          {
            kind: "official_last_command_failure",
            summary: "Latest evidence has bridge retries anchored on a failed terminal command; repair implementation behavior from captured output.",
            strategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/last-command/trials/task-last-command:task-last-command__attempt-1"]
          }
        ],
        strategyRationales: [
          {
            rank: 1,
            strategyId: "baseline-repair",
            findingKinds: ["official_last_command_failure"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/last-command/trials/task-last-command:task-last-command__attempt-1"],
            summary: "baseline-repair is selected from official_last_command_failure."
          }
        ],
        causeCounts: {
          official_last_command_failure: 1
        },
        evidenceRefs: ["omega://terminal-bench/official-evidence/last-command/trials/task-last-command:task-last-command__attempt-1"],
        sourceRefs: {
          officialEvidenceIds: ["tb-latest-last-command"],
          officialRunIds: ["omega-public-subset-last-command"]
        }
      }
    },
    summary: "last-command fixture score loop"
  };
}

function semanticVerifierFailureScoreLoopPlanFixture(): TerminalBenchScoreLoopPlan {
  const retryPlan = retryScoreLoopPlanFixture();
  const retryItem = retryPlan.repairQueue[0]!;
  return {
    ...retryPlan,
    planId: "tb-score-loop-semantic-verifier-fixture",
    fingerprint: "score-loop-semantic-verifier-fingerprint",
    latest: {
      ...retryPlan.latest,
      resolvedTrials: 0,
      unresolvedTrials: 1,
      accuracy: 0,
      passAtK: { "5": 0 },
      bridgeVerificationPassed: 0,
      bridgeVerificationMissing: 1,
      bridgeRetryPolicyRetriesUsed: 1,
      bridgeRetryPolicyPlanCount: 2,
      bridgeRetryFocusCounts: {
        "semantic-verifier-failure": 1
      }
    },
    taskFocus: {
      ...retryPlan.taskFocus,
      unresolvedTaskIds: ["task-semantic-verifier"],
      proofGapTaskIds: ["task-semantic-verifier"],
      retryLastCommandFailureTaskIds: [],
      retrySemanticVerifierFailureTaskIds: ["task-semantic-verifier"],
      retryExhaustedTaskIds: ["task-semantic-verifier"],
      retryFailClosedTaskIds: ["task-semantic-verifier"]
    },
    repairQueue: [
      {
        ...retryItem,
        taskId: "task-semantic-verifier",
        trialNames: ["task-semantic-verifier__attempt-1"],
        issueKinds: ["semantic-verifier-failure", "retry-exhausted", "unresolved", "proof-gap"],
        resolvedInLatest: false,
        recommendedStrategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"],
        reasons: ["bridge_retry_semantic_verifier_failure", "bridge_retry_exhausted", "unresolved_official_trial", "bridge_verification_missing"],
        bridgeRetryPolicySignals: [
          {
            retriesUsed: 1,
            planCount: 2,
            retryExhausted: true,
            retryIntegrityBlocked: false,
            retryZeroBudgetBlocked: false,
            maxRetries: 1,
            retryMaxTurns: 12,
            retryAttempted: true,
            focusCounts: {
              "semantic-verifier-failure": 1
            },
            stoppedReasonCounts: {
              "retry count exhausted": 1
            }
          }
        ],
        evidenceRefs: ["omega://terminal-bench/official-evidence/semantic-verifier/trials/task-semantic-verifier:task-semantic-verifier__attempt-1"],
        repairCommandArgs: retryItem.repairCommandArgs?.map((part) => part.replace(/task-retry/g, "task-semantic-verifier")),
        harborRepairProofCommandArgs: retryItem.harborRepairProofCommandArgs?.map((part) => part.replace(/task-retry/g, "task-semantic-verifier").replace("retry-evidence.json", "semantic-verifier-evidence.json")),
        workerHint: "task-repair",
        lesson: "Repair implementation behavior that made the verifier command fail or time out."
      }
    ],
    strategy: {
      source: "score-loop-task-focus",
      recommendedStrategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"],
      strategyEnv: "baseline-repair,test-first,asset-verifier,adversarial-verifier,spec-audit",
      rationale: {
        source: "score-loop-task-focus",
        summary: "score-loop-task-focus selected baseline-repair, test-first, asset-verifier, adversarial-verifier, spec-audit from 1 finding(s): official_semantic_verifier_failure.",
        findingKinds: ["official_semantic_verifier_failure"],
        findings: [
          {
            kind: "official_semantic_verifier_failure",
            summary: "Latest evidence has bridge retries anchored on a semantic verifier failure or timeout; repair implementation behavior and rerun the task-shaped verifier before proof.",
            strategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/semantic-verifier/trials/task-semantic-verifier:task-semantic-verifier__attempt-1"]
          }
        ],
        strategyRationales: [
          {
            rank: 1,
            strategyId: "baseline-repair",
            findingKinds: ["official_semantic_verifier_failure"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/semantic-verifier/trials/task-semantic-verifier:task-semantic-verifier__attempt-1"],
            summary: "baseline-repair is selected from official_semantic_verifier_failure."
          }
        ],
        causeCounts: {
          official_semantic_verifier_failure: 1
        },
        evidenceRefs: ["omega://terminal-bench/official-evidence/semantic-verifier/trials/task-semantic-verifier:task-semantic-verifier__attempt-1"],
        sourceRefs: {
          officialEvidenceIds: ["tb-latest-semantic-verifier"],
          officialRunIds: ["omega-public-subset-semantic-verifier"]
        }
      }
    },
    summary: "semantic verifier fixture score loop"
  };
}

function controllerRuntimeScoreLoopPlanFixture(): TerminalBenchScoreLoopPlan {
  return {
    ...scoreLoopPlanFixture(),
    planId: "tb-score-loop-controller-runtime-fixture",
    fingerprint: "score-loop-controller-runtime-fingerprint",
    latest: {
      ...scoreLoopPlanFixture().latest,
      totalTrials: 1,
      resolvedTrials: 0,
      unresolvedTrials: 1,
      accuracy: 0,
      passAtK: { "5": 0 },
      bridgeVerificationPassed: 0,
      bridgeVerificationFailed: 1,
      bridgeVerificationMissing: 0,
      bridgeExecutedCommandFailed: 1,
      generatedArtifactStubs: 0,
      bridgeRetryPolicyTrials: 1,
      bridgeRetryPolicyPlanCount: 1,
      bridgeRetryPolicyRetriesUsed: 0,
      bridgeRetryPolicyExhausted: 0,
      bridgeRetryPolicyIntegrityBlocked: 0,
      bridgeRetryPolicyZeroBudgetBlocked: 0,
      bridgeRetryFocusCounts: { verification: 1 },
      bridgeRetryStoppedReasonCounts: {
        "bridge process failed before verification retry": 1
      }
    },
    taskFocus: {
      unresolvedTaskIds: ["task-bridge-process"],
      recurrentUnresolvedTaskIds: [],
      newlyResolvedTaskIds: [],
      regressedTaskIds: [],
      bridgeProcessFailureTaskIds: ["task-bridge-process"],
      unfinishedTrajectoryTaskIds: [],
      proofGapTaskIds: ["task-bridge-process"],
      generatedArtifactStubTaskIds: [],
      integrityViolationTaskIds: [],
      retryLastCommandFailureTaskIds: [],
      retryExhaustedTaskIds: [],
      retryIntegrityBlockedTaskIds: [],
      retryZeroBudgetBlockedTaskIds: [],
      retryFailClosedTaskIds: []
    },
    repairQueue: [
      {
        priority: 1,
        taskId: "task-bridge-process",
        trialNames: ["task-bridge-process__attempt-1"],
        issueKinds: ["bridge-process-failure", "unresolved", "proof-gap"],
        severity: "warning",
        category: "controller_error",
        recurrent: false,
        regressed: false,
        resolvedInLatest: false,
        recommendedStrategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
        reasons: ["bridge_process_failed", "bridge_verification_failed", "unresolved_official_trial"],
        bridgeRetryPolicySignals: [
          {
            retriesUsed: 0,
            planCount: 1,
            retryExhausted: false,
            retryIntegrityBlocked: false,
            retryZeroBudgetBlocked: false,
            focusCounts: { verification: 1 },
            stoppedReasonCounts: {
              "bridge process failed before verification retry": 1
            }
          }
        ],
        evidenceRefs: ["omega://terminal-bench/official-evidence/controller/trials/task-bridge-process:task-bridge-process__attempt-1"],
        repairCommandArgs: [
          "omega",
          "bench",
          "repair",
          "<task-dir-for-task-bridge-process>",
          "--safe-integrity",
          "--repair-store",
          ".omega/bench-repairs.json",
          "--repair-run-id",
          "tb_repair_task-bridge-process",
          "--checkpoint-store",
          ".omega/bench-repair-checkpoints.json",
          "--snapshot-store",
          ".omega/bench-workspace-snapshots.json",
          "--capture-patch",
          "--json"
        ],
        harborRepairProofCommandArgs: [
          "omega",
          "bench",
          "harbor-repair-proof",
          "controller-evidence.json",
          "--task-id",
          "task-bridge-process",
          "--repair-store",
          ".omega/bench-repairs.json",
          "--repair-run-id",
          "tb_repair_task-bridge-process",
          "--check",
          "--json"
        ],
        proofContract: proofContractFixture({ satisfied: true }),
        workerHint: "controller-repair",
        lesson: "Repair the Omega bridge process/runtime setup before task patch work, without raw terminal log storage."
      }
    ],
    strategy: {
      source: "official-failure-feedback",
      recommendedStrategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
      strategyEnv: "dependency-scout,spec-audit,baseline-repair,test-first",
      rationale: {
        source: "official-failure-feedback",
        summary: "official-failure-feedback selected dependency-scout, spec-audit, baseline-repair, test-first from 1 finding(s): official_bridge_process_failure.",
        findingKinds: ["official_bridge_process_failure"],
        findings: [
          {
            kind: "official_bridge_process_failure",
            summary: "Bridge process/runtime failures make controller setup and dependency scouting lead before task patching.",
            strategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/controller/trials/task-bridge-process:task-bridge-process__attempt-1"],
            metadata: { count: 1, bridgeProcessFailures: 1 }
          }
        ],
        strategyRationales: [
          {
            rank: 1,
            strategyId: "dependency-scout",
            findingKinds: ["official_bridge_process_failure"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/controller/trials/task-bridge-process:task-bridge-process__attempt-1"],
            summary: "dependency-scout is selected from official_bridge_process_failure."
          },
          {
            rank: 2,
            strategyId: "spec-audit",
            findingKinds: ["official_bridge_process_failure"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/controller/trials/task-bridge-process:task-bridge-process__attempt-1"],
            summary: "spec-audit is selected from official_bridge_process_failure."
          },
          {
            rank: 3,
            strategyId: "baseline-repair",
            findingKinds: ["official_bridge_process_failure"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/controller/trials/task-bridge-process:task-bridge-process__attempt-1"],
            summary: "baseline-repair is selected from official_bridge_process_failure."
          },
          {
            rank: 4,
            strategyId: "test-first",
            findingKinds: ["official_bridge_process_failure"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/controller/trials/task-bridge-process:task-bridge-process__attempt-1"],
            summary: "test-first is selected from official_bridge_process_failure."
          }
        ],
        causeCounts: { official_bridge_process_failure: 1 },
        evidenceRefs: ["omega://terminal-bench/official-evidence/controller/trials/task-bridge-process:task-bridge-process__attempt-1"]
      }
    },
    summary: "controller-runtime fixture score loop"
  };
}

function containerSetupScoreLoopPlanFixture(): TerminalBenchScoreLoopPlan {
  const base = controllerRuntimeScoreLoopPlanFixture();
  const taskId = "task-bridge-container-setup";
  const trialName = `${taskId}__attempt-1`;
  const evidenceRef = `omega://terminal-bench/official-evidence/controller/trials/${taskId}:${trialName}`;
  const baseItem = base.repairQueue![0]!;
  return {
    ...base,
    planId: "tb-score-loop-container-setup-fixture",
    fingerprint: "score-loop-container-setup-fingerprint",
    taskFocus: {
      ...base.taskFocus,
      unresolvedTaskIds: [taskId],
      bridgeContainerSetupFailureTaskIds: [taskId],
      bridgeProcessFailureTaskIds: [taskId],
      proofGapTaskIds: [taskId]
    },
    repairQueue: [
      {
        ...baseItem,
        taskId,
        trialNames: [trialName],
        issueKinds: ["bridge-container-setup-failure", "bridge-process-failure", "unresolved", "proof-gap"],
        reasons: [
          "bridge_container_setup_failure",
          "bridge_process_failed",
          "bridge_verification_failed",
          "unresolved_official_trial"
        ],
        evidenceRefs: [evidenceRef],
        repairCommandArgs: replaceTaskId(baseItem.repairCommandArgs!, "task-bridge-process", taskId),
        harborRepairProofCommandArgs: replaceTaskId(baseItem.harborRepairProofCommandArgs!, "task-bridge-process", taskId),
        lesson: "Repair Docker/Compose container setup before task patch work, without raw terminal log storage."
      }
    ],
    strategy: {
      ...base.strategy,
      rationale: {
        ...base.strategy.rationale!,
        summary: "official-failure-feedback selected dependency-scout, spec-audit, baseline-repair, test-first from 2 finding(s): official_bridge_container_setup_failure, official_bridge_process_failure.",
        findingKinds: ["official_bridge_container_setup_failure", "official_bridge_process_failure"],
        findings: [
          {
            kind: "official_bridge_container_setup_failure",
            summary: "Docker/Compose container, main-service, or sidecar setup failures make controller runtime repair lead before task patching.",
            strategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
            evidenceRefs: [evidenceRef],
            metadata: { count: 1, bridgeContainerSetupFailures: 1 }
          },
          {
            kind: "official_bridge_process_failure",
            summary: "Bridge process/runtime failures make controller setup and dependency scouting lead before task patching.",
            strategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
            evidenceRefs: [evidenceRef],
            metadata: { count: 1, bridgeProcessFailures: 1 }
          }
        ],
        strategyRationales: base.strategy.rationale!.strategyRationales.map((rationale) => ({
          ...rationale,
          findingKinds: ["official_bridge_container_setup_failure", "official_bridge_process_failure"],
          evidenceRefs: [evidenceRef],
          summary: `${rationale.strategyId} is selected from official_bridge_container_setup_failure, official_bridge_process_failure.`
        })),
        causeCounts: {
          official_bridge_container_setup_failure: 1,
          official_bridge_process_failure: 1
        },
        evidenceRefs: [evidenceRef]
      }
    },
    summary: "container-setup fixture score loop"
  };
}

function replaceTaskId(values: readonly string[], from: string, to: string): readonly string[] {
  return values.map((value) => value.replaceAll(from, to));
}

function proofContractFixture(options: {
  readonly satisfied: boolean;
  readonly commandGaps?: readonly string[];
}): NonNullable<TerminalBenchScoreLoopPlan["repairQueue"]>[number]["proofContract"] {
  return {
    safeIntegrityRequired: true,
    pristineValidationRequired: true,
    harborRepairProofRequired: true,
    harborRepairProofCheckRequired: true,
    capturePatchRequired: true,
    zeroIntegrityViolationsRequired: true,
    promotionAllowed: false,
    requiredRepairCommandFlags: [
      "--safe-integrity",
      "--repair-store",
      "--repair-run-id",
      "--checkpoint-store",
      "--snapshot-store",
      "--capture-patch"
    ],
    requiredProofCommandFlags: [
      "--repair-store",
      "--repair-run-id",
      "--check"
    ],
    commandGaps: options.commandGaps ?? [],
    satisfied: options.satisfied
  };
}
