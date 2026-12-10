import path from "node:path";
import {
  agentMailboxDeliveryToJson,
  type AgentMailboxDelivery,
  type AgentReference,
  type CreateAgentMailboxAcknowledgementInput,
  type JsonObject,
  type JsonValue
} from "@omega/core";

export interface CodeWorkerMailboxRunIterationRecord {
  readonly claimedDelivery: AgentMailboxDelivery;
  readonly acknowledgedDelivery: AgentMailboxDelivery;
  readonly run: JsonObject;
  readonly exitCode: number;
}

export function codeWorkerMailboxRunHandledAcknowledgementInput(input: {
  readonly args: readonly string[];
  readonly worker: AgentReference;
  readonly run: JsonObject;
  readonly exitCode: number;
  readonly now: string;
}): CreateAgentMailboxAcknowledgementInput {
  return {
    by: input.worker,
    status: input.exitCode === 0 ? "handled" : "failed",
    at: input.now,
    summary: valueAfter(input.args, "--ack-summary") ?? `Handled by native code-worker run ${stringFieldFromJson(input.run, "runId") ?? "unknown"}.`,
    evidenceRefs: codeWorkerMailboxRunEvidenceRefs(input.run),
    artifactRefs: codeWorkerMailboxRunArtifactRefs(input.run),
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-mailbox-run",
      runId: stringFieldFromJson(input.run, "runId"),
      traceId: stringFieldFromJson(input.run, "traceId"),
      delegatedWorkRecordId: isJsonObject(input.run.delegatedWorkRecord)
        ? stringFieldFromJson(input.run.delegatedWorkRecord, "id")
        : undefined
    })
  };
}

export function codeWorkerMailboxRunChildFailurePacket(input: {
  readonly claimedDeliveryId: string;
  readonly error: unknown;
}): JsonObject {
  return cleanJsonObject({
    protocol: "omega-code-worker-mailbox-run-child/v0",
    action: "code-worker.mailbox-run.child",
    status: "failed",
    claimedDeliveryId: input.claimedDeliveryId,
    error: errorToMessage(input.error)
  });
}

export function codeWorkerMailboxRunFailureAcknowledgementInput(input: {
  readonly args: readonly string[];
  readonly worker: AgentReference;
  readonly claimedDeliveryId: string;
  readonly now: string;
  readonly error: unknown;
}): CreateAgentMailboxAcknowledgementInput {
  return {
    by: input.worker,
    status: "failed",
    at: input.now,
    summary: valueAfter(input.args, "--ack-summary") ?? `Native code-worker run failed: ${errorToMessage(input.error)}`,
    evidenceRefs: [`omega://agent-mailbox-deliveries/${input.claimedDeliveryId}`],
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-mailbox-run",
      error: errorToMessage(input.error)
    })
  };
}

export function codeWorkerMailboxRunIterationToJson(run: CodeWorkerMailboxRunIterationRecord): JsonObject {
  return cleanJsonObject({
    claimedDelivery: agentMailboxDeliveryToJson(run.claimedDelivery),
    acknowledgedDelivery: agentMailboxDeliveryToJson(run.acknowledgedDelivery),
    run: run.run,
    exitCode: run.exitCode
  });
}

export function codeWorkerMailboxRunEvidenceRefs(run: JsonObject): string[] {
  return uniqueText([
    stringFieldFromJson(run, "traceId") !== undefined ? `omega://traces/${stringFieldFromJson(run, "traceId")}` : undefined,
    stringFieldFromJson(run, "runId") !== undefined ? `omega://code-worker-runs/${stringFieldFromJson(run, "runId")}` : undefined,
    delegatedWorkArtifactRecordRef(run.delegatedWorkRecord),
    delegatedWorkArtifactRecordRef(run.patchCaptureRecord),
    ...(isJsonObject(run.mailbox) && Array.isArray(run.mailbox.deliveryRefs)
      ? run.mailbox.deliveryRefs.filter((ref): ref is string => typeof ref === "string")
      : []),
    typeof run.out === "string" ? `file:${path.resolve(run.out)}` : undefined,
    typeof run.traceOut === "string" ? `file:${path.resolve(run.traceOut)}` : undefined,
    typeof run.patchOut === "string" ? `file:${path.resolve(run.patchOut)}` : undefined
  ].filter((value): value is string => value !== undefined));
}

export function codeWorkerMailboxRunArtifactRefs(run: JsonObject): string[] {
  return uniqueText([
    stringFieldFromJson(run, "runId") !== undefined ? `omega://code-worker-runs/${stringFieldFromJson(run, "runId")}` : undefined,
    delegatedWorkArtifactRecordRef(run.delegatedWorkRecord),
    delegatedWorkArtifactRecordRef(run.patchCaptureRecord),
    typeof run.out === "string" ? `file:${path.resolve(run.out)}` : undefined,
    typeof run.patchOut === "string" ? `file:${path.resolve(run.patchOut)}` : undefined
  ].filter((value): value is string => value !== undefined));
}

function delegatedWorkArtifactRecordRef(value: unknown): string | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const id = stringFieldFromJson(value, "id");
  return id !== undefined ? `omega://delegated-work-artifact-records/${id}` : undefined;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && value.length > 0 && !value.startsWith("--") ? value : undefined;
}

function stringFieldFromJson(value: JsonObject, key: string): string | undefined {
  const field = value[key];
  return typeof field === "string" && field.trim() !== "" ? field : undefined;
}

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
