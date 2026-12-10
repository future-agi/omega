import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentReleaseDelegatedWorkArtifactRecordToEvidence,
  createOmegaCodeWorkerPrototypeProof,
  createOmegaDelegatedWorkArtifactRecord,
  omegaNoUiPrototypeReadinessExpectedFingerprint,
  omegaCodeWorkerPrototypeProofToJson
} from "@omega/core";
import { prototypeCommand } from "./prototype-command.js";

describe("prototype CLI command", () => {
  it("writes a ready no-UI prototype readiness packet from existing proof artifacts", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prototype-readiness-"));
    const omegaDir = path.join(tmp, ".omega");
    const proofPath = path.join(omegaDir, "code-worker-proof.json");
    const releaseEvidencePath = path.join(omegaDir, "code-worker-proof-release-evidence.json");
    const dashboardPath = path.join(omegaDir, "bench-dashboard.json");
    const top5PriorityPlanPath = path.join(omegaDir, "bench-dashboard.top5-priority-plan.json");
    const top5PriorityRunNextReceiptPath = path.join(omegaDir, "bench-dashboard.top5-priority-run-next.receipt.json");
    const benchmarkEnvFilePath = path.join(omegaDir, "terminal-bench.env");
    const benchmarkOmegaCliPath = path.join(tmp, "packages", "cli", "dist", "index.js");
    const scoreLadderRunChainReceiptPath = path.join(omegaDir, "bench-score-ladder-run-chain.receipt.json");
    const scoreLadderCycleRunReceiptPath = path.join(omegaDir, "bench-score-ladder-cycle-run.receipt.json");
    const scoreLoopRunNextReceiptPath = path.join(omegaDir, "bench-score-loop-run-next.receipt.json");
    const scoreLoopRunChainReceiptPath = path.join(omegaDir, "bench-score-loop-run-chain.receipt.json");
    const scoreLoopRepairChainReceiptPath = path.join(omegaDir, "bench-score-loop-repair-chain.receipt.json");
    const scoreLoopRepairCycleRunReceiptPath = path.join(omegaDir, "bench-score-loop-repair-cycle-run.receipt.json");
    const scoreLoopRepairCycleCompareReceiptPath = path.join(omegaDir, "bench-score-loop-repair-cycle-compare.receipt.json");
    const scoreLoopCycleRunReceiptPath = path.join(omegaDir, "bench-score-loop-cycle-run.receipt.json");
    const agentOrchestrationReceiptPath = path.join(omegaDir, "agent-orchestration.receipt.json");
    const dispatchRunEvalPath = path.join(omegaDir, "dispatch-run.eval.json");
    const workerPoolEvalPath = path.join(omegaDir, "worker-pool.eval.json");
    const workerRecoveryExecutionPath = path.join(omegaDir, "worker-recovery-execution.json");
    const outPath = path.join(omegaDir, "no-ui-prototype-readiness.json");
    try {
      await mkdir(omegaDir, { recursive: true });
      const proof = createOmegaCodeWorkerPrototypeProof({
        proofId: "cli-prototype-proof",
        generatedAt: "2026-06-04T12:00:00.000Z",
        status: "passed",
        readinessStatus: "ready",
        baseDir: tmp,
        storePath: path.join(omegaDir, "delegated-work.json"),
        mailboxStorePath: path.join(omegaDir, "agent-mailboxes.json"),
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
      const proofRecord = createOmegaDelegatedWorkArtifactRecord({
        id: "cli-prototype-proof-record",
        artifact: proof,
        source: "test:prototype-readiness"
      });
      const releaseEvidence = agentReleaseDelegatedWorkArtifactRecordToEvidence(proofRecord);
      await writeFile(proofPath, `${JSON.stringify(omegaCodeWorkerPrototypeProofToJson(proof), null, 2)}\n`, "utf8");
      await writeFile(releaseEvidencePath, `${JSON.stringify({
        releaseEvidence
      }, null, 2)}\n`, "utf8");
      await writeFile(benchmarkEnvFilePath, "OMEGA_MODEL_API_KEY=omega-secret-env-file-value\n", "utf8");
      await writeFile(dashboardPath, `${JSON.stringify(readyBenchmarkDashboard("cli-terminal-bench-dashboard"), null, 2)}\n`, "utf8");
      await writeFile(top5PriorityPlanPath, `${JSON.stringify(readyBenchmarkTop5PriorityPlan("cli-terminal-bench-dashboard"), null, 2)}\n`, "utf8");
      await writeFile(top5PriorityRunNextReceiptPath, `${JSON.stringify(readyBenchmarkTop5PriorityRunNextReceipt("cli-terminal-bench-dashboard"), null, 2)}\n`, "utf8");
      await writeFile(scoreLadderRunChainReceiptPath, `${JSON.stringify(readyScoreLadderRunChainReceipt("cli-terminal-bench-dashboard"), null, 2)}\n`, "utf8");
      await writeFile(scoreLadderCycleRunReceiptPath, `${JSON.stringify(readyScoreLadderCycleRunReceipt("cli-terminal-bench-dashboard"), null, 2)}\n`, "utf8");
      await writeFile(scoreLoopRunNextReceiptPath, `${JSON.stringify(readyScoreLoopRunNextReceipt("cli-terminal-bench-dashboard"), null, 2)}\n`, "utf8");
      await writeFile(scoreLoopRunChainReceiptPath, `${JSON.stringify(readyScoreLoopRunChainReceipt("cli-terminal-bench-dashboard"), null, 2)}\n`, "utf8");
      await writeFile(scoreLoopRepairChainReceiptPath, `${JSON.stringify(readyScoreLoopRepairChainReceipt("cli-terminal-bench-dashboard"), null, 2)}\n`, "utf8");
      await writeFile(scoreLoopRepairCycleRunReceiptPath, `${JSON.stringify(readyScoreLoopRepairCycleRunReceipt("cli-terminal-bench-dashboard"), null, 2)}\n`, "utf8");
      await writeFile(scoreLoopRepairCycleCompareReceiptPath, `${JSON.stringify(readyScoreLoopRepairCycleCompareReceipt("cli-terminal-bench-dashboard"), null, 2)}\n`, "utf8");
      await writeFile(scoreLoopCycleRunReceiptPath, `${JSON.stringify(readyScoreLoopCycleRunReceipt("cli-terminal-bench-dashboard"), null, 2)}\n`, "utf8");
      await writeFile(agentOrchestrationReceiptPath, `${JSON.stringify(readyAgentOrchestrationReceipt("cli-agent-orchestration-receipt"), null, 2)}\n`, "utf8");
      await writeFile(dispatchRunEvalPath, `${JSON.stringify({
        record: {
          id: "cli-dispatch-run-eval-record",
          artifact: readyDispatchRunEval("cli-dispatch-run-eval")
        }
      }, null, 2)}\n`, "utf8");
      await writeFile(workerPoolEvalPath, `${JSON.stringify(readyWorkerSupervisorPoolEval("cli-worker-pool-eval"), null, 2)}\n`, "utf8");
      await writeFile(workerRecoveryExecutionPath, `${JSON.stringify({
        record: {
          id: "cli-worker-recovery-record",
          artifact: readyWorkerRecoveryExecution("cli-worker-recovery-exec")
        }
      }, null, 2)}\n`, "utf8");

      const stdout: string[] = [];
      const exitCode = await prototypeCommand([
        "readiness",
        "--sandbox-root",
        tmp,
        "--bench-dashboard",
        dashboardPath,
        "--benchmark-top5-priority-plan",
        top5PriorityPlanPath,
        "--benchmark-top5-priority-run-next-receipt",
        top5PriorityRunNextReceiptPath,
        "--benchmark-env-file",
        benchmarkEnvFilePath,
        "--benchmark-omega-cli",
        benchmarkOmegaCliPath,
        "--benchmark-score-ladder-run-chain-receipt",
        scoreLadderRunChainReceiptPath,
        "--benchmark-score-ladder-cycle-run-receipt",
        scoreLadderCycleRunReceiptPath,
        "--benchmark-score-loop-run-next-receipt",
        scoreLoopRunNextReceiptPath,
        "--benchmark-score-loop-run-chain-receipt",
        scoreLoopRunChainReceiptPath,
        "--benchmark-score-loop-repair-chain-receipt",
        scoreLoopRepairChainReceiptPath,
        "--benchmark-score-loop-repair-cycle-run-receipt",
        scoreLoopRepairCycleRunReceiptPath,
        "--benchmark-score-loop-repair-cycle-compare-receipt",
        scoreLoopRepairCycleCompareReceiptPath,
        "--benchmark-score-loop-cycle-run-receipt",
        scoreLoopCycleRunReceiptPath,
        "--require-benchmark-ready",
        "--agent-orchestration-receipt",
        agentOrchestrationReceiptPath,
        "--require-agent-orchestration-ready",
        "--dispatch-run-eval",
        dispatchRunEvalPath,
        "--require-dispatch-run-eval-ready",
        "--worker-pool-eval",
        workerPoolEvalPath,
        "--require-worker-pool-eval-ready",
        "--worker-recovery-execution",
        workerRecoveryExecutionPath,
        "--require-worker-recovery-execution-ready",
        "--out",
        outPath,
        "--release-server",
        "http://omega.test/",
        "--release-server-api-key-env",
        "OMEGA_RELEASE_TOKEN",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { stdout.push(chunk); } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        out: outPath,
        readiness: {
          protocol: "omega-no-ui-prototype-readiness/v0",
          status: "ready",
          ready: true,
          next: expect.objectContaining({
            prototypeReleaseGateCommand: expect.stringContaining(`--prototype-readiness ${outPath}`)
          }),
          blockers: [],
          gates: expect.arrayContaining([
            expect.objectContaining({ id: "code_worker_proof", status: "passed" }),
            expect.objectContaining({ id: "proof_release_evidence", status: "passed" }),
            expect.objectContaining({
              id: "benchmark_readiness",
              status: "passed",
              summary: expect.stringContaining("bridge verification 10 passed, 0 failed, 0 missing"),
              metadata: expect.objectContaining({
                scoringStatus: "ready",
                scoringTargetPresetId: "leaderboard-top5",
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
              metadata: expect.objectContaining({
                planId: "cli-terminal-bench-dashboard-top5-priority-plan",
                targetPresetId: "leaderboard-top5",
                selectedModule: "repair-lane-throughput",
                nextCommand: "omega bench score-loop-next /workspace/omega/.omega/cli-terminal-bench-dashboard.score-loop.json --check --json",
                uiDeferred: true
              })
            }),
            expect.objectContaining({
              id: "benchmark_top5_priority_run_next_receipt",
              status: "passed",
              metadata: expect.objectContaining({
                receiptId: "cli-terminal-bench-dashboard-top5-priority-run-next-receipt",
                selectedModule: "repair-lane-throughput",
                commandRecommended: true,
                executionMode: "dry-run",
                executionStatus: "ready",
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_ladder_run_chain_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "cli-terminal-bench-dashboard-ladder-run-chain-receipt",
                ladderAction: "run-ladder-rung",
                selectedRungId: "public-5",
                executionMode: "dry-run",
                chainStatus: "ready",
                stepCount: 7,
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_ladder_cycle_run_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "cli-terminal-bench-dashboard-ladder-cycle-run-receipt",
                ladderPlanId: "cli-terminal-bench-dashboard-score-ladder",
                ladderAction: "run-ladder-rung",
                selectedRungId: "public-5",
                executionMode: "dry-run",
                cycleStatus: "ready",
                checkPassed: true,
                chainReceiptId: "cli-terminal-bench-dashboard-ladder-run-chain-receipt",
                chainStatus: "ready",
                chainStepCount: 7,
                reentryAvailable: true,
                nextScoreLoopOut: "/workspace/omega/.omega/cli-terminal-bench-dashboard.score-loop.json",
                nextLadderOut: "/workspace/omega/.omega/cli-terminal-bench-dashboard.next-score-ladder.json",
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_loop_run_next_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "cli-terminal-bench-dashboard-run-next-receipt",
                decisionAction: "repair",
                commandAvailable: true,
                executionStatus: "ready"
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_loop_run_chain_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "cli-terminal-bench-dashboard-run-chain-receipt",
                decisionAction: "repair",
                executionMode: "dry-run",
                chainStatus: "ready",
                stepCount: 1,
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_loop_repair_chain_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "cli-terminal-bench-dashboard-repair-chain-receipt",
                decisionAction: "repair",
                executionMode: "dry-run",
                chainStatus: "ready",
                stepCount: 3,
                repairStepCount: 3,
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_loop_repair_cycle_run_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "cli-terminal-bench-dashboard-repair-cycle-run-receipt",
                scoreLoopPlanId: "cli-terminal-bench-dashboard-score-loop",
                decisionAction: "repair",
                requiredAction: "repair",
                requiredActionPassed: true,
                executionMode: "dry-run",
                cycleStatus: "ready",
                checkPassed: true,
                repairChainReceiptId: "cli-terminal-bench-dashboard-repair-chain-receipt",
                repairChainStatus: "ready",
                repairChainValid: true,
                repairChainStepCount: 3,
                reentryAvailable: true,
                nextScoreLoopOut: "/workspace/omega/.omega/cli-terminal-bench-dashboard.feedback-score-loop.json",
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
                receiptId: "cli-terminal-bench-dashboard-repair-cycle-compare-receipt",
                repairCycleRunReceiptId: "cli-terminal-bench-dashboard-repair-cycle-run-receipt",
                comparisonStatus: "improved",
                metric: "pass@5",
                previousScore: 0.5,
                nextScore: 0.75,
                scoreDelta: 0.25,
                bestScoreDelta: 0.25,
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "benchmark_score_loop_cycle_run_receipt",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                receiptId: "cli-terminal-bench-dashboard-cycle-run-receipt",
                scoreLoopPlanId: "cli-terminal-bench-dashboard-score-loop",
                cycleId: "cli-terminal-bench-dashboard-score-loop-cycle",
                decisionAction: "repair",
                executionMode: "dry-run",
                cycleStatus: "ready",
                checkPassed: true,
                chainReceiptId: "cli-terminal-bench-dashboard-run-chain-receipt",
                chainStatus: "ready",
                chainStepCount: 1,
                reentryAvailable: false,
                rawOutputStored: false
              })
            }),
            expect.objectContaining({
              id: "agent_orchestration_receipt",
              status: "passed",
              required: true,
              summary: "Agent orchestration receipt is ready with 2 completed, 2 reviewed, 2 merged, and 2 consolidated work items."
            }),
            expect.objectContaining({
              id: "delegated_work_dispatch_run_eval",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                evalId: "cli-dispatch-run-eval",
                score: 1,
                workers: 2,
                dispatched: 2,
                processed: 2,
                acknowledged: 2
              })
            }),
            expect.objectContaining({
              id: "delegated_worker_supervisor_pool_eval",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                evalId: "cli-worker-pool-eval",
                score: 1,
                poolId: "cli-native-code-worker-pool",
                workers: 2,
                readyWorkers: 2,
                processed: 2
              })
            }),
            expect.objectContaining({
              id: "worker_recovery_execution",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                recordId: "cli-worker-recovery-record",
                executionId: "cli-worker-recovery-exec",
                planId: "cli-worker-recovery-plan",
                restarted: 1,
                needsInput: 0,
                terminal: 0,
                redelivered: 1,
                missing: 0
              })
            })
          ])
        },
        summary: expect.objectContaining({
          ready: true,
          passedGates: 18,
          benchmark: expect.objectContaining({
            gateStatus: "passed",
            required: true,
            top5PriorityRunNext: expect.objectContaining({
              receiptId: "cli-terminal-bench-dashboard-top5-priority-run-next-receipt",
              selectedModule: "repair-lane-throughput",
              commandRecommended: true,
              executionMode: "dry-run",
              executionStatus: "ready",
              rawOutputStored: false
            }),
            scoreLadderRunChain: expect.objectContaining({
              receiptId: "cli-terminal-bench-dashboard-ladder-run-chain-receipt",
              ladderAction: "run-ladder-rung",
              selectedRungId: "public-5",
              chainStatus: "ready",
              stepCount: 7,
              feedbackHandoffPresent: true,
              attemptFeedbackBeforeOfficialPlan: true,
              handoffOfficialPlanConsumesAttemptFeedback: true,
              handoffAttemptFeedbackPathsMatch: true,
              complete: true
            }),
            scoreLadderCycleRun: expect.objectContaining({
              receiptId: "cli-terminal-bench-dashboard-ladder-cycle-run-receipt",
              ladderPlanId: "cli-terminal-bench-dashboard-score-ladder",
              ladderAction: "run-ladder-rung",
              selectedRungId: "public-5",
              executionMode: "dry-run",
              cycleStatus: "ready",
              checkPassed: true,
              chainReceiptId: "cli-terminal-bench-dashboard-ladder-run-chain-receipt",
              chainStatus: "ready",
              chainStepCount: 7,
              feedbackHandoffPresent: true,
              handoffBeforeOfficialPlan: true,
              handoffOfficialPlanConsumesAttemptFeedback: true,
              handoffAttemptFeedbackPathsMatch: true,
              reentryAvailable: true,
              nextLadderOut: "/workspace/omega/.omega/cli-terminal-bench-dashboard.next-score-ladder.json",
              rawOutputStored: false,
              complete: true
            }),
            scoreLoopRepairCycleRun: expect.objectContaining({
              receiptId: "cli-terminal-bench-dashboard-repair-cycle-run-receipt",
              scoreLoopPlanId: "cli-terminal-bench-dashboard-score-loop",
              decisionAction: "repair",
              requiredAction: "repair",
              requiredActionPassed: true,
              executionMode: "dry-run",
              cycleStatus: "ready",
              checkPassed: true,
              repairChainReceiptId: "cli-terminal-bench-dashboard-repair-chain-receipt",
              repairChainStatus: "ready",
              repairChainValid: true,
              repairChainStepCount: 3,
              reentryAvailable: true,
              reentryExecuted: false,
              nextScoreLoopOut: "/workspace/omega/.omega/cli-terminal-bench-dashboard.feedback-score-loop.json",
              chainStatus: "ready",
              chainExecuted: false,
              stepCount: 8,
              stepReady: 8,
              rawOutputStored: false,
              complete: true
            }),
            scoreLoopRepairCycleCompare: expect.objectContaining({
              receiptId: "cli-terminal-bench-dashboard-repair-cycle-compare-receipt",
              comparisonStatus: "improved",
              metric: "pass@5",
              repairCycleRunReceiptId: "cli-terminal-bench-dashboard-repair-cycle-run-receipt",
              previousScore: 0.5,
              nextScore: 0.75,
              scoreDelta: 0.25,
              bestScoreDelta: 0.25,
              nextDecisionAction: "broaden-public-subset",
              rawOutputStored: false,
              complete: true
            }),
            scoreLoopCycleRun: expect.objectContaining({
              receiptId: "cli-terminal-bench-dashboard-cycle-run-receipt",
              decisionAction: "repair",
              executionMode: "dry-run",
              cycleStatus: "ready",
              checkPassed: true,
              chainReceiptId: "cli-terminal-bench-dashboard-run-chain-receipt",
              chainStatus: "ready",
              chainStepCount: 1,
              reentryAvailable: false,
              rawOutputStored: false,
              complete: true
            }),
            scoreLoopRunChain: expect.objectContaining({
              receiptId: "cli-terminal-bench-dashboard-run-chain-receipt",
              decisionAction: "repair",
              executionMode: "dry-run",
              chainStatus: "ready",
              stepCount: 1,
              rawOutputStored: false,
              complete: true
            }),
            scoreLoopRepairChain: expect.objectContaining({
              receiptId: "cli-terminal-bench-dashboard-repair-chain-receipt",
              decisionAction: "repair",
              executionMode: "dry-run",
              chainStatus: "ready",
              stepCount: 3,
              repairStepCount: 3,
              rawOutputStored: false,
              complete: true
            }),
            bridgeVerification: {
              passed: 10,
              failed: 0,
              missing: 0,
              total: 10,
              complete: true,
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
            scoring: expect.objectContaining({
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
              blockers: [],
              nextAction: "Attach this dashboard, official evidence, and benchmark gate to release proof."
            })
          }),
          agentOrchestration: {
            gateStatus: "passed",
            required: true,
            receipt: {
              receiptId: "cli-agent-orchestration-receipt",
              planId: "cli-agent-orchestration-plan",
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
          },
          delegatedWork: {
            dispatchRunEval: {
              gateStatus: "passed",
              required: true,
              eval: expect.objectContaining({
                evalId: "cli-dispatch-run-eval",
                status: "passed",
                score: 1,
                workers: 2,
                dispatched: 2,
                processed: 2,
                acknowledged: 2,
                complete: true
              })
            },
            workerSupervisorPoolEval: {
              gateStatus: "passed",
              required: true,
              eval: expect.objectContaining({
                evalId: "cli-worker-pool-eval",
                status: "passed",
                score: 1,
                workers: 2,
                readyWorkers: 2,
                processed: 2,
                complete: true
              })
            },
            workerRecoveryExecution: {
              gateStatus: "passed",
              required: true,
              execution: expect.objectContaining({
                executionId: "cli-worker-recovery-exec",
                planId: "cli-worker-recovery-plan",
                recordId: "cli-worker-recovery-record",
                restarted: 1,
                needsInput: 0,
                terminal: 0,
                redelivered: 1,
                missing: 0,
                complete: true
              })
            }
          }
        })
      });
      expect(response.readiness.next.prototypeReleaseGateCommand).toContain("--release-server http://omega.test");
      expect(response.readiness.next.prototypeReleaseGateCommand).toContain("--release-server-api-key-env OMEGA_RELEASE_TOKEN");
      expect(response.readiness.next.prototypeReleaseGateCommand).toContain(`--agent-orchestration-receipt ${agentOrchestrationReceiptPath}`);
      expect(response.readiness.next.prototypeReleaseGateCommand).toContain("--require-agent-orchestration-receipt-ready");
      expect(response.readiness.next.releaseGateCommand).toContain("--release-server http://omega.test");
      expect(response.readiness.next.releaseGateCommand).toContain("--release-server-api-key-env OMEGA_RELEASE_TOKEN");
      expect(response.readiness.next.releaseGateCommand).toContain(`--agent-orchestration-receipt ${agentOrchestrationReceiptPath}`);
      expect(response.readiness.next.releaseGateCommand).toContain("--require-agent-orchestration-receipt-ready");
      expect(response.readiness.next.codeWorkerProofCommand).toContain(`--store ${path.join(omegaDir, "delegated-work.json")}`);
      expect(response.readiness.next.codeWorkerProofCommand).toContain(`--mailbox-store ${path.join(omegaDir, "agent-mailboxes.json")}`);
      expect(response.readiness.next.codeWorkerProofCommand).toContain(`--benchmark-env-file ${benchmarkEnvFilePath}`);
      expect(response.readiness.next.codeWorkerProofCommand).toContain(`--benchmark-omega-cli ${benchmarkOmegaCliPath}`);
      expect(response.readiness.next.codeWorkerProofCommand).toContain(`--benchmark-top5-priority-plan ${top5PriorityPlanPath}`);
      expect(response.readiness.next.codeWorkerProofCommand).toContain(`--benchmark-score-ladder-cycle-run-receipt ${scoreLadderCycleRunReceiptPath}`);
      expect(response.readiness.next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-repair-chain-receipt ${scoreLoopRepairChainReceiptPath}`);
      expect(response.readiness.next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-repair-cycle-run-receipt ${scoreLoopRepairCycleRunReceiptPath}`);
      expect(response.readiness.next.codeWorkerProofCommand).toContain(`--benchmark-score-loop-repair-cycle-compare-receipt ${scoreLoopRepairCycleCompareReceiptPath}`);
      expect(response.readiness.next.benchmarkOfficialRunCommand).toContain(`--runner-env-file ${benchmarkEnvFilePath}`);
      expect(response.readiness.next.benchmarkScoreLadderRunChainCommand).toContain(`--runner-env-file ${benchmarkEnvFilePath}`);
      expect(response.readiness.next.benchmarkScoreLadderRunChainCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(response.readiness.next.benchmarkScoreLadderCycleRunCommand).toContain(`--runner-env-file ${benchmarkEnvFilePath}`);
      expect(response.readiness.next.benchmarkScoreLadderCycleRunCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(response.readiness.next.benchmarkScoreLoopCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(response.readiness.next.benchmarkScoreLoopRunChainCommand).toContain(`--runner-env-file ${benchmarkEnvFilePath}`);
      expect(response.readiness.next.benchmarkScoreLoopRunChainCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(response.readiness.next.benchmarkScoreLoopDispatchCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(response.readiness.next.benchmarkRepairQueueRunChainCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(response.readiness.next.benchmarkRepairQueueRunCycleCommand).toContain("omega bench score-loop-repair-cycle-run");
      expect(response.readiness.next.benchmarkRepairQueueRunCycleCommand).toContain(`--runner-env-file ${benchmarkEnvFilePath}`);
      expect(response.readiness.next.benchmarkRepairQueueRunCycleCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(response.readiness.next.benchmarkRepairQueueRunCompareCommand).toContain("omega bench score-loop-repair-cycle-compare");
      expect(response.readiness.next.benchmarkRepairQueueRunCompareCommand).toContain("bench-dashboard.score-loop-repair-cycle-compare.receipt.json");
      expect(response.readiness.next.benchmarkScoreLoopCycleCommand).toContain(`--runner-env-file ${benchmarkEnvFilePath}`);
      expect(response.readiness.next.benchmarkScoreLoopCycleCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(response.readiness.next.benchmarkScoreLoopCycleRunCommand).toContain(`--runner-env-file ${benchmarkEnvFilePath}`);
      expect(response.readiness.next.benchmarkScoreLoopCycleRunCommand).toContain(`--omega-cli ${benchmarkOmegaCliPath}`);
      expect(JSON.stringify(response.readiness.next)).not.toContain("omega-secret-env-file-value");
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-repair-chain-receipt ${scoreLoopRepairChainReceiptPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--benchmark-score-ladder-cycle-run-receipt ${scoreLadderCycleRunReceiptPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-repair-cycle-run-receipt ${scoreLoopRepairCycleRunReceiptPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--benchmark-score-loop-repair-cycle-compare-receipt ${scoreLoopRepairCycleCompareReceiptPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--dispatch-run-eval ${dispatchRunEvalPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-dispatch-run-eval-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--worker-pool-eval ${workerPoolEvalPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-worker-pool-eval-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--worker-recovery-execution ${workerRecoveryExecutionPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-worker-recovery-execution-ready");
      expect(response.readiness.next.dispatchRunEvalCommand).toContain("omega delegated-work dispatch-run-eval <dispatchRunRecordId>");
      expect(response.readiness.next.dispatchRunEvalCommand).toContain(`--out ${dispatchRunEvalPath}`);
      expect(response.readiness.next.workerSupervisorPoolEvalCommand).toContain("omega delegated-work worker-pool-eval bench-dashboard-score-loop-worker-pool-record");
      expect(response.readiness.next.workerSupervisorPoolEvalCommand).toContain("--eval-record-id bench-dashboard-score-loop-worker-pool-record-eval");
      expect(response.readiness.next.workerSupervisorPoolEvalCommand).toContain(`--store ${path.join(omegaDir, "delegated-work.json")}`);
      expect(response.readiness.next.workerSupervisorPoolEvalCommand).not.toContain("<workerPoolRecordId>");
      expect(response.readiness.next.workerSupervisorPoolEvalCommand).toContain(`--out ${workerPoolEvalPath}`);
      expect(response.readiness.next.agentOrchestrationReceiptCommand).toContain(`--receipt-out ${agentOrchestrationReceiptPath}`);
      expect(response.readiness.next.workerRecoveryPlanCommand).toContain("omega workers recovery-plan");
      expect(response.readiness.next.workerRecoveryExecutionCommand).toContain("omega workers apply-recovery");
      expect(response.readiness.next.workerRecoveryExecutionCommand).toContain(`--out ${workerRecoveryExecutionPath}`);
      expect(response.readiness.next.patchIntegrationWorkerCommand).toContain("omega code-worker chat");
      expect(response.readiness.next.patchIntegrationWorkerCommand).toContain("--capture-patch");
      expect(response.readiness.next.patchIntegrationWorkerCommand).toContain(`--store ${path.join(omegaDir, "delegated-work.json")}`);
      expect(response.readiness.next.patchIntegrationWorkerCommand).toContain(`--mailbox-store ${path.join(omegaDir, "agent-mailboxes.json")}`);
      expect(response.readiness.next.patchPolicyEvalCommand).toContain("omega delegated-work patch-policy-eval code-worker-patch-capture");
      expect(response.readiness.next.codeReviewCommand).toContain("omega delegated-work review code-worker-patch-session");
      expect(response.readiness.next.mergeReconciliationCommand).toContain("--accepted-patch-ref omega://delegated-work-artifact-records/code-worker-patch-capture");
      expect(response.readiness.next.restCycleConsolidationCommand).toContain("omega delegated-work rest code-worker-merge-reconciliation");
      expect(response.readiness.next.restCycleConsolidationCommand).toContain("--rest-record-id code-worker-rest-consolidation");
      expect(response.readiness.next.patchReleaseGateCommand).toContain("omega delegated-work patch-release-gate code-worker-patch-capture");
      expect(response.readiness.next.patchReleaseGateCommand).toContain("--record-id code-worker-patch-release-gate");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--mailbox-session-id omega-code-worker-continuity");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--proof-record-id cli-prototype-proof-record");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--release-server http://omega.test");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--release-server-api-key-env OMEGA_RELEASE_TOKEN");
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--code-worker-proof ${proofPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--proof-release-evidence ${releaseEvidencePath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--bench-dashboard ${dashboardPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--benchmark-top5-priority-plan ${top5PriorityPlanPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--benchmark-env-file ${benchmarkEnvFilePath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--benchmark-omega-cli ${benchmarkOmegaCliPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-benchmark-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--agent-orchestration-receipt ${agentOrchestrationReceiptPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-agent-orchestration-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--out ${outPath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--release-server http://omega.test");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--release-server-api-key-env OMEGA_RELEASE_TOKEN");
      expect(JSON.parse(await readFile(outPath, "utf8"))).toMatchObject({
        protocol: "omega-no-ui-prototype-readiness/v0",
        status: "ready",
        ready: true,
        agentOrchestrationReceipt: expect.objectContaining({
          protocol: "omega-agent-orchestration-receipt/v0",
          receiptId: "cli-agent-orchestration-receipt"
        }),
        workerRecoveryExecution: expect.objectContaining({
          record: expect.objectContaining({
            id: "cli-worker-recovery-record"
          })
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("requires reviewed patch integration from an existing code-worker proof", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prototype-readiness-patch-"));
    const omegaDir = path.join(tmp, ".omega");
    const proofPath = path.join(omegaDir, "code-worker-proof.json");
    const releaseEvidencePath = path.join(omegaDir, "code-worker-proof-release-evidence.json");
    const outPath = path.join(omegaDir, "no-ui-prototype-readiness.json");
    try {
      await mkdir(omegaDir, { recursive: true });
      const proof = readyPatchIntegratedProof(tmp, omegaDir, "cli-patch-integrated-proof");
      const proofRecord = createOmegaDelegatedWorkArtifactRecord({
        id: "cli-patch-integrated-proof-record",
        artifact: proof,
        source: "test:prototype-readiness"
      });
      const releaseEvidence = agentReleaseDelegatedWorkArtifactRecordToEvidence(proofRecord);
      await writeFile(proofPath, `${JSON.stringify(omegaCodeWorkerPrototypeProofToJson(proof), null, 2)}\n`, "utf8");
      await writeFile(releaseEvidencePath, `${JSON.stringify({ releaseEvidence }, null, 2)}\n`, "utf8");

      const stdout: string[] = [];
      const exitCode = await prototypeCommand([
        "readiness",
        "--sandbox-root",
        tmp,
        "--code-worker-proof",
        proofPath,
        "--proof-release-evidence",
        releaseEvidencePath,
        "--require-code-worker-patch-integration-ready",
        "--out",
        outPath,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { stdout.push(chunk); } }
      });

      expect(exitCode).toBe(0);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response).toMatchObject({
        readiness: {
          status: "ready",
          ready: true,
          gates: expect.arrayContaining([
            expect.objectContaining({
              id: "code_worker_patch_integration",
              status: "passed",
              required: true,
              metadata: expect.objectContaining({
                proofId: "cli-patch-integrated-proof",
                patchIntegrationStatus: "passed",
                patchCaptures: 1,
                patchPolicyPassed: true,
                codeReviewApproved: true,
                mergeAcceptedPatch: true
              })
            })
          ])
        },
        summary: expect.objectContaining({
          ready: true,
          passedGates: 4,
          codeWorker: {
            patchIntegration: {
              gateStatus: "passed",
              required: true,
              proof: expect.objectContaining({
                proofId: "cli-patch-integrated-proof",
                status: "passed",
                patchCaptures: 1,
                complete: true
              })
            }
          }
        })
      });
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-code-worker-patch-integration-ready");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--require-patch-integration");
      expect(response.readiness.next.patchPolicyEvalCommand).toContain("omega delegated-work patch-policy-eval cli-patch-record");
      expect(response.readiness.next.codeReviewCommand).toContain("--review-record-id cli-review-record");
      expect(response.readiness.next.mergeReconciliationCommand).toContain("--merge-record-id cli-merge-record");
      expect(response.readiness.next.restCycleConsolidationCommand).toContain("omega delegated-work rest cli-merge-record");
      expect(response.readiness.next.restCycleConsolidationCommand).toContain("--learning-artifact-ref omega://delegated-work-artifact-records/cli-patch-record");
      expect(response.readiness.next.restCycleConsolidationCommand).toContain("--context-pack-ref omega://delegated-work-artifact-records/cli-patch-policy-record");
      expect(response.readiness.next.patchReleaseGateCommand).toContain("omega delegated-work patch-release-gate cli-patch-record");
      expect(response.readiness.next.patchReleaseGateCommand).toContain("--review-record-id cli-review-record");
      expect(response.readiness.next.patchReleaseGateCommand).toContain("--merge-record-id cli-merge-record");
      expect(JSON.parse(await readFile(outPath, "utf8"))).toMatchObject({
        status: "ready",
        ready: true,
        gates: expect.arrayContaining([
          expect.objectContaining({ id: "code_worker_patch_integration", status: "passed", required: true })
        ])
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("preserves hosted proof transport in strict artifact producer next commands", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prototype-readiness-hosted-next-"));
    const omegaDir = path.join(tmp, ".omega");
    const proofPath = path.join(omegaDir, "code-worker-proof.json");
    const releaseEvidencePath = path.join(omegaDir, "code-worker-proof-release-evidence.json");
    const outPath = path.join(omegaDir, "hosted-no-ui-prototype-readiness.json");
    const serverUrl = "http://omega.proof.test";
    const apiKeyEnv = "OMEGA_CODE_WORKER_TOKEN";
    const apiKey = "hosted-proof-secret-value";
    try {
      await mkdir(omegaDir, { recursive: true });
      const proof = createOmegaCodeWorkerPrototypeProof({
        proofId: "cli-hosted-prototype-proof",
        generatedAt: "2026-06-04T12:00:00.000Z",
        status: "passed",
        readinessStatus: "ready",
        baseDir: tmp,
        storePath: `${serverUrl}/delegated-work-artifacts`,
        mailboxStorePath: `${serverUrl}/agent-mailboxes`,
        sessionId: "hosted-prototype-session",
        gates: {
          hasInteractiveSession: true,
          hasEval: true,
          evalPassed: true,
          noPendingMailboxDeliveries: true,
          noUnresolvedWorkerAsks: true
        },
        metadata: {
          serverUrl
        }
      });
      const proofRecord = createOmegaDelegatedWorkArtifactRecord({
        id: "cli-hosted-prototype-proof-record",
        artifact: proof,
        source: "test:prototype-readiness"
      });
      await writeFile(proofPath, `${JSON.stringify(omegaCodeWorkerPrototypeProofToJson(proof), null, 2)}\n`, "utf8");
      await writeFile(releaseEvidencePath, `${JSON.stringify({
        releaseEvidence: agentReleaseDelegatedWorkArtifactRecordToEvidence(proofRecord),
        proofRecord
      }, null, 2)}\n`, "utf8");

      const stdout: string[] = [];
      const exitCode = await prototypeCommand([
        "readiness",
        "--sandbox-root",
        tmp,
        "--code-worker-proof",
        proofPath,
        "--proof-release-evidence",
        releaseEvidencePath,
        "--code-worker-server-api-key-env",
        apiKeyEnv,
        "--out",
        outPath,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { stdout.push(chunk); } }
      });

      const raw = stdout.join("");
      const response = JSON.parse(raw) as any;
      expect(exitCode).toBe(0);
      expect(response.readiness.next.codeWorkerProofCommand).toContain(`--server ${serverUrl}`);
      expect(response.readiness.next.codeWorkerProofCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--mailbox-session-id hosted-prototype-session");
      expect(response.readiness.next.patchIntegrationWorkerCommand).toContain(`--server ${serverUrl}`);
      expect(response.readiness.next.patchIntegrationWorkerCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.readiness.next.patchPolicyEvalCommand).toContain(`--server ${serverUrl}`);
      expect(response.readiness.next.patchPolicyEvalCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.readiness.next.codeReviewCommand).toContain(`--server ${serverUrl}`);
      expect(response.readiness.next.mergeReconciliationCommand).toContain(`--server ${serverUrl}`);
      expect(response.readiness.next.restCycleConsolidationCommand).toContain(`--server ${serverUrl}`);
      expect(response.readiness.next.patchReleaseGateCommand).toContain(`--server ${serverUrl}`);
      expect(response.readiness.next.patchReleaseGateCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.readiness.next.agentOrchestrationReceiptCommand).toContain(`--server ${serverUrl}`);
      expect(response.readiness.next.agentOrchestrationReceiptCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.readiness.next.dispatchRunEvalCommand).toContain(`--server ${serverUrl}`);
      expect(response.readiness.next.dispatchRunEvalCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.readiness.next.dispatchRunEvalCommand).not.toContain(`--store ${path.join(omegaDir, "delegated-work.json")}`);
      expect(response.readiness.next.workerSupervisorPoolEvalCommand).toContain(`--server ${serverUrl}`);
      expect(response.readiness.next.workerSupervisorPoolEvalCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.readiness.next.workerSupervisorPoolEvalCommand).not.toContain(`--store ${path.join(omegaDir, "delegated-work.json")}`);
      expect(response.readiness.next.workerRecoveryPlanCommand).toContain(`--server ${serverUrl}`);
      expect(response.readiness.next.workerRecoveryPlanCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.readiness.next.workerRecoveryPlanCommand).toContain("--session-id hosted-prototype-session");
      expect(response.readiness.next.workerRecoveryExecutionCommand).toContain(`--server ${serverUrl}`);
      expect(response.readiness.next.workerRecoveryExecutionCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(response.readiness.next.workerRecoveryExecutionCommand).not.toContain(`--record-store ${path.join(omegaDir, "delegated-work.json")}`);
      expect(raw).not.toContain(apiKey);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("expands --require-no-ui-prototype-ready into every headless prototype gate", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prototype-readiness-strict-"));
    const omegaDir = path.join(tmp, ".omega");
    const proofPath = path.join(omegaDir, "code-worker-proof.json");
    const releaseEvidencePath = path.join(omegaDir, "code-worker-proof-release-evidence.json");
    const readinessOutPath = path.join(omegaDir, "strict-no-ui-prototype-readiness.json");
    try {
      await mkdir(omegaDir, { recursive: true });
      const proof = readyPatchIntegratedProof(tmp, omegaDir, "cli-strict-prototype-proof");
      const proofRecord = createOmegaDelegatedWorkArtifactRecord({
        id: "cli-strict-prototype-proof-record",
        artifact: proof,
        source: "test:prototype-readiness"
      });
      await writeFile(proofPath, `${JSON.stringify(omegaCodeWorkerPrototypeProofToJson(proof), null, 2)}\n`, "utf8");
      await writeFile(releaseEvidencePath, `${JSON.stringify({
        releaseEvidence: agentReleaseDelegatedWorkArtifactRecordToEvidence(proofRecord)
      }, null, 2)}\n`, "utf8");

      const stdout: string[] = [];
      const exitCode = await prototypeCommand([
        "readiness",
        "--sandbox-root",
        tmp,
        "--code-worker-proof",
        proofPath,
        "--proof-release-evidence",
        releaseEvidencePath,
        "--require-no-ui-prototype-ready",
        "--out",
        readinessOutPath,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { stdout.push(chunk); } }
      });

      expect(exitCode).toBe(1);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response.readiness).toMatchObject({
        status: "blocked",
        ready: false,
        metadata: expect.objectContaining({
          requireNoUiPrototypeReady: true,
          requireCodeWorkerPatchIntegrationReady: true,
          requireCodeWorkerPatchLifecycleReady: true,
          requireBenchmarkReady: true,
          requireBenchmarkLeaderboardReady: true,
          requireRealtimeSpeech: true,
          requireSpeechProviderConformanceReady: true,
          requireAgentOrchestrationReady: true,
          requireDispatchRunEvalReady: true,
          requireWorkerSupervisorPoolEvalReady: true,
          requireWorkerRecoveryExecutionReady: true
        }),
        gates: expect.arrayContaining([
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
          }),
          expect.objectContaining({ id: "code_worker_repl_session", status: "missing", required: true }),
          expect.objectContaining({ id: "benchmark_readiness", status: "missing", required: true }),
          expect.objectContaining({ id: "benchmark_top5_priority_plan", status: "missing", required: true }),
          expect.objectContaining({ id: "benchmark_top5_priority_run_next_receipt", status: "missing", required: true }),
          expect.objectContaining({ id: "benchmark_score_ladder_run_chain_receipt", status: "missing", required: true }),
          expect.objectContaining({ id: "benchmark_score_ladder_cycle_run_receipt", status: "missing", required: true }),
          expect.objectContaining({ id: "benchmark_score_loop_repair_chain_receipt", status: "missing", required: true }),
          expect.objectContaining({ id: "benchmark_score_loop_repair_cycle_run_receipt", status: "missing", required: true }),
          expect.objectContaining({ id: "benchmark_score_loop_repair_cycle_compare_receipt", status: "missing", required: true }),
          expect.objectContaining({ id: "benchmark_score_loop_cycle_run_receipt", status: "missing", required: true }),
          expect.objectContaining({ id: "realtime_speech_bootstrap", status: "missing", required: true }),
          expect.objectContaining({ id: "speech_provider_conformance", status: "missing", required: true }),
          expect.objectContaining({ id: "agent_orchestration_receipt", status: "missing", required: true }),
          expect.objectContaining({ id: "delegated_work_dispatch_run_eval", status: "missing", required: true }),
          expect.objectContaining({ id: "delegated_worker_supervisor_pool_eval", status: "missing", required: true }),
          expect.objectContaining({ id: "worker_recovery_execution", status: "missing", required: true })
        ]),
        blockers: expect.arrayContaining([
          "code_worker_patch_integration: Code-worker patch integration is present but not release-ready: no ready rest-cycle consolidation closes the captured patch; no consolidated code-worker patch release gate covers the captured patch.",
          "code_worker_repl_session: Missing saved code-worker REPL session evidence.",
          "benchmark_readiness: Missing benchmark readiness dashboard.",
          "benchmark_top5_priority_plan: Missing Terminal-Bench top-5 priority plan.",
          "benchmark_top5_priority_run_next_receipt: Missing Terminal-Bench top-5 priority run-next receipt.",
          "benchmark_score_ladder_run_chain_receipt: Missing Terminal-Bench score-ladder run-chain receipt.",
          "benchmark_score_ladder_cycle_run_receipt: Missing Terminal-Bench score-ladder cycle-run receipt.",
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
        ])
      });
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-no-ui-prototype-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-benchmark-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-benchmark-leaderboard-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-realtime-speech");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-speech-provider-conformance-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-agent-orchestration-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-dispatch-run-eval-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-worker-pool-eval-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-worker-recovery-execution-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-code-worker-patch-lifecycle-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-top5-priority-plan");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-top5-priority-run-next-receipt");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-score-loop-repair-chain-receipt");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-score-loop-repair-cycle-run-receipt");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-score-loop-repair-cycle-compare-receipt");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-score-loop-cycle-run-receipt");
      expect(response.readiness.next.prototypeReleaseGateCommand).toContain("--require-no-ui-prototype-ready");
      expect(response.readiness.next.prototypeReleaseGateCommand).not.toContain("--require-prototype-ready");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--require-no-ui-prototype-ready");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--require-benchmark-ready");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--require-benchmark-leaderboard-ready");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--benchmark-top5-priority-plan");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--benchmark-top5-priority-run-next-receipt");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--benchmark-score-ladder-run-chain-receipt");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--benchmark-score-ladder-cycle-run-receipt");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--benchmark-score-loop-run-next-receipt");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--benchmark-score-loop-run-chain-receipt");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--benchmark-score-loop-repair-chain-receipt");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--benchmark-score-loop-repair-cycle-run-receipt");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--benchmark-score-loop-repair-cycle-compare-receipt");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--benchmark-score-loop-cycle-run-receipt");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--require-speech-provider-conformance-ready");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--require-patch-integration");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--require-patch-lifecycle");
      expect(response.readiness.next.speechProviderConformanceCommand).toContain("omega speech-provider check");
      expect(response.readiness.next.benchmarkOfficialPlanCommand).toContain("omega bench official-plan");
      expect(response.readiness.next.benchmarkOfficialPlanCommand).toContain("--omega-agent");
      expect(response.readiness.next.benchmarkOfficialPlanCommand).toContain("--model futureagi/omega-terminal");
      expect(response.readiness.next.benchmarkOfficialPlanCommand).toContain("--omega-api-key-env OMEGA_MODEL_API_KEY");
      expect(response.readiness.next.benchmarkOfficialPlanCommand).not.toContain("<model>");
      expect(response.readiness.next.benchmarkOfficialPlanCommand).toContain("--preset leaderboard-top5");
      expect(response.readiness.next.benchmarkOfficialPreflightCommand).toContain("omega bench schedule-preflight");
      expect(response.readiness.next.benchmarkOfficialPreflightCommand).toContain("--omega-agent");
      expect(response.readiness.next.benchmarkOfficialPreflightCommand).toContain("--allow-not-due");
      expect(response.readiness.next.benchmarkOfficialRunPreviewCommand).toContain("omega bench official-run");
      expect(response.readiness.next.benchmarkOfficialRunPreviewCommand).toContain("--manifest");
      expect(response.readiness.next.benchmarkOfficialRunPreviewCommand).toContain("--dry-run");
      expect(response.readiness.next.benchmarkOfficialRunPreviewCommand).not.toContain("--receipt-out");
      expect(response.readiness.next.benchmarkOfficialRunCommand).toContain("omega bench official-run");
      expect(response.readiness.next.benchmarkOfficialRunCommand).toContain("--manifest");
      expect(response.readiness.next.benchmarkOfficialRunCommand).toContain("--receipt-out");
      expect(response.readiness.next.benchmarkOfficialImportCommand).toContain("omega bench official-import");
      expect(response.readiness.next.benchmarkOfficialImportCommand).toContain("--feedback-out");
      expect(response.readiness.next.benchmarkAttemptFeedbackCommand).toContain("omega bench attempt-feedback");
      expect(response.readiness.next.benchmarkAttemptFeedbackCommand).toContain("--official-feedback");
      expect(response.readiness.next.benchmarkScoreLoopCommand).toContain("omega bench score-loop");
      expect(response.readiness.next.benchmarkScoreLoopCommand).toContain("--official-evidence");
      expect(response.readiness.next.benchmarkScoreLoopCommand).toContain("--attempt-feedback");
      expect(response.readiness.next.benchmarkTop5PriorityPlanCommand).toContain("omega bench top5-priority-plan");
      expect(response.readiness.next.benchmarkTop5PriorityPlanCommand).toContain("bench-dashboard.score-loop.json");
      expect(response.readiness.next.benchmarkTop5PriorityPlanCommand).toContain("bench-dashboard.top5-priority-plan.json");
      expect(response.readiness.next.benchmarkTop5PriorityRunNextCommand).toContain("omega bench top5-priority-run-next");
      expect(response.readiness.next.benchmarkTop5PriorityRunNextCommand).toContain("bench-dashboard.top5-priority-plan.json");
      expect(response.readiness.next.benchmarkTop5PriorityRunNextCommand).toContain("bench-dashboard.top5-priority-run-next.receipt.json");
      expect(response.readiness.next.benchmarkTop5PriorityRunNextCommand).toContain("--execute");
      expect(response.readiness.next.benchmarkScoreLadderPlanCommand).toContain("omega bench score-ladder-plan");
      expect(response.readiness.next.benchmarkScoreLadderPlanCommand).toContain("bench-dashboard.score-loop.json");
      expect(response.readiness.next.benchmarkScoreLadderPlanCommand).toContain("bench-dashboard.score-ladder.json");
      expect(response.readiness.next.benchmarkScoreLadderRunChainCommand).toContain("omega bench score-ladder-run-chain");
      expect(response.readiness.next.benchmarkScoreLadderRunChainCommand).toContain("bench-dashboard.score-ladder.json");
      expect(response.readiness.next.benchmarkScoreLadderRunChainCommand).toContain("bench-dashboard.score-ladder-run-chain.receipt.json");
      expect(response.readiness.next.benchmarkScoreLadderCycleRunCommand).toContain("omega bench score-ladder-cycle-run");
      expect(response.readiness.next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.score-ladder.json");
      expect(response.readiness.next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.score-ladder-run-chain.receipt.json");
      expect(response.readiness.next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.next-score-ladder.json");
      expect(response.readiness.next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.score-ladder-cycle-run.receipt.json");
      expect(response.readiness.next.benchmarkScoreLoopNextCommand).toContain("omega bench score-loop-next");
      expect(response.readiness.next.benchmarkScoreLoopNextCommand).toContain("--check");
      expect(response.readiness.next.benchmarkScoreLoopRunNextCommand).toContain("omega bench score-loop-run-next");
      expect(response.readiness.next.benchmarkScoreLoopRunNextCommand).toContain("--out");
      expect(response.readiness.next.benchmarkScoreLoopRunNextCommand).toContain("bench-dashboard.score-loop-run-next.receipt.json");
      expect(response.readiness.next.benchmarkScoreLoopRunChainCommand).toContain("omega bench score-loop-run-chain");
      expect(response.readiness.next.benchmarkScoreLoopRunChainCommand).toContain("--out");
      expect(response.readiness.next.benchmarkScoreLoopRunChainCommand).toContain("bench-dashboard.score-loop-run-chain.receipt.json");
      expect(response.readiness.next.benchmarkScoreLoopCycleCommand).toContain("omega bench score-loop-cycle");
      expect(response.readiness.next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.score-loop.json");
      expect(response.readiness.next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.score-loop-run-chain.receipt.json");
      expect(response.readiness.next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.feedback-score-loop.json");
      expect(response.readiness.next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.score-loop-cycle.json");
      expect(response.readiness.next.benchmarkScoreLoopCycleRunCommand).toContain("omega bench score-loop-cycle-run");
      expect(response.readiness.next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop.json");
      expect(response.readiness.next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop-run-chain.receipt.json");
      expect(response.readiness.next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.feedback-score-loop.json");
      expect(response.readiness.next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop-cycle.json");
      expect(response.readiness.next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop-cycle-run.receipt.json");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-score-ladder-run-chain-receipt");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-score-ladder-cycle-run-receipt");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-score-loop-run-next-receipt");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-score-loop-run-chain-receipt");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-score-loop-repair-chain-receipt");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-score-loop-repair-cycle-run-receipt");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--benchmark-score-loop-repair-cycle-compare-receipt");
      expect(response.readiness.next.benchmarkScoreLoopDispatchCommand).toContain("omega bench score-loop-dispatch");
      expect(response.readiness.next.benchmarkRepairQueueDispatchCommand).toContain("omega delegated-work dispatch-plan");
      expect(response.readiness.next.benchmarkRepairQueueWorkerPoolCommand).toContain("omega delegated-work worker-pool");
      expect(response.readiness.next.benchmarkRepairQueueWorkerPoolCommand).toContain("--parallel");
      expect(response.readiness.next.benchmarkRepairQueueWorkerPoolCommand).toContain("--retry-failed");
      expect(response.readiness.next.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("omega delegated-work worker-pool-optimize");
      expect(response.readiness.next.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("--eval-record-id bench-dashboard-score-loop-worker-pool-record-eval");
      expect(response.readiness.next.benchmarkRepairQueueTeamOptimizationMemoryCommand).toContain("omega delegated-work team-optimization-memory bench-dashboard-score-loop-worker-pool-team-optimization-record");
      expect(response.readiness.next.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("bench-dashboard.score-loop-dispatch.with-team-memory.json");
      expect(response.readiness.next.benchmarkRepairQueueDispatchWithTeamMemoryCommand).toContain("bench-dashboard.score-loop-dispatch.with-team-memory.json");
      expect(response.readiness.next.benchmarkRepairQueueWorkerPoolEvalCommand).toContain("omega delegated-work worker-pool-eval bench-dashboard-score-loop-worker-pool-record");
      expect(response.readiness.next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--team-optimization-memory latest");
      expect(response.readiness.next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--record-id bench-dashboard-score-loop-worker-pool-record-with-team-memory");
      expect(response.readiness.next.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand).toContain("--eval-record-id bench-dashboard-score-loop-worker-pool-record-eval-with-team-memory");
      expect(response.readiness.next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("omega delegated-work worker-pool-eval-compare");
      expect(response.readiness.next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("--require-improvement");
      expect(response.readiness.next.benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand).toContain("--tag learned-worker-pool");
      expect(response.readiness.next.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain("bench-dashboard-score-loop-worker-pool-team-optimization-record-with-team-memory");
      expect(response.readiness.next.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain("--promotion-compare");
      expect(response.readiness.next.workerSupervisorPoolEvalCommand).toContain("omega delegated-work worker-pool-eval bench-dashboard-score-loop-worker-pool-record");
      expect(response.readiness.next.workerSupervisorPoolEvalCommand).toContain("--eval-record-id bench-dashboard-score-loop-worker-pool-record-eval");
      expect(response.readiness.next.workerSupervisorPoolEvalCommand).toContain(`--store ${path.join(omegaDir, "delegated-work.json")}`);
      expect(response.readiness.next.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain("omega bench official-plan");
      expect(response.readiness.next.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain("--omega-attempt-feedback");
      expect(response.readiness.next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("omega bench schedule-preflight");
      expect(response.readiness.next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("--omega-agent");
      expect(response.readiness.next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("--allow-not-due");
      expect(response.readiness.next.benchmarkOfficialRunWithAttemptFeedbackPreviewCommand).toContain("omega bench official-run");
      expect(response.readiness.next.benchmarkOfficialRunWithAttemptFeedbackPreviewCommand).toContain("--dry-run");
      expect(response.readiness.next.benchmarkOfficialRunWithAttemptFeedbackCommand).toContain("--receipt-out");
      expect(response.readiness.next.benchmarkOfficialImportWithAttemptFeedbackCommand).toContain("omega bench official-import");
      expect(response.readiness.next.benchmarkOfficialGateWithAttemptFeedbackCommand).toContain("omega bench official-gate");
      expect(response.readiness.next.benchmarkOfficialGateWithAttemptFeedbackCommand).toContain("--require-bridge-executed-command");
      expect(response.readiness.next.benchmarkDashboardWithAttemptFeedbackCommand).toContain("omega bench dashboard");
      expect(response.readiness.next.benchmarkOfficialGateCommand).toContain("omega bench official-gate");
      expect(response.readiness.next.benchmarkOfficialGateCommand).toContain("--preset leaderboard-top5");
      expect(response.readiness.next.benchmarkOfficialGateCommand).toContain("--require-bridge-verification");
      expect(response.readiness.next.benchmarkOfficialGateCommand).toContain("--require-bridge-executed-command");
      expect(response.readiness.next.benchmarkDashboardCommand).toContain("omega bench dashboard");
      expect(response.readiness.next.benchmarkDashboardCommand).toContain("--official-evidence");
      expect(response.readiness.next.benchmarkDashboardCommand).toContain("--gate-result");
      expect(response.readiness.next.benchmarkDashboardCommand).toContain(`--out ${path.join(omegaDir, "bench-dashboard.json")}`);
      expect(response.readiness.next.patchIntegrationWorkerCommand).toContain("--delegated-session-id omega-code-worker-continuity");
      expect(response.readiness.next.patchPolicyEvalCommand).toContain("omega delegated-work patch-policy-eval cli-patch-record");
      expect(response.readiness.next.patchPolicyEvalCommand).toContain("--record-id cli-patch-policy-record");
      expect(response.readiness.next.codeReviewCommand).toContain("--review-record-id cli-review-record");
      expect(response.readiness.next.mergeReconciliationCommand).toContain("--merge-record-id cli-merge-record");
      expect(response.readiness.next.restCycleConsolidationCommand).toContain("omega delegated-work rest cli-merge-record");
      expect(response.readiness.next.restCycleConsolidationCommand).toContain("--rest-record-id code-worker-rest-consolidation");
      expect(response.readiness.next.patchReleaseGateCommand).toContain("omega delegated-work patch-release-gate cli-patch-record");
      expect(response.readiness.next.patchReleaseGateCommand).toContain("--review-record-id cli-review-record");
      expect(response.readiness.next.patchReleaseGateCommand).toContain("--merge-record-id cli-merge-record");
      expect(response.readiness.next.patchReleaseGateCommand).toContain("--record-id code-worker-patch-release-gate");
      expect(response.readiness.next.artifactProducerPlan).toMatchObject({
        protocol: "omega-no-ui-artifact-producer-plan/v0",
        status: "blocked",
        ready: false,
        requiredCount: 35,
        optionalCount: 23,
        requiredOpenCount: 31,
        requiredAttentionCount: 0,
        requiredSatisfiedCount: 4,
        requiredCommandKeys: [
          "replSessionCommand",
          "patchIntegrationWorkerCommand",
          "patchPolicyEvalCommand",
          "codeReviewCommand",
          "mergeReconciliationCommand",
          "restCycleConsolidationCommand",
          "patchReleaseGateCommand",
          "benchmarkOfficialPlanCommand",
          "benchmarkOfficialPreflightCommand",
          "benchmarkOfficialRunPreviewCommand",
          "benchmarkOfficialRunCommand",
          "benchmarkOfficialImportCommand",
          "benchmarkAttemptFeedbackCommand",
          "benchmarkScoreLoopCommand",
          "benchmarkTop5PriorityPlanCommand",
          "benchmarkTop5PriorityRunNextCommand",
          "benchmarkScoreLadderPlanCommand",
          "benchmarkScoreLadderRunChainCommand",
          "benchmarkScoreLadderCycleRunCommand",
          "benchmarkScoreLoopNextCommand",
          "benchmarkScoreLoopRunNextCommand",
          "benchmarkScoreLoopRunChainCommand",
          "benchmarkScoreLoopCycleCommand",
          "benchmarkScoreLoopCycleRunCommand",
          "benchmarkRepairQueueRunChainCommand",
          "benchmarkRepairQueueRunCycleCommand",
          "benchmarkRepairQueueRunCompareCommand",
          "benchmarkOfficialGateCommand",
          "benchmarkDashboardCommand",
          "speechProviderConformanceCommand",
          "agentOrchestrationReceiptCommand",
          "dispatchRunEvalCommand",
          "workerSupervisorPoolEvalCommand",
          "workerRecoveryPlanCommand",
          "workerRecoveryExecutionCommand"
        ],
        requiredOpenCommandKeys: [
          "replSessionCommand",
          "restCycleConsolidationCommand",
          "patchReleaseGateCommand",
          "benchmarkOfficialPlanCommand",
          "benchmarkOfficialPreflightCommand",
          "benchmarkOfficialRunPreviewCommand",
          "benchmarkOfficialRunCommand",
          "benchmarkOfficialImportCommand",
          "benchmarkAttemptFeedbackCommand",
          "benchmarkScoreLoopCommand",
          "benchmarkTop5PriorityPlanCommand",
          "benchmarkTop5PriorityRunNextCommand",
          "benchmarkScoreLadderPlanCommand",
          "benchmarkScoreLadderRunChainCommand",
          "benchmarkScoreLadderCycleRunCommand",
          "benchmarkScoreLoopNextCommand",
          "benchmarkScoreLoopRunNextCommand",
          "benchmarkScoreLoopRunChainCommand",
          "benchmarkScoreLoopCycleCommand",
          "benchmarkScoreLoopCycleRunCommand",
          "benchmarkRepairQueueRunChainCommand",
          "benchmarkRepairQueueRunCycleCommand",
          "benchmarkRepairQueueRunCompareCommand",
          "benchmarkOfficialGateCommand",
          "benchmarkDashboardCommand",
          "speechProviderConformanceCommand",
          "agentOrchestrationReceiptCommand",
          "dispatchRunEvalCommand",
          "workerSupervisorPoolEvalCommand",
          "workerRecoveryPlanCommand",
          "workerRecoveryExecutionCommand"
        ],
        required: expect.arrayContaining([
          expect.objectContaining({
            gateId: "code_worker_repl_session",
            commandKey: "replSessionCommand",
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "code_worker_patch_integration",
            commandKey: "patchIntegrationWorkerCommand",
            gateStatus: "failed",
            blocked: false,
            satisfied: true,
            action: "satisfied"
          }),
          expect.objectContaining({
            gateId: "code_worker_patch_integration",
            commandKey: "patchPolicyEvalCommand",
            gateStatus: "failed",
            blocked: false,
            satisfied: true,
            action: "satisfied"
          }),
          expect.objectContaining({
            gateId: "code_worker_patch_integration",
            commandKey: "codeReviewCommand",
            gateStatus: "failed",
            blocked: false,
            satisfied: true,
            action: "satisfied"
          }),
          expect.objectContaining({
            gateId: "code_worker_patch_integration",
            commandKey: "mergeReconciliationCommand",
            gateStatus: "failed",
            blocked: false,
            satisfied: true,
            action: "satisfied"
          }),
          expect.objectContaining({
            gateId: "code_worker_patch_integration",
            commandKey: "restCycleConsolidationCommand",
            gateStatus: "failed",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "code_worker_patch_integration",
            commandKey: "patchReleaseGateCommand",
            gateStatus: "failed",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "speech_provider_conformance",
            commandKey: "speechProviderConformanceCommand",
            command: expect.stringContaining("omega speech-provider check"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_readiness",
            commandKey: "benchmarkOfficialGateCommand",
            command: expect.stringContaining("--preset leaderboard-top5"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_top5_priority_plan",
            commandKey: "benchmarkTop5PriorityPlanCommand",
            command: expect.stringContaining("omega bench top5-priority-plan"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_top5_priority_run_next_receipt",
            commandKey: "benchmarkTop5PriorityRunNextCommand",
            command: expect.stringContaining("omega bench top5-priority-run-next"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_ladder_run_chain_receipt",
            commandKey: "benchmarkScoreLadderRunChainCommand",
            command: expect.stringContaining("omega bench score-ladder-run-chain"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_ladder_cycle_run_receipt",
            commandKey: "benchmarkScoreLadderCycleRunCommand",
            command: expect.stringContaining("omega bench score-ladder-cycle-run"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_loop_run_chain_receipt",
            commandKey: "benchmarkScoreLoopRunChainCommand",
            command: expect.stringContaining("omega bench score-loop-run-chain"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_loop_repair_chain_receipt",
            commandKey: "benchmarkRepairQueueRunChainCommand",
            command: expect.stringContaining("omega bench score-loop-repair-chain"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_loop_repair_cycle_run_receipt",
            commandKey: "benchmarkRepairQueueRunCycleCommand",
            command: expect.stringContaining("omega bench score-loop-repair-cycle-run"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_loop_repair_cycle_compare_receipt",
            commandKey: "benchmarkRepairQueueRunCompareCommand",
            command: expect.stringContaining("omega bench score-loop-repair-cycle-compare"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_readiness",
            commandKey: "benchmarkScoreLoopCycleCommand",
            command: expect.stringContaining("omega bench score-loop-cycle"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "benchmark_score_loop_cycle_run_receipt",
            commandKey: "benchmarkScoreLoopCycleRunCommand",
            command: expect.stringContaining("omega bench score-loop-cycle-run"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          }),
          expect.objectContaining({
            gateId: "worker_recovery_execution",
            commandKey: "workerRecoveryExecutionCommand",
            command: expect.stringContaining("omega workers apply-recovery"),
            gateStatus: "missing",
            blocked: true,
            action: "run_required_command"
          })
        ]),
        optional: expect.arrayContaining([
          expect.objectContaining({
            commandKey: "benchmarkScoreLoopDispatchCommand",
            branch: {
              type: "score-loop-decision",
              action: "repair",
              selectedBy: "omega bench score-loop-next"
            }
          }),
          expect.objectContaining({
            commandKey: "benchmarkOfficialPlanWithAttemptFeedbackCommand",
            branch: {
              type: "score-loop-decision",
              action: "rerun-feedback",
              selectedBy: "omega bench score-loop-next"
            }
          })
        ])
      });
      expect(response.readiness.next.artifactProducerPlan.optional).toEqual(expect.arrayContaining([
        expect.objectContaining({
          commandKey: "benchmarkSubmissionPackageCommand",
          branch: {
            type: "score-loop-decision",
            action: "submission-dry-run",
            selectedBy: "omega bench score-loop-next"
          }
        }),
        expect.objectContaining({
          commandKey: "benchmarkSubmissionTransportCommand",
          branch: {
            type: "score-loop-decision",
            action: "submission-dry-run",
            selectedBy: "omega bench score-loop-next"
          }
        }),
        expect.objectContaining({
          commandKey: "benchmarkSubmissionRemoteCommand",
          branch: {
            type: "score-loop-decision",
            action: "submission-dry-run",
            selectedBy: "omega bench score-loop-next"
          }
        })
      ]));
      const artifactPlanRequiredKeys = response.readiness.next.artifactProducerPlan.requiredCommandKeys as string[];
      expect(artifactPlanRequiredKeys.indexOf("benchmarkTop5PriorityPlanCommand")).toBeGreaterThan(artifactPlanRequiredKeys.indexOf("benchmarkScoreLoopCommand"));
      expect(artifactPlanRequiredKeys.indexOf("benchmarkTop5PriorityRunNextCommand")).toBeGreaterThan(artifactPlanRequiredKeys.indexOf("benchmarkTop5PriorityPlanCommand"));
      expect(artifactPlanRequiredKeys.indexOf("benchmarkScoreLadderPlanCommand")).toBeGreaterThan(artifactPlanRequiredKeys.indexOf("benchmarkTop5PriorityRunNextCommand"));
      expect(artifactPlanRequiredKeys.indexOf("benchmarkRepairQueueRunCycleCommand")).toBeGreaterThan(artifactPlanRequiredKeys.indexOf("benchmarkRepairQueueRunChainCommand"));
      expect(artifactPlanRequiredKeys.indexOf("benchmarkRepairQueueRunCompareCommand")).toBeGreaterThan(artifactPlanRequiredKeys.indexOf("benchmarkRepairQueueRunCycleCommand"));

      const planJsonStdout: string[] = [];
      const planJsonExitCode = await prototypeCommand([
        "artifact-plan",
        "--readiness",
        readinessOutPath,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { planJsonStdout.push(chunk); } }
      });
      expect(planJsonExitCode).toBe(1);
      const planResponse = JSON.parse(planJsonStdout.join("")) as any;
      expect(planResponse).toMatchObject({
        protocol: "omega-prototype-artifact-plan-summary/v0",
        planProtocol: "omega-no-ui-artifact-producer-plan/v0",
        status: "blocked",
        ready: false,
        readinessValid: true,
        integrityBlockerCount: 0,
        integrityBlockers: [],
        readinessBlockerCount: 19,
        consistencyBlockerCount: 19,
        readinessPath: readinessOutPath,
        requiredOpenCount: 31,
        requiredAttentionCount: 0,
        requiredSatisfiedCount: 4,
        placeholderCommandCount: 2,
        requiredExecutableOpenCommandCount: 29,
        requiredPlaceholderOpenCommandCount: 2,
        readinessRegenerationCommand: expect.stringContaining("omega prototype readiness"),
        artifactPlanRecheckCommand: `omega prototype artifact-plan --readiness ${readinessOutPath} --check --json`,
        postStepCommands: [
          expect.stringContaining("omega prototype readiness"),
          `omega prototype artifact-plan --readiness ${readinessOutPath} --check --json`
        ],
        handoffAction: "run_next_executable_command",
        safeToExecuteProducerCommands: true,
        safeToExecuteNextCommand: true,
        nextExecutableCommand: expect.objectContaining({
          commandKey: "replSessionCommand",
          command: expect.stringContaining("omega code-worker repl")
        }),
        nextPlaceholderCommand: expect.objectContaining({
          commandKey: "agentOrchestrationReceiptCommand",
          placeholders: ["sessionId"]
        }),
        requiredOpenCommands: expect.arrayContaining([
          expect.objectContaining({
            commandKey: "replSessionCommand",
            gateId: "code_worker_repl_session",
            action: "run_required_command",
            command: expect.stringContaining("omega code-worker repl")
          }),
          expect.objectContaining({
            commandKey: "dispatchRunEvalCommand",
            placeholders: ["dispatchRunRecordId"],
            command: expect.stringContaining("omega delegated-work dispatch-run-eval <dispatchRunRecordId>")
          }),
          expect.objectContaining({
            commandKey: "workerRecoveryExecutionCommand",
            gateId: "worker_recovery_execution",
            action: "run_required_command"
          })
        ]),
        requiredSatisfiedCommands: expect.arrayContaining([
          expect.objectContaining({
            commandKey: "patchIntegrationWorkerCommand",
            gateStatus: "failed",
            satisfied: true
          }),
          expect.objectContaining({
            commandKey: "mergeReconciliationCommand",
            gateStatus: "failed",
            satisfied: true
          })
        ])
      });

      const planSummaryOutPath = path.join(omegaDir, "strict-no-ui-artifact-plan-summary.json");
      const planCommandsOutPath = path.join(omegaDir, "strict-no-ui-artifact-plan.commands.sh");
      const planNextCommandOutPath = path.join(omegaDir, "strict-no-ui-next-command.sh");
      const planOutStdout: string[] = [];
      const planOutExitCode = await prototypeCommand([
        "artifact-plan",
        "--readiness",
        readinessOutPath,
        "--out",
        planSummaryOutPath,
        "--commands-out",
        planCommandsOutPath,
        "--next-command-out",
        planNextCommandOutPath,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { planOutStdout.push(chunk); } }
      });
      expect(planOutExitCode).toBe(1);
      const planOutResponse = JSON.parse(planOutStdout.join("")) as any;
      expect(planOutResponse).toMatchObject({
        protocol: "omega-prototype-artifact-plan-summary/v0",
        readinessPath: readinessOutPath,
        summaryOut: planSummaryOutPath,
        commandsOut: planCommandsOutPath,
        nextCommandOut: planNextCommandOutPath,
        readinessValid: true,
        requiredOpenCount: 31,
        placeholderCommandCount: 2,
        readinessRegenerationCommand: expect.stringContaining("omega prototype readiness"),
        artifactPlanRecheckCommand: `omega prototype artifact-plan --readiness ${readinessOutPath} --check --json`,
        handoffAction: "run_next_executable_command",
        safeToExecuteProducerCommands: true,
        safeToExecuteNextCommand: true,
        nextExecutableCommand: expect.objectContaining({
          commandKey: "replSessionCommand"
        })
      });
      expect(JSON.parse(await readFile(planSummaryOutPath, "utf8"))).toMatchObject({
        protocol: "omega-prototype-artifact-plan-summary/v0",
        readinessPath: readinessOutPath,
        summaryOut: planSummaryOutPath,
        commandsOut: planCommandsOutPath,
        nextCommandOut: planNextCommandOutPath,
        requiredExecutableOpenCommandCount: 29,
        requiredPlaceholderOpenCommandCount: 2,
        postStepCommands: [
          expect.stringContaining("omega prototype readiness"),
          `omega prototype artifact-plan --readiness ${readinessOutPath} --check --json`
        ],
        requiredOpenCommands: expect.arrayContaining([
          expect.objectContaining({
            commandKey: "replSessionCommand",
            command: expect.stringContaining("omega code-worker repl")
          }),
          expect.objectContaining({
            commandKey: "dispatchRunEvalCommand",
            placeholders: ["dispatchRunRecordId"]
          })
        ])
      });
      const planCommands = await readFile(planCommandsOutPath, "utf8");
      expect(planCommands).toContain("#!/usr/bin/env bash");
      expect(planCommands).toContain("# Generated by omega prototype artifact-plan.");
      expect(planCommands).toContain("# Readiness: " + readinessOutPath);
      expect(planCommands).toContain("omega code-worker repl");
      expect(planCommands).toContain("omega speech-provider check");
      expect(planCommands).toContain("omega bench official-plan");
      expect(planCommands).toContain("# BLOCKED: replace placeholders: dispatchRunRecordId");
      expect(planCommands).toContain("#   omega delegated-work dispatch-run-eval <dispatchRunRecordId>");
      expect(planCommands).toContain("# After a producer command completes, refresh evidence and choose the next step:");
      expect(planCommands).toContain(`#   omega prototype artifact-plan --readiness ${readinessOutPath} --check --json`);
      const planNextCommand = await readFile(planNextCommandOutPath, "utf8");
      expect(planNextCommand).toContain("# Generated by omega prototype artifact-plan --next-command-out.");
      expect(planNextCommand).toContain("# Handoff action: run_next_executable_command");
      expect(planNextCommand).toContain("[replSessionCommand] code_worker_repl_session (missing)");
      expect(planNextCommand).toContain("omega code-worker repl");
      expect(planNextCommand).toContain("# After this command completes, refresh evidence and choose the next step:");
      expect(planNextCommand).toContain(`#   omega prototype artifact-plan --readiness ${readinessOutPath} --check --json`);
      expect(planNextCommand).not.toContain("omega speech-provider check");
      expect(planNextCommand).not.toContain("<dispatchRunRecordId>");

      const planTextStdout: string[] = [];
      const planTextExitCode = await prototypeCommand([
        "artifact-plan",
        "--readiness",
        readinessOutPath
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { planTextStdout.push(chunk); } }
      });
      expect(planTextExitCode).toBe(0);
      const planText = planTextStdout.join("");
      expect(planText).toContain("No-UI artifact plan: blocked");
      expect(planText).toContain("Readiness packet: valid");
      expect(planText).toContain("Handoff action: run_next_executable_command");
      expect(planText).toContain("Safe to execute producer commands: yes");
      expect(planText).toContain("Safe to execute next command: yes");
      expect(planText).toContain("Next executable command: replSessionCommand");
      expect(planText).toContain(`Recheck command: omega prototype artifact-plan --readiness ${readinessOutPath} --check --json`);
      expect(planText).toContain("Required open commands: 31");
      expect(planText).toContain("Required satisfied commands: 4/35");
      expect(planText).toContain("[replSessionCommand] code_worker_repl_session (missing)");
      expect(planText).toContain("[patchReleaseGateCommand] code_worker_patch_integration (failed)");
      expect(planText).toContain("[benchmarkRepairQueueRunCompareCommand] benchmark_score_loop_repair_cycle_compare_receipt (missing)");
      expect(planText).toContain("omega code-worker repl");
      expect(planText).toContain("placeholders: dispatchRunRecordId");

      const forgedReadinessPath = path.join(omegaDir, "strict-no-ui-prototype-readiness-forged.json");
      const forgedReadiness = JSON.parse(await readFile(readinessOutPath, "utf8")) as any;
      forgedReadiness.next.artifactProducerPlan.status = "ready";
      forgedReadiness.next.artifactProducerPlan.ready = true;
      forgedReadiness.next.artifactProducerPlan.requiredOpenCount = 0;
      forgedReadiness.next.artifactProducerPlan.requiredOpenCommandKeys = [];
      forgedReadiness.fingerprint = omegaNoUiPrototypeReadinessExpectedFingerprint(forgedReadiness);
      await writeFile(forgedReadinessPath, `${JSON.stringify(forgedReadiness, null, 2)}\n`, "utf8");

      const forgedCommandsOutPath = path.join(omegaDir, "strict-no-ui-forged-artifact-plan.commands.sh");
      const forgedNextCommandOutPath = path.join(omegaDir, "strict-no-ui-forged-next-command.sh");
      const forgedPlanStdout: string[] = [];
      const forgedPlanExitCode = await prototypeCommand([
        "artifact-plan",
        "--readiness",
        forgedReadinessPath,
        "--commands-out",
        forgedCommandsOutPath,
        "--next-command-out",
        forgedNextCommandOutPath,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { forgedPlanStdout.push(chunk); } }
      });
      expect(forgedPlanExitCode).toBe(1);
      expect(JSON.parse(forgedPlanStdout.join(""))).toMatchObject({
        protocol: "omega-prototype-artifact-plan-summary/v0",
        // Top-level readiness is derived from the blocker set, never lifted
        // from the forged plan's own claim (OMEGA-QA-053).
        status: "blocked",
        ready: false,
        // The forged plan's own verdict stays visible, clearly plan-scoped.
        planStatus: "ready",
        planReady: true,
        readinessValid: false,
        handoffAction: "inspect_integrity_blockers",
        safeToExecuteProducerCommands: false,
        safeToExecuteNextCommand: false,
        integrityBlockers: expect.arrayContaining([
          "artifact_producer_plan: next.artifactProducerPlan does not match declared readiness gate state."
        ]),
        consistencyBlockers: expect.arrayContaining([
          "artifact_producer_plan: next.artifactProducerPlan does not match declared readiness gate state."
        ])
      });
      const forgedCommands = await readFile(forgedCommandsOutPath, "utf8");
      expect(forgedCommands).toContain("# Refusing to execute artifact producer commands because the readiness packet failed integrity checks.");
      expect(forgedCommands).toContain("artifact_producer_plan: next.artifactProducerPlan does not match declared readiness gate state.");
      expect(forgedCommands).toContain("exit 3");
      expect(forgedCommands).not.toContain("omega code-worker repl");
      const forgedNextCommand = await readFile(forgedNextCommandOutPath, "utf8");
      expect(forgedNextCommand).toContain("# Refusing to execute artifact producer commands because the readiness packet failed integrity checks.");
      expect(forgedNextCommand).toContain("exit 3");
      expect(forgedNextCommand).not.toContain("omega code-worker repl");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails --check when leaderboard benchmark readiness is required but dashboard is public-subset", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prototype-readiness-public-subset-benchmark-"));
    const omegaDir = path.join(tmp, ".omega");
    const proofPath = path.join(omegaDir, "code-worker-proof.json");
    const releaseEvidencePath = path.join(omegaDir, "code-worker-proof-release-evidence.json");
    const dashboardPath = path.join(omegaDir, "bench-dashboard.json");
    const top5PriorityPlanPath = path.join(omegaDir, "bench-dashboard.top5-priority-plan.json");
    try {
      await mkdir(omegaDir, { recursive: true });
      const proof = createOmegaCodeWorkerPrototypeProof({
        proofId: "cli-public-subset-benchmark-proof",
        generatedAt: "2026-06-04T12:00:00.000Z",
        status: "passed",
        readinessStatus: "ready",
        baseDir: tmp,
        storePath: path.join(omegaDir, "delegated-work.json"),
        mailboxStorePath: path.join(omegaDir, "agent-mailboxes.json"),
        sessionId: "omega-code-worker-continuity",
        gates: {
          hasInteractiveSession: true,
          hasEval: true,
          evalPassed: true,
          noPendingMailboxDeliveries: true,
          noUnresolvedWorkerAsks: true
        }
      });
      const proofRecord = createOmegaDelegatedWorkArtifactRecord({
        id: "cli-public-subset-benchmark-proof-record",
        artifact: proof,
        source: "test:prototype-readiness"
      });
      await writeFile(proofPath, `${JSON.stringify(omegaCodeWorkerPrototypeProofToJson(proof), null, 2)}\n`, "utf8");
      await writeFile(releaseEvidencePath, `${JSON.stringify({
        releaseEvidence: agentReleaseDelegatedWorkArtifactRecordToEvidence(proofRecord)
      }, null, 2)}\n`, "utf8");
      await writeFile(dashboardPath, `${JSON.stringify(publicSubsetBenchmarkDashboard(readyBenchmarkDashboard("cli-public-subset-dashboard")), null, 2)}\n`, "utf8");
      await writeFile(top5PriorityPlanPath, `${JSON.stringify(readyBenchmarkTop5PriorityPlan("cli-public-subset-dashboard"), null, 2)}\n`, "utf8");

      const stdout: string[] = [];
      const exitCode = await prototypeCommand([
        "readiness",
        "--sandbox-root",
        tmp,
        "--code-worker-proof",
        proofPath,
        "--proof-release-evidence",
        releaseEvidencePath,
        "--bench-dashboard",
        dashboardPath,
        "--benchmark-top5-priority-plan",
        top5PriorityPlanPath,
        "--require-benchmark-leaderboard-ready",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { stdout.push(chunk); } }
      });

      expect(exitCode).toBe(1);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response.readiness).toMatchObject({
        status: "blocked",
        ready: false,
        metadata: expect.objectContaining({
          requireBenchmarkReady: true,
          requireBenchmarkLeaderboardReady: true
        }),
        gates: expect.arrayContaining([
          expect.objectContaining({
            id: "benchmark_readiness",
            status: "failed",
            required: true,
            metadata: expect.objectContaining({
              requireLeaderboardTarget: true,
              scoringTargetPresetId: "public-subset",
              scoringTargetScope: "public-subset",
              scoringLeaderboardTargetReady: false
            })
          })
        ]),
        blockers: expect.arrayContaining([
          expect.stringContaining("benchmark scoring target public-subset (public-subset) is not leaderboard-top5 or leaderboard-strict")
        ])
      });
      expect(response.summary).toMatchObject({
        benchmark: {
          scoring: {
            targetPresetId: "public-subset",
            targetScope: "public-subset",
            leaderboardTargetReady: false
          }
        }
      });
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--require-benchmark-ready");
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--require-benchmark-leaderboard-ready");
      expect(response.readiness.next.benchmarkOfficialPlanCommand).toContain("--preset leaderboard-top5");
      expect(response.readiness.next.benchmarkOfficialRunPreviewCommand).toContain("--dry-run");
      expect(response.readiness.next.benchmarkOfficialRunCommand).toContain("omega bench official-run");
      expect(response.readiness.next.benchmarkOfficialGateCommand).toContain("--preset leaderboard-top5");
      expect(response.readiness.next.benchmarkOfficialGateCommand).toContain("--require-bridge-executed-command");
      expect(response.readiness.next.benchmarkDashboardCommand).toContain("--official-evidence");
      expect(response.readiness.next.benchmarkDashboardCommand).toContain("--gate-result");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-benchmark-leaderboard-ready");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("includes redacted realtime speech bootstrap when required", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prototype-readiness-speech-"));
    const omegaDir = path.join(tmp, ".omega");
    const proofPath = path.join(omegaDir, "code-worker-proof.json");
    const releaseEvidencePath = path.join(omegaDir, "code-worker-proof-release-evidence.json");
    const envFile = path.join(tmp, ".env");
    const secret = "secret-speech-key";
    try {
      await mkdir(omegaDir, { recursive: true });
      const proof = createOmegaCodeWorkerPrototypeProof({
        proofId: "cli-prototype-speech-proof",
        generatedAt: "2026-06-04T12:00:00.000Z",
        status: "passed",
        readinessStatus: "ready",
        baseDir: tmp,
        storePath: path.join(omegaDir, "delegated-work.json"),
        mailboxStorePath: path.join(omegaDir, "agent-mailboxes.json"),
        sessionId: "omega-code-worker-continuity",
        gates: {
          hasInteractiveSession: true,
          hasEval: true,
          evalPassed: true,
          noPendingMailboxDeliveries: true,
          noUnresolvedWorkerAsks: true
        }
      });
      const proofRecord = createOmegaDelegatedWorkArtifactRecord({
        id: "cli-prototype-speech-proof-record",
        artifact: proof,
        source: "test:prototype-readiness"
      });
      await writeFile(proofPath, `${JSON.stringify(omegaCodeWorkerPrototypeProofToJson(proof), null, 2)}\n`, "utf8");
      await writeFile(releaseEvidencePath, `${JSON.stringify({
        releaseEvidence: agentReleaseDelegatedWorkArtifactRecordToEvidence(proofRecord)
      }, null, 2)}\n`, "utf8");
      await writeFile(envFile, `TEST_SPEECH_KEY=${secret}\n`, "utf8");

      const stdout: string[] = [];
      const exitCode = await prototypeCommand([
        "readiness",
        "--sandbox-root",
        tmp,
        "--env-file",
        envFile,
        "--require-realtime-speech",
        "--speech-provider",
        "audio-compatible",
        "--speech-provider-id",
        "prototype-speech",
        "--speech-base-url",
        "https://speech.example.test/v1",
        "--speech-api-key-env",
        "TEST_SPEECH_KEY",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { stdout.push(chunk); } }
      });

      const raw = stdout.join("");
      const response = JSON.parse(raw) as any;
      expect(exitCode).toBe(0);
      expect(response.readiness).toMatchObject({
        status: "ready",
        ready: true,
        serveSpeechProvider: {
          protocol: "omega-serve-speech-provider/v0",
          providerId: "prototype-speech",
          kind: "audio-compatible",
          credentialRef: "TEST_SPEECH_KEY",
          credentialAvailable: true,
          bufferedStreaming: true
        },
        gates: expect.arrayContaining([
          expect.objectContaining({ id: "realtime_speech_bootstrap", status: "passed", required: true })
        ])
      });
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-realtime-speech");
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--env-file ${envFile}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--speech-provider audio-compatible");
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--speech-api-key-env TEST_SPEECH_KEY");
      expect(raw).not.toContain(secret);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("requires speech provider conformance from a redacted report", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prototype-readiness-speech-conformance-"));
    const omegaDir = path.join(tmp, ".omega");
    const proofPath = path.join(omegaDir, "code-worker-proof.json");
    const releaseEvidencePath = path.join(omegaDir, "code-worker-proof-release-evidence.json");
    const conformancePath = path.join(omegaDir, "speech-provider-conformance.json");
    const envFile = path.join(tmp, ".env");
    const secret = "secret-speech-conformance-key";
    try {
      await mkdir(omegaDir, { recursive: true });
      const proof = createOmegaCodeWorkerPrototypeProof({
        proofId: "cli-prototype-speech-conformance-proof",
        generatedAt: "2026-06-04T12:00:00.000Z",
        status: "passed",
        readinessStatus: "ready",
        baseDir: tmp,
        storePath: path.join(omegaDir, "delegated-work.json"),
        mailboxStorePath: path.join(omegaDir, "agent-mailboxes.json"),
        sessionId: "omega-code-worker-continuity",
        gates: {
          hasInteractiveSession: true,
          hasEval: true,
          evalPassed: true,
          noPendingMailboxDeliveries: true,
          noUnresolvedWorkerAsks: true
        }
      });
      const proofRecord = createOmegaDelegatedWorkArtifactRecord({
        id: "cli-prototype-speech-conformance-proof-record",
        artifact: proof,
        source: "test:prototype-readiness"
      });
      await writeFile(proofPath, `${JSON.stringify(omegaCodeWorkerPrototypeProofToJson(proof), null, 2)}\n`, "utf8");
      await writeFile(releaseEvidencePath, `${JSON.stringify({
        releaseEvidence: agentReleaseDelegatedWorkArtifactRecordToEvidence(proofRecord)
      }, null, 2)}\n`, "utf8");
      await writeFile(conformancePath, `${JSON.stringify(readySpeechProviderConformance("prototype-speech"), null, 2)}\n`, "utf8");
      await writeFile(envFile, `TEST_SPEECH_KEY=${secret}\n`, "utf8");

      const stdout: string[] = [];
      const exitCode = await prototypeCommand([
        "readiness",
        "--sandbox-root",
        tmp,
        "--env-file",
        envFile,
        "--require-realtime-speech",
        "--speech-provider",
        "audio-compatible",
        "--speech-provider-id",
        "prototype-speech",
        "--speech-base-url",
        "https://speech.example.test/v1",
        "--speech-api-key-env",
        "TEST_SPEECH_KEY",
        "--speech-provider-conformance",
        conformancePath,
        "--require-speech-provider-conformance-ready",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { stdout.push(chunk); } }
      });

      const raw = stdout.join("");
      const response = JSON.parse(raw) as any;
      expect(exitCode).toBe(0);
      expect(response.readiness).toMatchObject({
        status: "ready",
        ready: true,
        serveSpeechProviderConformance: {
          protocol: "omega-serve-speech-provider-conformance/v0",
          providerId: "prototype-speech",
          status: "passed",
          ready: true
        },
        gates: expect.arrayContaining([
          expect.objectContaining({ id: "speech_provider_conformance", status: "passed", required: true })
        ])
      });
      expect(response.summary).toMatchObject({
        speech: {
          conformance: {
            gateStatus: "passed",
            required: true,
            providerId: "prototype-speech"
          }
        }
      });
      expect(response.readiness.artifactRefs).toContain(`file:${conformancePath}`);
      expect(response.readiness.next.codeWorkerProofCommand).toContain(`--speech-provider-conformance ${conformancePath}`);
      expect(response.readiness.next.codeWorkerProofCommand).toContain("--require-speech-provider-conformance-ready");
      expect(response.readiness.next.prototypeReadinessCommand).toContain(`--speech-provider-conformance ${conformancePath}`);
      expect(response.readiness.next.prototypeReadinessCommand).toContain("--require-speech-provider-conformance-ready");
      expect(response.readiness.next.speechProviderConformanceCommand).toContain(`--out ${conformancePath}`);
      expect(response.readiness.next.speechProviderConformanceCommand).toContain("--speech-provider audio-compatible");
      expect(raw).not.toContain(secret);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails --check when realtime speech is required but no speech bootstrap is configured", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prototype-readiness-missing-speech-"));
    const omegaDir = path.join(tmp, ".omega");
    const proofPath = path.join(omegaDir, "code-worker-proof.json");
    const releaseEvidencePath = path.join(omegaDir, "code-worker-proof-release-evidence.json");
    try {
      await mkdir(omegaDir, { recursive: true });
      const proof = createOmegaCodeWorkerPrototypeProof({
        proofId: "cli-prototype-missing-speech-proof",
        generatedAt: "2026-06-04T12:00:00.000Z",
        status: "passed",
        readinessStatus: "ready",
        baseDir: tmp,
        storePath: path.join(omegaDir, "delegated-work.json"),
        mailboxStorePath: path.join(omegaDir, "agent-mailboxes.json"),
        sessionId: "omega-code-worker-continuity",
        gates: {
          hasInteractiveSession: true,
          hasEval: true,
          evalPassed: true,
          noPendingMailboxDeliveries: true,
          noUnresolvedWorkerAsks: true
        }
      });
      const proofRecord = createOmegaDelegatedWorkArtifactRecord({
        id: "cli-prototype-missing-speech-proof-record",
        artifact: proof,
        source: "test:prototype-readiness"
      });
      await writeFile(proofPath, `${JSON.stringify(omegaCodeWorkerPrototypeProofToJson(proof), null, 2)}\n`, "utf8");
      await writeFile(releaseEvidencePath, `${JSON.stringify({
        releaseEvidence: agentReleaseDelegatedWorkArtifactRecordToEvidence(proofRecord)
      }, null, 2)}\n`, "utf8");

      const stdout: string[] = [];
      const exitCode = await prototypeCommand([
        "readiness",
        "--sandbox-root",
        tmp,
        "--require-realtime-speech",
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { stdout.push(chunk); } }
      });

      const response = JSON.parse(stdout.join("")) as any;
      expect(exitCode).toBe(1);
      expect(response.readiness).toMatchObject({
        status: "blocked",
        ready: false,
        gates: expect.arrayContaining([
          expect.objectContaining({ id: "realtime_speech_bootstrap", status: "missing", required: true })
        ]),
        blockers: ["realtime_speech_bootstrap: Missing redacted omega-serve-speech-provider/v0 bootstrap config."]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails --check when required default proof artifacts are missing", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prototype-readiness-missing-"));
    try {
      const stdout: string[] = [];
      const exitCode = await prototypeCommand([
        "readiness",
        "--sandbox-root",
        tmp,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { stdout.push(chunk); } }
      });

      expect(exitCode).toBe(1);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response.readiness).toMatchObject({
        status: "blocked",
        ready: false,
        gates: expect.arrayContaining([
          expect.objectContaining({ id: "code_worker_proof", status: "missing", required: true }),
          expect.objectContaining({ id: "proof_release_evidence", status: "missing", required: true }),
          expect.objectContaining({ id: "benchmark_readiness", status: "not_required", required: false })
        ])
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails --check when proof release evidence is not release-importable", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prototype-readiness-bad-evidence-"));
    const omegaDir = path.join(tmp, ".omega");
    const proofPath = path.join(omegaDir, "code-worker-proof.json");
    const releaseEvidencePath = path.join(omegaDir, "code-worker-proof-release-evidence.json");
    try {
      await mkdir(omegaDir, { recursive: true });
      await writeFile(proofPath, `${JSON.stringify(omegaCodeWorkerPrototypeProofToJson(createOmegaCodeWorkerPrototypeProof({
        proofId: "bad-release-evidence-proof",
        generatedAt: "2026-06-04T12:00:00.000Z",
        status: "passed",
        readinessStatus: "ready",
        baseDir: tmp,
        storePath: path.join(omegaDir, "delegated-work.json"),
        mailboxStorePath: path.join(omegaDir, "agent-mailboxes.json"),
        sessionId: "omega-code-worker-continuity",
        gates: {
          hasInteractiveSession: true,
          hasEval: true,
          evalPassed: true,
          noPendingMailboxDeliveries: true,
          noUnresolvedWorkerAsks: true
        }
      })), null, 2)}\n`, "utf8");
      await writeFile(releaseEvidencePath, `${JSON.stringify({
        releaseEvidence: {
          kind: "delegated_work_artifact",
          status: "passed",
          passed: true
        }
      }, null, 2)}\n`, "utf8");

      const stdout: string[] = [];
      const exitCode = await prototypeCommand([
        "readiness",
        "--sandbox-root",
        tmp,
        "--check",
        "--json"
      ], {
        cwd: tmp,
        stdout: { write: (chunk: string) => { stdout.push(chunk); } }
      });

      expect(exitCode).toBe(1);
      const response = JSON.parse(stdout.join("")) as any;
      expect(response.readiness).toMatchObject({
        status: "blocked",
        ready: false,
        gates: expect.arrayContaining([
          expect.objectContaining({ id: "proof_release_evidence", status: "failed", required: true })
        ])
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function readySpeechProviderConformance(providerId: string): Record<string, unknown> {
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
      credentialRef: "TEST_SPEECH_KEY",
      credentialAvailable: true,
      bufferedStreaming: true
    },
    gates: [
      { id: "bootstrap_protocol", label: "Bootstrap Protocol", status: "passed", summary: "Speech provider bootstrap uses the expected protocol." },
      { id: "audio_text_modalities", label: "Audio/Text Modalities", status: "passed", summary: "Speech provider declares both audio and text modality support." },
      { id: "credential_available", label: "Credential Availability", status: "passed", summary: "Credential env ref TEST_SPEECH_KEY is present." },
      { id: "streaming_transcription", label: "Streaming Transcription", status: "passed", summary: "Speech provider exposes streaming transcription for live media-frame input." },
      { id: "media_frame_audio_stream", label: "Media-Frame Audio Stream", status: "passed", summary: "Speech provider can consume async audio chunks from realtime media frames." },
      { id: "streaming_synthesis", label: "Streaming Synthesis", status: "passed", summary: "Speech provider exposes streaming synthesis for low-latency audio output." },
      { id: "live_synthesis_smoke", label: "Live Synthesis Smoke", status: "skipped", summary: "Live synthesis smoke was not requested." },
      { id: "live_transcription_smoke", label: "Live Transcription Smoke", status: "skipped", summary: "Live transcription smoke was not requested." },
      { id: "no_secret_output", label: "No Secret Output", status: "passed", summary: "Conformance output does not contain configured forbidden secret substrings." }
    ],
    summary: `Speech provider ${providerId} passed realtime speech conformance.`,
    liveSmoke: {
      enabled: false
    }
  };
}

function readyBenchmarkDashboard(id: string): Record<string, unknown> {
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

function readyBenchmarkTop5PriorityPlan(id: string): Record<string, unknown> {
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

function readyBenchmarkTop5PriorityRunNextReceipt(id: string): Record<string, unknown> {
  const priorityPlan = readyBenchmarkTop5PriorityPlan(id) as Record<string, any>;
  const selectedPriority = priorityPlan.selectedPriority as Record<string, unknown>;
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

function publicSubsetBenchmarkDashboard(dashboard: Record<string, unknown>): Record<string, unknown> {
  return {
    ...dashboard,
    official: {
      ...(dashboard.official as Record<string, unknown>),
      leaderboardCompatibleRuns: 0,
      publicSubsetRuns: 1,
      runKinds: {
        "public-subset": 1
      }
    },
    gates: {
      ...(dashboard.gates as Record<string, unknown>),
      presetCounts: {
        "public-subset": 1
      }
    },
    scoring: {
      ...(dashboard.scoring as Record<string, unknown>),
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

function readyScoreLoopRunNextReceipt(id: string): Record<string, unknown> {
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

function readyScoreLoopRunChainReceipt(id: string): Record<string, unknown> {
  const runNext = readyScoreLoopRunNextReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-loop-run-chain/v0",
    receiptId: `${id}-run-chain-receipt`,
    fingerprint: `${id}-run-chain-fingerprint`,
    createdAt: "2026-06-04T12:05:00.000Z",
    scoreLoop: runNext.scoreLoop,
    decision: runNext.decision,
    strategy: runNext.strategy,
    chain: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      stepCount: 1,
      steps: [
        {
          id: "score-loop-dispatch",
          summary: "Dispatch score-loop repairs.",
          command: `omega bench score-loop-dispatch /workspace/omega/.omega/${id}.score-loop.json --json`,
          commandKey: "benchmarkScoreLoopDispatchCommand",
          status: "ready",
          executed: false,
          argv: [
            "omega",
            "bench",
            "score-loop-dispatch",
            `/workspace/omega/.omega/${id}.score-loop.json`,
            "--json"
          ],
          argc: 5,
          stdout: {
            stored: false,
            sha256: `${id}-score-loop-dispatch-stdout`
          },
          stderr: {
            stored: false,
            sha256: `${id}-score-loop-dispatch-stderr`
          }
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

function readyScoreLadderRunChainReceipt(id: string): Record<string, unknown> {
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
    }
  };
}

function readyScoreLadderRunChainStep(
  fixtureId: string,
  stepId: string,
  attemptFeedbackPath: string,
  status: string,
  executed: boolean
): Record<string, unknown> {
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

function scoreLadderFeedbackHandoff(id: string, status: string, executed: boolean): Record<string, unknown> {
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

function readyScoreLadderCycleRunReceipt(id: string): Record<string, unknown> {
  const runChain = readyScoreLadderRunChainReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-ladder-cycle-run/v0",
    id: `${id}-ladder-cycle-run-receipt`,
    fingerprint: `${id}-ladder-cycle-run-fingerprint`,
    createdAt: "2026-06-04T12:04:45.000Z",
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
      receiptId: runChain.receiptId,
      receiptPath: `/workspace/omega/.omega/${id}.score-ladder-run-chain.receipt.json`,
      command: `omega bench score-ladder-run-chain /workspace/omega/.omega/${id}.score-ladder.json --out /workspace/omega/.omega/${id}.score-ladder-run-chain.receipt.json --json`,
      status: "ready",
      executed: false,
      stepCount: 7,
      feedbackHandoff: scoreLadderFeedbackHandoff(id, "ready", false)
    },
    reentry: {
      available: true,
      nextScoreLoopOut: `/workspace/omega/.omega/${id}.score-loop.json`,
      nextScoreLoopPlanId: `${id}-score-loop`,
      nextScoreLoopFingerprint: `${id}-score-loop-fingerprint`,
      nextLadderOut: `/workspace/omega/.omega/${id}.next-score-ladder.json`,
      nextLadderCommand: `omega bench score-ladder-plan /workspace/omega/.omega/${id}.score-loop.json --out /workspace/omega/.omega/${id}.next-score-ladder.json --json`,
      nextLadderPlanId: `${id}-next-score-ladder`,
      nextLadderFingerprint: `${id}-next-score-ladder-fingerprint`,
      nextLadderAction: "repair",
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
        "Score-ladder cycle-run receipts store command argv and output hashes, not raw child stdout or stderr."
      ]
    }
  };
}

function readyScoreLoopRepairChainReceipt(id: string): Record<string, unknown> {
  const runNext = readyScoreLoopRunNextReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-loop-run-chain/v0",
    receiptId: `${id}-repair-chain-receipt`,
    fingerprint: `${id}-repair-chain-fingerprint`,
    createdAt: "2026-06-04T12:05:15.000Z",
    scoreLoop: runNext.scoreLoop,
    decision: runNext.decision,
    strategy: runNext.strategy,
    chain: {
      mode: "dry-run",
      executed: false,
      status: "ready",
      stepCount: 3,
      steps: [
        readyRepairChainStep("repair-dispatch-plan", "delegated-work dispatch-plan", id),
        readyRepairChainStep("repair-worker-pool", "delegated-work worker-pool", id),
        readyRepairChainStep("repair-worker-pool-eval", "delegated-work worker-pool-eval", id)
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

function readyScoreLoopRepairCycleRunReceipt(id: string): Record<string, unknown> {
  const runNext = readyScoreLoopRunNextReceipt(id);
  const repairChain = readyScoreLoopRepairChainReceipt(id);
  const nextScoreLoopOut = `/workspace/omega/.omega/${id}.feedback-score-loop.json`;
  const officialEvidencePath = `/workspace/omega/.omega/${id}.feedback-official-evidence.json`;
  const officialFailureFeedbackPath = `/workspace/omega/.omega/${id}.feedback-official-failure-feedback.json`;
  const steps = [
    readyRepairCycleStep("post-repair-attempt-feedback", "bench attempt-feedback", id),
    readyRepairCycleStep("post-repair-official-plan", "bench official-plan", id),
    readyRepairCycleStep("post-repair-official-preflight", "bench schedule-preflight", id),
    readyRepairCycleStep("post-repair-official-run", "bench official-run", id),
    readyRepairCycleStep("post-repair-official-import", "bench official-import", id),
    readyRepairCycleStep("post-repair-official-gate", "bench official-gate", id),
    readyRepairCycleStep("post-repair-dashboard", "bench dashboard", id),
    readyRepairCycleStep("post-repair-score-loop", "bench score-loop", id)
  ];
  return {
    protocol: "omega-terminal-bench-score-loop-repair-cycle-run/v0",
    id: `${id}-repair-cycle-run-receipt`,
    fingerprint: `${id}-repair-cycle-run-fingerprint`,
    createdAt: "2026-06-04T12:05:25.000Z",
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
      steps
    },
    postStepCommands: steps.map((step) => String(step.command)),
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

function readyScoreLoopRepairCycleCompareReceipt(id: string): Record<string, unknown> {
  const runNext = readyScoreLoopRunNextReceipt(id);
  const repairCycleRun = readyScoreLoopRepairCycleRunReceipt(id);
  const previousScoreLoop = runNext.scoreLoop as Record<string, unknown>;
  const nextScoreLoopPath = `/workspace/omega/.omega/${id}.feedback-score-loop.json`;
  return {
    protocol: "omega-terminal-bench-score-loop-repair-cycle-compare/v0",
    id: `${id}-repair-cycle-compare-receipt`,
    fingerprint: `${id}-repair-cycle-compare-fingerprint`,
    createdAt: "2026-06-04T12:05:30.000Z",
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

function readyRepairCycleStep(stepId: string, commandName: string, id: string): Record<string, unknown> {
  const argv = [
    "omega",
    ...commandName.split(" "),
    `/workspace/omega/.omega/${id}.score-loop.json`,
    "--json"
  ];
  return {
    id: stepId,
    summary: `Run ${stepId}.`,
    command: argv.join(" "),
    commandKey: stepId,
    status: "ready",
    executed: false,
    executable: "omega",
    argv,
    argc: argv.length,
    stdout: {
      stored: false,
      sha256: `${id}-${stepId}-stdout`
    },
    stderr: {
      stored: false,
      sha256: `${id}-${stepId}-stderr`
    }
  };
}

function readyRepairChainStep(stepId: string, commandName: string, id: string): Record<string, unknown> {
  return {
    id: stepId,
    summary: `Run ${stepId}.`,
    command: `omega ${commandName} /workspace/omega/.omega/${id}.score-loop-dispatch.json --json`,
    commandKey: stepId,
    status: "ready",
    executed: false,
    executable: "omega",
    argv: [
      "omega",
      ...commandName.split(" "),
      `/workspace/omega/.omega/${id}.score-loop-dispatch.json`,
      "--json"
    ],
    argc: 5,
    stdout: {
      stored: false,
      sha256: `${id}-${stepId}-stdout`
    },
    stderr: {
      stored: false,
      sha256: `${id}-${stepId}-stderr`
    }
  };
}

function readyScoreLoopCycleRunReceipt(id: string): Record<string, unknown> {
  const runNext = readyScoreLoopRunNextReceipt(id);
  const runChain = readyScoreLoopRunChainReceipt(id);
  return {
    protocol: "omega-terminal-bench-score-loop-cycle-run/v0",
    id: `${id}-cycle-run-receipt`,
    fingerprint: `${id}-cycle-run-fingerprint`,
    createdAt: "2026-06-04T12:05:30.000Z",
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

function readyPatchIntegratedProof(
  baseDir: string,
  omegaDir: string,
  proofId: string
): ReturnType<typeof createOmegaCodeWorkerPrototypeProof> {
  return createOmegaCodeWorkerPrototypeProof({
    proofId,
    generatedAt: "2026-06-04T12:00:00.000Z",
    status: "passed",
    readinessStatus: "ready",
    baseDir,
    storePath: path.join(omegaDir, "delegated-work.json"),
    mailboxStorePath: path.join(omegaDir, "agent-mailboxes.json"),
    sessionId: "omega-code-worker-continuity",
    gates: {
      hasInteractiveSession: true,
      hasEval: true,
      evalPassed: true,
      noPendingMailboxDeliveries: true,
      noUnresolvedWorkerAsks: true,
      patchIntegrationRequired: true,
      patchIntegrationStatus: "passed",
      patchIntegrationPassed: true,
      patchCaptures: 1,
      patchPolicyPassed: true,
      codeReviewApproved: true,
      mergeAcceptedPatch: true,
      patchIntegration: {
        required: true,
        status: "passed",
        passed: true,
        patchCaptures: 1,
        capturedPatchRecordRefs: ["omega://delegated-work-artifact-records/cli-patch-record"],
        patchPolicyEvals: 1,
        patchPolicyRecordRefs: ["omega://delegated-work-artifact-records/cli-patch-policy-record"],
        patchPolicyPassed: true,
        codeReviewReceipts: 1,
        codeReviewRecordRefs: ["omega://delegated-work-artifact-records/cli-review-record"],
        reviewApproved: true,
        mergeReceipts: 1,
        mergeRecordRefs: ["omega://delegated-work-artifact-records/cli-merge-record"],
        mergeAcceptedPatch: true,
        evidenceRefs: [
          "omega://delegated-work-artifact-records/cli-patch-record",
          "omega://delegated-work-artifact-records/cli-patch-policy-record",
          "omega://delegated-work-artifact-records/cli-review-record",
          "omega://delegated-work-artifact-records/cli-merge-record"
        ],
        blockers: []
      }
    },
    evidenceRefs: [
      "omega://agent-mailbox-sessions/omega-code-worker-continuity",
      "omega://delegated-work-artifact-records/cli-patch-record",
      "omega://delegated-work-artifact-records/cli-patch-policy-record",
      "omega://delegated-work-artifact-records/cli-review-record",
      "omega://delegated-work-artifact-records/cli-merge-record"
    ]
  });
}

function readyAgentOrchestrationReceipt(receiptId: string): Record<string, unknown> {
  return {
    protocol: "omega-agent-orchestration-receipt/v0",
    receiptId,
    planId: "cli-agent-orchestration-plan",
    fingerprint: "cli-agent-orchestration-fingerprint",
    generatedAt: "2026-06-04T12:04:00.000Z",
    status: "ready",
    objective: "Close no-UI prototype team work from the CLI.",
    traceId: "cli-agent-orchestration-trace",
    conversationId: "cli-agent-orchestration-session",
    gates: [
      {
        phase: "review",
        status: "passed",
        summary: "Review evidence covers required work.",
        evidenceRefs: ["omega://agent-orchestration-receipts/cli-agent-orchestration-review"]
      },
      {
        phase: "integrate",
        status: "passed",
        summary: "Merge evidence covers required work.",
        evidenceRefs: ["omega://agent-orchestration-receipts/cli-agent-orchestration-merge"]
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
      "omega://runtime-sessions/cli-agent-orchestration-session",
      "omega://agent-orchestration-receipts/cli-agent-orchestration-review",
      "omega://agent-orchestration-receipts/cli-agent-orchestration-merge"
    ],
    nextActions: []
  };
}

function readyDispatchRunEval(evalId: string): Record<string, unknown> {
  return {
    protocol: "omega-delegated-work-dispatch-run-eval/v0",
    evalId,
    fingerprint: `${evalId}-fingerprint`,
    evaluatedAt: "2026-06-04T12:06:00.000Z",
    status: "passed",
    score: 1,
    receiptId: "cli-dispatch-run-receipt",
    planId: "cli-native-team-plan",
    sessionId: "cli-native-team-session",
    dispatchRunRecordId: "cli-dispatch-run-record",
    dispatchRunRecordRef: "omega://delegated-work-artifact-records/cli-dispatch-run-record",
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
      "omega://delegated-work-artifact-records/cli-dispatch-run-record",
      "omega://delegated-work-artifact-records/cli-worker-impl-record",
      "omega://delegated-work-artifact-records/cli-worker-review-record"
    ],
    metadata: {
      workerExecutor: "native_code_worker"
    },
    summary: "Dispatch run eval passed."
  };
}

function readyWorkerSupervisorPoolEval(evalId: string): Record<string, unknown> {
  return {
    protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
    evalId,
    fingerprint: `${evalId}-fingerprint`,
    evaluatedAt: "2026-06-04T12:07:00.000Z",
    status: "passed",
    score: 1,
    receiptId: "cli-worker-pool-receipt",
    poolId: "cli-native-code-worker-pool",
    planId: "cli-native-team-plan",
    sessionId: "cli-native-team-session",
    supervisorPoolRecordId: "cli-worker-pool-record",
    supervisorPoolRecordRef: "omega://delegated-work-artifact-records/cli-worker-pool-record",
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
      "omega://delegated-work-artifact-records/cli-worker-pool-record",
      "omega://delegated-work-artifact-records/cli-worker-impl-record",
      "omega://delegated-work-artifact-records/cli-worker-review-record"
    ],
    metadata: {
      workerExecutor: "native_code_worker"
    },
    summary: "Worker supervisor pool eval passed."
  };
}

function readyWorkerRecoveryExecution(executionId: string): Record<string, unknown> {
  return {
    protocol: "omega-worker-recovery-execution/v0",
    executionId,
    fingerprint: `${executionId}-fingerprint`,
    at: "2026-06-04T12:08:00.000Z",
    planId: "cli-worker-recovery-plan",
    planFingerprint: "cli-worker-recovery-plan-fingerprint",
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
        deliveryId: "cli-stale-delivery",
        outcome: "redelivered",
        redeliveryId: "cli-redelivery",
        reason: "re-delivered orphaned work"
      }
    ],
    sessionOutcomes: [
      {
        sessionId: "cli-native-team-session",
        decision: "restart",
        applied: true
      }
    ],
    reasons: [
      "applied recovery plan cli-worker-recovery-plan: 0 resumed, 1 restarted, 0 needs-input, 0 terminal"
    ]
  };
}
