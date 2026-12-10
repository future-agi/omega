import { describe, expect, it } from "vitest";
import {
  OMEGA_TERMINAL_BENCH_SCORE_LOOP_PROTOCOL,
  OMEGA_TERMINAL_BENCH_SCORE_LOOP_RUN_NEXT_RECEIPT_PROTOCOL,
  createTerminalBenchOfficialFailureFeedback,
  createTerminalBenchScoreLoopRunChainReceipt,
  createTerminalBenchScoreLoopRunNextReceipt,
  createTerminalBenchScoreLoopPlan,
  summarizeTerminalBenchScoreLoopPlan,
  terminalBenchScoreLoopPlanToJson,
  terminalBenchScoreLoopRunChainReceiptToJson,
  terminalBenchScoreLoopRunNextReceiptToJson
} from "./index.js";
import type {
  TerminalBenchAttemptStrategyFeedback,
  TerminalBenchOfficialFailureFeedback,
  TerminalBenchOfficialRunKind,
  TerminalBenchOfficialRunEvidence,
  TerminalBenchOfficialTrialEvidence
} from "./index.js";

describe("Terminal-Bench score loop", () => {
  it("compares official runs and produces the next score-climbing focus", () => {
    const previous = officialEvidenceFixture({
      id: "tb-prev",
      runId: "omega-public-subset-001",
      importedAt: "2026-06-05T10:00:00.000Z",
      pass5: 0.3,
      trials: [
        trial("task-a", true, "passed"),
        trial("task-b", false, "passed"),
        trial("task-c", false, "missing")
      ]
    });
    const latest = officialEvidenceFixture({
      id: "tb-latest",
      runId: "omega-public-subset-002",
      importedAt: "2026-06-05T11:00:00.000Z",
      pass5: 0.4,
      trials: [
        trial("task-a", false, "missing"),
        trial("task-b", false, "failed", 1),
        trial("task-c", true, "passed")
      ]
    });
    const attemptFeedback: TerminalBenchAttemptStrategyFeedback = {
      protocol: "omega-terminal-bench-attempt-strategy-feedback/v0",
      feedbackId: "tb-attempt-feedback-score-loop",
      fingerprint: "feedback-fingerprint",
      createdAt: "2026-06-05T11:05:00.000Z",
      recommendedStrategyIds: ["dependency-scout", "test-first"],
      metrics: {
        unresolvedOfficialTrials: 2,
        officialBridgePrivateProbeVerificationGaps: 1
      } as TerminalBenchAttemptStrategyFeedback["metrics"],
      findings: [
        {
          findingId: "feedback-private-probe-gap",
          kind: "official_bridge_verification_gap",
          summary: "Previous local verification was too narrow for official unresolved trials.",
          strategyIds: ["dependency-scout", "test-first"],
          evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest/trials/task-b"]
        }
      ],
      sourceRepairRunIds: [],
      sourceOfficialFailureFeedbackIds: [],
      sourcePatchCaptureIds: [],
      sourcePatchPolicyEvalIds: [],
      summary: "dependency scout first"
    };

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [previous, latest],
      attemptFeedback,
      officialFailureFeedbacks: [
        createTerminalBenchOfficialFailureFeedback({
          evidence: latest,
          evidencePath: "latest-evidence.json",
          now: "2026-06-05T11:06:00.000Z"
        })
      ],
      presetId: "leaderboard-top5",
      metric: "pass@5",
      requiredScore: 0.83,
      commands: {
        attemptFeedback: "omega bench attempt-feedback --official-evidence latest.json --out feedback.json --json",
        officialPlan: "omega bench official-plan --omega-agent --omega-attempt-feedback feedback.json --json",
        repairCommands: ["omega bench repair <task-dir-for-task-b> --safe-integrity"]
      },
      createdAt: "2026-06-05T11:10:00.000Z"
    });

    expect(plan).toMatchObject({
      protocol: OMEGA_TERMINAL_BENCH_SCORE_LOOP_PROTOCOL,
      target: {
        presetId: "leaderboard-top5",
        metric: "pass@5",
        requiredScore: 0.83
      },
      runs: {
        count: 2,
        latestRunId: "omega-public-subset-002",
        previousRunId: "omega-public-subset-001"
      },
      scoring: {
        latestScore: 0.4,
        previousScore: 0.3,
        bestScore: 0.4,
        gapToRequired: 0.42999999999999994,
        metricAvailable: true
      },
      history: {
        metric: "pass@5",
        count: 2,
        bestRunId: "omega-public-subset-002",
        bestScore: 0.4,
        latestTrend: "improved",
        latestDeltaFromBestBefore: 0.10000000000000003,
        cleanRuns: 0,
        attentionRuns: 1,
        blockedRuns: 1,
        runs: [
          expect.objectContaining({
            evidenceId: "tb-prev",
            runId: "omega-public-subset-001",
            score: 0.3,
            metricAvailable: true,
            bestScoreSoFar: 0.3,
            newBest: true,
            trend: "first",
            proofPosture: "attention",
            bridgeVerificationMissing: 1,
            integrityViolations: 0,
            totalInputTokens: 0,
            totalOutputTokens: 0
          }),
          expect.objectContaining({
            evidenceId: "tb-latest",
            runId: "omega-public-subset-002",
            score: 0.4,
            deltaFromPrevious: 0.10000000000000003,
            deltaFromBestBefore: 0.10000000000000003,
            bestScoreSoFar: 0.4,
            newBest: true,
            trend: "improved",
            proofPosture: "blocked",
            bridgeVerificationFailed: 1,
            integrityViolations: 1
          })
        ]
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
        blockers: expect.arrayContaining([
          "latest run has blocked proof posture from integrity, generated-stub, failed bridge, or unfinished-trajectory evidence",
          "2 score-loop repair task(s) remain",
          "latest pass@5 0.4000 is below target 0.8300",
          "no clean proof-grade score run exists yet"
        ]),
        recommendations: ["Dispatch the score-loop repair queue before spending more broad public-subset or leaderboard budget."]
      },
      taskFocus: {
        unresolvedTaskIds: ["task-a", "task-b"],
        recurrentUnresolvedTaskIds: ["task-b"],
        newlyResolvedTaskIds: ["task-c"],
        regressedTaskIds: ["task-a"],
        proofGapTaskIds: ["task-a", "task-b"],
        generatedArtifactStubTaskIds: [],
        integrityViolationTaskIds: ["task-b"]
      },
      repairQueue: {
        0: {
          priority: 1,
          taskId: "task-b",
          issueKinds: ["integrity-violation", "recurrent-unresolved", "unresolved", "proof-gap"],
          severity: "critical",
          recurrent: true,
          regressed: false,
          resolvedInLatest: false,
          workerHint: "integrity-review",
          recommendedStrategyIds: expect.arrayContaining(["spec-audit", "adversarial-verifier"]),
          reasons: expect.arrayContaining(["integrity_violation", "unresolved_official_trial", "bridge_verification_failed"])
        },
        1: {
          priority: 2,
          taskId: "task-a",
          issueKinds: ["regression", "unresolved", "proof-gap"],
          severity: "warning",
          recurrent: false,
          regressed: true,
          resolvedInLatest: false,
          workerHint: "regression-repair"
        }
      },
      strategy: {
        source: "attempt-feedback",
        recommendedStrategyIds: ["dependency-scout", "test-first"],
        strategyEnv: "dependency-scout,test-first"
      },
      commands: {
        decisionCommand: "omega bench repair <task-dir-for-task-b> --safe-integrity"
      },
      metadata: {
        attemptFeedbackBridgeHint: "strategies=dependency-scout,test-first;findings=official_bridge_verification_gap;metrics=unresolved=2,private_probe_gap=1",
        attemptFeedbackBridgeHintEnv: "OMEGA_TB_ATTEMPT_FEEDBACK_HINT=strategies=dependency-scout,test-first;findings=official_bridge_verification_gap;metrics=unresolved=2,private_probe_gap=1"
      }
    });
    expect(plan.scoring.deltaFromPrevious).toBeCloseTo(0.1);
    expect(plan.repairQueue[0]?.repairCommandArgs).toEqual([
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
    ]);
    expect(plan.repairQueue[0]?.repairCommand).toContain("omega bench repair <task-dir-for-task-b>");
    expect(plan.repairQueue[0]?.harborRepairProofCommand).toContain("omega bench harbor-repair-proof latest-evidence.json --task-id task-b");
    expect(plan.repairQueue[0]?.proofContract).toMatchObject({
      safeIntegrityRequired: true,
      pristineValidationRequired: true,
      harborRepairProofRequired: true,
      harborRepairProofCheckRequired: true,
      capturePatchRequired: true,
      zeroIntegrityViolationsRequired: true,
      promotionAllowed: false,
      commandGaps: [],
      satisfied: true
    });
    expect(plan.repairQueue[0]?.proofContract.requiredRepairCommandFlags).toEqual(expect.arrayContaining([
      "--safe-integrity",
      "--repair-store",
      "--repair-run-id",
      "--checkpoint-store",
      "--snapshot-store",
      "--capture-patch"
    ]));
    expect(plan.repairQueue[0]?.proofContract.requiredProofCommandFlags).toEqual(expect.arrayContaining([
      "--repair-store",
      "--repair-run-id",
      "--check"
    ]));
    expect(plan.repairQueue[0]?.evidenceRefs).toEqual(expect.arrayContaining([
      expect.stringContaining("omega://terminal-bench/official-evidence/tb-latest")
    ]));
    expect(plan.nextActions).toEqual(expect.arrayContaining([
      "Stop broad runs until bridge integrity violations are repaired and re-imported.",
      "Repair missing or failed bridge-verification proof before using the run for leaderboard readiness.",
      "Create attempt feedback, rerun with feedback-ranked pass@5 strategies, and attach Harbor repair proofs for unresolved trials."
    ]));
    expect(terminalBenchScoreLoopPlanToJson(plan)).toMatchObject({
      planId: plan.planId,
      integrity: {
        benchmarkPrivate: true,
        rawTrialInstructionImported: false,
        promotionAllowed: false
      }
    });
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      planId: plan.planId,
      latestScore: 0.4,
      bestRunId: "omega-public-subset-002",
      bestScore: 0.4,
      latestTrend: "improved",
      cleanRuns: 0,
      attentionRuns: 1,
      blockedRuns: 1,
      decisionAction: "repair",
      readyForBroaderRun: false,
      readyForSubmissionDryRun: false,
      latestProofPosture: "blocked",
      bestCleanScore: 0,
      latestScoreMeetsTarget: false,
      bestCleanScoreMeetsTarget: false,
      blockers: 4,
      repairQueueTasks: 2,
      nextRepairTaskId: "task-b",
      unresolvedTasks: 2,
      proofGapTasks: 2,
      generatedArtifactStubTasks: 0,
      integrityViolationTasks: 1,
      recommendedStrategyIds: ["dependency-scout", "test-first"],
      attemptFeedbackBridgeHint: "strategies=dependency-scout,test-first;findings=official_bridge_verification_gap;metrics=unresolved=2,private_probe_gap=1",
      attemptFeedbackBridgeHintEnv: "OMEGA_TB_ATTEMPT_FEEDBACK_HINT=strategies=dependency-scout,test-first;findings=official_bridge_verification_gap;metrics=unresolved=2,private_probe_gap=1"
    });
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      decisionCommandAvailable: true,
      decisionCommand: "omega bench repair <task-dir-for-task-b> --safe-integrity"
    });
    expect(JSON.stringify(plan)).not.toContain("private task instruction");
  });

  it("keeps pass@5 trial names and ignores stale failure feedback for the latest queue", () => {
    const stale = officialEvidenceFixture({
      id: "tb-stale",
      runId: "omega-public-subset-stale",
      importedAt: "2026-06-05T09:00:00.000Z",
      pass5: 0.1,
      trials: [
        trial("task-x", false, "failed")
      ]
    });
    const latest = officialEvidenceFixture({
      id: "tb-latest-pass5",
      runId: "omega-public-subset-pass5",
      importedAt: "2026-06-05T12:00:00.000Z",
      pass5: 0.5,
      trials: [
        trial("task-x", true, "passed", 0, "task-x__attempt-1"),
        trial("task-x", false, "missing", 0, "task-x__attempt-2")
      ]
    });
    const staleFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence: stale,
      evidencePath: "stale-evidence.json",
      now: "2026-06-05T09:05:00.000Z"
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      officialFailureFeedbacks: [staleFeedback],
      createdAt: "2026-06-05T12:05:00.000Z"
    });

    expect(plan.strategy.source).toBe("score-loop-task-focus");
    expect(plan.strategy.recommendedStrategyIds).not.toEqual(staleFeedback.recommendedStrategyIds);
    expect(plan.strategy.recommendedStrategyIds).toEqual(["spec-audit", "test-first", "adversarial-verifier", "baseline-repair", "dependency-scout"]);
    expect(plan.strategy.rationale).toMatchObject({
      source: "score-loop-task-focus",
      findingKinds: ["official_bridge_verification_gap", "official_unresolved_trial"],
      causeCounts: {
        official_bridge_verification_gap: 1,
        official_unresolved_trial: 1
      },
      sourceRefs: {
        officialEvidenceIds: ["tb-latest-pass5"],
        officialRunIds: ["omega-public-subset-pass5"]
      }
    });
    expect(plan.strategy.rationale?.strategyRationales[0]).toMatchObject({
      rank: 1,
      strategyId: "spec-audit",
      findingKinds: ["official_bridge_verification_gap", "official_unresolved_trial"]
    });
    expect(plan.commands.repairCommands).toEqual([]);
    expect(plan.repairQueue).toEqual([
      expect.objectContaining({
        priority: 1,
        taskId: "task-x",
        trialNames: ["task-x__attempt-1", "task-x__attempt-2"],
        issueKinds: ["unresolved", "proof-gap"],
        resolvedInLatest: false,
        workerHint: "task-repair",
        evidenceRefs: [],
        reasons: expect.arrayContaining(["unresolved_official_trial", "bridge_verification_missing"])
      })
    ]);
    expect(plan.repairQueue?.[0]).not.toHaveProperty("repairCommand");
    expect(plan.repairQueue?.[0]).not.toHaveProperty("harborRepairProofCommand");
    expect(plan.repairQueue?.[0]?.proofContract).toMatchObject({
      satisfied: false,
      commandGaps: [
        "harbor repair proof command not attached",
        "repair command not attached"
      ]
    });
    expect(JSON.stringify(plan.repairQueue)).not.toContain("stale-evidence");
    expect(JSON.stringify(plan.commands)).not.toContain("stale-evidence");
  });

  it("treats unresolved private-probe bridge passes as proof gaps without feedback", () => {
    const command = "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_headless_terminal_test.py";
    const baseTrial = trial("headless-terminal", false, "passed");
    const latest = officialEvidenceFixture({
      id: "tb-private-probe-gap",
      runId: "omega-private-probe-gap",
      importedAt: "2026-06-05T12:20:00.000Z",
      pass5: 0,
      trials: [
        {
          ...baseTrial,
          bridgeVerification: {
            ...baseTrial.bridgeVerification!,
            verificationCommand: command,
            observedOutput: "1 passed in 0.22s",
            assetGrounding: "README.md and provided interface were used to derive the private probe.",
            executedCommand: {
              commandSha256: "d".repeat(64),
              commandPreview: command,
              cwd: "/app",
              exitCode: 0,
              timedOut: false
            }
          }
        }
      ]
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      createdAt: "2026-06-05T12:25:00.000Z"
    });

    expect(plan.taskFocus).toMatchObject({
      unresolvedTaskIds: ["headless-terminal"],
      proofGapTaskIds: ["headless-terminal"]
    });
    expect(plan.strategy).toMatchObject({
      source: "score-loop-task-focus",
      recommendedStrategyIds: ["spec-audit", "test-first", "adversarial-verifier", "baseline-repair", "dependency-scout"]
    });
    expect(plan.strategy.rationale).toMatchObject({
      findingKinds: ["official_bridge_verification_gap", "official_unresolved_trial"],
      causeCounts: {
        official_bridge_verification_gap: 1,
        official_unresolved_trial: 1
      }
    });
    expect(plan.repairQueue).toEqual([
      expect.objectContaining({
        taskId: "headless-terminal",
        issueKinds: ["unresolved", "proof-gap"],
        reasons: expect.arrayContaining([
          "unresolved_official_trial",
          "private_probe_verification_gap"
        ])
      })
    ]);
  });

  it("preserves pass@5 attempt-strategy diversity in score-loop artifacts", () => {
    const latest = officialEvidenceFixture({
      id: "tb-diverse-pass5",
      runId: "omega-public-subset-diverse-pass5",
      importedAt: "2026-06-06T13:00:00.000Z",
      pass5: 0.9,
      trials: [
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-1", "baseline-repair"),
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-2", "test-first"),
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-3", "spec-audit"),
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-4", "dependency-scout"),
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-5", "adversarial-verifier")
      ]
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      metric: "pass@5",
      requiredScore: 0.85,
      createdAt: "2026-06-06T13:05:00.000Z"
    });

    expect(plan.latest).toMatchObject({
      attemptStrategyCounts: {
        "adversarial-verifier": 1,
        "baseline-repair": 1,
        "dependency-scout": 1,
        "spec-audit": 1,
        "test-first": 1
      },
      attemptStrategyDistinctCount: 5,
      attemptStrategyMissingTrials: 0,
      attemptStrategyPassAt5Tasks: 1,
      attemptStrategyDiversePassAt5Tasks: 1,
      attemptStrategyCollapsedPassAt5Tasks: 0
    });
    expect(plan.history.runs[0]).toMatchObject({
      attemptStrategyDistinctCount: 5,
      attemptStrategyPassAt5Tasks: 1,
      attemptStrategyDiversePassAt5Tasks: 1,
      attemptStrategyCollapsedPassAt5Tasks: 0
    });
    expect(plan.decision).toMatchObject({
      action: "broaden-public-subset",
      readyForBroaderRun: true
    });
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      attemptStrategyDistinctCount: 5,
      attemptStrategyMissingTrials: 0,
      attemptStrategyPassAt5Tasks: 1,
      attemptStrategyDiversePassAt5Tasks: 1,
      attemptStrategyCollapsedPassAt5Tasks: 0
    });
  });

  it("routes clean target-hit pass@5 runs back to feedback rerun when the portfolio collapses", () => {
    const latest = officialEvidenceFixture({
      id: "tb-collapsed-pass5",
      runId: "omega-public-subset-collapsed-pass5",
      importedAt: "2026-06-06T13:10:00.000Z",
      pass5: 0.9,
      trials: [
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-1", "baseline-repair"),
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-2", "baseline-repair"),
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-3", "baseline-repair"),
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-4", "baseline-repair"),
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-5", "baseline-repair")
      ]
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      metric: "pass@5",
      requiredScore: 0.85,
      commands: {
        attemptFeedback: "omega bench attempt-feedback --official-evidence collapsed.json --out feedback.json --json",
        officialPlan: "omega bench official-plan --omega-agent --omega-attempt-feedback feedback.json --json",
        repairCommands: []
      },
      createdAt: "2026-06-06T13:15:00.000Z"
    });

    expect(plan.latest).toMatchObject({
      attemptStrategyDistinctCount: 1,
      attemptStrategyMissingTrials: 0,
      attemptStrategyPassAt5Tasks: 1,
      attemptStrategyDiversePassAt5Tasks: 0,
      attemptStrategyCollapsedPassAt5Tasks: 1
    });
    expect(plan.decision).toMatchObject({
      action: "rerun-feedback",
      readyForBroaderRun: false,
      readyForSubmissionDryRun: false,
      latestProofPosture: "clean",
      latestScoreMeetsTarget: true,
      bestCleanScoreMeetsTarget: true,
      blockers: [
        "latest pass@5 attempt-strategy diversity collapsed for 1 task"
      ]
    });
    expect(plan.commands.decisionCommand).toBe("omega bench attempt-feedback --official-evidence collapsed.json --out feedback.json --json");
    expect(plan.nextActions).toEqual(expect.arrayContaining([
      "Regenerate the pass@5 run through distinct Omega attempt strategies before broadening or submission dry-run.",
      "Create attempt feedback and rerun pass@5 strategies until clean pass@5 reaches the target."
    ]));
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      decisionAction: "rerun-feedback",
      readyForBroaderRun: false,
      blockers: 1,
      attemptStrategyDistinctCount: 1,
      attemptStrategyCollapsedPassAt5Tasks: 1
    });
  });

  it("selects the executable cycle command for feedback reruns when the full chain is available", () => {
    const latest = officialEvidenceFixture({
      id: "tb-collapsed-pass5-cycle",
      runId: "omega-public-subset-collapsed-pass5-cycle",
      importedAt: "2026-06-06T13:20:00.000Z",
      pass5: 0.9,
      trials: [
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-1", "baseline-repair"),
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-2", "baseline-repair"),
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-3", "baseline-repair"),
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-4", "baseline-repair"),
        trial("task-pass5", true, "passed", 0, "task-pass5__attempt-5", "baseline-repair")
      ]
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      metric: "pass@5",
      requiredScore: 0.85,
      commands: {
        attemptFeedback: "omega bench attempt-feedback --official-evidence collapsed.json --out feedback.json --json",
        officialPlan: "omega bench official-plan --omega-agent --omega-attempt-feedback feedback.json --out manifest.json --json",
        officialPreflight: "omega bench official-run --manifest manifest.json --dry-run --json",
        officialRun: "omega bench official-run --manifest manifest.json --import --evidence-out evidence.json --feedback-out failures.json --json",
        officialImport: "omega bench official-import run --manifest manifest.json --out evidence.json --feedback-out failures.json --json",
        officialGate: "omega bench official-gate evidence.json --out gate.json --json",
        dashboard: "omega bench dashboard --official-evidence evidence.json --gate-result gate.json --out dashboard.json --json",
        scoreLoopCycleRun: "omega bench score-loop-cycle-run score-loop.json --json",
        scoreLoopRunChain: "omega bench score-loop-run-chain score-loop.json --json",
        repairCommands: []
      },
      createdAt: "2026-06-06T13:25:00.000Z"
    });

    expect(plan.decision.action).toBe("rerun-feedback");
    expect(plan.commands.decisionCommand).toBe("omega bench score-loop-cycle-run score-loop.json --json");
  });

  it("ignores explicit attempt feedback when provenance points to stale evidence", () => {
    const stale = officialEvidenceFixture({
      id: "tb-stale-attempt-source",
      runId: "omega-public-subset-stale-attempt",
      importedAt: "2026-06-05T09:00:00.000Z",
      pass5: 0.2,
      trials: [
        trial("task-old", false, "failed")
      ]
    });
    const latest = officialEvidenceFixture({
      id: "tb-latest-attempt-source",
      runId: "omega-public-subset-latest-attempt",
      importedAt: "2026-06-05T12:00:00.000Z",
      pass5: 0.4,
      trials: [
        trial("task-new", false, "missing")
      ]
    });
    const staleAttemptFeedback: TerminalBenchAttemptStrategyFeedback = {
      protocol: "omega-terminal-bench-attempt-strategy-feedback/v0",
      feedbackId: "tb-attempt-feedback-stale-source",
      fingerprint: "stale-feedback-fingerprint",
      createdAt: "2026-06-05T09:05:00.000Z",
      recommendedStrategyIds: ["dependency-scout"],
      metrics: {} as TerminalBenchAttemptStrategyFeedback["metrics"],
      findings: [],
      sourceRepairRunIds: [],
      sourceOfficialFailureFeedbackIds: ["tb-official-feedback-stale"],
      sourceOfficialEvidenceIds: [stale.id],
      sourceOfficialRunIds: [latest.metadata.runId],
      sourcePatchCaptureIds: [],
      sourcePatchPolicyEvalIds: [],
      summary: "stale dependency scout"
    };
    const latestFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence: latest,
      evidencePath: "latest-evidence.json",
      now: "2026-06-05T12:05:00.000Z"
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [stale, latest],
      attemptFeedback: staleAttemptFeedback,
      officialFailureFeedbacks: [latestFeedback],
      createdAt: "2026-06-05T12:10:00.000Z",
      metadata: {
        attemptFeedbackBridgeHint: "omega-secret private task instruction from solution.sh raw terminal log",
        attemptFeedbackBridgeHintEnv: "OMEGA_TB_ATTEMPT_FEEDBACK_HINT=omega-secret",
        controllerNote: "kept"
      }
    });

    expect(plan.strategy.source).toBe("official-failure-feedback");
    expect(plan.strategy.recommendedStrategyIds).not.toEqual(staleAttemptFeedback.recommendedStrategyIds);
    expect(plan.strategy.recommendedStrategyIds).toEqual(latestFeedback.recommendedStrategyIds);
    expect(plan.metadata).toEqual({ controllerNote: "kept" });
  });

  it("falls back to trial-level bridge proof for legacy evidence summaries", () => {
    const fixture = officialEvidenceFixture({
      id: "tb-legacy-proof-summary",
      runId: "omega-legacy-proof-summary",
      importedAt: "2026-06-06T08:00:00.000Z",
      pass5: 0,
      trials: [
        trial("task-legacy", false, "missing")
      ]
    });
    const legacySummary = { ...fixture.summary } as Record<string, unknown>;
    delete legacySummary.bridgeVerificationPassed;
    delete legacySummary.bridgeVerificationFailed;
    delete legacySummary.bridgeVerificationMissing;
    delete legacySummary.bridgeVerificationExecutedCommandMatched;
    delete legacySummary.bridgeVerificationExecutedCommandMissing;
    delete legacySummary.bridgeVerificationExecutedCommandFailed;
    legacySummary.passAtK = {};
    const legacyEvidence = {
      ...fixture,
      summary: legacySummary as TerminalBenchOfficialRunEvidence["summary"]
    };

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [legacyEvidence],
      metric: "pass@5",
      requiredScore: 0.83,
      createdAt: "2026-06-06T08:05:00.000Z"
    });

    expect(plan.latest).toMatchObject({
      bridgeVerificationPassed: 0,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 1,
      bridgeExecutedCommandMissing: 0,
      bridgeExecutedCommandFailed: 0
    });
    expect(plan.history).toMatchObject({
      cleanRuns: 0,
      attentionRuns: 1,
      blockedRuns: 0,
      runs: [
        expect.objectContaining({
          proofPosture: "attention",
          bridgeVerificationMissing: 1
        })
      ]
    });
    expect(plan.decision).toMatchObject({
      action: "repair",
      latestProofPosture: "attention",
      bestCleanScore: 0,
      bestCleanScoreMeetsTarget: false,
      blockers: expect.arrayContaining([
        "latest run has attention proof posture from missing bridge or executed-command proof",
        "1 score-loop repair task(s) remain",
        "no clean proof-grade score run exists yet"
      ])
    });
    expect(plan.nextActions[0]).toBe("Dispatch the score-loop repair queue before spending more broad public-subset or leaderboard budget.");
    expect(plan.nextActions).toEqual(expect.arrayContaining([
      "Rerun with enough official attempts to expose pass@5, or explicitly choose an available metric before promotion."
    ]));
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      cleanRuns: 0,
      attentionRuns: 1,
      blockedRuns: 0,
      latestProofPosture: "attention",
      blockers: 5,
      repairQueueTasks: 1,
      nextRepairTaskId: "task-legacy"
    });
  });

  it("keeps generated-artifact stubs in the repair queue even when the trial resolved", () => {
    const latest = officialEvidenceFixture({
      id: "tb-latest-generated-stub",
      runId: "omega-public-subset-generated-stub",
      importedAt: "2026-06-05T12:30:00.000Z",
      pass5: 1,
      trials: [
        generatedStubTrial("task-stub")
      ]
    });
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence: latest,
      evidencePath: "generated-stub-evidence.json",
      now: "2026-06-05T12:31:00.000Z"
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      officialFailureFeedbacks: [officialFeedback],
      metric: "pass@5",
      requiredScore: 0.83,
      createdAt: "2026-06-05T12:32:00.000Z"
    });

    expect(plan.latest).toMatchObject({
      resolvedTrials: 1,
      unresolvedTrials: 0,
      generatedArtifactStubs: 1,
      bridgeAssetGroundingExpectedTrials: 1,
      bridgeAssetGroundingMatchedTrials: 1,
      bridgeAssetGroundingMissingTrials: 0,
      bridgeAssetGroundingExpectedTokens: 2,
      bridgeAssetGroundingMatchedTokens: 2,
      bridgeAssetGroundingMissingTokens: 0
    });
    expect(plan.history).toMatchObject({
      count: 1,
      bestRunId: "omega-public-subset-generated-stub",
      bestScore: 1,
      latestTrend: "first",
      blockedRuns: 1,
      runs: [
        expect.objectContaining({
          runId: "omega-public-subset-generated-stub",
          score: 1,
          proofPosture: "blocked",
          generatedArtifactStubs: 1,
          bridgeAssetGroundingExpectedTrials: 1,
          bridgeAssetGroundingMatchedTrials: 1,
          bridgeAssetGroundingMissingTrials: 0
        })
      ]
    });
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      bridgeAssetGroundingExpectedTrials: 1,
      bridgeAssetGroundingMatchedTrials: 1,
      bridgeAssetGroundingMissingTrials: 0,
      bridgeAssetGroundingExpectedTokens: 2,
      bridgeAssetGroundingMatchedTokens: 2,
      bridgeAssetGroundingMissingTokens: 0
    });
    expect(plan.taskFocus).toMatchObject({
      unresolvedTaskIds: [],
      proofGapTaskIds: ["task-stub"],
      generatedArtifactStubTaskIds: ["task-stub"]
    });
    expect(plan.repairQueue).toEqual([
      expect.objectContaining({
        priority: 1,
        taskId: "task-stub",
        issueKinds: ["generated-artifact-stub", "proof-gap"],
        severity: "warning",
        category: "insufficient_action",
        resolvedInLatest: true,
        workerHint: "artifact-verification-repair",
        recommendedStrategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first", "baseline-repair", "dependency-scout"],
        reasons: expect.arrayContaining(["generated_artifact_stub", "bridge_verification_missing"]),
        generatedArtifactStubSignals: [
          {
            path: "/app/gpt2.c",
            contentSha256: "a".repeat(64),
            reason: "generated artifact appears to use fixed-zero or fake model values"
          }
        ],
        proofContract: expect.objectContaining({
          safeIntegrityRequired: true,
          pristineValidationRequired: true,
          harborRepairProofCheckRequired: true,
          commandGaps: expect.arrayContaining([
            "harbor repair proof command not attached",
            "repair command not attached"
          ]),
          satisfied: false
        }),
        lesson: expect.stringContaining("generated artifacts")
      })
    ]);
    expect(plan.strategy).toMatchObject({
      source: "score-loop-task-focus",
      recommendedStrategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"],
      rationale: {
        source: "score-loop-task-focus",
        findingKinds: ["official_bridge_verification_gap", "official_generated_artifact_stub"],
        causeCounts: {
          official_bridge_verification_gap: 1,
          official_generated_artifact_stub: 1
        },
        sourceRefs: {
          officialEvidenceIds: ["tb-latest-generated-stub"],
          officialRunIds: ["omega-public-subset-generated-stub"]
        }
      }
    });
    expect(plan.strategy.rationale?.strategyRationales[0]).toMatchObject({
      strategyId: "asset-verifier",
      findingKinds: ["official_generated_artifact_stub"]
    });
    expect(plan.nextActions).toEqual(expect.arrayContaining([
      "Repair generated-artifact stub signals before treating resolved trials as leaderboard-ready proof."
    ]));
    expect(plan.summary).toContain("1 generated-stub");
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      generatedArtifactStubTasks: 1,
      proofGapTasks: 1,
      repairQueueTasks: 1,
      nextRepairTaskId: "task-stub"
    });
    expect(JSON.stringify(plan)).not.toContain("private task instruction");
  });

  it("routes missing discovered asset grounding to asset-grounded repair", () => {
    const latest = officialEvidenceFixture({
      id: "tb-latest-asset-grounding-gap",
      runId: "omega-public-subset-asset-grounding-gap",
      importedAt: "2026-06-05T12:35:00.000Z",
      pass5: 1,
      trials: [
        assetGroundingGapTrial("task-asset-gap")
      ]
    });
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence: latest,
      evidencePath: "asset-grounding-gap-evidence.json",
      now: "2026-06-05T12:36:00.000Z"
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      officialFailureFeedbacks: [officialFeedback],
      metric: "pass@5",
      requiredScore: 0.83,
      createdAt: "2026-06-05T12:37:00.000Z"
    });

    expect(plan.latest).toMatchObject({
      resolvedTrials: 1,
      unresolvedTrials: 0,
      bridgeAssetGroundingExpectedTrials: 1,
      bridgeAssetGroundingMatchedTrials: 1,
      bridgeAssetGroundingMissingTrials: 1,
      bridgeAssetGroundingExpectedTokens: 2,
      bridgeAssetGroundingMatchedTokens: 1,
      bridgeAssetGroundingMissingTokens: 1
    });
    expect(plan.history.runs[0]).toMatchObject({
      proofPosture: "blocked",
      bridgeAssetGroundingMissingTrials: 1,
      bridgeAssetGroundingMissingTokens: 1
    });
    expect(plan.taskFocus).toMatchObject({
      unresolvedTaskIds: [],
      proofGapTaskIds: ["task-asset-gap"],
      assetGroundingGapTaskIds: ["task-asset-gap"],
      generatedArtifactStubTaskIds: []
    });
    expect(plan.repairQueue).toEqual([
      expect.objectContaining({
        priority: 1,
        taskId: "task-asset-gap",
        issueKinds: ["asset-grounding-gap", "proof-gap"],
        severity: "warning",
        category: "insufficient_action",
        resolvedInLatest: true,
        workerHint: "asset-grounded-implementation",
        recommendedStrategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first", "baseline-repair", "dependency-scout"],
        reasons: expect.arrayContaining(["asset_grounding_gap", "bridge_verification_missing"]),
        proofContract: expect.objectContaining({
          safeIntegrityRequired: true,
          pristineValidationRequired: true,
          harborRepairProofCheckRequired: true,
          commandGaps: expect.arrayContaining([
            "harbor repair proof command not attached",
            "repair command not attached"
          ]),
          satisfied: false
        }),
        lesson: expect.stringContaining("discovered supplied assets")
      })
    ]);
    expect(plan.strategy).toMatchObject({
      source: "score-loop-task-focus",
      recommendedStrategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"],
      rationale: {
        findingKinds: ["official_asset_grounding_gap", "official_bridge_verification_gap"],
        causeCounts: {
          official_asset_grounding_gap: 1,
          official_bridge_verification_gap: 1
        }
      }
    });
    expect(plan.strategy.rationale?.strategyRationales[0]).toMatchObject({
      strategyId: "asset-verifier",
      findingKinds: ["official_asset_grounding_gap"]
    });
    expect(plan.decision).toMatchObject({
      action: "repair",
      latestProofPosture: "blocked",
      blockers: expect.arrayContaining(["latest run has missing discovered-asset grounding proof"])
    });
    expect(plan.nextActions).toEqual(expect.arrayContaining([
      "Repair discovered-asset grounding gaps before broad pass@5 reruns; expected supplied assets must be loaded or exercised in proof."
    ]));
    expect(plan.summary).toContain("1 asset-grounding-gap");
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      assetGroundingGapTasks: 1,
      repairQueueTasks: 1,
      nextRepairTaskId: "task-asset-gap"
    });
    expect(JSON.stringify(plan)).not.toContain("gpt2-124M.ckpt");
  });

  it("does not repair resolved trials with passed bridge diagnostics", () => {
    const latest = officialEvidenceFixture({
      id: "tb-latest-resolved-passed-bridge-diagnostics",
      runId: "omega-public-subset-resolved-passed-bridge-diagnostics",
      importedAt: "2026-06-05T12:40:00.000Z",
      pass5: 0.9,
      trials: [
        resolvedPassedBridgeDiagnosticsTrial("task-passed-diagnostics")
      ]
    });
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence: latest,
      evidencePath: "resolved-passed-bridge-diagnostics-evidence.json",
      now: "2026-06-05T12:41:00.000Z"
    });
    const staleSource = officialEvidenceFixture({
      id: latest.id,
      runId: latest.metadata.runId,
      importedAt: "2026-06-05T12:40:30.000Z",
      pass5: 0.9,
      trials: [
        {
          ...resolvedPassedBridgeDiagnosticsTrial("task-passed-diagnostics"),
          isResolved: false,
          failureMode: "reward_0"
        }
      ]
    });
    const staleResolvedFeedback = staleResolvedOfficialFailureFeedback(createTerminalBenchOfficialFailureFeedback({
      evidence: staleSource,
      evidencePath: "resolved-passed-bridge-diagnostics-stale-evidence.json",
      now: "2026-06-05T12:41:30.000Z"
    }));

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      officialFailureFeedbacks: [staleResolvedFeedback],
      metric: "pass@5",
      requiredScore: 0.83,
      createdAt: "2026-06-05T12:42:00.000Z"
    });

    expect(officialFeedback.summary).toMatchObject({
      signalTrials: 0,
      bridgeAssetGroundingMissingTrials: 0,
      bridgeRetryPolicyExhausted: 0
    });
    expect(officialFeedback.trialSignals).toEqual([]);
    expect(officialFeedback.recommendedStrategyIds).toEqual([]);
    expect(staleResolvedFeedback.summary.signalTrials).toBe(1);
    expect(staleResolvedFeedback.trialSignals[0]).toMatchObject({
      isResolved: true,
      reasons: expect.arrayContaining(["unresolved_official_trial", "asset_grounding_gap", "bridge_retry_exhausted"])
    });
    expect(plan.taskFocus).toMatchObject({
      unresolvedTaskIds: [],
      proofGapTaskIds: [],
      assetGroundingGapTaskIds: [],
      retryExhaustedTaskIds: [],
      retryFailClosedTaskIds: []
    });
    expect(plan.history).toMatchObject({
      cleanRuns: 1,
      blockedRuns: 0,
      runs: [
        expect.objectContaining({
          runId: "omega-public-subset-resolved-passed-bridge-diagnostics",
          proofPosture: "clean",
          bridgeAssetGroundingMissingTrials: 1,
          bridgeRetryPolicyExhausted: 0
        })
      ]
    });
    expect(plan.repairQueue).toEqual([]);
    expect(plan.strategy.source).toBe("default");
    expect(plan.strategy.recommendedStrategyIds).not.toEqual(staleResolvedFeedback.recommendedStrategyIds);
    expect(plan.decision).toMatchObject({
      action: "broaden-public-subset",
      readyForBroaderRun: true,
      blockers: []
    });
  });

  it("routes future-intent final answers to continue-execution repair", () => {
    const latest = officialEvidenceFixture({
      id: "tb-latest-future-intent",
      runId: "omega-public-subset-future-intent",
      importedAt: "2026-06-05T12:45:00.000Z",
      pass5: 0,
      trials: [
        futureIntentTrial("task-future-intent")
      ]
    });
    const officialFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence: latest,
      evidencePath: "future-intent-evidence.json",
      now: "2026-06-05T12:46:00.000Z"
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      officialFailureFeedbacks: [officialFeedback],
      metric: "pass@5",
      requiredScore: 0.83,
      createdAt: "2026-06-05T12:47:00.000Z"
    });

    expect(plan.taskFocus).toMatchObject({
      unresolvedTaskIds: ["task-future-intent"],
      unfinishedTrajectoryTaskIds: ["task-future-intent"],
      proofGapTaskIds: ["task-future-intent"]
    });
    expect(plan.history).toMatchObject({
      count: 1,
      blockedRuns: 1,
      runs: [
        expect.objectContaining({
          runId: "omega-public-subset-future-intent",
          score: 0,
          proofPosture: "blocked",
          futureIntentFinalAnswers: 1
        })
      ]
    });
    expect(plan.repairQueue).toEqual([
      expect.objectContaining({
        priority: 1,
        taskId: "task-future-intent",
        issueKinds: ["unfinished-trajectory", "unresolved", "proof-gap"],
        severity: "warning",
        category: "insufficient_action",
        resolvedInLatest: false,
        workerHint: "continue-execution-repair",
        recommendedStrategyIds: ["test-first", "baseline-repair", "adversarial-verifier", "spec-audit", "dependency-scout"],
        reasons: expect.arrayContaining(["future_intent_final_answer", "bridge_verification_missing"]),
        repairCommandArgs: expect.arrayContaining([
          "omega",
          "bench",
          "repair",
          "<task-dir-for-task-future-intent>",
          "--capture-patch"
        ]),
        lesson: expect.stringContaining("Resume execution from the last concrete blocker")
      })
    ]);
    expect(plan.nextActions).toEqual(expect.arrayContaining([
      "Resume unfinished trajectories that ended with future-intent final answers; execute the next repair or verifier step before claiming proof."
    ]));
    expect(plan.summary).toContain("1 unfinished-trajectory");
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      unfinishedTrajectoryTasks: 1,
      proofGapTasks: 1,
      repairQueueTasks: 1,
      nextRepairTaskId: "task-future-intent"
    });
  });

  it("promotes a clean target-hit public subset to a broader official run before submission", () => {
    const latest = officialEvidenceFixture({
      id: "tb-clean-public-subset",
      runId: "omega-public-subset-clean-target",
      importedAt: "2026-06-06T09:00:00.000Z",
      pass5: 0.86,
      trials: [
        trial("task-a", true, "passed"),
        trial("task-b", true, "passed")
      ]
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      metric: "pass@5",
      requiredScore: 0.83,
      createdAt: "2026-06-06T09:05:00.000Z"
    });

    expect(plan).toMatchObject({
      history: {
        cleanRuns: 1,
        attentionRuns: 0,
        blockedRuns: 0,
        bestRunId: "omega-public-subset-clean-target",
        bestScore: 0.86
      },
      decision: {
        action: "broaden-public-subset",
        readyForBroaderRun: true,
        readyForSubmissionDryRun: false,
        latestProofPosture: "clean",
        latestRunKind: "public-subset",
        latestLeaderboardCompatible: false,
        latestScoreMeetsTarget: true,
        bestCleanRunId: "omega-public-subset-clean-target",
        bestCleanScore: 0.86,
        bestCleanScoreMeetsTarget: true,
        latestScoreNewBest: true,
        latestCleanScoreNewBest: true,
        blockers: [],
        recommendations: [
          "Promote the clean public-subset result into a broader public-subset or leaderboard-compatible official run before submission packaging."
        ]
      },
      repairQueue: [],
      nextActions: [
        "Promote the clean public-subset result into a broader public-subset or leaderboard-compatible official run before submission packaging."
      ]
    });
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      decisionAction: "broaden-public-subset",
      readyForBroaderRun: true,
      readyForSubmissionDryRun: false,
      bestCleanRunId: "omega-public-subset-clean-target",
      bestCleanScore: 0.86,
      bestCleanScoreMeetsTarget: true,
      blockers: 0
    });
  });

  it("blocks broadening when adaptive bridge retries fail closed", () => {
    const latest = officialEvidenceFixture({
      id: "tb-retry-exhausted",
      runId: "omega-public-subset-retry-exhausted",
      importedAt: "2026-06-06T09:10:00.000Z",
      pass5: 0.9,
      trials: [
        retryExhaustedTrial("task-retry")
      ]
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      metric: "pass@5",
      requiredScore: 0.83,
      createdAt: "2026-06-06T09:15:00.000Z"
    });

    expect(plan.latest).toMatchObject({
      resolvedTrials: 0,
      unresolvedTrials: 1,
      bridgeVerificationPassed: 1,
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
    });
    expect(plan.history).toMatchObject({
      cleanRuns: 0,
      blockedRuns: 1,
      runs: [
        expect.objectContaining({
          runId: "omega-public-subset-retry-exhausted",
          score: 0.9,
          proofPosture: "blocked",
          bridgeRetryPolicyExhausted: 1,
          bridgeRetryPolicyRetriesUsed: 2
        })
      ]
    });
    expect(plan.taskFocus).toMatchObject({
      unresolvedTaskIds: ["task-retry"],
      proofGapTaskIds: [],
      retryExhaustedTaskIds: ["task-retry"],
      retryIntegrityBlockedTaskIds: [],
      retryZeroBudgetBlockedTaskIds: [],
      retryFailClosedTaskIds: ["task-retry"]
    });
    expect(plan.decision).toMatchObject({
      action: "repair",
      readyForBroaderRun: false,
      latestScoreMeetsTarget: true,
      bestCleanScore: 0,
      blockers: expect.arrayContaining([
        "latest run has blocked proof posture from integrity, generated-stub, failed bridge, or unfinished-trajectory evidence",
        "latest run has fail-closed bridge retry-policy evidence",
        "1 score-loop repair task(s) remain",
        "no clean proof-grade score run exists yet"
      ])
    });
    expect(plan.repairQueue).toEqual([
      expect.objectContaining({
        priority: 1,
        taskId: "task-retry",
        issueKinds: expect.arrayContaining(["retry-exhausted", "unresolved"]),
        severity: "warning",
        resolvedInLatest: false,
        workerHint: "proof-repair",
        reasons: expect.arrayContaining(["bridge_retry_exhausted", "unresolved_official_trial"]),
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
              "retry count exhausted": 1
            }
          }
        ],
        lesson: expect.stringContaining("adaptive bridge retries exhausted")
      })
    ]);
    expect(plan.strategy).toMatchObject({
      source: "score-loop-task-focus",
      recommendedStrategyIds: ["adversarial-verifier", "spec-audit", "test-first", "baseline-repair", "dependency-scout"],
      rationale: {
        source: "score-loop-task-focus",
        findingKinds: ["official_bridge_retry_fail_closed", "official_unresolved_trial"],
        causeCounts: {
          official_bridge_retry_fail_closed: 1,
          official_unresolved_trial: 1
        },
        sourceRefs: {
          officialEvidenceIds: ["tb-retry-exhausted"],
          officialRunIds: ["omega-public-subset-retry-exhausted"]
        }
      }
    });
    expect(plan.strategy.rationale?.strategyRationales[0]).toMatchObject({
      strategyId: "adversarial-verifier",
      findingKinds: ["official_bridge_retry_fail_closed", "official_unresolved_trial"]
    });
    expect(plan.nextActions).toEqual(expect.arrayContaining([
      "Repair adaptive bridge retry blockers before broad pass@5 reruns; exhausted, integrity-blocked, or zero-budget retries are fail-closed proof signals."
    ]));
    expect(plan.summary).toContain("1 retry-fail-closed");
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      decisionAction: "repair",
      latestProofPosture: "blocked",
      blockers: 4,
      retryExhaustedTasks: 1,
      retryFailClosedTasks: 1,
      bridgeRetryPolicyTrials: 1,
      bridgeRetryPolicyRetriesUsed: 2,
      bridgeRetryPolicyExhausted: 1,
      bridgeRetryFocusCounts: {
        "proof-format": 1,
        verification: 2
      },
      strategyRationaleSource: "score-loop-task-focus",
      strategyFindingKinds: ["official_bridge_retry_fail_closed", "official_unresolved_trial"],
      strategyFindings: 2
    });
  });

  it("routes bridge-passed reward failures as local verifier overfit repairs", () => {
    const latest = officialEvidenceFixture({
      id: "tb-local-verifier-overfit",
      runId: "omega-public-subset-local-verifier-overfit",
      importedAt: "2026-06-09T07:15:00.000Z",
      pass5: 0,
      trials: [
        trial("gpt2-codegolf", false, "passed")
      ]
    });
    const feedback = createTerminalBenchOfficialFailureFeedback({
      evidence: latest,
      evidencePath: "local-verifier-overfit-evidence.json",
      now: "2026-06-09T07:16:00.000Z"
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      officialFailureFeedbacks: [feedback],
      metric: "accuracy",
      requiredScore: 0.8,
      createdAt: "2026-06-09T07:20:00.000Z"
    });

    expect(feedback.summary).toMatchObject({
      localVerifierOverfitTrials: 1,
      bridgeVerificationMissing: 0,
      bridgeVerificationFailed: 0,
      bridgeExecutedCommandMissing: 0,
      bridgeExecutedCommandFailed: 0
    });
    expect(feedback.trialSignals[0]).toMatchObject({
      reasons: expect.arrayContaining([
        "unresolved_official_trial",
        "local_verifier_overfit"
      ]),
      bridgeVerificationStatus: "passed",
      bridgeExecutedCommandStatus: "matched"
    });
    expect(plan.taskFocus).toMatchObject({
      unresolvedTaskIds: ["gpt2-codegolf"],
      proofGapTaskIds: [],
      localVerifierOverfitTaskIds: ["gpt2-codegolf"]
    });
    expect(plan.strategy).toMatchObject({
      recommendedStrategyIds: ["adversarial-verifier", "spec-audit", "test-first", "asset-verifier", "baseline-repair", "dependency-scout"],
      rationale: {
        findingKinds: ["official_local_verifier_overfit", "official_unresolved_trial"],
        causeCounts: {
          official_local_verifier_overfit: 1,
          official_unresolved_trial: 1
        }
      }
    });
    expect(plan.repairQueue[0]).toMatchObject({
      taskId: "gpt2-codegolf",
      issueKinds: ["local-verifier-overfit", "unresolved"],
      category: "test_assertion",
      workerHint: "task-repair",
      recommendedStrategyIds: ["adversarial-verifier", "spec-audit", "test-first", "asset-verifier", "baseline-repair", "dependency-scout"],
      reasons: expect.arrayContaining([
        "unresolved_official_trial",
        "local_verifier_overfit"
      ]),
      lesson: expect.stringContaining("local verifier was too weak")
    });
    expect(plan.nextActions).toContain("Repair bridge-passed but reward-failed tasks with stricter adversarial verifiers before broad pass@5 reruns.");
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      localVerifierOverfitTasks: 1,
      nextRepairTaskId: "gpt2-codegolf"
    });
  });

  it("routes last-command bridge retry focus to implementation repair strategies", () => {
    const latest = officialEvidenceFixture({
      id: "tb-last-command-failure",
      runId: "omega-public-subset-last-command-failure",
      importedAt: "2026-06-06T11:10:00.000Z",
      pass5: 0,
      trials: [
        lastCommandFailureTrial("task-last-command")
      ]
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      metric: "pass@5",
      requiredScore: 0.83,
      createdAt: "2026-06-06T11:15:00.000Z"
    });

    expect(plan.taskFocus).toMatchObject({
      unresolvedTaskIds: ["task-last-command"],
      proofGapTaskIds: ["task-last-command"],
      retryLastCommandFailureTaskIds: ["task-last-command"],
      retryExhaustedTaskIds: ["task-last-command"],
      retryFailClosedTaskIds: ["task-last-command"]
    });
    expect(plan.repairQueue[0]).toMatchObject({
      taskId: "task-last-command",
      issueKinds: expect.arrayContaining([
        "last-command-failure",
        "retry-exhausted",
        "unresolved",
        "proof-gap"
      ]),
      workerHint: "task-repair",
      reasons: expect.arrayContaining([
        "bridge_retry_last_command_failure",
        "bridge_retry_exhausted",
        "unresolved_official_trial",
        "bridge_verification_missing"
      ]),
      bridgeRetryPolicySignals: [
        expect.objectContaining({
          retryExhausted: true,
          focusCounts: {
            "last-command-failure": 1
          }
        })
      ],
      lesson: expect.stringContaining("last failed terminal output")
    });
    expect(plan.strategy).toMatchObject({
      source: "score-loop-task-focus",
      recommendedStrategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit", "dependency-scout"],
      rationale: {
        findingKinds: expect.arrayContaining(["official_last_command_failure"]),
        causeCounts: {
          official_last_command_failure: 1
        }
      }
    });
    expect(plan.nextActions).toEqual(expect.arrayContaining([
      "Repair last-command failure retries from captured stdout/stderr before broad pass@5 reruns."
    ]));
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      retryLastCommandFailureTasks: 1,
      retryFailClosedTasks: 1,
      bridgeRetryFocusCounts: {
        "last-command-failure": 1
      },
      strategyFindingKinds: expect.arrayContaining(["official_last_command_failure"])
    });
  });

  it("routes semantic verifier retry focus to task repair strategies and summaries", () => {
    const latest = officialEvidenceFixture({
      id: "tb-semantic-verifier-failure",
      runId: "omega-public-subset-semantic-verifier-failure",
      importedAt: "2026-06-09T12:10:00.000Z",
      pass5: 0,
      trials: [
        semanticVerifierFailureTrial("task-semantic-verifier")
      ]
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      metric: "pass@5",
      requiredScore: 0.83,
      createdAt: "2026-06-09T12:15:00.000Z"
    });

    expect(plan.taskFocus).toMatchObject({
      unresolvedTaskIds: ["task-semantic-verifier"],
      proofGapTaskIds: ["task-semantic-verifier"],
      retrySemanticVerifierFailureTaskIds: ["task-semantic-verifier"],
      retryExhaustedTaskIds: ["task-semantic-verifier"],
      retryFailClosedTaskIds: ["task-semantic-verifier"]
    });
    expect(plan.repairQueue[0]).toMatchObject({
      taskId: "task-semantic-verifier",
      issueKinds: expect.arrayContaining([
        "semantic-verifier-failure",
        "retry-exhausted",
        "unresolved",
        "proof-gap"
      ]),
      category: "test_assertion",
      workerHint: "task-repair",
      recommendedStrategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"],
      reasons: expect.arrayContaining([
        "bridge_retry_semantic_verifier_failure",
        "bridge_retry_exhausted",
        "unresolved_official_trial",
        "bridge_verification_failed"
      ]),
      bridgeRetryPolicySignals: [
        expect.objectContaining({
          retryExhausted: true,
          focusCounts: {
            "semantic-verifier-failure": 1
          }
        })
      ],
      lesson: expect.stringContaining("verifier command fail or time out")
    });
    expect(plan.strategy).toMatchObject({
      source: "score-loop-task-focus",
      recommendedStrategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit", "dependency-scout"],
      rationale: {
        findingKinds: expect.arrayContaining(["official_semantic_verifier_failure"]),
        causeCounts: {
          official_semantic_verifier_failure: 1
        }
      }
    });
    expect(plan.nextActions).toEqual(expect.arrayContaining([
      "Repair semantic verifier failure retries by fixing implementation/runtime behavior and rerunning the task-shaped verifier before broad pass@5 reruns."
    ]));
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      retrySemanticVerifierFailureTasks: 1,
      retryFailClosedTasks: 1,
      bridgeRetryFocusCounts: {
        "semantic-verifier-failure": 1
      },
      strategyFindingKinds: expect.arrayContaining(["official_semantic_verifier_failure"])
    });
  });

  it("does not block broader runs after last-command retry recovery passes verification", () => {
    const latest = officialEvidenceFixture({
      id: "tb-last-command-recovered",
      runId: "omega-public-subset-last-command-recovered",
      importedAt: "2026-06-08T11:15:00.000Z",
      pass5: 1,
      trials: [
        recoveredLastCommandFailureTrial("task-last-command")
      ]
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      presetId: "public-subset",
      metric: "accuracy",
      requiredScore: 0.8,
      createdAt: "2026-06-08T11:16:00.000Z"
    });

    expect(plan.taskFocus).toMatchObject({
      unresolvedTaskIds: [],
      proofGapTaskIds: [],
      retryLastCommandFailureTaskIds: [],
      retryExhaustedTaskIds: [],
      retryFailClosedTaskIds: []
    });
    expect(plan.repairQueue).toEqual([]);
    expect(plan.decision).toMatchObject({
      action: "broaden-public-subset",
      readyForBroaderRun: true,
      latestProofPosture: "clean",
      latestScoreMeetsTarget: true,
      bestCleanScore: 1,
      blockers: []
    });
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      decisionAction: "broaden-public-subset",
      latestProofPosture: "clean",
      retryLastCommandFailureTasks: 0,
      retryFailClosedTasks: 0,
      repairQueueTasks: 0
    });
  });

  it("routes bridge process failures to controller repair", () => {
    const latest = officialEvidenceFixture({
      id: "tb-bridge-process-failure",
      runId: "omega-public-subset-bridge-process-failure",
      importedAt: "2026-06-06T10:40:00.000Z",
      pass5: 0,
      trials: [
        bridgeProcessFailureTrial("task-bridge-process")
      ]
    });
    const officialFailureFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence: latest,
      evidencePath: "bridge-process-failure-evidence.json",
      now: "2026-06-06T10:41:00.000Z"
    });
    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      officialFailureFeedbacks: [officialFailureFeedback],
      metric: "pass@5",
      requiredScore: 0.83,
      createdAt: "2026-06-06T10:42:00.000Z",
      commands: {
        scoreLoopDispatch: "omega bench score-loop-dispatch score-loop.json --json",
        repairCommands: []
      }
    });

    expect(plan.taskFocus).toMatchObject({
      unresolvedTaskIds: ["task-bridge-process"],
      bridgeProcessFailureTaskIds: ["task-bridge-process"],
      proofGapTaskIds: ["task-bridge-process"]
    });
    expect(plan.decision).toMatchObject({
      action: "repair",
      latestProofPosture: "blocked",
      blockers: expect.arrayContaining([
        "latest run has blocked proof posture from integrity, generated-stub, failed bridge, or unfinished-trajectory evidence",
        "1 score-loop repair task(s) remain",
        "latest pass@5 0.0000 is below target 0.8300",
        "no clean proof-grade score run exists yet"
      ])
    });
    expect(plan.repairQueue).toEqual([
      expect.objectContaining({
        priority: 1,
        taskId: "task-bridge-process",
        issueKinds: ["bridge-process-failure", "unresolved", "proof-gap"],
        severity: "warning",
        category: "controller_error",
        workerHint: "controller-repair",
        reasons: expect.arrayContaining(["bridge_process_failed", "bridge_verification_failed", "unresolved_official_trial"]),
        recommendedStrategyIds: expect.arrayContaining(["dependency-scout", "spec-audit", "baseline-repair", "test-first"]),
        bridgeRetryPolicySignals: expect.arrayContaining([
          expect.objectContaining({
            retriesUsed: 0,
            planCount: 1,
            retryExhausted: false,
            retryIntegrityBlocked: false,
            retryZeroBudgetBlocked: false,
            focusCounts: {
              verification: 1
            },
            stoppedReasonCounts: {
              "bridge process failed before verification retry": 1
            }
          })
        ]),
        lesson: expect.stringContaining("bridge process/runtime setup")
      })
    ]);
    expect(plan.strategy).toMatchObject({
      source: "official-failure-feedback",
      recommendedStrategyIds: expect.arrayContaining(["dependency-scout", "spec-audit", "baseline-repair", "test-first"]),
      rationale: {
        source: "official-failure-feedback",
        findingKinds: expect.arrayContaining(["official_bridge_process_failure"]),
        causeCounts: expect.objectContaining({
          official_bridge_process_failure: 1
        })
      }
    });
    expect(plan.commands.decisionCommand).toBe("omega bench score-loop-dispatch score-loop.json --json");
    expect(plan.nextActions).toEqual(expect.arrayContaining([
      "Repair Omega bridge process/runtime failures before task repair or broad pass@5 reruns."
    ]));
    expect(plan.summary).toContain("1 bridge-process");
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      decisionAction: "repair",
      latestProofPosture: "blocked",
      bridgeProcessFailureTasks: 1,
      nextRepairTaskId: "task-bridge-process",
      strategyFindingKinds: expect.arrayContaining(["official_bridge_process_failure"])
    });
  });

  it("routes Docker Compose container setup failures to controller repair", () => {
    const latest = officialEvidenceFixture({
      id: "tb-bridge-container-setup-failure",
      runId: "omega-public-subset-bridge-container-setup-failure",
      importedAt: "2026-06-06T10:50:00.000Z",
      pass5: 0,
      trials: [
        bridgeContainerSetupFailureTrial("task-bridge-container-setup")
      ]
    });
    const officialFailureFeedback = createTerminalBenchOfficialFailureFeedback({
      evidence: latest,
      evidencePath: "bridge-container-setup-failure-evidence.json",
      now: "2026-06-06T10:51:00.000Z"
    });
    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      officialFailureFeedbacks: [officialFailureFeedback],
      metric: "pass@5",
      requiredScore: 0.83,
      createdAt: "2026-06-06T10:52:00.000Z",
      commands: {
        scoreLoopDispatch: "omega bench score-loop-dispatch score-loop.json --json",
        repairCommands: []
      }
    });

    expect(plan.taskFocus).toMatchObject({
      unresolvedTaskIds: ["task-bridge-container-setup"],
      bridgeContainerSetupFailureTaskIds: ["task-bridge-container-setup"],
      bridgeProcessFailureTaskIds: ["task-bridge-container-setup"],
      proofGapTaskIds: ["task-bridge-container-setup"]
    });
    expect(plan.repairQueue).toEqual([
      expect.objectContaining({
        priority: 1,
        taskId: "task-bridge-container-setup",
        issueKinds: ["bridge-container-setup-failure", "bridge-process-failure", "unresolved", "proof-gap"],
        severity: "warning",
        category: "controller_error",
        workerHint: "controller-repair",
        reasons: expect.arrayContaining([
          "bridge_container_setup_failure",
          "bridge_process_failed",
          "bridge_verification_failed",
          "unresolved_official_trial"
        ]),
        recommendedStrategyIds: expect.arrayContaining(["dependency-scout", "spec-audit", "baseline-repair", "test-first"]),
        lesson: expect.stringContaining("Docker/Compose container setup")
      })
    ]);
    expect(plan.strategy).toMatchObject({
      source: "official-failure-feedback",
      rationale: {
        findingKinds: expect.arrayContaining([
          "official_bridge_container_setup_failure",
          "official_bridge_process_failure"
        ]),
        causeCounts: expect.objectContaining({
          official_bridge_container_setup_failure: 1,
          official_bridge_process_failure: 1
        })
      }
    });
    expect(plan.nextActions).toEqual(expect.arrayContaining([
      "Repair Docker/Compose container, main-service, and sidecar setup failures before task repair or broad pass@5 reruns."
    ]));
    expect(plan.summary).toContain("1 container-setup");
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      decisionAction: "repair",
      latestProofPosture: "blocked",
      bridgeContainerSetupFailureTasks: 1,
      bridgeProcessFailureTasks: 1,
      nextRepairTaskId: "task-bridge-container-setup",
      strategyFindingKinds: expect.arrayContaining(["official_bridge_container_setup_failure"])
    });
  });

  it("routes clean evidence without the requested metric to feedback rerun instead of repair", () => {
    const fixture = officialEvidenceFixture({
      id: "tb-clean-missing-pass5",
      runId: "omega-clean-missing-pass5",
      importedAt: "2026-06-06T09:30:00.000Z",
      pass5: 1,
      trials: [
        trial("task-a", true, "passed")
      ]
    });
    const evidenceWithoutPass5 = {
      ...fixture,
      summary: {
        ...fixture.summary,
        passAtK: {}
      }
    };

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [evidenceWithoutPass5],
      metric: "pass@5",
      requiredScore: 0.83,
      commands: {
        attemptFeedback: "omega bench attempt-feedback --official-evidence clean.json --out feedback.json --json",
        officialPlan: "omega bench official-plan --omega-agent --omega-attempt-feedback feedback.json --json",
        scoreLoopDispatch: "omega bench score-loop-dispatch score-loop.json --json",
        repairCommands: []
      },
      createdAt: "2026-06-06T09:35:00.000Z"
    });

    expect(plan).toMatchObject({
      scoring: {
        latestScore: 1,
        gapToRequired: 0,
        metricAvailable: false
      },
      history: {
        cleanRuns: 1,
        attentionRuns: 0,
        blockedRuns: 0
      },
      decision: {
        action: "rerun-feedback",
        readyForBroaderRun: false,
        readyForSubmissionDryRun: false,
        latestProofPosture: "clean",
        latestScoreMeetsTarget: true,
        bestCleanRunId: "omega-clean-missing-pass5",
        bestCleanScore: 1,
        bestCleanScoreMeetsTarget: true,
        blockers: ["latest run does not expose the requested metric pass@5"],
        recommendations: [
          "Create attempt feedback and rerun pass@5 strategies until clean pass@5 reaches the target."
        ]
      },
      repairQueue: [],
      commands: {
        decisionCommand: "omega bench attempt-feedback --official-evidence clean.json --out feedback.json --json"
      }
    });
    expect(plan.nextActions[0]).toBe("Rerun with enough official attempts to expose pass@5, or explicitly choose an available metric before promotion.");
    expect(plan.nextActions).toEqual(expect.arrayContaining([
      "Create attempt feedback and rerun pass@5 strategies until clean pass@5 reaches the target."
    ]));
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      decisionAction: "rerun-feedback",
      readyForBroaderRun: false,
      readyForSubmissionDryRun: false,
      latestProofPosture: "clean",
      repairQueueTasks: 0,
      blockers: 1
    });
  });

  it("promotes a clean leaderboard-compatible target-hit run to submission dry-run", () => {
    const latest = officialEvidenceFixture({
      id: "tb-clean-leaderboard",
      runId: "omega-leaderboard-clean-target",
      importedAt: "2026-06-06T10:00:00.000Z",
      pass5: 0.87,
      runKind: "leaderboard",
      leaderboardCompatible: true,
      trials: [
        trial("task-a", true, "passed"),
        trial("task-b", true, "passed")
      ]
    });

    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      metric: "pass@5",
      requiredScore: 0.83,
      commands: {
        submissionPackage: "omega bench submission-package --evidence evidence.json --out submission-package.json --json",
        dashboard: "omega bench dashboard --official-evidence evidence.json --json",
        repairCommands: []
      },
      createdAt: "2026-06-06T10:05:00.000Z"
    });

    expect(plan.decision).toMatchObject({
      action: "submission-dry-run",
      readyForBroaderRun: true,
      readyForSubmissionDryRun: true,
      latestProofPosture: "clean",
      latestRunKind: "leaderboard",
      latestLeaderboardCompatible: true,
      latestScoreMeetsTarget: true,
      bestCleanRunId: "omega-leaderboard-clean-target",
      bestCleanScore: 0.87,
      bestCleanScoreMeetsTarget: true,
      blockers: [],
      recommendations: [
        "Materialize a submission package dry run and attach dashboard, gate, and official evidence to release proof."
      ]
    });
    expect(plan.commands).toMatchObject({
      submissionPackage: "omega bench submission-package --evidence evidence.json --out submission-package.json --json",
      decisionCommand: "omega bench submission-package --evidence evidence.json --out submission-package.json --json"
    });
    expect(plan.nextActions).toEqual([
      "Materialize a submission package dry run and attach dashboard, gate, and official evidence to release proof."
    ]);
    expect(summarizeTerminalBenchScoreLoopPlan(plan)).toMatchObject({
      decisionAction: "submission-dry-run",
      decisionCommandAvailable: true,
      decisionCommand: "omega bench submission-package --evidence evidence.json --out submission-package.json --json",
      readyForBroaderRun: true,
      readyForSubmissionDryRun: true,
      latestProofPosture: "clean",
      bestCleanRunId: "omega-leaderboard-clean-target",
      blockers: 0
    });
  });

  it("creates redacted score-loop run-next receipts for controller execution", () => {
    const latest = officialEvidenceFixture({
      id: "tb-receipt-latest",
      runId: "omega-receipt-public-subset",
      importedAt: "2026-06-06T10:30:00.000Z",
      pass5: 0.42,
      trials: [
        trial("task-a", true, "passed"),
        trial("task-b", false, "missing")
      ]
    });
    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      metric: "pass@5",
      requiredScore: 0.83,
      commands: {
        scoreLoopDispatch: "omega bench score-loop-dispatch score-loop.json --json",
        repairCommands: []
      },
      createdAt: "2026-06-06T10:35:00.000Z"
    });

    const receipt = createTerminalBenchScoreLoopRunNextReceipt({
      scoreLoopPlan: plan,
      scoreLoopPath: "score-loop.json",
      requiredAction: "repair",
      requiredActionPassed: true,
      commandAvailable: true,
      decisionCommand: plan.commands.decisionCommand,
      executable: "omega",
      argv: ["omega", "bench", "score-loop-dispatch", "score-loop.json", "--json"],
      executionMode: "execute",
      executed: true,
      startedAt: "2026-06-06T10:36:00.000Z",
      endedAt: "2026-06-06T10:36:01.250Z",
      durationMs: 1250,
      exitCode: 1,
      stdout: "redacted controller stdout",
      stderr: "redacted controller stderr",
      createdAt: "2026-06-06T10:36:00.000Z",
      metadata: {
        source: "test",
        attemptFeedbackBridgeHint: "omega-secret private task instruction from solution.sh raw terminal log",
        attemptFeedbackBridgeHintEnv: "OMEGA_TB_ATTEMPT_FEEDBACK_HINT=omega-secret"
      }
    });

    expect(receipt).toMatchObject({
      protocol: OMEGA_TERMINAL_BENCH_SCORE_LOOP_RUN_NEXT_RECEIPT_PROTOCOL,
      scoreLoop: {
        planId: plan.planId,
        fingerprint: plan.fingerprint,
        path: "score-loop.json"
      },
      decision: {
        action: "repair",
        requiredAction: "repair",
        requiredActionPassed: true,
        commandAvailable: true,
        command: "omega bench score-loop-dispatch score-loop.json --json"
      },
      command: {
        executable: "omega",
        argc: 5
      },
      strategy: {
        source: "score-loop-task-focus",
        recommendedStrategyIds: ["spec-audit", "test-first", "adversarial-verifier", "baseline-repair", "dependency-scout"],
        strategyEnv: "spec-audit,test-first,adversarial-verifier,baseline-repair,dependency-scout",
        rationaleSummary: expect.stringContaining("score-loop-task-focus selected"),
        findingKinds: ["official_bridge_verification_gap", "official_unresolved_trial"],
        findingCount: 2,
        causeCounts: {
          official_bridge_verification_gap: 1,
          official_unresolved_trial: 1
        },
        strategyRationales: expect.arrayContaining([
          expect.objectContaining({
            strategyId: "spec-audit",
            findingKinds: ["official_bridge_verification_gap", "official_unresolved_trial"]
          })
        ]),
        sourceRefs: {
          officialEvidenceIds: ["tb-receipt-latest"],
          officialRunIds: ["omega-receipt-public-subset"]
        }
      },
      execution: {
        mode: "execute",
        executed: true,
        status: "failed",
        startedAt: "2026-06-06T10:36:00.000Z",
        endedAt: "2026-06-06T10:36:01.250Z",
        durationMs: 1250,
        exitCode: 1,
        stdout: {
          byteCount: 26,
          stored: false
        },
        stderr: {
          byteCount: 26,
          stored: false
        }
      },
      integrity: {
        benchmarkPrivate: true,
        rawOutputStored: false,
        promotionAllowed: false
      },
      metadata: {
        source: "test"
      }
    });
    expect(receipt.receiptId).toMatch(/^tb-score-loop-run-next-/);
    expect(receipt.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt.execution.stdout?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(terminalBenchScoreLoopRunNextReceiptToJson(receipt))).not.toContain("redacted controller stdout");
    expect(JSON.stringify(terminalBenchScoreLoopRunNextReceiptToJson(receipt))).not.toContain("redacted controller stderr");
    expect(JSON.stringify(terminalBenchScoreLoopRunNextReceiptToJson(receipt).metadata)).not.toContain("omega-secret");
    expect(JSON.stringify(terminalBenchScoreLoopRunNextReceiptToJson(receipt).metadata)).not.toContain("private task instruction");

    const chainReceipt = createTerminalBenchScoreLoopRunChainReceipt({
      scoreLoopPlan: plan,
      scoreLoopPath: "score-loop.json",
      requiredAction: "repair",
      requiredActionPassed: true,
      executionMode: "execute",
      executed: true,
      createdAt: "2026-06-06T10:37:00.000Z",
      metadata: {
        source: "chain-test",
        attemptFeedbackBridgeHint: "omega-secret private task instruction from solution.sh raw terminal log",
        attemptFeedbackBridgeHintEnv: "OMEGA_TB_ATTEMPT_FEEDBACK_HINT=omega-secret"
      },
      steps: [
        {
          id: "score-loop-dispatch",
          command: plan.commands.decisionCommand!,
          executable: "omega",
          argv: ["omega", "bench", "score-loop-dispatch", "score-loop.json", "--json"],
          status: "passed",
          executed: true,
          startedAt: "2026-06-06T10:37:00.000Z",
          endedAt: "2026-06-06T10:37:00.300Z",
          durationMs: 300,
          exitCode: 0,
          stdout: "redacted chain stdout"
        },
        {
          id: "repair-queue-dispatch",
          command: "omega delegated-work dispatch-plan dispatch.json --json",
          executable: "omega",
          argv: ["omega", "delegated-work", "dispatch-plan", "dispatch.json", "--json"],
          status: "failed",
          executed: true,
          startedAt: "2026-06-06T10:37:00.300Z",
          endedAt: "2026-06-06T10:37:00.500Z",
          durationMs: 200,
          exitCode: 2,
          stderr: "redacted chain stderr"
        }
      ]
    });
    expect(chainReceipt.chain).toMatchObject({
      mode: "execute",
      executed: true,
      status: "failed",
      failedStepId: "repair-queue-dispatch",
      durationMs: 500
    });
    expect(chainReceipt.chain.steps[0]).toMatchObject({
      startedAt: "2026-06-06T10:37:00.000Z",
      endedAt: "2026-06-06T10:37:00.300Z",
      durationMs: 300,
      stdout: { stored: false }
    });
    const chainJson = JSON.stringify(terminalBenchScoreLoopRunChainReceiptToJson(chainReceipt));
    expect(chainJson).not.toContain("redacted chain stdout");
    expect(chainJson).not.toContain("redacted chain stderr");
    expect(chainReceipt.metadata).toEqual({ source: "chain-test" });
    expect(JSON.stringify(terminalBenchScoreLoopRunChainReceiptToJson(chainReceipt).metadata)).not.toContain("omega-secret");
    expect(JSON.stringify(terminalBenchScoreLoopRunChainReceiptToJson(chainReceipt).metadata)).not.toContain("private task instruction");

    const dryRunReceipt = createTerminalBenchScoreLoopRunNextReceipt({
      scoreLoopPlan: plan,
      requiredActionPassed: true,
      commandAvailable: true,
      decisionCommand: plan.commands.decisionCommand,
      executable: "omega",
      argv: ["omega", "bench", "score-loop-dispatch", "score-loop.json", "--json"],
      executionMode: "dry-run",
      executed: false,
      createdAt: "2026-06-06T10:37:00.000Z"
    });
    expect(dryRunReceipt.execution.status).toBe("ready");

    const blockedReceipt = createTerminalBenchScoreLoopRunNextReceipt({
      scoreLoopPlan: plan,
      requiredAction: "submission-dry-run",
      requiredActionPassed: false,
      commandAvailable: true,
      decisionCommand: plan.commands.decisionCommand,
      executable: "omega",
      argv: ["omega", "bench", "score-loop-dispatch", "score-loop.json", "--json"],
      executionMode: "dry-run",
      executed: false,
      createdAt: "2026-06-06T10:38:00.000Z"
    });
    expect(blockedReceipt.execution.status).toBe("blocked");
  });

  it("redacts benchmark-private strategy handoff fields in run-next receipts", () => {
    const latest = officialEvidenceFixture({
      id: "tb-receipt-private-latest",
      runId: "omega-receipt-private-public-subset",
      importedAt: "2026-06-06T10:40:00.000Z",
      pass5: 0.41,
      trials: [
        trial("task-private-a", false, "missing")
      ]
    });
    const attemptFeedback: TerminalBenchAttemptStrategyFeedback = {
      protocol: "omega-terminal-bench-attempt-strategy-feedback/v0",
      feedbackId: "omega-secret-feedback",
      fingerprint: "private-feedback-fingerprint",
      createdAt: "2026-06-06T10:41:00.000Z",
      recommendedStrategyIds: ["test-first", "adversarial-verifier"],
      metrics: {} as TerminalBenchAttemptStrategyFeedback["metrics"],
      findings: [
        {
          findingId: "private-finding",
          kind: "official_unresolved_trial",
          summary: "Do not leak omega-secret-task-text, private task instruction, solution.sh, or raw terminal log.",
          strategyIds: ["test-first", "adversarial-verifier"],
          evidenceRefs: [
            "omega://terminal-bench/official-evidence/tb-receipt-private-latest/trials/task-private-a:attempt-1",
            "omega://terminal-bench/private/omega-secret-task-text/private task instruction/solution.sh/raw terminal log"
          ],
          metadata: {
            "omega-secret-metadata": "private task instruction in solution.sh raw terminal log"
          }
        }
      ],
      sourceRepairRunIds: [],
      sourceOfficialFailureFeedbackIds: [],
      sourceOfficialEvidenceIds: ["tb-receipt-private-latest"],
      sourceOfficialRunIds: ["omega-secret-run private task instruction from solution.sh raw terminal log"],
      sourcePatchCaptureIds: [],
      sourcePatchPolicyEvalIds: [],
      summary: "private task instruction from solution.sh raw terminal log"
    };
    const plan = createTerminalBenchScoreLoopPlan({
      officialEvidence: [latest],
      attemptFeedback,
      metric: "pass@5",
      requiredScore: 0.83,
      commands: {
        scoreLoopDispatch: "omega bench score-loop-dispatch score-loop-private.json --json",
        repairCommands: []
      },
      createdAt: "2026-06-06T10:42:00.000Z"
    });
    const planStrategyJson = JSON.stringify(terminalBenchScoreLoopPlanToJson(plan).strategy);
    const planMetadataJson = JSON.stringify(terminalBenchScoreLoopPlanToJson(plan).metadata);
    expect(planStrategyJson).not.toContain("omega-secret");
    expect(planStrategyJson).not.toContain("private task instruction");
    expect(planStrategyJson).not.toContain("solution.sh");
    expect(planStrategyJson).not.toContain("raw terminal log");
    expect(planStrategyJson).toContain("[redacted-benchmark-private]");
    expect(planStrategyJson).toContain("[redacted-private-instruction]");
    expect(planStrategyJson).toContain("[redacted-solution-file]");
    expect(planStrategyJson).toContain("[redacted-raw-log]");
    expect(planMetadataJson).toContain("strategies=test-first,adversarial-verifier;findings=official_unresolved_trial");
    expect(planMetadataJson).not.toContain("omega-secret");
    expect(planMetadataJson).not.toContain("private task instruction");
    expect(planMetadataJson).not.toContain("solution.sh");
    expect(planMetadataJson).not.toContain("raw terminal log");

    const rationale = plan.strategy.rationale;
    expect(rationale).toBeDefined();
    const privatePlan = {
      ...plan,
      strategy: {
        ...plan.strategy,
        rationale: {
          ...rationale!,
          summary: "Do not leak omega-secret-task-text, private task instruction, solution.sh, or raw terminal log.",
          findingKinds: ["official_unresolved_trial", "omega-secret-kind raw terminal log"],
          causeCounts: {
            ...rationale!.causeCounts,
            "omega-secret-cause private task instruction": 2
          },
          strategyRationales: rationale!.strategyRationales.map((item, index) => index === 0
            ? {
                ...item,
                findingKinds: [...item.findingKinds, "omega-secret-kind raw terminal log"],
                evidenceRefs: [
                  ...item.evidenceRefs,
                  "omega://terminal-bench/private/omega-secret-rationale/private task instruction/solution.sh/raw terminal log"
                ],
                summary: "omega-secret-rationale private task instruction solution.sh raw terminal log"
              }
            : item),
          evidenceRefs: [
            ...rationale!.evidenceRefs,
            "omega://terminal-bench/private/omega-secret-evidence/private task instruction/solution.sh/raw terminal log"
          ],
          sourceRefs: {
            ...rationale!.sourceRefs,
            attemptFeedbackId: "omega-secret-feedback private task instruction",
            officialRunIds: ["omega-secret-run private task instruction solution.sh raw terminal log"]
          }
        }
      }
    };

    const receipt = createTerminalBenchScoreLoopRunNextReceipt({
      scoreLoopPlan: privatePlan,
      requiredAction: "repair",
      requiredActionPassed: true,
      commandAvailable: true,
      decisionCommand: privatePlan.commands.decisionCommand,
      executable: "omega",
      argv: ["omega", "bench", "score-loop-dispatch", "score-loop-private.json", "--json"],
      executionMode: "dry-run",
      executed: false,
      createdAt: "2026-06-06T10:43:00.000Z"
    });
    const json = JSON.stringify(terminalBenchScoreLoopRunNextReceiptToJson(receipt));

    expect(receipt.strategy).toMatchObject({
      source: "attempt-feedback",
      recommendedStrategyIds: ["test-first", "adversarial-verifier"],
      attemptFeedbackBridgeHint: "strategies=test-first,adversarial-verifier;findings=official_unresolved_trial",
      attemptFeedbackBridgeHintEnv: "OMEGA_TB_ATTEMPT_FEEDBACK_HINT=strategies=test-first,adversarial-verifier;findings=official_unresolved_trial",
      rationaleSummary: expect.stringContaining("[redacted-benchmark-private]"),
      sourceRefs: {
        attemptFeedbackId: expect.stringContaining("[redacted-benchmark-private]"),
        officialEvidenceIds: ["tb-receipt-private-latest"]
      }
    });
    expect(json).not.toContain("omega-secret");
    expect(json).not.toContain("private task instruction");
    expect(json).not.toContain("solution.sh");
    expect(json).not.toContain("raw terminal log");
    expect(json).toContain("[redacted-benchmark-private]");
    expect(json).toContain("[redacted-private-instruction]");
    expect(json).toContain("[redacted-solution-file]");
    expect(json).toContain("[redacted-raw-log]");

    const summaryJson = JSON.stringify(summarizeTerminalBenchScoreLoopPlan(privatePlan));
    expect(summaryJson).not.toContain("omega-secret");
    expect(summaryJson).not.toContain("private task instruction");
    expect(summaryJson).not.toContain("solution.sh");
    expect(summaryJson).not.toContain("raw terminal log");
    expect(summaryJson).toContain("[redacted-benchmark-private]");
    expect(summaryJson).toContain("[redacted-private-instruction]");
    expect(summaryJson).toContain("[redacted-solution-file]");
    expect(summaryJson).toContain("[redacted-raw-log]");
    expect(summaryJson).toContain("strategies=test-first,adversarial-verifier;findings=official_unresolved_trial");
  });
});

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

