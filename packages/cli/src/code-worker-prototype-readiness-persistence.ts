import path from "node:path";
import {
  createOmegaNoUiPrototypeReadinessFromArtifacts,
  omegaNoUiPrototypeReadinessToJson,
  summarizeOmegaNoUiPrototypeReadiness,
  type JsonObject,
  type JsonValue,
  type OmegaNoUiPrototypeReadiness
} from "@omega/core";
import { codeWorkerPrototypeReleaseGateCommand } from "./code-worker-proof-replay-commands.js";
import { codeWorkerProofPrototypeReadinessNextCommands } from "./code-worker-prototype-readiness-next-commands.js";
import type { CodeWorkerProofRequirementFlags } from "./code-worker-proof-persistence.js";

export interface CodeWorkerPrototypeReadinessRequirementFlags extends CodeWorkerProofRequirementFlags {
  readonly requirePatchLifecycle: boolean;
}

export interface CodeWorkerPrototypeReadinessPacket {
  readonly readiness?: OmegaNoUiPrototypeReadiness | undefined;
  readonly readinessJson?: JsonObject | undefined;
  readonly readinessSummary?: JsonObject | undefined;
  readonly releaseGate?: JsonObject | undefined;
}

export function codeWorkerPrototypeReadinessPacket(input: {
  readonly prototypeReadinessPath?: string | undefined;
  readonly prototypeReadinessId?: string | undefined;
  readonly generatedAt: string;
  readonly baseDir: string;
  readonly sessionId: string;
  readonly transport: "file" | "server";
  readonly codeWorkerProof: JsonObject;
  readonly proofPassed: boolean;
  readonly proofReleaseEvidence?: JsonObject | undefined;
  readonly benchmarkDashboard?: JsonObject | undefined;
  readonly benchmarkTop5PriorityPlan?: JsonObject | undefined;
  readonly benchmarkTop5PriorityRunNextReceipt?: JsonObject | undefined;
  readonly benchmarkScoreLadderRunChainReceipt?: JsonObject | undefined;
  readonly benchmarkScoreLadderCycleRunReceipt?: JsonObject | undefined;
  readonly benchmarkScoreLoopRunNextReceipt?: JsonObject | undefined;
  readonly benchmarkScoreLoopRunChainReceipt?: JsonObject | undefined;
  readonly benchmarkScoreLoopRepairChainReceipt?: JsonObject | undefined;
  readonly benchmarkScoreLoopRepairCycleRunReceipt?: JsonObject | undefined;
  readonly benchmarkScoreLoopRepairCycleCompareReceipt?: JsonObject | undefined;
  readonly benchmarkScoreLoopCycleRunReceipt?: JsonObject | undefined;
  readonly serveSpeechProvider?: JsonObject | undefined;
  readonly speechProviderConformance?: JsonObject | undefined;
  readonly agentOrchestrationReceipt?: JsonObject | undefined;
  readonly dispatchRunEval?: JsonObject | undefined;
  readonly workerSupervisorPoolEval?: JsonObject | undefined;
  readonly workerRecoveryExecution?: JsonObject | undefined;
  readonly codeWorkerProofPath?: string | undefined;
  readonly proofReleaseEvidencePath?: string | undefined;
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
  readonly speechProviderArgs?: string | undefined;
  readonly speechProviderConformancePath?: string | undefined;
  readonly agentOrchestrationReceiptPath?: string | undefined;
  readonly dispatchRunEvalPath?: string | undefined;
  readonly workerSupervisorPoolEvalPath?: string | undefined;
  readonly workerRecoveryExecutionPath?: string | undefined;
  readonly storePath: string;
  readonly mailboxStorePath: string;
  readonly proofServerUrl?: string | undefined;
  readonly proofServerApiKeyEnv?: string | undefined;
  readonly proofRecordId?: string | undefined;
  readonly proofSource?: string | undefined;
  readonly proofTags?: readonly string[] | undefined;
  readonly patchIntegration: JsonObject;
  readonly requirements: CodeWorkerPrototypeReadinessRequirementFlags;
  readonly releaseServerUrl?: string | undefined;
  readonly releaseServerApiKeyEnv?: string | undefined;
}): CodeWorkerPrototypeReadinessPacket {
  if (input.prototypeReadinessPath === undefined) {
    return {};
  }
  const next = codeWorkerProofPrototypeReadinessNextCommands({
    baseDir: input.baseDir,
    codeWorkerProofPath: input.codeWorkerProofPath ?? path.join(input.baseDir, ".omega", "code-worker-proof.json"),
    proofReleaseEvidencePath: input.proofReleaseEvidencePath ?? path.join(input.baseDir, ".omega", "code-worker-proof-release-evidence.json"),
    prototypeReadinessPath: input.prototypeReadinessPath,
    storePath: input.storePath,
    mailboxStorePath: input.mailboxStorePath,
    sessionId: input.sessionId,
    ...(input.proofServerUrl !== undefined ? { proofServerUrl: input.proofServerUrl } : {}),
    ...(input.proofServerUrl !== undefined && input.proofServerApiKeyEnv !== undefined ? { proofServerApiKeyEnv: input.proofServerApiKeyEnv } : {}),
    ...(input.proofRecordId !== undefined ? { proofRecordId: input.proofRecordId } : {}),
    proofPassed: input.proofPassed,
    ...(input.proofSource !== undefined ? { proofSource: input.proofSource } : {}),
    proofTags: input.proofTags ?? [],
    ...(input.benchmarkDashboardPath !== undefined ? { benchmarkDashboardPath: input.benchmarkDashboardPath } : {}),
    ...(input.benchmarkEnvFilePath !== undefined ? { benchmarkEnvFilePath: input.benchmarkEnvFilePath } : {}),
    ...(input.benchmarkOmegaCliPath !== undefined ? { benchmarkOmegaCliPath: input.benchmarkOmegaCliPath } : {}),
    ...(input.benchmarkTop5PriorityPlanPath !== undefined ? { benchmarkTop5PriorityPlanPath: input.benchmarkTop5PriorityPlanPath } : {}),
    ...(input.benchmarkTop5PriorityRunNextReceiptPath !== undefined ? { benchmarkTop5PriorityRunNextReceiptPath: input.benchmarkTop5PriorityRunNextReceiptPath } : {}),
    ...(input.benchmarkScoreLadderRunChainReceiptPath !== undefined ? { benchmarkScoreLadderRunChainReceiptPath: input.benchmarkScoreLadderRunChainReceiptPath } : {}),
    ...(input.benchmarkScoreLadderCycleRunReceiptPath !== undefined ? { benchmarkScoreLadderCycleRunReceiptPath: input.benchmarkScoreLadderCycleRunReceiptPath } : {}),
    ...(input.benchmarkScoreLoopRunNextReceiptPath !== undefined ? { benchmarkScoreLoopRunNextReceiptPath: input.benchmarkScoreLoopRunNextReceiptPath } : {}),
    ...(input.benchmarkScoreLoopRunChainReceiptPath !== undefined ? { benchmarkScoreLoopRunChainReceiptPath: input.benchmarkScoreLoopRunChainReceiptPath } : {}),
    ...(input.benchmarkScoreLoopRepairChainReceiptPath !== undefined ? { benchmarkScoreLoopRepairChainReceiptPath: input.benchmarkScoreLoopRepairChainReceiptPath } : {}),
    ...(input.benchmarkScoreLoopRepairCycleRunReceiptPath !== undefined ? { benchmarkScoreLoopRepairCycleRunReceiptPath: input.benchmarkScoreLoopRepairCycleRunReceiptPath } : {}),
    ...(input.benchmarkScoreLoopRepairCycleCompareReceiptPath !== undefined ? { benchmarkScoreLoopRepairCycleCompareReceiptPath: input.benchmarkScoreLoopRepairCycleCompareReceiptPath } : {}),
    ...(input.benchmarkScoreLoopCycleRunReceiptPath !== undefined ? { benchmarkScoreLoopCycleRunReceiptPath: input.benchmarkScoreLoopCycleRunReceiptPath } : {}),
    ...(input.speechProviderArgs !== undefined && input.speechProviderArgs.length > 0 ? { speechProviderArgs: input.speechProviderArgs } : {}),
    ...(input.speechProviderConformancePath !== undefined ? { speechProviderConformancePath: input.speechProviderConformancePath } : {}),
    ...(input.agentOrchestrationReceiptPath !== undefined ? { agentOrchestrationReceiptPath: input.agentOrchestrationReceiptPath } : {}),
    ...(input.dispatchRunEvalPath !== undefined ? { dispatchRunEvalPath: input.dispatchRunEvalPath } : {}),
    ...(input.workerSupervisorPoolEvalPath !== undefined ? { workerSupervisorPoolEvalPath: input.workerSupervisorPoolEvalPath } : {}),
    ...(input.workerRecoveryExecutionPath !== undefined ? { workerRecoveryExecutionPath: input.workerRecoveryExecutionPath } : {}),
    requireNoUiPrototypeReady: input.requirements.requireNoUiPrototypeReady,
    requireReplSession: input.requirements.requireReplSession,
    requirePatchIntegration: input.requirements.requirePatchIntegration,
    requirePatchLifecycle: input.requirements.requirePatchLifecycle,
    patchIntegration: input.patchIntegration,
    requireBenchmarkReady: input.requirements.requireBenchmarkReady,
    requireBenchmarkLeaderboardReady: input.requirements.requireBenchmarkLeaderboardReady,
    requireRealtimeSpeech: input.requirements.requireRealtimeSpeech,
    requireSpeechProviderConformanceReady: input.requirements.requireSpeechProviderConformanceReady,
    requireAgentOrchestrationReady: input.requirements.requireAgentOrchestrationReady,
    requireDispatchRunEvalReady: input.requirements.requireDispatchRunEvalReady,
    requireWorkerSupervisorPoolEvalReady: input.requirements.requireWorkerSupervisorPoolEvalReady,
    requireWorkerRecoveryExecutionReady: input.requirements.requireWorkerRecoveryExecutionReady,
    ...(input.releaseServerUrl !== undefined ? { releaseServerUrl: input.releaseServerUrl } : {}),
    ...(input.releaseServerApiKeyEnv !== undefined ? { releaseServerApiKeyEnv: input.releaseServerApiKeyEnv } : {})
  });
  const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
    ...(input.prototypeReadinessId !== undefined ? { readinessId: input.prototypeReadinessId } : {}),
    generatedAt: input.generatedAt,
    codeWorkerProof: input.codeWorkerProof,
    ...(input.proofReleaseEvidence !== undefined ? { proofReleaseEvidence: input.proofReleaseEvidence } : {}),
    ...(input.benchmarkDashboard !== undefined ? { benchmarkDashboard: input.benchmarkDashboard } : {}),
    ...(input.benchmarkTop5PriorityPlan !== undefined ? { benchmarkTop5PriorityPlan: input.benchmarkTop5PriorityPlan } : {}),
    ...(input.benchmarkTop5PriorityRunNextReceipt !== undefined ? { benchmarkTop5PriorityRunNextReceipt: input.benchmarkTop5PriorityRunNextReceipt } : {}),
    ...(input.benchmarkScoreLadderRunChainReceipt !== undefined ? { benchmarkScoreLadderRunChainReceipt: input.benchmarkScoreLadderRunChainReceipt } : {}),
    ...(input.benchmarkScoreLadderCycleRunReceipt !== undefined ? { benchmarkScoreLadderCycleRunReceipt: input.benchmarkScoreLadderCycleRunReceipt } : {}),
    ...(input.benchmarkScoreLoopRunNextReceipt !== undefined ? { benchmarkScoreLoopRunNextReceipt: input.benchmarkScoreLoopRunNextReceipt } : {}),
    ...(input.benchmarkScoreLoopRunChainReceipt !== undefined ? { benchmarkScoreLoopRunChainReceipt: input.benchmarkScoreLoopRunChainReceipt } : {}),
    ...(input.benchmarkScoreLoopRepairChainReceipt !== undefined ? { benchmarkScoreLoopRepairChainReceipt: input.benchmarkScoreLoopRepairChainReceipt } : {}),
    ...(input.benchmarkScoreLoopRepairCycleRunReceipt !== undefined ? { benchmarkScoreLoopRepairCycleRunReceipt: input.benchmarkScoreLoopRepairCycleRunReceipt } : {}),
    ...(input.benchmarkScoreLoopRepairCycleCompareReceipt !== undefined ? { benchmarkScoreLoopRepairCycleCompareReceipt: input.benchmarkScoreLoopRepairCycleCompareReceipt } : {}),
    ...(input.benchmarkScoreLoopCycleRunReceipt !== undefined ? { benchmarkScoreLoopCycleRunReceipt: input.benchmarkScoreLoopCycleRunReceipt } : {}),
    ...(input.serveSpeechProvider !== undefined ? { serveSpeechProvider: input.serveSpeechProvider } : {}),
    ...(input.speechProviderConformance !== undefined ? { serveSpeechProviderConformance: input.speechProviderConformance } : {}),
    ...(input.agentOrchestrationReceipt !== undefined ? { agentOrchestrationReceipt: input.agentOrchestrationReceipt } : {}),
    ...(input.dispatchRunEval !== undefined ? { dispatchRunEval: input.dispatchRunEval } : {}),
    ...(input.workerSupervisorPoolEval !== undefined ? { workerSupervisorPoolEval: input.workerSupervisorPoolEval } : {}),
    ...(input.workerRecoveryExecution !== undefined ? { workerRecoveryExecution: input.workerRecoveryExecution } : {}),
    ...(input.codeWorkerProofPath !== undefined ? { codeWorkerProofPath: input.codeWorkerProofPath } : {}),
    ...(input.proofReleaseEvidencePath !== undefined ? { proofReleaseEvidencePath: input.proofReleaseEvidencePath } : {}),
    ...(input.benchmarkDashboardPath !== undefined ? { benchmarkDashboardPath: input.benchmarkDashboardPath } : {}),
    ...(input.benchmarkTop5PriorityPlanPath !== undefined ? { benchmarkTop5PriorityPlanPath: input.benchmarkTop5PriorityPlanPath } : {}),
    ...(input.benchmarkTop5PriorityRunNextReceiptPath !== undefined ? { benchmarkTop5PriorityRunNextReceiptPath: input.benchmarkTop5PriorityRunNextReceiptPath } : {}),
    ...(input.benchmarkScoreLadderRunChainReceiptPath !== undefined ? { benchmarkScoreLadderRunChainReceiptPath: input.benchmarkScoreLadderRunChainReceiptPath } : {}),
    ...(input.benchmarkScoreLadderCycleRunReceiptPath !== undefined ? { benchmarkScoreLadderCycleRunReceiptPath: input.benchmarkScoreLadderCycleRunReceiptPath } : {}),
    ...(input.benchmarkScoreLoopRunNextReceiptPath !== undefined ? { benchmarkScoreLoopRunNextReceiptPath: input.benchmarkScoreLoopRunNextReceiptPath } : {}),
    ...(input.benchmarkScoreLoopRunChainReceiptPath !== undefined ? { benchmarkScoreLoopRunChainReceiptPath: input.benchmarkScoreLoopRunChainReceiptPath } : {}),
    ...(input.benchmarkScoreLoopRepairChainReceiptPath !== undefined ? { benchmarkScoreLoopRepairChainReceiptPath: input.benchmarkScoreLoopRepairChainReceiptPath } : {}),
    ...(input.benchmarkScoreLoopRepairCycleRunReceiptPath !== undefined ? { benchmarkScoreLoopRepairCycleRunReceiptPath: input.benchmarkScoreLoopRepairCycleRunReceiptPath } : {}),
    ...(input.benchmarkScoreLoopRepairCycleCompareReceiptPath !== undefined ? { benchmarkScoreLoopRepairCycleCompareReceiptPath: input.benchmarkScoreLoopRepairCycleCompareReceiptPath } : {}),
    ...(input.benchmarkScoreLoopCycleRunReceiptPath !== undefined ? { benchmarkScoreLoopCycleRunReceiptPath: input.benchmarkScoreLoopCycleRunReceiptPath } : {}),
    ...(input.speechProviderConformancePath !== undefined ? { serveSpeechProviderConformancePath: input.speechProviderConformancePath } : {}),
    ...(input.agentOrchestrationReceiptPath !== undefined ? { agentOrchestrationReceiptPath: input.agentOrchestrationReceiptPath } : {}),
    ...(input.dispatchRunEvalPath !== undefined ? { dispatchRunEvalPath: input.dispatchRunEvalPath } : {}),
    ...(input.workerSupervisorPoolEvalPath !== undefined ? { workerSupervisorPoolEvalPath: input.workerSupervisorPoolEvalPath } : {}),
    ...(input.workerRecoveryExecutionPath !== undefined ? { workerRecoveryExecutionPath: input.workerRecoveryExecutionPath } : {}),
    requireNoUiPrototypeReady: input.requirements.requireNoUiPrototypeReady,
    requireCodeWorkerPatchLifecycleReady: input.requirements.requirePatchLifecycle,
    requireCodeWorkerPatchIntegrationReady: input.requirements.requirePatchIntegration,
    requireCodeWorkerReplSessionReady: input.requirements.requireReplSession,
    requireBenchmarkReady: input.requirements.requireBenchmarkReady,
    requireBenchmarkLeaderboardReady: input.requirements.requireBenchmarkLeaderboardReady,
    requireRealtimeSpeech: input.requirements.requireRealtimeSpeech,
    requireSpeechProviderConformanceReady: input.requirements.requireSpeechProviderConformanceReady,
    requireAgentOrchestrationReady: input.requirements.requireAgentOrchestrationReady,
    requireDispatchRunEvalReady: input.requirements.requireDispatchRunEvalReady,
    requireWorkerSupervisorPoolEvalReady: input.requirements.requireWorkerSupervisorPoolEvalReady,
    requireWorkerRecoveryExecutionReady: input.requirements.requireWorkerRecoveryExecutionReady,
    next,
    metadata: cleanJsonObject({
      source: "omega-cli",
      command: "code-worker proof",
      baseDir: input.baseDir,
      sessionId: input.sessionId,
      transport: input.transport,
      ...input.requirements
    })
  });
  const readinessJson = omegaNoUiPrototypeReadinessToJson(readiness);
  return {
    readiness,
    readinessJson,
    readinessSummary: summarizeOmegaNoUiPrototypeReadiness(readiness),
    releaseGate: cleanJsonObject({
      readinessId: readiness.readinessId,
      passed: readiness.ready,
      command: codeWorkerPrototypeReleaseGateCommand({
        prototypeReadinessPath: input.prototypeReadinessPath,
        requireNoUiPrototypeReady: input.requirements.requireNoUiPrototypeReady,
        ...(input.releaseServerUrl !== undefined ? { releaseServerUrl: input.releaseServerUrl } : {}),
        ...(input.releaseServerApiKeyEnv !== undefined ? { releaseServerApiKeyEnv: input.releaseServerApiKeyEnv } : {})
      })
    })
  };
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
