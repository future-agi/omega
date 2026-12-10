import { createHash } from "node:crypto";
import type { DelegatedWorkRuntimeKind } from "./delegated-work.js";
import { nowIso } from "./id.js";
import {
  createShellSubagentProfile,
  inferRuntime,
  type SubagentMemoryScope,
  type SubagentProfile,
  type SubagentRuntimeKind
} from "./subagents.js";
import type { JsonObject, JsonValue, ToolName } from "./types.js";

export const OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL = "omega-delegated-worker-adapter-manifest/v0" as const;

export type DelegatedWorkerAdapterMode = "single_command" | "interactive_terminal" | "server_bridge" | "custom";
export type DelegatedWorkerAdapterTaskDelivery = "stdin" | "args" | "none";
export type DelegatedWorkerAdapterRole = "implementer" | "reviewer" | "integrator" | "researcher" | "consolidator" | "custom";
export type DelegatedWorkerAdapterCapability =
  | "code_edit"
  | "code_review"
  | "test_execution"
  | "research"
  | "planning"
  | "merge_reconciliation"
  | "rest_cycle"
  | "shell"
  | "browser"
  | "memory"
  | "custom";

export interface DelegatedWorkerAdapterEvidenceContract {
  readonly transcriptPolicy: "redacted_replay_ref" | "adapter_managed_ref" | "none";
  readonly releaseGate: "delegated_work_ready" | "delegated_work_evidence" | "manual";
  readonly reviewRequired: boolean;
  readonly mergeRequired: boolean;
  readonly restCycleRequired: boolean;
  readonly expectedEvidence: readonly string[];
}