function officialEvidenceFixture(input: {
  readonly id: string;
  readonly runId: string;
  readonly importedAt: string;
  readonly pass5: number;
  readonly runKind?: TerminalBenchOfficialRunKind;
  readonly leaderboardCompatible?: boolean;
  readonly trials: readonly TerminalBenchOfficialTrialEvidence[];
}): TerminalBenchOfficialRunEvidence {
  const resolved = input.trials.filter((item) => item.isResolved === true);
  const unresolved = input.trials.filter((item) => item.isResolved !== true);
  const bridgeVerificationPassed = input.trials.filter((item) =>
    item.bridgeVerification?.status === "passed" && item.bridgeVerification.passed === true
  ).length;
  const bridgeVerificationMissing = input.trials.filter((item) => {
    const verification = item.bridgeVerification;
    return verification === undefined || verification.status === "missing" || verification.missingFields.length > 0;
  }).length;
  const bridgeVerificationFailed = input.trials.length - bridgeVerificationPassed - bridgeVerificationMissing;
  const retryPolicies = input.trials
    .map((item) => item.bridgeVerificationRetryPolicy)
    .filter((policy): policy is NonNullable<TerminalBenchOfficialTrialEvidence["bridgeVerificationRetryPolicy"]> => policy !== undefined);
  const attemptStrategies = input.trials
    .map((item) => item.attemptStrategy)
    .filter((strategy): strategy is string => strategy !== undefined);
  const passAt5TaskGroups = [...new Set(input.trials.map((item) => item.taskId))]
    .map((taskId) => input.trials.filter((item) => item.taskId === taskId))
    .filter((items) => items.length >= 5);
  const diversePassAt5Tasks = passAt5TaskGroups.filter((items) => {
    const strategies = items.map((item) => item.attemptStrategy).filter((strategy): strategy is string => strategy !== undefined);
    return strategies.length === items.length && new Set(strategies).size >= 5;
  }).length;
  return {
    id: input.id,
    importedAt: input.importedAt,
    runDir: `/runs/${input.runId}`,
    resultsPath: `/runs/${input.runId}/results.json`,
    metadataPath: `/runs/${input.runId}/run_metadata.json`,
    metadata: {
      runId: input.runId,
      datasetName: "terminal-bench",
      datasetVersion: "2.0",
      taskIds: input.trials.map((item) => item.taskId),
      excludeTaskIds: []
    },
    summary: {
      totalTrials: input.trials.length,
      resolvedTrials: resolved.length,
      unresolvedTrials: unresolved.length,
      accuracy: resolved.length / input.trials.length,
      passAtK: { "5": input.pass5 },
      resolvedTaskIds: resolved.map((item) => item.taskId).sort(),
      unresolvedTaskIds: unresolved.map((item) => item.taskId).sort(),
      failureModeCounts: { reward_0: unresolved.length },
      integrityViolations: input.trials.reduce((total, trialItem) => total + trialItem.integrityViolations, 0),
      bridgeVerificationPassed,
      bridgeVerificationFailed,
      bridgeVerificationMissing,
      bridgeVerificationExecutedCommandMatched: input.trials.filter((item) => item.bridgeVerification?.executedCommand !== undefined).length,
      bridgeVerificationExecutedCommandMissing: input.trials.filter((item) => item.bridgeVerification?.passed === true && item.bridgeVerification.executedCommand === undefined).length,
      bridgeVerificationExecutedCommandFailed: input.trials.filter((item) => item.bridgeVerification?.passed === false).length,
      bridgeVerificationRetryPolicyTrials: retryPolicies.length,
      bridgeVerificationRetryPolicyPlanCount: retryPolicies.reduce((total, policy) => total + policy.planCount, 0),
      bridgeVerificationRetryPolicyRetriesUsed: retryPolicies.reduce((total, policy) => total + policy.retriesUsed, 0),
      bridgeVerificationRetryPolicyExhausted: retryPolicies.filter((policy) => policy.retryExhausted).length,
      bridgeVerificationRetryPolicyIntegrityBlocked: retryPolicies.filter((policy) => policy.retryIntegrityBlocked).length,
      bridgeVerificationRetryPolicyZeroBudgetBlocked: retryPolicies.filter((policy) => policy.retryZeroBudgetBlocked).length,
      bridgeVerificationRetryFocusCounts: mergeCountMaps(retryPolicies.map((policy) => policy.focusCounts)),
      bridgeVerificationRetryStoppedReasonCounts: mergeCountMaps(retryPolicies.map((policy) => policy.stoppedReasonCounts)),
      attemptStrategyCounts: mergeCountMaps(attemptStrategies.map((strategy) => ({ [strategy]: 1 }))),
      attemptStrategyDistinctCount: new Set(attemptStrategies).size,
      attemptStrategyMissingTrials: input.trials.length - attemptStrategies.length,
      attemptStrategyPassAt5Tasks: passAt5TaskGroups.length,
      attemptStrategyDiversePassAt5Tasks: diversePassAt5Tasks,
      attemptStrategyCollapsedPassAt5Tasks: passAt5TaskGroups.length - diversePassAt5Tasks,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      benchmarkPrivate: true
    },
    trials: input.trials,
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      leaderboardCompatible: input.leaderboardCompatible ?? false,
      runKind: input.runKind ?? "public-subset",
      bridgeIntegrityViolations: 0,
      antiLeakNotes: []
    }
  };
}

