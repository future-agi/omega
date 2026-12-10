import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createTerminalBenchHarborRepairProof,
  createTerminalBenchOfficialFailureFeedback,
  createTerminalBenchOfficialGateResultForPolicyPreset,
  createTerminalBenchOfficialRunManifestForPolicyPreset,
  FileTerminalBenchRepairRunStore,
  importTerminalBenchOfficialRunEvidence,
  terminalBenchAttemptFeedbackBridgeHint,
  terminalBenchBridgeVerificationCommandSha256,
  terminalBenchHarborRepairProofToJson,
  terminalBenchOfficialFailureFeedbackToJson
} from "@omega/bench";
import {
  SqliteOmegaDelegatedWorkArtifactStore,
  createOmegaWorkerPatchCaptureFromGit,
  evaluateOmegaWorkerPatchPolicy
} from "@omega/core";
import {
  benchAttemptFeedbackCommand,
  benchDashboardCommand,
  benchPolicyPresetCommand,
  benchPolicyPresetsCommand,
  benchScoreLoopCommand,
  benchScoreLoopCycleCommand,
  benchScoreLoopCycleRunCommand,
  benchScoreLoopDispatchCommand,
  benchScoreLadderPlanCommand,
  benchScoreLadderCycleRunCommand,
  benchScoreLadderRunChainCommand,
  benchScoreLoopNextCommand,
  benchScoreLoopRepairCycleCompareCommand,
  benchScoreLoopRepairCycleRunCommand,
  benchScoreLoopRepairChainCommand,
  benchScoreLoopRunChainCommand,
  benchScoreLoopRunNextCommand,
  benchTop5PriorityPlanCommand,
  benchTop5PriorityRunNextCommand
} from "./bench-readiness-command.js";
import type { TerminalBenchRepairRunResult } from "@omega/bench";