export interface OmegaDelegatedWorkerAdapterManifest {
  readonly protocol: typeof OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL;
  readonly adapterId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly name: string;
  readonly runtimeKind: DelegatedWorkRuntimeKind;
  readonly mode: DelegatedWorkerAdapterMode;
  readonly command: string;
  readonly args: readonly string[];
  readonly taskDelivery: DelegatedWorkerAdapterTaskDelivery;
  readonly taskArgFlag?: string;
  readonly cwd?: string;
  readonly subagentRuntime: SubagentRuntimeKind;
  readonly timeoutMs?: number;
  readonly roles: readonly DelegatedWorkerAdapterRole[];
  readonly capabilityRefs: readonly DelegatedWorkerAdapterCapability[];
  readonly toolRefs: readonly ToolName[];
  readonly envVarRefs: readonly string[];
  readonly secretRefs: readonly string[];
  readonly supportsStreaming: boolean;
  readonly supportsResume: boolean;
  readonly supportsReview: boolean;
  readonly evidenceContract: DelegatedWorkerAdapterEvidenceContract;
  readonly memoryScope?: SubagentMemoryScope;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaDelegatedWorkerAdapterManifestInput {
  readonly adapterId?: string;
  readonly createdAt?: string;
  readonly name?: string;
  readonly runtimeKind?: DelegatedWorkRuntimeKind;
  readonly mode?: DelegatedWorkerAdapterMode;
  readonly command: string;
  readonly args?: readonly string[];
  readonly taskDelivery?: DelegatedWorkerAdapterTaskDelivery;
  readonly taskArgFlag?: string;
  readonly cwd?: string;
  readonly subagentRuntime?: SubagentRuntimeKind;
  readonly timeoutMs?: number;
  readonly roles?: readonly DelegatedWorkerAdapterRole[];
  readonly capabilityRefs?: readonly DelegatedWorkerAdapterCapability[];
  readonly toolRefs?: readonly ToolName[];
  readonly envVarRefs?: readonly string[];
  readonly secretRefs?: readonly string[];
  readonly supportsStreaming?: boolean;
  readonly supportsResume?: boolean;
  readonly supportsReview?: boolean;
  readonly evidenceContract?: Partial<DelegatedWorkerAdapterEvidenceContract>;
  readonly memoryScope?: SubagentMemoryScope;
  readonly metadata?: JsonObject;
}

export interface DelegatedWorkerAdapterSubagentProfileOptions {
  readonly profileId?: string;
  readonly profileName?: string;
  readonly task?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly taskDelivery?: DelegatedWorkerAdapterTaskDelivery;
}

export function createOmegaDelegatedWorkerAdapterManifest(
  input: CreateOmegaDelegatedWorkerAdapterManifestInput
): OmegaDelegatedWorkerAdapterManifest {
  const command = requiredText(input.command, "command");
  const createdAt = input.createdAt ?? nowIso();
  const runtimeKind = input.runtimeKind ?? "terminal_worker";
  const mode = input.mode ?? "single_command";
  const subagentRuntime = input.subagentRuntime ?? inferRuntime(command);
  const evidenceContract = normalizeEvidenceContract(input.evidenceContract);
  const base = cleanObject({
    protocol: OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL,
    createdAt,
    name: requiredText(input.name ?? `${runtimeKind.replace(/_/g, " ")} adapter`, "name"),
    runtimeKind,
    mode,
    command,
    args: [...(input.args ?? [])],
    taskDelivery: input.taskDelivery ?? "stdin",
    taskArgFlag: optionalText(input.taskArgFlag),
    cwd: optionalText(input.cwd),
    subagentRuntime,
    timeoutMs: positiveNumber(input.timeoutMs, "timeoutMs"),
    roles: normalizeRoles(input.roles ?? ["implementer"]),
    capabilityRefs: normalizeCapabilities(input.capabilityRefs ?? ["code_edit", "test_execution", "shell"]),
    toolRefs: uniqueStrings(input.toolRefs ?? []),
    envVarRefs: uniqueStrings(input.envVarRefs ?? []),
    secretRefs: uniqueStrings(input.secretRefs ?? []),
    supportsStreaming: input.supportsStreaming ?? false,
    supportsResume: input.supportsResume ?? false,
    supportsReview: input.supportsReview ?? false,
    evidenceContract,
    memoryScope: input.memoryScope,
    metadata: input.metadata
  });
  const baseFingerprint = stableFingerprint(base);
  const adapterId = optionalText(input.adapterId) ?? `worker-adapter-${baseFingerprint.slice(0, 16)}`;
  const shape = cleanObject({
    ...base,
    adapterId
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    fingerprint
  }) as unknown as OmegaDelegatedWorkerAdapterManifest;
}

export function createDelegatedWorkerAdapterSubagentProfile(
  manifest: OmegaDelegatedWorkerAdapterManifest,
  options: DelegatedWorkerAdapterSubagentProfileOptions = {}
): SubagentProfile {
  const taskDelivery = options.taskDelivery ?? manifest.taskDelivery;
  const cwd = options.cwd ?? manifest.cwd;
  return createShellSubagentProfile({
    id: options.profileId ?? `profile_${sanitizeId(manifest.adapterId)}`,
    name: options.profileName ?? manifest.name,
    runtime: manifest.subagentRuntime,
    command: manifest.command,
    args: [
      ...manifest.args,
      ...taskArgs(manifest, taskDelivery, options.task),
      ...(options.args ?? [])
    ],
    ...(cwd !== undefined ? { cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : manifest.timeoutMs !== undefined ? { timeoutMs: manifest.timeoutMs } : {}),
    ...(manifest.memoryScope !== undefined ? { memoryScope: manifest.memoryScope } : {}),
    description: `Delegated worker adapter ${manifest.adapterId}`,
    metadata: cleanObject({
      protocol: OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL,
      adapterId: manifest.adapterId,
      adapterFingerprint: manifest.fingerprint,
      runtimeKind: manifest.runtimeKind,
      mode: manifest.mode,
      taskDelivery,
      roles: [...manifest.roles],
      capabilityRefs: [...manifest.capabilityRefs],
      evidenceContract: delegatedWorkerAdapterEvidenceContractToJson(manifest.evidenceContract),
      ...(manifest.metadata !== undefined ? { adapterMetadata: manifest.metadata } : {})
    })
  });
}

export function delegatedWorkerAdapterEnvironment(
  manifest: OmegaDelegatedWorkerAdapterManifest,
  source: Record<string, string | undefined>
): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  for (const ref of manifest.envVarRefs) {
    const name = ref.startsWith("env:") ? ref.slice("env:".length) : ref;
    const value = source[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

export function delegatedWorkerAdapterManifestToJson(
  manifest: OmegaDelegatedWorkerAdapterManifest
): JsonObject {
  return cleanObject({
    ...manifest,
    evidenceContract: delegatedWorkerAdapterEvidenceContractToJson(manifest.evidenceContract)
  });
}

export function parseOmegaDelegatedWorkerAdapterManifest(value: unknown): OmegaDelegatedWorkerAdapterManifest {
  if (!isJsonObject(value)) {
    throw new Error("Delegated worker adapter manifest must be an object.");
  }
  if (value.protocol !== undefined && value.protocol !== OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL) {
    throw new Error("Unsupported delegated worker adapter manifest protocol.");
  }
  const adapterId = stringValue(value.adapterId ?? value.id);
  const createdAt = stringValue(value.createdAt);
  const name = stringValue(value.name);
  const runtimeKind = runtimeKindFromValue(stringValue(value.runtimeKind), "runtimeKind");
  const mode = modeFromValue(stringValue(value.mode), "mode");
  const args = stringArrayValue(value.args, "args");
  const taskDelivery = taskDeliveryFromValue(stringValue(value.taskDelivery), "taskDelivery");
  const taskArgFlag = stringValue(value.taskArgFlag);
  const cwd = stringValue(value.cwd);
  const subagentRuntime = subagentRuntimeFromValue(stringValue(value.subagentRuntime ?? value.runtime), "subagentRuntime");
  const timeoutMs = positiveNumber(numberValue(value.timeoutMs), "timeoutMs");
  const roles = rolesFromValue(value.roles);
  const capabilityRefs = capabilitiesFromValue(value.capabilityRefs ?? value.capabilities);
  const toolRefs = stringArrayValue(value.toolRefs ?? value.tools, "toolRefs");
  const envVarRefs = stringArrayValue(value.envVarRefs ?? value.env, "envVarRefs");
  const secretRefs = stringArrayValue(value.secretRefs ?? value.secrets, "secretRefs");
  const supportsStreaming = booleanValue(value.supportsStreaming);
  const supportsResume = booleanValue(value.supportsResume);
  const supportsReview = booleanValue(value.supportsReview);
  const evidenceContract = evidenceContractFromValue(value.evidenceContract);
  const memoryScope = isJsonObject(value.memoryScope) ? value.memoryScope as unknown as SubagentMemoryScope : undefined;
  const metadata = isJsonObject(value.metadata) ? value.metadata : undefined;
  return createOmegaDelegatedWorkerAdapterManifest({
    ...(adapterId !== undefined ? { adapterId } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(runtimeKind !== undefined ? { runtimeKind } : {}),
    ...(mode !== undefined ? { mode } : {}),
    command: requiredText(value.command, "command"),
    ...(args !== undefined ? { args } : {}),
    ...(taskDelivery !== undefined ? { taskDelivery } : {}),
    ...(taskArgFlag !== undefined ? { taskArgFlag } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(subagentRuntime !== undefined ? { subagentRuntime } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(roles !== undefined ? { roles } : {}),
    ...(capabilityRefs !== undefined ? { capabilityRefs } : {}),
    ...(toolRefs !== undefined ? { toolRefs } : {}),
    ...(envVarRefs !== undefined ? { envVarRefs } : {}),
    ...(secretRefs !== undefined ? { secretRefs } : {}),
    ...(supportsStreaming !== undefined ? { supportsStreaming } : {}),
    ...(supportsResume !== undefined ? { supportsResume } : {}),
    ...(supportsReview !== undefined ? { supportsReview } : {}),
    ...(evidenceContract !== undefined ? { evidenceContract } : {}),
    ...(memoryScope !== undefined ? { memoryScope } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  });
}

export function isOmegaDelegatedWorkerAdapterManifest(value: unknown): value is OmegaDelegatedWorkerAdapterManifest {
  return isJsonObject(value)
    && value.protocol === OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL
    && typeof value.adapterId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.name === "string"
    && typeof value.runtimeKind === "string"
    && typeof value.command === "string"
    && Array.isArray(value.args)
    && Array.isArray(value.roles)
    && Array.isArray(value.capabilityRefs)
    && isJsonObject(value.evidenceContract);
}

function normalizeEvidenceContract(
  input: Partial<DelegatedWorkerAdapterEvidenceContract> | undefined
): DelegatedWorkerAdapterEvidenceContract {
  return {
    transcriptPolicy: input?.transcriptPolicy ?? "redacted_replay_ref",
    releaseGate: input?.releaseGate ?? "delegated_work_ready",
    reviewRequired: input?.reviewRequired ?? true,
    mergeRequired: input?.mergeRequired ?? true,
    restCycleRequired: input?.restCycleRequired ?? true,
    expectedEvidence: uniqueStrings(input?.expectedEvidence ?? [
      "omega-delegated-work-session/v0",
      "omega-code-review-receipt/v0",
      "omega-merge-reconciliation-receipt/v0",
      "omega-rest-cycle-consolidation/v0"
    ])
  };
}

function delegatedWorkerAdapterEvidenceContractToJson(contract: DelegatedWorkerAdapterEvidenceContract): JsonObject {
  return {
    transcriptPolicy: contract.transcriptPolicy,
    releaseGate: contract.releaseGate,
    reviewRequired: contract.reviewRequired,
    mergeRequired: contract.mergeRequired,
    restCycleRequired: contract.restCycleRequired,
    expectedEvidence: [...contract.expectedEvidence]
  };
}

function evidenceContractFromValue(value: unknown): Partial<DelegatedWorkerAdapterEvidenceContract> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isJsonObject(value)) {
    throw new Error("evidenceContract must be an object.");
  }
  return cleanObject({
    transcriptPolicy: transcriptPolicyFromValue(stringValue(value.transcriptPolicy), "evidenceContract.transcriptPolicy"),
    releaseGate: releaseGateFromValue(stringValue(value.releaseGate), "evidenceContract.releaseGate"),
    reviewRequired: booleanValue(value.reviewRequired),
    mergeRequired: booleanValue(value.mergeRequired),
    restCycleRequired: booleanValue(value.restCycleRequired),
    expectedEvidence: stringArrayValue(value.expectedEvidence, "evidenceContract.expectedEvidence")
  }) as Partial<DelegatedWorkerAdapterEvidenceContract>;
}

function taskArgs(
  manifest: OmegaDelegatedWorkerAdapterManifest,
  taskDelivery: DelegatedWorkerAdapterTaskDelivery,
  task: string | undefined
): string[] {
  if (task === undefined || taskDelivery !== "args") {
    return [];
  }
  return manifest.taskArgFlag !== undefined ? [manifest.taskArgFlag, task] : [task];
}

function runtimeKindFromValue(value: string | undefined, key: string): DelegatedWorkRuntimeKind | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    value === "code_worker" ||
    value === "review_worker" ||
    value === "research_worker" ||
    value === "terminal_worker" ||
    value === "runtime_adapter" ||
    value === "subagent" ||
    value === "custom"
  ) {
    return value;
  }
  throw new Error(`${key} is not a supported delegated work runtime kind.`);
}

function subagentRuntimeFromValue(value: string | undefined, key: string): SubagentRuntimeKind | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    value === "code-agent" ||
    value === "review-agent" ||
    value === "local-gateway" ||
    value === "local-operator" ||
    value === "omega" ||
    value === "shell" ||
    value === "custom"
  ) {
    return value;
  }
  throw new Error(`${key} is not a supported subagent runtime.`);
}

function modeFromValue(value: string | undefined, key: string): DelegatedWorkerAdapterMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "single_command" || value === "interactive_terminal" || value === "server_bridge" || value === "custom") {
    return value;
  }
  throw new Error(`${key} is not a supported delegated worker adapter mode.`);
}