function trial(
  taskId: string,
  resolved: boolean,
  bridge: "passed" | "failed" | "missing",
  integrityViolations = 0,
  trialName = `${taskId}__attempt-1`,
  attemptStrategy?: string
): TerminalBenchOfficialTrialEvidence {
  return {
    trialName,
    taskId,
    ...(attemptStrategy !== undefined ? { attemptStrategy } : {}),
    instructionSha256: `redacted-${taskId}`,
    instructionChars: 24,
    isResolved: resolved,
    failureMode: resolved ? "none" : "reward_0",
    parserStatusCounts: {},
    integrityViolations,
    ...(bridge === "missing"
      ? {}
      : {
          bridgeVerification: {
            protocol: "omega-terminal-bench-bridge-verification/v0",
            status: bridge,
            passed: bridge === "passed",
            missingFields: [],
            verificationCommand: "bash run-tests.sh",
            observedOutput: bridge === "passed" ? "passed" : "failed",
            assetGrounding: "public fixtures",
            notStubReason: "checked task-shaped inputs",
            ...(bridge === "passed"
              ? {
                  executedCommand: {
                    commandSha256: `sha256-${taskId}`,
                    timedOut: false,
                    exitCode: 0,
                    commandPreview: "bash run-tests.sh"
                  }
                }
              : {})
          }
        })
  };
}

