import path from "node:path";
import { createBenchmarkReadinessNextCommands } from "./benchmark-readiness-next-commands.js";

export interface CodeWorkerProofInputRequirements {
  readonly requireNoUiPrototypeReady: boolean;
  readonly requireReplSession: boolean;
  readonly requirePatchIntegration: boolean;
  readonly requirePatchLifecycle: boolean;
  readonly requireBenchmarkReady: boolean;
  readonly requireBenchmarkLeaderboardReady: boolean;
  readonly requireRealtimeSpeech: boolean;
  readonly requireSpeechProviderConformanceReady: boolean;
  readonly requireAgentOrchestrationReady: boolean;
  readonly requireDispatchRunEvalReady: boolean;
  readonly requireWorkerSupervisorPoolEvalReady: boolean;
  readonly requireWorkerRecoveryExecutionReady: boolean;
}

export interface CodeWorkerProofInputPlan {
  readonly generatedAt: string;
  readonly requestedProofOut?: string | undefined;
  readonly prototypeReadinessOut?: string | undefined;
  readonly proofOut?: string | undefined;
  readonly releaseServerUrl?: string | undefined;
  readonly releaseServerApiKeyEnv?: string | undefined;
  readonly requestedProofReleaseEvidenceOut?: string | undefined;
  readonly proofReleaseEvidenceOut?: string | undefined;
  readonly benchmarkDashboardPath?: string | undefined;
  readonly benchmarkEnvFilePath?: string | undefined;
  readonly benchmarkOmegaCliPath?: string | undefined;
  readonly benchmarkTop5PriorityPlanPath?: string | undefined;
  readonly benchmarkTop5PriorityRunNextReceiptPath?: string | undefined;
  readonly benchmarkScoreLadderRunChainReceiptPath?: string | undefined;
  readonly benchmarkScoreLadderCycleRunReceiptPath?: string | undefined;
  readonly benchmarkScoreLoopRunNextReceiptPath?: string | undefined;
  readonly benchmarkScoreLoopRunChainReceiptPath?: string | undefined;
  readonly benchmarkScoreLoopRepairChainReceiptPath?: string | undefined;
  readonly benchmarkScoreLoopRepairCycleRunReceiptPath?: string | undefined;
  readonly benchmarkScoreLoopRepairCycleCompareReceiptPath?: string | undefined;
  readonly benchmarkScoreLoopCycleRunReceiptPath?: string | undefined;
  readonly agentOrchestrationReceiptPath?: string | undefined;
  readonly dispatchRunEvalPath?: string | undefined;
  readonly workerSupervisorPoolEvalPath?: string | undefined;
  readonly workerRecoveryExecutionPath?: string | undefined;
  readonly speechProviderConformancePath?: string | undefined;
  readonly requirements: CodeWorkerProofInputRequirements;
}

