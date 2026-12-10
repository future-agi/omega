import { describe, expect, it } from "vitest";
import { codeWorkerProofInputPlan } from "./code-worker-proof-inputs.js";

describe("code-worker proof input plan", () => {
  it("keeps proof outputs optional when no readiness output is requested", () => {
    const plan = codeWorkerProofInputPlan({
      args: ["--now", "2026-06-05T00:00:00.000Z"],
      baseDir: "/workspace"
    });

    expect(plan).toMatchObject({
      generatedAt: "2026-06-05T00:00:00.000Z",
      requirements: expect.objectContaining({
        requireNoUiPrototypeReady: false,
        requirePatchIntegration: false,
        requireBenchmarkReady: false
      })
    });
    expect(plan.proofOut).toBeUndefined();
    expect(plan.proofReleaseEvidenceOut).toBeUndefined();
    expect(plan.prototypeReadinessOut).toBeUndefined();
  });

  it("fans strict no-UI readiness into all required proof gates and default artifact paths", () => {
    const plan = codeWorkerProofInputPlan({
      args: [
        "--strict-no-ui-prototype",
        "--prototype-readiness-out",
        "/workspace/.omega/no-ui-prototype-readiness.json"
      ],
      baseDir: "/workspace",
      now: "2026-06-05T01:00:00.000Z"
    });

    expect(plan.generatedAt).toBe("2026-06-05T01:00:00.000Z");
    expect(plan.proofOut).toBe("/workspace/.omega/code-worker-proof.json");
    expect(plan.proofReleaseEvidenceOut).toBe("/workspace/.omega/code-worker-proof-release-evidence.json");
    expect(plan.benchmarkDashboardPath).toBe("/workspace/.omega/bench-dashboard.json");
    expect(plan.benchmarkTop5PriorityPlanPath).toBe("/workspace/.omega/bench-dashboard.top5-priority-plan.json");
    expect(plan.benchmarkTop5PriorityRunNextReceiptPath).toBe("/workspace/.omega/bench-dashboard.top5-priority-run-next.receipt.json");
    expect(plan.benchmarkScoreLadderRunChainReceiptPath).toBe("/workspace/.omega/bench-dashboard.score-ladder-run-chain.receipt.json");
    expect(plan.benchmarkScoreLoopRunNextReceiptPath).toBe("/workspace/.omega/bench-dashboard.score-loop-run-next.receipt.json");
    expect(plan.benchmarkScoreLoopRunChainReceiptPath).toBe("/workspace/.omega/bench-dashboard.score-loop-run-chain.receipt.json");
    expect(plan.benchmarkScoreLoopRepairChainReceiptPath).toBe("/workspace/.omega/bench-dashboard.score-loop-repair-chain.receipt.json");
    expect(plan.benchmarkScoreLoopRepairCycleRunReceiptPath).toBe("/workspace/.omega/bench-dashboard.score-loop-repair-cycle-run.receipt.json");
    expect(plan.benchmarkScoreLoopRepairCycleCompareReceiptPath).toBe("/workspace/.omega/bench-dashboard.score-loop-repair-cycle-compare.receipt.json");
    expect(plan.agentOrchestrationReceiptPath).toBe("/workspace/.omega/agent-orchestration.receipt.json");
    expect(plan.dispatchRunEvalPath).toBe("/workspace/.omega/dispatch-run.eval.json");
    expect(plan.workerSupervisorPoolEvalPath).toBe("/workspace/.omega/worker-pool.eval.json");
    expect(plan.workerRecoveryExecutionPath).toBe("/workspace/.omega/worker-recovery-execution.json");
    expect(plan.speechProviderConformancePath).toBe("/workspace/.omega/speech-provider-conformance.json");
    expect(plan.requirements).toMatchObject({
      requireNoUiPrototypeReady: true,
      requireReplSession: true,
      requirePatchIntegration: true,
      requirePatchLifecycle: true,
      requireBenchmarkReady: true,
      requireBenchmarkLeaderboardReady: true,
      requireRealtimeSpeech: true,
      requireSpeechProviderConformanceReady: true,
      requireAgentOrchestrationReady: true,
      requireDispatchRunEvalReady: true,
      requireWorkerSupervisorPoolEvalReady: true,
      requireWorkerRecoveryExecutionReady: true
    });
  });

  it("preserves explicit path aliases and release server handles", () => {
    const plan = codeWorkerProofInputPlan({
      args: [
        "--proof-out",
        "proof.json",
        "--readiness-out",
        "readiness.json",
        "--release-evidence-out",
        "release-evidence.json",
        "--benchmark-dashboard",
        "bench.json",
        "--terminal-bench-top5-priority-plan",
        "top5.json",
        "--terminal-bench-top5-priority-run-next-receipt",
        "top5-run-next.json",
        "--terminal-bench-env-file",
        "terminal-bench.env",
        "--terminal-bench-omega-cli",
        "packages/cli/dist/index.js",
        "--score-loop-run-next-receipt",
        "run-next.json",
        "--score-ladder-run-chain-receipt",
        "ladder-run-chain.json",
        "--score-loop-run-chain-receipt",
        "run-chain.json",
        "--score-loop-repair-chain-receipt",
        "repair-chain.json",
        "--score-loop-repair-cycle-run-receipt",
        "repair-cycle-run.json",
        "--score-loop-repair-cycle-compare-receipt",
        "repair-cycle-compare.json",
        "--orchestration-receipt",
        "orchestration.json",
        "--native-dispatch-run-eval",
        "dispatch.json",
        "--native-worker-pool-eval",
        "pool.json",
        "--worker-recovery-execution-record",
        "recovery.json",
        "--realtime-speech-conformance",
        "speech.json",
        "--require-top5-benchmark-ready",
        "--require-speech-ready",
        "--release-control-plane",
        "http://release.local///",
        "--release-api-key-env",
        "OMEGA_RELEASE_TOKEN"
      ],
      baseDir: "/workspace"
    });

    expect(plan).toMatchObject({
      requestedProofOut: "proof.json",
      proofOut: "proof.json",
      prototypeReadinessOut: "readiness.json",
      requestedProofReleaseEvidenceOut: "release-evidence.json",
      proofReleaseEvidenceOut: "release-evidence.json",
      benchmarkDashboardPath: "bench.json",
      benchmarkTop5PriorityPlanPath: "top5.json",
      benchmarkTop5PriorityRunNextReceiptPath: "top5-run-next.json",
      benchmarkEnvFilePath: "terminal-bench.env",
      benchmarkOmegaCliPath: "packages/cli/dist/index.js",
      benchmarkScoreLadderRunChainReceiptPath: "ladder-run-chain.json",
      benchmarkScoreLoopRunNextReceiptPath: "run-next.json",
      benchmarkScoreLoopRunChainReceiptPath: "run-chain.json",
      benchmarkScoreLoopRepairChainReceiptPath: "repair-chain.json",
      benchmarkScoreLoopRepairCycleRunReceiptPath: "repair-cycle-run.json",
      benchmarkScoreLoopRepairCycleCompareReceiptPath: "repair-cycle-compare.json",
      agentOrchestrationReceiptPath: "orchestration.json",
      dispatchRunEvalPath: "dispatch.json",
      workerSupervisorPoolEvalPath: "pool.json",
      workerRecoveryExecutionPath: "recovery.json",
      speechProviderConformancePath: "speech.json",
      releaseServerUrl: "http://release.local",
      releaseServerApiKeyEnv: "OMEGA_RELEASE_TOKEN",
      requirements: expect.objectContaining({
        requireBenchmarkReady: true,
        requireBenchmarkLeaderboardReady: true,
        requireRealtimeSpeech: true
      })
    });
  });

  it("requires patch lifecycle when any consolidated patch alias is present", () => {
    expect(codeWorkerProofInputPlan({
      args: ["--require-consolidated-patch"],
      baseDir: "/workspace"
    }).requirements).toMatchObject({
      requirePatchLifecycle: true,
      requirePatchIntegration: true
    });
  });
});
