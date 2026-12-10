import path from "node:path";
import { type JsonObject, type JsonValue } from "@omega/core";
import { createBenchmarkReadinessNextCommands } from "./benchmark-readiness-next-commands.js";
import { createNoUiPrototypeArtifactProducerPlan } from "./prototype-artifact-plan.js";
import {
  codeWorkerProofSourceCommandArgs,
  codeWorkerPrototypeReleaseGateCommand,
  codeWorkerReleaseServerCommandArgs
} from "./code-worker-proof-replay-commands.js";

export function codeWorkerProofPrototypeReadinessNextCommands(input: {
  readonly baseDir: string;
  readonly codeWorkerProofPath: string;
  readonly proofReleaseEvidencePath: string;
  readonly prototypeReadinessPath: string;
  readonly storePath: string;
  readonly mailboxStorePath: string;
  readonly sessionId: string;
  readonly proofServerUrl?: string;
  readonly proofServerApiKeyEnv?: string;
  readonly proofRecordId?: string;
  readonly proofPassed?: boolean;
  readonly proofSource?: string;
  readonly proofTags?: readonly string[];
  readonly benchmarkDashboardPath?: string;
  readonly benchmarkEnvFilePath?: string;
  readonly benchmarkOmegaCliPath?: string;
  readonly benchmarkTop5PriorityPlanPath?: string;
  readonly benchmarkTop5PriorityRunNextReceiptPath?: string;
  readonly benchmarkScoreLadderRunChainReceiptPath?: string;
  readonly benchmarkScoreLadderCycleRunReceiptPath?: string;
  readonly benchmarkScoreLoopRunNextReceiptPath?: string;
  readonly benchmarkScoreLoopRunChainReceiptPath?: string;
  readonly benchmarkScoreLoopRepairChainReceiptPath?: string;
  readonly benchmarkScoreLoopRepairCycleRunReceiptPath?: string;
  readonly benchmarkScoreLoopRepairCycleCompareReceiptPath?: string;
  readonly benchmarkScoreLoopCycleRunReceiptPath?: string;
  readonly speechProviderArgs?: string;
  readonly speechProviderConformancePath?: string;
  readonly agentOrchestrationReceiptPath?: string;
  readonly dispatchRunEvalPath?: string;
  readonly workerSupervisorPoolEvalPath?: string;
  readonly workerRecoveryExecutionPath?: string;
  readonly requireNoUiPrototypeReady: boolean;
  readonly requireReplSession: boolean;
  readonly requirePatchIntegration: boolean;
  readonly requirePatchLifecycle: boolean;
  readonly patchIntegration?: JsonObject;
  readonly requireBenchmarkReady: boolean;
  readonly requireBenchmarkLeaderboardReady: boolean;
  readonly requireRealtimeSpeech: boolean;
  readonly requireSpeechProviderConformanceReady: boolean;
  readonly requireAgentOrchestrationReady: boolean;
  readonly requireDispatchRunEvalReady: boolean;
  readonly requireWorkerSupervisorPoolEvalReady: boolean;
  readonly requireWorkerRecoveryExecutionReady: boolean;
  readonly releaseServerUrl?: string;
  readonly releaseServerApiKeyEnv?: string;
}): JsonObject {
  const releaseServerArgs = codeWorkerReleaseServerCommandArgs(input);
  const benchmarkDashboardArgs = input.benchmarkDashboardPath !== undefined
    ? ` --bench-dashboard ${shellQuote(input.benchmarkDashboardPath)}`
    : "";
  const benchmarkEnvFileArgs = input.benchmarkEnvFilePath !== undefined
    ? ` --benchmark-env-file ${shellQuote(input.benchmarkEnvFilePath)}`
    : "";
  const benchmarkOmegaCliArgs = input.benchmarkOmegaCliPath !== undefined
    ? ` --benchmark-omega-cli ${shellQuote(input.benchmarkOmegaCliPath)}`
    : "";
  const benchmarkTop5PriorityPlanArgs = input.benchmarkTop5PriorityPlanPath !== undefined
    ? ` --benchmark-top5-priority-plan ${shellQuote(input.benchmarkTop5PriorityPlanPath)}`
    : "";
  const benchmarkTop5PriorityRunNextReceiptArgs = input.benchmarkTop5PriorityRunNextReceiptPath !== undefined
    ? ` --benchmark-top5-priority-run-next-receipt ${shellQuote(input.benchmarkTop5PriorityRunNextReceiptPath)}`
    : "";
  const benchmarkScoreLoopRunNextReceiptArgs = input.benchmarkScoreLoopRunNextReceiptPath !== undefined
    ? ` --benchmark-score-loop-run-next-receipt ${shellQuote(input.benchmarkScoreLoopRunNextReceiptPath)}`
    : "";
  const benchmarkScoreLadderRunChainReceiptArgs = input.benchmarkScoreLadderRunChainReceiptPath !== undefined
    ? ` --benchmark-score-ladder-run-chain-receipt ${shellQuote(input.benchmarkScoreLadderRunChainReceiptPath)}`
    : "";
  const benchmarkScoreLadderCycleRunReceiptArgs = input.benchmarkScoreLadderCycleRunReceiptPath !== undefined
    ? ` --benchmark-score-ladder-cycle-run-receipt ${shellQuote(input.benchmarkScoreLadderCycleRunReceiptPath)}`
    : "";
  const benchmarkScoreLoopRunChainReceiptArgs = input.benchmarkScoreLoopRunChainReceiptPath !== undefined
    ? ` --benchmark-score-loop-run-chain-receipt ${shellQuote(input.benchmarkScoreLoopRunChainReceiptPath)}`
    : "";
  const benchmarkScoreLoopRepairChainReceiptArgs = input.benchmarkScoreLoopRepairChainReceiptPath !== undefined
    ? ` --benchmark-score-loop-repair-chain-receipt ${shellQuote(input.benchmarkScoreLoopRepairChainReceiptPath)}`
    : "";
  const benchmarkScoreLoopRepairCycleRunReceiptArgs = input.benchmarkScoreLoopRepairCycleRunReceiptPath !== undefined
    ? ` --benchmark-score-loop-repair-cycle-run-receipt ${shellQuote(input.benchmarkScoreLoopRepairCycleRunReceiptPath)}`
    : "";
  const benchmarkScoreLoopRepairCycleCompareReceiptArgs = input.benchmarkScoreLoopRepairCycleCompareReceiptPath !== undefined
    ? ` --benchmark-score-loop-repair-cycle-compare-receipt ${shellQuote(input.benchmarkScoreLoopRepairCycleCompareReceiptPath)}`
    : "";
  const benchmarkScoreLoopCycleRunReceiptArgs = input.benchmarkScoreLoopCycleRunReceiptPath !== undefined
    ? ` --benchmark-score-loop-cycle-run-receipt ${shellQuote(input.benchmarkScoreLoopCycleRunReceiptPath)}`
    : "";
  const speechProviderArgs = input.speechProviderArgs ?? "";
  const speechProviderConformanceArgs = input.speechProviderConformancePath !== undefined
    ? ` --speech-provider-conformance ${shellQuote(input.speechProviderConformancePath)}`
    : "";
  const agentOrchestrationArgs = input.agentOrchestrationReceiptPath !== undefined
    ? ` --agent-orchestration-receipt ${shellQuote(input.agentOrchestrationReceiptPath)}`
    : "";
  const dispatchRunEvalArgs = input.dispatchRunEvalPath !== undefined
    ? ` --dispatch-run-eval ${shellQuote(input.dispatchRunEvalPath)}`
    : "";
  const workerSupervisorPoolEvalArgs = input.workerSupervisorPoolEvalPath !== undefined
    ? ` --worker-pool-eval ${shellQuote(input.workerSupervisorPoolEvalPath)}`
    : "";
  const workerRecoveryExecutionArgs = input.workerRecoveryExecutionPath !== undefined
    ? ` --worker-recovery-execution ${shellQuote(input.workerRecoveryExecutionPath)}`
    : "";
  const noUiPrototypeRequiredArgs = input.requireNoUiPrototypeReady ? " --require-no-ui-prototype-ready" : "";
  const benchmarkReadinessRequired = input.requireBenchmarkReady || input.requireBenchmarkLeaderboardReady;
  const benchmarkRequiredArgs = input.requireBenchmarkReady ? " --require-benchmark-ready" : "";
  const benchmarkLeaderboardRequiredArgs = input.requireBenchmarkLeaderboardReady ? " --require-benchmark-leaderboard-ready" : "";
  const realtimeSpeechRequiredArgs = input.requireRealtimeSpeech ? " --require-realtime-speech" : "";
  const speechProviderConformanceRequiredArgs = input.requireSpeechProviderConformanceReady ? " --require-speech-provider-conformance-ready" : "";
  const agentOrchestrationRequiredArgs = input.requireAgentOrchestrationReady ? " --require-agent-orchestration-ready" : "";
  const dispatchRunEvalRequiredArgs = input.requireDispatchRunEvalReady ? " --require-dispatch-run-eval-ready" : "";
  const workerSupervisorPoolEvalRequiredArgs = input.requireWorkerSupervisorPoolEvalReady ? " --require-worker-pool-eval-ready" : "";
  const workerRecoveryExecutionRequiredArgs = input.requireWorkerRecoveryExecutionReady ? " --require-worker-recovery-execution-ready" : "";
  const replSessionProofArgs = input.requireReplSession ? " --require-repl-session" : "";
  const replSessionReadinessArgs = input.requireReplSession ? " --require-code-worker-repl-session-ready" : "";
  const patchIntegrationProofArgs = input.requirePatchIntegration ? " --require-patch-integration" : "";
  const patchIntegrationReadinessArgs = input.requirePatchIntegration ? " --require-code-worker-patch-integration-ready" : "";
  const patchLifecycleProofArgs = input.requirePatchLifecycle ? " --require-patch-lifecycle" : "";
  const patchLifecycleReadinessArgs = input.requirePatchLifecycle ? " --require-code-worker-patch-lifecycle-ready" : "";
  const replayProofRecordId = input.proofRecordId !== undefined && input.proofPassed === false
    ? `${input.proofRecordId}-retry`
    : input.proofRecordId;
  const proofSourceArgs = codeWorkerProofSourceCommandArgs({
    storePath: input.storePath,
    mailboxStorePath: input.mailboxStorePath,
    sessionId: input.sessionId,
    ...(input.proofServerUrl !== undefined ? { proofServerUrl: input.proofServerUrl } : {}),
    ...(input.proofServerApiKeyEnv !== undefined ? { proofServerApiKeyEnv: input.proofServerApiKeyEnv } : {}),
    ...(replayProofRecordId !== undefined ? { proofRecordId: replayProofRecordId } : {}),
    ...(input.proofSource !== undefined ? { proofSource: input.proofSource } : {}),
    ...(input.proofTags !== undefined ? { proofTags: input.proofTags } : {})
  });
  const hostedProofSourceArgs = input.proofServerUrl !== undefined
    ? `--server ${shellQuote(input.proofServerUrl)}${input.proofServerApiKeyEnv !== undefined ? ` --server-api-key-env ${shellQuote(input.proofServerApiKeyEnv)}` : ""}`
    : undefined;
  const delegatedWorkEvalSourceArgs = hostedProofSourceArgs ?? `--store ${shellQuote(input.storePath)}`;
  const runtimeSessionServerArgs = `--server ${shellQuote(input.proofServerUrl ?? "http://127.0.0.1:8787")}${input.proofServerApiKeyEnv !== undefined ? ` --server-api-key-env ${shellQuote(input.proofServerApiKeyEnv)}` : ""}`;
  const agentOrchestrationReceiptOutPath = input.agentOrchestrationReceiptPath ?? path.join(input.baseDir, ".omega", "agent-orchestration.receipt.json");
  const dispatchRunEvalOutPath = input.dispatchRunEvalPath ?? path.join(input.baseDir, ".omega", "dispatch-run.eval.json");
  const workerSupervisorPoolEvalOutPath = input.workerSupervisorPoolEvalPath ?? path.join(input.baseDir, ".omega", "worker-pool.eval.json");
  const workerRecoveryPlanPath = path.join(input.baseDir, ".omega", "worker-recovery-plan.json");
  const workerRecoverySessionStorePath = path.join(input.baseDir, ".omega", "worker-recovery-sessions.json");
  const workerRecoveryExecutionOutPath = input.workerRecoveryExecutionPath ?? path.join(input.baseDir, ".omega", "worker-recovery-execution.json");
  const speechProviderConformanceOutPath = input.speechProviderConformancePath ?? path.join(input.baseDir, ".omega", "speech-provider-conformance.json");
  const replSessionOutPath = path.join(input.baseDir, ".omega", "code-worker-repl-session.json");
  const replSessionRecordId = "no-ui-code-worker-repl-session";
  const replSessionCommand = `printf ${shellQuote("Create terminal cockpit proof evidence.\\n/status\\n/proof\\n/exit\\n")} | omega code-worker repl --sandbox-root ${shellQuote(input.baseDir)}${proofSourceArgs} --repl-out ${shellQuote(replSessionOutPath)} --save-repl-record --repl-record-id ${shellQuote(replSessionRecordId)} --json`;
  const workerRecoveryPlanCommand = input.proofServerUrl !== undefined
    ? `omega workers recovery-plan ${hostedProofSourceArgs} --session-id ${shellQuote(input.sessionId)} --out ${shellQuote(workerRecoveryPlanPath)} --check --json`
    : `omega workers recovery-plan --sessions ${shellQuote(input.storePath)} --mailbox-store ${shellQuote(input.mailboxStorePath)} --session-store ${shellQuote(workerRecoverySessionStorePath)} --out ${shellQuote(workerRecoveryPlanPath)} --check --json`;
  const workerRecoveryExecutionCommand = input.proofServerUrl !== undefined
    ? `omega workers apply-recovery ${hostedProofSourceArgs} --plan ${shellQuote(workerRecoveryPlanPath)} --out ${shellQuote(workerRecoveryExecutionOutPath)} --save-record --json`
    : `omega workers apply-recovery --plan ${shellQuote(workerRecoveryPlanPath)} --mailbox-store ${shellQuote(input.mailboxStorePath)} --session-store ${shellQuote(workerRecoverySessionStorePath)} --out ${shellQuote(workerRecoveryExecutionOutPath)} --save-record --record-store ${shellQuote(input.storePath)} --json`;
  const patchIntegrationCommands = codeWorkerPatchIntegrationNextCommands({
    baseDir: input.baseDir,
    storePath: input.storePath,
    mailboxStorePath: input.mailboxStorePath,
    sessionId: input.sessionId,
    ...(input.proofServerUrl !== undefined ? { serverUrl: input.proofServerUrl } : {}),
    ...(input.proofServerApiKeyEnv !== undefined ? { serverApiKeyEnv: input.proofServerApiKeyEnv } : {}),
    ...(input.patchIntegration !== undefined ? { patchIntegration: input.patchIntegration } : {})
  });
  const benchmarkReadinessCommands = createBenchmarkReadinessNextCommands({
    baseDir: input.baseDir,
    ...(input.benchmarkDashboardPath !== undefined ? { benchmarkDashboardPath: input.benchmarkDashboardPath } : {}),
    ...(input.benchmarkEnvFilePath !== undefined ? { benchmarkEnvFilePath: input.benchmarkEnvFilePath } : {}),
    ...(input.benchmarkOmegaCliPath !== undefined ? { benchmarkOmegaCliPath: input.benchmarkOmegaCliPath } : {}),
    requireBenchmarkLeaderboardReady: input.requireBenchmarkLeaderboardReady
  });
  const prototypeProofAuthArgs = input.proofServerApiKeyEnv !== undefined
    ? ` --code-worker-server-api-key-env ${shellQuote(input.proofServerApiKeyEnv)}`
    : "";
  const codeWorkerProofCommand = `omega code-worker proof --sandbox-root ${shellQuote(input.baseDir)}${proofSourceArgs}${noUiPrototypeRequiredArgs}${replSessionProofArgs}${patchIntegrationProofArgs}${patchLifecycleProofArgs} --out ${shellQuote(input.codeWorkerProofPath)} --proof-release-evidence-out ${shellQuote(input.proofReleaseEvidencePath)} --prototype-readiness-out ${shellQuote(input.prototypeReadinessPath)}${benchmarkDashboardArgs}${benchmarkEnvFileArgs}${benchmarkOmegaCliArgs}${benchmarkTop5PriorityPlanArgs}${benchmarkTop5PriorityRunNextReceiptArgs}${benchmarkScoreLadderRunChainReceiptArgs}${benchmarkScoreLadderCycleRunReceiptArgs}${benchmarkScoreLoopRunNextReceiptArgs}${benchmarkScoreLoopRunChainReceiptArgs}${benchmarkScoreLoopRepairChainReceiptArgs}${benchmarkScoreLoopRepairCycleRunReceiptArgs}${benchmarkScoreLoopRepairCycleCompareReceiptArgs}${benchmarkScoreLoopCycleRunReceiptArgs}${benchmarkRequiredArgs}${benchmarkLeaderboardRequiredArgs}${realtimeSpeechRequiredArgs}${speechProviderArgs}${speechProviderConformanceArgs}${speechProviderConformanceRequiredArgs}${agentOrchestrationArgs}${agentOrchestrationRequiredArgs}${dispatchRunEvalArgs}${dispatchRunEvalRequiredArgs}${workerSupervisorPoolEvalArgs}${workerSupervisorPoolEvalRequiredArgs}${workerRecoveryExecutionArgs}${workerRecoveryExecutionRequiredArgs}${releaseServerArgs} --save-proof-record --check --json`;
  const releaseGateCommand = `omega release create --spec omega.agent.json${releaseServerArgs} --delegated-work-release-evidence ${shellQuote(input.proofReleaseEvidencePath)} --require-delegated-work-ready --json`;
  const prototypeReleaseGateCommand = codeWorkerPrototypeReleaseGateCommand(input);
  const speechProviderConformanceCommand = `omega speech-provider check${speechProviderArgs} --out ${shellQuote(speechProviderConformanceOutPath)} --check --json`;
  const agentOrchestrationReceiptCommand = `omega runtime-session orchestration-receipt <sessionId> ${runtimeSessionServerArgs} --receipt-out ${shellQuote(agentOrchestrationReceiptOutPath)} --check --json`;
  const dispatchRunEvalCommand = `omega delegated-work dispatch-run-eval <dispatchRunRecordId> ${delegatedWorkEvalSourceArgs} --eval-record-id no-ui-dispatch-run-eval --minimum-score 1 --out ${shellQuote(dispatchRunEvalOutPath)} --check --json`;
  const workerSupervisorPoolRecordArg = benchmarkReadinessRequired && input.proofServerUrl === undefined
    ? shellQuote(benchmarkReadinessCommands.benchmarkRepairQueueWorkerPoolRecordId)
    : "<workerPoolRecordId>";
  const workerSupervisorPoolEvalSourceArgs = benchmarkReadinessRequired && input.proofServerUrl === undefined
    ? `--store ${shellQuote(benchmarkReadinessCommands.benchmarkDelegatedWorkStorePath)}`
    : delegatedWorkEvalSourceArgs;
  const workerSupervisorPoolEvalRecordId = benchmarkReadinessRequired && input.proofServerUrl === undefined
    ? benchmarkReadinessCommands.benchmarkRepairQueueWorkerPoolEvalRecordId
    : "no-ui-worker-pool-eval";
  const workerSupervisorPoolEvalCommand = `omega delegated-work worker-pool-eval ${workerSupervisorPoolRecordArg} ${workerSupervisorPoolEvalSourceArgs} --eval-record-id ${shellQuote(workerSupervisorPoolEvalRecordId)} --minimum-score 1 --out ${shellQuote(workerSupervisorPoolEvalOutPath)} --check --json`;
  const prototypeReadinessCommand = `omega prototype readiness --sandbox-root ${shellQuote(input.baseDir)} --code-worker-proof ${shellQuote(input.codeWorkerProofPath)} --proof-release-evidence ${shellQuote(input.proofReleaseEvidencePath)}${noUiPrototypeRequiredArgs}${replSessionReadinessArgs}${patchIntegrationReadinessArgs}${patchLifecycleReadinessArgs}${benchmarkDashboardArgs}${benchmarkEnvFileArgs}${benchmarkOmegaCliArgs}${benchmarkTop5PriorityPlanArgs}${benchmarkTop5PriorityRunNextReceiptArgs}${benchmarkScoreLadderRunChainReceiptArgs}${benchmarkScoreLadderCycleRunReceiptArgs}${benchmarkScoreLoopRunNextReceiptArgs}${benchmarkScoreLoopRunChainReceiptArgs}${benchmarkScoreLoopRepairChainReceiptArgs}${benchmarkScoreLoopRepairCycleRunReceiptArgs}${benchmarkScoreLoopRepairCycleCompareReceiptArgs}${benchmarkScoreLoopCycleRunReceiptArgs}${benchmarkRequiredArgs}${benchmarkLeaderboardRequiredArgs}${realtimeSpeechRequiredArgs}${speechProviderArgs}${speechProviderConformanceArgs}${speechProviderConformanceRequiredArgs}${agentOrchestrationArgs}${agentOrchestrationRequiredArgs}${dispatchRunEvalArgs}${dispatchRunEvalRequiredArgs}${workerSupervisorPoolEvalArgs}${workerSupervisorPoolEvalRequiredArgs}${workerRecoveryExecutionArgs}${workerRecoveryExecutionRequiredArgs} --out ${shellQuote(input.prototypeReadinessPath)}${releaseServerArgs}${prototypeProofAuthArgs} --check --json`;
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
    requireCodeWorkerReplSessionReady: input.requireReplSession,
    requireCodeWorkerPatchIntegrationReady: input.requirePatchIntegration,
    requireCodeWorkerPatchLifecycleReady: input.requirePatchLifecycle,
    requireBenchmarkReady: input.requireBenchmarkReady,
    requireBenchmarkLeaderboardReady: input.requireBenchmarkLeaderboardReady,
    requireSpeechProviderConformanceReady: input.requireSpeechProviderConformanceReady,
    requireAgentOrchestrationReady: input.requireAgentOrchestrationReady,
    requireDispatchRunEvalReady: input.requireDispatchRunEvalReady,
    requireWorkerSupervisorPoolEvalReady: input.requireWorkerSupervisorPoolEvalReady,
    requireWorkerRecoveryExecutionReady: input.requireWorkerRecoveryExecutionReady
  });
  return cleanJsonObject({
    codeWorkerProofCommand,
    releaseGateCommand,
    prototypeReleaseGateCommand,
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
  });
}

