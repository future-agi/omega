import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  OMEGA_NO_UI_ARTIFACT_PRODUCER_PLAN_PROTOCOL,
  createOmegaNoUiPrototypeReadinessFromArtifacts,
  isOmegaNoUiPrototypeReadiness,
  omegaNoUiPrototypeHandoffVerdict,
  omegaNoUiPrototypeReadinessConsistencyBlockers,
  omegaNoUiPrototypeReadinessToJson,
  summarizeOmegaNoUiPrototypeReadiness,
  type JsonObject,
  type JsonValue
} from "@omega/core";
import {
  createServeSpeechProvider,
  loadServeEnvFromArgs,
  serveSpeechProviderSetupToJson
} from "./serve-speech-provider.js";
import { createBenchmarkReadinessNextCommands } from "./benchmark-readiness-next-commands.js";
import { createNoUiPrototypeArtifactProducerPlan } from "./prototype-artifact-plan.js";

export interface PrototypeCommandIo {
  readonly cwd?: string;
  readonly stdout?: {
    write(chunk: string): void;
  };
}

export async function prototypeCommand(args: readonly string[], io: PrototypeCommandIo = {}): Promise<number> {
  const command = args[0];
  if (!command || command === "help" || command === "--help") {
    printPrototypeHelp(io);
    return 0;
  }
  if (command === "readiness" || command === "status" || command === "proof") {
    return prototypeReadiness(args.slice(1), io);
  }
  if (command === "artifact-plan" || command === "work-order" || command === "next" || command === "plan") {
    return prototypeArtifactPlan(args.slice(1), io);
  }
  throw new Error(`Unknown prototype command: ${command}`);
}

async function prototypeArtifactPlan(args: readonly string[], io: PrototypeCommandIo): Promise<number> {
  const cwd = io.cwd ?? process.cwd();
  const baseDir = path.resolve(cwd, valueAfter(args, "--sandbox-root") ?? valueAfter(args, "--root") ?? ".");
  const readinessPath = resolvePath(cwd, valueAfter(args, "--readiness")
    ?? valueAfter(args, "--prototype-readiness")
    ?? valueAfter(args, "--input")
    ?? path.join(baseDir, ".omega", "no-ui-prototype-readiness.json"));
  const readiness = await readJsonObjectFile(readinessPath);
  if (!isOmegaNoUiPrototypeReadiness(readiness)) {
    throw new Error(`${readinessPath} must contain omega-no-ui-prototype-readiness/v0.`);
  }
  const consistencyBlockers = omegaNoUiPrototypeReadinessConsistencyBlockers(readiness, {
    requireNoUiPrototypeReady: hasFlag(args, "--require-no-ui-prototype-ready")
      || hasFlag(args, "--strict-no-ui-prototype")
  });
  const integrityBlockers = consistencyBlockers.filter(isReadinessPacketIntegrityBlocker);
  const readinessBlockers = consistencyBlockers.filter((blocker) => !isReadinessPacketIntegrityBlocker(blocker));
  const next = objectField(readiness, "next");
  const plan = objectField(next, "artifactProducerPlan");
  if (plan === undefined || plan.protocol !== OMEGA_NO_UI_ARTIFACT_PRODUCER_PLAN_PROTOCOL) {
    throw new Error(`${readinessPath} does not contain next.artifactProducerPlan ${OMEGA_NO_UI_ARTIFACT_PRODUCER_PLAN_PROTOCOL}.`);
  }
  const readinessRegenerationCommand = stringField(next, "prototypeReadinessCommand");
  const summary = artifactPlanSummary(readinessPath, plan, {
    integrityBlockers,
    readinessBlockers,
    consistencyBlockers,
    readinessStatus: readiness.status,
    readinessReady: readiness.ready,
    ...(readinessRegenerationCommand !== undefined ? { readinessRegenerationCommand } : {})
  });
  const summaryOut = valueAfter(args, "--out") ?? valueAfter(args, "--summary-out");
  const commandsOut = valueAfter(args, "--commands-out")
    ?? valueAfter(args, "--script-out")
    ?? valueAfter(args, "--work-order-out");
  const nextCommandOut = valueAfter(args, "--next-command-out")
    ?? valueAfter(args, "--next-out")
    ?? valueAfter(args, "--next-script-out");
  const response = cleanJsonObject({
    ...summary,
    ...(summaryOut !== undefined ? { summaryOut: resolvePath(cwd, summaryOut) } : {}),
    ...(commandsOut !== undefined ? { commandsOut: resolvePath(cwd, commandsOut) } : {}),
    ...(nextCommandOut !== undefined ? { nextCommandOut: resolvePath(cwd, nextCommandOut) } : {})
  });
  if (summaryOut !== undefined) {
    await writeJsonFile(resolvePath(cwd, summaryOut), response);
  }
  if (commandsOut !== undefined) {
    await writeTextFile(resolvePath(cwd, commandsOut), artifactPlanCommandScript(response));
  }
  if (nextCommandOut !== undefined) {
    await writeTextFile(resolvePath(cwd, nextCommandOut), artifactPlanNextCommandScript(response));
  }
  if (hasFlag(args, "--json")) {
    writeJson(io, response);
  } else {
    writeText(io, artifactPlanText(response));
  }
  return hasFlag(args, "--check") && (summary.ready !== true || consistencyBlockers.length > 0) ? 1 : 0;
}

