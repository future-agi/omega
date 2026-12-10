import { describe, expect, it } from "vitest";
import {
  OMEGA_TERMINAL_BENCH_TOP5_PRIORITY_RUN_NEXT_RECEIPT_PROTOCOL,
  createTerminalBenchTop5PriorityPlan,
  createTerminalBenchTop5PriorityRunNextReceipt,
  parseTerminalBenchTop5PriorityPlan,
  parseTerminalBenchTop5PriorityRunNextReceipt,
  summarizeTerminalBenchTop5PriorityPlan,
  terminalBenchTop5PriorityPlanToJson,
  terminalBenchTop5PriorityRunNextReceiptToJson
} from "./top5-priority-plan.js";
import type { TerminalBenchScoreLoopPlan } from "./score-loop.js";

describe("Terminal-Bench top-5 priority plan", () => {
  it("prioritizes official harness parity before UI when no official evidence exists", () => {
    const plan = createTerminalBenchTop5PriorityPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        runs: { count: 0 },
        decision: {
          action: "start-official-run",
          blockers: ["no official evidence has been imported"]
        },
        commands: {
          officialPlan: "omega bench official-plan --omega-agent --preset leaderboard-top5 --json",
          officialRun: "omega bench official-run --manifest manifest.json --import --json"
        }
      }),
      scoreLoopPath: ".omega/score-loop.json",
      createdAt: "2026-06-06T12:00:00.000Z"
    });

    expect(plan.firstMilestone).toMatchObject({
      id: "terminal-bench-top5-no-ui",
      uiDeferred: true
    });
    expect(plan.selectedPriority).toMatchObject({
      module: "official-harness-parity",
      urgency: "critical",
      priorityScore: 100
    });
    expect(plan.nextCommand).toBe("omega bench official-plan --omega-agent --preset leaderboard-top5 --json");
    expect(plan.integrity).toMatchObject({
      benchmarkPrivate: true,
      instructionsRedacted: true,
      rawTrialInstructionImported: false,
      promotionAllowed: false
    });
    expect(JSON.stringify(terminalBenchTop5PriorityPlanToJson(plan))).not.toContain("omega-secret-task-text");
  });

  it("prioritizes bridge runtime reliability from measured score-loop blockers", () => {
    const plan = createTerminalBenchTop5PriorityPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          bridgeVerificationFailed: 1,
          bridgeVerificationMissing: 1
        },
        taskFocus: {
          unresolvedTaskIds: ["task-bridge"],
          bridgeProcessFailureTaskIds: ["task-bridge"],
          proofGapTaskIds: ["task-bridge"]
        },
        decision: {
          action: "repair",
          latestProofPosture: "blocked",
          blockers: ["latest run has blocked proof posture", "1 score-loop repair task(s) remain"]
        },
        repairQueue: [
          {
            taskId: "task-bridge",
            priority: 1,
            issueKinds: ["bridge-process-failure", "proof-gap"],
            workerHint: "controller-repair"
          }
        ],
        commands: {
          scoreLoopDispatch: "omega bench score-loop-dispatch score-loop.json --json",
          repairCommands: ["omega bench repair task-bridge --safe-integrity --json"]
        }
      })
    });

    expect(plan.selectedPriority).toMatchObject({
      module: "bridge-runtime-reliability",
      urgency: "critical"
    });
    expect(plan.selectedPriority?.evidenceRefs).toEqual(expect.arrayContaining([
      "omega://terminal-bench/score-loop/tb-score-loop-fixture",
      "omega://terminal-bench/score-loop/tb-score-loop-fixture/tasks/task-bridge"
    ]));
    expect(plan.selectedPriority?.recommendedCommands[0]).toBe("omega bench score-loop-dispatch score-loop.json --json");
    expect(summarizeTerminalBenchTop5PriorityPlan(plan)).toMatchObject({
      selectedModule: "bridge-runtime-reliability",
      decisionAction: "repair",
      uiDeferred: true
    });
  });

  it("prioritizes bridge runtime reliability from process-retry telemetry without proof failure", () => {
    const plan = createTerminalBenchTop5PriorityPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          bridgeVerificationPassed: 5,
          bridgeVerificationFailed: 0,
          bridgeVerificationMissing: 0,
          bridgeProgressTrials: 1,
          bridgeProgressProcessRetries: 3,
          bridgeProgressFailed: 0,
          bridgeProgressDone: 1
        },
        decision: {
          action: "repair",
          latestProofPosture: "attention",
          blockers: ["latest run needed bridge process retries before proof"]
        },
        commands: {
          scoreLoopDispatch: "omega bench score-loop-dispatch score-loop.json --json"
        }
      })
    });

    expect(plan.selectedPriority).toMatchObject({
      module: "bridge-runtime-reliability",
      urgency: "high",
      blockerCount: 3,
      reason: expect.stringContaining("3 bridge process retry signals")
    });
    expect(plan.selectedPriority?.exitEvidence).toEqual(expect.arrayContaining([
      "bridge progress process retry count is zero or explicitly accepted as transient"
    ]));
    expect(plan.selectedPriority?.evidenceRefs).toEqual([
      "omega://terminal-bench/score-loop/tb-score-loop-fixture"
    ]);
    expect(summarizeTerminalBenchTop5PriorityPlan(plan)).toMatchObject({
      selectedModule: "bridge-runtime-reliability",
      selectedUrgency: "high",
      selectedPriorityScore: 86
    });
  });

  it("prioritizes asset-grounded implementation from discovered-asset grounding misses", () => {
    const plan = createTerminalBenchTop5PriorityPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          bridgeVerificationPassed: 4,
          bridgeVerificationFailed: 1,
          bridgeVerificationMissing: 0,
          bridgeAssetGroundingExpectedTrials: 1,
          bridgeAssetGroundingMatchedTrials: 0,
          bridgeAssetGroundingMissingTrials: 1,
          bridgeAssetGroundingExpectedTokens: 2,
          bridgeAssetGroundingMatchedTokens: 0,
          bridgeAssetGroundingMissingTokens: 2
        },
        taskFocus: {
          proofGapTaskIds: ["task-assets"],
          assetGroundingGapTaskIds: ["task-assets"]
        },
        decision: {
          action: "repair",
          latestProofPosture: "blocked",
          blockers: ["latest run has missing discovered-asset grounding"]
        },
        commands: {
          scoreLoopDispatch: "omega bench score-loop-dispatch score-loop.json --json"
        }
      })
    });

    expect(plan.selectedPriority).toMatchObject({
      module: "asset-grounded-implementation",
      urgency: "critical",
      blockerCount: 1,
      reason: expect.stringContaining("1 discovered-asset grounding miss")
    });
    expect(plan.selectedPriority?.exitEvidence).toEqual(expect.arrayContaining([
      "discovered asset grounding missing trial count is zero"
    ]));
    expect(plan.nextCommand).toBe("omega bench score-loop-dispatch score-loop.json --json");
  });

  it("does not select asset-grounded implementation from resolved clean telemetry alone", () => {
    const plan = createTerminalBenchTop5PriorityPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        scoring: {
          latestScore: 1,
          bestScore: 1,
          metricAvailable: false
        },
        latest: {
          totalTrials: 1,
          resolvedTrials: 1,
          unresolvedTrials: 0,
          accuracy: 1,
          passAtK: {},
          bridgeAssetGroundingExpectedTrials: 1,
          bridgeAssetGroundingMatchedTrials: 1,
          bridgeAssetGroundingMissingTrials: 1,
          bridgeAssetGroundingExpectedTokens: 20,
          bridgeAssetGroundingMatchedTokens: 5,
          bridgeAssetGroundingMissingTokens: 15
        },
        taskFocus: {
          unresolvedTaskIds: [],
          proofGapTaskIds: [],
          assetGroundingGapTaskIds: []
        },
        decision: {
          action: "rerun-feedback",
          readyForBroaderRun: false,
          readyForSubmissionDryRun: false,
          latestProofPosture: "clean",
          latestScoreMeetsTarget: true,
          bestCleanScoreMeetsTarget: true,
          blockers: ["latest run does not expose the requested metric pass@5"],
          recommendations: ["Create attempt feedback and rerun pass@5 strategies until clean pass@5 reaches the target."]
        },
        commands: {
          attemptFeedback: "omega bench attempt-feedback --official-feedback feedback.json --out attempt-feedback.json --json",
          officialPlan: "omega bench official-plan --omega-agent --omega-attempt-feedback attempt-feedback.json --json",
          decisionCommand: "omega bench attempt-feedback --official-feedback feedback.json --out attempt-feedback.json --json"
        }
      })
    });

    expect(plan.priorities.map((priority) => priority.module)).not.toContain("asset-grounded-implementation");
    expect(plan.selectedPriority).toMatchObject({
      module: "official-harness-parity",
      urgency: "high",
      reason: expect.stringContaining("target metric pass@5 is missing")
    });
    expect(plan.nextCommand).toBe("omega bench official-plan --omega-agent --omega-attempt-feedback attempt-feedback.json --json");
  });

  it("moves to submission readiness only when the score loop selects submission dry run", () => {
    const plan = createTerminalBenchTop5PriorityPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        scoring: {
          latestScore: 0.9,
          bestScore: 0.9,
          gapToRequired: 0
        },
        decision: {
          action: "submission-dry-run",
          readyForSubmissionDryRun: true,
          latestProofPosture: "clean",
          latestScoreMeetsTarget: true,
          bestCleanScoreMeetsTarget: true,
          blockers: []
        },
        commands: {
          submissionPackage: "omega bench submission-package --evidence evidence.json --manifest manifest.json --json"
        }
      })
    });

    expect(plan.selectedPriority).toMatchObject({
      module: "submission-readiness",
      urgency: "critical",
      blockerCount: 0
    });
    expect(plan.nextCommand).toContain("omega bench submission-package");
    expect(parseTerminalBenchTop5PriorityPlan({ priorityPlan: terminalBenchTop5PriorityPlanToJson(plan) }).planId).toBe(plan.planId);
  });

  it("prioritizes pass@5 strategy loop when portfolio proof collapses", () => {
    const plan = createTerminalBenchTop5PriorityPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        scoring: {
          latestScore: 0.9,
          bestScore: 0.9,
          gapToRequired: 0
        },
        latest: {
          totalTrials: 25,
          resolvedTrials: 25,
          unresolvedTrials: 0,
          accuracy: 1,
          passAtK: { "5": 0.9 },
          attemptStrategyDistinctCount: 1,
          attemptStrategyMissingTrials: 0,
          attemptStrategyPassAt5Tasks: 5,
          attemptStrategyDiversePassAt5Tasks: 0,
          attemptStrategyCollapsedPassAt5Tasks: 5
        },
        decision: {
          action: "rerun-feedback",
          readyForBroaderRun: false,
          readyForSubmissionDryRun: false,
          latestProofPosture: "clean",
          latestScoreMeetsTarget: true,
          bestCleanScoreMeetsTarget: true,
          blockers: ["latest pass@5 attempt-strategy diversity collapsed for 5 tasks"]
        },
        commands: {
          attemptFeedback: "omega bench attempt-feedback --official-evidence evidence.json --out feedback.json --json",
          decisionCommand: "omega bench attempt-feedback --official-evidence evidence.json --out feedback.json --json"
        }
      })
    });

    expect(plan.selectedPriority).toMatchObject({
      module: "pass5-strategy-loop",
      urgency: "critical",
      blockerCount: 1,
      reason: expect.stringContaining("attempt-strategy diversity collapsed for 5 tasks")
    });
    expect(plan.nextCommand).toBe("omega bench attempt-feedback --official-evidence evidence.json --out feedback.json --json");
    expect(plan.selectedPriority?.exitEvidence).toEqual(expect.arrayContaining([
      "score-loop attempt-strategy collapsed task count is zero",
      "score-loop attempt-strategy missing trial count is zero"
    ]));
    expect(summarizeTerminalBenchTop5PriorityPlan(plan)).toMatchObject({
      selectedModule: "pass5-strategy-loop",
      selectedUrgency: "critical",
      decisionAction: "rerun-feedback"
    });
  });

  it("creates redacted top-5 priority run-next receipts for the selected module handoff", () => {
    const plan = createTerminalBenchTop5PriorityPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        commands: {
          scoreLoopDispatch: "omega bench score-loop-dispatch score-loop.json --json"
        }
      }),
      scoreLoopPath: "score-loop.json",
      createdAt: "2026-06-06T12:10:00.000Z"
    });

    const receipt = createTerminalBenchTop5PriorityRunNextReceipt({
      priorityPlan: plan,
      priorityPlanPath: "top5-priority.json",
      requiredModule: plan.selectedPriority?.module,
      requiredModulePassed: true,
      requiredPriorityId: plan.selectedPriority?.id,
      requiredPriorityIdPassed: true,
      commandAvailable: true,
      commandRecommended: true,
      command: plan.nextCommand,
      executable: "omega",
      argv: ["omega", "bench", "score-loop-dispatch", "score-loop.json", "--json"],
      executionMode: "execute",
      executed: true,
      startedAt: "2026-06-06T12:11:00.000Z",
      endedAt: "2026-06-06T12:11:01.000Z",
      durationMs: 1000,
      exitCode: 1,
      stdout: "omega-secret priority stdout",
      stderr: "private task instruction solution.sh raw terminal log",
      createdAt: "2026-06-06T12:11:00.000Z",
      metadata: { source: "test" }
    });

    expect(receipt).toMatchObject({
      protocol: OMEGA_TERMINAL_BENCH_TOP5_PRIORITY_RUN_NEXT_RECEIPT_PROTOCOL,
      priorityPlan: {
        planId: plan.planId,
        fingerprint: plan.fingerprint,
        path: "top5-priority.json"
      },
      scoreLoop: {
        planId: "tb-score-loop-fixture",
        fingerprint: "score-loop-fixture-fingerprint",
        path: "score-loop.json",
        decisionAction: plan.scoreLoop.decisionAction
      },
      selectedPriority: {
        module: plan.selectedPriority?.module,
        requiredModule: plan.selectedPriority?.module,
        requiredModulePassed: true,
        requiredPriorityIdPassed: true
      },
      command: {
        command: plan.nextCommand,
        commandAvailable: true,
        commandRecommended: true,
        executable: "omega",
        argc: 5
      },
      execution: {
        mode: "execute",
        executed: true,
        status: "failed",
        stdout: {
          byteCount: 28,
          stored: false
        },
        stderr: {
          byteCount: 53,
          stored: false
        }
      },
      integrity: {
        benchmarkPrivate: true,
        rawOutputStored: false,
        promotionAllowed: false
      }
    });
    expect(receipt.receiptId).toMatch(/^tb-top5-priority-run-next-/);
    expect(receipt.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt.execution.stdout?.sha256).toMatch(/^[a-f0-9]{64}$/);
    const json = terminalBenchTop5PriorityRunNextReceiptToJson(receipt);
    expect(JSON.stringify(json)).not.toContain("omega-secret priority stdout");
    expect(JSON.stringify(json)).not.toContain("private task instruction");
    expect(parseTerminalBenchTop5PriorityRunNextReceipt({ receipt: json }).receiptId).toBe(receipt.receiptId);
  });

  it("blocks top-5 priority run-next receipts when the selected command is not recommended", () => {
    const plan = createTerminalBenchTop5PriorityPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        commands: {
          scoreLoopDispatch: "omega bench score-loop-dispatch score-loop.json --json"
        }
      })
    });
    const receipt = createTerminalBenchTop5PriorityRunNextReceipt({
      priorityPlan: plan,
      requiredModule: "verification-proof-quality",
      requiredModulePassed: false,
      requiredPriorityId: "missing-priority",
      requiredPriorityIdPassed: false,
      commandAvailable: true,
      commandRecommended: false,
      command: "omega bench dashboard --json",
      executable: "omega",
      argv: ["omega", "bench", "dashboard", "--json"],
      executionMode: "dry-run",
      executed: false
    });

    expect(receipt.execution.status).toBe("blocked");
    expect(receipt.selectedPriority).toMatchObject({
      module: plan.selectedPriority?.module,
      requiredModule: "verification-proof-quality",
      requiredModulePassed: false,
      requiredPriorityIdPassed: false
    });
    expect(receipt.command).toMatchObject({
      commandAvailable: true,
      commandRecommended: false
    });
  });
});

