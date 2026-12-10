import {
  type JsonObject,
  type OmegaCodeAgentSessionStatus,
  type OmegaNoUiPrototypeReadiness
} from "@omega/core";
import { type CodeWorkerPatchIntegrationProof, codeWorkerPatchIntegrationProofToJson } from "./code-worker-patch-integration-proof.js";
import { maybeCaptureCodeWorkerProofLearningFeedback } from "./code-worker-proof-learning-feedback.js";
import { type CodeWorkerProofJsonWriter } from "./code-worker-proof-persistence.js";
import { codeWorkerProofSpeechProviderReplayArgs } from "./code-worker-proof-replay-commands.js";
import {
  codeWorkerPrototypeReadinessPacket,
  type CodeWorkerPrototypeReadinessRequirementFlags
} from "./code-worker-prototype-readiness-persistence.js";

export interface CodeWorkerProofTailPacket {
  readonly prototypeReadiness?: OmegaNoUiPrototypeReadiness | undefined;
  readonly prototypeReadinessJson?: JsonObject | undefined;
  readonly prototypeReadinessSummary?: JsonObject | undefined;
  readonly prototypeReleaseGate?: JsonObject | undefined;
  readonly learningFeedback?: JsonObject | undefined;
}

export async function codeWorkerProofTailPacket(input: {
  readonly args: readonly string[];
  readonly writeJsonFile: CodeWorkerProofJsonWriter;
  readonly generatedAt: string;
  readonly baseDir: string;
  readonly sessionId: string;
  readonly transport: "file" | "server";
  readonly proofJson: JsonObject;
  readonly proofStatus: "passed" | "blocked" | "attention_required";
  readonly readinessStatus: OmegaCodeAgentSessionStatus;
  readonly proofReleaseEvidencePacket?: JsonObject | undefined;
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
  readonly prototypeReadinessPath?: string | undefined;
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
  readonly patchIntegration: CodeWorkerPatchIntegrationProof;
  readonly requirements: CodeWorkerPrototypeReadinessRequirementFlags;
  readonly releaseServerUrl?: string | undefined;
  readonly releaseServerApiKeyEnv?: string | undefined;
  readonly blockers: readonly string[];
  readonly evidenceRefs: readonly string[];
}): Promise<CodeWorkerProofTailPacket> {
  const speechProviderReplayArgs = codeWorkerProofSpeechProviderReplayArgs(input.args);
  const prototypeReadinessPacket = codeWorkerPrototypeReadinessPacket({
    prototypeReadinessPath: input.prototypeReadinessPath,
    prototypeReadinessId: valueAfter(input.args, "--prototype-readiness-id"),
    generatedAt: input.generatedAt,
    baseDir: input.baseDir,
    sessionId: input.sessionId,
    transport: input.transport,
    codeWorkerProof: input.proofJson,
    proofPassed: input.proofStatus === "passed",
    proofReleaseEvidence: input.proofReleaseEvidencePacket,
    benchmarkDashboard: input.benchmarkDashboard,
    benchmarkTop5PriorityPlan: input.benchmarkTop5PriorityPlan,
    benchmarkTop5PriorityRunNextReceipt: input.benchmarkTop5PriorityRunNextReceipt,
    benchmarkScoreLadderRunChainReceipt: input.benchmarkScoreLadderRunChainReceipt,
    benchmarkScoreLadderCycleRunReceipt: input.benchmarkScoreLadderCycleRunReceipt,
    benchmarkScoreLoopRunNextReceipt: input.benchmarkScoreLoopRunNextReceipt,
    benchmarkScoreLoopRunChainReceipt: input.benchmarkScoreLoopRunChainReceipt,
    benchmarkScoreLoopRepairChainReceipt: input.benchmarkScoreLoopRepairChainReceipt,
    benchmarkScoreLoopRepairCycleRunReceipt: input.benchmarkScoreLoopRepairCycleRunReceipt,
    benchmarkScoreLoopRepairCycleCompareReceipt: input.benchmarkScoreLoopRepairCycleCompareReceipt,
    benchmarkScoreLoopCycleRunReceipt: input.benchmarkScoreLoopCycleRunReceipt,
    serveSpeechProvider: input.serveSpeechProvider,
    speechProviderConformance: input.speechProviderConformance,
    agentOrchestrationReceipt: input.agentOrchestrationReceipt,
    dispatchRunEval: input.dispatchRunEval,
    workerSupervisorPoolEval: input.workerSupervisorPoolEval,
    workerRecoveryExecution: input.workerRecoveryExecution,
    codeWorkerProofPath: input.codeWorkerProofPath,
    proofReleaseEvidencePath: input.proofReleaseEvidencePath,
    benchmarkDashboardPath: input.benchmarkDashboardPath,
    benchmarkEnvFilePath: input.benchmarkEnvFilePath,
    benchmarkOmegaCliPath: input.benchmarkOmegaCliPath,
    benchmarkTop5PriorityPlanPath: input.benchmarkTop5PriorityPlanPath,
    benchmarkTop5PriorityRunNextReceiptPath: input.benchmarkTop5PriorityRunNextReceiptPath,
    benchmarkScoreLadderRunChainReceiptPath: input.benchmarkScoreLadderRunChainReceiptPath,
    benchmarkScoreLadderCycleRunReceiptPath: input.benchmarkScoreLadderCycleRunReceiptPath,
    benchmarkScoreLoopRunNextReceiptPath: input.benchmarkScoreLoopRunNextReceiptPath,
    benchmarkScoreLoopRunChainReceiptPath: input.benchmarkScoreLoopRunChainReceiptPath,
    benchmarkScoreLoopRepairChainReceiptPath: input.benchmarkScoreLoopRepairChainReceiptPath,
    benchmarkScoreLoopRepairCycleRunReceiptPath: input.benchmarkScoreLoopRepairCycleRunReceiptPath,
    benchmarkScoreLoopRepairCycleCompareReceiptPath: input.benchmarkScoreLoopRepairCycleCompareReceiptPath,
    benchmarkScoreLoopCycleRunReceiptPath: input.benchmarkScoreLoopCycleRunReceiptPath,
    ...(speechProviderReplayArgs.length > 0 ? { speechProviderArgs: speechProviderReplayArgs } : {}),
    speechProviderConformancePath: input.speechProviderConformancePath,
    agentOrchestrationReceiptPath: input.agentOrchestrationReceiptPath,
    dispatchRunEvalPath: input.dispatchRunEvalPath,
    workerSupervisorPoolEvalPath: input.workerSupervisorPoolEvalPath,
    workerRecoveryExecutionPath: input.workerRecoveryExecutionPath,
    storePath: input.storePath,
    mailboxStorePath: input.mailboxStorePath,
    proofServerUrl: input.proofServerUrl,
    proofServerApiKeyEnv: input.proofServerApiKeyEnv,
    proofRecordId: input.proofRecordId,
    proofSource: valueAfter(input.args, "--proof-source"),
    proofTags: valuesAfter(input.args, "--proof-tag"),
    patchIntegration: codeWorkerPatchIntegrationProofToJson(input.patchIntegration),
    requirements: input.requirements,
    releaseServerUrl: input.releaseServerUrl,
    releaseServerApiKeyEnv: input.releaseServerApiKeyEnv
  });
  const prototypeReadiness = prototypeReadinessPacket.readiness;
  const prototypeReadinessJson = prototypeReadinessPacket.readinessJson;
  const prototypeReadinessSummary = prototypeReadinessPacket.readinessSummary;
  const prototypeReleaseGate = prototypeReadinessPacket.releaseGate;
  if (input.prototypeReadinessPath !== undefined && prototypeReadinessJson !== undefined) {
    await input.writeJsonFile(input.prototypeReadinessPath, prototypeReadinessJson);
  }
  const learningFeedback = await maybeCaptureCodeWorkerProofLearningFeedback({
    args: input.args,
    baseDir: input.baseDir,
    sessionId: input.sessionId,
    generatedAt: input.generatedAt,
    proofStatus: input.proofStatus,
    readinessStatus: input.readinessStatus,
    proofJson: input.proofJson,
    prototypeReadinessJson,
    blockers: input.blockers,
    evidenceRefs: input.evidenceRefs
  });

  return {
    ...(prototypeReadiness !== undefined ? { prototypeReadiness } : {}),
    ...(prototypeReadinessJson !== undefined ? { prototypeReadinessJson } : {}),
    ...(prototypeReadinessSummary !== undefined ? { prototypeReadinessSummary } : {}),
    ...(prototypeReleaseGate !== undefined ? { prototypeReleaseGate } : {}),
    ...(learningFeedback !== undefined ? { learningFeedback } : {})
  };
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const output: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--")) {
      output.push(args[i + 1]!);
    }
  }
  return output;
}
