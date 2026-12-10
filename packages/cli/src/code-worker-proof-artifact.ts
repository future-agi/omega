import path from "node:path";
import {
  createOmegaCodeWorkerPrototypeProof,
  omegaCodeWorkerPrototypeProofToJson,
  type AgentMailboxSnapshot,
  type JsonObject,
  type JsonValue,
  type OmegaCodeAgentSessionStatus,
  type OmegaCodeWorkerPrototypeProof,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";
import {
  codeWorkerContinuityEvidenceRefs,
  codeWorkerLatestEvalRef,
  codeWorkerLatestInteractiveSessionRef,
  codeWorkerLatestReplSessionRef
} from "./code-worker-case-file-read-model.js";
import { type CodeWorkerPatchIntegrationProof } from "./code-worker-patch-integration-proof.js";
import { codeWorkerBriefStatus } from "./code-worker-readiness.js";
import {
  codeWorkerPrototypeProofReadiness,
  type CodeWorkerPrototypeProofReadiness,
  type CodeWorkerPrototypeProofStatus
} from "./code-worker-prototype-proof-readiness.js";

export interface CodeWorkerProofArtifactRequirements {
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

export interface CodeWorkerProofArtifactPacketInput {
  readonly generatedAt: string;
  readonly baseDir: string;
  readonly storePath: string;
  readonly mailboxStorePath: string;
  readonly sessionId: string;
  readonly serverUrl?: string | undefined;
  readonly latestRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly latestSession?: OmegaInteractiveWorkerSession | undefined;
  readonly latestEvalRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly latestEval?: OmegaInteractiveWorkerSessionEval | undefined;
  readonly latestReplSessionRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly mailbox?: AgentMailboxSnapshot | undefined;
  readonly patchIntegration: CodeWorkerPatchIntegrationProof;
  readonly requirements: CodeWorkerProofArtifactRequirements;
  readonly proofOut?: string | undefined;
  readonly proofReleaseEvidenceOut?: string | undefined;
  readonly next: JsonObject;
}

export interface CodeWorkerProofArtifactPacket {
  readonly proof: OmegaCodeWorkerPrototypeProof;
  readonly proofJson: JsonObject;
  readonly readinessStatus: OmegaCodeAgentSessionStatus;
  readonly proofReadiness: CodeWorkerPrototypeProofReadiness;
  readonly proofStatus: CodeWorkerPrototypeProofStatus;
  readonly blockers: readonly string[];
  readonly evidenceRefs: readonly string[];
}

export function createCodeWorkerProofArtifactPacket(
  input: CodeWorkerProofArtifactPacketInput
): CodeWorkerProofArtifactPacket {
  const readinessStatus = codeWorkerBriefStatus({
    latestSession: input.latestSession,
    latestEval: input.latestEval,
    mailbox: input.mailbox
  });
  const proofReadiness = codeWorkerPrototypeProofReadiness({
    readinessStatus,
    latestEval: input.latestEval,
    mailbox: input.mailbox,
    latestSession: input.latestSession,
    requireReplSession: input.requirements.requireReplSession,
    latestReplSessionRecordId: input.latestReplSessionRecord?.id,
    requirePatchIntegration: input.requirements.requirePatchIntegration,
    requirePatchLifecycle: input.requirements.requirePatchLifecycle,
    patchIntegration: input.patchIntegration
  });
  const blockers = proofReadiness.blockers;
  const proofStatus = proofReadiness.proofStatus;
  const evidenceRefs = codeWorkerContinuityEvidenceRefs({
    latestRecord: input.latestRecord,
    latestSession: input.latestSession,
    latestEvalRecord: input.latestEvalRecord,
    latestEval: input.latestEval,
    latestReplRecord: input.latestReplSessionRecord,
    mailbox: input.mailbox,
    extraRefs: input.patchIntegration.evidenceRefs
  });
  const latestSessionRef = input.latestRecord !== undefined && input.latestSession !== undefined
    ? codeWorkerLatestInteractiveSessionRef({ record: input.latestRecord, session: input.latestSession })
    : undefined;
  const latestEvalRef = input.latestEvalRecord !== undefined && input.latestEval !== undefined
    ? codeWorkerLatestEvalRef({ record: input.latestEvalRecord, evalArtifact: input.latestEval })
    : undefined;
  const latestReplSessionRef = input.latestReplSessionRecord !== undefined
    ? codeWorkerLatestReplSessionRef(input.latestReplSessionRecord)
    : undefined;
  const proof = createOmegaCodeWorkerPrototypeProof({
    generatedAt: input.generatedAt,
    status: proofStatus,
    readinessStatus,
    baseDir: input.baseDir,
    storePath: input.serverUrl !== undefined ? `${input.serverUrl}/delegated-work-artifacts` : input.storePath,
    mailboxStorePath: input.serverUrl !== undefined ? `${input.serverUrl}/agent-mailboxes` : input.mailboxStorePath,
    sessionId: input.sessionId,
    gates: proofReadiness.gates,
    blockers,
    ...(latestSessionRef !== undefined ? { latestSession: latestSessionRef } : {}),
    ...(latestEvalRef !== undefined ? { latestEval: latestEvalRef } : {}),
    ...(latestReplSessionRef !== undefined ? { latestReplSession: latestReplSessionRef } : {}),
    mailbox: input.mailbox !== undefined
      ? cleanJsonObject({
          found: true,
          summary: input.mailbox.summary
        })
      : { found: false },
    evidenceRefs,
    artifactRefs: [
      ...(input.proofOut !== undefined ? [`file:${path.resolve(input.proofOut)}`] : []),
      ...(input.proofReleaseEvidenceOut !== undefined ? [`file:${path.resolve(input.proofReleaseEvidenceOut)}`] : [])
    ],
    next: input.next,
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-proof",
      noUiPrototype: true,
      transport: input.serverUrl !== undefined ? "server" : "file",
      ...input.requirements,
      ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {})
    })
  });
  return {
    proof,
    proofJson: omegaCodeWorkerPrototypeProofToJson(proof),
    readinessStatus,
    proofReadiness,
    proofStatus,
    blockers,
    evidenceRefs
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