function taskDeliveryFromValue(value: string | undefined, key: string): DelegatedWorkerAdapterTaskDelivery | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "stdin" || value === "args" || value === "none") {
    return value;
  }
  throw new Error(`${key} is not a supported task delivery mode.`);
}

function rolesFromValue(value: unknown): DelegatedWorkerAdapterRole[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const roles = stringArrayValue(value, "roles");
  if (roles === undefined) {
    return undefined;
  }
  return normalizeRoles(roles);
}

function normalizeRoles(values: readonly string[]): DelegatedWorkerAdapterRole[] {
  const roles = uniqueStrings(values);
  if (roles.length === 0) {
    throw new Error("Delegated worker adapter requires at least one role.");
  }
  return roles.map((value) => {
    if (
      value === "implementer" ||
      value === "reviewer" ||
      value === "integrator" ||
      value === "researcher" ||
      value === "consolidator" ||
      value === "custom"
    ) {
      return value;
    }
    throw new Error(`Unsupported delegated worker adapter role: ${value}`);
  });
}

function capabilitiesFromValue(value: unknown): DelegatedWorkerAdapterCapability[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const capabilities = stringArrayValue(value, "capabilityRefs");
  if (capabilities === undefined) {
    return undefined;
  }
  return normalizeCapabilities(capabilities);
}