function retryExhaustedTrial(taskId: string): TerminalBenchOfficialTrialEvidence {
  return {
    ...trial(taskId, false, "passed"),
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
  };
}

function lastCommandFailureTrial(taskId: string): TerminalBenchOfficialTrialEvidence {
  return {
    ...trial(taskId, false, "missing"),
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
      maxRetries: 1,
      retryMaxTurns: 12,
      retriesUsed: 1,
      planCount: 2,
      retryAttempted: true,
      retryExhausted: true,
      retryIntegrityBlocked: false,
      retryZeroBudgetBlocked: false,
      focusCounts: {
        "last-command-failure": 1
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
  };
}

function semanticVerifierFailureTrial(taskId: string): TerminalBenchOfficialTrialEvidence {
  return {
    ...trial(taskId, false, "failed"),
    bridgeVerification: {
      protocol: "omega-terminal-bench-bridge-verification/v0",
      status: "failed",
      passed: false,
      missingFields: [],
      failureReason: "verification command failed or timed out",
      verificationCommand: "bash run-semantic-verifier.sh",
      observedOutput: "semantic verifier timed out before producing task-shaped output",
      assetGrounding: "checked public task assets",
      notStubReason: "ran task-shaped semantic verifier"
    },
    bridgeVerificationRetryPolicy: {
      maxRetries: 1,
      retryMaxTurns: 12,
      retriesUsed: 1,
      planCount: 2,
      retryAttempted: true,
      retryExhausted: true,
      retryIntegrityBlocked: false,
      retryZeroBudgetBlocked: false,
      focusCounts: {
        "semantic-verifier-failure": 1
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
          maxRetries: 1,
          maxTurns: 12,
          focus: "semantic-verifier-failure"
        },
        {
          protocol: "omega-terminal-bench-bridge-retry-plan/v0",
          shouldRetry: false,
          attemptOrdinal: 1,
          maxRetries: 1,
          maxTurns: 12,
          focus: "semantic-verifier-failure",
          stoppedReason: "retry count exhausted"
        }
      ]
    }
  };
}

