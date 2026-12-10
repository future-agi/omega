import {
  agentMailboxDeliveryToJson,
  agentMailboxSessionToJson,
  summarizeOmegaInteractiveWorkerSessionEval,
  type AgentMailboxSnapshot,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";

export interface CodeWorkerCaseFileRecordRef {
  readonly id: string;
  readonly ref: string;
  readonly kind: string;
  readonly status: string;
  readonly summary?: JsonObject;
}

export function delegatedWorkArtifactRecordRef(record: Pick<OmegaDelegatedWorkArtifactRecord, "id">): string {
  return `omega://delegated-work-artifact-records/${record.id}`;
}

export function codeWorkerCaseFileRefsFromRecords(records: readonly OmegaDelegatedWorkArtifactRecord[]): CodeWorkerCaseFileRecordRef[] {
  return records.map((record) => cleanJsonObject({
    id: record.id,
    ref: delegatedWorkArtifactRecordRef(record),
    kind: record.kind,
    status: record.status,
    summary: record.summary
  }) as unknown as CodeWorkerCaseFileRecordRef);
}

export function codeWorkerInteractiveSessionRecordSummary(record: OmegaDelegatedWorkArtifactRecord): JsonObject {
  const session = record.artifact as OmegaInteractiveWorkerSession;
  return cleanJsonObject({
    recordId: record.id,
    receiptId: session.receiptId,
    sessionId: session.sessionId,
    mailboxSessionId: session.mailboxSessionId,
    status: session.status,
    objective: session.objective,
    summary: session.summary,
    capturedAt: session.capturedAt,
    turns: session.turns.length,
    workerQuestions: session.metrics.workerQuestions,
    workerResults: session.metrics.workerResults,
    unresolvedWorkerAsks: session.metrics.unresolvedWorkerAsks,
    evidenceCoverageRate: session.metrics.evidenceCoverageRate
  });
}

export function codeWorkerInteractiveTurnBriefToJson(turn: OmegaInteractiveWorkerSession["turns"][number]): JsonObject {
  return cleanJsonObject({
    id: turn.id,
    deliveryId: turn.deliveryId,
    sequence: turn.sequence,
    at: turn.at,
    direction: turn.direction,
    kind: turn.kind,
    intent: turn.intent,
    status: turn.status,
    acknowledgementStatus: turn.acknowledgementStatus,
    requiresAck: turn.requiresAck,
    taskId: turn.taskId,
    contentSummary: preview(turn.contentSummary, 500),
    evidenceRefs: turn.evidenceRefs,
    artifactRefs: turn.artifactRefs
  });
}

export function codeWorkerLatestInteractiveSessionBrief(input: {
  readonly record: OmegaDelegatedWorkArtifactRecord;
  readonly session: OmegaInteractiveWorkerSession;
  readonly recentTurnsLimit: number;
}): JsonObject {
  return cleanJsonObject({
    recordId: input.record.id,
    recordRef: delegatedWorkArtifactRecordRef(input.record),
    artifactId: input.record.artifactId,
    ...codeWorkerInteractiveSessionRecordSummary(input.record),
    recentTurns: input.session.turns.slice(-input.recentTurnsLimit).map(codeWorkerInteractiveTurnBriefToJson)
  });
}

export function codeWorkerLatestInteractiveSessionRef(input: {
  readonly record: OmegaDelegatedWorkArtifactRecord;
  readonly session: OmegaInteractiveWorkerSession;
}): CodeWorkerCaseFileRecordRef {
  return cleanJsonObject({
    id: input.record.id,
    ref: delegatedWorkArtifactRecordRef(input.record),
    kind: input.record.kind,
    status: input.session.status,
    summary: cleanJsonObject({
      artifactId: input.record.artifactId,
      ...codeWorkerInteractiveSessionRecordSummary(input.record)
    })
  }) as unknown as CodeWorkerCaseFileRecordRef;
}

export function codeWorkerLatestEvalBrief(input: {
  readonly record: OmegaDelegatedWorkArtifactRecord;
  readonly evalArtifact: OmegaInteractiveWorkerSessionEval;
}): JsonObject {
  return cleanJsonObject({
    recordId: input.record.id,
    recordRef: delegatedWorkArtifactRecordRef(input.record),
    artifactId: input.record.artifactId,
    summary: summarizeOmegaInteractiveWorkerSessionEval(input.evalArtifact),
    findings: input.evalArtifact.findings.map((finding) => cleanJsonObject({
      id: finding.id,
      severity: finding.severity,
      metric: finding.metric,
      summary: finding.summary,
      evidenceRefs: finding.evidenceRefs
    }))
  });
}

export function codeWorkerLatestEvalRef(input: {
  readonly record: OmegaDelegatedWorkArtifactRecord;
  readonly evalArtifact: OmegaInteractiveWorkerSessionEval;
}): CodeWorkerCaseFileRecordRef {
  return cleanJsonObject({
    id: input.record.id,
    ref: delegatedWorkArtifactRecordRef(input.record),
    kind: input.record.kind,
    status: input.evalArtifact.status,
    summary: cleanJsonObject({
      artifactId: input.record.artifactId,
      ...summarizeOmegaInteractiveWorkerSessionEval(input.evalArtifact)
    })
  }) as unknown as CodeWorkerCaseFileRecordRef;
}

export function codeWorkerLatestReplSessionBrief(record: OmegaDelegatedWorkArtifactRecord): JsonObject {
  return cleanJsonObject({
    recordId: record.id,
    recordRef: delegatedWorkArtifactRecordRef(record),
    artifactId: record.artifactId,
    status: record.status,
    summary: record.summary,
    turnsProcessed: isJsonObject(record.artifact) ? record.artifact.turnsProcessed : undefined,
    failedTurns: isJsonObject(record.artifact) ? record.artifact.failedTurns : undefined,
    stoppedReason: isJsonObject(record.artifact) ? record.artifact.stoppedReason : undefined,
    out: isJsonObject(record.artifact) && typeof record.artifact.out === "string" ? record.artifact.out : undefined
  });
}

export function codeWorkerLatestReplSessionRef(record: OmegaDelegatedWorkArtifactRecord): CodeWorkerCaseFileRecordRef {
  return cleanJsonObject({
    id: record.id,
    ref: delegatedWorkArtifactRecordRef(record),
    kind: record.kind,
    status: record.status,
    summary: cleanJsonObject({
      artifactId: record.artifactId,
      ...record.summary
    })
  }) as unknown as CodeWorkerCaseFileRecordRef;
}

export function codeWorkerMailboxSnapshotBrief(
  mailbox: AgentMailboxSnapshot | undefined,
  recentDeliveriesLimit: number
): JsonObject {
  return mailbox !== undefined
    ? cleanJsonObject({
        found: true,
        session: agentMailboxSessionToJson(mailbox.session),
        summary: mailbox.summary,
        recentDeliveries: mailbox.deliveries.slice(-recentDeliveriesLimit).map(agentMailboxDeliveryToJson)
      })
    : { found: false };
}

export function codeWorkerContinuityEvidenceRefs(input: {
  readonly latestRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly latestSession?: OmegaInteractiveWorkerSession | undefined;
  readonly latestEvalRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly latestEval?: OmegaInteractiveWorkerSessionEval | undefined;
  readonly latestReplRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly mailbox?: AgentMailboxSnapshot | undefined;
  readonly recentDeliveriesLimit?: number | undefined;
  readonly extraRefs?: readonly string[] | undefined;
}): string[] {
  return uniqueText([
    ...(input.latestRecord !== undefined ? [delegatedWorkArtifactRecordRef(input.latestRecord)] : []),
    ...(input.latestSession?.evidenceRefs ?? []),
    ...(input.latestEvalRecord !== undefined ? [delegatedWorkArtifactRecordRef(input.latestEvalRecord)] : []),
    ...(input.latestEval?.evidenceRefs ?? []),
    ...(input.latestReplRecord !== undefined ? [delegatedWorkArtifactRecordRef(input.latestReplRecord)] : []),
    ...(input.mailbox !== undefined ? [`omega://agent-mailbox-sessions/${input.mailbox.session.id}`] : []),
    ...(input.recentDeliveriesLimit !== undefined
      ? input.mailbox?.deliveries.slice(-input.recentDeliveriesLimit).map((delivery) => `omega://agent-mailbox-deliveries/${delivery.id}`) ?? []
      : []),
    ...(input.extraRefs ?? [])
  ]);
}

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${cutForDisplay(value, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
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

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";
