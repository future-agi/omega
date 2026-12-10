import {
  agentReleaseDelegatedWorkArtifactRecordToEvidence,
  omegaDelegatedWorkArtifactRecordToJson,
  type AgentReleaseEvidence,
  type JsonObject,
  type JsonValue,
  type OmegaCodeWorkerPrototypeProof,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactRecordCreateInput
} from "@omega/core";
import { codeWorkerProofReleaseGateCommand } from "./code-worker-proof-replay-commands.js";

export interface CodeWorkerProofRequirementFlags {
  readonly requireNoUiPrototypeReady: boolean;
  readonly requireReplSession: boolean;
  readonly requirePatchIntegration: boolean;
  readonly requireBenchmarkReady: boolean;
  readonly requireBenchmarkLeaderboardReady: boolean;
  readonly requireRealtimeSpeech: boolean;
  readonly requireSpeechProviderConformanceReady: boolean;
  readonly requireAgentOrchestrationReady: boolean;
  readonly requireDispatchRunEvalReady: boolean;
  readonly requireWorkerSupervisorPoolEvalReady: boolean;
  readonly requireWorkerRecoveryExecutionReady: boolean;
}

export interface CodeWorkerProofPersistencePacket {
  readonly proofRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly proofReleaseEvidence?: AgentReleaseEvidence | undefined;
  readonly proofReleaseEvidencePacket?: JsonObject | undefined;
  readonly proofReleaseGate?: JsonObject | undefined;
}

export type CodeWorkerProofRecordSaver = (
  input: OmegaDelegatedWorkArtifactRecordCreateInput
) => Promise<OmegaDelegatedWorkArtifactRecord>;

export type CodeWorkerProofJsonWriter = (
  path: string,
  value: JsonObject
) => Promise<void>;

export async function saveCodeWorkerProofPersistencePacket(input: {
  readonly saveProofRecord: boolean;
  readonly saveRecord: CodeWorkerProofRecordSaver;
  readonly writeJsonFile: CodeWorkerProofJsonWriter;
  readonly proof: OmegaCodeWorkerPrototypeProof;
  readonly proofRecordId?: string | undefined;
  readonly proofSource?: string | undefined;
  readonly proofTags?: readonly string[] | undefined;
  readonly sessionId: string;
  readonly transport: "file" | "server";
  readonly serverUrl?: string | undefined;
  readonly requirements: CodeWorkerProofRequirementFlags;
  readonly storePath: string;
  readonly proofReleaseEvidenceOut?: string | undefined;
  readonly releaseEvidencePathForGate?: string | undefined;
  readonly releaseServerUrl?: string | undefined;
  readonly releaseServerApiKeyEnv?: string | undefined;
}): Promise<CodeWorkerProofPersistencePacket> {
  const proofRecord = input.saveProofRecord
    ? await input.saveRecord(codeWorkerProofRecordInput({
        proof: input.proof,
        proofRecordId: input.proofRecordId,
        proofSource: input.proofSource,
        proofTags: input.proofTags,
        sessionId: input.sessionId,
        transport: input.transport,
        serverUrl: input.serverUrl,
        requirements: input.requirements
      }))
    : undefined;
  const proofReleaseEvidence = proofRecord !== undefined
    ? codeWorkerProofReleaseEvidence(proofRecord)
    : undefined;
  const proofReleaseEvidencePacket = proofRecord !== undefined && proofReleaseEvidence !== undefined
    ? codeWorkerProofReleaseEvidencePacket({
        proofRecord,
        proofReleaseEvidence
      })
    : undefined;
  const proofReleaseGate = proofRecord !== undefined
    ? codeWorkerProofReleaseGatePacket({
        proofRecord,
        proofReleaseEvidence,
        storePath: input.storePath,
        serverUrl: input.serverUrl,
        releaseEvidencePath: input.releaseEvidencePathForGate,
        releaseServerUrl: input.releaseServerUrl,
        releaseServerApiKeyEnv: input.releaseServerApiKeyEnv
      })
    : undefined;

  if (input.proofReleaseEvidenceOut !== undefined && proofRecord !== undefined && proofReleaseEvidence !== undefined) {
    await input.writeJsonFile(input.proofReleaseEvidenceOut, codeWorkerProofReleaseEvidencePacket({
      proofRecord,
      proofReleaseEvidence,
      proofReleaseGate
    }));
  }

  return {
    proofRecord,
    proofReleaseEvidence,
    proofReleaseEvidencePacket,
    proofReleaseGate
  };
}

export function codeWorkerProofRecordInput(input: {
  readonly proof: OmegaCodeWorkerPrototypeProof;
  readonly proofRecordId?: string | undefined;
  readonly proofSource?: string | undefined;
  readonly proofTags?: readonly string[] | undefined;
  readonly sessionId: string;
  readonly transport: "file" | "server";
  readonly serverUrl?: string | undefined;
  readonly requirements: CodeWorkerProofRequirementFlags;
}): OmegaDelegatedWorkArtifactRecordCreateInput {
  return {
    ...(input.proofRecordId !== undefined ? { id: input.proofRecordId } : {}),
    artifact: input.proof,
    source: input.proofSource ?? "omega-cli:code-worker-proof",
    tags: uniqueText([
      "code-worker-proof",
      "code-worker",
      "prototype-proof",
      input.sessionId,
      ...(input.proofTags ?? [])
    ]),
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-proof",
      sessionId: input.sessionId,
      transport: input.transport,
      ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {}),
      ...input.requirements
    })
  };
}

export function codeWorkerProofReleaseEvidence(record: OmegaDelegatedWorkArtifactRecord): AgentReleaseEvidence {
  return agentReleaseDelegatedWorkArtifactRecordToEvidence(record);
}

export function codeWorkerProofReleaseEvidencePacket(input: {
  readonly proofRecord: OmegaDelegatedWorkArtifactRecord;
  readonly proofReleaseEvidence: AgentReleaseEvidence;
  readonly proofReleaseGate?: JsonObject | undefined;
}): JsonObject {
  return cleanJsonObject({
    releaseEvidence: input.proofReleaseEvidence,
    proofRecord: omegaDelegatedWorkArtifactRecordToJson(input.proofRecord),
    proofReleaseGate: input.proofReleaseGate
  });
}

export function codeWorkerProofReleaseGatePacket(input: {
  readonly proofRecord: OmegaDelegatedWorkArtifactRecord;
  readonly proofReleaseEvidence?: AgentReleaseEvidence | undefined;
  readonly storePath: string;
  readonly serverUrl?: string | undefined;
  readonly releaseEvidencePath?: string | undefined;
  readonly releaseServerUrl?: string | undefined;
  readonly releaseServerApiKeyEnv?: string | undefined;
}): JsonObject {
  return cleanJsonObject({
    recordId: input.proofRecord.id,
    evidenceId: input.proofReleaseEvidence?.id,
    passed: input.proofReleaseEvidence?.passed,
    command: codeWorkerProofReleaseGateCommand({
      recordId: input.proofRecord.id,
      storePath: input.storePath,
      ...(input.releaseEvidencePath !== undefined ? { releaseEvidencePath: input.releaseEvidencePath } : {}),
      ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {}),
      ...(input.releaseServerUrl !== undefined ? { releaseServerUrl: input.releaseServerUrl } : {}),
      ...(input.releaseServerApiKeyEnv !== undefined ? { releaseServerApiKeyEnv: input.releaseServerApiKeyEnv } : {})
    }),
    ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : { storePath: input.storePath })
  });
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

function uniqueText(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
  }
  return output;
}