function recoveredLastCommandFailureTrial(taskId: string): TerminalBenchOfficialTrialEvidence {
  return {
    ...trial(taskId, true, "passed"),
    bridgeVerificationRetryPolicy: {
      maxRetries: 1,
      retryMaxTurns: 8,
      retriesUsed: 1,
      planCount: 2,
      retryAttempted: true,
      retryExhausted: false,
      retryIntegrityBlocked: false,
      retryZeroBudgetBlocked: false,
      focusCounts: {
        "last-command-failure": 1,
        verification: 1
      },
      stoppedReasonCounts: {
        "verification passed": 1
      },
      plans: [
        {
          protocol: "omega-terminal-bench-bridge-retry-plan/v0",
          shouldRetry: true,
          attemptOrdinal: 0,
          nextAttemptOrdinal: 1,
          maxRetries: 1,
          maxTurns: 8,
          focus: "last-command-failure"
        },
        {
          protocol: "omega-terminal-bench-bridge-retry-plan/v0",
          shouldRetry: false,
          attemptOrdinal: 1,
          maxRetries: 1,
          maxTurns: 8,
          focus: "verification",
          stoppedReason: "verification passed"
        }
      ]
    }
  };
}

function bridgeProcessFailureTrial(taskId: string): TerminalBenchOfficialTrialEvidence {
  return {
    trialName: `${taskId}__attempt-1`,
    taskId,
    instructionSha256: `redacted-${taskId}`,
    instructionChars: 24,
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
      focusCounts: {
        verification: 1
      },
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
  };
}