export interface CodeWorkerPatchIntegrationNextCommands {
  readonly patchIntegrationWorkerCommand: string;
  readonly patchPolicyEvalCommand: string;
  readonly codeReviewCommand: string;
  readonly mergeReconciliationCommand: string;
  readonly restCycleConsolidationCommand: string;
  readonly patchReleaseGateCommand: string;
}

export function codeWorkerPatchIntegrationNextCommands(input: {
  readonly baseDir: string;
  readonly storePath: string;
  readonly mailboxStorePath: string;
  readonly sessionId: string;
  readonly serverUrl?: string;
  readonly serverApiKeyEnv?: string;
  readonly providerArgs?: string;
  readonly patchIntegration?: JsonObject;
}): CodeWorkerPatchIntegrationNextCommands {
  const patchSessionRecordId = "code-worker-patch-session";
  const patchRecordId = preferredDelegatedWorkRecordId(input.patchIntegration, "capturedPatchRecordRefs", "code-worker-patch-capture");
  const patchPolicyRecordId = preferredDelegatedWorkRecordId(input.patchIntegration, "patchPolicyRecordRefs", "code-worker-patch-policy");
  const reviewRecordId = preferredDelegatedWorkRecordId(input.patchIntegration, "codeReviewRecordRefs", "code-worker-approved-review");
  const mergeRecordId = preferredDelegatedWorkRecordId(input.patchIntegration, "mergeRecordRefs", "code-worker-merge-reconciliation");
  const restRecordId = preferredDelegatedWorkRecordId(input.patchIntegration, "restCycleRecordRefs", "code-worker-rest-consolidation");
  const patchReleaseGateRecordId = preferredDelegatedWorkRecordId(input.patchIntegration, "patchReleaseGateRecordRefs", "code-worker-patch-release-gate");
  const patchRef = preferredDelegatedWorkRecordRef(input.patchIntegration, "capturedPatchRecordRefs", patchRecordId);
  const policyRef = preferredDelegatedWorkRecordRef(input.patchIntegration, "patchPolicyRecordRefs", patchPolicyRecordId);
  const serverArgs = input.serverUrl !== undefined
    ? `--server ${shellQuote(input.serverUrl)}${input.serverApiKeyEnv !== undefined ? ` --server-api-key-env ${shellQuote(input.serverApiKeyEnv)}` : ""}`
    : undefined;
  const storeArgs = serverArgs ?? `--store ${shellQuote(input.storePath)}`;
  const mailboxArgs = input.serverUrl !== undefined
    ? `--mailbox-session-id ${shellQuote(input.sessionId)}`
    : `--mailbox-store ${shellQuote(input.mailboxStorePath)} --mailbox-session-id ${shellQuote(input.sessionId)}`;
  const providerArgs = prefixedCommandArgs(input.providerArgs ?? "");
  return {
    patchIntegrationWorkerCommand: `omega code-worker chat --task "..." --sandbox-root ${shellQuote(input.baseDir)}${providerArgs} ${storeArgs} ${mailboxArgs} --delegated-session-id ${shellQuote(input.sessionId)} --capture-patch --patch-out ${shellQuote(path.join(input.baseDir, ".omega", "code-worker-patch.json"))} --record-id ${patchSessionRecordId} --patch-record-id ${patchRecordId} --save-interactive-session --json`,
    patchPolicyEvalCommand: `omega delegated-work patch-policy-eval ${patchRecordId} ${storeArgs} --record-id ${patchPolicyRecordId} --check --json`,
    codeReviewCommand: `omega delegated-work review ${patchSessionRecordId} ${storeArgs} --review-record-id ${reviewRecordId} --status approved --patch-ref ${patchRef} --evidence-ref ${policyRef} --review-command ${shellQuote("pnpm test")} --review-command-status passed --check --json`,
    mergeReconciliationCommand: `omega delegated-work merge ${patchSessionRecordId} --review-record-id ${reviewRecordId} ${storeArgs} --merge-record-id ${mergeRecordId} --status merged --accepted-patch-ref ${patchRef} --evidence-ref ${policyRef} --merge-command ${shellQuote("pnpm test")} --merge-command-status passed --check --json`,
    restCycleConsolidationCommand: `omega delegated-work rest ${mergeRecordId} ${storeArgs} --session-record-id ${patchSessionRecordId} --review-record-id ${reviewRecordId} --rest-record-id ${restRecordId} --status ready --learning-artifact-ref ${patchRef} --context-pack-ref ${policyRef} --check --json`,
    patchReleaseGateCommand: `omega delegated-work patch-release-gate ${patchRecordId} ${storeArgs} --review-record-id ${reviewRecordId} --merge-record-id ${mergeRecordId} --rest-record-id ${restRecordId} --record-id ${patchReleaseGateRecordId} --check --json`
  };
}

function preferredDelegatedWorkRecordId(
  value: JsonObject | undefined,
  field: string,
  fallback: string
): string {
  return jsonStringArrayField(value, field).flatMap(delegatedWorkRecordIdFromRef)[0] ?? fallback;
}

function preferredDelegatedWorkRecordRef(
  value: JsonObject | undefined,
  field: string,
  fallbackRecordId: string
): string {
  return jsonStringArrayField(value, field)[0] ?? `omega://delegated-work-artifact-records/${fallbackRecordId}`;
}

function delegatedWorkRecordIdFromRef(ref: string): string[] {
  const match = ref.match(/^omega:\/\/delegated-work-artifact-records\/([^/?#]+)$/);
  return match?.[1] !== undefined ? [decodeURIComponent(match[1])] : [];
}

function jsonStringArrayField(value: unknown, key: string): string[] {
  if (!isJsonObject(value)) {
    return [];
  }
  const raw = value[key];
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) {
      continue;
    }
    output[key] = raw as JsonValue;
  }
  return output as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function prefixedCommandArgs(args: string): string {
  return args.length > 0 ? ` ${args}` : "";
}

function shellQuote(value: string): string {
  return value.includes(" ") ? `"${value.replace(/"/g, "\\\"")}"` : value;
}