describe("bench readiness CLI commands", () => {
  it("prints policy preset catalogs and individual preset contracts", async () => {
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const presets = await captureJson(writes, () => benchPolicyPresetsCommand(["--json"]));
      expect(presets.exitCode).toBe(0);
      expect(presets.output.count).toBeGreaterThan(0);
      expect(presets.output.presets.map((preset: any) => preset.id)).toEqual(expect.arrayContaining([
        "leaderboard-top5",
        "leaderboard-strict"
      ]));

      const preset = await captureJson(writes, () => benchPolicyPresetCommand(["leaderboard-top5", "--json"]));
      expect(preset.exitCode).toBe(0);
      expect(preset.output.preset).toMatchObject({
        id: "leaderboard-top5",
        scope: "leaderboard"
      });
      expect(preset.output.preset.evidenceRequirements.length).toBeGreaterThan(0);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it("builds a readiness dashboard from official evidence and gate files", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-readiness-dashboard-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createOfficialEvidenceFixture(tmp);
      const out = path.join(tmp, "dashboard.json");
      const missingProof = await captureJson(writes, () => benchDashboardCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--gate-result",
        fixture.gatePath,
        "--json"
      ]));
      expect(missingProof.output.dashboard).toMatchObject({
        status: "attention_required",
        official: {
          bridgeVerification: {
            passed: 2,
            failed: 0,
            missing: 0,
            executedCommandMatched: 2,
            executedCommandMissing: 0,
            executedCommandFailed: 0
          }
        },
        harborRepairProofs: {
          total: 0,
          passed: 0
        },
        reasons: ["1 unresolved official trial has no Harbor repair proof attached."]
      });

      const repairStorePath = path.join(tmp, "repairs.json");
      const repairRecord = await new FileTerminalBenchRepairRunStore(repairStorePath).save({
        providerId: "test-provider",
        sandboxMode: "local-safe-integrity",
        metadata: { source: "test", safeIntegrity: true },
        result: passedRepairResult("repair-task-b", "task-b")
      });
      const proof = createTerminalBenchHarborRepairProof({
        evidence: fixture.evidence,
        taskId: "task-b",
        repairRecord,
        evidencePath: fixture.evidencePath,
        repairStorePath,
        now: "2026-06-04T00:02:00.000Z"
      });
      const proofPath = path.join(tmp, "harbor-proof.json");
      await writeFile(proofPath, `${JSON.stringify({ proof: terminalBenchHarborRepairProofToJson(proof) }, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchDashboardCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--gate-result",
        fixture.gatePath,
        "--harbor-repair-proof",
        proofPath,
        "--out",
        out,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        out,
        dashboard: {
          status: "ready",
          official: {
            evidenceCount: 1,
            totalTrials: 2,
            resolvedTrials: 1,
            bestAccuracy: 0.5,
            bridgeVerification: {
              passed: 2,
              failed: 0,
              missing: 0,
              executedCommandMatched: 2,
              executedCommandMissing: 0,
              executedCommandFailed: 0
            }
          },
        gates: {
          total: 1,
          passed: 1
        },
        scoring: {
          targetPresetId: "public-subset",
          metric: "accuracy",
          currentScore: 0.5,
          bestScore: 0.5,
          requiredScore: 0.5,
          gapToRequired: 0,
          status: "ready",
          gateAttached: true,
          gatePassed: true,
          datasetPinned: true
        },
        harborRepairProofs: {
          total: 1,
          passed: 1,
          failedReasons: []
          }
        }
      });
      expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({
        status: "ready",
        official: {
          evidenceCount: 1,
          bridgeVerification: {
            passed: 2,
            failed: 0,
            missing: 0,
            executedCommandMatched: 2,
            executedCommandMissing: 0,
            executedCommandFailed: 0
          }
        }
      });

      writes.length = 0;
      const humanExit = await benchDashboardCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--gate-result",
        fixture.gatePath,
        "--harbor-repair-proof",
        proofPath
      ]);
      expect(humanExit).toBe(0);
      expect(writes.join("")).toContain("Bridge verification: 2 passed, 0 failed, 0 missing");
      expect(writes.join("")).toContain("Bridge retry policy: trials=0 plans=0 retries_used=0 exhausted=0 integrity_blocked=0 zero_budget=0");
      expect(writes.join("")).toContain("Executed verification commands: 2 matched, 0 missing, 0 failed");
      expect(writes.join("")).toContain("Scoring target: public-subset accuracy=0.5000 required=0.5000 gap=0.0000 status=ready");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("does not print stale retry exhaustion after trusted bridge verification passes", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-readiness-retry-policy-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createOfficialEvidenceFixture(tmp, true, true);
      const exitCode = await benchDashboardCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--gate-result",
        fixture.gatePath
      ]);
      expect(exitCode).toBe(0);
      const output = writes.join("");
      expect(output).toContain("Terminal-Bench dashboard: attention_required");
      expect(output).toContain("Bridge verification: 2 passed, 0 failed, 0 missing");
      expect(output).toContain("Bridge retry policy: trials=1 plans=2 retries_used=1 exhausted=0 integrity_blocked=0 zero_budget=0");
      expect(output).not.toContain("Bridge retry policy failed closed:");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("scores leaderboard top-5 readiness from pass@5 and reports the remaining gap", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-readiness-top5-score-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createLeaderboardTop5EvidenceFixture(tmp, 0.72);
      const result = await captureJson(writes, () => benchDashboardCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--gate-result",
        fixture.gatePath,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.dashboard).toMatchObject({
        status: "attention_required",
        gates: {
          total: 1,
          failed: 1
        },
        official: {
          bestPassAtK: {
            "5": 0.72
          },
          latestPassAtK: {
            "5": 0.72
          },
          bridgeVerification: {
            passed: 2,
            failed: 0,
            missing: 0,
            executedCommandMatched: 2,
            executedCommandMissing: 0,
            executedCommandFailed: 0
          }
        },
        scoring: {
          targetPresetId: "leaderboard-top5",
          targetScope: "leaderboard",
          metric: "pass@5",
          currentScore: 0.72,
          bestScore: 0.72,
          requiredScore: 0.85,
          gapToRequired: 0.13,
          status: "attention_required",
          gateAttached: true,
          gatePassed: false,
          leaderboardCompatible: true,
          datasetPinned: true,
          bridgeVerificationComplete: true,
          blockers: expect.arrayContaining([
            "Attached benchmark gate is failing.",
            "pass@5 0.7200 is below required 0.8500."
          ])
        }
      });
      expect(result.output.dashboard.scoring.nextAction).toContain("benchmark gate failure reasons");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("reports incomplete bridge verification in readiness dashboards", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-readiness-missing-bridge-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createOfficialEvidenceFixture(tmp, false);
      const result = await captureJson(writes, () => benchDashboardCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--gate-result",
        fixture.gatePath,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.dashboard).toMatchObject({
        status: "attention_required",
        official: {
          bridgeVerification: {
            passed: 0,
            failed: 0,
            missing: 2,
            executedCommandMatched: 0,
            executedCommandMissing: 0,
            executedCommandFailed: 0
          }
        }
      });
      expect(result.output.dashboard.reasons).toContain("Bridge verification proof is incomplete: passed=0 failed=0 missing=2.");

      writes.length = 0;
      const humanExit = await benchDashboardCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--gate-result",
        fixture.gatePath
      ]);
      expect(humanExit).toBe(0);
      expect(writes.join("")).toContain("Bridge verification: 0 passed, 0 failed, 2 missing");
      expect(writes.join("")).toContain("Executed verification commands: 0 matched, 0 missing, 0 failed");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("summarizes repair evidence into attempt strategy feedback", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-readiness-feedback-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const repairStorePath = path.join(tmp, "repairs.json");
      const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
      await new FileTerminalBenchRepairRunStore(repairStorePath).save({
        providerId: "test-provider",
        sandboxMode: "local",
        result: repairResult("repair-1", "task-risky", "syntax_or_compile_error")
      });
      await saveAttemptFeedbackPatchEvidence(delegatedWorkStorePath, "task-risky");
      const out = path.join(tmp, "feedback.json");
      const result = await captureJson(writes, () => benchAttemptFeedbackCommand([
        "--repair-store",
        repairStorePath,
        "--task-id",
        "task-risky",
        "--status",
        "failed",
        "--failure-category",
        "syntax_or_compile",
        "--delegated-work-store",
        delegatedWorkStorePath,
        "--out",
        out,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        out,
        repairStore: repairStorePath,
        summary: {
          repairRuns: 1,
          findings: 1
        },
        feedback: {
          taskId: "task-risky",
          metrics: {
            repairRuns: 1,
            failedRuns: 1,
            patchCaptures: 1,
            patchPolicyEvals: 1
          }
        }
      });
      expect(result.output.strategyIds.slice(0, 2)).toEqual(["test-first", "adversarial-verifier"]);
      expect(result.output.strategyEnv).toContain("test-first");
      expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({
        taskId: "task-risky",
        sourceRepairRunIds: ["repair-1"],
        sourcePatchCaptureIds: ["tb-patch-task-risky"],
        sourcePatchPolicyEvalIds: ["tb-patch-policy-task-risky"]
      });
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("derives attempt strategy feedback from official failure evidence without a repair store", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-readiness-official-feedback-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createOfficialEvidenceFixture(tmp, false);
      const out = path.join(tmp, "attempt-feedback.json");
      const result = await captureJson(writes, () => benchAttemptFeedbackCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--out",
        out,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        out,
        officialFailureFeedbackSummaries: [
          {
            evidenceId: fixture.evidence.id,
            unresolvedOfficialTrials: 1,
            bridgeVerificationMissing: 1
          }
        ],
        feedback: {
          metrics: {
            officialFailureFeedbacks: 1,
            officialRuns: 1,
            unresolvedOfficialTrials: 1,
            officialBridgeVerificationMissing: 1,
            repairRuns: 0
          }
        }
      });
      expect(result.output.strategyIds.slice(0, 2)).toEqual(["spec-audit", "test-first"]);
      expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({
        sourceOfficialFailureFeedbackIds: [result.output.officialFailureFeedbacks[0].feedbackId],
        metrics: {
          officialFailureFeedbacks: 1,
          unresolvedOfficialTrials: 1
        }
      });
      expect(JSON.stringify(result.output)).not.toContain("omega-secret-task-a-text");
      expect(JSON.stringify(result.output)).not.toContain("omega-secret-task-b-text");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("builds a score-loop plan from official evidence and attempt feedback", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-readiness-score-loop-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createOfficialEvidenceFixture(tmp, false, false, { launcher: "uvx" });
      const attemptFeedbackPath = path.join(tmp, "attempt-feedback.json");
      await writeFile(attemptFeedbackPath, `${JSON.stringify({
        protocol: "omega-terminal-bench-attempt-strategy-feedback/v0",
        feedbackId: "tb-attempt-feedback-score-loop-cli",
        fingerprint: "feedback-fingerprint",
        createdAt: "2026-06-05T12:00:00.000Z",
        recommendedStrategyIds: ["dependency-scout", "test-first"],
        metrics: {},
        findings: [],
        sourceOfficialFailureFeedbackIds: [],
        sourceRepairRunIds: [],
        sourcePatchCaptureIds: [],
        sourcePatchPolicyEvalIds: [],
        summary: "dependency scout first"
      }, null, 2)}\n`, "utf8");
      const out = path.join(tmp, "score-loop.json");
      const top5PriorityPlanOut = path.join(tmp, "score-loop.top5-priority-plan.json");
      const outputRoot = path.join(tmp, "next-runs");
      const envFileSecret = "omega-secret-score-loop-env-value";
      const envFilePath = path.join(tmp, "terminal-bench.env");
      const omegaCliPath = path.join(tmp, "packages", "cli", "dist", "index.js");
      await writeFile(envFilePath, `OMEGA_MODEL_API_KEY=${envFileSecret}\n`, "utf8");
      const result = await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--attempt-feedback",
        attemptFeedbackPath,
        "--preset",
        "leaderboard-top5",
        "--target-score",
        "0.83",
        "--output-root",
        outputRoot,
        "--run-id",
        "omega score loop",
        "--runner-env-file",
        envFilePath,
        "--omega-cli",
        omegaCliPath,
        "--out",
        out,
        "--write-top5-priority-plan",
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        out,
        top5PriorityPlanOut,
        plan: {
          protocol: "omega-terminal-bench-score-loop/v0",
          target: {
            presetId: "leaderboard-top5",
            metric: "pass@5",
            requiredScore: 0.83
          },
          strategy: {
            source: "attempt-feedback",
            recommendedStrategyIds: ["dependency-scout", "test-first"]
          },
          commands: {
            scoreLoopDispatch: expect.stringContaining(`omega bench score-loop-dispatch ${out}`),
            decisionCommand: expect.stringContaining(`omega bench score-loop-dispatch ${out}`)
          },
          metadata: {
            omegaCliPath
          },
          taskFocus: {
            unresolvedTaskIds: ["task-b"],
            proofGapTaskIds: ["task-a", "task-b"]
          },
          decision: {
            action: "repair",
            readyForBroaderRun: false,
            readyForSubmissionDryRun: false,
            latestProofPosture: "attention"
          },
          repairQueue: [
            expect.objectContaining({
              priority: 1,
              taskId: "task-b",
              issueKinds: ["unresolved", "proof-gap"],
              workerHint: "task-repair",
              repairCommand: expect.stringContaining("omega bench repair <task-dir-for-task-b>"),
              harborRepairProofCommand: expect.stringContaining("omega bench harbor-repair-proof")
            }),
            expect.objectContaining({
              priority: 2,
              taskId: "task-a",
              issueKinds: ["proof-gap"],
              workerHint: "proof-repair"
            })
          ]
        },
        summary: {
          decisionAction: "repair",
          decisionCommandAvailable: true,
          decisionCommand: expect.stringContaining(`omega bench score-loop-dispatch ${out}`),
          readyForBroaderRun: false,
          readyForSubmissionDryRun: false,
          repairQueueTasks: 2,
          nextRepairTaskId: "task-b"
        },
        top5PriorityPlan: {
          protocol: "omega-terminal-bench-top5-priority-plan/v0",
          scoreLoop: {
            path: out,
            decisionAction: "repair"
          },
          selectedPriority: {
            module: "verification-proof-quality"
          },
          firstMilestone: {
            id: "terminal-bench-top5-no-ui",
            uiDeferred: true
          }
        },
        top5PrioritySummary: {
          selectedModule: "verification-proof-quality",
          decisionAction: "repair",
          uiDeferred: true
        }
      });
      expect(result.output.nextCommands.officialPlan).toContain("--omega-attempt-feedback");
      expect(result.output.nextCommands.officialPlan).toContain(attemptFeedbackPath);
      expect(result.output.nextCommands.officialPlan).toContain("--runner-launcher uvx");
      expectStrictAlphaPlanningCommand(result.output.nextCommands.officialPlan);
      expectStrictAlphaPlanningCommand(result.output.nextCommands.officialPreflight);
      expect(result.output.nextCommands.scoreLoopDispatch).toContain(`omega bench score-loop-dispatch ${out}`);
      expect(result.output.nextCommands.scoreLoopDispatch).toContain("--model futureagi/omega-terminal");
      expect(result.output.nextCommands.scoreLoopDispatch).toContain("--api-key-env OMEGA_MODEL_API_KEY");
      expect(result.output.nextCommands.scoreLoopDispatch).toContain(`--runner-env-file ${envFilePath}`);
      expect(result.output.nextCommands.scoreLoopDispatch).toContain(`--omega-cli ${omegaCliPath}`);
      expect(result.output.nextCommands.scoreLoopDispatch).toContain("omega-score-loop.score-loop-dispatch.json");
      expect(result.output.nextCommands.officialPreflight).toContain("omega bench schedule-preflight");
      expect(result.output.nextCommands.officialPreflight).toContain("--omega-agent");
      expect(result.output.nextCommands.officialPreflight).toContain("--run-id 'omega score loop'");
      expect(result.output.nextCommands.officialPreflight).toContain(`--output-dir ${outputRoot}`);
      expect(result.output.nextCommands.officialPreflight).toContain("omega-score-loop.official-preflight.json");
      expect(result.output.nextCommands.officialPreflight).toContain("--allow-not-due");
      expect(result.output.nextCommands.officialPreflight).toContain("--runner-launcher uvx");
      expect(result.output.nextCommands.officialPreflight).toContain(`--runner-env-file ${envFilePath}`);
      expect(result.output.nextCommands.officialRunPreview).toContain(`--runner-env-file ${envFilePath}`);
      expect(result.output.nextCommands.officialRun).toContain("omega-score-loop.official-run");
      expect(result.output.nextCommands.officialRun).toContain(`--runner-env-file ${envFilePath}`);
      expect(result.output.nextCommands.officialRun).toContain("--import");
      expect(result.output.nextCommands.officialRun).toContain("--evidence-out");
      expect(result.output.nextCommands.officialRun).toContain("--feedback-out");
      expect(result.output.nextCommands.officialGate).toContain("--require-bridge-executed-command");
      expect(result.output.nextCommands.submissionPackage).toContain("omega bench submission-package");
      expect(result.output.nextCommands.submissionPackage).toContain("omega-score-loop.official-evidence.json");
      expect(result.output.nextCommands.submissionPackage).toContain("omega-score-loop.submission-package.json");
      expect(result.output.nextCommands.submissionPackage).toContain("omega-score-loop.submission-materialization.json");
      expect(result.output.nextCommands.submissionPackage).toContain("--materialize");
      expect(result.output.nextCommands.submissionPackage).toContain("--public-required-only");
      expect(result.output.nextCommands.submissionTransport).toContain("omega bench submission-transport");
      expect(result.output.nextCommands.submissionTransport).toContain("omega-score-loop.submission-package.json");
      expect(result.output.nextCommands.submissionTransport).toContain("omega-score-loop.submission-materialization.json");
      expect(result.output.nextCommands.submissionRemote).toContain("omega bench submission-remote");
      expect(result.output.nextCommands.submissionRemote).toContain("omega-score-loop.submission-package.json");
      expect(result.output.nextCommands.submissionRemote).toContain("omega-score-loop.submission-materialization.json");
      expect(result.output.nextCommands.repairCommands).toEqual(expect.arrayContaining([
        expect.stringContaining("omega bench repair <task-dir-for-task-b>"),
        expect.stringContaining("omega bench harbor-repair-proof")
      ]));
      const savedScoreLoop = JSON.parse(await readFile(out, "utf8")) as any;
      expect(savedScoreLoop).toMatchObject({
        protocol: "omega-terminal-bench-score-loop/v0",
        repairQueue: [
          expect.objectContaining({
            taskId: "task-b"
          }),
          expect.objectContaining({
            taskId: "task-a",
            workerHint: "proof-repair"
          })
        ],
        commands: {
          officialRunPreview: expect.stringContaining(`--runner-env-file ${envFilePath}`),
          officialRun: expect.stringContaining(`--runner-env-file ${envFilePath}`),
          scoreLoopDispatch: expect.stringContaining(`--runner-env-file ${envFilePath}`),
          decisionCommand: expect.stringContaining("omega bench score-loop-dispatch")
        }
      });
      expect(savedScoreLoop.commands.officialPlan).toContain("--preset leaderboard-top5");
      expect(savedScoreLoop.commands.officialPlan).toContain("--runner-launcher uvx");
      expectStrictAlphaPlanningCommand(savedScoreLoop.commands.officialPlan);
      expect(savedScoreLoop.commands.officialPreflight).toContain(`--runner-env-file ${envFilePath}`);
      expect(savedScoreLoop.commands.officialPreflight).toContain("--runner-launcher uvx");
      expectStrictAlphaPlanningCommand(savedScoreLoop.commands.officialPreflight);
      expect(JSON.parse(await readFile(top5PriorityPlanOut, "utf8"))).toMatchObject({
        protocol: "omega-terminal-bench-top5-priority-plan/v0",
        scoreLoop: {
          path: out,
          decisionAction: "repair"
        },
        selectedPriority: {
          module: "verification-proof-quality"
        }
      });
      const nextCommand = await captureJson(writes, () => benchScoreLoopNextCommand([
        out,
        "--require-decision-action",
        "repair",
        "--check",
        "--json"
      ]));
      expect(nextCommand).toMatchObject({
        exitCode: 0,
        output: {
          scoreLoopPath: out,
          decisionAction: "repair",
          requiredAction: "repair",
          requiredActionPassed: true,
          decisionCommandAvailable: true,
          decisionCommand: expect.stringContaining(`omega bench score-loop-dispatch ${out}`),
          checkPassed: true,
          summary: {
            decisionCommandAvailable: true,
            decisionCommand: expect.stringContaining(`omega bench score-loop-dispatch ${out}`)
          }
        }
      });
      const mismatchedNextCommand = await captureJson(writes, () => benchScoreLoopNextCommand([
        out,
        "--require-decision-action",
        "submission-dry-run",
        "--json"
      ]));
      expect(mismatchedNextCommand).toMatchObject({
        exitCode: 1,
        output: {
          decisionAction: "repair",
          requiredAction: "submission-dry-run",
          requiredActionPassed: false,
          checkPassed: false
        }
      });
      expect(JSON.stringify(result.output)).not.toContain("omega-secret-task-a-text");
      expect(JSON.stringify(result.output)).not.toContain("omega-secret-task-b-text");
      expect(JSON.stringify(result.output)).not.toContain(envFileSecret);
      expect(JSON.stringify(JSON.parse(await readFile(out, "utf8")))).not.toContain(envFileSecret);
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("drops inherited score-loop bridge retry controls for strict alpha parity", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-bridge-controls-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createOfficialEvidenceFixture(tmp, false, false, {
        agentKwargs: [
          "omega_timeout_recovery_max_turns=5",
          "omega_verification_retry_attempt_timeout_ms=70000"
        ]
      });
      const result = await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--preset",
        "leaderboard-top5",
        "--output-root",
        path.join(tmp, "next-runs"),
        "--run-id",
        "omega-bridge-controls",
        "--out",
        path.join(tmp, "score-loop.json"),
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expectStrictAlphaPlanningCommand(result.output.nextCommands.officialPlan);
      expectStrictAlphaPlanningCommand(result.output.nextCommands.officialPreflight);
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes a top-5 priority plan from score-loop evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-top5-priority-plan-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createOfficialEvidenceFixture(tmp, false);
      const scoreLoopOut = path.join(tmp, "score-loop.json");
      await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--preset",
        "leaderboard-top5",
        "--target-score",
        "0.83",
        "--out",
        scoreLoopOut,
        "--json"
      ]));

      const priorityOut = path.join(tmp, "top5-priority.json");
      const result = await captureJson(writes, () => benchTop5PriorityPlanCommand([
        scoreLoopOut,
        "--out",
        priorityOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        out: priorityOut,
        priorityPlan: {
          protocol: "omega-terminal-bench-top5-priority-plan/v0",
          scoreLoop: {
            planId: expect.any(String),
            path: scoreLoopOut,
            decisionAction: "repair"
          },
          firstMilestone: {
            id: "terminal-bench-top5-no-ui",
            uiDeferred: true
          },
          selectedPriority: {
            module: "verification-proof-quality",
            urgency: "critical"
          }
        },
        summary: {
          selectedModule: "verification-proof-quality",
          decisionAction: "repair",
          uiDeferred: true
        }
      });
      expect(result.output.priorityPlan.nextActions[0]).toContain("verification-proof-quality");
      expect(JSON.parse(await readFile(priorityOut, "utf8"))).toMatchObject({
        protocol: "omega-terminal-bench-top5-priority-plan/v0",
        selectedPriority: {
          module: "verification-proof-quality"
        }
      });
      expect(JSON.stringify(result.output)).not.toContain("omega-secret-task-a-text");
      expect(JSON.stringify(result.output)).not.toContain("omega-secret-task-b-text");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("dry-runs the selected top-5 priority command into a receipt", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-top5-priority-run-next-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createOfficialEvidenceFixture(tmp, false);
      const scoreLoopOut = path.join(tmp, "score-loop.json");
      await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--preset",
        "leaderboard-top5",
        "--target-score",
        "0.83",
        "--out",
        scoreLoopOut,
        "--json"
      ]));

      const priorityOut = path.join(tmp, "top5-priority.json");
      const priorityResult = await captureJson(writes, () => benchTop5PriorityPlanCommand([
        scoreLoopOut,
        "--out",
        priorityOut,
        "--json"
      ]));
      const selectedModule = priorityResult.output.priorityPlan.selectedPriority.module;
      const selectedPriorityId = priorityResult.output.priorityPlan.selectedPriority.id;
      const receiptOut = path.join(tmp, "top5-priority-run-next.receipt.json");
      const result = await captureJson(writes, () => benchTop5PriorityRunNextCommand([
        priorityOut,
        "--require-module",
        selectedModule,
        "--require-priority-id",
        selectedPriorityId,
        "--out",
        receiptOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        priorityPlanPath: priorityOut,
        priorityPlanId: priorityResult.output.priorityPlan.planId,
        scoreLoopPlanId: priorityResult.output.priorityPlan.scoreLoop.planId,
        scoreLoopFingerprint: priorityResult.output.priorityPlan.scoreLoop.fingerprint,
        selectedModule,
        selectedPriorityId,
        requiredModule: selectedModule,
        requiredModulePassed: true,
        requiredPriorityId: selectedPriorityId,
        requiredPriorityIdPassed: true,
        nextCommandAvailable: true,
        nextCommandRecommended: true,
        executable: "omega",
        executionMode: "dry-run",
        checkPassed: true,
        out: receiptOut,
        receipt: {
          protocol: "omega-terminal-bench-top5-priority-run-next/v0",
          priorityPlan: {
            planId: priorityResult.output.priorityPlan.planId,
            fingerprint: priorityResult.output.priorityPlan.fingerprint,
            path: priorityOut
          },
          scoreLoop: {
            planId: priorityResult.output.priorityPlan.scoreLoop.planId,
            fingerprint: priorityResult.output.priorityPlan.scoreLoop.fingerprint,
            path: scoreLoopOut
          },
          selectedPriority: {
            module: selectedModule,
            requiredModule: selectedModule,
            requiredModulePassed: true,
            requiredPriorityId: selectedPriorityId,
            requiredPriorityIdPassed: true
          },
          command: {
            commandAvailable: true,
            commandRecommended: true,
            executable: "omega"
          },
          execution: {
            mode: "dry-run",
            status: "ready",
            executed: false
          },
          integrity: {
            rawOutputStored: false,
            promotionAllowed: false
          },
          metadata: {
            command: "bench top5-priority-run-next",
            out: receiptOut
          }
        }
      });
      expect(result.output.argv[0]).toBe("omega");
      expect(result.output.nextCommand).toBe(priorityResult.output.priorityPlan.nextCommand);
      expect(JSON.parse(await readFile(receiptOut, "utf8"))).toMatchObject({
        protocol: "omega-terminal-bench-top5-priority-run-next/v0",
        priorityPlan: {
          path: priorityOut
        },
        command: {
          argv: result.output.argv
        }
      });

      const omegaCliPath = path.join(tmp, "fake-omega-cli.mjs");
      await writeFile(
        omegaCliPath,
        [
          "#!/usr/bin/env node",
          "const step = process.argv.slice(2).join(' ');",
          "console.log(`omega-secret-top5-run-next raw terminal log ${step}`);",
          "process.exit(7);"
        ].join("\n"),
        { mode: 0o755 }
      );
      const executeReceiptOut = path.join(tmp, "top5-priority-run-next.execute.receipt.json");
      const executed = await captureJson(writes, () => benchTop5PriorityRunNextCommand([
        priorityOut,
        "--require-module",
        selectedModule,
        "--require-priority-id",
        selectedPriorityId,
        "--execute",
        "--omega-cli",
        omegaCliPath,
        "--out",
        executeReceiptOut,
        "--json"
      ]));

      expect(executed.exitCode).toBe(7);
      expect(executed.output).toMatchObject({
        executionMode: "execute",
        executed: true,
        exitCode: 7,
        omegaCliPath,
        receipt: {
          execution: {
            mode: "execute",
            status: "failed",
            executed: true,
            exitCode: 7
          },
          metadata: {
            omegaCliPath
          }
        }
      });
      const executedReceipt = JSON.parse(await readFile(executeReceiptOut, "utf8")) as any;
      expect(executedReceipt.execution.stdout).toMatchObject({ stored: false });
      const executedReceiptJson = JSON.stringify(executedReceipt);
      expect(executedReceiptJson).not.toContain("omega-secret-top5-run-next");
      expect(executedReceiptJson).not.toContain("raw terminal log");

      const blocked = await captureJson(writes, () => benchTop5PriorityRunNextCommand([
        priorityOut,
        "--require-module",
        "submission-readiness",
        "--json"
      ]));
      expect(blocked.exitCode).toBe(1);
      expect(blocked.output).toMatchObject({
        requiredModule: "submission-readiness",
        requiredModulePassed: false,
        nextCommandAvailable: true,
        nextCommandRecommended: true,
        checkPassed: false,
        receipt: {
          execution: {
            status: "blocked"
          },
          selectedPriority: {
            module: selectedModule,
            requiredModule: "submission-readiness",
            requiredModulePassed: false
          }
        }
      });
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes a score ladder plan that broadens clean smoke evidence to the five-task pass@5 rung", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-ladder-plan-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createOfficialSmokeEvidenceFixture(tmp);
      const attemptFeedback = await createBridgeGapAttemptFeedbackFixture(writes, tmp, "smoke");
      const scoreLoopOut = path.join(tmp, "smoke.score-loop.json");
      await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--attempt-feedback",
        attemptFeedback.attemptFeedbackPath,
        "--preset",
        "leaderboard-top5",
        "--target-score",
        "0.85",
        "--runner-launcher",
        "uvx",
        "--out",
        scoreLoopOut,
        "--json"
      ]));

      const ladderOut = path.join(tmp, "score-ladder.json");
      const outputRoot = path.join(tmp, "ladder-runs");
      const omegaCliPath = path.join(tmp, "packages", "cli", "dist", "index.js");
      const result = await captureJson(writes, () => benchScoreLadderPlanCommand([
        scoreLoopOut,
        "--out",
        ladderOut,
        "--output-root",
        outputRoot,
        "--run-id-prefix",
        "omega smoke proof",
        "--model",
        "futureagi/omega-terminal",
        "--omega-api-key-env",
        "OPENAI_API_KEY",
        "--runner-env-file",
        ".env",
        "--omega-cli",
        omegaCliPath,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        out: ladderOut,
        ladderPlan: {
          protocol: "omega-terminal-bench-score-ladder-plan/v0",
          scoreLoop: {
            path: scoreLoopOut,
            strategy: {
              source: "default",
              recommendedStrategyIds: ["baseline-repair", "test-first", "spec-audit", "dependency-scout", "adversarial-verifier"]
            }
          },
          firstMilestone: {
            id: "terminal-bench-top5-no-ui",
            uiDeferred: true
          },
          decision: {
            action: "run-ladder-rung",
            status: "ready",
            selectedRungId: "public-5",
            broadenAllowed: true
          },
          metadata: {
            omegaCliPath
          }
        },
        summary: {
          ladderAction: "run-ladder-rung",
          selectedRungId: "public-5",
          uiDeferred: true
        },
        nextCommands: {
          officialPlan: expect.stringContaining("--n-tasks 5"),
          officialPreflight: expect.stringContaining("omega bench schedule-preflight"),
          officialRun: expect.stringContaining("--runner-env-file .env"),
          scoreLoop: expect.stringContaining("omega bench score-loop")
        }
      });
      expect(result.output.nextCommands.officialPlan).toContain("--n-attempts 5");
      expect(result.output.nextCommands.officialPlan).toContain("--omega-api-key-env OPENAI_API_KEY");
      expect(result.output.nextCommands.officialPlan).toContain("--runner-launcher uvx");
      expectStrictAlphaPlanningCommand(result.output.nextCommands.officialPlan);
      expect(result.output.nextCommands.officialPlan).not.toContain("omega_attempt_strategies=stale");
      expect(result.output.nextCommands.officialPreflight).toContain("--runner-launcher uvx");
      expectStrictAlphaPlanningCommand(result.output.nextCommands.officialPreflight);
      expect(result.output.nextCommands.officialGate).toContain("--preset public-subset");
      expect(result.output.nextCommands.scoreLoop).toContain(`--omega-cli ${omegaCliPath}`);
      expect(JSON.parse(await readFile(ladderOut, "utf8"))).toMatchObject({
        protocol: "omega-terminal-bench-score-ladder-plan/v0",
        scoreLoop: {
          strategy: {
            source: "default",
            recommendedStrategyIds: ["baseline-repair", "test-first", "spec-audit", "dependency-scout", "adversarial-verifier"]
          }
        },
        decision: {
          selectedRungId: "public-5"
        },
        metadata: {
          omegaCliPath
        }
      });
      expect(JSON.stringify(result.output)).not.toContain("omega-secret-smoke-task-text");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("dry-runs the selected score-ladder rung command chain", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-ladder-run-chain-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createOfficialSmokeEvidenceFixture(tmp);
      const attemptFeedback = await createBridgeGapAttemptFeedbackFixture(writes, tmp, "smoke-run-chain");
      const scoreLoopOut = path.join(tmp, "smoke.score-loop.json");
      await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--attempt-feedback",
        attemptFeedback.attemptFeedbackPath,
        "--preset",
        "leaderboard-top5",
        "--target-score",
        "0.85",
        "--out",
        scoreLoopOut,
        "--json"
      ]));
      const ladderOut = path.join(tmp, "score-ladder.json");
      await captureJson(writes, () => benchScoreLadderPlanCommand([
        scoreLoopOut,
        "--out",
        ladderOut,
        "--output-root",
        path.join(tmp, "ladder-runs"),
        "--run-id-prefix",
        "omega smoke proof",
        "--json"
      ]));
      const envFilePath = path.join(tmp, ".env");
      await writeFile(envFilePath, "OMEGA_MODEL_API_KEY=omega-secret-ladder-env\n", "utf8");
      const receiptOut = path.join(tmp, "score-ladder-run-chain.receipt.json");

      const result = await captureJson(writes, () => benchScoreLadderRunChainCommand([
        ladderOut,
        "--require-ladder-action",
        "run-ladder-rung",
        "--runner-env-file",
        envFilePath,
        "--out",
        receiptOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        ladderPlanPath: ladderOut,
        ladderAction: "run-ladder-rung",
        requiredActionPassed: true,
        executionMode: "dry-run",
        chainStatus: "ready",
        stepCount: 7,
        receipt: {
          protocol: "omega-terminal-bench-score-ladder-run-chain/v0",
          scoreLoop: {
            strategy: {
              source: "default",
              recommendedStrategyIds: ["baseline-repair", "test-first", "spec-audit", "dependency-scout", "adversarial-verifier"]
            }
          },
          decision: {
            action: "run-ladder-rung",
            requiredAction: "run-ladder-rung",
            requiredActionPassed: true,
            selectedRungId: "public-5"
          },
          chain: {
            mode: "dry-run",
            executed: false,
            status: "ready"
          },
          feedbackHandoff: {
            required: true,
            attemptFeedbackStepIndex: 0,
            attemptFeedbackStepStatus: "ready",
            attemptFeedbackStepExecuted: false,
            officialPlanStepIndex: 1,
            beforeOfficialPlan: true,
            officialPlanConsumesAttemptFeedback: true
          },
          integrity: {
            rawOutputStored: false,
            promotionAllowed: false
          }
        }
      });
      expect(result.output.steps.map((step: any) => step.id)).toEqual([
        "attempt-feedback",
        "official-plan",
        "official-preflight",
        "official-run",
        "official-gate",
        "dashboard",
        "score-loop"
      ]);
      const officialPreflightStep = result.output.steps.find((step: any) => step.id === "official-preflight");
      expect(officialPreflightStep.argv).toEqual(expect.arrayContaining(["--runner-env-file", envFilePath]));
      const officialRunStep = result.output.steps.find((step: any) => step.id === "official-run");
      expect(officialRunStep.argv).toEqual(expect.arrayContaining(["--runner-env-file", envFilePath]));
      const savedReceipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(savedReceipt.chain.steps.map((step: any) => step.id)).toEqual(result.output.steps.map((step: any) => step.id));
      expect(JSON.stringify(savedReceipt)).not.toContain("omega-secret-ladder-env");
      expect(JSON.stringify(savedReceipt)).not.toContain("omega-secret-smoke-task-text");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("executes bounded score-ladder chains and stores only output digests", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-ladder-run-chain-execute-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const omegaCliPath = path.join(tmp, "fake-omega-cli.cjs");
      await writeFile(
        omegaCliPath,
        [
          "#!/usr/bin/env node",
          "const step = process.argv.slice(2).join(' ');",
          "console.log(`omega-secret-ladder raw terminal log ${step}`);",
          "if (step.includes('official-run')) process.exit(9);",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      const fixture = await createOfficialSmokeEvidenceFixture(tmp);
      const attemptFeedback = await createBridgeGapAttemptFeedbackFixture(writes, tmp, "smoke-execute");
      const scoreLoopOut = path.join(tmp, "smoke.score-loop.json");
      await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--attempt-feedback",
        attemptFeedback.attemptFeedbackPath,
        "--preset",
        "leaderboard-top5",
        "--target-score",
        "0.85",
        "--out",
        scoreLoopOut,
        "--json"
      ]));
      const ladderOut = path.join(tmp, "score-ladder.json");
      await captureJson(writes, () => benchScoreLadderPlanCommand([
        scoreLoopOut,
        "--out",
        ladderOut,
        "--output-root",
        path.join(tmp, "ladder-runs"),
        "--run-id-prefix",
        "omega smoke proof",
        "--json"
      ]));
      const receiptOut = path.join(tmp, "score-ladder-run-chain-execute.receipt.json");

      const result = await captureJson(writes, () => benchScoreLadderRunChainCommand([
        ladderOut,
        "--require-ladder-action",
        "run-ladder-rung",
        "--max-steps",
        "4",
        "--execute",
        "--omega-cli",
        omegaCliPath,
        "--out",
        receiptOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.chainStatus).toBe("passed");
      expect(result.output.continuedAfterFailureStepIds).toEqual(["official-run"]);
      expect(result.output.blockingFailedStepId).toBeUndefined();
      expect(result.output.steps.map((step: any) => [step.id, step.status, step.executed, step.exitCode])).toEqual([
        ["attempt-feedback", "passed", true, 0],
        ["official-plan", "passed", true, 0],
        ["official-preflight", "passed", true, 0],
        ["official-run", "continued", true, 9]
      ]);
      const receipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(receipt.protocol).toBe("omega-terminal-bench-score-ladder-run-chain/v0");
      expect(receipt.metadata.omegaCliPath).toBe(omegaCliPath);
      expect(receipt.metadata.continuedAfterFailureStepIds).toEqual(["official-run"]);
      expect(receipt.feedbackHandoff).toMatchObject({
        required: true,
        attemptFeedbackStepIndex: 0,
        attemptFeedbackStepStatus: "passed",
        attemptFeedbackStepExecuted: true,
        officialPlanStepIndex: 1,
        beforeOfficialPlan: true,
        officialPlanConsumesAttemptFeedback: true
      });
      expect(receipt.chain.continuedAfterFailureStepIds).toEqual(["official-run"]);
      expect(receipt.chain.steps[0].stdout).toMatchObject({
        stored: false
      });
      expect(receipt.chain.steps[1].stdout).toMatchObject({
        stored: false
      });
      const receiptJson = JSON.stringify(receipt);
      expect(receiptJson).not.toContain("omega-secret-ladder");
      expect(receiptJson).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("stops score-ladder execution when the official preflight is blocked", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-ladder-preflight-blocked-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const omegaCliPath = path.join(tmp, "fake-omega-cli.mjs");
      await writeFile(
        omegaCliPath,
        [
          "#!/usr/bin/env node",
          "const step = process.argv.slice(2).join(' ');",
          "console.log(`omega-secret-preflight raw terminal log ${step}`);",
          "if (step.includes('schedule-preflight')) process.exit(5);",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      const fixture = await createOfficialSmokeEvidenceFixture(tmp);
      const attemptFeedback = await createBridgeGapAttemptFeedbackFixture(writes, tmp, "smoke-preflight-blocked");
      const scoreLoopOut = path.join(tmp, "smoke.score-loop.json");
      await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--attempt-feedback",
        attemptFeedback.attemptFeedbackPath,
        "--preset",
        "leaderboard-top5",
        "--target-score",
        "0.85",
        "--out",
        scoreLoopOut,
        "--json"
      ]));
      const ladderOut = path.join(tmp, "score-ladder.json");
      await captureJson(writes, () => benchScoreLadderPlanCommand([
        scoreLoopOut,
        "--out",
        ladderOut,
        "--output-root",
        path.join(tmp, "ladder-runs"),
        "--run-id-prefix",
        "omega smoke proof",
        "--json"
      ]));
      const envFilePath = path.join(tmp, ".env");
      await writeFile(envFilePath, "OMEGA_MODEL_API_KEY=omega-secret-preflight-env\n", "utf8");
      const receiptOut = path.join(tmp, "score-ladder-run-chain-preflight-blocked.receipt.json");

      const result = await captureJson(writes, () => benchScoreLadderRunChainCommand([
        ladderOut,
        "--require-ladder-action",
        "run-ladder-rung",
        "--runner-env-file",
        envFilePath,
        "--execute",
        "--omega-cli",
        omegaCliPath,
        "--out",
        receiptOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(5);
      expect(result.output.chainStatus).toBe("failed");
      expect(result.output.blockingFailedStepId).toBe("official-preflight");
      expect(result.output.continuedAfterFailureStepIds).toEqual([]);
      expect(result.output.steps.map((step: any) => [step.id, step.status, step.executed, step.exitCode])).toEqual([
        ["attempt-feedback", "passed", true, 0],
        ["official-plan", "passed", true, 0],
        ["official-preflight", "failed", true, 5],
        ["official-run", "skipped", false, undefined],
        ["official-gate", "skipped", false, undefined],
        ["dashboard", "skipped", false, undefined],
        ["score-loop", "skipped", false, undefined]
      ]);
      const receipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(receipt.chain).toMatchObject({
        status: "failed",
        failedStepId: "official-preflight"
      });
      expect(receipt.metadata.omegaCliPath).toBe(omegaCliPath);
      expect(receipt.chain.steps.find((step: any) => step.id === "official-run")).toMatchObject({
        status: "skipped",
        executed: false
      });
      const receiptJson = JSON.stringify(receipt);
      expect(receiptJson).not.toContain("omega-secret-preflight");
      expect(receiptJson).not.toContain("raw terminal log");
      expect(receiptJson).not.toContain("omega-secret-preflight-env");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs a score-ladder cycle and writes the next ladder plan from the generated score-loop", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-ladder-cycle-run-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const previousPath = process.env.PATH;
    const binDir = path.join(tmp, "bin");
    const omegaCliPath = path.join(binDir, "omega");

    try {
      const fixture = await createOfficialSmokeEvidenceFixture(tmp);
      const attemptFeedback = await createBridgeGapAttemptFeedbackFixture(writes, tmp, "cycle");
      const scoreLoopOut = path.join(tmp, "smoke.score-loop.json");
      await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--attempt-feedback",
        attemptFeedback.attemptFeedbackPath,
        "--preset",
        "leaderboard-top5",
        "--target-score",
        "0.85",
        "--out",
        scoreLoopOut,
        "--json"
      ]));
      const nextScoreLoopSource = path.join(tmp, "next-source.score-loop.json");
      await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--attempt-feedback",
        attemptFeedback.attemptFeedbackPath,
        "--preset",
        "leaderboard-top5",
        "--target-score",
        "0.85",
        "--out",
        nextScoreLoopSource,
        "--json"
      ]));
      const ladderOut = path.join(tmp, "score-ladder.json");
      await captureJson(writes, () => benchScoreLadderPlanCommand([
        scoreLoopOut,
        "--out",
        ladderOut,
        "--output-root",
        path.join(tmp, "ladder-runs"),
        "--run-id-prefix",
        "omega cycle proof",
        "--omega-cli",
        omegaCliPath,
        "--json"
      ]));
      await mkdir(binDir, { recursive: true });
      await writeFile(
        omegaCliPath,
        [
          "#!/usr/bin/env node",
          "const fs = require('node:fs');",
          `const nextScoreLoopSource = ${JSON.stringify(nextScoreLoopSource)};`,
          "const args = process.argv.slice(2);",
          "console.log(`omega-secret-ladder-cycle raw terminal log ${args.join(' ')}`);",
          "const outIndex = args.indexOf('--out');",
          "if (args[0] === 'bench' && args[1] === 'score-loop' && outIndex >= 0) {",
          "  fs.mkdirSync(require('node:path').dirname(args[outIndex + 1]), { recursive: true });",
          "  fs.copyFileSync(nextScoreLoopSource, args[outIndex + 1]);",
          "}",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ""}`;

      const chainReceiptOut = path.join(tmp, "score-ladder-run-chain.receipt.json");
      const nextLadderOut = path.join(tmp, "next.score-ladder.json");
      const receiptOut = path.join(tmp, "score-ladder-cycle-run.receipt.json");
      const result = await captureJson(writes, () => benchScoreLadderCycleRunCommand([
        ladderOut,
        "--chain-receipt-out",
        chainReceiptOut,
        "--next-ladder-out",
        nextLadderOut,
        "--execute",
        "--out",
        receiptOut,
        "--omega-cli",
        omegaCliPath,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        chainReceiptOut,
        nextLadderOut,
        receipt: {
          protocol: "omega-terminal-bench-score-ladder-cycle-run/v0",
          status: "passed",
          checkPassed: true,
          scoreLoop: {
            strategy: {
              source: "default",
              recommendedStrategyIds: ["baseline-repair", "test-first", "spec-audit", "dependency-scout", "adversarial-verifier"]
            }
          },
          chain: {
            receiptPath: chainReceiptOut,
            status: "passed",
            executed: true,
            stepCount: 7,
            feedbackHandoff: {
              required: true,
              attemptFeedbackStepIndex: 0,
              attemptFeedbackStepStatus: "passed",
              attemptFeedbackStepExecuted: true,
              officialPlanStepIndex: 1,
              beforeOfficialPlan: true,
              officialPlanConsumesAttemptFeedback: true
            }
          },
          reentry: {
            available: true,
            nextLadderOut,
            nextLadderCommand: expect.stringContaining(`--omega-cli ${omegaCliPath}`),
            nextLadderPlanId: expect.any(String),
            nextLadderAction: "run-ladder-rung"
          },
          integrity: {
            rawOutputStored: false,
            promotionAllowed: false
          }
        }
      });
      const chainReceipt = JSON.parse(await readFile(chainReceiptOut, "utf8")) as any;
      expect(chainReceipt.protocol).toBe("omega-terminal-bench-score-ladder-run-chain/v0");
      expect(chainReceipt.scoreLoop.strategy).toMatchObject({
        source: "default",
        recommendedStrategyIds: ["baseline-repair", "test-first", "spec-audit", "dependency-scout", "adversarial-verifier"]
      });
      expect(chainReceipt.feedbackHandoff).toMatchObject({
        required: true,
        attemptFeedbackStepIndex: 0,
        attemptFeedbackStepStatus: "passed",
        attemptFeedbackStepExecuted: true,
        officialPlanStepIndex: 1,
        beforeOfficialPlan: true,
        officialPlanConsumesAttemptFeedback: true
      });
      expect(chainReceipt.chain.durationMs).toEqual(expect.any(Number));
      expect(chainReceipt.chain.steps.map((step: any) => step.status)).toEqual([
        "passed",
        "passed",
        "passed",
        "passed",
        "passed",
        "passed",
        "passed"
      ]);
      expect(chainReceipt.chain.steps[0]).toMatchObject({
        startedAt: expect.any(String),
        endedAt: expect.any(String),
        durationMs: expect.any(Number)
      });
      const nextLadder = JSON.parse(await readFile(nextLadderOut, "utf8")) as any;
      expect(nextLadder).toMatchObject({
        protocol: "omega-terminal-bench-score-ladder-plan/v0",
        scoreLoop: {
          path: expect.stringContaining("omega-cycle-proof-public-5.score-loop.json"),
          strategy: {
            source: "default",
            recommendedStrategyIds: ["baseline-repair", "test-first", "spec-audit", "dependency-scout", "adversarial-verifier"]
          }
        },
        commands: {
          scoreLoop: expect.stringContaining(`--omega-cli ${omegaCliPath}`)
        },
        firstMilestone: {
          id: "terminal-bench-top5-no-ui",
          uiDeferred: true
        }
      });
      const receipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(JSON.stringify(receipt)).not.toContain("omega-secret-ladder-cycle");
      expect(JSON.stringify(chainReceipt)).not.toContain("omega-secret-ladder-cycle");
      expect(JSON.stringify(nextLadder)).not.toContain("omega-secret-smoke-task-text");
    } finally {
      process.env.PATH = previousPath;
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("continues score-ladder cycles after imported official-run failures to preserve repair evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-ladder-cycle-run-failed-import-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const previousPath = process.env.PATH;
    const binDir = path.join(tmp, "bin");

    try {
      const fixture = await createOfficialSmokeEvidenceFixture(tmp);
      const scoreLoopOut = path.join(tmp, "smoke.score-loop.json");
      await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--preset",
        "leaderboard-top5",
        "--target-score",
        "0.85",
        "--out",
        scoreLoopOut,
        "--json"
      ]));
      const nextScoreLoopSource = path.join(tmp, "next-source.score-loop.json");
      await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--preset",
        "leaderboard-top5",
        "--target-score",
        "0.85",
        "--out",
        nextScoreLoopSource,
        "--json"
      ]));
      const ladderOut = path.join(tmp, "score-ladder.json");
      await captureJson(writes, () => benchScoreLadderPlanCommand([
        scoreLoopOut,
        "--out",
        ladderOut,
        "--output-root",
        path.join(tmp, "ladder-runs"),
        "--run-id-prefix",
        "omega cycle failed import",
        "--json"
      ]));
      await mkdir(binDir, { recursive: true });
      await writeFile(
        path.join(binDir, "omega"),
        [
          "#!/usr/bin/env node",
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          `const nextScoreLoopSource = ${JSON.stringify(nextScoreLoopSource)};`,
          "const args = process.argv.slice(2);",
          "console.log(`omega-secret-ladder-cycle-failed raw terminal log ${args.join(' ')}`);",
          "const outIndex = args.indexOf('--out');",
          "if (args[0] === 'bench' && args[1] === 'score-loop' && outIndex >= 0) {",
          "  fs.mkdirSync(path.dirname(args[outIndex + 1]), { recursive: true });",
          "  fs.copyFileSync(nextScoreLoopSource, args[outIndex + 1]);",
          "}",
          "if (args[0] === 'bench' && args[1] === 'official-run') process.exit(9);",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ""}`;

      const chainReceiptOut = path.join(tmp, "score-ladder-run-chain.receipt.json");
      const nextLadderOut = path.join(tmp, "next.score-ladder.json");
      const receiptOut = path.join(tmp, "score-ladder-cycle-run.receipt.json");
      const result = await captureJson(writes, () => benchScoreLadderCycleRunCommand([
        ladderOut,
        "--chain-receipt-out",
        chainReceiptOut,
        "--next-ladder-out",
        nextLadderOut,
        "--execute",
        "--out",
        receiptOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.receipt).toMatchObject({
        protocol: "omega-terminal-bench-score-ladder-cycle-run/v0",
        status: "passed",
        chain: {
          status: "passed",
          continuedAfterFailureStepIds: ["official-run"]
        },
        blockers: [],
        reentry: {
          nextLadderOut,
          nextLadderPlanId: expect.any(String)
        }
      });
      const chainReceipt = JSON.parse(await readFile(chainReceiptOut, "utf8")) as any;
      expect(chainReceipt.chain.steps.map((step: any) => [step.id, step.status, step.executed, step.exitCode])).toEqual([
        ["attempt-feedback", "passed", true, 0],
        ["official-plan", "passed", true, 0],
        ["official-preflight", "passed", true, 0],
        ["official-run", "continued", true, 9],
        ["official-gate", "passed", true, 0],
        ["dashboard", "passed", true, 0],
        ["score-loop", "passed", true, 0]
      ]);
      expect(chainReceipt.metadata.continuedAfterFailureStepIds).toEqual(["official-run"]);
      expect(chainReceipt.chain.continuedAfterFailureStepIds).toEqual(["official-run"]);
      await expect(readFile(nextLadderOut, "utf8")).resolves.toContain("omega-terminal-bench-score-ladder-plan/v0");
      expect(JSON.stringify(chainReceipt)).not.toContain("omega-secret-ladder-cycle-failed");
    } finally {
      process.env.PATH = previousPath;
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("selects submission-package for clean leaderboard-compatible score-loop decisions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-submission-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createLeaderboardTop5EvidenceFixture(tmp, 0.9, true);
      const out = path.join(tmp, "score-loop.json");
      const outputRoot = path.join(tmp, "submission");
      const result = await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--preset",
        "leaderboard-top5",
        "--target-score",
        "0.83",
        "--output-root",
        outputRoot,
        "--run-id",
        "omega leaderboard final",
        "--out",
        out,
        "--json"
      ]));

      const submissionPackagePath = path.join(outputRoot, "omega-leaderboard-final.submission-package.json");
      const submissionMaterializationPath = path.join(outputRoot, "omega-leaderboard-final.submission-materialization.json");
      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        plan: {
          decision: {
            action: "submission-dry-run",
            readyForSubmissionDryRun: true
          },
          commands: {
            submissionPackage: expect.stringContaining("omega bench submission-package"),
            decisionCommand: expect.stringContaining("omega bench submission-package")
          }
        },
        summary: {
          decisionAction: "submission-dry-run",
          decisionCommandAvailable: true,
          decisionCommand: expect.stringContaining("omega bench submission-package")
        },
        nextCommands: {
          submissionPackage: expect.stringContaining(submissionPackagePath),
          submissionTransport: expect.stringContaining(submissionMaterializationPath),
          submissionRemote: expect.stringContaining(submissionMaterializationPath)
        }
      });
      expect(result.output.nextCommands.submissionPackage).toContain(`--materialization-out ${submissionMaterializationPath}`);
      expect(result.output.nextCommands.submissionPackage).toContain("--materialize");
      expect(result.output.nextCommands.submissionPackage).toContain("--public-required-only");
      expect(result.output.nextCommands.submissionTransport).toContain("omega bench submission-transport");
      expect(result.output.nextCommands.submissionRemote).toContain("omega bench submission-remote");

      const next = await captureJson(writes, () => benchScoreLoopNextCommand([
        out,
        "--require-decision-action",
        "submission-dry-run",
        "--check",
        "--json"
      ]));
      expect(next).toMatchObject({
        exitCode: 0,
        output: {
          decisionAction: "submission-dry-run",
          requiredAction: "submission-dry-run",
          decisionCommandAvailable: true,
          decisionCommand: expect.stringContaining("omega bench submission-package"),
          checkPassed: true
        }
      });
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("selects score-loop-cycle-run for clean public-subset broadening decisions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-broaden-chain-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createOfficialEvidenceFixture(tmp, true, false, {
        allResolved: true,
        includeExecutedCommand: true
      });
      const out = path.join(tmp, "score-loop.json");
      const outputRoot = path.join(tmp, "broaden");
      const envFilePath = path.join(tmp, "terminal-bench.env");
      const omegaCliPath = path.join(tmp, "packages", "cli", "dist", "index.js");
      await writeFile(envFilePath, "OMEGA_MODEL_API_KEY=test\n", "utf8");
      const result = await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        fixture.evidencePath,
        "--preset",
        "public-subset",
        "--target-score",
        "1",
        "--output-root",
        outputRoot,
        "--run-id",
        "omega-broaden-public",
        "--runner-env-file",
        envFilePath,
        "--omega-cli",
        omegaCliPath,
        "--out",
        out,
        "--json"
      ]));

      const runChainReceiptPath = path.join(outputRoot, "omega-broaden-public.score-loop-run-chain.receipt.json");
      const cyclePlanPath = path.join(outputRoot, "omega-broaden-public.score-loop-cycle.json");
      const cycleRunReceiptPath = path.join(outputRoot, "omega-broaden-public.score-loop-cycle-run.receipt.json");
      const nextScoreLoopPath = path.join(outputRoot, "omega-broaden-public.score-loop.json");
      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        plan: {
          target: {
            presetId: "public-subset",
            metric: "accuracy",
            requiredScore: 1
          },
          decision: {
            action: "broaden-public-subset",
            readyForBroaderRun: true,
            readyForSubmissionDryRun: false
          },
          commands: {
            scoreLoopRunChain: expect.stringContaining("omega bench score-loop-run-chain"),
            scoreLoopCycle: expect.stringContaining("omega bench score-loop-cycle"),
            scoreLoopCycleRun: expect.stringContaining("omega bench score-loop-cycle-run"),
            decisionCommand: expect.stringContaining("omega bench score-loop-cycle-run")
          }
        },
        summary: {
          decisionAction: "broaden-public-subset",
          decisionCommandAvailable: true,
          decisionCommand: expect.stringContaining("omega bench score-loop-cycle-run")
        },
        nextCommands: {
          scoreLoopRunChain: expect.stringContaining(runChainReceiptPath),
          scoreLoopCycle: expect.stringContaining(cyclePlanPath),
          scoreLoopCycleRun: expect.stringContaining(cycleRunReceiptPath)
        }
      });
      expect(result.output.plan.commands.decisionCommand).toBe(result.output.plan.commands.scoreLoopCycleRun);
      expect(result.output.nextCommands.scoreLoopRunChain).toContain(out);
      expect(result.output.nextCommands.scoreLoopRunChain).toContain(`--runner-env-file ${envFilePath}`);
      expect(result.output.nextCommands.scoreLoopRunChain).toContain(`--omega-cli ${omegaCliPath}`);
      expect(result.output.nextCommands.scoreLoopRunChain).not.toContain("schedule-preflight");
      expect(result.output.nextCommands.scoreLoopCycle).toContain(`--chain-receipt-out ${runChainReceiptPath}`);
      expect(result.output.nextCommands.scoreLoopCycle).toContain(`--next-score-loop-out ${nextScoreLoopPath}`);
      expect(result.output.nextCommands.scoreLoopCycle).toContain("--require-reentry");
      expect(result.output.nextCommands.scoreLoopCycleRun).toContain(`--chain-receipt-out ${runChainReceiptPath}`);
      expect(result.output.nextCommands.scoreLoopCycleRun).toContain(`--next-score-loop-out ${nextScoreLoopPath}`);
      expect(result.output.nextCommands.scoreLoopCycleRun).toContain(`--cycle-plan-out ${cyclePlanPath}`);
      expect(result.output.nextCommands.scoreLoopCycleRun).toContain("--require-reentry");

      const next = await captureJson(writes, () => benchScoreLoopNextCommand([
        out,
        "--require-decision-action",
        "broaden-public-subset",
        "--check",
        "--json"
      ]));
      expect(next).toMatchObject({
        exitCode: 0,
        output: {
          decisionAction: "broaden-public-subset",
          requiredActionPassed: true,
          decisionCommandAvailable: true,
          decisionCommand: expect.stringContaining("omega bench score-loop-cycle-run"),
          checkPassed: true
        }
      });

      const runNextReceiptOut = path.join(tmp, "score-loop-run-next.receipt.json");
      const runNext = await captureJson(writes, () => benchScoreLoopRunNextCommand([
        out,
        "--require-decision-action",
        "broaden-public-subset",
        "--out",
        runNextReceiptOut,
        "--json"
      ]));
      expect(runNext).toMatchObject({
        exitCode: 0,
        output: {
          out: runNextReceiptOut,
          decisionAction: "broaden-public-subset",
          requiredActionPassed: true,
          decisionCommandAvailable: true,
          executable: "omega",
          argv: expect.arrayContaining([
            "score-loop-cycle-run",
            "--require-reentry"
          ]),
          receipt: {
            protocol: "omega-terminal-bench-score-loop-run-next/v0",
            decision: {
              action: "broaden-public-subset",
              commandAvailable: true,
              command: expect.stringContaining("omega bench score-loop-cycle-run")
            },
            command: {
              executable: "omega",
              argv: expect.arrayContaining([
                "score-loop-cycle-run",
                "--require-reentry"
              ])
            },
            execution: {
              mode: "dry-run",
              executed: false,
              status: "ready"
            }
          }
        }
      });
      expect(JSON.parse(await readFile(runNextReceiptOut, "utf8"))).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-run-next/v0",
        decision: {
          action: "broaden-public-subset",
          command: expect.stringContaining("omega bench score-loop-cycle-run")
        },
        command: {
          argv: expect.arrayContaining(["--require-reentry"])
        }
      });

      const broadenChainReceiptOut = path.join(tmp, "score-loop-broaden-run-chain.receipt.json");
      const broadenChain = await captureJson(writes, () => benchScoreLoopRunChainCommand([
        out,
        "--require-decision-action",
        "broaden-public-subset",
        "--runner-env-file",
        envFilePath,
        "--out",
        broadenChainReceiptOut,
        "--json"
      ]));
      expect(broadenChain).toMatchObject({
        exitCode: 0,
        output: {
          decisionAction: "broaden-public-subset",
          chainStatus: "ready",
          stepCount: 7
        }
      });
      expect(broadenChain.output.steps.map((step: any) => step.id)).toEqual([
        "attempt-feedback",
        "official-plan",
        "official-preflight",
        "official-run",
        "official-import",
        "official-gate",
        "dashboard"
      ]);
      const attemptFeedbackStep = broadenChain.output.steps.find((step: any) => step.id === "attempt-feedback");
      const officialPlanStep = broadenChain.output.steps.find((step: any) => step.id === "official-plan");
      const producedAttemptFeedbackPath = attemptFeedbackStep.argv[attemptFeedbackStep.argv.indexOf("--out") + 1];
      expect(officialPlanStep.argv).toEqual(expect.arrayContaining([
        "--omega-attempt-feedback",
        producedAttemptFeedbackPath
      ]));
      const savedBroadenChain = JSON.parse(await readFile(broadenChainReceiptOut, "utf8")) as any;
      expect(savedBroadenChain.chain.steps.map((step: any) => step.id)).toEqual([
        "attempt-feedback",
        "official-plan",
        "official-preflight",
        "official-run",
        "official-import",
        "official-gate",
        "dashboard"
      ]);
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("filters score-loop next-command feedback paths to the latest evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-feedback-filter-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const stale = await createOfficialEvidenceFixture(path.join(tmp, "stale"));
      const latest = await createLeaderboardTop5EvidenceFixture(path.join(tmp, "latest"), 0.2);
      const staleFeedback = createTerminalBenchOfficialFailureFeedback({
        evidence: stale.evidence,
        evidencePath: stale.evidencePath,
        metadata: { source: "test", freshness: "stale" }
      });
      const latestFeedback = createTerminalBenchOfficialFailureFeedback({
        evidence: latest.evidence,
        evidencePath: latest.evidencePath,
        metadata: { source: "test", freshness: "latest" }
      });
      const staleFeedbackPath = path.join(tmp, "stale-feedback.json");
      const latestFeedbackPath = path.join(tmp, "latest-feedback.json");
      await writeFile(staleFeedbackPath, `${JSON.stringify(terminalBenchOfficialFailureFeedbackToJson(staleFeedback), null, 2)}\n`, "utf8");
      await writeFile(latestFeedbackPath, `${JSON.stringify(terminalBenchOfficialFailureFeedbackToJson(latestFeedback), null, 2)}\n`, "utf8");

      const staleOnly = await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        stale.evidencePath,
        "--official-evidence",
        latest.evidencePath,
        "--official-feedback",
        staleFeedbackPath,
        "--output-root",
        path.join(tmp, "stale-only-output"),
        "--out",
        path.join(tmp, "stale-only-score-loop.json"),
        "--json"
      ]));

      expect(staleOnly.exitCode).toBe(0);
      expect(staleOnly.output.plan.strategy.source).toBe("score-loop-task-focus");
      expect(staleOnly.output.plan.strategy.rationale).toMatchObject({
        source: "score-loop-task-focus",
        sourceRefs: {
          officialEvidenceIds: [latest.evidence.id],
          officialRunIds: [latest.evidence.metadata.runId]
        }
      });
      expect(staleOnly.output.summary.strategyRationaleSource).toBe("score-loop-task-focus");
      expect(staleOnly.output.plan.commands.repairCommands).toEqual([]);
      expect(staleOnly.output.nextCommands.attemptFeedback).toContain(`--official-evidence ${latest.evidencePath}`);
      expect(staleOnly.output.nextCommands.attemptFeedback).not.toContain(staleFeedbackPath);

      const mixed = await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        stale.evidencePath,
        "--official-evidence",
        latest.evidencePath,
        "--official-feedback",
        staleFeedbackPath,
        "--official-feedback",
        latestFeedbackPath,
        "--output-root",
        path.join(tmp, "mixed-output"),
        "--out",
        path.join(tmp, "mixed-score-loop.json"),
        "--json"
      ]));

      expect(mixed.exitCode).toBe(0);
      expect(mixed.output.plan.strategy.source).toBe("official-failure-feedback");
      expect(mixed.output.nextCommands.attemptFeedback).toContain(`--official-feedback ${latestFeedbackPath}`);
      expect(JSON.stringify(mixed.output.nextCommands)).not.toContain(staleFeedbackPath);
      expect(JSON.stringify(mixed.output.plan.commands)).not.toContain(staleFeedbackPath);

      const staleAttemptFeedbackPath = path.join(tmp, "stale-attempt-feedback.json");
      await writeFile(staleAttemptFeedbackPath, `${JSON.stringify({
        protocol: "omega-terminal-bench-attempt-strategy-feedback/v0",
        feedbackId: "tb-attempt-feedback-stale-source",
        fingerprint: "stale-attempt-feedback-fingerprint",
        createdAt: "2026-06-06T00:00:00.000Z",
        recommendedStrategyIds: ["dependency-scout"],
        metrics: {},
        findings: [],
        sourceRepairRunIds: [],
        sourceOfficialFailureFeedbackIds: [staleFeedback.feedbackId],
        sourceOfficialEvidenceIds: [stale.evidence.id],
        sourceOfficialRunIds: [latest.evidence.metadata.runId],
        sourcePatchCaptureIds: [],
        sourcePatchPolicyEvalIds: [],
        summary: "stale dependency scout"
      }, null, 2)}\n`, "utf8");

      const staleAttempt = await captureJson(writes, () => benchScoreLoopCommand([
        "--official-evidence",
        stale.evidencePath,
        "--official-evidence",
        latest.evidencePath,
        "--official-feedback",
        latestFeedbackPath,
        "--attempt-feedback",
        staleAttemptFeedbackPath,
        "--output-root",
        path.join(tmp, "stale-attempt-output"),
        "--out",
        path.join(tmp, "stale-attempt-score-loop.json"),
        "--json"
      ]));

      expect(staleAttempt.exitCode).toBe(0);
      expect(staleAttempt.output.plan.strategy.source).toBe("official-failure-feedback");
      expect(staleAttempt.output.plan.strategy.recommendedStrategyIds).not.toEqual(["dependency-scout"]);
      expect(staleAttempt.output.plan.metadata.ignoredAttemptFeedbackPath).toBe(staleAttemptFeedbackPath);
      expect(staleAttempt.output.nextCommands.attemptFeedback).toContain(`--official-feedback ${latestFeedbackPath}`);
      expect(staleAttempt.output.nextCommands.officialPlan).not.toContain(staleAttemptFeedbackPath);
      expect(staleAttempt.output.nextCommands.officialPlan).toContain(".attempt-feedback.json");

      const malformedAttemptFeedbackPath = path.join(tmp, "malformed-attempt-feedback.json");
      await writeFile(malformedAttemptFeedbackPath, `${JSON.stringify({
        protocol: "omega-terminal-bench-attempt-strategy-feedback/v0",
        feedbackId: "tb-attempt-feedback-malformed-source",
        fingerprint: "malformed-attempt-feedback-fingerprint",
        createdAt: "2026-06-06T00:00:00.000Z",
        recommendedStrategyIds: ["dependency-scout"],
        metrics: {},
        findings: [],
        sourceRepairRunIds: [],
        sourceOfficialFailureFeedbackIds: [],
        sourceOfficialEvidenceIds: "not-an-array",
        sourcePatchCaptureIds: [],
        sourcePatchPolicyEvalIds: [],
        summary: "malformed source"
      }, null, 2)}\n`, "utf8");
      await expect(benchScoreLoopCommand([
        "--official-evidence",
        latest.evidencePath,
        "--attempt-feedback",
        malformedAttemptFeedbackPath,
        "--json"
      ])).rejects.toThrow("sourceOfficialEvidenceIds");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("converts a score-loop repair queue into a delegated-work dispatch plan", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-dispatch-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const out = path.join(tmp, "dispatch-plan.json");
      const dispatchPlanWithTeamMemoryOut = path.join(tmp, "dispatch-plan.with-team-memory.json");
      const repairChainReceiptOut = path.join(tmp, "dispatch-plan.repair-chain.receipt.json");
      const workerPoolEvalOut = path.join(tmp, "dispatch-plan.worker-pool.eval.json");
      const workerPoolWithTeamMemoryCompareOut = path.join(tmp, "dispatch-plan.worker-pool.eval.compare.with-team-memory.json");
      const mailboxStore = path.join(tmp, "agent-mailboxes.json");
      const delegatedWorkStore = path.join(tmp, "delegated-work.json");
      const envFilePath = path.join(tmp, "terminal-bench.env");
      await writeFile(scoreLoopPath, `${JSON.stringify(scoreLoopDispatchFixture(), null, 2)}\n`, "utf8");
      await writeFile(envFilePath, "OMEGA_MODEL_API_KEY=omega-secret-env-file-value\n", "utf8");

      const result = await captureJson(writes, () => benchScoreLoopDispatchCommand([
        scoreLoopPath,
        "--mailbox-store",
        mailboxStore,
        "--delegated-work-store",
        delegatedWorkStore,
        "--runner-env-file",
        envFilePath,
        "--out",
        out,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        out,
        dispatchPlanRecordId: "tb-score-loop-dispatch-tb-score-loop-cli-record",
        workerPoolId: "tb-score-loop-dispatch-tb-score-loop-cli-worker-pool",
        workerPoolReceiptId: "tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-receipt",
        workerPoolRecordId: "tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record",
        workerPoolEvalRecordId: "tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record-eval",
        workerPoolWithTeamMemoryRecordId: "tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record-with-team-memory",
        workerPoolWithTeamMemoryEvalRecordId: "tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record-eval-with-team-memory",
        dispatchPlanWithTeamMemorySessionId: "dispatch_tb-score-loop-cli_repair_queue-with-team-memory",
        dispatchPlanWithTeamMemoryOutPath: dispatchPlanWithTeamMemoryOut,
        repairChainReceiptOutPath: repairChainReceiptOut,
        teamOptimizationProfileId: "tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-team-optimization",
        teamOptimizationRecordId: "tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-team-optimization-record",
        teamOptimizationWithTeamMemoryProfileId: "tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-team-optimization-with-team-memory",
        teamOptimizationWithTeamMemoryRecordId: "tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-team-optimization-record-with-team-memory",
        teamOptimizationMemoryStorePath: ".omega/memory.json",
        teamOptimizationMemoryAgentId: "agent:terminal-bench-score-loop",
        workerPoolModel: "futureagi/omega-terminal",
        workerPoolApiKeyEnv: "OMEGA_MODEL_API_KEY",
        workerPoolSandboxRoot: ".",
        envFilePath,
        workerPoolEvalOutPath: workerPoolEvalOut,
        workerPoolWithTeamMemoryCompareOutPath: workerPoolWithTeamMemoryCompareOut,
        dispatchPlan: {
          protocol: "omega-delegated-work-dispatch-plan/v0",
          planId: "tb-score-loop-dispatch-tb-score-loop-cli",
          sessionId: "dispatch_tb-score-loop-cli_repair_queue",
          participants: expect.arrayContaining([
            expect.objectContaining({ endpoint: expect.objectContaining({ id: "agent:tbench-repair-a" }) }),
            expect.objectContaining({ endpoint: expect.objectContaining({ id: "agent:tbench-repair-b" }) }),
            expect.objectContaining({ endpoint: expect.objectContaining({ id: "agent:tbench-repair-c" }) })
          ]),
          workItems: [
            expect.objectContaining({
              workItemId: "tb-score-loop-tb-score-loop-cli-task-b",
              to: expect.objectContaining({ id: "agent:tbench-repair-a", kind: "agent" }),
              content: expect.stringContaining("Terminal-Bench score-loop repair item #1: task-b"),
              metadata: expect.objectContaining({
                taskId: "task-b",
                repairLane: "task-repair",
                benchmarkPrivate: true,
                promotionAllowed: false
              })
            }),
            expect.objectContaining({
              workItemId: "tb-score-loop-tb-score-loop-cli-task-a",
              to: expect.objectContaining({ id: "agent:tbench-repair-b", kind: "agent" }),
              metadata: expect.objectContaining({
                repairLane: "proof-repair"
              })
            })
          ]
        },
        summary: {
          workItems: 2,
          workers: 2
        },
        repairLanes: {
          lanes: ["proof-repair", "task-repair"],
          laneCounts: {
            "proof-repair": 1,
            "task-repair": 1
          },
          workerIdsByLane: {
            "proof-repair": ["agent:tbench-repair-b"],
            "task-repair": ["agent:tbench-repair-a"]
          },
          workItemIdsByLane: {
            "proof-repair": ["tb-score-loop-tb-score-loop-cli-task-a"],
            "task-repair": ["tb-score-loop-tb-score-loop-cli-task-b"]
          }
        },
        nextCommands: {
          dispatchPlan: expect.stringContaining("omega delegated-work dispatch-plan"),
          dispatchPlanWithTeamMemory: expect.stringContaining("omega delegated-work dispatch-plan"),
          workerPool: expect.stringContaining("omega delegated-work worker-pool"),
          workerPoolWithTeamMemory: expect.stringContaining("omega delegated-work worker-pool"),
          workerPoolWithTeamMemoryEval: expect.stringContaining("omega delegated-work worker-pool-eval"),
          workerPoolWithTeamMemoryCompare: expect.stringContaining("omega delegated-work worker-pool-eval-compare"),
          workerPoolEval: expect.stringContaining("omega delegated-work worker-pool-eval"),
          workerPoolOptimize: expect.stringContaining("omega delegated-work worker-pool-optimize"),
          teamOptimizationMemory: expect.stringContaining("omega delegated-work team-optimization-memory"),
          workerPoolWithTeamMemoryOptimize: expect.stringContaining("omega delegated-work worker-pool-optimize"),
          teamOptimizationMemoryWithTeamMemory: expect.stringContaining("omega delegated-work team-optimization-memory"),
          repairChain: expect.stringContaining("omega bench score-loop-repair-chain"),
          scoreLoopDispatchWithTeamMemory: expect.stringContaining("omega bench score-loop-dispatch"),
          attemptFeedback: expect.stringContaining("omega bench attempt-feedback"),
          officialPlan: expect.stringContaining("omega bench official-plan"),
          officialPreflight: expect.stringContaining("omega bench schedule-preflight"),
          officialRunPreview: expect.stringContaining("omega bench official-run"),
          officialRun: expect.stringContaining("omega bench official-run"),
          officialImport: expect.stringContaining("omega bench official-import"),
          officialGate: expect.stringContaining("omega bench official-gate"),
          dashboard: expect.stringContaining("omega bench dashboard")
        }
      });
      expect(result.output.nextCommands.dispatchPlan).toContain(out);
      expect(result.output.nextCommands.dispatchPlan).toContain(mailboxStore);
      expect(result.output.nextCommands.dispatchPlan).toContain(delegatedWorkStore);
      expect(result.output.nextCommands.dispatchPlan).toContain("--record-id tb-score-loop-dispatch-tb-score-loop-cli-record");
      expect(result.output.nextCommands.dispatchPlan).not.toContain("--team-optimization-memory latest");
      expect(result.output.nextCommands.dispatchPlanWithTeamMemory).toContain(dispatchPlanWithTeamMemoryOut);
      expect(result.output.nextCommands.dispatchPlanWithTeamMemory).toContain("--session-id dispatch_tb-score-loop-cli_repair_queue-with-team-memory");
      expect(result.output.nextCommands.dispatchPlanWithTeamMemory).toContain("--record-id tb-score-loop-dispatch-tb-score-loop-cli-record-with-team-memory");
      expect(result.output.nextCommands.dispatchPlanWithTeamMemory).toContain("--team-optimization-memory latest");
      expect(result.output.nextCommands.dispatchPlanWithTeamMemory).toContain("--memory-store .omega/memory.json");
      expect(result.output.nextCommands.workerPool).toContain("dispatch_tb-score-loop-cli_repair_queue");
      expect(result.output.nextCommands.workerPool).toContain("--native-code-worker");
      expect(result.output.nextCommands.workerPool).toContain("--model futureagi/omega-terminal");
      expect(result.output.nextCommands.workerPool).toContain("--api-key-env OMEGA_MODEL_API_KEY");
      expect(result.output.nextCommands.workerPool).toContain("--sandbox-root .");
      expect(result.output.nextCommands.workerPool).toContain("--plan-id tb-score-loop-dispatch-tb-score-loop-cli");
      expect(result.output.nextCommands.workerPool).toContain("--pool-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool");
      expect(result.output.nextCommands.workerPool).toContain("--receipt-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-receipt");
      expect(result.output.nextCommands.workerPool).toContain("--record-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record");
      expect(result.output.nextCommands.workerPool).toContain("--parallel");
      expect(result.output.nextCommands.workerPool).toContain("--include-mailbox-context");
      expect(result.output.nextCommands.workerPool).toContain("--capture-patch");
      expect(result.output.nextCommands.workerPool).toContain("--retry-failed");
      expect(result.output.nextCommands.workerPool).toContain("--max-retries 1");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("dispatch_tb-score-loop-cli_repair_queue-with-team-memory");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--team-optimization-memory latest");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--memory-store .omega/memory.json");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--pool-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-with-team-memory");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--receipt-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-receipt-with-team-memory");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--record-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record-with-team-memory");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--parallel");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--include-mailbox-context");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--capture-patch");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--retry-failed");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--max-retries 1");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryEval).toContain("tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record-with-team-memory");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryEval).toContain("--eval-record-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record-eval-with-team-memory");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryEval).toContain(delegatedWorkStore);
      expect(result.output.nextCommands.workerPoolWithTeamMemoryEval).toContain("--out");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryEval).toContain("dispatch-plan.worker-pool.eval.with-team-memory.json");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryCompare).toContain("omega delegated-work worker-pool-eval-compare");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryCompare).toContain(`--store ${delegatedWorkStore}`);
      expect(result.output.nextCommands.workerPoolWithTeamMemoryCompare).toContain("--baseline tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record-eval");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryCompare).toContain("--candidate tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record-eval-with-team-memory");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryCompare).toContain(`--out ${workerPoolWithTeamMemoryCompareOut}`);
      expect(result.output.nextCommands.workerPoolWithTeamMemoryCompare).toContain("--check");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryCompare).toContain("--require-improvement");
      expect(result.output.nextCommands.workerPoolEval).toContain("tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record");
      expect(result.output.nextCommands.workerPoolEval).toContain(delegatedWorkStore);
      expect(result.output.nextCommands.workerPoolEval).toContain(`--out ${workerPoolEvalOut}`);
      expect(result.output.nextCommands.workerPoolOptimize).toContain("--store");
      expect(result.output.nextCommands.workerPoolOptimize).toContain(delegatedWorkStore);
      expect(result.output.nextCommands.workerPoolOptimize).toContain("--eval-record-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record-eval");
      expect(result.output.nextCommands.workerPoolOptimize).toContain("--profile-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-team-optimization");
      expect(result.output.nextCommands.workerPoolOptimize).toContain("--profile-record-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-team-optimization-record");
      expect(result.output.nextCommands.workerPoolOptimize).toContain("--tag terminal-bench");
      expect(result.output.nextCommands.workerPoolOptimize).toContain("--tag score-loop");
      expect(result.output.nextCommands.workerPoolOptimize).toContain("--check");
      expect(result.output.nextCommands.teamOptimizationMemory).toContain("tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-team-optimization-record");
      expect(result.output.nextCommands.teamOptimizationMemory).toContain("--store");
      expect(result.output.nextCommands.teamOptimizationMemory).toContain(delegatedWorkStore);
      expect(result.output.nextCommands.teamOptimizationMemory).toContain("--memory-store .omega/memory.json");
      expect(result.output.nextCommands.teamOptimizationMemory).toContain("--agent-id agent:terminal-bench-score-loop");
      expect(result.output.nextCommands.teamOptimizationMemory).toContain("--tag dispatch-policy");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryOptimize).toContain("--eval-record-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-record-eval-with-team-memory");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryOptimize).toContain("--profile-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-team-optimization-with-team-memory");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryOptimize).toContain("--profile-record-id tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-team-optimization-record-with-team-memory");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryOptimize).toContain("--tag learned-worker-pool");
      expect(result.output.nextCommands.teamOptimizationMemoryWithTeamMemory).toContain("tb-score-loop-dispatch-tb-score-loop-cli-worker-pool-team-optimization-record-with-team-memory");
      expect(result.output.nextCommands.teamOptimizationMemoryWithTeamMemory).toContain("--tag learned-worker-pool");
      expect(result.output.nextCommands.teamOptimizationMemoryWithTeamMemory).toContain(`--promotion-compare ${workerPoolWithTeamMemoryCompareOut}`);
      expect(result.output.nextCommands.repairChain).toContain(dispatchPlanWithTeamMemoryOut.replace(".with-team-memory.json", ".json"));
      expect(result.output.nextCommands.repairChain).toContain(`--score-loop ${scoreLoopPath}`);
      expect(result.output.nextCommands.repairChain).toContain(`--mailbox-store ${mailboxStore}`);
      expect(result.output.nextCommands.repairChain).toContain(`--delegated-work-store ${delegatedWorkStore}`);
      expect(result.output.nextCommands.repairChain).toContain("--model futureagi/omega-terminal");
      expect(result.output.nextCommands.repairChain).toContain("--api-key-env OMEGA_MODEL_API_KEY");
      expect(result.output.nextCommands.repairChain).toContain("--include-learned-policy");
      expect(result.output.nextCommands.repairChain).toContain(`--worker-pool-eval-out ${workerPoolEvalOut}`);
      expect(result.output.nextCommands.repairChain).toContain(`--runner-env-file ${envFilePath}`);
      expect(result.output.nextCommands.repairChain).toContain(`--out ${repairChainReceiptOut}`);
      expect(result.output.nextCommands.scoreLoopDispatchWithTeamMemory).toContain(scoreLoopPath);
      expect(result.output.nextCommands.scoreLoopDispatchWithTeamMemory).toContain("--team-optimization-memory latest");
      expect(result.output.nextCommands.scoreLoopDispatchWithTeamMemory).toContain("--memory-store .omega/memory.json");
      expect(result.output.nextCommands.scoreLoopDispatchWithTeamMemory).toContain("--plan-id tb-score-loop-dispatch-tb-score-loop-cli");
      expect(result.output.nextCommands.scoreLoopDispatchWithTeamMemory).toContain("--session-id dispatch_tb-score-loop-cli_repair_queue-with-team-memory");
      expect(result.output.nextCommands.scoreLoopDispatchWithTeamMemory).toContain(`--runner-env-file ${envFilePath}`);
      expect(result.output.nextCommands.scoreLoopDispatchWithTeamMemory).toContain(`--out ${dispatchPlanWithTeamMemoryOut}`);
      expect(result.output.nextCommands.attemptFeedback).toContain("--delegated-work-store");
      expect(result.output.nextCommands.attemptFeedback).toContain(delegatedWorkStore);
      expect(result.output.nextCommands.attemptFeedback).not.toContain("stale-delegated-work.json");
      expect(result.output.nextCommands.officialPlan).toContain("--omega-attempt-feedback attempt-feedback.json");
      expect(result.output.nextCommands.officialPreflight).toContain("--out preflight.json");
      expect(result.output.nextCommands.officialPreflight).toContain(`--runner-env-file ${envFilePath}`);
      expect(result.output.nextCommands.officialRunPreview).toContain(`--runner-env-file ${envFilePath}`);
      expect(result.output.nextCommands.officialRun).toContain(`--runner-env-file ${envFilePath}`);
      expect(result.output.nextCommands.officialPlan).not.toContain("--runner-env-file");
      expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        metadata: expect.objectContaining({
          envFilePath
        }),
        workItems: expect.arrayContaining([
          expect.objectContaining({
            workItemId: "tb-score-loop-tb-score-loop-cli-task-b"
          })
        ])
      });
      expect(JSON.stringify(result.output)).not.toContain("omega-secret-task-text");
      expect(JSON.stringify(result.output)).not.toContain("solution.sh");
      expect(JSON.stringify(result.output)).not.toContain("raw terminal log");
      expect(JSON.stringify(result.output)).not.toContain("omega-secret-env-file-value");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("prints score-loop repair lanes in human dispatch output", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-dispatch-human-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      await writeFile(scoreLoopPath, `${JSON.stringify(scoreLoopDispatchFixture(), null, 2)}\n`, "utf8");

      const exitCode = await benchScoreLoopDispatchCommand([scoreLoopPath]);

      expect(exitCode).toBe(0);
      expect(writes.join("")).toContain("Repair lanes: proof-repair=1 -> agent:tbench-repair-b; task-repair=1 -> agent:tbench-repair-a");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("dry-runs a bounded score-loop repair chain from a dispatch plan", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-repair-chain-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const dispatchOut = path.join(tmp, "dispatch-plan.json");
      const receiptOut = path.join(tmp, "repair-chain.receipt.json");
      const mailboxStore = path.join(tmp, "agent-mailboxes.json");
      const delegatedWorkStore = path.join(tmp, "delegated-work.json");
      const memoryStore = path.join(tmp, "memory.json");
      const envFilePath = path.join(tmp, "terminal-bench.env");
      const omegaCliPath = path.join(tmp, "omega-cli.mjs");
      await writeFile(scoreLoopPath, `${JSON.stringify(scoreLoopDispatchFixture(), null, 2)}\n`, "utf8");
      await writeFile(envFilePath, "OMEGA_MODEL_API_KEY=omega-secret-repair-chain-env\n", "utf8");

      const dispatch = await captureJson(writes, () => benchScoreLoopDispatchCommand([
        scoreLoopPath,
        "--mailbox-store",
        mailboxStore,
        "--delegated-work-store",
        delegatedWorkStore,
        "--memory-store",
        memoryStore,
        "--runner-env-file",
        envFilePath,
        "--omega-cli",
        omegaCliPath,
        "--out",
        dispatchOut,
        "--json"
      ]));
      expect(dispatch.exitCode).toBe(0);
      expect(dispatch.output.nextCommands.repairChain).toContain("omega bench score-loop-repair-chain");
      expect(dispatch.output.nextCommands.repairChain).toContain("--include-learned-policy");
      expect(dispatch.output.nextCommands.repairChain).toContain(`--runner-env-file ${envFilePath}`);
      expect(dispatch.output.nextCommands.repairChain).toContain(`--omega-cli ${omegaCliPath}`);
      expect(dispatch.output.nextCommands.scoreLoopDispatchWithTeamMemory).toContain(`--omega-cli ${omegaCliPath}`);
      expect(dispatch.output.dispatchPlan.metadata.omegaCliPath).toBe(omegaCliPath);

      const result = await captureJson(writes, () => benchScoreLoopRepairChainCommand([
        dispatchOut,
        "--score-loop",
        scoreLoopPath,
        "--mailbox-store",
        mailboxStore,
        "--delegated-work-store",
        delegatedWorkStore,
        "--memory-store",
        memoryStore,
        "--runner-env-file",
        envFilePath,
        "--omega-cli",
        omegaCliPath,
        "--include-learned-policy",
        "--out",
        receiptOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        dispatchPlanPath: dispatchOut,
        scoreLoopPath,
        dispatchPlanId: "tb-score-loop-dispatch-tb-score-loop-cli",
        decisionAction: "repair",
        requiredActionPassed: true,
        includeLearnedPolicy: true,
        executionMode: "dry-run",
        chainStatus: "ready",
        stepCount: 12,
        receipt: {
          protocol: "omega-terminal-bench-score-loop-run-chain/v0",
          chain: {
            mode: "dry-run",
            status: "ready",
            executed: false
          },
          metadata: {
            command: "bench score-loop-repair-chain",
            includeLearnedPolicy: true,
            omegaCliPath
          },
          integrity: {
            rawOutputStored: false,
            promotionAllowed: false
          }
        }
      });
      expect(result.output.steps.map((step: any) => step.id)).toEqual([
        "repair-dispatch-plan",
        "repair-worker-pool",
        "repair-worker-pool-eval",
        "repair-worker-pool-optimize",
        "repair-team-optimization-memory",
        "repair-score-loop-dispatch-with-team-memory",
        "repair-dispatch-plan-with-team-memory",
        "repair-worker-pool-with-team-memory",
        "repair-worker-pool-with-team-memory-eval",
        "repair-worker-pool-with-team-memory-compare",
        "repair-worker-pool-with-team-memory-optimize",
        "repair-team-optimization-memory-with-team-memory"
      ]);
      const workerPoolStep = result.output.steps.find((step: any) => step.id === "repair-worker-pool");
      expect(workerPoolStep.argv).toEqual(expect.arrayContaining(["--runner-env-file", envFilePath]));
      const learnedWorkerPoolStep = result.output.steps.find((step: any) => step.id === "repair-worker-pool-with-team-memory");
      expect(learnedWorkerPoolStep.argv).toEqual(expect.arrayContaining(["--runner-env-file", envFilePath]));
      const savedReceipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(savedReceipt.chain.steps.map((step: any) => step.id)).toEqual(result.output.steps.map((step: any) => step.id));
      expect(result.output.nextCommands.repairCycleRun).toContain("omega bench score-loop-repair-cycle-run");
      expect(result.output.nextCommands.repairCycleRun).toContain(`--repair-chain-receipt ${receiptOut}`);
      expect(result.output.nextCommands.repairCycleRun).toContain(`--omega-cli ${omegaCliPath}`);
      expect(result.output.nextCommands.attemptFeedback).toContain(`--delegated-work-store ${delegatedWorkStore}`);
      expect(result.output.nextCommands.officialRun).toContain(`--runner-env-file ${envFilePath}`);
      expect(result.output.nextCommands.scoreLoop).toContain("omega bench score-loop");
      expect(result.output.nextCommands.scoreLoop).toContain(`--omega-cli ${omegaCliPath}`);
      expect(savedReceipt.metadata.nextCommands.repairCycleRun).toBe(result.output.nextCommands.repairCycleRun);
      expect(JSON.stringify(savedReceipt)).not.toContain("omega-secret-repair-chain-env");
      expect(JSON.stringify(savedReceipt)).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("turns a valid repair-chain receipt into a post-repair score-loop re-entry receipt", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-repair-cycle-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const dispatchOut = path.join(tmp, "dispatch-plan.json");
      const repairReceiptOut = path.join(tmp, "repair-chain.receipt.json");
      const repairCycleReceiptOut = path.join(tmp, "repair-cycle-run.receipt.json");
      const nextScoreLoopOut = path.join(tmp, "score-loop.after-repair.json");
      const delegatedWorkStore = path.join(tmp, "delegated-work.json");
      const envFilePath = path.join(tmp, "terminal-bench.env");
      const feedbackHint = "strategies=test-first;findings=official_unresolved_trial;metrics=unresolved=1";
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).metadata = {
        attemptFeedbackBridgeHint: feedbackHint,
        attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
      await writeFile(envFilePath, "OMEGA_MODEL_API_KEY=omega-secret-repair-cycle-env\n", "utf8");

      await captureJson(writes, () => benchScoreLoopDispatchCommand([
        scoreLoopPath,
        "--delegated-work-store",
        delegatedWorkStore,
        "--out",
        dispatchOut,
        "--json"
      ]));
      await captureJson(writes, () => benchScoreLoopRepairChainCommand([
        dispatchOut,
        "--score-loop",
        scoreLoopPath,
        "--delegated-work-store",
        delegatedWorkStore,
        "--runner-env-file",
        envFilePath,
        "--out",
        repairReceiptOut,
        "--json"
      ]));

      const result = await captureJson(writes, () => benchScoreLoopRepairCycleRunCommand([
        "--repair-chain-receipt",
        repairReceiptOut,
        "--score-loop",
        scoreLoopPath,
        "--delegated-work-store",
        delegatedWorkStore,
        "--runner-env-file",
        envFilePath,
        "--next-score-loop-out",
        nextScoreLoopOut,
        "--out",
        repairCycleReceiptOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.receipt).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-repair-cycle-run/v0",
        status: "ready",
        checkPassed: true,
        repairChain: {
          receiptPath: repairReceiptOut,
          valid: true,
          status: "ready"
        },
        strategy: {
          attemptFeedbackBridgeHint: feedbackHint,
          attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
        },
        reentry: {
          available: true,
          nextScoreLoopOut
        },
        integrity: {
          benchmarkPrivate: true,
          rawOutputStored: false,
          promotionAllowed: false
        }
      });
      expect(result.output.receipt.chain.steps.map((step: any) => step.id)).toEqual([
        "post-repair-attempt-feedback",
        "post-repair-official-plan",
        "post-repair-official-preflight",
        "post-repair-official-run",
        "post-repair-official-import",
        "post-repair-official-gate",
        "post-repair-dashboard",
        "post-repair-score-loop"
      ]);
      expect(result.output.nextCommands.attemptFeedback).toContain(`--delegated-work-store ${delegatedWorkStore}`);
      expect(result.output.nextCommands.officialRun).toContain(`--runner-env-file ${envFilePath}`);
      expect(result.output.nextCommands.scoreLoop).toBe(
        `omega bench score-loop --official-evidence evidence.json --official-feedback feedback.json --preset leaderboard-top5 --metric pass@5 --runner-env-file ${envFilePath} --out ${nextScoreLoopOut} --json`
      );
      expect(result.output.nextCommands.compare).toContain("omega bench score-loop-repair-cycle-compare");
      expect(result.output.nextCommands.compare).toContain(`--repair-cycle-run-receipt ${repairCycleReceiptOut}`);
      expect(result.output.nextCommands.compare).toContain(`--previous-score-loop ${scoreLoopPath}`);
      expect(result.output.nextCommands.compare).toContain(`--next-score-loop ${nextScoreLoopOut}`);
      const savedReceipt = JSON.parse(await readFile(repairCycleReceiptOut, "utf8")) as any;
      expect(savedReceipt.fingerprint).toBe(result.output.receipt.fingerprint);
      expect(savedReceipt.reentry.nextCommands.compare).toBe(result.output.nextCommands.compare);
      expect(JSON.stringify(savedReceipt)).not.toContain("omega-secret-repair-cycle-env");
      expect(JSON.stringify(savedReceipt)).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("executes post-repair score-loop re-entry and stores only output digests", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-repair-cycle-execute-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const omegaCliPath = path.join(tmp, "fake-omega-cli.cjs");
      await writeFile(
        omegaCliPath,
        [
          "#!/usr/bin/env node",
          "const fs = require('fs');",
          "const args = process.argv.slice(2);",
          "console.log(`omega-secret-repair-cycle raw terminal log ${args.join(' ')}`);",
          "const outIndex = args.indexOf('--out');",
          "if (args[0] === 'bench' && args[1] === 'score-loop' && outIndex >= 0) {",
          "  fs.writeFileSync(args[outIndex + 1], JSON.stringify({ planId: 'tb-score-loop-after-repair', fingerprint: 'after-repair-fingerprint' }));",
          "}",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const dispatchOut = path.join(tmp, "dispatch-plan.json");
      const repairReceiptOut = path.join(tmp, "repair-chain.receipt.json");
      const repairCycleReceiptOut = path.join(tmp, "repair-cycle-run.receipt.json");
      const nextScoreLoopOut = path.join(tmp, "score-loop.after-repair.json");
      await writeFile(scoreLoopPath, `${JSON.stringify(scoreLoopDispatchFixture(), null, 2)}\n`, "utf8");

      await captureJson(writes, () => benchScoreLoopDispatchCommand([
        scoreLoopPath,
        "--out",
        dispatchOut,
        "--json"
      ]));
      await captureJson(writes, () => benchScoreLoopRepairChainCommand([
        dispatchOut,
        "--score-loop",
        scoreLoopPath,
        "--out",
        repairReceiptOut,
        "--json"
      ]));

      const result = await captureJson(writes, () => benchScoreLoopRepairCycleRunCommand([
        "--repair-chain-receipt",
        repairReceiptOut,
        "--score-loop",
        scoreLoopPath,
        "--next-score-loop-out",
        nextScoreLoopOut,
        "--execute",
        "--omega-cli",
        omegaCliPath,
        "--out",
        repairCycleReceiptOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.receipt.status).toBe("passed");
      expect(result.output.receipt.reentry).toMatchObject({
        executed: true,
        nextScoreLoopPlanId: "tb-score-loop-after-repair",
        nextScoreLoopFingerprint: "after-repair-fingerprint"
      });
      expect(result.output.nextCommands.compare).toContain("omega bench score-loop-repair-cycle-compare");
      expect(result.output.nextCommands.compare).toContain(`--repair-cycle-run-receipt ${repairCycleReceiptOut}`);
      expect(result.output.nextCommands.compare).toContain(`--next-score-loop ${nextScoreLoopOut}`);
      expect(result.output.nextCommands.scoreLoop).toContain(`--omega-cli ${omegaCliPath}`);
      expect(result.output.receipt.chain.steps.every((step: any) => step.status === "passed")).toBe(true);
      const savedReceipt = JSON.parse(await readFile(repairCycleReceiptOut, "utf8")) as any;
      expect(savedReceipt.metadata.omegaCliPath).toBe(omegaCliPath);
      expect(savedReceipt.chain.steps[0].stdout).toMatchObject({ stored: false });
      expect(JSON.stringify(savedReceipt)).not.toContain("omega-secret-repair-cycle");
      expect(JSON.stringify(savedReceipt)).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("compares post-repair score-loop evidence and passes when the measured loop improves", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-repair-cycle-compare-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const previousScoreLoopPath = path.join(tmp, "score-loop.before.json");
      const nextScoreLoopPath = path.join(tmp, "score-loop.after.json");
      const repairCycleReceiptPath = path.join(tmp, "repair-cycle-run.receipt.json");
      const compareReceiptOut = path.join(tmp, "repair-cycle-compare.receipt.json");
      const previous = scoreLoopDispatchFixture();
      const next = scoreLoopDispatchFixture();
      const feedbackHint = "strategies=test-first;findings=official_unresolved_trial;metrics=unresolved=1";
      (previous as any).metadata = {
        attemptFeedbackBridgeHint: feedbackHint,
        attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
      };
      (next as any).metadata = {
        attemptFeedbackBridgeHint: feedbackHint,
        attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
      };
      (previous as any).target.requiredScore = 0.7;
      (next as any).planId = "tb-score-loop-after-repair";
      (next as any).fingerprint = "score-loop-after-repair-fingerprint";
      (next as any).target.requiredScore = 0.7;
      (next as any).runs = {
        ...(next as any).runs,
        count: 2,
        latestRunId: "tb-after-repair",
        previousRunId: "tb-latest",
        bestRunId: "tb-after-repair"
      };
      (next as any).scoring = {
        latestScore: 0.75,
        previousScore: 0.5,
        bestScore: 0.75,
        deltaFromPrevious: 0.25,
        metricAvailable: true
      };
      (next as any).latest = {
        ...(next as any).latest,
        resolvedTrials: 2,
        unresolvedTrials: 0,
        accuracy: 0.75,
        passAtK: { "5": 0.75 },
        bridgeVerificationPassed: 2,
        bridgeVerificationMissing: 0
      };
      (next as any).history = {
        ...(next as any).history,
        count: 2,
        bestRunId: "tb-after-repair",
        bestScore: 0.75,
        latestTrend: "improved",
        cleanRuns: 1,
        attentionRuns: 1,
        runs: []
      };
      (next as any).decision = {
        ...(next as any).decision,
        action: "broaden-public-subset",
        latestScoreMeetsTarget: true,
        bestCleanScore: 0.75,
        bestCleanScoreMeetsTarget: true,
        blockers: [],
        recommendations: ["Broaden the public subset after the repair improved measured pass@5."]
      };
      (next as any).taskFocus = {
        ...(next as any).taskFocus,
        unresolvedTaskIds: [],
        proofGapTaskIds: []
      };
      await writeFile(previousScoreLoopPath, `${JSON.stringify(previous, null, 2)}\n`, "utf8");
      await writeFile(nextScoreLoopPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await writeFile(repairCycleReceiptPath, `${JSON.stringify({
        protocol: "omega-terminal-bench-score-loop-repair-cycle-run/v0",
        id: "tb-score-loop-repair-cycle-run-test",
        fingerprint: "repair-cycle-run-fingerprint",
        status: "ready",
        checkPassed: true,
        scoreLoop: {
          path: previousScoreLoopPath,
          planId: "tb-score-loop-cli",
          fingerprint: "score-loop-cli-fingerprint"
        },
        reentry: {
          nextScoreLoopOut: nextScoreLoopPath,
          nextScoreLoopPlanId: "tb-score-loop-after-repair",
          nextScoreLoopFingerprint: "score-loop-after-repair-fingerprint"
        }
      }, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopRepairCycleCompareCommand([
        "--repair-cycle-run-receipt",
        repairCycleReceiptPath,
        "--previous-score-loop",
        previousScoreLoopPath,
        "--next-score-loop",
        nextScoreLoopPath,
        "--out",
        compareReceiptOut,
        "--check",
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.summary).toMatchObject({
        status: "improved",
        previousScore: 0.5,
        nextScore: 0.75,
        checkPassed: true,
        nextDecisionAction: "broaden-public-subset"
      });
      expect(result.output.summary.scoreDelta).toBeCloseTo(0.25);
      expect(result.output.summary.bestScoreDelta).toBeCloseTo(0.25);
      expect(result.output.summary.blockerDelta).toBe(-1);
      expect(result.output.summary.unresolvedDelta).toBe(-1);
      expect(result.output.summary.proofGapDelta).toBe(-2);
      expect(result.output.receipt).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-repair-cycle-compare/v0",
        checkPassed: true,
        previousScoreLoop: {
          strategy: {
            attemptFeedbackBridgeHint: feedbackHint
          }
        },
        nextScoreLoop: {
          strategy: {
            attemptFeedbackBridgeHint: feedbackHint
          }
        },
        comparison: {
          status: "improved",
          targetMetBefore: false,
          targetMetAfter: true,
          reasons: []
        },
        integrity: {
          benchmarkPrivate: true,
          rawOutputStored: false,
          promotionAllowed: false
        }
      });
      expect(result.output.nextCommands.scoreLoopNext).toContain("omega bench score-loop-next");
      const savedReceipt = JSON.parse(await readFile(compareReceiptOut, "utf8")) as any;
      expect(savedReceipt.fingerprint).toBe(result.output.receipt.fingerprint);
      expect(JSON.stringify(savedReceipt)).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails compare checks when unchanged post-repair evidence remains below target", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-repair-cycle-unchanged-below-target-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const previousScoreLoopPath = path.join(tmp, "score-loop.before.json");
      const nextScoreLoopPath = path.join(tmp, "score-loop.after.json");
      const repairCycleReceiptPath = path.join(tmp, "repair-cycle-run.receipt.json");
      const compareReceiptOut = path.join(tmp, "repair-cycle-compare.receipt.json");
      const previous = scoreLoopDispatchFixture();
      const next = scoreLoopDispatchFixture();
      (previous as any).target.requiredScore = 0.7;
      (next as any).planId = "tb-score-loop-after-unchanged-repair";
      (next as any).fingerprint = "score-loop-after-unchanged-repair-fingerprint";
      (next as any).target.requiredScore = 0.7;
      await writeFile(previousScoreLoopPath, `${JSON.stringify(previous, null, 2)}\n`, "utf8");
      await writeFile(nextScoreLoopPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await writeFile(repairCycleReceiptPath, `${JSON.stringify({
        protocol: "omega-terminal-bench-score-loop-repair-cycle-run/v0",
        id: "tb-score-loop-repair-cycle-run-unchanged-test",
        fingerprint: "repair-cycle-run-unchanged-fingerprint",
        status: "ready",
        checkPassed: true,
        scoreLoop: {
          path: previousScoreLoopPath,
          planId: "tb-score-loop-cli",
          fingerprint: "score-loop-cli-fingerprint"
        },
        reentry: {
          nextScoreLoopOut: nextScoreLoopPath,
          nextScoreLoopPlanId: "tb-score-loop-after-unchanged-repair",
          nextScoreLoopFingerprint: "score-loop-after-unchanged-repair-fingerprint"
        }
      }, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopRepairCycleCompareCommand([
        "--repair-cycle-run-receipt",
        repairCycleReceiptPath,
        "--previous-score-loop",
        previousScoreLoopPath,
        "--next-score-loop",
        nextScoreLoopPath,
        "--out",
        compareReceiptOut,
        "--check",
        "--json"
      ]));

      expect(result.exitCode).toBe(1);
      expect(result.output.summary).toMatchObject({
        status: "unchanged",
        previousScore: 0.5,
        nextScore: 0.5,
        scoreDelta: 0,
        bestScoreDelta: 0,
        checkPassed: false
      });
      expect(result.output.receipt).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-repair-cycle-compare/v0",
        checkPassed: false,
        comparison: {
          status: "unchanged",
          targetMetBefore: false,
          targetMetAfter: false,
          reasons: [
            "repair-cycle compare is unchanged and the next score-loop has not met the required target"
          ]
        }
      });
      const savedReceipt = JSON.parse(await readFile(compareReceiptOut, "utf8")) as any;
      expect(savedReceipt.checkPassed).toBe(false);
      expect(savedReceipt.comparison.reasons).toContain("repair-cycle compare is unchanged and the next score-loop has not met the required target");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("passes compare checks when unchanged post-repair evidence already meets target", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-repair-cycle-unchanged-at-target-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const previousScoreLoopPath = path.join(tmp, "score-loop.before.json");
      const nextScoreLoopPath = path.join(tmp, "score-loop.after.json");
      const repairCycleReceiptPath = path.join(tmp, "repair-cycle-run.receipt.json");
      const previous = scoreLoopDispatchFixture();
      const next = scoreLoopDispatchFixture();
      (previous as any).target.requiredScore = 0.5;
      (next as any).planId = "tb-score-loop-after-unchanged-at-target";
      (next as any).fingerprint = "score-loop-after-unchanged-at-target-fingerprint";
      (next as any).target.requiredScore = 0.5;
      await writeFile(previousScoreLoopPath, `${JSON.stringify(previous, null, 2)}\n`, "utf8");
      await writeFile(nextScoreLoopPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await writeFile(repairCycleReceiptPath, `${JSON.stringify({
        protocol: "omega-terminal-bench-score-loop-repair-cycle-run/v0",
        id: "tb-score-loop-repair-cycle-run-unchanged-at-target-test",
        fingerprint: "repair-cycle-run-unchanged-at-target-fingerprint",
        status: "ready",
        checkPassed: true,
        scoreLoop: {
          path: previousScoreLoopPath,
          planId: "tb-score-loop-cli",
          fingerprint: "score-loop-cli-fingerprint"
        },
        reentry: {
          nextScoreLoopOut: nextScoreLoopPath,
          nextScoreLoopPlanId: "tb-score-loop-after-unchanged-at-target",
          nextScoreLoopFingerprint: "score-loop-after-unchanged-at-target-fingerprint"
        }
      }, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopRepairCycleCompareCommand([
        "--repair-cycle-run-receipt",
        repairCycleReceiptPath,
        "--previous-score-loop",
        previousScoreLoopPath,
        "--next-score-loop",
        nextScoreLoopPath,
        "--check",
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.summary).toMatchObject({
        status: "unchanged",
        previousScore: 0.5,
        nextScore: 0.5,
        scoreDelta: 0,
        bestScoreDelta: 0,
        checkPassed: true
      });
      expect(result.output.receipt).toMatchObject({
        checkPassed: true,
        comparison: {
          status: "unchanged",
          targetMetBefore: true,
          targetMetAfter: true,
          reasons: []
        }
      });
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails compare checks when post-repair score-loop evidence regresses", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-repair-cycle-regress-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const previousScoreLoopPath = path.join(tmp, "score-loop.before.json");
      const nextScoreLoopPath = path.join(tmp, "score-loop.after.json");
      const repairCycleReceiptPath = path.join(tmp, "repair-cycle-run.receipt.json");
      const previous = scoreLoopDispatchFixture();
      const next = scoreLoopDispatchFixture();
      (next as any).planId = "tb-score-loop-after-regression";
      (next as any).fingerprint = "score-loop-after-regression-fingerprint";
      (next as any).scoring = {
        latestScore: 0.25,
        previousScore: 0.5,
        bestScore: 0.5,
        deltaFromPrevious: -0.25,
        metricAvailable: true
      };
      (next as any).history = {
        ...(next as any).history,
        count: 2,
        bestScore: 0.5,
        latestTrend: "regressed"
      };
      await writeFile(previousScoreLoopPath, `${JSON.stringify(previous, null, 2)}\n`, "utf8");
      await writeFile(nextScoreLoopPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await writeFile(repairCycleReceiptPath, `${JSON.stringify({
        protocol: "omega-terminal-bench-score-loop-repair-cycle-run/v0",
        id: "tb-score-loop-repair-cycle-run-test",
        fingerprint: "repair-cycle-run-fingerprint",
        status: "ready",
        checkPassed: true,
        scoreLoop: {
          path: previousScoreLoopPath,
          planId: "tb-score-loop-cli",
          fingerprint: "score-loop-cli-fingerprint"
        },
        reentry: {
          nextScoreLoopOut: nextScoreLoopPath,
          nextScoreLoopPlanId: "tb-score-loop-after-regression",
          nextScoreLoopFingerprint: "score-loop-after-regression-fingerprint"
        }
      }, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopRepairCycleCompareCommand([
        "--repair-cycle-run-receipt",
        repairCycleReceiptPath,
        "--previous-score-loop",
        previousScoreLoopPath,
        "--next-score-loop",
        nextScoreLoopPath,
        "--check",
        "--json"
      ]));

      expect(result.exitCode).toBe(1);
      expect(result.output.summary).toMatchObject({
        status: "regressed",
        previousScore: 0.5,
        nextScore: 0.25,
        checkPassed: false
      });
      expect(result.output.summary.scoreDelta).toBeCloseTo(-0.25);
      expect(result.output.receipt.comparison.status).toBe("regressed");
      expect(result.output.receipt.checkPassed).toBe(false);
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("executes repair chains and stores only output digests", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-repair-chain-execute-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const omegaCliPath = path.join(tmp, "fake-omega-cli.mjs");
      await writeFile(
        omegaCliPath,
        [
          "#!/usr/bin/env node",
          "const step = process.argv.slice(2).join(' ');",
          "console.log(`omega-secret-repair-chain raw terminal log ${step}`);",
          "if (step.includes('worker-pool-eval')) process.exit(9);",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const dispatchOut = path.join(tmp, "dispatch-plan.json");
      const receiptOut = path.join(tmp, "repair-chain.receipt.json");
      await writeFile(scoreLoopPath, `${JSON.stringify(scoreLoopDispatchFixture(), null, 2)}\n`, "utf8");

      const dispatch = await captureJson(writes, () => benchScoreLoopDispatchCommand([
        scoreLoopPath,
        "--out",
        dispatchOut,
        "--json"
      ]));
      expect(dispatch.exitCode).toBe(0);

      const result = await captureJson(writes, () => benchScoreLoopRepairChainCommand([
        dispatchOut,
        "--score-loop",
        scoreLoopPath,
        "--max-steps",
        "4",
        "--execute",
        "--omega-cli",
        omegaCliPath,
        "--out",
        receiptOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(9);
      expect(result.output.chainStatus).toBe("failed");
      expect(result.output.steps.map((step: any) => [step.id, step.status, step.executed, step.exitCode])).toEqual([
        ["repair-dispatch-plan", "passed", true, 0],
        ["repair-worker-pool", "passed", true, 0],
        ["repair-worker-pool-eval", "failed", true, 9],
        ["repair-worker-pool-optimize", "skipped", false, undefined]
      ]);
      const receipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(receipt.metadata.omegaCliPath).toBe(omegaCliPath);
      expect(receipt.chain.durationMs).toEqual(expect.any(Number));
      expect(receipt.chain.steps[0]).toMatchObject({
        startedAt: expect.any(String),
        endedAt: expect.any(String),
        durationMs: expect.any(Number)
      });
      expect(receipt.chain.steps[0].stdout).toMatchObject({
        stored: false
      });
      expect(receipt.chain.steps[2].stdout).toMatchObject({
        stored: false
      });
      const receiptJson = JSON.stringify(receipt);
      expect(receiptJson).not.toContain("omega-secret-repair-chain");
      expect(receiptJson).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("routes non-repair score-loop decisions through score-loop-next while dispatch fails closed", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-next-nonrepair-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop-rerun.json");
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "rerun-feedback",
        blockers: ["latest run does not expose the requested metric pass@5"],
        recommendations: ["Generate attempt feedback and rerun the official public subset."]
      };
      (fixture as any).repairQueue = [];
      (fixture as any).commands = {
        ...(fixture as any).commands,
        decisionCommand: "omega bench attempt-feedback --official-evidence latest.json --out attempt-feedback.json --json"
      };
      (fixture as any).strategy.rationale.summary = "omega-secret-next private task instruction solution.sh raw terminal log";
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const next = await captureJson(writes, () => benchScoreLoopNextCommand([
        scoreLoopPath,
        "--require-decision-action",
        "rerun-feedback",
        "--check",
        "--json"
      ]));

      expect(next).toMatchObject({
        exitCode: 0,
        output: {
          decisionAction: "rerun-feedback",
          requiredActionPassed: true,
          decisionCommandAvailable: true,
          decisionCommand: "omega bench attempt-feedback --official-evidence latest.json --out attempt-feedback.json --json",
          strategy: {
            rationale: {
              summary: "[redacted-benchmark-private] [redacted-private-instruction] [redacted-solution-file] [redacted-raw-log]"
            }
          },
          checkPassed: true
        }
      });
      const nextJson = JSON.stringify(next.output);
      expect(nextJson).not.toContain("omega-secret");
      expect(nextJson).not.toContain("private task instruction");
      expect(nextJson).not.toContain("solution.sh");
      expect(nextJson).not.toContain("raw terminal log");
      await expect(benchScoreLoopDispatchCommand([
        scoreLoopPath,
        "--json"
      ])).rejects.toThrow("repair");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("dry-runs the controller-selected score-loop command with argv-safe parsing", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-run-next-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const dispatchOut = path.join(tmp, "dispatch plan.json");
      const receiptOut = path.join(tmp, "run-next-receipt.json");
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).commands = {
        ...(fixture as any).commands,
        decisionCommand: `omega bench score-loop-dispatch ${shellQuoteForTest(scoreLoopPath)} --out ${shellQuoteForTest(dispatchOut)} --json`
      };
      (fixture as any).strategy.rationale.summary = "omega-secret-run-next private task instruction solution.sh raw terminal log";
      (fixture as any).strategy.rationale.strategyRationales[0].summary = "omega-secret-rationale private task instruction solution.sh raw terminal log";
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopRunNextCommand([
        scoreLoopPath,
        "--require-decision-action",
        "repair",
        "--out",
        receiptOut,
        "--json"
      ]));

      expect(result).toMatchObject({
        exitCode: 0,
        output: {
          scoreLoopPath,
          decisionAction: "repair",
          requiredAction: "repair",
          requiredActionPassed: true,
          decisionCommandAvailable: true,
          executable: "omega",
          executionMode: "dry-run",
          strategy: {
            source: "attempt-feedback",
            recommendedStrategyIds: ["test-first"],
            strategyEnv: "test-first",
            rationaleSummary: "[redacted-benchmark-private] [redacted-private-instruction] [redacted-solution-file] [redacted-raw-log]",
            findingKinds: ["official_unresolved_trial"],
            findingCount: 1,
            causeCounts: {
              official_unresolved_trial: 1
            },
            strategyRationales: [
              expect.objectContaining({
                strategyId: "test-first",
                findingKinds: ["official_unresolved_trial"]
              })
            ],
            evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest/trials/task-b:b"],
            sourceRefs: {
              attemptFeedbackId: "tb-attempt-feedback-cli",
              officialEvidenceIds: ["tb-latest"],
              officialRunIds: ["omega-public-subset-latest"]
            }
          },
          checkPassed: true,
          out: receiptOut,
          receipt: {
            protocol: "omega-terminal-bench-score-loop-run-next/v0",
            scoreLoop: {
              planId: "tb-score-loop-cli",
              path: scoreLoopPath
            },
            strategy: {
              source: "attempt-feedback",
              recommendedStrategyIds: ["test-first"],
              strategyEnv: "test-first",
              rationaleSummary: "[redacted-benchmark-private] [redacted-private-instruction] [redacted-solution-file] [redacted-raw-log]",
              findingKinds: ["official_unresolved_trial"],
              findingCount: 1,
              causeCounts: {
                official_unresolved_trial: 1
              },
              strategyRationales: [
                expect.objectContaining({
                  strategyId: "test-first",
                  findingKinds: ["official_unresolved_trial"]
                })
              ],
              evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest/trials/task-b:b"],
              sourceRefs: {
                attemptFeedbackId: "tb-attempt-feedback-cli",
                officialEvidenceIds: ["tb-latest"],
                officialRunIds: ["omega-public-subset-latest"]
              }
            },
            execution: {
              mode: "dry-run",
              status: "ready",
              executed: false
            },
            integrity: {
              rawOutputStored: false,
              promotionAllowed: false
            }
          }
        }
      });
      expect(result.output.argv).toEqual([
        "omega",
        "bench",
        "score-loop-dispatch",
        scoreLoopPath,
        "--out",
        dispatchOut,
        "--json"
      ]);
      const resultJson = JSON.stringify(result.output);
      expect(resultJson).not.toContain("omega-secret");
      expect(resultJson).not.toContain("private task instruction");
      expect(resultJson).not.toContain("solution.sh");
      expect(resultJson).not.toContain("raw terminal log");
      expect(resultJson).toContain("[redacted-benchmark-private]");
      const savedReceipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(savedReceipt).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-run-next/v0",
        scoreLoop: {
          planId: "tb-score-loop-cli",
          path: scoreLoopPath
        },
        command: {
          executable: "omega",
          argv: result.output.argv,
          argc: 7
        },
        strategy: {
          source: "attempt-feedback",
          recommendedStrategyIds: ["test-first"],
          strategyEnv: "test-first",
          rationaleSummary: "[redacted-benchmark-private] [redacted-private-instruction] [redacted-solution-file] [redacted-raw-log]",
          findingKinds: ["official_unresolved_trial"],
          findingCount: 1,
          causeCounts: {
            official_unresolved_trial: 1
          },
          strategyRationales: [
            expect.objectContaining({
              strategyId: "test-first",
              findingKinds: ["official_unresolved_trial"]
            })
          ],
          evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest/trials/task-b:b"],
          sourceRefs: {
            attemptFeedbackId: "tb-attempt-feedback-cli",
            officialEvidenceIds: ["tb-latest"],
            officialRunIds: ["omega-public-subset-latest"]
          }
        },
        execution: {
          mode: "dry-run",
          status: "ready",
          executed: false
        },
        metadata: {
          command: "bench score-loop-run-next",
          out: receiptOut
        }
      });
      const savedReceiptJson = JSON.stringify(savedReceipt);
      expect(savedReceiptJson).not.toContain("omega-secret");
      expect(savedReceiptJson).not.toContain("private task instruction");
      expect(savedReceiptJson).not.toContain("solution.sh");
      expect(savedReceiptJson).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("executes cycle-run score-loop run-next commands through the supplied omega cli", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-run-next-cycle-execute-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const cycleRunReceiptOut = path.join(tmp, "cycle-run.receipt.json");
      const runNextReceiptOut = path.join(tmp, "run-next.receipt.json");
      const omegaCliPath = path.join(tmp, "fake-omega-cli.cjs");
      await writeFile(
        omegaCliPath,
        [
          "#!/usr/bin/env node",
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          "const args = process.argv.slice(2);",
          "const outIndex = args.indexOf('--out');",
          "const out = outIndex >= 0 ? args[outIndex + 1] : undefined;",
          "console.log(`omega-secret-run-next-cycle raw terminal log ${args.join(' ')}`);",
          "if (args[0] !== 'bench' || args[1] !== 'score-loop-cycle-run' || !out) process.exit(2);",
          "fs.mkdirSync(path.dirname(out), { recursive: true });",
          "fs.writeFileSync(out, JSON.stringify({ protocol: 'omega-terminal-bench-score-loop-cycle-run/v0', status: 'passed', checkPassed: true }, null, 2) + '\\n');",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "broaden-public-subset",
        readyForBroaderRun: true,
        latestProofPosture: "clean",
        blockers: [],
        recommendations: ["Run the restartable score-loop cycle."]
      };
      (fixture as any).repairQueue = [];
      (fixture as any).commands = {
        ...(fixture as any).commands,
        decisionCommand: [
          "omega",
          "bench",
          "score-loop-cycle-run",
          shellQuoteForTest(scoreLoopPath),
          "--out",
          shellQuoteForTest(cycleRunReceiptOut),
          "--require-reentry",
          "--json"
        ].join(" ")
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopRunNextCommand([
        scoreLoopPath,
        "--require-decision-action",
        "broaden-public-subset",
        "--out",
        runNextReceiptOut,
        "--execute",
        "--omega-cli",
        omegaCliPath,
        "--json"
      ]));

      expect(result).toMatchObject({
        exitCode: 0,
        output: {
          decisionAction: "broaden-public-subset",
          executionMode: "execute",
          receipt: {
            protocol: "omega-terminal-bench-score-loop-run-next/v0",
            decision: {
              action: "broaden-public-subset",
              command: expect.stringContaining("omega bench score-loop-cycle-run")
            },
            command: {
              executable: "omega",
              argv: expect.arrayContaining(["score-loop-cycle-run", "--require-reentry"])
            },
            execution: {
              mode: "execute",
              executed: true,
              status: "passed",
              exitCode: 0,
              stdout: {
                stored: false,
                sha256: expect.any(String)
              }
            },
            metadata: {
              omegaCliPath
            }
          }
        }
      });
      expect(JSON.parse(await readFile(cycleRunReceiptOut, "utf8"))).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-cycle-run/v0",
        status: "passed",
        checkPassed: true
      });
      const savedReceipt = JSON.parse(await readFile(runNextReceiptOut, "utf8")) as any;
      expect(savedReceipt.execution.stdout).toMatchObject({
        stored: false,
        byteCount: expect.any(Number),
        sha256: expect.any(String)
      });
      expect(JSON.stringify(savedReceipt)).not.toContain("omega-secret-run-next-cycle");
      expect(JSON.stringify(savedReceipt)).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("dry-runs an action-specific score-loop command chain", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-run-chain-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const receiptOut = path.join(tmp, "run-chain-receipt.json");
      const envFilePath = path.join(tmp, ".env");
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "rerun-feedback",
        blockers: [],
        recommendations: ["Run feedback-ranked official chain."]
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
      await writeFile(envFilePath, "OMEGA_MODEL_API_KEY=omega-secret-env-file-value\n", "utf8");

      const result = await captureJson(writes, () => benchScoreLoopRunChainCommand([
        scoreLoopPath,
        "--require-decision-action",
        "rerun-feedback",
        "--runner-env-file",
        envFilePath,
        "--out",
        receiptOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        decisionAction: "rerun-feedback",
        requiredActionPassed: true,
        executionMode: "dry-run",
        chainStatus: "ready",
        stepCount: 7,
        receipt: {
          protocol: "omega-terminal-bench-score-loop-run-chain/v0",
          chain: {
            mode: "dry-run",
            status: "ready",
            executed: false
          },
          integrity: {
            rawOutputStored: false,
            promotionAllowed: false
          }
        }
      });
      expect(result.output.steps.map((step: any) => step.id)).toEqual([
        "attempt-feedback",
        "official-plan",
        "official-preflight",
        "official-run",
        "official-import",
        "official-gate",
        "dashboard"
      ]);
      const officialPreflightStep = result.output.steps.find((step: any) => step.id === "official-preflight");
      expect(officialPreflightStep.argv).toEqual(expect.arrayContaining(["--runner-env-file", envFilePath]));
      const officialRunStep = result.output.steps.find((step: any) => step.id === "official-run");
      expect(officialRunStep.argv).toEqual(expect.arrayContaining(["--runner-env-file", envFilePath]));
      expect(result.output.steps[0].argv).toEqual([
        "omega",
        "bench",
        "attempt-feedback",
        "--official-feedback",
        "latest-feedback.json",
        "--delegated-work-store",
        "stale-delegated-work.json",
        "--out",
        "attempt-feedback.json",
        "--json"
      ]);
      const savedReceipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(savedReceipt.chain.steps.map((step: any) => step.id)).toEqual(result.output.steps.map((step: any) => step.id));
      const savedOfficialPreflightStep = savedReceipt.chain.steps.find((step: any) => step.id === "official-preflight");
      expect(savedOfficialPreflightStep.argv).toEqual(expect.arrayContaining(["--runner-env-file", envFilePath]));
      const savedOfficialRunStep = savedReceipt.chain.steps.find((step: any) => step.id === "official-run");
      expect(savedOfficialRunStep.argv).toEqual(expect.arrayContaining(["--runner-env-file", envFilePath]));
      expect(JSON.stringify(savedReceipt)).not.toContain("raw terminal log");
      expect(JSON.stringify(savedReceipt)).not.toContain("omega-secret-env-file-value");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("executes bounded score-loop chains and stores only output digests", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-run-chain-execute-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const omegaCliPath = path.join(tmp, "fake-omega-cli.mjs");
      await writeFile(
        omegaCliPath,
        [
          "#!/usr/bin/env node",
          "const step = process.argv.slice(2).join(' ');",
          "console.log(`omega-secret-run-chain raw terminal log ${step}`);",
          "if (step.includes('official-plan')) process.exit(7);",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const receiptOut = path.join(tmp, "run-chain-execute-receipt.json");
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "rerun-feedback",
        blockers: [],
        recommendations: ["Run feedback-ranked official chain."]
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopRunChainCommand([
        scoreLoopPath,
        "--require-decision-action",
        "rerun-feedback",
        "--max-steps",
        "3",
        "--execute",
        "--omega-cli",
        omegaCliPath,
        "--out",
        receiptOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(7);
      expect(result.output.chainStatus).toBe("failed");
      expect(result.output.steps.map((step: any) => [step.id, step.status, step.executed, step.exitCode])).toEqual([
        ["attempt-feedback", "passed", true, 0],
        ["official-plan", "failed", true, 7],
        ["official-preflight", "skipped", false, undefined]
      ]);
      const receipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(receipt.metadata.omegaCliPath).toBe(omegaCliPath);
      expect(receipt.chain.steps[0].stdout).toMatchObject({
        stored: false
      });
      expect(receipt.chain.steps[1].stdout).toMatchObject({
        stored: false
      });
      const receiptJson = JSON.stringify(receipt);
      expect(receiptJson).not.toContain("omega-secret-run-chain");
      expect(receiptJson).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("continues score-loop chains after official-run failures when a downstream import can preserve feedback evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-run-chain-failed-official-run-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const omegaCliPath = path.join(tmp, "fake-omega-cli.mjs");
      await writeFile(
        omegaCliPath,
        [
          "#!/usr/bin/env node",
          "const step = process.argv.slice(2).join(' ');",
          "console.log(`omega-secret-score-loop-run-chain raw terminal log ${step}`);",
          "if (step.includes('official-run')) process.exit(9);",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const receiptOut = path.join(tmp, "run-chain-failed-official-run.receipt.json");
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "rerun-feedback",
        blockers: [],
        recommendations: ["Run feedback-ranked official chain."]
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopRunChainCommand([
        scoreLoopPath,
        "--require-decision-action",
        "rerun-feedback",
        "--execute",
        "--omega-cli",
        omegaCliPath,
        "--out",
        receiptOut,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.chainStatus).toBe("passed");
      expect(result.output.continuedAfterFailureStepIds).toEqual(["official-run"]);
      expect(result.output.blockingFailedStepId).toBeUndefined();
      expect(result.output.steps.map((step: any) => [step.id, step.status, step.executed, step.exitCode])).toEqual([
        ["attempt-feedback", "passed", true, 0],
        ["official-plan", "passed", true, 0],
        ["official-preflight", "passed", true, 0],
        ["official-run", "continued", true, 9],
        ["official-import", "passed", true, 0],
        ["official-gate", "passed", true, 0],
        ["dashboard", "passed", true, 0]
      ]);
      const receipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(receipt.protocol).toBe("omega-terminal-bench-score-loop-run-chain/v0");
      expect(receipt.metadata.omegaCliPath).toBe(omegaCliPath);
      expect(receipt.metadata.continuedAfterFailureStepIds).toEqual(["official-run"]);
      expect(receipt.chain.continuedAfterFailureStepIds).toEqual(["official-run"]);
      expect(receipt.chain.failedStepId).toBeUndefined();
      expect(JSON.stringify(receipt)).not.toContain("omega-secret-score-loop-run-chain");
      expect(JSON.stringify(receipt)).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("plans score-loop cycle re-entry after official evidence-producing chains", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-cycle-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const cycleOut = path.join(tmp, "score-loop-cycle.json");
      const chainReceiptOut = path.join(tmp, "score-loop-run-chain.receipt.json");
      const nextScoreLoopOut = path.join(tmp, "score-loop-next.json");
      const omegaCliPath = path.join(tmp, "omega-cli.mjs");
      const fixture = scoreLoopDispatchFixture();
      const feedbackHint = "strategies=test-first;findings=official_unresolved_trial;metrics=unresolved=1";
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "rerun-feedback",
        blockers: [],
        recommendations: ["Run feedback-ranked official chain."]
      };
      (fixture as any).metadata = {
        attemptFeedbackBridgeHint: feedbackHint,
        attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopCycleCommand([
        scoreLoopPath,
        "--chain-receipt-out",
        chainReceiptOut,
        "--next-score-loop-out",
        nextScoreLoopOut,
        "--out",
        cycleOut,
        "--require-reentry",
        "--omega-cli",
        omegaCliPath,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        out: cycleOut,
        cyclePlan: {
          protocol: "omega-terminal-bench-score-loop-cycle-plan/v0",
          scoreLoop: {
            path: scoreLoopPath
          },
          decision: {
            action: "rerun-feedback"
          },
          strategy: {
            attemptFeedbackBridgeHint: feedbackHint,
            attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
          },
          chain: {
            receiptPath: chainReceiptOut,
            executionMode: "dry-run",
            producesOfficialEvidence: true,
            stepIds: [
              "attempt-feedback",
              "official-plan",
              "official-preflight",
              "official-run",
              "official-import",
              "official-gate",
              "dashboard"
            ]
          },
          reentry: {
            available: true,
            nextScoreLoopOut,
            officialEvidencePath: "evidence.json",
            officialFailureFeedbackPath: "feedback.json",
            preset: "leaderboard-top5",
            metric: "pass@5"
          },
          handoffAction: "run_chain_then_score_loop",
          blockers: [],
          checkPassed: true,
          integrity: {
            benchmarkPrivate: true,
            rawOutputStored: false,
            promotionAllowed: false
          }
        }
      });
      expect(result.output.cyclePlan.chain.command).toContain("omega bench score-loop-run-chain");
      expect(result.output.cyclePlan.chain.command).toContain(`--require-decision-action rerun-feedback`);
      expect(result.output.cyclePlan.chain.command).toContain(`--out ${chainReceiptOut}`);
      expect(result.output.cyclePlan.chain.command).toContain(`--omega-cli ${omegaCliPath}`);
      expect(result.output.cyclePlan.reentry.nextScoreLoopCommand).toBe(
        `omega bench score-loop --official-evidence evidence.json --official-feedback feedback.json --preset leaderboard-top5 --metric pass@5 --omega-cli ${omegaCliPath} --out ${nextScoreLoopOut} --json`
      );
      expect(result.output.cyclePlan.postStepCommands).toEqual([
        result.output.cyclePlan.chain.command,
        result.output.cyclePlan.reentry.nextScoreLoopCommand
      ]);
      const saved = JSON.parse(await readFile(cycleOut, "utf8")) as any;
      expect(saved.fingerprint).toBe(result.output.cyclePlan.fingerprint);
      expect(JSON.stringify(saved)).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("plans score-loop re-entry when a bounded chain reaches inline-import official-run", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-cycle-inline-import-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const cycleOut = path.join(tmp, "score-loop-cycle.json");
      const chainReceiptOut = path.join(tmp, "score-loop-run-chain.receipt.json");
      const nextScoreLoopOut = path.join(tmp, "score-loop-next.json");
      const fixture = scoreLoopDispatchFixture();
      const feedbackHint = "strategies=test-first;findings=official_unresolved_trial;metrics=unresolved=1";
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "rerun-feedback",
        blockers: [],
        recommendations: ["Run feedback-ranked official chain."]
      };
      (fixture as any).metadata = {
        attemptFeedbackBridgeHint: feedbackHint,
        attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopCycleCommand([
        scoreLoopPath,
        "--chain-receipt-out",
        chainReceiptOut,
        "--next-score-loop-out",
        nextScoreLoopOut,
        "--max-steps",
        "4",
        "--out",
        cycleOut,
        "--require-reentry",
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.cyclePlan).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-cycle-plan/v0",
        chain: {
          stepIds: [
            "attempt-feedback",
            "official-plan",
            "official-preflight",
            "official-run"
          ],
          maxSteps: 4,
          selectedStepCount: 4,
          producesOfficialEvidence: true
        },
        reentry: {
          available: true,
          nextScoreLoopOut,
          officialEvidencePath: "evidence.json",
          officialFailureFeedbackPath: "feedback.json"
        },
        strategy: {
          attemptFeedbackBridgeHint: feedbackHint
        },
        blockers: [],
        checkPassed: true
      });
      expect(result.output.cyclePlan.postStepCommands).toEqual(expect.arrayContaining([
        expect.stringContaining("--max-steps 4"),
        expect.stringContaining("omega bench score-loop --official-evidence evidence.json")
      ]));
      expect(JSON.parse(await readFile(cycleOut, "utf8"))).toMatchObject({
        strategy: {
          attemptFeedbackBridgeHint: feedbackHint
        },
        chain: {
          stepIds: [
            "attempt-feedback",
            "official-plan",
            "official-preflight",
            "official-run"
          ],
          producesOfficialEvidence: true
        },
        reentry: {
          available: true,
          officialEvidencePath: "evidence.json"
        }
      });
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("keeps repair score-loop cycles in the worker lane until new evidence exists", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-cycle-repair-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const fixture = scoreLoopDispatchFixture();
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopCycleCommand([
        scoreLoopPath,
        "--require-reentry",
        "--json"
      ]));

      expect(result.exitCode).toBe(1);
      expect(result.output.cyclePlan).toMatchObject({
        decision: {
          action: "repair"
        },
        reentry: {
          available: false
        },
        handoffAction: "run_repair_lane_then_rerun",
        blockers: [
          "selected score-loop action is repair; run dispatch, worker-pool, worker-pool eval, and official rerun evidence before score-loop re-entry"
        ],
        checkPassed: false
      });
      expect(result.output.cyclePlan.chain.command).toContain("omega bench score-loop-run-chain");
      expect(result.output.cyclePlan.postStepCommands).toEqual([
        result.output.cyclePlan.chain.command
      ]);
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes a dry-run score-loop cycle-run receipt with linked chain and re-entry plan", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-cycle-run-dry-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const receiptOut = path.join(tmp, "score-loop-cycle-run.receipt.json");
      const cyclePlanOut = path.join(tmp, "score-loop-cycle.json");
      const chainReceiptOut = path.join(tmp, "score-loop-run-chain.receipt.json");
      const nextScoreLoopOut = path.join(tmp, "score-loop-next.json");
      const omegaCliPath = path.join(tmp, "packages", "cli", "dist", "index.js");
      const fixture = scoreLoopDispatchFixture();
      const feedbackHint = "strategies=test-first;findings=official_unresolved_trial;metrics=unresolved=1";
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "rerun-feedback",
        blockers: [],
        recommendations: ["Run feedback-ranked official chain."]
      };
      (fixture as any).metadata = {
        attemptFeedbackBridgeHint: feedbackHint,
        attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopCycleRunCommand([
        scoreLoopPath,
        "--chain-receipt-out",
        chainReceiptOut,
        "--next-score-loop-out",
        nextScoreLoopOut,
        "--cycle-plan-out",
        cyclePlanOut,
        "--out",
        receiptOut,
        "--omega-cli",
        omegaCliPath,
        "--require-reentry",
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatchObject({
        out: receiptOut,
        cyclePlanOut,
        receipt: {
          protocol: "omega-terminal-bench-score-loop-cycle-run/v0",
          executionMode: "dry-run",
          status: "ready",
          checkPassed: true,
          chain: {
            receiptPath: chainReceiptOut,
            status: "ready",
            executed: false,
            stepCount: 7
          },
          reentry: {
            available: true,
            command: expect.stringContaining("omega bench score-loop"),
            nextScoreLoopOut,
            executed: false,
            officialEvidencePath: "evidence.json",
            officialFailureFeedbackPath: "feedback.json"
          },
          strategy: {
            attemptFeedbackBridgeHint: feedbackHint,
            attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${feedbackHint}`
          },
          integrity: {
            rawOutputStored: false,
            promotionAllowed: false
          }
        }
      });
      expect(JSON.parse(await readFile(cyclePlanOut, "utf8"))).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-cycle-plan/v0",
        strategy: {
          attemptFeedbackBridgeHint: feedbackHint
        },
        reentry: {
          available: true,
          nextScoreLoopOut
        }
      });
      expect(result.output.receipt.reentry.command).toContain(`--omega-cli ${omegaCliPath}`);
      expect(JSON.parse(await readFile(cyclePlanOut, "utf8")).reentry.nextScoreLoopCommand).toContain(`--omega-cli ${omegaCliPath}`);
      expect(JSON.parse(await readFile(chainReceiptOut, "utf8"))).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-run-chain/v0",
        chain: {
          status: "ready",
          executed: false
        }
      });
      const savedReceipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(savedReceipt.id).toBe(result.output.receipt.id);
      expect(JSON.stringify(savedReceipt)).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("executes score-loop cycle-runs and redacts re-entry output into digests", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-cycle-run-execute-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const omegaCliPath = path.join(tmp, "fake-omega-cli.cjs");
      await writeFile(
        omegaCliPath,
        [
          "#!/usr/bin/env node",
          "const fs = require('node:fs');",
          "const args = process.argv.slice(2);",
          "const outIndex = args.indexOf('--out');",
          "const out = outIndex >= 0 ? args[outIndex + 1] : undefined;",
          "console.log(`omega-secret-cycle-run raw terminal log ${args.join(' ')}`);",
          "if (args[0] === 'bench' && args[1] === 'score-loop' && out) {",
          "  fs.mkdirSync(require('node:path').dirname(out), { recursive: true });",
          "  fs.writeFileSync(out, JSON.stringify({ protocol: 'omega-terminal-bench-score-loop/v0', planId: 'tb-score-loop-next-from-fake', fingerprint: 'next-fingerprint' }, null, 2) + '\\n');",
          "}",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const receiptOut = path.join(tmp, "score-loop-cycle-run.receipt.json");
      const chainReceiptOut = path.join(tmp, "score-loop-run-chain.receipt.json");
      const nextScoreLoopOut = path.join(tmp, "score-loop-next.json");
      const envFilePath = path.join(tmp, ".env");
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "rerun-feedback",
        blockers: [],
        recommendations: ["Run feedback-ranked official chain."]
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
      await writeFile(envFilePath, "OMEGA_MODEL_API_KEY=omega-secret-cycle-env-value\n", "utf8");

      const result = await captureJson(writes, () => benchScoreLoopCycleRunCommand([
        scoreLoopPath,
        "--chain-receipt-out",
        chainReceiptOut,
        "--next-score-loop-out",
        nextScoreLoopOut,
        "--out",
        receiptOut,
        "--require-reentry",
        "--runner-env-file",
        envFilePath,
        "--execute",
        "--omega-cli",
        omegaCliPath,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.receipt).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-cycle-run/v0",
        executionMode: "execute",
        status: "passed",
        chain: {
          receiptPath: chainReceiptOut,
          status: "passed",
          executed: true,
          stepCount: 7
        },
        reentry: {
          available: true,
          executed: true,
          exitCode: 0,
          nextScoreLoopOut,
          nextScoreLoopPlanId: "tb-score-loop-next-from-fake",
          nextScoreLoopFingerprint: "next-fingerprint",
          stdout: {
            stored: false,
            byteLength: expect.any(Number),
            sha256: expect.any(String)
          }
        },
        integrity: {
          rawOutputStored: false
        }
      });
      const receipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      const chainReceipt = JSON.parse(await readFile(chainReceiptOut, "utf8")) as any;
      expect(receipt.metadata.omegaCliPath).toBe(omegaCliPath);
      expect(chainReceipt.metadata.omegaCliPath).toBe(omegaCliPath);
      const officialPreflightStep = chainReceipt.chain.steps.find((step: any) => step.id === "official-preflight");
      expect(officialPreflightStep.argv).toEqual(expect.arrayContaining(["--runner-env-file", envFilePath]));
      const officialRunStep = chainReceipt.chain.steps.find((step: any) => step.id === "official-run");
      expect(officialRunStep.argv).toEqual(expect.arrayContaining(["--runner-env-file", envFilePath]));
      expect(result.output.receipt.chain.command).toContain("--runner-env-file");
      expect(result.output.receipt.chain.command).toContain(`--omega-cli ${omegaCliPath}`);
      expect(result.output.receipt.reentry.command).toContain(`--runner-env-file ${envFilePath}`);
      expect(chainReceipt.chain.steps.every((step: any) => step.stdout?.stored === false)).toBe(true);
      const receiptJson = JSON.stringify(receipt);
      const chainReceiptJson = JSON.stringify(chainReceipt);
      expect(receiptJson).not.toContain("omega-secret-cycle-run");
      expect(receiptJson).not.toContain("omega-secret-cycle-env-value");
      expect(receiptJson).not.toContain("raw terminal log");
      expect(chainReceiptJson).not.toContain("omega-secret-cycle-run");
      expect(chainReceiptJson).not.toContain("omega-secret-cycle-env-value");
      expect(chainReceiptJson).not.toContain("raw terminal log");
      expect(JSON.parse(await readFile(nextScoreLoopOut, "utf8"))).toMatchObject({
        planId: "tb-score-loop-next-from-fake"
      });
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("executes broaden cycle-runs only after producing attempt feedback for official planning", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-cycle-run-broaden-execute-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const omegaCliPath = path.join(tmp, "fake-omega-cli.cjs");
      await writeFile(
        omegaCliPath,
        [
          "#!/usr/bin/env node",
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          "const args = process.argv.slice(2);",
          "const valueAfter = (flag) => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : undefined; };",
          "const writeJson = (file, value) => { if (!file) return; fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\\n'); };",
          "console.log(`omega-secret-broaden-cycle raw terminal log ${args.join(' ')}`);",
          "if (args[0] !== 'bench') process.exit(2);",
          "if (args[1] === 'attempt-feedback') {",
          "  writeJson(valueAfter('--out'), { protocol: 'omega-terminal-bench-attempt-strategy-feedback/v0', feedbackId: 'tb-attempt-feedback-broaden-produced', fingerprint: 'feedback-fingerprint', recommendedStrategyIds: [] });",
          "  process.exit(0);",
          "}",
          "if (args[1] === 'official-plan') {",
          "  const feedback = valueAfter('--omega-attempt-feedback');",
          "  if (!feedback || !fs.existsSync(feedback)) process.exit(11);",
          "  writeJson(valueAfter('--out'), { protocol: 'omega-terminal-bench-official-run-manifest/v0', metadata: { runId: 'broaden-next' } });",
          "  process.exit(0);",
          "}",
          "if (args[1] === 'schedule-preflight') { writeJson(valueAfter('--out'), { status: 'ready' }); process.exit(0); }",
          "if (args[1] === 'official-run') {",
          "  writeJson(valueAfter('--receipt-out'), { protocol: 'omega-terminal-bench-official-run-execution-receipt/v0', status: 'succeeded' });",
          "  writeJson(valueAfter('--evidence-out'), { protocol: 'omega-terminal-bench-official-run-evidence/v0', id: 'evidence-broaden-next', metadata: { runId: 'broaden-next' }, summary: { accuracy: 1 }, trials: [] });",
          "  writeJson(valueAfter('--feedback-out'), { protocol: 'omega-terminal-bench-official-failure-feedback/v0', feedbackId: 'failure-feedback-broaden-next', summary: { signalTrials: 0 }, trialSignals: [], commands: { repairs: [] } });",
          "  process.exit(0);",
          "}",
          "if (args[1] === 'official-import') {",
          "  writeJson(valueAfter('--out'), { protocol: 'omega-terminal-bench-official-run-evidence/v0', id: 'evidence-broaden-next', metadata: { runId: 'broaden-next' }, summary: { accuracy: 1 }, trials: [] });",
          "  writeJson(valueAfter('--feedback-out'), { protocol: 'omega-terminal-bench-official-failure-feedback/v0', feedbackId: 'failure-feedback-broaden-next', summary: { signalTrials: 0 }, trialSignals: [], commands: { repairs: [] } });",
          "  process.exit(0);",
          "}",
          "if (args[1] === 'official-gate') { writeJson(valueAfter('--out'), { passed: true }); process.exit(0); }",
          "if (args[1] === 'dashboard') { writeJson(valueAfter('--out'), { scoring: { blockers: [] } }); process.exit(0); }",
          "if (args[1] === 'score-loop') {",
          "  const evidence = valueAfter('--official-evidence');",
          "  const feedback = valueAfter('--official-feedback');",
          "  if (!evidence || !fs.existsSync(evidence) || !feedback || !fs.existsSync(feedback)) process.exit(13);",
          "  writeJson(valueAfter('--out'), { protocol: 'omega-terminal-bench-score-loop/v0', planId: 'tb-score-loop-next-after-broaden', fingerprint: 'next-after-broaden-fingerprint' });",
          "  process.exit(0);",
          "}",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const receiptOut = path.join(tmp, "score-loop-cycle-run.receipt.json");
      const chainReceiptOut = path.join(tmp, "score-loop-run-chain.receipt.json");
      const nextScoreLoopOut = path.join(tmp, "score-loop-next.json");
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "broaden-public-subset",
        readyForBroaderRun: true,
        latestProofPosture: "clean",
        blockers: [],
        recommendations: ["Run a broader public-subset cycle."]
      };
      (fixture as any).repairQueue = [];
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopCycleRunCommand([
        scoreLoopPath,
        "--chain-receipt-out",
        chainReceiptOut,
        "--next-score-loop-out",
        nextScoreLoopOut,
        "--out",
        receiptOut,
        "--cwd",
        tmp,
        "--require-reentry",
        "--execute",
        "--omega-cli",
        omegaCliPath,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.receipt).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-cycle-run/v0",
        executionMode: "execute",
        status: "passed",
        decision: {
          action: "broaden-public-subset"
        },
        chain: {
          status: "passed",
          executed: true,
          stepCount: 7
        },
        reentry: {
          available: true,
          executed: true,
          exitCode: 0,
          nextScoreLoopOut,
          nextScoreLoopPlanId: "tb-score-loop-next-after-broaden",
          nextScoreLoopFingerprint: "next-after-broaden-fingerprint"
        }
      });
      const chainReceipt = JSON.parse(await readFile(chainReceiptOut, "utf8")) as any;
      expect(chainReceipt.chain.steps.map((step: any) => [step.id, step.status, step.executed, step.exitCode])).toEqual([
        ["attempt-feedback", "passed", true, 0],
        ["official-plan", "passed", true, 0],
        ["official-preflight", "passed", true, 0],
        ["official-run", "passed", true, 0],
        ["official-import", "passed", true, 0],
        ["official-gate", "passed", true, 0],
        ["dashboard", "passed", true, 0]
      ]);
      const attemptFeedbackStep = chainReceipt.chain.steps.find((step: any) => step.id === "attempt-feedback");
      const officialPlanStep = chainReceipt.chain.steps.find((step: any) => step.id === "official-plan");
      const producedAttemptFeedbackPath = attemptFeedbackStep.argv[attemptFeedbackStep.argv.indexOf("--out") + 1];
      const producedAttemptFeedbackFile = path.isAbsolute(producedAttemptFeedbackPath)
        ? producedAttemptFeedbackPath
        : path.join(tmp, producedAttemptFeedbackPath);
      expect(officialPlanStep.argv).toEqual(expect.arrayContaining([
        "--omega-attempt-feedback",
        producedAttemptFeedbackPath
      ]));
      expect(JSON.parse(await readFile(producedAttemptFeedbackFile, "utf8"))).toMatchObject({
        feedbackId: "tb-attempt-feedback-broaden-produced"
      });
      expect(JSON.parse(await readFile(nextScoreLoopOut, "utf8"))).toMatchObject({
        planId: "tb-score-loop-next-after-broaden"
      });
      expect(JSON.stringify(result.output.receipt)).not.toContain("omega-secret-broaden-cycle");
      expect(JSON.stringify(chainReceipt)).not.toContain("omega-secret-broaden-cycle");
      expect(JSON.stringify(chainReceipt)).not.toContain("raw terminal log");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("reads relative cycle-run re-entry score-loop outputs from the execution cwd", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-cycle-run-relative-cwd-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const omegaCliPath = path.join(tmp, "fake-omega-cli.cjs");
      await writeFile(
        omegaCliPath,
        [
          "#!/usr/bin/env node",
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          "const args = process.argv.slice(2);",
          "const valueAfter = (flag) => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : undefined; };",
          "const writeJson = (file, value) => { if (!file) return; fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\\n'); };",
          "if (args[0] !== 'bench') process.exit(2);",
          "if (args[1] === 'score-loop') {",
          "  writeJson(valueAfter('--out'), { protocol: 'omega-terminal-bench-score-loop/v0', planId: 'tb-score-loop-relative-cwd', fingerprint: 'relative-cwd-fingerprint' });",
          "}",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const receiptOut = path.join(tmp, "score-loop-cycle-run.receipt.json");
      const chainReceiptOut = path.join(tmp, "score-loop-run-chain.receipt.json");
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "rerun-feedback",
        blockers: [],
        recommendations: ["Run feedback-ranked official chain."]
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopCycleRunCommand([
        scoreLoopPath,
        "--chain-receipt-out",
        chainReceiptOut,
        "--next-score-loop-out",
        "next-score-loop.json",
        "--out",
        receiptOut,
        "--cwd",
        tmp,
        "--require-reentry",
        "--execute",
        "--omega-cli",
        omegaCliPath,
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.receipt).toMatchObject({
        status: "passed",
        reentry: {
          executed: true,
          exitCode: 0,
          nextScoreLoopOut: "next-score-loop.json",
          nextScoreLoopPlanId: "tb-score-loop-relative-cwd",
          nextScoreLoopFingerprint: "relative-cwd-fingerprint"
        }
      });
      expect(JSON.parse(await readFile(path.join(tmp, "next-score-loop.json"), "utf8"))).toMatchObject({
        planId: "tb-score-loop-relative-cwd"
      });
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("continues score-loop cycle-runs through re-entry after evidence-preserving official-run failures", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-cycle-run-failed-official-run-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const previousPath = process.env.PATH;
    const binDir = path.join(tmp, "bin");

    try {
      await mkdir(binDir, { recursive: true });
      await writeFile(
        path.join(binDir, "omega"),
        [
          "#!/usr/bin/env node",
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          "const args = process.argv.slice(2);",
          "const outIndex = args.indexOf('--out');",
          "const out = outIndex >= 0 ? args[outIndex + 1] : undefined;",
          "console.log(`omega-secret-cycle-run-failed raw terminal log ${args.join(' ')}`);",
          "if (args[0] === 'bench' && args[1] === 'score-loop' && out) {",
          "  fs.mkdirSync(path.dirname(out), { recursive: true });",
          "  fs.writeFileSync(out, JSON.stringify({ protocol: 'omega-terminal-bench-score-loop/v0', planId: 'tb-score-loop-next-after-failed-run', fingerprint: 'next-after-failed-run-fingerprint' }, null, 2) + '\\n');",
          "}",
          "if (args[0] === 'bench' && args[1] === 'official-run') process.exit(9);",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ""}`;
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const receiptOut = path.join(tmp, "score-loop-cycle-run.receipt.json");
      const chainReceiptOut = path.join(tmp, "score-loop-run-chain.receipt.json");
      const nextScoreLoopOut = path.join(tmp, "score-loop-next.json");
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "rerun-feedback",
        blockers: [],
        recommendations: ["Run feedback-ranked official chain."]
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopCycleRunCommand([
        scoreLoopPath,
        "--chain-receipt-out",
        chainReceiptOut,
        "--next-score-loop-out",
        nextScoreLoopOut,
        "--out",
        receiptOut,
        "--require-reentry",
        "--execute",
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.receipt).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-cycle-run/v0",
        executionMode: "execute",
        status: "passed",
        chain: {
          receiptPath: chainReceiptOut,
          status: "passed",
          executed: true,
          continuedAfterFailureStepIds: ["official-run"]
        },
        reentry: {
          available: true,
          executed: true,
          exitCode: 0,
          nextScoreLoopOut,
          nextScoreLoopPlanId: "tb-score-loop-next-after-failed-run",
          nextScoreLoopFingerprint: "next-after-failed-run-fingerprint"
        }
      });
      const chainReceipt = JSON.parse(await readFile(chainReceiptOut, "utf8")) as any;
      expect(chainReceipt.chain.steps.map((step: any) => [step.id, step.status, step.executed, step.exitCode])).toEqual([
        ["attempt-feedback", "passed", true, 0],
        ["official-plan", "passed", true, 0],
        ["official-preflight", "passed", true, 0],
        ["official-run", "continued", true, 9],
        ["official-import", "passed", true, 0],
        ["official-gate", "passed", true, 0],
        ["dashboard", "passed", true, 0]
      ]);
      expect(chainReceipt.metadata.continuedAfterFailureStepIds).toEqual(["official-run"]);
      expect(chainReceipt.chain.continuedAfterFailureStepIds).toEqual(["official-run"]);
      expect(JSON.stringify(result.output.receipt)).not.toContain("omega-secret-cycle-run-failed");
      expect(JSON.stringify(chainReceipt)).not.toContain("omega-secret-cycle-run-failed");
      expect(JSON.stringify(chainReceipt)).not.toContain("raw terminal log");
    } finally {
      process.env.PATH = previousPath;
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("continues bounded score-loop cycle-runs through inline official-run import failures", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-cycle-run-inline-failed-official-run-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const previousPath = process.env.PATH;
    const binDir = path.join(tmp, "bin");

    try {
      await mkdir(binDir, { recursive: true });
      await writeFile(
        path.join(binDir, "omega"),
        [
          "#!/usr/bin/env node",
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          "const args = process.argv.slice(2);",
          "const outIndex = args.indexOf('--out');",
          "const out = outIndex >= 0 ? args[outIndex + 1] : undefined;",
          "console.log(`omega-secret-inline-cycle-run raw terminal log ${args.join(' ')}`);",
          "if (args[0] === 'bench' && args[1] === 'score-loop' && out) {",
          "  fs.mkdirSync(path.dirname(out), { recursive: true });",
          "  fs.writeFileSync(out, JSON.stringify({ protocol: 'omega-terminal-bench-score-loop/v0', planId: 'tb-score-loop-next-after-inline-failed-run', fingerprint: 'next-after-inline-failed-run-fingerprint' }, null, 2) + '\\n');",
          "}",
          "if (args[0] === 'bench' && args[1] === 'official-run') process.exit(9);",
          "process.exit(0);"
        ].join("\n"),
        { mode: 0o755 }
      );
      process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ""}`;
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const receiptOut = path.join(tmp, "score-loop-cycle-run.receipt.json");
      const chainReceiptOut = path.join(tmp, "score-loop-run-chain.receipt.json");
      const nextScoreLoopOut = path.join(tmp, "score-loop-next.json");
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).decision = {
        ...(fixture as any).decision,
        action: "rerun-feedback",
        blockers: [],
        recommendations: ["Run feedback-ranked official chain."]
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopCycleRunCommand([
        scoreLoopPath,
        "--chain-receipt-out",
        chainReceiptOut,
        "--next-score-loop-out",
        nextScoreLoopOut,
        "--out",
        receiptOut,
        "--max-steps",
        "4",
        "--require-reentry",
        "--execute",
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.receipt).toMatchObject({
        protocol: "omega-terminal-bench-score-loop-cycle-run/v0",
        executionMode: "execute",
        status: "passed",
        chain: {
          receiptPath: chainReceiptOut,
          status: "passed",
          executed: true,
          stepCount: 4,
          continuedAfterFailureStepIds: ["official-run"]
        },
        reentry: {
          available: true,
          executed: true,
          exitCode: 0,
          nextScoreLoopOut,
          officialEvidencePath: "evidence.json",
          officialFailureFeedbackPath: "feedback.json",
          nextScoreLoopPlanId: "tb-score-loop-next-after-inline-failed-run",
          nextScoreLoopFingerprint: "next-after-inline-failed-run-fingerprint"
        }
      });
      const chainReceipt = JSON.parse(await readFile(chainReceiptOut, "utf8")) as any;
      expect(chainReceipt.chain.steps.map((step: any) => [step.id, step.status, step.executed, step.exitCode])).toEqual([
        ["attempt-feedback", "passed", true, 0],
        ["official-plan", "passed", true, 0],
        ["official-preflight", "passed", true, 0],
        ["official-run", "continued", true, 9]
      ]);
      expect(chainReceipt.chain.continuedAfterFailureStepIds).toEqual(["official-run"]);
      expect(JSON.stringify(result.output.receipt)).not.toContain("omega-secret-inline-cycle-run");
      expect(JSON.stringify(chainReceipt)).not.toContain("omega-secret-inline-cycle-run");
      expect(JSON.stringify(chainReceipt)).not.toContain("raw terminal log");
    } finally {
      process.env.PATH = previousPath;
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("rejects unsafe non-omega score-loop run-next commands", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-run-next-unsafe-"));
    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const fixture = scoreLoopDispatchFixture();
      (fixture as any).commands = {
        ...(fixture as any).commands,
        decisionCommand: "sh -c 'echo nope'"
      };
      await writeFile(scoreLoopPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

      await expect(benchScoreLoopRunNextCommand([
        scoreLoopPath,
        "--json"
      ])).rejects.toThrow("only executes omega CLI commands");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("threads explicit team optimization memory into generated dispatch-plan commands", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-score-loop-dispatch-memory-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write);

    try {
      const scoreLoopPath = path.join(tmp, "score-loop.json");
      const out = path.join(tmp, "dispatch-plan.json");
      const dispatchPlanWithTeamMemoryOut = path.join(tmp, "dispatch-plan.with-team-memory.json");
      const workerPoolWithTeamMemoryCompareOut = path.join(tmp, "dispatch-plan.worker-pool.eval.compare.with-team-memory.json");
      const memoryStore = path.join(tmp, "memory.json");
      await writeFile(scoreLoopPath, `${JSON.stringify(scoreLoopDispatchFixture(), null, 2)}\n`, "utf8");

      const result = await captureJson(writes, () => benchScoreLoopDispatchCommand([
        scoreLoopPath,
        "--out",
        out,
        "--memory-store",
        memoryStore,
        "--team-optimization-memory",
        "latest",
        "--json"
      ]));

      expect(result.exitCode).toBe(0);
      expect(result.output.teamOptimizationMemoryReuseRef).toBe("latest");
      expect(result.output.dispatchPlanWithTeamMemoryOutPath).toBe(dispatchPlanWithTeamMemoryOut);
      expect(result.output.workerPoolWithTeamMemoryCompareOutPath).toBe(workerPoolWithTeamMemoryCompareOut);
      expect(result.output.nextCommands.dispatchPlan).toContain("--team-optimization-memory latest");
      expect(result.output.nextCommands.dispatchPlan).toContain(`--memory-store ${memoryStore}`);
      expect(result.output.nextCommands.dispatchPlanWithTeamMemory).toContain(dispatchPlanWithTeamMemoryOut);
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--team-optimization-memory latest");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain(`--memory-store ${memoryStore}`);
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--parallel");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--retry-failed");
      expect(result.output.nextCommands.workerPoolWithTeamMemory).toContain("--max-retries 1");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryEval).toContain("dispatch-plan.worker-pool.eval.with-team-memory.json");
      expect(result.output.nextCommands.workerPoolWithTeamMemoryCompare).toContain(`--out ${workerPoolWithTeamMemoryCompareOut}`);
      expect(result.output.nextCommands.workerPoolWithTeamMemoryCompare).toContain("--require-improvement");
      expect(result.output.nextCommands.teamOptimizationMemoryWithTeamMemory).toContain(`--memory-store ${memoryStore}`);
      expect(result.output.nextCommands.teamOptimizationMemoryWithTeamMemory).toContain(`--promotion-compare ${workerPoolWithTeamMemoryCompareOut}`);
      expect(result.output.nextCommands.scoreLoopDispatchWithTeamMemory).toContain("--team-optimization-memory latest");
      expect(result.output.nextCommands.scoreLoopDispatchWithTeamMemory).toContain(`--memory-store ${memoryStore}`);
      expect(result.output.nextCommands.scoreLoopDispatchWithTeamMemory).toContain(`--out ${dispatchPlanWithTeamMemoryOut}`);
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function scoreLoopDispatchFixture(): Record<string, unknown> {
  return {
    protocol: "omega-terminal-bench-score-loop/v0",
    planId: "tb-score-loop-cli",
    fingerprint: "score-loop-cli-fingerprint",
    createdAt: "2026-06-05T12:00:00.000Z",
    target: {
      presetId: "leaderboard-top5",
      metric: "pass@5"
    },
    runs: {
      count: 1,
      latestRunId: "tb-latest"
    },
    scoring: {
      latestScore: 0.5,
      bestScore: 0.5,
      metricAvailable: true
    },
    latest: {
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
      generatedArtifactStubs: 0,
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
      attentionRuns: 1,
      blockedRuns: 0,
      runs: []
    },
    decision: {
      action: "repair",
      readyForBroaderRun: false,
      readyForSubmissionDryRun: false,
      latestProofPosture: "attention",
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
      unfinishedTrajectoryTaskIds: [],
      proofGapTaskIds: ["task-a", "task-b"],
      generatedArtifactStubTaskIds: [],
      integrityViolationTaskIds: []
    },
    repairQueue: [
      {
        priority: 1,
        taskId: "task-b",
        trialNames: ["b"],
        issueKinds: ["unresolved", "proof-gap"],
        severity: "warning",
        category: "test_assertion",
        recurrent: false,
        regressed: false,
        resolvedInLatest: false,
        recommendedStrategyIds: ["test-first"],
        reasons: ["unresolved_official_trial", "bridge_verification_missing"],
        evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest/trials/task-b:b"],
        repairCommandArgs: ["omega", "bench", "repair", "<task-dir-for-task-b>", "--safe-integrity", "--json"],
        repairCommand: "omega bench repair <task-dir-for-task-b> --safe-integrity --json",
        harborRepairProofCommandArgs: ["omega", "bench", "harbor-repair-proof", "latest.json", "--task-id", "task-b", "--check", "--json"],
        harborRepairProofCommand: "omega bench harbor-repair-proof latest.json --task-id task-b --check --json",
        workerHint: "task-repair",
        lesson: "Do not leak omega-secret-task-text, solution.sh, or raw terminal log."
      },
      {
        priority: 2,
        taskId: "task-a",
        trialNames: ["a"],
        issueKinds: ["proof-gap"],
        severity: "warning",
        recurrent: false,
        regressed: false,
        resolvedInLatest: true,
        recommendedStrategyIds: ["spec-audit"],
        reasons: ["bridge_verification_missing"],
        evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest/trials/task-a:a"],
        workerHint: "proof-repair",
        lesson: "Produce proof-grade bridge verification."
      }
    ],
    strategy: {
      source: "attempt-feedback",
      recommendedStrategyIds: ["test-first"],
      strategyEnv: "test-first",
      rationale: {
        source: "attempt-feedback",
        summary: "attempt-feedback selected test-first from 1 finding(s): official_unresolved_trial.",
        findingKinds: ["official_unresolved_trial"],
        findings: [
          {
            kind: "official_unresolved_trial",
            summary: "Official benchmark evidence has unresolved trials.",
            strategyIds: ["test-first"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest/trials/task-b:b"],
            metadata: {
              count: 1,
              unresolvedOfficialTrials: 1
            }
          }
        ],
        strategyRationales: [
          {
            rank: 1,
            strategyId: "test-first",
            findingKinds: ["official_unresolved_trial"],
            evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest/trials/task-b:b"],
            summary: "test-first is selected from official_unresolved_trial."
          }
        ],
        causeCounts: {
          official_unresolved_trial: 1
        },
        evidenceRefs: ["omega://terminal-bench/official-evidence/tb-latest/trials/task-b:b"],
        sourceRefs: {
          attemptFeedbackId: "tb-attempt-feedback-cli",
          officialEvidenceIds: ["tb-latest"],
          officialRunIds: ["omega-public-subset-latest"]
        }
      }
    },
    commands: {
      attemptFeedback: "omega bench attempt-feedback --official-feedback latest-feedback.json --delegated-work-store stale-delegated-work.json --out attempt-feedback.json --json",
      officialPlan: "omega bench official-plan --omega-agent --omega-attempt-feedback attempt-feedback.json --json",
      officialPreflight: "omega bench schedule-preflight --schedule-id tb-score-loop-cli-preflight --preset leaderboard-top5 --omega-agent --model futureagi/omega-terminal --omega-api-key-env OMEGA_MODEL_API_KEY --run-id tb-score-loop-cli-next --output-dir .omega/tbench-score-loop --force --allow-not-due --out preflight.json --json",
      officialRunPreview: "omega bench official-run --manifest manifest.json --run-dir run-dir --dry-run --json",
      officialRun: "omega bench official-run --manifest manifest.json --run-dir run-dir --receipt-out receipt.json --import --evidence-out evidence.json --feedback-out feedback.json --json",
      officialImport: "omega bench official-import run-dir --manifest manifest.json --out evidence.json --feedback-out feedback.json --json",
      officialGate: "omega bench official-gate evidence.json --preset leaderboard-top5 --require-bridge-verification --out gate.json --json",
      dashboard: "omega bench dashboard --official-evidence evidence.json --gate-result gate.json --out dashboard.json --json",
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
    summary: "fixture"
  };
}

async function captureJson(
  writes: string[],
  action: () => Promise<number>
): Promise<{ readonly exitCode: number; readonly output: any }> {
  writes.length = 0;
  const exitCode = await action();
  return {
    exitCode,
    output: JSON.parse(writes.join("")) as any
  };
}

function shellQuoteForTest(value: string): string {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function saveAttemptFeedbackPatchEvidence(storePath: string, taskId: string): Promise<void> {
  const store = await SqliteOmegaDelegatedWorkArtifactStore.open(storePath);
  try {
    const patch = createOmegaWorkerPatchCaptureFromGit({
      captureId: `tb-patch-${taskId}`,
      createdAt: "2026-06-05T00:00:00.000Z",
      method: "git-working-tree",
      workspaceRef: "file:/workspace",
      baseRef: "base",
      headRef: "head",
      sessionId: `terminal-bench-repair-${taskId}`,
      statusPorcelain: " M solution.py\n",
      numstat: "3\t1\tsolution.py\n",
      diffText: [
        "diff --git a/solution.py b/solution.py",
        "index 0000000..1111111 100644",
        "--- a/solution.py",
        "+++ b/solution.py",
        "@@ -1 +1,3 @@",
        "-pass",
        "+def solve():",
        "+    return 'omega'"
      ].join("\n"),
      metadata: { taskId }
    });
    const patchRecord = await store.save({
      id: `tb-patch-record-${taskId}`,
      artifact: patch,
      source: "test:bench-attempt-feedback",
      tags: ["terminal-bench", taskId]
    });
    const policy = evaluateOmegaWorkerPatchPolicy(patch, {
      evalId: `tb-patch-policy-${taskId}`,
      evaluatedAt: "2026-06-05T00:01:00.000Z",
      evidenceRefs: [`omega://delegated-work-artifact-records/${patchRecord.id}`],
      metadata: {
        taskId,
        patchRecordId: patchRecord.id
      }
    });
    await store.save({
      id: `tb-patch-policy-record-${taskId}`,
      artifact: policy,
      source: "test:bench-attempt-feedback",
      tags: ["terminal-bench", taskId]
    });
  } finally {
    store.close();
  }
}

async function createOfficialEvidenceFixture(
  root: string,
  includeBridgeProof = true,
  includeRetryPolicyBlocker = false,
  options: {
    readonly allResolved?: boolean;
    readonly includeExecutedCommand?: boolean;
    readonly launcher?: "direct" | "uvx";
    readonly agentKwargs?: readonly string[];
  } = {}
): Promise<{
  readonly evidencePath: string;
  readonly gatePath: string;
  readonly evidence: Awaited<ReturnType<typeof importTerminalBenchOfficialRunEvidence>>;
}> {
  const runDir = path.join(root, "official-run");
  await mkdir(runDir, { recursive: true });
  const manifest = createTerminalBenchOfficialRunManifestForPolicyPreset("public-subset", {
    agent: "omega-terminal-agent",
    model: "futureagi/omega-terminal",
    outputPath: runDir,
    runId: "readiness-proof",
    taskIds: ["task-a", "task-b"],
    ...(options.agentKwargs !== undefined ? { agentKwargs: options.agentKwargs } : {}),
    ...(options.launcher !== undefined ? { launcher: options.launcher } : {})
  });
  await writeFile(
    path.join(runDir, "run_metadata.json"),
    JSON.stringify(
      {
        run_id: "readiness-proof",
        dataset_name: "terminal-bench",
        dataset_version: "2.0",
        n_tasks: 2
      },
      null,
      2
    ),
    "utf8"
  );
  await writeFile(
    path.join(runDir, "results.json"),
    JSON.stringify(
      {
        results: [
          {
            task_id: "task-a",
            trial_name: "a",
            instruction: "omega-secret-task-a-text",
            is_resolved: true,
            failure_mode: "none",
            ...(includeBridgeProof ? { agent_result: { tool_results: [capturedHarborTerminalExec("bash run-tests.sh")] } } : {}),
            ...(includeBridgeProof ? { bridge_verification: bridgeVerification("bash run-tests.sh", options.includeExecutedCommand === true) } : {}),
            ...(includeRetryPolicyBlocker ? { verification_retry_policy: retryPolicy("retry count exhausted", "proof-format") } : {})
          },
          {
            task_id: "task-b",
            trial_name: "b",
            instruction: "omega-secret-task-b-text",
            is_resolved: options.allResolved === true,
            failure_mode: options.allResolved === true ? "none" : "test_assertion",
            ...(includeBridgeProof ? { agent_result: { tool_results: [capturedHarborTerminalExec("pytest -q")] } } : {}),
            ...(includeBridgeProof ? { bridge_verification: bridgeVerification("pytest -q", options.includeExecutedCommand === true) } : {})
          }
        ]
      },
      null,
      2
    ),
    "utf8"
  );
  const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest });
  const gate = createTerminalBenchOfficialGateResultForPolicyPreset(evidence, "public-subset", {
    minAccuracy: 0.5,
    minResolvedTrials: 1,
    maxUnresolvedTrials: 1
  });
  const evidencePath = path.join(root, "evidence.json");
  const gatePath = path.join(root, "gate.json");
  await writeFile(evidencePath, `${JSON.stringify({ evidence }, null, 2)}\n`, "utf8");
  await writeFile(gatePath, `${JSON.stringify({ gate }, null, 2)}\n`, "utf8");
  return { evidencePath, gatePath, evidence };
}

function expectStrictAlphaPlanningCommand(command: string): void {
  expect(command).toContain("--omega-agent");
  expect(command).not.toContain("--agent-kwarg");
  expect(command).not.toContain("<redacted>");
  for (const key of [
    "omega_code_worker_attempt_timeout_ms",
    "omega_code_worker_process_retry_count",
    "omega_timeout_recovery_max_turns",
    "omega_timeout_recovery_attempt_timeout_ms",
    "omega_verification_retry_attempt_timeout_ms",
    "omega_max_turns",
    "omega_bridge_timeout_sec",
    "omega_verification_retry_count",
    "omega_verification_retry_max_turns"
  ]) {
    expect(command).not.toContain(key);
  }
}

async function createOfficialSmokeEvidenceFixture(root: string): Promise<{
  readonly evidencePath: string;
  readonly evidence: Awaited<ReturnType<typeof importTerminalBenchOfficialRunEvidence>>;
}> {
  const runDir = path.join(root, "official-smoke-run");
  await mkdir(runDir, { recursive: true });
  const manifest = createTerminalBenchOfficialRunManifestForPolicyPreset("public-subset", {
    agent: "omega-terminal-agent",
    model: "futureagi/omega-terminal",
    outputPath: runDir,
    runId: "readiness-smoke-proof",
    nTasks: 1,
    nAttempts: 1,
    nConcurrent: 1,
    agentKwargs: [
      "omega_attempt_strategies=stale",
      "omega_max_turns=8",
      "omega_bridge_timeout_sec=300",
      "omega_verification_retry_count=1",
      "omega_verification_retry_max_turns=8"
    ]
  });
  await writeFile(
    path.join(runDir, "run_metadata.json"),
    JSON.stringify(
      {
        run_id: "readiness-smoke-proof",
        dataset_name: "terminal-bench",
        dataset_version: "2.0",
        n_tasks: 1,
        n_attempts: 1
      },
      null,
      2
    ),
    "utf8"
  );
  await writeFile(
    path.join(runDir, "results.json"),
    JSON.stringify(
      {
        results: [
          {
            task_id: "task-smoke",
            trial_name: "smoke",
            instruction: "omega-secret-smoke-task-text",
            is_resolved: true,
            failure_mode: "none",
            agent_result: {
              tool_results: [capturedHarborTerminalExec("bash run-tests.sh")]
            },
            bridge_verification: bridgeVerification("bash run-tests.sh", true)
          }
        ]
      },
      null,
      2
    ),
    "utf8"
  );
  const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest });
  const evidencePath = path.join(root, "smoke.evidence.json");
  await writeFile(evidencePath, `${JSON.stringify({ evidence }, null, 2)}\n`, "utf8");
  return { evidencePath, evidence };
}

async function createAttemptFeedbackFixture(
  writes: string[],
  root: string,
  evidencePath: string,
  name: string
): Promise<{
  readonly attemptFeedbackPath: string;
  readonly bridgeHint: string;
}> {
  const attemptFeedbackPath = path.join(root, `${name}.attempt-feedback.json`);
  const result = await captureJson(writes, () => benchAttemptFeedbackCommand([
    "--official-evidence",
    evidencePath,
    "--out",
    attemptFeedbackPath,
    "--json"
  ]));
  expect(result.exitCode).toBe(0);
  const bridgeHint = terminalBenchAttemptFeedbackBridgeHint(result.output.feedback);
  if (bridgeHint === undefined) {
    throw new Error("Expected attempt feedback to produce a bridge hint.");
  }
  return {
    attemptFeedbackPath,
    bridgeHint
  };
}

async function createBridgeGapAttemptFeedbackFixture(
  writes: string[],
  root: string,
  name: string
): Promise<{
  readonly attemptFeedbackPath: string;
  readonly bridgeHint: string;
}> {
  const source = await createOfficialEvidenceFixture(path.join(root, `${name}-feedback-source`), false);
  return createAttemptFeedbackFixture(writes, root, source.evidencePath, name);
}

async function createLeaderboardTop5EvidenceFixture(root: string, passAt5: number, allResolved = false): Promise<{
  readonly evidencePath: string;
  readonly gatePath: string;
  readonly evidence: Awaited<ReturnType<typeof importTerminalBenchOfficialRunEvidence>>;
}> {
  const runDir = path.join(root, "leaderboard-run");
  await mkdir(runDir, { recursive: true });
  const manifest = createTerminalBenchOfficialRunManifestForPolicyPreset("leaderboard-top5", {
    agent: "omega-terminal-agent",
    model: "futureagi/omega-terminal",
    outputPath: runDir,
    runId: "readiness-top5"
  });
  await writeFile(
    path.join(runDir, "run_metadata.json"),
    JSON.stringify(
      {
        run_id: "readiness-top5",
        dataset_name: "terminal-bench",
        dataset_version: "2.0"
      },
      null,
      2
    ),
    "utf8"
  );
  await writeFile(
    path.join(runDir, "results.json"),
    JSON.stringify(
      {
        pass_at_k: {
          "5": passAt5
        },
        results: [
          {
            task_id: "task-a",
            trial_name: "a",
            instruction: "omega-secret-task-a-text",
            is_resolved: true,
            failure_mode: "none",
            agent_result: {
              tool_results: [capturedHarborTerminalExec("bash run-tests.sh")]
            },
            bridge_verification: bridgeVerification("bash run-tests.sh", allResolved)
          },
          {
            task_id: "task-b",
            trial_name: "b",
            instruction: "omega-secret-task-b-text",
            is_resolved: allResolved,
            failure_mode: allResolved ? "none" : "test_assertion",
            agent_result: {
              tool_results: [capturedHarborTerminalExec("pytest -q")]
            },
            bridge_verification: bridgeVerification("pytest -q", allResolved)
          }
        ]
      },
      null,
      2
    ),
    "utf8"
  );
  const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest });
  const gate = createTerminalBenchOfficialGateResultForPolicyPreset(evidence, "leaderboard-top5");
  const evidencePath = path.join(root, "top5-evidence.json");
  const gatePath = path.join(root, "top5-gate.json");
  await writeFile(evidencePath, `${JSON.stringify({ evidence }, null, 2)}\n`, "utf8");
  await writeFile(gatePath, `${JSON.stringify({ gate }, null, 2)}\n`, "utf8");
  return { evidencePath, gatePath, evidence };
}

function bridgeVerification(command: string, _includeExecutedCommand = false): Record<string, unknown> {
  const observedOutput = bridgeVerificationObservedOutput(command);
  return {
    protocol: "omega-terminal-bench-bridge-verification/v0",
    status: "passed",
    passed: true,
    missingFields: [],
    verificationCommand: command,
    observedOutput,
    assetGrounding: "run-tests.sh and tests/test_expected.py public verifier files were inspected",
    notStubReason: "actual implementation reads supplied inputs and verifies concrete output behavior",
    executedCommand: {
      commandSha256: terminalBenchBridgeVerificationCommandSha256(command),
      commandPreview: command,
      exitCode: 0,
      timedOut: false,
      outputPreview: observedOutput
    }
  };
}

function bridgeVerificationObservedOutput(command: string): string {
  return `${command} exit code 0 with verifier output result=accepted for the public task harness`;
}

function capturedHarborTerminalExec(command: string): Record<string, unknown> {
  const observedOutput = bridgeVerificationObservedOutput(command);
  return {
    name: "terminal.exec",
    ok: true,
    contentPreview: JSON.stringify({
      exitCode: 0,
      timedOut: false,
      stdout: observedOutput,
      stderr: ""
    }),
    terminalExec: {
      commandSha256: terminalBenchBridgeVerificationCommandSha256(command),
      commandPreview: command,
      exitCode: 0,
      timedOut: false
    }
  };
}

function retryPolicy(stoppedReason: string, focus: string): Record<string, unknown> {
  return {
    max_retries: 1,
    retry_max_turns: 12,
    retries_used: 1,
    plans: [
      {
        protocol: "omega-terminal-bench-bridge-retry-plan/v0",
        should_retry: true,
        attempt_ordinal: 0,
        next_attempt_ordinal: 1,
        max_retries: 1,
        max_turns: 12,
        focus
      },
      {
        protocol: "omega-terminal-bench-bridge-retry-plan/v0",
        should_retry: false,
        attempt_ordinal: 1,
        max_retries: 1,
        max_turns: 12,
        focus,
        stopped_reason: stoppedReason
      }
    ]
  };
}

function repairResult(
  id: string,
  taskId: string,
  primaryCategory: "syntax_or_compile_error"
): TerminalBenchRepairRunResult {
  return {
    id,
    taskId,
    status: "failed",
    inheritedSteps: 0,
    startedAt: "2026-06-04T00:00:00.000Z",
    endedAt: "2026-06-04T00:00:01.000Z",
    durationMs: 1_000,
    iterationsCompleted: 1,
    steps: [],
    finalValidation: {
      taskId,
      passed: false,
      durationMs: 1_000,
      command: "pnpm test",
      pristineGraded: true,
      result: {
        exitCode: 1,
        stdout: "",
        stderr: "TypeScript compile failed",
        timedOut: false
      }
    },
    failureAnalysis: {
      generatedAt: "2026-06-04T00:00:01.000Z",
      primaryCategory,
      findings: [],
      learningSignals: [],
      finalExitCode: 1,
      finalTimedOut: false
    }
  };
}

function passedRepairResult(id: string, taskId: string): TerminalBenchRepairRunResult {
  const phases: TerminalBenchRepairRunResult["steps"][number]["phase"][] = [
    "inspect",
    "hypothesize",
    "edit",
    "narrow-test",
    "full-test"
  ];
  return {
    id,
    taskId,
    status: "passed",
    inheritedSteps: 0,
    startedAt: "2026-06-04T00:00:00.000Z",
    endedAt: "2026-06-04T00:00:02.000Z",
    durationMs: 2_000,
    iterationsCompleted: 1,
    steps: phases.map((phase, index) => ({
      iteration: 1,
      stepId: `${phase}-${index + 1}`,
      phase,
      title: phase,
      status: phase === "full-test" ? "validation-passed" : "completed",
      durationMs: 10,
      outputPreview: phase,
      toolResults: [],
      runId: `run-${phase}`,
      traceId: `trace-${phase}`
    })),
    finalValidation: {
      taskId,
      passed: true,
      durationMs: 1_000,
      command: "bash run-tests.sh",
      pristineGraded: true,
      result: {
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        timedOut: false
      }
    },
    integrity: {
      antiLeakChecksPassed: true,
      integrityFailed: false,
      pristineGraded: true,
      violations: []
    }
  };
}

describe("fw107b r9: a stored key typed as --require-module never reaches the saved receipt", () => {
  it("masks it, by exact value, in the receipt the blocked run-next writes, and keeps the receipt an object", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-top5-run-next-stored-key-"));
    const key = "3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8b";
    const savedHome = process.env.OMEGA_HOME;
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    try {
      await writeFile(path.join(tmp, "connect.json"), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { mistral: { vendor: "mistral", authMode: "apiKey", secret: key } } }), { mode: 0o600 });
      process.env.OMEGA_HOME = tmp;
      const fixture = await createOfficialEvidenceFixture(tmp, false);
      const scoreLoopOut = path.join(tmp, "score-loop.json");
      await captureJson(writes, () => benchScoreLoopCommand(["--official-evidence", fixture.evidencePath, "--preset", "leaderboard-top5", "--target-score", "0.83", "--out", scoreLoopOut, "--json"]));
      const priorityOut = path.join(tmp, "top5-priority.json");
      await captureJson(writes, () => benchTop5PriorityPlanCommand([scoreLoopOut, "--out", priorityOut, "--json"]));
      const receiptOut = path.join(tmp, "blocked.receipt.json");
      const result = await captureJson(writes, () => benchTop5PriorityRunNextCommand([priorityOut, "--require-module", key, "--out", receiptOut, "--json"]));
      expect(result.exitCode).not.toBe(0);
      const saved = await readFile(receiptOut, "utf8");
      expect(saved).not.toContain(key);
      expect(JSON.parse(saved)).toMatchObject({ protocol: "omega-terminal-bench-top5-priority-run-next/v0" });
    } finally {
      writeSpy.mockRestore();
      if (savedHome === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = savedHome;
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