export function codeWorkerProofInputPlan(input: {
  readonly args: readonly string[];
  readonly baseDir: string;
  readonly now?: string | undefined;
}): CodeWorkerProofInputPlan {
  const requireNoUiPrototypeReady = hasFlag(input.args, "--require-no-ui-prototype-ready")
    || hasFlag(input.args, "--require-full-no-ui-prototype-ready")
    || hasFlag(input.args, "--require-working-prototype-ready")
    || hasFlag(input.args, "--strict-no-ui-prototype");
  const requirePatchLifecycle = requireNoUiPrototypeReady
    || hasFlag(input.args, "--require-patch-lifecycle")
    || hasFlag(input.args, "--require-patch-release-gate")
    || hasFlag(input.args, "--require-code-worker-patch-release-gate")
    || hasFlag(input.args, "--require-consolidated-patch");
  const requirePatchIntegration = requirePatchLifecycle
    || requireNoUiPrototypeReady
    || hasFlag(input.args, "--require-patch-integration")
    || hasFlag(input.args, "--require-reviewed-patch")
    || hasFlag(input.args, "--require-patch-review")
    || hasFlag(input.args, "--require-merged-patch");
  const requireReplSession = requireNoUiPrototypeReady
    || hasFlag(input.args, "--require-repl-session")
    || hasFlag(input.args, "--require-code-worker-repl-session")
    || hasFlag(input.args, "--require-terminal-cockpit")
    || hasFlag(input.args, "--require-terminal-repl");
  const requireBenchmarkLeaderboardReady = requireNoUiPrototypeReady
    || hasFlag(input.args, "--require-benchmark-leaderboard-ready")
    || hasFlag(input.args, "--require-terminal-bench-top5-ready")
    || hasFlag(input.args, "--require-top5-benchmark-ready");
  const requireBenchmarkReady = requireBenchmarkLeaderboardReady
    || requireNoUiPrototypeReady
    || hasFlag(input.args, "--require-benchmark-ready")
    || hasFlag(input.args, "--require-benchmark-dashboard")
    || hasFlag(input.args, "--require-bench-ready");
  const requireRealtimeSpeech = requireNoUiPrototypeReady
    || hasFlag(input.args, "--require-realtime-speech")
    || hasFlag(input.args, "--require-speech-provider")
    || hasFlag(input.args, "--require-speech-ready");
  const requireSpeechProviderConformanceReady = requireNoUiPrototypeReady
    || hasFlag(input.args, "--require-speech-provider-conformance-ready")
    || hasFlag(input.args, "--require-realtime-speech-conformance")
    || hasFlag(input.args, "--require-speech-conformance-ready");
  const requireAgentOrchestrationReady = requireNoUiPrototypeReady
    || hasFlag(input.args, "--require-agent-orchestration-ready")
    || hasFlag(input.args, "--require-agent-orchestration-receipt")
    || hasFlag(input.args, "--require-agent-orchestration-receipt-ready")
    || hasFlag(input.args, "--require-orchestration-ready");
  const requireDispatchRunEvalReady = requireNoUiPrototypeReady
    || hasFlag(input.args, "--require-dispatch-run-eval-ready")
    || hasFlag(input.args, "--require-delegated-work-dispatch-run-eval")
    || hasFlag(input.args, "--require-native-dispatch-ready");
  const requireWorkerSupervisorPoolEvalReady = requireNoUiPrototypeReady
    || hasFlag(input.args, "--require-worker-pool-eval-ready")
    || hasFlag(input.args, "--require-worker-supervisor-pool-eval")
    || hasFlag(input.args, "--require-native-worker-pool-ready");
  const requireWorkerRecoveryExecutionReady = requireNoUiPrototypeReady
    || hasFlag(input.args, "--require-worker-recovery-execution-ready")
    || hasFlag(input.args, "--require-worker-recovery-ready")
    || hasFlag(input.args, "--require-recovery-execution-ready");
  const prototypeReadinessOut = valueAfter(input.args, "--prototype-readiness-out")
    ?? valueAfter(input.args, "--no-ui-prototype-readiness-out")
    ?? valueAfter(input.args, "--readiness-out");
  const requestedProofOut = valueAfter(input.args, "--out") ?? valueAfter(input.args, "--proof-out");
  const proofOut = requestedProofOut
    ?? (prototypeReadinessOut !== undefined ? path.join(input.baseDir, ".omega", "code-worker-proof.json") : undefined);
  const requestedProofReleaseEvidenceOut = valueAfter(input.args, "--proof-release-evidence-out")
    ?? valueAfter(input.args, "--release-evidence-out")
    ?? valueAfter(input.args, "--delegated-work-release-evidence-out");
  const proofReleaseEvidenceOut = requestedProofReleaseEvidenceOut
    ?? (prototypeReadinessOut !== undefined ? path.join(input.baseDir, ".omega", "code-worker-proof-release-evidence.json") : undefined);
  const benchmarkDashboardPath = valueAfter(input.args, "--bench-dashboard")
    ?? valueAfter(input.args, "--benchmark-dashboard")
    ?? (prototypeReadinessOut !== undefined && requireBenchmarkReady ? path.join(input.baseDir, ".omega", "bench-dashboard.json") : undefined);
  const benchmarkEnvFilePath = valueAfter(input.args, "--benchmark-env-file")
    ?? valueAfter(input.args, "--terminal-bench-env-file")
    ?? valueAfter(input.args, "--bench-env-file");
  const benchmarkOmegaCliPath = valueAfter(input.args, "--benchmark-omega-cli")
    ?? valueAfter(input.args, "--terminal-bench-omega-cli")
    ?? valueAfter(input.args, "--bench-omega-cli");
  const benchmarkReadinessCommands = createBenchmarkReadinessNextCommands({
    baseDir: input.baseDir,
    ...(benchmarkDashboardPath !== undefined ? { benchmarkDashboardPath } : {}),
    ...(benchmarkEnvFilePath !== undefined ? { benchmarkEnvFilePath } : {}),
    ...(benchmarkOmegaCliPath !== undefined ? { benchmarkOmegaCliPath } : {}),
    requireBenchmarkLeaderboardReady
  });
  const benchmarkScoreLoopRunNextReceiptPath = valueAfter(input.args, "--benchmark-score-loop-run-next-receipt")
    ?? valueAfter(input.args, "--score-loop-run-next-receipt")
    ?? valueAfter(input.args, "--benchmark-run-next-receipt")
    ?? (prototypeReadinessOut !== undefined && requireBenchmarkReady ? benchmarkReadinessCommands.benchmarkScoreLoopRunNextReceiptPath : undefined);
  const benchmarkTop5PriorityPlanPath = valueAfter(input.args, "--benchmark-top5-priority-plan")
    ?? valueAfter(input.args, "--benchmark-top-5-priority-plan")
    ?? valueAfter(input.args, "--top5-priority-plan")
    ?? valueAfter(input.args, "--terminal-bench-top5-priority-plan")
    ?? (prototypeReadinessOut !== undefined && requireBenchmarkReady ? benchmarkReadinessCommands.benchmarkTop5PriorityPlanPath : undefined);
  const benchmarkTop5PriorityRunNextReceiptPath = valueAfter(input.args, "--benchmark-top5-priority-run-next-receipt")
    ?? valueAfter(input.args, "--benchmark-top-5-priority-run-next-receipt")
    ?? valueAfter(input.args, "--top5-priority-run-next-receipt")
    ?? valueAfter(input.args, "--terminal-bench-top5-priority-run-next-receipt")
    ?? (prototypeReadinessOut !== undefined && requireBenchmarkReady ? benchmarkReadinessCommands.benchmarkTop5PriorityRunNextReceiptPath : undefined);
  const benchmarkScoreLadderRunChainReceiptPath = valueAfter(input.args, "--benchmark-score-ladder-run-chain-receipt")
    ?? valueAfter(input.args, "--score-ladder-run-chain-receipt")
    ?? valueAfter(input.args, "--benchmark-ladder-run-chain-receipt")
    ?? (prototypeReadinessOut !== undefined && requireBenchmarkReady ? benchmarkReadinessCommands.benchmarkScoreLadderRunChainReceiptPath : undefined);
  const benchmarkScoreLadderCycleRunReceiptPath = valueAfter(input.args, "--benchmark-score-ladder-cycle-run-receipt")
    ?? valueAfter(input.args, "--score-ladder-cycle-run-receipt")
    ?? valueAfter(input.args, "--benchmark-ladder-cycle-run-receipt")
    ?? (prototypeReadinessOut !== undefined && requireBenchmarkReady ? benchmarkReadinessCommands.benchmarkScoreLadderCycleRunReceiptPath : undefined);
  const benchmarkScoreLoopRunChainReceiptPath = valueAfter(input.args, "--benchmark-score-loop-run-chain-receipt")
    ?? valueAfter(input.args, "--score-loop-run-chain-receipt")
    ?? valueAfter(input.args, "--benchmark-run-chain-receipt")
    ?? (prototypeReadinessOut !== undefined && requireBenchmarkReady ? benchmarkReadinessCommands.benchmarkScoreLoopRunChainReceiptPath : undefined);
  const benchmarkScoreLoopRepairChainReceiptPath = valueAfter(input.args, "--benchmark-score-loop-repair-chain-receipt")
    ?? valueAfter(input.args, "--score-loop-repair-chain-receipt")
    ?? valueAfter(input.args, "--benchmark-repair-chain-receipt")
    ?? valueAfter(input.args, "--repair-chain-receipt")
    ?? (prototypeReadinessOut !== undefined && requireBenchmarkReady ? benchmarkReadinessCommands.benchmarkRepairQueueRunChainReceiptPath : undefined);
  const benchmarkScoreLoopRepairCycleRunReceiptPath = valueAfter(input.args, "--benchmark-score-loop-repair-cycle-run-receipt")
    ?? valueAfter(input.args, "--score-loop-repair-cycle-run-receipt")
    ?? valueAfter(input.args, "--benchmark-repair-cycle-run-receipt")
    ?? valueAfter(input.args, "--repair-cycle-run-receipt")
    ?? (prototypeReadinessOut !== undefined && requireBenchmarkReady ? benchmarkReadinessCommands.benchmarkRepairQueueRunCycleReceiptPath : undefined);
  const benchmarkScoreLoopRepairCycleCompareReceiptPath = valueAfter(input.args, "--benchmark-score-loop-repair-cycle-compare-receipt")
    ?? valueAfter(input.args, "--score-loop-repair-cycle-compare-receipt")
    ?? valueAfter(input.args, "--benchmark-repair-cycle-compare-receipt")
    ?? valueAfter(input.args, "--repair-cycle-compare-receipt")
    ?? (prototypeReadinessOut !== undefined && requireBenchmarkReady ? benchmarkReadinessCommands.benchmarkRepairQueueRunCompareReceiptPath : undefined);
  const benchmarkScoreLoopCycleRunReceiptPath = valueAfter(input.args, "--benchmark-score-loop-cycle-run-receipt")
    ?? valueAfter(input.args, "--score-loop-cycle-run-receipt")
    ?? valueAfter(input.args, "--benchmark-cycle-run-receipt")
    ?? (prototypeReadinessOut !== undefined && requireBenchmarkReady ? benchmarkReadinessCommands.benchmarkScoreLoopCycleRunReceiptPath : undefined);

  return {
    generatedAt: valueAfter(input.args, "--now") ?? input.now ?? new Date().toISOString(),
    requestedProofOut,
    prototypeReadinessOut,
    proofOut,
    releaseServerUrl: releaseServerUrlFromArgs(input.args),
    releaseServerApiKeyEnv: releaseServerApiKeyEnvFromArgs(input.args),
    requestedProofReleaseEvidenceOut,
    proofReleaseEvidenceOut,
    benchmarkDashboardPath,
    benchmarkEnvFilePath,
    benchmarkOmegaCliPath,
    benchmarkTop5PriorityPlanPath,
    benchmarkTop5PriorityRunNextReceiptPath,
    benchmarkScoreLadderRunChainReceiptPath,
    benchmarkScoreLadderCycleRunReceiptPath,
    benchmarkScoreLoopRunNextReceiptPath,
    benchmarkScoreLoopRunChainReceiptPath,
    benchmarkScoreLoopRepairChainReceiptPath,
    benchmarkScoreLoopRepairCycleRunReceiptPath,
    benchmarkScoreLoopRepairCycleCompareReceiptPath,
    benchmarkScoreLoopCycleRunReceiptPath,
    agentOrchestrationReceiptPath: valueAfter(input.args, "--agent-orchestration-receipt")
      ?? valueAfter(input.args, "--orchestration-receipt")
      ?? valueAfter(input.args, "--team-receipt")
      ?? valueAfter(input.args, "--runtime-session-orchestration-receipt")
      ?? (prototypeReadinessOut !== undefined && requireAgentOrchestrationReady ? path.join(input.baseDir, ".omega", "agent-orchestration.receipt.json") : undefined),
    dispatchRunEvalPath: valueAfter(input.args, "--dispatch-run-eval")
      ?? valueAfter(input.args, "--delegated-work-dispatch-run-eval")
      ?? valueAfter(input.args, "--native-dispatch-run-eval")
      ?? (prototypeReadinessOut !== undefined && requireDispatchRunEvalReady ? path.join(input.baseDir, ".omega", "dispatch-run.eval.json") : undefined),
    workerSupervisorPoolEvalPath: valueAfter(input.args, "--worker-pool-eval")
      ?? valueAfter(input.args, "--worker-supervisor-pool-eval")
      ?? valueAfter(input.args, "--native-worker-pool-eval")
      ?? (prototypeReadinessOut !== undefined && requireWorkerSupervisorPoolEvalReady ? path.join(input.baseDir, ".omega", "worker-pool.eval.json") : undefined),
    workerRecoveryExecutionPath: valueAfter(input.args, "--worker-recovery-execution")
      ?? valueAfter(input.args, "--recovery-execution")
      ?? valueAfter(input.args, "--worker-recovery-execution-record")
      ?? (prototypeReadinessOut !== undefined && requireWorkerRecoveryExecutionReady ? path.join(input.baseDir, ".omega", "worker-recovery-execution.json") : undefined),
    speechProviderConformancePath: valueAfter(input.args, "--speech-provider-conformance")
      ?? valueAfter(input.args, "--speech-provider-conformance-report")
      ?? valueAfter(input.args, "--realtime-speech-conformance")
      ?? (prototypeReadinessOut !== undefined && requireSpeechProviderConformanceReady ? path.join(input.baseDir, ".omega", "speech-provider-conformance.json") : undefined),
    requirements: {
      requireNoUiPrototypeReady,
      requireReplSession,
      requirePatchIntegration,
      requirePatchLifecycle,
      requireBenchmarkReady,
      requireBenchmarkLeaderboardReady,
      requireRealtimeSpeech,
      requireSpeechProviderConformanceReady,
      requireAgentOrchestrationReady,
      requireDispatchRunEvalReady,
      requireWorkerSupervisorPoolEvalReady,
      requireWorkerRecoveryExecutionReady
    }
  };
}

function releaseServerUrlFromArgs(args: readonly string[]): string | undefined {
  const serverUrl = valueAfter(args, "--release-server") ??
    valueAfter(args, "--release-api-server") ??
    valueAfter(args, "--release-control-plane");
  return serverUrl !== undefined ? withoutTrailingSlashes(serverUrl) : undefined;
}

function releaseServerApiKeyEnvFromArgs(args: readonly string[]): string | undefined {
  return valueAfter(args, "--release-server-api-key-env") ??
    valueAfter(args, "--release-api-key-env");
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  return args[index + 1];
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

// Imported last (hoisted) so the lines above keep their numbers (docs cite them).
import { withoutTrailingSlashes } from "./edge-runs.js";
