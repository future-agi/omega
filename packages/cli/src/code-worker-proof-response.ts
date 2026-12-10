import {
  omegaDelegatedWorkArtifactRecordToJson,
  type AgentMailboxSnapshot,
  type AgentReleaseEvidence,
  type JsonObject,
  type JsonValue,
  type OmegaCodeAgentSessionStatus,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval,
  type OmegaNoUiPrototypeReadiness
} from "@omega/core";

export interface CodeWorkerProofResponseInput {
  readonly proofStatus: "passed" | "blocked" | "attention_required";
  readonly readinessStatus: OmegaCodeAgentSessionStatus;
  readonly baseDir: string;
  readonly sessionId: string;
  readonly proofOut?: string | undefined;
  readonly proofReleaseEvidenceOut?: string | undefined;
  readonly prototypeReadinessOut?: string | undefined;
  readonly proofJson: JsonObject;
  readonly proofRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly proofReleaseEvidence?: AgentReleaseEvidence | undefined;
  readonly proofReleaseGate?: JsonObject | undefined;
  readonly prototypeReadiness?: OmegaNoUiPrototypeReadiness | undefined;
  readonly prototypeReadinessJson?: JsonObject | undefined;
  readonly prototypeReadinessSummary?: JsonObject | undefined;
  readonly prototypeReleaseGate?: JsonObject | undefined;
  readonly learningFeedback?: JsonObject | undefined;
  readonly latestRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly latestSession?: OmegaInteractiveWorkerSession | undefined;
  readonly latestEvalRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly latestEval?: OmegaInteractiveWorkerSessionEval | undefined;
  readonly mailbox?: AgentMailboxSnapshot | undefined;
  readonly blockers: readonly string[];
  readonly check: boolean;
}

export function codeWorkerProofJsonResponse(input: CodeWorkerProofResponseInput): JsonObject {
  return cleanJsonObject({
    ...(input.proofOut !== undefined ? { out: input.proofOut } : {}),
    ...(input.proofReleaseEvidenceOut !== undefined ? { proofReleaseEvidenceOut: input.proofReleaseEvidenceOut } : {}),
    ...(input.prototypeReadinessOut !== undefined ? { prototypeReadinessOut: input.prototypeReadinessOut } : {}),
    proof: input.proofJson,
    ...(input.proofRecord !== undefined ? { proofRecord: omegaDelegatedWorkArtifactRecordToJson(input.proofRecord) } : {}),
    ...(input.proofReleaseEvidence !== undefined ? { proofReleaseEvidence: input.proofReleaseEvidence } : {}),
    ...(input.proofReleaseGate !== undefined ? { proofReleaseGate: input.proofReleaseGate } : {}),
    ...(input.prototypeReadinessJson !== undefined ? { prototypeReadiness: input.prototypeReadinessJson } : {}),
    ...(input.prototypeReadinessSummary !== undefined ? { prototypeReadinessSummary: input.prototypeReadinessSummary } : {}),
    ...(input.prototypeReleaseGate !== undefined ? { prototypeReleaseGate: input.prototypeReleaseGate } : {}),
    ...(input.learningFeedback !== undefined ? { learningFeedback: input.learningFeedback } : {})
  });
}

export function codeWorkerProofTextResponse(input: CodeWorkerProofResponseInput): string {
  return [
    `Code-worker proof: ${input.proofStatus}`,
    `Readiness: ${input.readinessStatus}`,
    `Workspace: ${input.baseDir}`,
    `Session: ${input.sessionId}`,
    input.latestSession !== undefined && input.latestRecord !== undefined
      ? `Latest session: ${input.latestRecord.id} ${input.latestSession.status} turns=${input.latestSession.turns.length}`
      : "Latest session: none",
    input.latestEval !== undefined && input.latestEvalRecord !== undefined
      ? `Latest eval: ${input.latestEvalRecord.id} ${input.latestEval.status} score=${input.latestEval.score.toFixed(3)}`
      : "Latest eval: none",
    input.mailbox !== undefined
      ? `Mailbox: ${input.mailbox.summary.deliveryCount} deliveries, ${input.mailbox.summary.pendingCount} pending`
      : "Mailbox: none",
    input.blockers.length > 0 ? "Blockers:" : undefined,
    ...input.blockers.map((blocker) => `- ${blocker}`),
    input.proofOut !== undefined ? `Proof: ${input.proofOut}` : undefined,
    input.proofReleaseEvidenceOut !== undefined ? `Release evidence: ${input.proofReleaseEvidenceOut}` : undefined,
    input.prototypeReadinessOut !== undefined ? `Prototype readiness: ${input.prototypeReadinessOut}` : undefined,
    input.proofRecord !== undefined ? `Proof record: ${input.proofRecord.id}` : undefined,
    input.proofReleaseGate !== undefined ? `Release gate: ${String(input.proofReleaseGate.command)}` : undefined,
    input.prototypeReleaseGate !== undefined ? `Prototype release gate: ${String(input.prototypeReleaseGate.command)}` : undefined,
    input.learningFeedback !== undefined && typeof input.learningFeedback.learningOut === "string" ? `Learning feedback: ${input.learningFeedback.learningOut}` : undefined,
    input.learningFeedback !== undefined && typeof input.learningFeedback.artifactPlanOut === "string" ? `Learning artifact plan: ${input.learningFeedback.artifactPlanOut}` : undefined,
    `Next: omega code-worker continue --task "..." --sandbox-root ${shellQuote(input.baseDir)}`
  ].filter((line): line is string => line !== undefined).join("\n") + "\n";
}

export function codeWorkerProofExitCode(input: CodeWorkerProofResponseInput): number {
  return input.check && (input.proofStatus !== "passed" || (input.prototypeReadiness !== undefined && !input.prototypeReadiness.ready))
    ? 1
    : 0;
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

function shellQuote(value: string): string {
  return value.includes(" ") ? `"${value.replace(/"/g, "\\\"")}"` : value;
}