function bridgeContainerSetupFailureTrial(taskId: string): TerminalBenchOfficialTrialEvidence {
  const trial = bridgeProcessFailureTrial(taskId);
  return {
    ...trial,
    failureMode: "docker_compose_sidecar_missing",
    bridgeVerification: {
      ...trial.bridgeVerification!,
      failureReason: "Omega bridge failed before verification proof: Docker Compose sidecar service 'db' was not reachable; docker exec target main container not found"
    }
  };
}

function generatedStubTrial(taskId: string): TerminalBenchOfficialTrialEvidence {
  return {
    trialName: `${taskId}__attempt-1`,
    taskId,
    instructionSha256: `redacted-${taskId}`,
    instructionChars: 24,
    isResolved: true,
    failureMode: "none",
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
      assetGroundingExpectedTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
      assetGroundingMatchedTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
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
  };
}

function assetGroundingGapTrial(taskId: string): TerminalBenchOfficialTrialEvidence {
  return {
    trialName: `${taskId}__attempt-1`,
    taskId,
    instructionSha256: `redacted-${taskId}`,
    instructionChars: 24,
    isResolved: true,
    failureMode: "none",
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
  };
}

function resolvedPassedBridgeDiagnosticsTrial(taskId: string): TerminalBenchOfficialTrialEvidence {
  const base = trial(taskId, true, "passed");
  return {
    ...base,
    bridgeVerification: {
      ...base.bridgeVerification!,
      assetGrounding: "Inspected manifest.json and one supplied data shard before the passed verifier.",
      assetGroundingExpectedTokens: ["manifest.json", "data/shard-000.jsonl"],
      assetGroundingMatchedTokens: ["manifest.json"],
      assetGroundingMissingTokenCount: 1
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
          protocol: "omega-terminal-bench-bridge-retry-plan/v0",
          shouldRetry: false,
          attemptOrdinal: 1,
          maxRetries: 1,
          maxTurns: 4,
          focus: "asset-grounding",
          stoppedReason: "retry count exhausted"
        }
      ]
    }
  };
}

function mergeCountMaps(values: readonly Readonly<Record<string, number>>[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    for (const [key, count] of Object.entries(value)) {
      counts[key] = (counts[key] ?? 0) + Math.max(0, Math.floor(count));
    }
  }
  return counts;
}

function futureIntentTrial(taskId: string): TerminalBenchOfficialTrialEvidence {
  return {
    trialName: `${taskId}__attempt-1`,
    taskId,
    instructionSha256: `redacted-${taskId}`,
    instructionChars: 24,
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
  };
}