async function prototypeReadiness(args: readonly string[], io: PrototypeCommandIo): Promise<number> {
  const cwd = io.cwd ?? process.cwd();
  const baseDir = path.resolve(cwd, valueAfter(args, "--sandbox-root") ?? valueAfter(args, "--root") ?? ".");
  const requireNoUiPrototypeReady = hasFlag(args, "--require-no-ui-prototype-ready")
    || hasFlag(args, "--require-full-no-ui-prototype-ready")
    || hasFlag(args, "--require-working-prototype-ready")
    || hasFlag(args, "--strict-no-ui-prototype");
  const requireBenchmarkLeaderboardReady = requireNoUiPrototypeReady
    || hasFlag(args, "--require-benchmark-leaderboard-ready")
    || hasFlag(args, "--require-terminal-bench-top5-ready")
    || hasFlag(args, "--require-top5-benchmark-ready");
  const requireBenchmarkReady = requireBenchmarkLeaderboardReady
    || requireNoUiPrototypeReady
    || hasFlag(args, "--require-benchmark-ready")
    || hasFlag(args, "--require-benchmark-dashboard")
    || hasFlag(args, "--require-bench-ready");
  const requireCodeWorkerPatchIntegrationReady = requireNoUiPrototypeReady
    || hasFlag(args, "--require-code-worker-patch-integration-ready")
    || hasFlag(args, "--require-patch-integration-ready")
    || hasFlag(args, "--require-reviewed-patch")
    || hasFlag(args, "--require-patch-integration");
  const requireCodeWorkerPatchLifecycleReady = requireNoUiPrototypeReady
    || hasFlag(args, "--require-code-worker-patch-lifecycle-ready")
    || hasFlag(args, "--require-patch-lifecycle-ready")
    || hasFlag(args, "--require-patch-release-gate-ready")
    || hasFlag(args, "--require-consolidated-patch");
  const requireCodeWorkerReplSessionReady = requireNoUiPrototypeReady
    || hasFlag(args, "--require-code-worker-repl-session-ready")
    || hasFlag(args, "--require-repl-session-ready")
    || hasFlag(args, "--require-repl-session")
    || hasFlag(args, "--require-terminal-cockpit");
  const requireRealtimeSpeech = requireNoUiPrototypeReady
    || hasFlag(args, "--require-realtime-speech")
    || hasFlag(args, "--require-speech-provider")
    || hasFlag(args, "--require-speech-ready");
  const requireSpeechProviderConformanceReady = requireNoUiPrototypeReady
    || hasFlag(args, "--require-speech-provider-conformance-ready")
    || hasFlag(args, "--require-realtime-speech-conformance")
    || hasFlag(args, "--require-speech-conformance-ready");
  const requireAgentOrchestrationReady = requireNoUiPrototypeReady
    || hasFlag(args, "--require-agent-orchestration-ready")
    || hasFlag(args, "--require-agent-orchestration-receipt")
    || hasFlag(args, "--require-orchestration-ready");
  const requireDispatchRunEvalReady = requireNoUiPrototypeReady
    || hasFlag(args, "--require-dispatch-run-eval-ready")
    || hasFlag(args, "--require-delegated-work-dispatch-run-eval")
    || hasFlag(args, "--require-native-dispatch-ready");
  const requireWorkerSupervisorPoolEvalReady = requireNoUiPrototypeReady
    || hasFlag(args, "--require-worker-pool-eval-ready")
    || hasFlag(args, "--require-worker-supervisor-pool-eval")
    || hasFlag(args, "--require-native-worker-pool-ready");
  const requireWorkerRecoveryExecutionReady = requireNoUiPrototypeReady
    || hasFlag(args, "--require-worker-recovery-execution-ready")
    || hasFlag(args, "--require-worker-recovery-ready")
    || hasFlag(args, "--require-recovery-execution-ready");
  const speechConfigRequested = requireRealtimeSpeech
    || valueAfter(args, "--speech-provider") !== undefined
    || valueAfter(args, "--speech-base-url") !== undefined;
  const codeWorkerProofPath = resolvePath(cwd, valueAfter(args, "--code-worker-proof") ?? valueAfter(args, "--proof") ?? path.join(baseDir, ".omega", "code-worker-proof.json"));
  const proofReleaseEvidencePath = resolvePath(cwd, valueAfter(args, "--proof-release-evidence")
    ?? valueAfter(args, "--release-evidence")
    ?? valueAfter(args, "--delegated-work-release-evidence")
    ?? path.join(baseDir, ".omega", "code-worker-proof-release-evidence.json"));
  const dashboardArg = valueAfter(args, "--bench-dashboard") ?? valueAfter(args, "--benchmark-dashboard");
  const defaultDashboardPath = path.join(baseDir, ".omega", "bench-dashboard.json");
  const benchmarkDashboardPath = dashboardArg !== undefined
    ? resolvePath(cwd, dashboardArg)
    : await fileExists(defaultDashboardPath) || requireBenchmarkReady
      ? defaultDashboardPath
      : undefined;
  const benchmarkEnvFileArg = valueAfter(args, "--benchmark-env-file")
    ?? valueAfter(args, "--terminal-bench-env-file")
    ?? valueAfter(args, "--bench-env-file");
  const benchmarkEnvFilePath = benchmarkEnvFileArg !== undefined
    ? resolvePath(cwd, benchmarkEnvFileArg)
    : undefined;
  const benchmarkOmegaCliArg = valueAfter(args, "--benchmark-omega-cli")
    ?? valueAfter(args, "--terminal-bench-omega-cli")
    ?? valueAfter(args, "--bench-omega-cli");
  const benchmarkOmegaCliPath = benchmarkOmegaCliArg !== undefined
    ? resolvePath(cwd, benchmarkOmegaCliArg)
    : undefined;
  const benchmarkReadinessCommands = createBenchmarkReadinessNextCommands({
    baseDir,
    ...(benchmarkDashboardPath !== undefined ? { benchmarkDashboardPath } : {}),
    ...(benchmarkEnvFilePath !== undefined ? { benchmarkEnvFilePath } : {}),
    ...(benchmarkOmegaCliPath !== undefined ? { benchmarkOmegaCliPath } : {}),
    requireBenchmarkLeaderboardReady
  });
  const benchmarkTop5PriorityPlanArg = valueAfter(args, "--benchmark-top5-priority-plan")
    ?? valueAfter(args, "--benchmark-top-5-priority-plan")
    ?? valueAfter(args, "--top5-priority-plan")
    ?? valueAfter(args, "--terminal-bench-top5-priority-plan");
  const defaultBenchmarkTop5PriorityPlanPath = benchmarkReadinessCommands.benchmarkTop5PriorityPlanPath;
  const benchmarkTop5PriorityPlanPath = benchmarkTop5PriorityPlanArg !== undefined
    ? resolvePath(cwd, benchmarkTop5PriorityPlanArg)
    : await fileExists(defaultBenchmarkTop5PriorityPlanPath) || requireBenchmarkReady
      ? defaultBenchmarkTop5PriorityPlanPath
      : undefined;
  const benchmarkTop5PriorityRunNextReceiptArg = valueAfter(args, "--benchmark-top5-priority-run-next-receipt")
    ?? valueAfter(args, "--benchmark-top-5-priority-run-next-receipt")
    ?? valueAfter(args, "--top5-priority-run-next-receipt")
    ?? valueAfter(args, "--terminal-bench-top5-priority-run-next-receipt");
  const defaultBenchmarkTop5PriorityRunNextReceiptPath = benchmarkReadinessCommands.benchmarkTop5PriorityRunNextReceiptPath;
  const benchmarkTop5PriorityRunNextReceiptPath = benchmarkTop5PriorityRunNextReceiptArg !== undefined
    ? resolvePath(cwd, benchmarkTop5PriorityRunNextReceiptArg)
    : await fileExists(defaultBenchmarkTop5PriorityRunNextReceiptPath) || requireBenchmarkReady
      ? defaultBenchmarkTop5PriorityRunNextReceiptPath
      : undefined;
  const benchmarkScoreLoopRunNextReceiptArg = valueAfter(args, "--benchmark-score-loop-run-next-receipt")
    ?? valueAfter(args, "--score-loop-run-next-receipt")
    ?? valueAfter(args, "--benchmark-run-next-receipt");
  const defaultBenchmarkScoreLoopRunNextReceiptPath = benchmarkReadinessCommands.benchmarkScoreLoopRunNextReceiptPath;
  const benchmarkScoreLoopRunNextReceiptPath = benchmarkScoreLoopRunNextReceiptArg !== undefined
    ? resolvePath(cwd, benchmarkScoreLoopRunNextReceiptArg)
    : await fileExists(defaultBenchmarkScoreLoopRunNextReceiptPath) || requireBenchmarkReady
      ? defaultBenchmarkScoreLoopRunNextReceiptPath
      : undefined;
  const benchmarkScoreLadderRunChainReceiptArg = valueAfter(args, "--benchmark-score-ladder-run-chain-receipt")
    ?? valueAfter(args, "--score-ladder-run-chain-receipt")
    ?? valueAfter(args, "--benchmark-ladder-run-chain-receipt");
  const defaultBenchmarkScoreLadderRunChainReceiptPath = benchmarkReadinessCommands.benchmarkScoreLadderRunChainReceiptPath;
  const benchmarkScoreLadderRunChainReceiptPath = benchmarkScoreLadderRunChainReceiptArg !== undefined
    ? resolvePath(cwd, benchmarkScoreLadderRunChainReceiptArg)
    : await fileExists(defaultBenchmarkScoreLadderRunChainReceiptPath) || requireBenchmarkReady
      ? defaultBenchmarkScoreLadderRunChainReceiptPath
      : undefined;
  const benchmarkScoreLadderCycleRunReceiptArg = valueAfter(args, "--benchmark-score-ladder-cycle-run-receipt")
    ?? valueAfter(args, "--score-ladder-cycle-run-receipt")
    ?? valueAfter(args, "--benchmark-ladder-cycle-run-receipt");
  const defaultBenchmarkScoreLadderCycleRunReceiptPath = benchmarkReadinessCommands.benchmarkScoreLadderCycleRunReceiptPath;
  const benchmarkScoreLadderCycleRunReceiptPath = benchmarkScoreLadderCycleRunReceiptArg !== undefined
    ? resolvePath(cwd, benchmarkScoreLadderCycleRunReceiptArg)
    : await fileExists(defaultBenchmarkScoreLadderCycleRunReceiptPath) || requireBenchmarkReady
      ? defaultBenchmarkScoreLadderCycleRunReceiptPath
      : undefined;
  const benchmarkScoreLoopRunChainReceiptArg = valueAfter(args, "--benchmark-score-loop-run-chain-receipt")
    ?? valueAfter(args, "--score-loop-run-chain-receipt")
    ?? valueAfter(args, "--benchmark-run-chain-receipt");
  const defaultBenchmarkScoreLoopRunChainReceiptPath = benchmarkReadinessCommands.benchmarkScoreLoopRunChainReceiptPath;
  const benchmarkScoreLoopRunChainReceiptPath = benchmarkScoreLoopRunChainReceiptArg !== undefined
    ? resolvePath(cwd, benchmarkScoreLoopRunChainReceiptArg)
    : await fileExists(defaultBenchmarkScoreLoopRunChainReceiptPath) || requireBenchmarkReady
      ? defaultBenchmarkScoreLoopRunChainReceiptPath
      : undefined;
  const benchmarkScoreLoopRepairChainReceiptArg = valueAfter(args, "--benchmark-score-loop-repair-chain-receipt")
    ?? valueAfter(args, "--score-loop-repair-chain-receipt")
    ?? valueAfter(args, "--benchmark-repair-chain-receipt")
    ?? valueAfter(args, "--repair-chain-receipt");
  const defaultBenchmarkScoreLoopRepairChainReceiptPath = benchmarkReadinessCommands.benchmarkRepairQueueRunChainReceiptPath;
  const benchmarkScoreLoopRepairChainReceiptPath = benchmarkScoreLoopRepairChainReceiptArg !== undefined
    ? resolvePath(cwd, benchmarkScoreLoopRepairChainReceiptArg)
    : await fileExists(defaultBenchmarkScoreLoopRepairChainReceiptPath) || requireBenchmarkReady
      ? defaultBenchmarkScoreLoopRepairChainReceiptPath
      : undefined;
  const benchmarkScoreLoopRepairCycleRunReceiptArg = valueAfter(args, "--benchmark-score-loop-repair-cycle-run-receipt")
    ?? valueAfter(args, "--score-loop-repair-cycle-run-receipt")
    ?? valueAfter(args, "--benchmark-repair-cycle-run-receipt")
    ?? valueAfter(args, "--repair-cycle-run-receipt");
  const defaultBenchmarkScoreLoopRepairCycleRunReceiptPath = benchmarkReadinessCommands.benchmarkRepairQueueRunCycleReceiptPath;
  const benchmarkScoreLoopRepairCycleRunReceiptPath = benchmarkScoreLoopRepairCycleRunReceiptArg !== undefined
    ? resolvePath(cwd, benchmarkScoreLoopRepairCycleRunReceiptArg)
    : await fileExists(defaultBenchmarkScoreLoopRepairCycleRunReceiptPath) || requireBenchmarkReady
      ? defaultBenchmarkScoreLoopRepairCycleRunReceiptPath
      : undefined;
  const benchmarkScoreLoopRepairCycleCompareReceiptArg = valueAfter(args, "--benchmark-score-loop-repair-cycle-compare-receipt")
    ?? valueAfter(args, "--score-loop-repair-cycle-compare-receipt")
    ?? valueAfter(args, "--benchmark-repair-cycle-compare-receipt")
    ?? valueAfter(args, "--repair-cycle-compare-receipt");
  const defaultBenchmarkScoreLoopRepairCycleCompareReceiptPath = benchmarkReadinessCommands.benchmarkRepairQueueRunCompareReceiptPath;
  const benchmarkScoreLoopRepairCycleCompareReceiptPath = benchmarkScoreLoopRepairCycleCompareReceiptArg !== undefined
    ? resolvePath(cwd, benchmarkScoreLoopRepairCycleCompareReceiptArg)
    : await fileExists(defaultBenchmarkScoreLoopRepairCycleCompareReceiptPath) || requireBenchmarkReady
      ? defaultBenchmarkScoreLoopRepairCycleCompareReceiptPath
      : undefined;
  const benchmarkScoreLoopCycleRunReceiptArg = valueAfter(args, "--benchmark-score-loop-cycle-run-receipt")
    ?? valueAfter(args, "--score-loop-cycle-run-receipt")
    ?? valueAfter(args, "--benchmark-cycle-run-receipt");
  const defaultBenchmarkScoreLoopCycleRunReceiptPath = benchmarkReadinessCommands.benchmarkScoreLoopCycleRunReceiptPath;
  const benchmarkScoreLoopCycleRunReceiptPath = benchmarkScoreLoopCycleRunReceiptArg !== undefined
    ? resolvePath(cwd, benchmarkScoreLoopCycleRunReceiptArg)
    : await fileExists(defaultBenchmarkScoreLoopCycleRunReceiptPath) || requireBenchmarkReady
      ? defaultBenchmarkScoreLoopCycleRunReceiptPath
      : undefined;
  const agentOrchestrationArg = valueAfter(args, "--agent-orchestration-receipt")
    ?? valueAfter(args, "--orchestration-receipt")
    ?? valueAfter(args, "--team-receipt");
  const defaultAgentOrchestrationReceiptPath = path.join(baseDir, ".omega", "agent-orchestration.receipt.json");
  const agentOrchestrationReceiptPath = agentOrchestrationArg !== undefined
    ? resolvePath(cwd, agentOrchestrationArg)
    : await fileExists(defaultAgentOrchestrationReceiptPath) || requireAgentOrchestrationReady
      ? defaultAgentOrchestrationReceiptPath
      : undefined;
  const dispatchRunEvalArg = valueAfter(args, "--dispatch-run-eval")
    ?? valueAfter(args, "--delegated-work-dispatch-run-eval")
    ?? valueAfter(args, "--native-dispatch-run-eval");
  const defaultDispatchRunEvalPath = path.join(baseDir, ".omega", "dispatch-run.eval.json");
  const dispatchRunEvalPath = dispatchRunEvalArg !== undefined
    ? resolvePath(cwd, dispatchRunEvalArg)
    : await fileExists(defaultDispatchRunEvalPath) || requireDispatchRunEvalReady
      ? defaultDispatchRunEvalPath
      : undefined;
  const workerSupervisorPoolEvalArg = valueAfter(args, "--worker-pool-eval")
    ?? valueAfter(args, "--worker-supervisor-pool-eval")
    ?? valueAfter(args, "--native-worker-pool-eval");
  const defaultWorkerSupervisorPoolEvalPath = path.join(baseDir, ".omega", "worker-pool.eval.json");
  const workerSupervisorPoolEvalPath = workerSupervisorPoolEvalArg !== undefined
    ? resolvePath(cwd, workerSupervisorPoolEvalArg)
    : await fileExists(defaultWorkerSupervisorPoolEvalPath) || requireWorkerSupervisorPoolEvalReady
      ? defaultWorkerSupervisorPoolEvalPath
      : undefined;
  const workerRecoveryExecutionArg = valueAfter(args, "--worker-recovery-execution")
    ?? valueAfter(args, "--recovery-execution")
    ?? valueAfter(args, "--worker-recovery-execution-record");
  const defaultWorkerRecoveryExecutionPath = path.join(baseDir, ".omega", "worker-recovery-execution.json");
  const workerRecoveryExecutionPath = workerRecoveryExecutionArg !== undefined
    ? resolvePath(cwd, workerRecoveryExecutionArg)
    : await fileExists(defaultWorkerRecoveryExecutionPath) || requireWorkerRecoveryExecutionReady
      ? defaultWorkerRecoveryExecutionPath
      : undefined;
  const speechProviderConformanceArg = valueAfter(args, "--speech-provider-conformance")
    ?? valueAfter(args, "--speech-provider-conformance-report")
    ?? valueAfter(args, "--realtime-speech-conformance");
  const defaultSpeechProviderConformancePath = path.join(baseDir, ".omega", "speech-provider-conformance.json");
  const speechProviderConformancePath = speechProviderConformanceArg !== undefined
    ? resolvePath(cwd, speechProviderConformanceArg)
    : await fileExists(defaultSpeechProviderConformancePath) || requireSpeechProviderConformanceReady
      ? defaultSpeechProviderConformancePath
      : undefined;
  const codeWorkerProof = await readJsonObjectIfExists(codeWorkerProofPath);
  const proofReleaseEvidence = await readJsonObjectIfExists(proofReleaseEvidencePath);
  const benchmarkDashboard = benchmarkDashboardPath !== undefined
    ? await readJsonObjectIfExists(benchmarkDashboardPath)
    : undefined;
  const benchmarkTop5PriorityPlan = benchmarkTop5PriorityPlanPath !== undefined
    ? await readJsonObjectIfExists(benchmarkTop5PriorityPlanPath)
    : undefined;
  const benchmarkTop5PriorityRunNextReceipt = benchmarkTop5PriorityRunNextReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkTop5PriorityRunNextReceiptPath)
    : undefined;
  const benchmarkScoreLoopRunNextReceipt = benchmarkScoreLoopRunNextReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLoopRunNextReceiptPath)
    : undefined;
  const benchmarkScoreLadderRunChainReceipt = benchmarkScoreLadderRunChainReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLadderRunChainReceiptPath)
    : undefined;
  const benchmarkScoreLadderCycleRunReceipt = benchmarkScoreLadderCycleRunReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLadderCycleRunReceiptPath)
    : undefined;
  const benchmarkScoreLoopRunChainReceipt = benchmarkScoreLoopRunChainReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLoopRunChainReceiptPath)
    : undefined;
  const benchmarkScoreLoopRepairChainReceipt = benchmarkScoreLoopRepairChainReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLoopRepairChainReceiptPath)
    : undefined;
  const benchmarkScoreLoopRepairCycleRunReceipt = benchmarkScoreLoopRepairCycleRunReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLoopRepairCycleRunReceiptPath)
    : undefined;
  const benchmarkScoreLoopRepairCycleCompareReceipt = benchmarkScoreLoopRepairCycleCompareReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLoopRepairCycleCompareReceiptPath)
    : undefined;
  const benchmarkScoreLoopCycleRunReceipt = benchmarkScoreLoopCycleRunReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLoopCycleRunReceiptPath)
    : undefined;
  const agentOrchestrationReceipt = agentOrchestrationReceiptPath !== undefined
    ? await readJsonObjectIfExists(agentOrchestrationReceiptPath)
    : undefined;
  const dispatchRunEval = dispatchRunEvalPath !== undefined
    ? await readJsonObjectIfExists(dispatchRunEvalPath)
    : undefined;
  const workerSupervisorPoolEval = workerSupervisorPoolEvalPath !== undefined
    ? await readJsonObjectIfExists(workerSupervisorPoolEvalPath)
    : undefined;
  const workerRecoveryExecution = workerRecoveryExecutionPath !== undefined
    ? await readJsonObjectIfExists(workerRecoveryExecutionPath)
    : undefined;
  const speechProviderConformance = speechProviderConformancePath !== undefined
    ? await readJsonObjectIfExists(speechProviderConformancePath)
    : undefined;
  const serveSpeechProvider = speechConfigRequested
    ? createServeSpeechProvider(args, await loadServeEnvFromArgs(args))
    : undefined;
  const serveSpeechProviderConfig = serveSpeechProvider !== undefined
    ? serveSpeechProviderSetupToJson(serveSpeechProvider)
    : undefined;
  const out = valueAfter(args, "--out");
  const releaseServer = valueAfter(args, "--release-server") ??
    valueAfter(args, "--release-api-server") ??
    valueAfter(args, "--release-control-plane");
  const releaseServerArgs = releaseServer !== undefined ? ` --release-server ${shellQuote(releaseServer.replace(/\/+$/, ""))}` : "";
  const releaseServerApiKeyEnv = valueAfter(args, "--release-server-api-key-env") ??
    valueAfter(args, "--release-api-key-env") ??
    valueAfter(args, "--server-api-key-env");
  const releaseServerAuthArgs = releaseServerApiKeyEnv !== undefined
    ? ` --release-server-api-key-env ${shellQuote(releaseServerApiKeyEnv)}`
    : "";
  const agentOrchestrationReleaseArgs = agentOrchestrationReceiptPath !== undefined
    ? ` --agent-orchestration-receipt ${shellQuote(agentOrchestrationReceiptPath)}${requireAgentOrchestrationReady ? " --require-agent-orchestration-receipt-ready" : ""}`
    : "";
  const prototypeReleaseRequiredArg = requireNoUiPrototypeReady
    ? " --require-no-ui-prototype-ready"
    : " --require-prototype-ready";
  const prototypeReleaseGateCommand = out !== undefined
    ? `omega release create --spec omega.agent.json${releaseServerArgs}${releaseServerAuthArgs} --prototype-readiness ${shellQuote(resolvePath(cwd, out))}${prototypeReleaseRequiredArg}${agentOrchestrationReleaseArgs} --json`
    : undefined;
  const codeWorkerServerApiKeyEnv = valueAfter(args, "--code-worker-server-api-key-env") ??
    valueAfter(args, "--proof-server-api-key-env");
  const proofReplayArgs = codeWorkerProofReplayArgs({
    ...(codeWorkerProof !== undefined ? { codeWorkerProof } : {}),
    ...(proofReleaseEvidence !== undefined ? { proofReleaseEvidence } : {}),
    ...(codeWorkerServerApiKeyEnv !== undefined ? { codeWorkerServerApiKeyEnv } : {})
  });
  const defaultDelegatedWorkStorePath = path.join(baseDir, ".omega", "delegated-work.json");
  const defaultMailboxStorePath = path.join(baseDir, ".omega", "agent-mailboxes.json");
  const proofDelegatedWorkStorePath = localStorePathFromProof(codeWorkerProof, "storePath", defaultDelegatedWorkStorePath);
  const proofMailboxStorePath = localStorePathFromProof(codeWorkerProof, "mailboxStorePath", defaultMailboxStorePath);
  const codeWorkerSessionId = stringField(codeWorkerProof, "sessionId") ?? "omega-code-worker-continuity";
  const patchIntegrationServerUrl = hostedServerUrlFromProofPaths(
    stringField(codeWorkerProof, "storePath"),
    stringField(codeWorkerProof, "mailboxStorePath")
  );
  const hostedCodeWorkerServerArgs = patchIntegrationServerUrl !== undefined
    ? `--server ${shellQuote(patchIntegrationServerUrl)}${codeWorkerServerApiKeyEnv !== undefined ? ` --server-api-key-env ${shellQuote(codeWorkerServerApiKeyEnv)}` : ""}`
    : undefined;
  const replSessionSourceArgs = hostedCodeWorkerServerArgs ?? `--store ${shellQuote(proofDelegatedWorkStorePath)} --mailbox-store ${shellQuote(proofMailboxStorePath)}`;
  const delegatedWorkEvalSourceArgs = hostedCodeWorkerServerArgs ?? `--store ${shellQuote(proofDelegatedWorkStorePath)}`;
  const runtimeSessionServerArgs = `--server ${shellQuote(patchIntegrationServerUrl ?? "http://127.0.0.1:8787")}${codeWorkerServerApiKeyEnv !== undefined ? ` --server-api-key-env ${shellQuote(codeWorkerServerApiKeyEnv)}` : ""}`;
  const agentOrchestrationReceiptOutPath = agentOrchestrationReceiptPath ?? defaultAgentOrchestrationReceiptPath;
  const dispatchRunEvalOutPath = dispatchRunEvalPath ?? defaultDispatchRunEvalPath;
  const workerSupervisorPoolEvalOutPath = workerSupervisorPoolEvalPath ?? defaultWorkerSupervisorPoolEvalPath;
  const workerRecoveryPlanPath = path.join(baseDir, ".omega", "worker-recovery-plan.json");
  const workerRecoverySessionStorePath = path.join(baseDir, ".omega", "worker-recovery-sessions.json");
  const workerRecoveryExecutionOutPath = workerRecoveryExecutionPath ?? defaultWorkerRecoveryExecutionPath;
  const workerRecoveryPlanCommand = hostedCodeWorkerServerArgs !== undefined
    ? `omega workers recovery-plan ${hostedCodeWorkerServerArgs} --session-id ${shellQuote(codeWorkerSessionId)} --out ${shellQuote(workerRecoveryPlanPath)} --check --json`
    : `omega workers recovery-plan --sessions ${shellQuote(proofDelegatedWorkStorePath)} --mailbox-store ${shellQuote(proofMailboxStorePath)} --session-store ${shellQuote(workerRecoverySessionStorePath)} --out ${shellQuote(workerRecoveryPlanPath)} --check --json`;
  const workerRecoveryExecutionCommand = hostedCodeWorkerServerArgs !== undefined
    ? `omega workers apply-recovery ${hostedCodeWorkerServerArgs} --plan ${shellQuote(workerRecoveryPlanPath)} --out ${shellQuote(workerRecoveryExecutionOutPath)} --save-record --json`
    : `omega workers apply-recovery --plan ${shellQuote(workerRecoveryPlanPath)} --mailbox-store ${shellQuote(proofMailboxStorePath)} --session-store ${shellQuote(workerRecoverySessionStorePath)} --out ${shellQuote(workerRecoveryExecutionOutPath)} --save-record --record-store ${shellQuote(proofDelegatedWorkStorePath)} --json`;
  const replSessionOutPath = path.join(baseDir, ".omega", "code-worker-repl-session.json");
  const replSessionCommand = `printf ${shellQuote("Create terminal cockpit proof evidence.\\n/status\\n/proof\\n/exit\\n")} | omega code-worker repl --sandbox-root ${shellQuote(baseDir)} ${replSessionSourceArgs} --mailbox-session-id ${shellQuote(codeWorkerSessionId)} --repl-out ${shellQuote(replSessionOutPath)} --save-repl-record --repl-record-id no-ui-code-worker-repl-session --json`;
  const patchIntegrationCommands = prototypePatchIntegrationNextCommands({
    baseDir,
    storePath: proofDelegatedWorkStorePath,
    mailboxStorePath: proofMailboxStorePath,
    sessionId: codeWorkerSessionId,
    ...(patchIntegrationServerUrl !== undefined ? { serverUrl: patchIntegrationServerUrl } : {}),
    ...(codeWorkerServerApiKeyEnv !== undefined ? { serverApiKeyEnv: codeWorkerServerApiKeyEnv } : {}),
    ...(codeWorkerProof !== undefined ? { codeWorkerProof } : {})
  });
  const noUiPrototypeRequiredArgs = requireNoUiPrototypeReady ? " --require-no-ui-prototype-ready" : "";
  const patchIntegrationRequiredArgs = requireCodeWorkerPatchIntegrationReady ? " --require-code-worker-patch-integration-ready" : "";
  const codeWorkerProofPatchIntegrationArgs = requireCodeWorkerPatchIntegrationReady ? " --require-patch-integration" : "";
  const patchLifecycleRequiredArgs = requireCodeWorkerPatchLifecycleReady ? " --require-code-worker-patch-lifecycle-ready" : "";
  const codeWorkerProofPatchLifecycleArgs = requireCodeWorkerPatchLifecycleReady ? " --require-patch-lifecycle" : "";
  const replSessionReadinessArgs = requireCodeWorkerReplSessionReady ? " --require-code-worker-repl-session-ready" : "";
  const codeWorkerProofReplSessionArgs = requireCodeWorkerReplSessionReady ? " --require-repl-session" : "";
  const benchmarkDashboardArgs = benchmarkDashboardPath !== undefined
    ? ` --bench-dashboard ${shellQuote(benchmarkDashboardPath)}`
    : "";
  const benchmarkEnvFileArgs = benchmarkEnvFilePath !== undefined
    ? ` --benchmark-env-file ${shellQuote(benchmarkEnvFilePath)}`
    : "";
  const benchmarkOmegaCliArgs = benchmarkOmegaCliPath !== undefined
    ? ` --benchmark-omega-cli ${shellQuote(benchmarkOmegaCliPath)}`
    : "";
  const benchmarkTop5PriorityPlanArgs = benchmarkTop5PriorityPlanPath !== undefined
    ? ` --benchmark-top5-priority-plan ${shellQuote(benchmarkTop5PriorityPlanPath)}`
    : "";
  const benchmarkTop5PriorityRunNextReceiptArgs = benchmarkTop5PriorityRunNextReceiptPath !== undefined
    ? ` --benchmark-top5-priority-run-next-receipt ${shellQuote(benchmarkTop5PriorityRunNextReceiptPath)}`
    : "";
  const benchmarkScoreLoopRunNextReceiptArgs = benchmarkScoreLoopRunNextReceiptPath !== undefined
    ? ` --benchmark-score-loop-run-next-receipt ${shellQuote(benchmarkScoreLoopRunNextReceiptPath)}`
    : "";
  const benchmarkScoreLadderRunChainReceiptArgs = benchmarkScoreLadderRunChainReceiptPath !== undefined
    ? ` --benchmark-score-ladder-run-chain-receipt ${shellQuote(benchmarkScoreLadderRunChainReceiptPath)}`
    : "";
  const benchmarkScoreLadderCycleRunReceiptArgs = benchmarkScoreLadderCycleRunReceiptPath !== undefined
    ? ` --benchmark-score-ladder-cycle-run-receipt ${shellQuote(benchmarkScoreLadderCycleRunReceiptPath)}`
    : "";
  const benchmarkScoreLoopRunChainReceiptArgs = benchmarkScoreLoopRunChainReceiptPath !== undefined
    ? ` --benchmark-score-loop-run-chain-receipt ${shellQuote(benchmarkScoreLoopRunChainReceiptPath)}`
    : "";
  const benchmarkScoreLoopRepairChainReceiptArgs = benchmarkScoreLoopRepairChainReceiptPath !== undefined
    ? ` --benchmark-score-loop-repair-chain-receipt ${shellQuote(benchmarkScoreLoopRepairChainReceiptPath)}`
    : "";
  const benchmarkScoreLoopRepairCycleRunReceiptArgs = benchmarkScoreLoopRepairCycleRunReceiptPath !== undefined
    ? ` --benchmark-score-loop-repair-cycle-run-receipt ${shellQuote(benchmarkScoreLoopRepairCycleRunReceiptPath)}`
    : "";
  const benchmarkScoreLoopRepairCycleCompareReceiptArgs = benchmarkScoreLoopRepairCycleCompareReceiptPath !== undefined
    ? ` --benchmark-score-loop-repair-cycle-compare-receipt ${shellQuote(benchmarkScoreLoopRepairCycleCompareReceiptPath)}`
    : "";
  const benchmarkScoreLoopCycleRunReceiptArgs = benchmarkScoreLoopCycleRunReceiptPath !== undefined
    ? ` --benchmark-score-loop-cycle-run-receipt ${shellQuote(benchmarkScoreLoopCycleRunReceiptPath)}`
    : "";
  const benchmarkRequiredArgs = requireBenchmarkReady ? " --require-benchmark-ready" : "";
  const benchmarkLeaderboardRequiredArgs = requireBenchmarkLeaderboardReady ? " --require-benchmark-leaderboard-ready" : "";
  const realtimeSpeechRequiredArgs = requireRealtimeSpeech ? " --require-realtime-speech" : "";
  const speechProviderArgs = prototypeSpeechProviderReplayArgs(args);
  const speechProviderConformanceArgs = speechProviderConformancePath !== undefined
    ? ` --speech-provider-conformance ${shellQuote(speechProviderConformancePath)}`
    : "";
  const speechProviderConformanceRequiredArgs = requireSpeechProviderConformanceReady
    ? " --require-speech-provider-conformance-ready"
    : "";
  const agentOrchestrationArgs = agentOrchestrationReceiptPath !== undefined
    ? ` --agent-orchestration-receipt ${shellQuote(agentOrchestrationReceiptPath)}`
    : "";
  const agentOrchestrationRequiredArgs = requireAgentOrchestrationReady ? " --require-agent-orchestration-ready" : "";
  const dispatchRunEvalArgs = dispatchRunEvalPath !== undefined
    ? ` --dispatch-run-eval ${shellQuote(dispatchRunEvalPath)}`
    : "";
  const dispatchRunEvalRequiredArgs = requireDispatchRunEvalReady ? " --require-dispatch-run-eval-ready" : "";
  const workerSupervisorPoolEvalArgs = workerSupervisorPoolEvalPath !== undefined
    ? ` --worker-pool-eval ${shellQuote(workerSupervisorPoolEvalPath)}`
    : "";
  const workerSupervisorPoolEvalRequiredArgs = requireWorkerSupervisorPoolEvalReady ? " --require-worker-pool-eval-ready" : "";
  const workerRecoveryExecutionArgs = workerRecoveryExecutionPath !== undefined
    ? ` --worker-recovery-execution ${shellQuote(workerRecoveryExecutionPath)}`
    : "";
  const workerRecoveryExecutionRequiredArgs = requireWorkerRecoveryExecutionReady ? " --require-worker-recovery-execution-ready" : "";
  const outArgs = out !== undefined ? ` --out ${shellQuote(resolvePath(cwd, out))}` : "";
  const hostedReleaseArgs = `${releaseServerArgs}${releaseServerAuthArgs}`;
  const codeWorkerProofAuthArgs = codeWorkerServerApiKeyEnv !== undefined
    ? ` --code-worker-server-api-key-env ${shellQuote(codeWorkerServerApiKeyEnv)}`
    : "";
  const codeWorkerProofCommand = `omega code-worker proof --sandbox-root ${shellQuote(baseDir)}${proofReplayArgs}${noUiPrototypeRequiredArgs}${codeWorkerProofReplSessionArgs}${codeWorkerProofPatchIntegrationArgs}${codeWorkerProofPatchLifecycleArgs} --out ${shellQuote(codeWorkerProofPath)} --proof-release-evidence-out ${shellQuote(proofReleaseEvidencePath)}${benchmarkDashboardArgs}${benchmarkEnvFileArgs}${benchmarkOmegaCliArgs}${benchmarkTop5PriorityPlanArgs}${benchmarkTop5PriorityRunNextReceiptArgs}${benchmarkScoreLadderRunChainReceiptArgs}${benchmarkScoreLadderCycleRunReceiptArgs}${benchmarkScoreLoopRunNextReceiptArgs}${benchmarkScoreLoopRunChainReceiptArgs}${benchmarkScoreLoopRepairChainReceiptArgs}${benchmarkScoreLoopRepairCycleRunReceiptArgs}${benchmarkScoreLoopRepairCycleCompareReceiptArgs}${benchmarkScoreLoopCycleRunReceiptArgs}${benchmarkRequiredArgs}${benchmarkLeaderboardRequiredArgs}${realtimeSpeechRequiredArgs}${speechProviderArgs}${speechProviderConformanceArgs}${speechProviderConformanceRequiredArgs}${hostedReleaseArgs} --save-proof-record --check --json`;
  const releaseGateCommand = `omega release create --spec omega.agent.json${hostedReleaseArgs} --delegated-work-release-evidence ${shellQuote(proofReleaseEvidencePath)} --require-delegated-work-ready${agentOrchestrationReleaseArgs} --json`;
  const speechProviderConformanceCommand = `omega speech-provider check${speechProviderArgs} --out ${shellQuote(speechProviderConformancePath ?? defaultSpeechProviderConformancePath)} --check --json`;
  const agentOrchestrationReceiptCommand = `omega runtime-session orchestration-receipt <sessionId> ${runtimeSessionServerArgs} --receipt-out ${shellQuote(agentOrchestrationReceiptOutPath)} --check --json`;
  const dispatchRunEvalCommand = `omega delegated-work dispatch-run-eval <dispatchRunRecordId> ${delegatedWorkEvalSourceArgs} --eval-record-id no-ui-dispatch-run-eval --minimum-score 1 --out ${shellQuote(dispatchRunEvalOutPath)} --check --json`;
  const workerSupervisorPoolRecordArg = requireBenchmarkReady && hostedCodeWorkerServerArgs === undefined
    ? shellQuote(benchmarkReadinessCommands.benchmarkRepairQueueWorkerPoolRecordId)
    : "<workerPoolRecordId>";
  const workerSupervisorPoolEvalSourceArgs = requireBenchmarkReady && hostedCodeWorkerServerArgs === undefined
    ? `--store ${shellQuote(benchmarkReadinessCommands.benchmarkDelegatedWorkStorePath)}`
    : delegatedWorkEvalSourceArgs;
  const workerSupervisorPoolEvalRecordId = requireBenchmarkReady && hostedCodeWorkerServerArgs === undefined
    ? benchmarkReadinessCommands.benchmarkRepairQueueWorkerPoolEvalRecordId
    : "no-ui-worker-pool-eval";
  const workerSupervisorPoolEvalCommand = `omega delegated-work worker-pool-eval ${workerSupervisorPoolRecordArg} ${workerSupervisorPoolEvalSourceArgs} --eval-record-id ${shellQuote(workerSupervisorPoolEvalRecordId)} --minimum-score 1 --out ${shellQuote(workerSupervisorPoolEvalOutPath)} --check --json`;
  const prototypeReadinessCommand = `omega prototype readiness --sandbox-root ${shellQuote(baseDir)} --code-worker-proof ${shellQuote(codeWorkerProofPath)} --proof-release-evidence ${shellQuote(proofReleaseEvidencePath)}${noUiPrototypeRequiredArgs}${replSessionReadinessArgs}${patchIntegrationRequiredArgs}${patchLifecycleRequiredArgs}${benchmarkDashboardArgs}${benchmarkEnvFileArgs}${benchmarkOmegaCliArgs}${benchmarkTop5PriorityPlanArgs}${benchmarkTop5PriorityRunNextReceiptArgs}${benchmarkScoreLadderRunChainReceiptArgs}${benchmarkScoreLadderCycleRunReceiptArgs}${benchmarkScoreLoopRunNextReceiptArgs}${benchmarkScoreLoopRunChainReceiptArgs}${benchmarkScoreLoopRepairChainReceiptArgs}${benchmarkScoreLoopRepairCycleRunReceiptArgs}${benchmarkScoreLoopRepairCycleCompareReceiptArgs}${benchmarkScoreLoopCycleRunReceiptArgs}${benchmarkRequiredArgs}${benchmarkLeaderboardRequiredArgs}${realtimeSpeechRequiredArgs}${speechProviderArgs}${speechProviderConformanceArgs}${speechProviderConformanceRequiredArgs}${agentOrchestrationArgs}${agentOrchestrationRequiredArgs}${dispatchRunEvalArgs}${dispatchRunEvalRequiredArgs}${workerSupervisorPoolEvalArgs}${workerSupervisorPoolEvalRequiredArgs}${workerRecoveryExecutionArgs}${workerRecoveryExecutionRequiredArgs}${outArgs}${hostedReleaseArgs}${codeWorkerProofAuthArgs} --check --json`;
  const artifactProducerPlan = createNoUiPrototypeArtifactProducerPlan({
    replSessionCommand,
    patchIntegrationWorkerCommand: patchIntegrationCommands.patchIntegrationWorkerCommand,
    patchPolicyEvalCommand: patchIntegrationCommands.patchPolicyEvalCommand,
    codeReviewCommand: patchIntegrationCommands.codeReviewCommand,
    mergeReconciliationCommand: patchIntegrationCommands.mergeReconciliationCommand,
    restCycleConsolidationCommand: patchIntegrationCommands.restCycleConsolidationCommand,
    patchReleaseGateCommand: patchIntegrationCommands.patchReleaseGateCommand,
    benchmarkOfficialPlanCommand: benchmarkReadinessCommands.benchmarkOfficialPlanCommand,
    benchmarkOfficialPreflightCommand: benchmarkReadinessCommands.benchmarkOfficialPreflightCommand,
    benchmarkOfficialRunPreviewCommand: benchmarkReadinessCommands.benchmarkOfficialRunPreviewCommand,
    benchmarkOfficialRunCommand: benchmarkReadinessCommands.benchmarkOfficialRunCommand,
    benchmarkOfficialImportCommand: benchmarkReadinessCommands.benchmarkOfficialImportCommand,
    benchmarkAttemptFeedbackCommand: benchmarkReadinessCommands.benchmarkAttemptFeedbackCommand,
    benchmarkScoreLoopCommand: benchmarkReadinessCommands.benchmarkScoreLoopCommand,
    benchmarkTop5PriorityPlanCommand: benchmarkReadinessCommands.benchmarkTop5PriorityPlanCommand,
    benchmarkTop5PriorityRunNextCommand: benchmarkReadinessCommands.benchmarkTop5PriorityRunNextCommand,
    benchmarkScoreLadderPlanCommand: benchmarkReadinessCommands.benchmarkScoreLadderPlanCommand,
    benchmarkScoreLadderRunChainCommand: benchmarkReadinessCommands.benchmarkScoreLadderRunChainCommand,
    benchmarkScoreLadderCycleRunCommand: benchmarkReadinessCommands.benchmarkScoreLadderCycleRunCommand,
    benchmarkScoreLoopNextCommand: benchmarkReadinessCommands.benchmarkScoreLoopNextCommand,
    benchmarkScoreLoopRunNextCommand: benchmarkReadinessCommands.benchmarkScoreLoopRunNextCommand,
    benchmarkScoreLoopRunChainCommand: benchmarkReadinessCommands.benchmarkScoreLoopRunChainCommand,
    benchmarkScoreLoopCycleCommand: benchmarkReadinessCommands.benchmarkScoreLoopCycleCommand,
    benchmarkScoreLoopCycleRunCommand: benchmarkReadinessCommands.benchmarkScoreLoopCycleRunCommand,
    benchmarkScoreLoopDispatchCommand: benchmarkReadinessCommands.benchmarkScoreLoopDispatchCommand,
    benchmarkScoreLoopDispatchWithTeamMemoryCommand: benchmarkReadinessCommands.benchmarkScoreLoopDispatchWithTeamMemoryCommand,
    benchmarkRepairQueueDispatchCommand: benchmarkReadinessCommands.benchmarkRepairQueueDispatchCommand,
    benchmarkRepairQueueDispatchWithTeamMemoryCommand: benchmarkReadinessCommands.benchmarkRepairQueueDispatchWithTeamMemoryCommand,
    benchmarkRepairQueueWorkerPoolCommand: benchmarkReadinessCommands.benchmarkRepairQueueWorkerPoolCommand,
    benchmarkRepairQueueWorkerPoolEvalCommand: benchmarkReadinessCommands.benchmarkRepairQueueWorkerPoolEvalCommand,
    benchmarkRepairQueueWorkerPoolOptimizeCommand: benchmarkReadinessCommands.benchmarkRepairQueueWorkerPoolOptimizeCommand,
    benchmarkRepairQueueTeamOptimizationMemoryCommand: benchmarkReadinessCommands.benchmarkRepairQueueTeamOptimizationMemoryCommand,
    benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand: benchmarkReadinessCommands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand,
    benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand: benchmarkReadinessCommands.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand,
    benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand: benchmarkReadinessCommands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand,
    benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand: benchmarkReadinessCommands.benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand,
    benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand: benchmarkReadinessCommands.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand,
    benchmarkRepairQueueRunChainCommand: benchmarkReadinessCommands.benchmarkRepairQueueRunChainCommand,
    benchmarkRepairQueueRunCycleCommand: benchmarkReadinessCommands.benchmarkRepairQueueRunCycleCommand,
    benchmarkRepairQueueRunCompareCommand: benchmarkReadinessCommands.benchmarkRepairQueueRunCompareCommand,
    benchmarkOfficialPlanWithAttemptFeedbackCommand: benchmarkReadinessCommands.benchmarkOfficialPlanWithAttemptFeedbackCommand,
    benchmarkOfficialPreflightWithAttemptFeedbackCommand: benchmarkReadinessCommands.benchmarkOfficialPreflightWithAttemptFeedbackCommand,
    benchmarkOfficialRunWithAttemptFeedbackPreviewCommand: benchmarkReadinessCommands.benchmarkOfficialRunWithAttemptFeedbackPreviewCommand,
    benchmarkOfficialRunWithAttemptFeedbackCommand: benchmarkReadinessCommands.benchmarkOfficialRunWithAttemptFeedbackCommand,
    benchmarkOfficialImportWithAttemptFeedbackCommand: benchmarkReadinessCommands.benchmarkOfficialImportWithAttemptFeedbackCommand,
    benchmarkOfficialGateWithAttemptFeedbackCommand: benchmarkReadinessCommands.benchmarkOfficialGateWithAttemptFeedbackCommand,
    benchmarkDashboardWithAttemptFeedbackCommand: benchmarkReadinessCommands.benchmarkDashboardWithAttemptFeedbackCommand,
    benchmarkSubmissionPackageCommand: benchmarkReadinessCommands.benchmarkSubmissionPackageCommand,
    benchmarkSubmissionTransportCommand: benchmarkReadinessCommands.benchmarkSubmissionTransportCommand,
    benchmarkSubmissionRemoteCommand: benchmarkReadinessCommands.benchmarkSubmissionRemoteCommand,
    benchmarkOfficialGateCommand: benchmarkReadinessCommands.benchmarkOfficialGateCommand,
    benchmarkDashboardCommand: benchmarkReadinessCommands.benchmarkDashboardCommand,
    speechProviderConformanceCommand,
    agentOrchestrationReceiptCommand,
    dispatchRunEvalCommand,
    workerSupervisorPoolEvalCommand,
    workerRecoveryPlanCommand,
    workerRecoveryExecutionCommand,
    requireCodeWorkerReplSessionReady,
    requireCodeWorkerPatchIntegrationReady,
    requireCodeWorkerPatchLifecycleReady,
    requireBenchmarkReady,
    requireBenchmarkLeaderboardReady,
    requireSpeechProviderConformanceReady,
    requireAgentOrchestrationReady,
    requireDispatchRunEvalReady,
    requireWorkerSupervisorPoolEvalReady,
    requireWorkerRecoveryExecutionReady
  });
  const next = {
    codeWorkerProofCommand,
    releaseGateCommand,
    ...(prototypeReleaseGateCommand !== undefined ? { prototypeReleaseGateCommand } : {}),
    replSessionCommand,
    ...patchIntegrationCommands,
    ...benchmarkReadinessCommands,
    speechProviderConformanceCommand,
    agentOrchestrationReceiptCommand,
    dispatchRunEvalCommand,
    workerSupervisorPoolEvalCommand,
    workerRecoveryPlanCommand,
    workerRecoveryExecutionCommand,
    artifactProducerPlan,
    prototypeReadinessCommand
  };
  const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
    ...(valueAfter(args, "--readiness-id") !== undefined ? { readinessId: valueAfter(args, "--readiness-id")! } : {}),
    ...(valueAfter(args, "--now") !== undefined ? { generatedAt: valueAfter(args, "--now")! } : {}),
    ...(codeWorkerProof !== undefined ? { codeWorkerProof } : {}),
    ...(proofReleaseEvidence !== undefined ? { proofReleaseEvidence } : {}),
    ...(benchmarkDashboard !== undefined ? { benchmarkDashboard } : {}),
    ...(benchmarkTop5PriorityPlan !== undefined ? { benchmarkTop5PriorityPlan } : {}),
    ...(benchmarkTop5PriorityRunNextReceipt !== undefined ? { benchmarkTop5PriorityRunNextReceipt } : {}),
    ...(benchmarkScoreLadderRunChainReceipt !== undefined ? { benchmarkScoreLadderRunChainReceipt } : {}),
    ...(benchmarkScoreLadderCycleRunReceipt !== undefined ? { benchmarkScoreLadderCycleRunReceipt } : {}),
    ...(benchmarkScoreLoopRunNextReceipt !== undefined ? { benchmarkScoreLoopRunNextReceipt } : {}),
    ...(benchmarkScoreLoopRunChainReceipt !== undefined ? { benchmarkScoreLoopRunChainReceipt } : {}),
    ...(benchmarkScoreLoopRepairChainReceipt !== undefined ? { benchmarkScoreLoopRepairChainReceipt } : {}),
    ...(benchmarkScoreLoopRepairCycleRunReceipt !== undefined ? { benchmarkScoreLoopRepairCycleRunReceipt } : {}),
    ...(benchmarkScoreLoopRepairCycleCompareReceipt !== undefined ? { benchmarkScoreLoopRepairCycleCompareReceipt } : {}),
    ...(benchmarkScoreLoopCycleRunReceipt !== undefined ? { benchmarkScoreLoopCycleRunReceipt } : {}),
    ...(serveSpeechProviderConfig !== undefined ? { serveSpeechProvider: serveSpeechProviderConfig } : {}),
    ...(speechProviderConformance !== undefined ? { serveSpeechProviderConformance: speechProviderConformance } : {}),
    ...(agentOrchestrationReceipt !== undefined ? { agentOrchestrationReceipt } : {}),
    ...(dispatchRunEval !== undefined ? { dispatchRunEval } : {}),
    ...(workerSupervisorPoolEval !== undefined ? { workerSupervisorPoolEval } : {}),
    ...(workerRecoveryExecution !== undefined ? { workerRecoveryExecution } : {}),
    codeWorkerProofPath,
    proofReleaseEvidencePath,
    ...(benchmarkDashboardPath !== undefined ? { benchmarkDashboardPath } : {}),
    ...(benchmarkTop5PriorityPlanPath !== undefined ? { benchmarkTop5PriorityPlanPath } : {}),
    ...(benchmarkTop5PriorityRunNextReceiptPath !== undefined ? { benchmarkTop5PriorityRunNextReceiptPath } : {}),
    ...(benchmarkScoreLadderRunChainReceiptPath !== undefined ? { benchmarkScoreLadderRunChainReceiptPath } : {}),
    ...(benchmarkScoreLadderCycleRunReceiptPath !== undefined ? { benchmarkScoreLadderCycleRunReceiptPath } : {}),
    ...(benchmarkScoreLoopRunNextReceiptPath !== undefined ? { benchmarkScoreLoopRunNextReceiptPath } : {}),
    ...(benchmarkScoreLoopRunChainReceiptPath !== undefined ? { benchmarkScoreLoopRunChainReceiptPath } : {}),
    ...(benchmarkScoreLoopRepairChainReceiptPath !== undefined ? { benchmarkScoreLoopRepairChainReceiptPath } : {}),
    ...(benchmarkScoreLoopRepairCycleRunReceiptPath !== undefined ? { benchmarkScoreLoopRepairCycleRunReceiptPath } : {}),
    ...(benchmarkScoreLoopRepairCycleCompareReceiptPath !== undefined ? { benchmarkScoreLoopRepairCycleCompareReceiptPath } : {}),
    ...(benchmarkScoreLoopCycleRunReceiptPath !== undefined ? { benchmarkScoreLoopCycleRunReceiptPath } : {}),
    ...(speechProviderConformancePath !== undefined ? { serveSpeechProviderConformancePath: speechProviderConformancePath } : {}),
    ...(dispatchRunEvalPath !== undefined ? { dispatchRunEvalPath } : {}),
    ...(workerSupervisorPoolEvalPath !== undefined ? { workerSupervisorPoolEvalPath } : {}),
    ...(workerRecoveryExecutionPath !== undefined ? { workerRecoveryExecutionPath } : {}),
    requireNoUiPrototypeReady,
    requireCodeWorkerReplSessionReady,
    requireCodeWorkerPatchLifecycleReady,
    requireCodeWorkerPatchIntegrationReady,
    requireBenchmarkReady,
    requireBenchmarkLeaderboardReady,
    requireRealtimeSpeech,
    requireSpeechProviderConformanceReady,
    requireAgentOrchestrationReady,
    requireDispatchRunEvalReady,
    requireWorkerSupervisorPoolEvalReady,
    requireWorkerRecoveryExecutionReady,
    ...(agentOrchestrationReceiptPath !== undefined ? { agentOrchestrationReceiptPath } : {}),
    next,
    metadata: {
      source: "omega-cli",
      command: "prototype readiness",
      baseDir,
      requireNoUiPrototypeReady,
      requireCodeWorkerReplSessionReady,
      requireCodeWorkerPatchLifecycleReady,
      requireCodeWorkerPatchIntegrationReady,
      requireBenchmarkReady,
      requireBenchmarkLeaderboardReady,
      requireRealtimeSpeech,
      requireSpeechProviderConformanceReady,
      requireAgentOrchestrationReady,
      requireDispatchRunEvalReady,
      requireWorkerSupervisorPoolEvalReady,
      requireWorkerRecoveryExecutionReady
    }
  });
  const readinessJson = omegaNoUiPrototypeReadinessToJson(readiness);
  if (out !== undefined) {
    await writeJsonFile(resolvePath(cwd, out), readinessJson);
  }

  if (hasFlag(args, "--json")) {
    writeJson(io, {
      ...(out !== undefined ? { out: resolvePath(cwd, out) } : {}),
      readiness: readinessJson,
      summary: summarizeOmegaNoUiPrototypeReadiness(readiness)
    });
  } else {
    writeText(io, [
      `No-UI prototype readiness: ${readiness.status}`,
      `Ready: ${readiness.ready ? "yes" : "no"}`,
      `Summary: ${readiness.summary}`,
      ...readiness.gates.map((gate) => `- ${gate.id}: ${gate.status}${gate.required ? " required" : " optional"} - ${gate.summary}`),
      readiness.blockers.length > 0 ? "Blockers:" : undefined,
      ...readiness.blockers.map((blocker) => `- ${blocker}`),
      out !== undefined ? `Wrote: ${resolvePath(cwd, out)}` : undefined,
      `Next proof: ${String(readiness.next.codeWorkerProofCommand)}`,
      `Next release gate: ${String(readiness.next.prototypeReleaseGateCommand ?? readiness.next.releaseGateCommand)}`
    ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  }

  return hasFlag(args, "--check") && !readiness.ready ? 1 : 0;
}

function printPrototypeHelp(io: PrototypeCommandIo): void {
  writeText(io, `omega prototype

Usage:
  omega prototype readiness [--sandbox-root .] [--code-worker-proof .omega/code-worker-proof.json] [--proof-release-evidence .omega/code-worker-proof-release-evidence.json] [--require-no-ui-prototype-ready] [--require-code-worker-repl-session-ready] [--require-code-worker-patch-integration-ready] [--require-code-worker-patch-lifecycle-ready] [--bench-dashboard .omega/bench-dashboard.json] [--benchmark-top5-priority-plan .omega/bench-dashboard.top5-priority-plan.json] [--benchmark-top5-priority-run-next-receipt .omega/bench-dashboard.top5-priority-run-next.receipt.json] [--benchmark-env-file .env] [--benchmark-omega-cli packages/cli/dist/index.js] [--benchmark-score-ladder-run-chain-receipt .omega/bench-score-ladder-run-chain.receipt.json] [--benchmark-score-ladder-cycle-run-receipt .omega/bench-score-ladder-cycle-run.receipt.json] [--benchmark-score-loop-run-next-receipt .omega/bench-score-loop-run-next.receipt.json] [--benchmark-score-loop-run-chain-receipt .omega/bench-score-loop-run-chain.receipt.json] [--benchmark-score-loop-repair-chain-receipt .omega/bench-score-loop-repair-chain.receipt.json] [--benchmark-score-loop-repair-cycle-run-receipt .omega/bench-score-loop-repair-cycle-run.receipt.json] [--benchmark-score-loop-repair-cycle-compare-receipt .omega/bench-score-loop-repair-cycle-compare.receipt.json] [--benchmark-score-loop-cycle-run-receipt .omega/bench-score-loop-cycle-run.receipt.json] [--require-benchmark-ready] [--require-benchmark-leaderboard-ready] [--agent-orchestration-receipt .omega/agent-orchestration.receipt.json] [--require-agent-orchestration-ready] [--dispatch-run-eval .omega/dispatch-run.eval.json] [--require-dispatch-run-eval-ready] [--worker-pool-eval .omega/worker-pool.eval.json] [--require-worker-pool-eval-ready] [--worker-recovery-execution .omega/worker-recovery-execution.json] [--require-worker-recovery-execution-ready] [--require-realtime-speech --speech-provider audio-compatible --speech-base-url url --speech-api-key-env OMEGA_SPEECH_API_KEY] [--speech-provider-conformance .omega/speech-provider-conformance.json] [--require-speech-provider-conformance-ready] [--out .omega/no-ui-prototype-readiness.json] [--release-server http://127.0.0.1:8787] [--release-server-api-key-env OMEGA_RELEASE_API_KEY] [--code-worker-server-api-key-env OMEGA_CODE_WORKER_API_KEY] [--check] [--json]
  omega prototype artifact-plan [--readiness .omega/no-ui-prototype-readiness.json] [--out .omega/no-ui-artifact-plan-summary.json] [--commands-out .omega/no-ui-artifact-plan.commands.sh] [--next-command-out .omega/no-ui-next-command.sh] [--check] [--json]

prototype readiness composes existing no-UI proof artifacts into omega-no-ui-prototype-readiness/v0. It does not run models or benchmarks; attach --bench-dashboard, --benchmark-top5-priority-plan, and --benchmark-top5-priority-run-next-receipt only after benchmark readiness artifacts already exist.
prototype artifact-plan reads the signed readiness packet and prints the required open artifact producer commands without executing them. Add --out for a durable summary, --commands-out for a guarded shell work-order, and --next-command-out for the next executable producer step.
Add --require-no-ui-prototype-ready to require the full headless prototype gate set: saved REPL session, reviewed patch integration, leaderboard-grade benchmark dashboard, Terminal-Bench top-5 priority plan and run-next receipt, realtime speech bootstrap, speech provider conformance, agent orchestration receipt, native dispatch eval, worker-pool eval, and worker recovery execution.
Add --require-benchmark-leaderboard-ready when a benchmark dashboard must target leaderboard-top5 or leaderboard-strict rather than local smoke or public subset readiness.
Add --benchmark-top5-priority-plan after running omega bench top5-priority-plan so benchmark readiness proves the first milestone remains no-UI Terminal-Bench top-5 with a selected next module and UI deferred.
Add --benchmark-top5-priority-run-next-receipt after running omega bench top5-priority-run-next so strict readiness proves the selected priority command was followed before score-ladder broadening.
Add --benchmark-env-file to thread runner and repair-worker credentials into generated Terminal-Bench official-run and score-loop execution commands using an environment-file reference.
Add --benchmark-omega-cli to thread a source-checkout Omega CLI into generated Terminal-Bench score-loop, ladder, and repair execution commands.
Add --benchmark-score-ladder-run-chain-receipt, --benchmark-score-ladder-cycle-run-receipt, --benchmark-score-loop-run-next-receipt, --benchmark-score-loop-run-chain-receipt, --benchmark-score-loop-repair-chain-receipt, --benchmark-score-loop-repair-cycle-run-receipt, --benchmark-score-loop-repair-cycle-compare-receipt, and --benchmark-score-loop-cycle-run-receipt after running the score-loop handoff commands so benchmark readiness proves the broadening ladder chain, restartable ladder state transition, controller-selected next action, bounded action chain, repair-worker lane, post-repair re-entry, measured pre/post repair comparison, and restartable iteration receipt with raw output redacted.
Add --require-code-worker-repl-session-ready after code-worker proof includes saved code_worker_repl_session terminal-cockpit evidence.
Add --require-code-worker-patch-integration-ready after code-worker proof includes captured patch, patch-policy eval, approved review, and merge evidence.
Add --require-code-worker-patch-lifecycle-ready after code-worker proof includes ready rest-cycle consolidation and consolidated patch-release-gate evidence.
Add --require-realtime-speech with the same --speech-provider audio-compatible flags used by omega serve when hosted media-frame speech input must be release-ready.
Add --speech-provider-conformance with --require-speech-provider-conformance-ready after running omega speech-provider check into a redacted conformance report.
Add --require-agent-orchestration-ready after closing omega-agent-orchestration-receipt/v0 evidence for multi-agent team work, review, merge, and consolidation.
Add --require-dispatch-run-eval-ready and --require-worker-pool-eval-ready after closing native delegated-work manager dispatch and worker-pool eval evidence for multi-lane code-worker teams.
Add --require-worker-recovery-execution-ready after applying an exact omega-worker-recovery-execution/v0 receipt for crash recovery and orphaned delivery redelivery.
`);
}

function codeWorkerProofReplayArgs(input: {
  readonly codeWorkerProof?: JsonObject;
  readonly proofReleaseEvidence?: JsonObject;
  readonly codeWorkerServerApiKeyEnv?: string;
}): string {
  const storePath = stringField(input.codeWorkerProof, "storePath");
  const mailboxStorePath = stringField(input.codeWorkerProof, "mailboxStorePath");
  const sessionId = stringField(input.codeWorkerProof, "sessionId");
  const proofMetadata = objectField(input.codeWorkerProof, "metadata");
  const proofServerUrl = stringField(proofMetadata, "serverUrl")
    ?? hostedServerUrlFromProofPaths(storePath, mailboxStorePath);
  const proofRecordId = stringField(objectField(input.proofReleaseEvidence, "proofRecord"), "id")
    ?? stringField(objectField(objectField(input.proofReleaseEvidence, "releaseEvidence"), "metadata"), "recordId");
  const parts = [
    ...(proofServerUrl !== undefined
      ? [
          `--server ${shellQuote(proofServerUrl)}`,
          ...(input.codeWorkerServerApiKeyEnv !== undefined ? [`--server-api-key-env ${shellQuote(input.codeWorkerServerApiKeyEnv)}`] : [])
        ]
      : [
          ...(storePath !== undefined ? [`--store ${shellQuote(storePath)}`] : []),
          ...(mailboxStorePath !== undefined ? [`--mailbox-store ${shellQuote(mailboxStorePath)}`] : [])
        ]),
    ...(sessionId !== undefined ? [`--mailbox-session-id ${shellQuote(sessionId)}`] : []),
    ...(proofRecordId !== undefined ? [`--proof-record-id ${shellQuote(proofRecordId)}`] : [])
  ];
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

function prototypeSpeechProviderReplayArgs(args: readonly string[]): string {
  const flags = [
    "--env-file",
    "--speech-provider",
    "--speech-provider-id",
    "--speech-base-url",
    "--speech-api-key-env",
    "--speech-transcribe-model",
    "--speech-model",
    "--speech-voice",
    "--speech-min-chunk-bytes",
    "--speech-utterance",
    "--speech-pcm-sample-rate",
    "--speech-pcm-channels",
    "--speech-min-silence-ms",
    "--speech-max-utterance-ms"
  ];
  const parts = flags.flatMap((flag) => {
    const value = valueAfter(args, flag);
    return value !== undefined ? [flag, shellQuote(value)] : [];
  });
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

interface PrototypePatchIntegrationNextCommands {
  readonly patchIntegrationWorkerCommand: string;
  readonly patchPolicyEvalCommand: string;
  readonly codeReviewCommand: string;
  readonly mergeReconciliationCommand: string;
  readonly restCycleConsolidationCommand: string;
  readonly patchReleaseGateCommand: string;
}

function prototypePatchIntegrationNextCommands(input: {
  readonly baseDir: string;
  readonly storePath: string;
  readonly mailboxStorePath: string;
  readonly sessionId: string;
  readonly serverUrl?: string;
  readonly serverApiKeyEnv?: string;
  readonly codeWorkerProof?: JsonObject;
}): PrototypePatchIntegrationNextCommands {
  const patchIntegration = patchIntegrationFromCodeWorkerProof(input.codeWorkerProof);
  const patchSessionRecordId = "code-worker-patch-session";
  const patchRecordId = preferredDelegatedWorkRecordId(patchIntegration, "capturedPatchRecordRefs", "code-worker-patch-capture");
  const patchPolicyRecordId = preferredDelegatedWorkRecordId(patchIntegration, "patchPolicyRecordRefs", "code-worker-patch-policy");
  const reviewRecordId = preferredDelegatedWorkRecordId(patchIntegration, "codeReviewRecordRefs", "code-worker-approved-review");
  const mergeRecordId = preferredDelegatedWorkRecordId(patchIntegration, "mergeRecordRefs", "code-worker-merge-reconciliation");
  const restRecordId = preferredDelegatedWorkRecordId(patchIntegration, "restCycleRecordRefs", "code-worker-rest-consolidation");
  const patchReleaseGateRecordId = preferredDelegatedWorkRecordId(patchIntegration, "patchReleaseGateRecordRefs", "code-worker-patch-release-gate");
  const patchRef = preferredDelegatedWorkRecordRef(patchIntegration, "capturedPatchRecordRefs", patchRecordId);
  const policyRef = preferredDelegatedWorkRecordRef(patchIntegration, "patchPolicyRecordRefs", patchPolicyRecordId);
  const serverArgs = input.serverUrl !== undefined
    ? `--server ${shellQuote(input.serverUrl)}${input.serverApiKeyEnv !== undefined ? ` --server-api-key-env ${shellQuote(input.serverApiKeyEnv)}` : ""}`
    : undefined;
  const storeArgs = serverArgs ?? `--store ${shellQuote(input.storePath)}`;
  const mailboxArgs = input.serverUrl !== undefined
    ? `--mailbox-session-id ${shellQuote(input.sessionId)}`
    : `--mailbox-store ${shellQuote(input.mailboxStorePath)} --mailbox-session-id ${shellQuote(input.sessionId)}`;
  return {
    patchIntegrationWorkerCommand: `omega code-worker chat --task "..." --sandbox-root ${shellQuote(input.baseDir)} ${storeArgs} ${mailboxArgs} --delegated-session-id ${shellQuote(input.sessionId)} --capture-patch --patch-out ${shellQuote(path.join(input.baseDir, ".omega", "code-worker-patch.json"))} --record-id ${patchSessionRecordId} --patch-record-id ${patchRecordId} --save-interactive-session --json`,
    patchPolicyEvalCommand: `omega delegated-work patch-policy-eval ${patchRecordId} ${storeArgs} --record-id ${patchPolicyRecordId} --check --json`,
    codeReviewCommand: `omega delegated-work review ${patchSessionRecordId} ${storeArgs} --review-record-id ${reviewRecordId} --status approved --patch-ref ${patchRef} --evidence-ref ${policyRef} --review-command ${shellQuote("pnpm test")} --review-command-status passed --check --json`,
    mergeReconciliationCommand: `omega delegated-work merge ${patchSessionRecordId} --review-record-id ${reviewRecordId} ${storeArgs} --merge-record-id ${mergeRecordId} --status merged --accepted-patch-ref ${patchRef} --evidence-ref ${policyRef} --merge-command ${shellQuote("pnpm test")} --merge-command-status passed --check --json`,
    restCycleConsolidationCommand: `omega delegated-work rest ${mergeRecordId} ${storeArgs} --session-record-id ${patchSessionRecordId} --review-record-id ${reviewRecordId} --rest-record-id ${restRecordId} --status ready --learning-artifact-ref ${patchRef} --context-pack-ref ${policyRef} --check --json`,
    patchReleaseGateCommand: `omega delegated-work patch-release-gate ${patchRecordId} ${storeArgs} --review-record-id ${reviewRecordId} --merge-record-id ${mergeRecordId} --rest-record-id ${restRecordId} --record-id ${patchReleaseGateRecordId} --check --json`
  };
}

function patchIntegrationFromCodeWorkerProof(proof: JsonObject | undefined): JsonObject | undefined {
  return objectField(objectField(proof, "gates"), "patchIntegration");
}

function preferredDelegatedWorkRecordId(
  value: JsonObject | undefined,
  field: string,
  fallback: string
): string {
  return jsonStringArray(value?.[field]).flatMap(delegatedWorkRecordIdFromRef)[0] ?? fallback;
}

function preferredDelegatedWorkRecordRef(
  value: JsonObject | undefined,
  field: string,
  fallbackRecordId: string
): string {
  return jsonStringArray(value?.[field])[0] ?? `omega://delegated-work-artifact-records/${fallbackRecordId}`;
}

function delegatedWorkRecordIdFromRef(ref: string): string[] {
  const match = ref.match(/^omega:\/\/delegated-work-artifact-records\/([^/?#]+)$/);
  return match?.[1] !== undefined ? [decodeURIComponent(match[1])] : [];
}

function hostedServerUrlFromProofPaths(storePath?: string, mailboxStorePath?: string): string | undefined {
  const delegatedWorkServer = stripHostedProofSuffix(storePath, "/delegated-work-artifacts");
  const mailboxServer = stripHostedProofSuffix(mailboxStorePath, "/agent-mailboxes");
  if (delegatedWorkServer !== undefined && mailboxServer !== undefined && delegatedWorkServer !== mailboxServer) {
    return undefined;
  }
  return delegatedWorkServer ?? mailboxServer;
}

function stripHostedProofSuffix(value: string | undefined, suffix: string): string | undefined {
  if (value === undefined || !/^https?:\/\//.test(value) || !value.endsWith(suffix)) {
    return undefined;
  }
  return value.slice(0, -suffix.length).replace(/\/+$/, "");
}

function localStorePathFromProof(proof: JsonObject | undefined, field: string, fallback: string): string {
  const value = stringField(proof, field);
  return value !== undefined && !/^https?:\/\//.test(value) ? value : fallback;
}

async function readJsonObjectIfExists(filePath: string): Promise<JsonObject | undefined> {
  if (!await fileExists(filePath)) {
    return undefined;
  }
  return readJsonObjectFile(filePath);
}

async function readJsonObjectFile(filePath: string): Promise<JsonObject> {
  const parsed = await readJsonInput(filePath, "omega prototype");
  if (!isJsonObject(parsed)) {
    throw new Error(`${filePath} must contain a JSON object.`);
  }
  return parsed;
}

async function writeJsonFile(filePath: string, value: JsonObject): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function writeTextFile(filePath: string, value: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, value, "utf8");
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function resolvePath(cwd: string, filePath: string): string {
  return path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
}

function writeJson(io: PrototypeCommandIo, value: JsonObject): void {
  writeText(io, `${JSON.stringify(value, null, 2)}\n`);
}

function writeText(io: PrototypeCommandIo, value: string): void {
  (io.stdout ?? process.stdout).write(value);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function stringField(value: JsonObject | undefined, field: string): string | undefined {
  const raw = value?.[field];
  return typeof raw === "string" && raw.trim().length > 0 ? raw : undefined;
}

function objectField(value: JsonObject | undefined, field: string): JsonObject | undefined {
  const raw = value?.[field];
  return isJsonObject(raw) ? raw : undefined;
}

function artifactPlanSummary(
  readinessPath: string,
  plan: JsonObject,
  blockers: {
    readonly integrityBlockers: readonly string[];
    readonly readinessBlockers: readonly string[];
    readonly consistencyBlockers: readonly string[];
    readonly readinessStatus?: string;
    readonly readinessReady?: boolean;
    readonly readinessRegenerationCommand?: string;
  }
): JsonObject {
  const required = jsonObjectArray(plan.required);
  const optional = jsonObjectArray(plan.optional);
  const requiredOpenCommands = artifactPlanCommandSummaries(required.filter((entry) => booleanField(entry, "blocked") === true));
  const requiredAttentionCommands = artifactPlanCommandSummaries(required.filter((entry) => booleanField(entry, "attentionRequired") === true));
  const requiredSatisfiedCommands = artifactPlanCommandSummaries(required.filter((entry) => booleanField(entry, "satisfied") === true));
  const optionalCommands = artifactPlanCommandSummaries(optional);
  const placeholderCommands = artifactPlanCommandSummaries([
    ...required,
    ...optional
  ].filter((entry) => commandPlaceholders(stringField(entry, "command") ?? "").length > 0));
  const requiredExecutableOpenCommands = requiredOpenCommands.filter((entry) => jsonStringArray(entry.placeholders).length === 0);
  const requiredPlaceholderOpenCommands = requiredOpenCommands.filter((entry) => jsonStringArray(entry.placeholders).length > 0);
  const planReady = booleanField(plan, "ready") === true;
  const planStatus = stringField(plan, "status") ?? "unknown";
  // Top-level readiness is derived from the same blocker set the --check exits
  // use, never lifted from the plan-scoped verdict (OMEGA-QA-053).
  const verdict = omegaNoUiPrototypeHandoffVerdict({
    ...(blockers.readinessStatus !== undefined ? { readinessStatus: blockers.readinessStatus } : {}),
    ...(blockers.readinessReady !== undefined ? { readinessReady: blockers.readinessReady } : {}),
    planStatus,
    planReady,
    integrityBlockers: blockers.integrityBlockers,
    readinessBlockers: blockers.readinessBlockers,
    requiredExecutableOpenCommandCount: requiredExecutableOpenCommands.length,
    requiredPlaceholderOpenCommandCount: requiredPlaceholderOpenCommands.length
  });
  const readinessValid = verdict.readinessValid;
  const ready = verdict.ready;
  const handoffAction = verdict.handoffAction;
  const artifactPlanRecheckCommand = `omega prototype artifact-plan --readiness ${shellQuote(readinessPath)} --check --json`;
  const postStepCommands = [
    blockers.readinessRegenerationCommand,
    artifactPlanRecheckCommand
  ].filter((command): command is string => command !== undefined && command.trim().length > 0);
  return {
    readinessPath,
    protocol: "omega-prototype-artifact-plan-summary/v0",
    planProtocol: String(plan.protocol),
    status: verdict.status,
    ready,
    readinessValid,
    // Plan-scoped verdict, kept alongside the derived top-level one: it says
    // only whether a required producer command is blocked.
    planStatus,
    planReady,
    ...(blockers.readinessStatus !== undefined ? { readinessStatus: blockers.readinessStatus } : {}),
    ...(blockers.readinessReady !== undefined ? { readinessReady: blockers.readinessReady } : {}),
    handoffSummary: verdict.summary,
    blockers: [...verdict.blockers],
    blockerCount: verdict.blockerCount,
    integrityBlockers: [...blockers.integrityBlockers],
    integrityBlockerCount: blockers.integrityBlockers.length,
    readinessBlockers: [...blockers.readinessBlockers],
    readinessBlockerCount: blockers.readinessBlockers.length,
    consistencyBlockers: [...blockers.consistencyBlockers],
    consistencyBlockerCount: blockers.consistencyBlockers.length,
    summary: verdict.summary,
    planSummary: stringField(plan, "summary") ?? "",
    requiredCount: numberField(plan, "requiredCount") ?? required.length,
    optionalCount: numberField(plan, "optionalCount") ?? optional.length,
    requiredOpenCount: numberField(plan, "requiredOpenCount") ?? requiredOpenCommands.length,
    requiredAttentionCount: numberField(plan, "requiredAttentionCount") ?? requiredAttentionCommands.length,
    requiredSatisfiedCount: numberField(plan, "requiredSatisfiedCount") ?? requiredSatisfiedCommands.length,
    placeholderCommandCount: placeholderCommands.length,
    requiredExecutableOpenCommandCount: requiredExecutableOpenCommands.length,
    requiredPlaceholderOpenCommandCount: requiredPlaceholderOpenCommands.length,
    ...(blockers.readinessRegenerationCommand !== undefined ? { readinessRegenerationCommand: blockers.readinessRegenerationCommand } : {}),
    artifactPlanRecheckCommand,
    postStepCommands,
    handoffAction,
    safeToExecuteProducerCommands: readinessValid,
    safeToExecuteNextCommand: readinessValid
      && handoffAction === "run_next_executable_command"
      && requiredExecutableOpenCommands[0] !== undefined,
    ...(requiredExecutableOpenCommands[0] !== undefined ? { nextExecutableCommand: requiredExecutableOpenCommands[0] } : {}),
    ...(requiredPlaceholderOpenCommands[0] !== undefined ? { nextPlaceholderCommand: requiredPlaceholderOpenCommands[0] } : {}),
    requiredExecutableOpenCommands,
    requiredPlaceholderOpenCommands,
    requiredOpenCommands,
    requiredAttentionCommands,
    requiredSatisfiedCommands,
    optionalCommands,
    placeholderCommands,
    plan
  };
}

function artifactPlanCommandSummaries(entries: readonly JsonObject[]): JsonObject[] {
  return entries.map((entry) => {
    const command = stringField(entry, "command") ?? "";
    return cleanJsonObject({
      order: numberField(entry, "order"),
      id: stringField(entry, "id"),
      gateId: stringField(entry, "gateId"),
      commandKey: stringField(entry, "commandKey"),
      action: stringField(entry, "action"),
      gateStatus: stringField(entry, "gateStatus"),
      gateSummary: stringField(entry, "gateSummary"),
      blocked: booleanField(entry, "blocked"),
      attentionRequired: booleanField(entry, "attentionRequired"),
      satisfied: booleanField(entry, "satisfied"),
      placeholders: commandPlaceholders(command),
      command
    });
  });
}

function artifactPlanText(summary: JsonObject): string {
  const openCommands = jsonObjectArray(summary.requiredOpenCommands);
  const attentionCommands = jsonObjectArray(summary.requiredAttentionCommands);
  const integrityBlockers = jsonStringArray(summary.integrityBlockers);
  const readinessBlockers = jsonStringArray(summary.readinessBlockers);
  const satisfiedCount = numberField(summary, "requiredSatisfiedCount") ?? 0;
  const requiredCount = numberField(summary, "requiredCount") ?? 0;
  const nextExecutableCommand = objectField(summary, "nextExecutableCommand");
  const artifactPlanRecheckCommand = stringField(summary, "artifactPlanRecheckCommand");
  const lines = [
    `No-UI artifact plan: ${stringField(summary, "status") ?? "unknown"}`,
    `Ready: ${booleanField(summary, "ready") === true ? "yes" : "no"}`,
    `Readiness packet: ${booleanField(summary, "readinessValid") === true ? "valid" : "invalid"}`,
    `Handoff action: ${stringField(summary, "handoffAction") ?? "unknown"}`,
    `Safe to execute producer commands: ${booleanField(summary, "safeToExecuteProducerCommands") === true ? "yes" : "no"}`,
    `Safe to execute next command: ${booleanField(summary, "safeToExecuteNextCommand") === true ? "yes" : "no"}`,
    `Summary: ${stringField(summary, "summary") ?? ""}`,
    integrityBlockers.length > 0 ? "Integrity blockers:" : undefined,
    ...integrityBlockers.map((blocker) => `- ${blocker}`),
    readinessBlockers.length > 0 ? "Readiness blockers:" : undefined,
    ...readinessBlockers.map((blocker) => `- ${blocker}`),
    `Required open commands: ${openCommands.length}`,
    `Required attention commands: ${attentionCommands.length}`,
    `Required satisfied commands: ${satisfiedCount}/${requiredCount}`,
    stringField(summary, "summaryOut") !== undefined ? `Wrote summary: ${stringField(summary, "summaryOut")}` : undefined,
    stringField(summary, "commandsOut") !== undefined ? `Wrote commands: ${stringField(summary, "commandsOut")}` : undefined,
    stringField(summary, "nextCommandOut") !== undefined ? `Wrote next command: ${stringField(summary, "nextCommandOut")}` : undefined,
    nextExecutableCommand !== undefined ? `Next executable command: ${stringField(nextExecutableCommand, "commandKey") ?? stringField(nextExecutableCommand, "id") ?? "command"}` : undefined,
    artifactPlanRecheckCommand !== undefined ? `Recheck command: ${artifactPlanRecheckCommand}` : undefined,
    openCommands.length > 0 ? "Open required commands:" : undefined,
    ...openCommands.flatMap(artifactPlanCommandText),
    attentionCommands.length > 0 ? "Attention required commands:" : undefined,
    ...attentionCommands.flatMap(artifactPlanCommandText)
  ].filter((line): line is string => line !== undefined);
  return `${lines.join("\n")}\n`;
}

function artifactPlanCommandText(entry: JsonObject): string[] {
  const label = [
    numberField(entry, "order") !== undefined ? `${numberField(entry, "order")}.` : "-",
    `[${stringField(entry, "commandKey") ?? stringField(entry, "id") ?? "command"}]`,
    stringField(entry, "gateId") ?? "unknown_gate",
    stringField(entry, "gateStatus") !== undefined ? `(${stringField(entry, "gateStatus")})` : ""
  ].filter(Boolean).join(" ");
  const placeholders = jsonStringArray(entry.placeholders);
  return [
    `${label}: ${stringField(entry, "gateSummary") ?? ""}`,
    `  ${stringField(entry, "command") ?? ""}`,
    ...(placeholders.length > 0 ? [`  placeholders: ${placeholders.join(", ")}`] : [])
  ];
}

function artifactPlanCommandScript(summary: JsonObject): string {
  const openCommands = jsonObjectArray(summary.requiredOpenCommands);
  const postStepCommands = jsonStringArray(summary.postStepCommands);
  const lines = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "",
    "# Generated by omega prototype artifact-plan.",
    `# Protocol: ${stringField(summary, "protocol") ?? "unknown"}`,
    `# Readiness: ${stringField(summary, "readinessPath") ?? "unknown"}`,
    `# Status: ${stringField(summary, "status") ?? "unknown"}`,
    `# Ready: ${booleanField(summary, "ready") === true ? "yes" : "no"}`,
    `# Handoff action: ${stringField(summary, "handoffAction") ?? "unknown"}`,
    `# Safe to execute producer commands: ${booleanField(summary, "safeToExecuteProducerCommands") === true ? "yes" : "no"}`,
    `# Required open commands: ${openCommands.length}`,
    ""
  ];
  if (booleanField(summary, "safeToExecuteProducerCommands") !== true) {
    lines.push(...artifactPlanIntegrityRefusalScriptBlock(summary));
    return `${lines.join("\n")}\n`;
  }
  if (openCommands.length === 0) {
    lines.push("printf '%s\\n' 'No required open artifact producer commands.'");
    return `${lines.join("\n")}\n`;
  }
  for (const entry of openCommands) {
    const command = stringField(entry, "command") ?? "";
    const placeholders = jsonStringArray(entry.placeholders);
    const label = [
      numberField(entry, "order") !== undefined ? `${numberField(entry, "order")}.` : "-",
      `[${stringField(entry, "commandKey") ?? stringField(entry, "id") ?? "command"}]`,
      stringField(entry, "gateId") ?? "unknown_gate",
      stringField(entry, "gateStatus") !== undefined ? `(${stringField(entry, "gateStatus")})` : ""
    ].filter(Boolean).join(" ");
    lines.push(`# ${label}`);
    const action = stringField(entry, "action");
    if (action !== undefined) {
      lines.push(`# Action: ${action}`);
    }
    const gateSummary = stringField(entry, "gateSummary");
    if (gateSummary !== undefined) {
      lines.push(`# Gate: ${gateSummary}`);
    }
    if (placeholders.length > 0) {
      lines.push(`# BLOCKED: replace placeholders: ${placeholders.join(", ")}`);
      lines.push(`#   ${command}`);
    } else if (command.trim().length > 0) {
      lines.push(command);
    }
    lines.push("");
  }
  if (postStepCommands.length > 0) {
    lines.push("# After a producer command completes, refresh evidence and choose the next step:");
    for (const command of postStepCommands) {
      lines.push(`#   ${command}`);
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function artifactPlanNextCommandScript(summary: JsonObject): string {
  const nextExecutableCommand = objectField(summary, "nextExecutableCommand");
  const nextPlaceholderCommand = objectField(summary, "nextPlaceholderCommand");
  const postStepCommands = jsonStringArray(summary.postStepCommands);
  const lines = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "",
    "# Generated by omega prototype artifact-plan --next-command-out.",
    `# Protocol: ${stringField(summary, "protocol") ?? "unknown"}`,
    `# Readiness: ${stringField(summary, "readinessPath") ?? "unknown"}`,
    `# Status: ${stringField(summary, "status") ?? "unknown"}`,
    `# Ready: ${booleanField(summary, "ready") === true ? "yes" : "no"}`,
    `# Handoff action: ${stringField(summary, "handoffAction") ?? "unknown"}`,
    `# Safe to execute next command: ${booleanField(summary, "safeToExecuteNextCommand") === true ? "yes" : "no"}`,
    ""
  ];
  if (booleanField(summary, "safeToExecuteProducerCommands") !== true) {
    lines.push(...artifactPlanIntegrityRefusalScriptBlock(summary));
    return `${lines.join("\n")}\n`;
  }
  if (nextExecutableCommand !== undefined) {
    lines.push(...artifactPlanCommandScriptBlock(nextExecutableCommand));
    const command = stringField(nextExecutableCommand, "command");
    if (command !== undefined) {
      lines.push(command);
    }
    lines.push(...artifactPlanPostStepScriptBlock(postStepCommands));
    return `${lines.join("\n")}\n`;
  }
  if (nextPlaceholderCommand !== undefined) {
    lines.push(...artifactPlanCommandScriptBlock(nextPlaceholderCommand));
    lines.push(`# BLOCKED: replace placeholders: ${jsonStringArray(nextPlaceholderCommand.placeholders).join(", ")}`);
    lines.push(`#   ${stringField(nextPlaceholderCommand, "command") ?? ""}`);
    lines.push(...artifactPlanPostStepScriptBlock(postStepCommands));
    lines.push("exit 2");
    return `${lines.join("\n")}\n`;
  }
  lines.push("printf '%s\\n' 'No executable required artifact producer command.'");
  return `${lines.join("\n")}\n`;
}

function artifactPlanIntegrityRefusalScriptBlock(summary: JsonObject): string[] {
  const integrityBlockers = jsonStringArray(summary.integrityBlockers);
  return [
    "# Refusing to execute artifact producer commands because the readiness packet failed integrity checks.",
    ...(integrityBlockers.length > 0 ? ["# Integrity blockers:"] : []),
    ...integrityBlockers.map((blocker) => `#   ${blocker}`),
    "exit 3"
  ];
}

function artifactPlanPostStepScriptBlock(commands: readonly string[]): string[] {
  if (commands.length === 0) {
    return [];
  }
  return [
    "",
    "# After this command completes, refresh evidence and choose the next step:",
    ...commands.map((command) => `#   ${command}`)
  ];
}

function artifactPlanCommandScriptBlock(entry: JsonObject): string[] {
  const label = [
    numberField(entry, "order") !== undefined ? `${numberField(entry, "order")}.` : "-",
    `[${stringField(entry, "commandKey") ?? stringField(entry, "id") ?? "command"}]`,
    stringField(entry, "gateId") ?? "unknown_gate",
    stringField(entry, "gateStatus") !== undefined ? `(${stringField(entry, "gateStatus")})` : ""
  ].filter(Boolean).join(" ");
  const lines = [`# ${label}`];
  const action = stringField(entry, "action");
  if (action !== undefined) {
    lines.push(`# Action: ${action}`);
  }
  const gateSummary = stringField(entry, "gateSummary");
  if (gateSummary !== undefined) {
    lines.push(`# Gate: ${gateSummary}`);
  }
  return lines;
}

function jsonObjectArray(value: JsonValue | undefined): JsonObject[] {
  return Array.isArray(value) ? value.filter(isJsonObject) : [];
}

function jsonStringArray(value: JsonValue | undefined): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
}

function numberField(value: JsonObject | undefined, field: string): number | undefined {
  const raw = value?.[field];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function booleanField(value: JsonObject | undefined, field: string): boolean | undefined {
  const raw = value?.[field];
  return typeof raw === "boolean" ? raw : undefined;
}

function commandPlaceholders(command: string): string[] {
  return Array.from(command.matchAll(/<([^>\s]+)>/g)).map((match) => match[1]!).filter(Boolean);
}

function isReadinessPacketIntegrityBlocker(blocker: string): boolean {
  return [
    "artifact_producer_plan:",
    "blockers:",
    "evidence_refs:",
    "fingerprint:",
    "gates:",
    "readiness_state:",
    "summary:"
  ].some((prefix) => blocker.startsWith(prefix));
}

function cleanJsonObject(value: Record<string, JsonValue | undefined>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw !== undefined) {
      output[key] = raw;
    }
  }
  return output;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonInput } from "./run-spec-file.js";