function scoreLoopPlanFixture(overrides: {
  readonly runs?: Partial<TerminalBenchScoreLoopPlan["runs"]>;
  readonly scoring?: Partial<TerminalBenchScoreLoopPlan["scoring"]>;
  readonly latest?: Partial<TerminalBenchScoreLoopPlan["latest"]>;
  readonly decision?: Partial<TerminalBenchScoreLoopPlan["decision"]>;
  readonly taskFocus?: Partial<TerminalBenchScoreLoopPlan["taskFocus"]>;
  readonly repairQueue?: readonly unknown[];
  readonly commands?: Partial<TerminalBenchScoreLoopPlan["commands"]>;
} = {}): TerminalBenchScoreLoopPlan {
  const plan = {
    protocol: "omega-terminal-bench-score-loop/v0",
    planId: "tb-score-loop-fixture",
    fingerprint: "score-loop-fixture-fingerprint",
    createdAt: "2026-06-06T11:00:00.000Z",
    target: {
      presetId: "leaderboard-top5",
      metric: "pass@5",
      requiredScore: 0.85
    },
    runs: {
      count: 1,
      latestRunId: "tb-run-latest",
      ...overrides.runs
    },
    scoring: {
      latestScore: 0.5,
      bestScore: 0.5,
      gapToRequired: 0.35,
      metricAvailable: true,
      ...overrides.scoring
    },
    latest: {
      evidenceId: "tb-evidence-latest",
      totalTrials: 5,
      resolvedTrials: 3,
      unresolvedTrials: 2,
      accuracy: 0.6,
      passAtK: { "5": 0.5 },
      bridgeVerificationPassed: 5,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 0,
      bridgeExecutedCommandMissing: 0,
      bridgeExecutedCommandFailed: 0,
      generatedArtifactStubs: 0,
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
      bridgeProgressTrials: 0,
      bridgeProgressProcessRetries: 0,
      bridgeProgressAttemptTimeouts: 0,
      bridgeProgressBridgeRetries: 0,
      bridgeProgressDone: 0,
      bridgeProgressFailed: 0,
      integrityViolations: 0,
      attemptStrategyCounts: {},
      attemptStrategyDistinctCount: 0,
      attemptStrategyMissingTrials: 0,
      attemptStrategyPassAt5Tasks: 0,
      attemptStrategyDiversePassAt5Tasks: 0,
      attemptStrategyCollapsedPassAt5Tasks: 0,
      ...overrides.latest
    },
    history: {
      metric: "pass@5",
      count: 1,
      bestRunId: "tb-run-latest",
      bestScore: 0.5,
      latestTrend: "first",
      cleanRuns: 1,
      attentionRuns: 0,
      blockedRuns: 0,
      runs: []
    },
    decision: {
      action: "rerun-feedback",
      readyForBroaderRun: false,
      readyForSubmissionDryRun: false,
      latestProofPosture: "clean",
      latestRunKind: "public-subset",
      latestLeaderboardCompatible: false,
      latestScoreMeetsTarget: false,
      bestCleanScore: 0.5,
      bestCleanScoreMeetsTarget: false,
      latestScoreNewBest: true,
      latestCleanScoreNewBest: true,
      blockers: ["latest pass@5 is below target"],
      recommendations: ["rerun feedback-ranked attempts"],
      ...overrides.decision
    },
    taskFocus: {
      unresolvedTaskIds: [],
      recurrentUnresolvedTaskIds: [],
      newlyResolvedTaskIds: [],
      regressedTaskIds: [],
      bridgeProcessFailureTaskIds: [],
      unfinishedTrajectoryTaskIds: [],
      proofGapTaskIds: [],
      generatedArtifactStubTaskIds: [],
      integrityViolationTaskIds: [],
      retryExhaustedTaskIds: [],
      retryIntegrityBlockedTaskIds: [],
      retryZeroBudgetBlockedTaskIds: [],
      retryFailClosedTaskIds: [],
      ...overrides.taskFocus
    },
    repairQueue: overrides.repairQueue,
    strategy: {
      source: "default",
      recommendedStrategyIds: ["baseline-repair", "test-first", "spec-audit", "dependency-scout", "adversarial-verifier"],
      strategyEnv: "baseline-repair,test-first,spec-audit,dependency-scout,adversarial-verifier"
    },
    commands: {
      repairCommands: [],
      attemptFeedback: "omega bench attempt-feedback --official-evidence evidence.json --out feedback.json --json",
      officialPlan: "omega bench official-plan --omega-agent --omega-attempt-feedback feedback.json --json",
      officialRun: "omega bench official-run --manifest manifest.json --import --json",
      officialImport: "omega bench official-import run-dir --out evidence.json --json",
      officialGate: "omega bench official-gate evidence.json --preset leaderboard-top5 --json",
      dashboard: "omega bench dashboard --official-evidence evidence.json --json",
      decisionCommand: "omega bench official-plan --omega-agent --omega-attempt-feedback feedback.json --json",
      ...overrides.commands
    },
    nextActions: ["Use score-loop decision before opening new work."],
    integrity: {
      benchmarkPrivate: true,
      instructionsRedacted: true,
      rawTrialInstructionImported: false,
      promotionAllowed: false,
      antiLeakNotes: []
    },
    summary: "score-loop fixture"
  };
  return plan as unknown as TerminalBenchScoreLoopPlan;
}
