import { describe, expect, it } from "vitest";
import {
  createTerminalBenchScoreLadderPlan,
  createTerminalBenchScoreLadderRunChainReceipt,
  parseTerminalBenchScoreLadderPlan,
  summarizeTerminalBenchScoreLadderPlan,
  terminalBenchScoreLadderPlanToJson,
  terminalBenchScoreLadderRunChainReceiptToJson
} from "./score-ladder.js";
import type { TerminalBenchScoreLoopPlan } from "./score-loop.js";

describe("Terminal-Bench score ladder plan", () => {
  it("starts the no-UI top-5 ladder with a one-task official smoke when no evidence exists", () => {
    const plan = createTerminalBenchScoreLadderPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        runs: { count: 0, latestRunId: undefined },
        latest: {
          evidenceId: undefined,
          runKind: undefined,
          totalTrials: 0,
          resolvedTrials: 0,
          unresolvedTrials: 0,
          accuracy: 0
        },
        scoring: {
          latestScore: 0,
          bestScore: 0,
          metricAvailable: false
        },
        decision: {
          action: "start-official-run",
          latestProofPosture: undefined,
          blockers: ["no official evidence has been imported"]
        }
      }),
      scoreLoopPath: ".omega/score-loop.json",
      createdAt: "2026-06-06T12:00:00.000Z"
    });

    expect(plan.firstMilestone).toMatchObject({
      id: "terminal-bench-top5-no-ui",
      uiDeferred: true
    });
    expect(plan.decision).toMatchObject({
      action: "run-ladder-rung",
      status: "ready",
      selectedRungId: "smoke-1",
      broadenAllowed: true
    });
    expect(plan.commands.officialPlan).toContain("--preset public-subset");
    expect(plan.commands.attemptFeedback).toContain("omega bench attempt-feedback");
    expect(plan.commands.officialPlan).toContain("--omega-attempt-feedback feedback.json");
    expect(plan.commands.officialPlan).toContain("--n-tasks 1");
    expect(plan.commands.officialPlan).toContain("--n-attempts 1");
    expect(plan.commands.officialPreflight).toContain("omega bench schedule-preflight");
    expect(plan.commands.officialPreflight).toContain("--preset public-subset");
    expect(plan.commands.officialPreflight).toContain("--n-tasks 1");
    expect(plan.commands.officialPreflight).toContain("--n-attempts 1");
    expect(plan.commands.officialPreflight).toContain("--n-concurrent 1");
    expect(plan.commands.officialRun).toContain("--import");
    expect(plan.commands.officialGate).toContain("--preset local-smoke");
    expect(JSON.stringify(terminalBenchScoreLadderPlanToJson(plan))).not.toContain("omega-secret-task-text");
  });

  it("carries score-loop feedback bridge hints into ladder plan and run-chain receipts", () => {
    const feedbackHint = "strategies=test-first;findings=official_unresolved_trial;metrics=unresolved=1";
    const scoreLoopPlan = scoreLoopPlanFixture({
      metadata: {
        attemptFeedbackBridgeHint: feedbackHint,
        attemptFeedbackBridgeHintEnv: "OMEGA_TB_ATTEMPT_FEEDBACK_HINT=spoofed"
      }
    });
    const plan = createTerminalBenchScoreLadderPlan({
      scoreLoopPlan,
      scoreLoopPath: ".omega/score-loop.json",
      createdAt: "2026-06-06T12:05:00.000Z"
    });

    expect(plan.scoreLoop.strategy).toMatchObject({
      source: "default",
      recommendedStrategyIds: ["baseline-repair", "test-first", "spec-audit", "dependency-scout", "adversarial-verifier"],
      attemptFeedbackBridgeHint: feedbackHint,
      attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
    });
    expect(plan.commands.attemptFeedback).toContain("omega bench attempt-feedback");
    expect(plan.commands.officialPlan).toContain("--omega-attempt-feedback feedback.json");
    expect(summarizeTerminalBenchScoreLadderPlan(plan)).toMatchObject({
      attemptFeedbackBridgeHint: feedbackHint,
      attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
    });

    const receipt = createTerminalBenchScoreLadderRunChainReceipt({
      ladderPlan: plan,
      ladderPlanPath: ".omega/score-ladder.json",
      requiredAction: "run-ladder-rung",
      requiredActionPassed: true,
      executionMode: "dry-run",
      executed: false,
      steps: [
        {
          id: "attempt-feedback",
          command: plan.commands.attemptFeedback ?? "omega bench attempt-feedback --out feedback.json --json",
          status: "ready",
          executed: false
        },
        {
          id: "official-plan",
          command: plan.commands.officialPlan ?? "omega bench official-plan --omega-attempt-feedback feedback.json --json",
          status: "ready",
          executed: false
        }
      ],
      createdAt: "2026-06-06T12:06:00.000Z"
    });

    expect(receipt.scoreLoop.strategy).toMatchObject({
      attemptFeedbackBridgeHint: feedbackHint,
      attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
    });
    expect(receipt.feedbackHandoff).toMatchObject({
      required: true,
      attemptFeedbackStepId: "attempt-feedback",
      attemptFeedbackStepIndex: 0,
      attemptFeedbackStepStatus: "ready",
      attemptFeedbackStepExecuted: false,
      attemptFeedbackCommandMatched: true,
      attemptFeedbackOutputPath: "feedback.json",
      officialPlanStepId: "official-plan",
      officialPlanStepIndex: 1,
      officialPlanAttemptFeedbackPath: "feedback.json",
      beforeOfficialPlan: true,
      officialPlanConsumesAttemptFeedback: true,
      bridgeHint: feedbackHint,
      bridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
    });
  });

  it("moves from a clean one-trial smoke to a five-task public pass@5 rung", () => {
    const plan = createTerminalBenchScoreLadderPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          totalTrials: 1,
          resolvedTrials: 1,
          unresolvedTrials: 0,
          accuracy: 1,
          passAtK: {}
        },
        scoring: {
          latestScore: 0,
          bestScore: 0,
          metricAvailable: false
        },
        decision: {
          action: "broaden-public-subset",
          readyForBroaderRun: true,
          latestProofPosture: "clean",
          blockers: []
        },
        commands: {
          repairCommands: [],
          officialPlan: "omega bench official-plan --omega-agent --runner-launcher uvx --agent-kwarg omega_max_turns=8 --agent-kwarg omega_bridge_timeout_sec=300 --agent-kwarg omega_attempt_strategies=stale --omega-attempt-feedback feedback.json --json",
          officialPreflight: "omega bench schedule-preflight --omega-agent --runner-launcher uvx --agent-kwarg omega_verification_retry_count=1 --agent-kwarg omega_verification_retry_max_turns=8 --agent-kwarg omega_timeout_recovery_max_turns=2 --agent-kwarg omega_timeout_recovery_attempt_timeout_ms=90000 --agent-kwarg omega_verification_retry_attempt_timeout_ms=80000 --json"
        }
      }),
      scoreLoopPath: ".omega/smoke.score-loop.json",
      outputRoot: ".omega/tbench-ladder-proof",
      runIdPrefix: "omega proof",
      envFile: ".env",
      model: "futureagi/omega-terminal",
      apiKeyEnv: "OPENAI_API_KEY",
      createdAt: "2026-06-06T12:30:00.000Z"
    });

    expect(plan.decision).toMatchObject({
      action: "run-ladder-rung",
      status: "ready",
      inferredCompletedRungId: "smoke-1",
      selectedRungId: "public-5"
    });
    expect(plan.commands.officialPlan).toContain("--n-tasks 5");
    expect(plan.commands.officialPlan).toContain("--n-attempts 5");
    expect(plan.commands.officialPlan).toContain("--runner-launcher uvx");
    expect(plan.commands.officialPlan).toContain("--agent-kwarg omega_max_turns=8");
    expect(plan.commands.officialPlan).toContain("--agent-kwarg omega_bridge_timeout_sec=300");
    expect(plan.commands.officialPlan).toContain("--agent-kwarg omega_verification_retry_count=1");
    expect(plan.commands.officialPlan).toContain("--agent-kwarg omega_verification_retry_max_turns=8");
    expect(plan.commands.officialPlan).toContain("--agent-kwarg omega_timeout_recovery_max_turns=2");
    expect(plan.commands.officialPlan).toContain("--agent-kwarg omega_timeout_recovery_attempt_timeout_ms=90000");
    expect(plan.commands.officialPlan).toContain("--agent-kwarg omega_verification_retry_attempt_timeout_ms=80000");
    expect(plan.commands.officialPlan).not.toContain("omega_attempt_strategies=stale");
    expect(plan.commands.officialPlan).toContain("--omega-attempt-feedback feedback.json");
    expect(plan.commands.officialPreflight).toContain("--run-id omega-proof-public-5");
    expect(plan.commands.officialPreflight).toContain("--n-tasks 5");
    expect(plan.commands.officialPreflight).toContain("--n-attempts 5");
    expect(plan.commands.officialPreflight).toContain("--n-concurrent 1");
    expect(plan.commands.officialPreflight).toContain("--runner-launcher uvx");
    expect(plan.commands.officialPreflight).toContain("--runner-env-file .env");
    expect(plan.commands.officialRun).toContain("--runner-env-file .env");
    expect(plan.commands.scoreLoop).toContain("--official-feedback");
    expect(plan.commands.scoreLoop).toContain("--target-score 0.85");
    expect(plan.commands.scoreLoop).toContain("--runner-env-file .env");
    expect(summarizeTerminalBenchScoreLadderPlan(plan)).toMatchObject({
      ladderAction: "run-ladder-rung",
      status: "ready",
      selectedRungId: "public-5",
      uiDeferred: true
    });
    expect(parseTerminalBenchScoreLadderPlan({ ladderPlan: terminalBenchScoreLadderPlanToJson(plan) }).planId).toBe(plan.planId);
  });

  it("broadens clean resolved smoke telemetry even when resolved bridge retry counters are present", () => {
    const plan = createTerminalBenchScoreLadderPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          totalTrials: 1,
          resolvedTrials: 1,
          unresolvedTrials: 0,
          accuracy: 1,
          passAtK: {},
          bridgeRetryPolicyTrials: 1,
          bridgeRetryPolicyPlanCount: 2,
          bridgeRetryPolicyRetriesUsed: 1,
          bridgeRetryPolicyExhausted: 1,
          bridgeRetryPolicyIntegrityBlocked: 0,
          bridgeRetryPolicyZeroBudgetBlocked: 0,
          bridgeRetryFocusCounts: { verification: 2 },
          bridgeRetryStoppedReasonCounts: { "retry count exhausted": 1 }
        },
        scoring: {
          latestScore: 1,
          bestScore: 1,
          metricAvailable: false
        },
        taskFocus: {
          unresolvedTaskIds: [],
          retryExhaustedTaskIds: [],
          retryFailClosedTaskIds: []
        },
        decision: {
          action: "rerun-feedback",
          readyForBroaderRun: false,
          latestProofPosture: "clean",
          latestScoreMeetsTarget: true,
          blockers: ["latest run does not expose the requested metric pass@5"],
          recommendations: ["Create attempt feedback and rerun pass@5 strategies until clean pass@5 reaches the target."]
        }
      }),
      scoreLoopPath: ".omega/resolved-smoke.score-loop.json",
      outputRoot: ".omega/tbench-ladder-proof",
      createdAt: "2026-06-06T12:31:00.000Z"
    });

    expect(plan.decision).toMatchObject({
      action: "run-ladder-rung",
      status: "ready",
      inferredCompletedRungId: "smoke-1",
      selectedRungId: "public-5",
      blockers: []
    });
    expect(plan.commands.officialPlan).toContain("--n-tasks 5");
    expect(plan.commands.officialPlan).toContain("--n-attempts 5");
    expect(plan.commands.officialPreflight).toContain("--n-tasks 5");
    expect(plan.commands.officialPreflight).toContain("--n-attempts 5");
    expect(plan.commands.officialPreflight).toContain("--n-concurrent 1");
    expect(summarizeTerminalBenchScoreLadderPlan(plan)).toMatchObject({
      ladderAction: "run-ladder-rung",
      status: "ready",
      selectedRungId: "public-5",
      blockers: 0
    });
    expect(plan.summary).toContain("latest pass@5 unavailable");
    expect(plan.summary).not.toContain("latest pass@5=1.0000");
  });

  it("does not broaden a public pass@5 rung when pass@5 is missing", () => {
    const plan = createTerminalBenchScoreLadderPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          totalTrials: 25,
          resolvedTrials: 18,
          unresolvedTrials: 7,
          accuracy: 0.72,
          passAtK: {}
        },
        scoring: {
          latestScore: 0,
          bestScore: 0,
          metricAvailable: false
        },
        decision: {
          action: "rerun-feedback",
          readyForBroaderRun: false,
          latestProofPosture: "clean",
          blockers: ["latest run does not expose the requested metric pass@5"]
        }
      }),
      scoreLoopPath: ".omega/public-5.score-loop.json",
      createdAt: "2026-06-06T12:35:00.000Z"
    });

    expect(plan.decision).toMatchObject({
      action: "run-ladder-rung",
      status: "ready",
      inferredCompletedRungId: "smoke-1",
      selectedRungId: "public-5"
    });
    expect(plan.current.latestPassAt5).toBeUndefined();
    expect(plan.commands.officialPlan).toContain("--n-tasks 5");
    expect(plan.commands.officialPlan).toContain("--n-attempts 5");
  });

  it("broadens from public-5 only after clean pass@5 evidence is promotion-grade", () => {
    const plan = createTerminalBenchScoreLadderPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          totalTrials: 25,
          resolvedTrials: 25,
          unresolvedTrials: 0,
          accuracy: 1,
          passAtK: { "5": 0.92 },
          attemptStrategyDistinctCount: 5,
          attemptStrategyMissingTrials: 0,
          attemptStrategyPassAt5Tasks: 5,
          attemptStrategyDiversePassAt5Tasks: 5,
          attemptStrategyCollapsedPassAt5Tasks: 0
        },
        scoring: {
          latestScore: 0.92,
          bestScore: 0.92,
          metricAvailable: true
        },
        decision: {
          action: "broaden-public-subset",
          readyForBroaderRun: true,
          latestProofPosture: "clean",
          latestScoreMeetsTarget: true,
          blockers: []
        },
        repairQueue: []
      }),
      scoreLoopPath: ".omega/public-5.score-loop.json",
      createdAt: "2026-06-06T12:36:00.000Z"
    });

    expect(plan.decision).toMatchObject({
      action: "run-ladder-rung",
      status: "ready",
      inferredCompletedRungId: "public-5",
      selectedRungId: "public-20"
    });
    expect(plan.commands.officialPlan).toContain("--n-tasks 20");
    expect(plan.commands.officialPlan).toContain("--n-attempts 5");
  });

  it("repeats a pass@5 rung when strategy proof covers fewer tasks than the rung requires", () => {
    const plan = createTerminalBenchScoreLadderPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          totalTrials: 25,
          resolvedTrials: 25,
          unresolvedTrials: 0,
          accuracy: 1,
          passAtK: { "5": 0.92 },
          attemptStrategyDistinctCount: 5,
          attemptStrategyMissingTrials: 0,
          attemptStrategyPassAt5Tasks: 1,
          attemptStrategyDiversePassAt5Tasks: 1,
          attemptStrategyCollapsedPassAt5Tasks: 0
        },
        scoring: {
          latestScore: 0.92,
          bestScore: 0.92,
          metricAvailable: true
        },
        decision: {
          action: "broaden-public-subset",
          readyForBroaderRun: true,
          latestProofPosture: "clean",
          latestScoreMeetsTarget: true,
          blockers: []
        },
        repairQueue: []
      }),
      scoreLoopPath: ".omega/public-5.score-loop.json",
      createdAt: "2026-06-06T12:36:30.000Z"
    });

    expect(plan.decision).toMatchObject({
      action: "run-ladder-rung",
      status: "ready",
      inferredCompletedRungId: "smoke-1",
      selectedRungId: "public-5",
      promotionBlockers: [
        "latest pass@5 attempt-strategy proof covers 1 of 5 expected tasks"
      ]
    });
    expect(plan.commands.officialPlan).toContain("--n-tasks 5");
    expect(plan.commands.officialPlan).toContain("--n-attempts 5");
  });

  it("keeps a clean but below-target public pass@5 run on the same rung", () => {
    const plan = createTerminalBenchScoreLadderPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          totalTrials: 25,
          resolvedTrials: 20,
          unresolvedTrials: 5,
          accuracy: 0.8,
          passAtK: { "5": 0.8 },
          attemptStrategyDistinctCount: 5,
          attemptStrategyMissingTrials: 0,
          attemptStrategyPassAt5Tasks: 5,
          attemptStrategyDiversePassAt5Tasks: 5,
          attemptStrategyCollapsedPassAt5Tasks: 0
        },
        scoring: {
          latestScore: 0.8,
          bestScore: 0.8,
          metricAvailable: true
        },
        decision: {
          action: "rerun-feedback",
          readyForBroaderRun: false,
          latestProofPosture: "clean",
          latestScoreMeetsTarget: false,
          blockers: ["latest pass@5 0.8000 is below target 0.8500"]
        }
      }),
      scoreLoopPath: ".omega/public-5.score-loop.json",
      createdAt: "2026-06-06T12:37:00.000Z"
    });

    expect(plan.decision).toMatchObject({
      action: "run-ladder-rung",
      status: "ready",
      inferredCompletedRungId: "smoke-1",
      selectedRungId: "public-5"
    });
  });

  it("repeats a public pass@5 rung when attempt-strategy diversity collapses", () => {
    const plan = createTerminalBenchScoreLadderPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          totalTrials: 25,
          resolvedTrials: 25,
          unresolvedTrials: 0,
          accuracy: 1,
          passAtK: { "5": 0.92 },
          attemptStrategyDistinctCount: 1,
          attemptStrategyMissingTrials: 0,
          attemptStrategyPassAt5Tasks: 5,
          attemptStrategyDiversePassAt5Tasks: 0,
          attemptStrategyCollapsedPassAt5Tasks: 5
        },
        scoring: {
          latestScore: 0.92,
          bestScore: 0.92,
          metricAvailable: true
        },
        decision: {
          action: "broaden-public-subset",
          readyForBroaderRun: true,
          latestProofPosture: "clean",
          latestScoreMeetsTarget: true,
          blockers: []
        },
        repairQueue: []
      }),
      scoreLoopPath: ".omega/public-5.score-loop.json",
      createdAt: "2026-06-06T12:38:00.000Z"
    });

    expect(plan.decision).toMatchObject({
      action: "run-ladder-rung",
      status: "ready",
      inferredCompletedRungId: "smoke-1",
      selectedRungId: "public-5",
      promotionBlockers: [
        "latest pass@5 attempt-strategy diversity collapsed for 5 tasks"
      ]
    });
    expect(plan.current).toMatchObject({
      attemptStrategyDistinctCount: 1,
      attemptStrategyPassAt5Tasks: 5,
      attemptStrategyDiversePassAt5Tasks: 0,
      attemptStrategyCollapsedPassAt5Tasks: 5
    });
    expect(plan.commands.officialPlan).toContain("--n-tasks 5");
    expect(plan.commands.officialPlan).toContain("--n-attempts 5");
  });

  it("blocks broadening when score-loop proof or repair blockers remain", () => {
    const plan = createTerminalBenchScoreLadderPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          bridgeVerificationFailed: 1,
          bridgeVerificationMissing: 1
        },
        taskFocus: {
          bridgeProcessFailureTaskIds: ["task-bridge"],
          proofGapTaskIds: ["task-bridge"],
          unresolvedTaskIds: ["task-bridge"]
        },
        decision: {
          action: "repair",
          latestProofPosture: "blocked",
          blockers: ["latest run has blocked proof posture", "1 score-loop repair task(s) remain"]
        },
        repairQueue: [
          {
            taskId: "task-bridge",
            priority: 1
          }
        ],
        commands: {
          scoreLoopDispatch: "omega bench score-loop-dispatch score-loop.json --json",
          repairCommands: ["omega bench repair task-bridge --safe-integrity --json"]
        }
      }),
      scoreLoopPath: ".omega/score-loop.json"
    });

    expect(plan.decision).toMatchObject({
      action: "repair-before-broadening",
      status: "blocked",
      broadenAllowed: false
    });
    expect(plan.decision.inferredCompletedRungId).toBeUndefined();
    expect(plan.decision.blockers).toEqual(expect.arrayContaining([
      "latest evidence has failed or missing bridge-verification proof",
      "1 score-loop repair task(s) remain"
    ]));
    expect(plan.commands.officialPlan).toBeUndefined();
    expect(plan.commands.repairDispatch).toBe("omega bench score-loop-dispatch score-loop.json --json");
    expect(plan.commands.repairCommands[0]).toContain("--safe-integrity");
  });

  it("does not mark a below-target leaderboard pass@5 run complete", () => {
    const plan = createTerminalBenchScoreLadderPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          runKind: "leaderboard",
          totalTrials: 250,
          resolvedTrials: 200,
          unresolvedTrials: 50,
          accuracy: 0.8,
          passAtK: { "5": 0.8 }
        },
        scoring: {
          latestScore: 0.8,
          bestScore: 0.8,
          metricAvailable: true
        },
        decision: {
          action: "rerun-feedback",
          readyForBroaderRun: false,
          readyForSubmissionDryRun: false,
          latestProofPosture: "clean",
          latestRunKind: "leaderboard",
          latestLeaderboardCompatible: true,
          latestScoreMeetsTarget: false,
          blockers: ["latest pass@5 0.8000 is below target 0.8500"]
        }
      }),
      scoreLoopPath: ".omega/leaderboard.score-loop.json",
      createdAt: "2026-06-06T12:40:00.000Z"
    });

    expect(plan.decision).toMatchObject({
      action: "run-ladder-rung",
      status: "ready",
      selectedRungId: "full-pass5"
    });
    expect(plan.decision.inferredCompletedRungId).toBeUndefined();
    expect(plan.commands.officialPlan).toContain("--preset leaderboard-top5");
    expect(plan.commands.officialPlan).not.toContain("--n-tasks");
  });

  it("creates redacted run-chain receipts for the selected ladder rung", () => {
    const plan = createTerminalBenchScoreLadderPlan({
      scoreLoopPlan: scoreLoopPlanFixture({
        latest: {
          totalTrials: 1,
          resolvedTrials: 1,
          unresolvedTrials: 0,
          accuracy: 1,
          passAtK: {}
        },
        scoring: {
          latestScore: 0,
          bestScore: 0,
          metricAvailable: false
        },
        decision: {
          action: "broaden-public-subset",
          readyForBroaderRun: true,
          latestProofPosture: "clean",
          blockers: []
        }
      }),
      scoreLoopPath: ".omega/smoke.score-loop.json",
      createdAt: "2026-06-06T12:45:00.000Z"
    });

    const receipt = createTerminalBenchScoreLadderRunChainReceipt({
      ladderPlan: plan,
      ladderPlanPath: ".omega/score-ladder.json",
      requiredAction: "run-ladder-rung",
      requiredActionPassed: true,
      executionMode: "execute",
      executed: true,
      createdAt: "2026-06-06T12:46:00.000Z",
      steps: [
        {
          id: "attempt-feedback",
          command: plan.commands.attemptFeedback!,
          executable: "omega",
          argv: ["omega", "bench", "attempt-feedback", "--out", "feedback.json", "--json"],
          status: "passed",
          executed: true,
          startedAt: "2026-06-06T12:46:00.000Z",
          endedAt: "2026-06-06T12:46:00.100Z",
          durationMs: 100,
          exitCode: 0,
          stdout: "omega-secret attempt feedback raw terminal log"
        },
        {
          id: "official-plan",
          command: plan.commands.officialPlan!,
          executable: "omega",
          argv: ["omega", "bench", "official-plan", "--omega-attempt-feedback", "feedback.json", "--json"],
          status: "passed",
          executed: true,
          startedAt: "2026-06-06T12:46:00.100Z",
          endedAt: "2026-06-06T12:46:00.400Z",
          durationMs: 300,
          exitCode: 0,
          stdout: "omega-secret raw terminal log"
        },
        {
          id: "official-run",
          command: plan.commands.officialRun!,
          executable: "omega",
          argv: ["omega", "bench", "official-run", "--json"],
          status: "failed",
          executed: true,
          startedAt: "2026-06-06T12:46:00.400Z",
          endedAt: "2026-06-06T12:46:01.000Z",
          durationMs: 600,
          exitCode: 7,
          stderr: "solution.sh failed"
        }
      ]
    });

    expect(receipt).toMatchObject({
      protocol: "omega-terminal-bench-score-ladder-run-chain/v0",
      ladderPlan: {
        planId: plan.planId,
        path: ".omega/score-ladder.json"
      },
      decision: {
        action: "run-ladder-rung",
        requiredAction: "run-ladder-rung",
        requiredActionPassed: true,
        selectedRungId: "public-5"
      },
      chain: {
        mode: "execute",
        executed: true,
        status: "failed",
        failedStepId: "official-run",
        durationMs: 1000
      },
      feedbackHandoff: {
        required: true,
        attemptFeedbackStepIndex: 0,
        attemptFeedbackStepStatus: "passed",
        attemptFeedbackStepExecuted: true,
        officialPlanStepIndex: 1,
        beforeOfficialPlan: true,
        officialPlanConsumesAttemptFeedback: true
      },
      integrity: {
        rawOutputStored: false,
        promotionAllowed: false
      }
    });
    const receiptJson = JSON.stringify(terminalBenchScoreLadderRunChainReceiptToJson(receipt));
    expect(receiptJson).not.toContain("omega-secret raw terminal log");
    expect(receiptJson).not.toContain("solution.sh failed");
    expect(receipt.chain.steps[0].stdout).toMatchObject({
      stored: false
    });
    expect(receipt.chain.steps[0]).toMatchObject({
      startedAt: "2026-06-06T12:46:00.000Z",
      endedAt: "2026-06-06T12:46:00.100Z",
      durationMs: 100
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
  readonly metadata?: TerminalBenchScoreLoopPlan["metadata"];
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
      runKind: "public-subset",
      totalTrials: 5,
      resolvedTrials: 3,
      unresolvedTrials: 2,
      accuracy: 0.6,
      passAtK: { "5": 0.5 },
      attemptStrategyCounts: {},
      attemptStrategyDistinctCount: 0,
      attemptStrategyMissingTrials: 0,
      attemptStrategyPassAt5Tasks: 0,
      attemptStrategyDiversePassAt5Tasks: 0,
      attemptStrategyCollapsedPassAt5Tasks: 0,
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
      integrityViolations: 0,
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
    summary: "score-loop fixture",
    metadata: overrides.metadata
  };
  return plan as unknown as TerminalBenchScoreLoopPlan;
}