function normalizeCapabilities(values: readonly string[]): DelegatedWorkerAdapterCapability[] {
  const capabilities = uniqueStrings(values);
  if (capabilities.length === 0) {
    throw new Error("Delegated worker adapter requires at least one capability.");
  }
  return capabilities.map((value) => {
    if (
      value === "code_edit" ||
      value === "code_review" ||
      value === "test_execution" ||
      value === "research" ||
      value === "planning" ||
      value === "merge_reconciliation" ||
      value === "rest_cycle" ||
      value === "shell" ||
      value === "browser" ||
      value === "memory" ||
      value === "custom"
    ) {
      return value;
    }
    throw new Error(`Unsupported delegated worker adapter capability: ${value}`);
  });
}

function transcriptPolicyFromValue(
  value: string | undefined,
  key: string
): DelegatedWorkerAdapterEvidenceContract["transcriptPolicy"] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "redacted_replay_ref" || value === "adapter_managed_ref" || value === "none") {
    return value;
  }
  throw new Error(`${key} is not a supported transcript policy.`);
}

function releaseGateFromValue(
  value: string | undefined,
  key: string
): DelegatedWorkerAdapterEvidenceContract["releaseGate"] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "delegated_work_ready" || value === "delegated_work_evidence" || value === "manual") {
    return value;
  }
  throw new Error(`${key} is not a supported release gate.`);
}

function requiredText(value: unknown, key: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Delegated worker adapter ${key} is required.`);
  }
  return value.trim();
}

function optionalText(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== "" ? value.trim() : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function stringArrayValue(value: unknown, key: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${key} must be a string array.`);
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function positiveNumber(value: number | undefined, key: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${key} must be a positive number.`);
  }
  return value;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function stableFingerprint(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sanitizeId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "delegated_worker_adapter";
}
