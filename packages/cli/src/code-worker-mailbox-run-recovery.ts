import {
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord
} from "@omega/core";

export function codeWorkerMailboxRunRecoveryPreflightRequested(args: readonly string[]): boolean {
  return hasFlag(args, "--recovery-preflight") ||
    hasFlag(args, "--recover-before-run") ||
    hasFlag(args, "--recover-stale-workers") ||
    hasFlag(args, "--apply-recovery") ||
    hasFlag(args, "--apply-recovery-before-run");
}

export function codeWorkerMailboxRunRecoveryShouldApply(args: readonly string[]): boolean {
  return hasFlag(args, "--apply-recovery") || hasFlag(args, "--apply-recovery-before-run");
}

export function codeWorkerMailboxRunRecoverySessionLimit(args: readonly string[]): number {
  return Math.max(1, Math.floor(numberArg(args, "--recovery-session-limit") ?? 100));
}

export function codeWorkerMailboxRunRecoverySkippedPacket(input: {
  readonly serverUrl: string;
  readonly sessionId: string;
}): JsonObject {
  return cleanJsonObject({
    status: "skipped",
    reason: "no_interactive_worker_sessions",
    serverUrl: input.serverUrl,
    sessionId: input.sessionId,
    interactiveSessionRecordIds: []
  });
}

export function codeWorkerMailboxRunRecoveryPlanRequest(input: {
  readonly args: readonly string[];
  readonly sessionId: string;
  readonly sessionRecords: readonly OmegaDelegatedWorkArtifactRecord[];
}): JsonObject {
  return cleanJsonObject({
    interactiveSessions: input.sessionRecords.map((record) => record.artifact),
    ...(numberArg(input.args, "--recovery-stale-after-ms") !== undefined ? { staleAfterMs: numberArg(input.args, "--recovery-stale-after-ms")! } : {}),
    ...(valueAfter(input.args, "--recovery-at") !== undefined ? { at: valueAfter(input.args, "--recovery-at")! } : {}),
    ...(valueAfter(input.args, "--recovery-plan-id") !== undefined ? { planId: valueAfter(input.args, "--recovery-plan-id")! } : {}),
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-recovery-preflight",
      mailboxSessionId: input.sessionId
    })
  });
}

export function codeWorkerMailboxRunRecoveryPlanFromResponse(planResponse: JsonObject): JsonObject {
  const recoveryPlan = planResponse.recoveryPlan;
  if (!isJsonObject(recoveryPlan)) {
    throw new Error("Expected object response field: recoveryPlan");
  }
  return recoveryPlan;
}

export function codeWorkerMailboxRunRecoveryPlannedPacket(input: {
  readonly serverUrl: string;
  readonly sessionId: string;
  readonly planResponse: JsonObject;
  readonly sessionRecords: readonly OmegaDelegatedWorkArtifactRecord[];
  readonly recoveryPlan: JsonObject;
}): JsonObject {
  return cleanJsonObject({
    status: "planned",
    serverUrl: input.serverUrl,
    sessionId: input.sessionId,
    source: typeof input.planResponse.source === "string" ? input.planResponse.source : undefined,
    interactiveSessionRecordIds: input.sessionRecords.map((record) => record.id),
    recoveryPlan: input.recoveryPlan
  });
}

export function codeWorkerMailboxRunRecoveryApplyRequest(input: {
  readonly args: readonly string[];
  readonly sessionId: string;
  readonly recoveryPlan: JsonObject;
}): JsonObject {
  return cleanJsonObject({
    plan: input.recoveryPlan,
    ...(valueAfter(input.args, "--recovery-now") !== undefined ? { now: valueAfter(input.args, "--recovery-now")! } : {}),
    ...(hasFlag(input.args, "--save-recovery-record") || valueAfter(input.args, "--recovery-record-id") !== undefined ? { saveRecord: true } : {}),
    ...(valueAfter(input.args, "--recovery-record-id") !== undefined ? { recordId: valueAfter(input.args, "--recovery-record-id")! } : {}),
    recordSource: valueAfter(input.args, "--recovery-record-source") ?? "omega-cli:code-worker-recovery-preflight",
    recordTags: uniqueText(["code-worker", "recovery-preflight", input.sessionId, ...valuesAfter(input.args, "--recovery-record-tag")])
  });
}

export function codeWorkerMailboxRunRecoveryAppliedPacket(input: {
  readonly serverUrl: string;
  readonly sessionId: string;
  readonly planResponse: JsonObject;
  readonly sessionRecords: readonly OmegaDelegatedWorkArtifactRecord[];
  readonly recoveryPlan: JsonObject;
  readonly applyResponse: JsonObject;
}): JsonObject {
  return cleanJsonObject({
    status: "applied",
    serverUrl: input.serverUrl,
    sessionId: input.sessionId,
    source: typeof input.planResponse.source === "string" ? input.planResponse.source : undefined,
    interactiveSessionRecordIds: input.sessionRecords.map((record) => record.id),
    recoveryPlan: input.recoveryPlan,
    ...input.applyResponse
  });
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && value.length > 0 && !value.startsWith("--") ? value : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const output: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1] !== undefined && args[i + 1]!.length > 0 && !args[i + 1]!.startsWith("--")) {
      output.push(args[i + 1]!);
    }
  }
  return output;
}

function numberArg(args: readonly string[], flag: string): number | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected numeric value for ${flag} (the value given is not shown).`);
  }
  return parsed;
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
