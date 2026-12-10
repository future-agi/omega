import { createHash } from "node:crypto";
import {
  OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL,
  OMEGA_INTERACTIVE_WORKER_TRANSCRIPT_COMPACTION_PROTOCOL,
  OMEGA_MAIN_WORKER_NEGOTIATION_PROTOCOL,
  OMEGA_WORKER_COMMAND_APPROVAL_PROTOCOL,
  OMEGA_WORKER_PATCH_CAPTURE_PROTOCOL,
  OMEGA_WORKER_RUNTIME_ADMISSION_PROTOCOL,
  OMEGA_WORKER_RUNTIME_CONTRACT_PROTOCOL,
  OMEGA_WORKER_RUNTIME_SESSION_EVAL_PROTOCOL,
  OMEGA_WORKER_RUNTIME_SESSION_PROTOCOL,
  createDelegatedWorkerAdapterSubagentProfile,
  createOmegaWorkerRuntimeContract,
  createOmegaDelegatedWorkerAdapterManifest,
  delegatedWorkerAdapterManifestToJson,
  isOmegaDelegatedWorkerAdapterManifest,
  nowIso,
  omegaWorkerRuntimeContractToJson,
  parseOmegaDelegatedWorkerAdapterManifest,
  type CreateOmegaDelegatedWorkerAdapterManifestInput,
  type CreateOmegaWorkerRuntimeContractInput,
  type DelegatedWorkerAdapterEvidenceContract,
  type DelegatedWorkerAdapterSubagentProfileOptions,
  type DelegatedWorkerAdapterTaskDelivery,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkerAdapterManifest,
  type OmegaCommandRiskLevel,
  type OmegaWorkerCommandApprovalPolicy,
  type OmegaWorkerPatchCaptureMethod,
  type OmegaWorkerRuntimeContract,
  type SubagentProfile
} from "@omega/core";

export const OMEGA_CODE_WORKER_ADAPTER_KIT_PROTOCOL = "omega-code-worker-adapter-kit/v0" as const;
export const OMEGA_TERMINAL_WORKER_PROFILE_PROTOCOL = "omega-terminal-worker-profile/v0" as const;

export const OMEGA_CODE_WORKER_ADAPTER_REQUIRED_EVIDENCE = [
  "omega-delegated-work-session/v0",
  "omega-delegated-worker-supervisor-pool/v0",
  "omega-delegated-worker-supervisor-pool-eval/v0"
] as const;

export const OMEGA_TERMINAL_WORKER_PROFILE_REQUIRED_EVIDENCE = [
  OMEGA_WORKER_RUNTIME_CONTRACT_PROTOCOL,
  OMEGA_WORKER_RUNTIME_SESSION_PROTOCOL,
  OMEGA_WORKER_RUNTIME_SESSION_EVAL_PROTOCOL,
  OMEGA_WORKER_RUNTIME_ADMISSION_PROTOCOL,
  "omega-agent-mailbox-session/v0",
  "omega-agent-mailbox-delivery/v0",
  "omega-interactive-worker-session/v0",
  "omega-code-review-receipt/v0",
  "omega-merge-reconciliation-receipt/v0",
  "omega-rest-cycle-consolidation/v0"
] as const;

export type OmegaCodeWorkerAdapterKitStatus = "passed" | "warning" | "failed";
export type OmegaCodeWorkerAdapterKitGateStatus = "passed" | "warning" | "failed";

export interface CreateOmegaCodeWorkerAdapterManifestInput extends Omit<
  CreateOmegaDelegatedWorkerAdapterManifestInput,
  "runtimeKind" | "evidenceContract"
> {
  readonly runtimeKind?: CreateOmegaDelegatedWorkerAdapterManifestInput["runtimeKind"];
  readonly evidenceContract?: Partial<DelegatedWorkerAdapterEvidenceContract>;
}

export interface OmegaCodeWorkerLanePolicy {
  readonly taskDelivery: DelegatedWorkerAdapterTaskDelivery;
  readonly transcriptPolicy: DelegatedWorkerAdapterEvidenceContract["transcriptPolicy"];
  readonly releaseGate: DelegatedWorkerAdapterEvidenceContract["releaseGate"];
  readonly reviewRequired: boolean;
  readonly mergeRequired: boolean;
  readonly restCycleRequired: boolean;
  readonly requiredEvidence: readonly string[];
  readonly maxConcurrentLanes?: number;
  readonly metadata?: JsonObject;
}

export interface OmegaCodeWorkerLanePolicyInput {
  readonly taskDelivery?: DelegatedWorkerAdapterTaskDelivery;
  readonly transcriptPolicy?: DelegatedWorkerAdapterEvidenceContract["transcriptPolicy"];
  readonly releaseGate?: DelegatedWorkerAdapterEvidenceContract["releaseGate"];
  readonly reviewRequired?: boolean;
  readonly mergeRequired?: boolean;
  readonly restCycleRequired?: boolean;
  readonly requiredEvidence?: readonly string[];
  readonly maxConcurrentLanes?: number;
  readonly metadata?: JsonObject;
}

export interface OmegaCodeWorkerAdapterKitEvidence {
  readonly adapterRecordId?: string;
  readonly adapterRecordRef?: string;
  readonly delegatedWorkRecordIds: readonly string[];
  readonly delegatedWorkRecordRefs: readonly string[];
  readonly workerPoolRecordId?: string;
  readonly workerPoolRecordRef?: string;
  readonly workerPoolStatus?: string;
  readonly workerPoolEvalRecordId?: string;
  readonly workerPoolEvalRecordRef?: string;
  readonly workerPoolEvalStatus?: string;
  readonly proofRefs: readonly string[];
  readonly releaseEvidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaCodeWorkerAdapterKitEvidenceInput {
  readonly adapterRecordId?: string;
  readonly adapterRecordRef?: string;
  readonly delegatedWorkRecordIds?: readonly string[];
  readonly delegatedWorkRecordRefs?: readonly string[];
  readonly workerPoolRecordId?: string;
  readonly workerPoolRecordRef?: string;
  readonly workerPoolStatus?: string;
  readonly workerPoolEvalRecordId?: string;
  readonly workerPoolEvalRecordRef?: string;
  readonly workerPoolEvalStatus?: string;
  readonly proofRefs?: readonly string[];
  readonly releaseEvidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaCodeWorkerAdapterKitGate {
  readonly id: string;
  readonly status: OmegaCodeWorkerAdapterKitGateStatus;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaCodeWorkerAdapterKitResult {
  readonly protocol: typeof OMEGA_CODE_WORKER_ADAPTER_KIT_PROTOCOL;
  readonly kitId: string;
  readonly adapterId: string;
  readonly generatedAt: string;
  readonly status: OmegaCodeWorkerAdapterKitStatus;
  readonly ready: boolean;
  readonly manifest: OmegaDelegatedWorkerAdapterManifest;
  readonly lanePolicy: OmegaCodeWorkerLanePolicy;
  readonly gates: readonly OmegaCodeWorkerAdapterKitGate[];
  readonly evidence: OmegaCodeWorkerAdapterKitEvidence;
  readonly summary: JsonObject;
  readonly fingerprint: string;
  readonly metadata?: JsonObject;
}

export interface OmegaTerminalWorkerPatchPolicy {
  readonly required: boolean;
  readonly method: OmegaWorkerPatchCaptureMethod;
  readonly maxDiffBytes: number;
  readonly maxFiles: number;
  readonly evidenceProtocol: typeof OMEGA_WORKER_PATCH_CAPTURE_PROTOCOL;
  readonly metadata?: JsonObject;
}

export interface OmegaTerminalWorkerTranscriptPolicy {
  readonly required: boolean;
  readonly keepRecent: number;
  readonly maxSummaryBytes: number;
  readonly compactEveryTurns: number;
  readonly evidenceProtocol: typeof OMEGA_INTERACTIVE_WORKER_TRANSCRIPT_COMPACTION_PROTOCOL;
  readonly metadata?: JsonObject;
}

export interface OmegaTerminalWorkerNegotiationPolicy {
  readonly required: boolean;
  readonly mailboxRequired: boolean;
  readonly commitmentRequired: boolean;
  readonly maxRounds: number;
  readonly evidenceProtocol: typeof OMEGA_MAIN_WORKER_NEGOTIATION_PROTOCOL;
  readonly metadata?: JsonObject;
}

export interface OmegaTerminalWorkerControlPolicy {
  readonly channel: "mailbox" | "control_file" | "both" | "custom";
  readonly requiresSupervisorAnswer: boolean;
  readonly maxOpenQuestions: number;
  readonly questionTimeoutMs: number;
  readonly eventPrefixes: readonly string[];
  readonly controlFileEnvVar: string;
  readonly metadata?: JsonObject;
}

export interface OmegaTerminalWorkerProfile {
  readonly protocol: typeof OMEGA_TERMINAL_WORKER_PROFILE_PROTOCOL;
  readonly profileId: string;
  readonly fingerprint: string;
  readonly generatedAt: string;
  readonly name: string;
  readonly runtimeContract: OmegaWorkerRuntimeContract;
  readonly adapterManifest: OmegaDelegatedWorkerAdapterManifest;
  readonly controlPolicy: OmegaTerminalWorkerControlPolicy;
  readonly commandApprovalPolicy: OmegaWorkerCommandApprovalPolicy;
  readonly patchPolicy: OmegaTerminalWorkerPatchPolicy;
  readonly transcriptPolicy: OmegaTerminalWorkerTranscriptPolicy;
  readonly negotiationPolicy: OmegaTerminalWorkerNegotiationPolicy;
  readonly requiredEvidence: readonly string[];
  readonly releaseGates: readonly string[];
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaTerminalWorkerProfileInput {
  readonly profileId?: string;
  readonly generatedAt?: string;
  readonly name?: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly taskDelivery?: CreateOmegaWorkerRuntimeContractInput["taskDelivery"];
  readonly taskArgFlag?: string;
  readonly runtimeId?: string;
  readonly adapterId?: string;
  readonly roles?: CreateOmegaDelegatedWorkerAdapterManifestInput["roles"];
  readonly capabilityRefs?: CreateOmegaDelegatedWorkerAdapterManifestInput["capabilityRefs"];
  readonly toolRefs?: CreateOmegaDelegatedWorkerAdapterManifestInput["toolRefs"];
  readonly envVarRefs?: readonly string[];
  readonly secretRefs?: readonly string[];
  readonly eventPrefixes?: readonly string[];
  readonly controlFileEnvVar?: string;
  readonly supportsStreaming?: boolean;
  readonly supportsControlFile?: boolean;
  readonly supportsResume?: boolean;
  readonly commandApprovalPolicy?: OmegaWorkerCommandApprovalPolicy;
  readonly commandApprovalRequired?: boolean;
  readonly patchRequired?: boolean;
  readonly patchMethod?: OmegaWorkerPatchCaptureMethod;
  readonly patchMaxDiffBytes?: number;
  readonly patchMaxFiles?: number;
  readonly transcriptRequired?: boolean;
  readonly transcriptKeepRecent?: number;
  readonly transcriptMaxSummaryBytes?: number;
  readonly transcriptCompactEveryTurns?: number;
  readonly negotiationRequired?: boolean;
  readonly mailboxRequired?: boolean;
  readonly commitmentRequired?: boolean;
  readonly negotiationMaxRounds?: number;
  readonly controlChannel?: OmegaTerminalWorkerControlPolicy["channel"];
  readonly requiresSupervisorAnswer?: boolean;
  readonly maxOpenQuestions?: number;
  readonly questionTimeoutMs?: number;
  readonly requiredEvidence?: readonly string[];
  readonly releaseGates?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateOmegaCodeWorkerAdapterKitResultOptions {
  readonly kitId?: string;
  readonly generatedAt?: string;
  readonly manifest?: OmegaDelegatedWorkerAdapterManifest | unknown;
  readonly manifestInput?: CreateOmegaCodeWorkerAdapterManifestInput;
  readonly lanePolicy?: OmegaCodeWorkerLanePolicyInput;
  readonly evidence?: OmegaCodeWorkerAdapterKitEvidenceInput;
  readonly allowPendingEvidence?: boolean;
  readonly redactionSecrets?: readonly string[];
  readonly forbiddenSubstrings?: readonly string[];
  readonly metadata?: JsonObject;
}

export function createOmegaCodeWorkerAdapterManifest(
  input: CreateOmegaCodeWorkerAdapterManifestInput
): OmegaDelegatedWorkerAdapterManifest {
  const evidenceContract = {
    ...input.evidenceContract,
    transcriptPolicy: input.evidenceContract?.transcriptPolicy ?? "redacted_replay_ref",
    releaseGate: input.evidenceContract?.releaseGate ?? "delegated_work_ready",
    expectedEvidence: uniqueStrings([
      ...OMEGA_CODE_WORKER_ADAPTER_REQUIRED_EVIDENCE,
      ...(input.evidenceContract?.expectedEvidence ?? [])
    ])
  };
  return createOmegaDelegatedWorkerAdapterManifest({
    ...input,
    runtimeKind: input.runtimeKind ?? "code_worker",
    mode: input.mode ?? "single_command",
    taskDelivery: input.taskDelivery ?? "stdin",
    roles: input.roles ?? ["implementer"],
    capabilityRefs: input.capabilityRefs ?? ["code_edit", "test_execution", "shell"],
    evidenceContract,
    metadata: mergeJsonObjects(input.metadata, {
      adapterKit: "@omega/code-worker-adapter",
      adapterKitProtocol: OMEGA_CODE_WORKER_ADAPTER_KIT_PROTOCOL
    })
  });
}

export function createOmegaTerminalWorkerProfile(
  input: CreateOmegaTerminalWorkerProfileInput
): OmegaTerminalWorkerProfile {
  const generatedAt = input.generatedAt ?? nowIso();
  const eventPrefixes = uniqueStrings(input.eventPrefixes ?? ["OMEGA_TURN", "OMEGA_EVENT"]);
  const controlFileEnvVar = optionalText(input.controlFileEnvVar) ?? "OMEGA_WORKER_CONTROL_FILE";
  const name = optionalText(input.name) ?? "Omega Terminal Worker";
  const roles = input.roles ?? ["implementer"];
  const capabilityRefs = input.capabilityRefs ?? ["code_edit", "test_execution", "shell"];
  const toolRefs = input.toolRefs ?? ["terminal_exec"];
  const runtimeContract = createOmegaWorkerRuntimeContract({
    ...(input.runtimeId !== undefined ? { runtimeId: input.runtimeId } : {}),
    createdAt: generatedAt,
    name,
    mode: "interactive_terminal",
    command: input.command,
    args: input.args ?? [],
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    taskDelivery: input.taskDelivery ?? "stdin",
    ...(input.taskArgFlag !== undefined ? { taskArgFlag: input.taskArgFlag } : {}),
    eventPrefixes,
    controlFileEnvVar,
    envVarRefs: input.envVarRefs ?? [],
    secretRefs: input.secretRefs ?? [],
    toolRefs,
    capabilityRefs,
    supportsStreaming: input.supportsStreaming ?? true,
    supportsControlFile: input.supportsControlFile ?? true,
    supportsResume: input.supportsResume ?? true,
    metadata: compact({
      surface: "omega-terminal-worker-profile",
      profileProtocol: OMEGA_TERMINAL_WORKER_PROFILE_PROTOCOL,
      ...(input.metadata !== undefined ? { profileMetadata: input.metadata } : {})
    }) as JsonObject
  });
  const requiredEvidence = uniqueStrings([
    ...OMEGA_TERMINAL_WORKER_PROFILE_REQUIRED_EVIDENCE,
    ...(input.commandApprovalRequired === false ? [] : [OMEGA_WORKER_COMMAND_APPROVAL_PROTOCOL]),
    ...(input.patchRequired === false ? [] : [OMEGA_WORKER_PATCH_CAPTURE_PROTOCOL]),
    ...(input.transcriptRequired === false ? [] : [OMEGA_INTERACTIVE_WORKER_TRANSCRIPT_COMPACTION_PROTOCOL]),
    ...(input.negotiationRequired === false ? [] : [OMEGA_MAIN_WORKER_NEGOTIATION_PROTOCOL]),
    ...(input.requiredEvidence ?? [])
  ]);
  const releaseGates = uniqueStrings(input.releaseGates ?? [
    "worker_runtime_admission_ready",
    "mailbox_acknowledgement_closed",
    "patch_capture_reviewed",
    "command_approvals_closed",
    "transcript_compacted",
    "main_worker_negotiation_settled",
    "review_merge_rest_cycle_ready"
  ]);
  const adapterManifest = createOmegaDelegatedWorkerAdapterManifest({
    ...(input.adapterId !== undefined ? { adapterId: input.adapterId } : {}),
    createdAt: generatedAt,
    name,
    runtimeKind: "terminal_worker",
    mode: "interactive_terminal",
    command: input.command,
    args: input.args ?? [],
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    taskDelivery: input.taskDelivery === "args" ? "args" : input.taskDelivery === "none" ? "none" : "stdin",
    ...(input.taskArgFlag !== undefined ? { taskArgFlag: input.taskArgFlag } : {}),
    roles,
    capabilityRefs,
    toolRefs,
    envVarRefs: input.envVarRefs ?? [],
    secretRefs: input.secretRefs ?? [],
    supportsStreaming: input.supportsStreaming ?? true,
    supportsResume: input.supportsResume ?? true,
    supportsReview: true,
    evidenceContract: {
      transcriptPolicy: "redacted_replay_ref",
      releaseGate: "delegated_work_ready",
      reviewRequired: true,
      mergeRequired: true,
      restCycleRequired: true,
      expectedEvidence: requiredEvidence
    },
    metadata: compact({
      profileProtocol: OMEGA_TERMINAL_WORKER_PROFILE_PROTOCOL,
      runtimeProtocol: OMEGA_WORKER_RUNTIME_CONTRACT_PROTOCOL,
      runtimeId: runtimeContract.runtimeId,
      runtimeFingerprint: runtimeContract.fingerprint,
      eventPrefixes,
      controlFileEnvVar,
      releaseGates,
      ...(input.metadata !== undefined ? { profileMetadata: input.metadata } : {})
    }) as JsonObject
  });
  const controlPolicy = compact({
    channel: input.controlChannel ?? "both",
    requiresSupervisorAnswer: input.requiresSupervisorAnswer ?? true,
    maxOpenQuestions: positiveInteger(input.maxOpenQuestions ?? 1, "maxOpenQuestions") ?? 1,
    questionTimeoutMs: positiveInteger(input.questionTimeoutMs ?? 30_000, "questionTimeoutMs") ?? 30_000,
    eventPrefixes,
    controlFileEnvVar
  }) as unknown as OmegaTerminalWorkerControlPolicy;
  const commandApprovalPolicy = input.commandApprovalPolicy ?? {
    autoApproveMaxRisk: "moderate" satisfies OmegaCommandRiskLevel,
    requireApprovalFor: ["git push", "rm -rf", "sudo", "curl *|*sh", "wget *|*sh"]
  };
  const patchPolicy = compact({
    required: input.patchRequired ?? true,
    method: input.patchMethod ?? "git-working-tree",
    maxDiffBytes: positiveInteger(input.patchMaxDiffBytes ?? 200_000, "patchMaxDiffBytes") ?? 200_000,
    maxFiles: positiveInteger(input.patchMaxFiles ?? 1_000, "patchMaxFiles") ?? 1_000,
    evidenceProtocol: OMEGA_WORKER_PATCH_CAPTURE_PROTOCOL
  }) as unknown as OmegaTerminalWorkerPatchPolicy;
  const transcriptPolicy = compact({
    required: input.transcriptRequired ?? true,
    keepRecent: positiveInteger(input.transcriptKeepRecent ?? 8, "transcriptKeepRecent") ?? 8,
    maxSummaryBytes: positiveInteger(input.transcriptMaxSummaryBytes ?? 2_000, "transcriptMaxSummaryBytes") ?? 2_000,
    compactEveryTurns: positiveInteger(input.transcriptCompactEveryTurns ?? 16, "transcriptCompactEveryTurns") ?? 16,
    evidenceProtocol: OMEGA_INTERACTIVE_WORKER_TRANSCRIPT_COMPACTION_PROTOCOL
  }) as unknown as OmegaTerminalWorkerTranscriptPolicy;
  const negotiationPolicy = compact({
    required: input.negotiationRequired ?? true,
    mailboxRequired: input.mailboxRequired ?? true,
    commitmentRequired: input.commitmentRequired ?? true,
    maxRounds: positiveInteger(input.negotiationMaxRounds ?? 3, "negotiationMaxRounds") ?? 3,
    evidenceProtocol: OMEGA_MAIN_WORKER_NEGOTIATION_PROTOCOL
  }) as unknown as OmegaTerminalWorkerNegotiationPolicy;
  const summary = summarizeTerminalWorkerProfile({
    runtimeContract,
    adapterManifest,
    controlPolicy,
    patchPolicy,
    transcriptPolicy,
    negotiationPolicy,
    requiredEvidence,
    releaseGates
  });
  const shape = compact({
    protocol: OMEGA_TERMINAL_WORKER_PROFILE_PROTOCOL,
    generatedAt,
    name,
    runtimeContract: omegaWorkerRuntimeContractToJson(runtimeContract),
    adapterManifest: delegatedWorkerAdapterManifestToJson(adapterManifest),
    controlPolicy,
    commandApprovalPolicy,
    patchPolicy,
    transcriptPolicy,
    negotiationPolicy,
    requiredEvidence,
    releaseGates,
    summary,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape);
  return compact({
    ...shape,
    profileId: input.profileId ?? `terminal-worker-profile-${fingerprint.slice(0, 16)}`,
    runtimeContract,
    adapterManifest,
    fingerprint
  }) as unknown as OmegaTerminalWorkerProfile;
}

export function omegaTerminalWorkerProfileToJson(profile: OmegaTerminalWorkerProfile): JsonObject {
  return compact({
    ...profile,
    runtimeContract: omegaWorkerRuntimeContractToJson(profile.runtimeContract),
    adapterManifest: delegatedWorkerAdapterManifestToJson(profile.adapterManifest)
  }) as unknown as JsonObject;
}

export function summarizeOmegaTerminalWorkerProfile(profile: OmegaTerminalWorkerProfile): JsonObject {
  return compact({
    protocol: profile.protocol,
    profileId: profile.profileId,
    runtimeId: profile.runtimeContract.runtimeId,
    adapterId: profile.adapterManifest.adapterId,
    mode: profile.runtimeContract.mode,
    requiredEvidence: profile.requiredEvidence.length,
    releaseGates: profile.releaseGates.length,
    commandApprovalRequired: profile.requiredEvidence.includes(OMEGA_WORKER_COMMAND_APPROVAL_PROTOCOL),
    patchCaptureRequired: profile.patchPolicy.required,
    transcriptCompactionRequired: profile.transcriptPolicy.required,
    negotiationRequired: profile.negotiationPolicy.required,
    mailboxRequired: profile.negotiationPolicy.mailboxRequired
  });
}

export function isOmegaTerminalWorkerProfile(value: unknown): value is OmegaTerminalWorkerProfile {
  return isObject(value)
    && value.protocol === OMEGA_TERMINAL_WORKER_PROFILE_PROTOCOL
    && typeof value.profileId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.generatedAt === "string"
    && isObject(value.runtimeContract)
    && isObject(value.adapterManifest)
    && isObject(value.commandApprovalPolicy)
    && isObject(value.patchPolicy)
    && isObject(value.transcriptPolicy)
    && isObject(value.negotiationPolicy)
    && Array.isArray(value.requiredEvidence);
}

export function parseOmegaTerminalWorkerProfile(value: unknown): OmegaTerminalWorkerProfile {
  if (!isOmegaTerminalWorkerProfile(value)) {
    throw new Error("Invalid omega-terminal-worker-profile/v0 artifact.");
  }
  verifyTerminalProfileIntegrity(value);
  return value;
}

export function createOmegaCodeWorkerAdapterSubagentProfile(
  manifest: OmegaDelegatedWorkerAdapterManifest | unknown,
  options: DelegatedWorkerAdapterSubagentProfileOptions = {}
): SubagentProfile {
  return createDelegatedWorkerAdapterSubagentProfile(parseCodeWorkerManifest(manifest), options);
}

export function createOmegaCodeWorkerLanePolicy(
  manifest: OmegaDelegatedWorkerAdapterManifest | unknown,
  input: OmegaCodeWorkerLanePolicyInput = {}
): OmegaCodeWorkerLanePolicy {
  const parsed = parseCodeWorkerManifest(manifest);
  const contract = parsed.evidenceContract;
  return compact({
    taskDelivery: input.taskDelivery ?? parsed.taskDelivery,
    transcriptPolicy: input.transcriptPolicy ?? contract.transcriptPolicy,
    releaseGate: input.releaseGate ?? contract.releaseGate,
    reviewRequired: input.reviewRequired ?? contract.reviewRequired,
    mergeRequired: input.mergeRequired ?? contract.mergeRequired,
    restCycleRequired: input.restCycleRequired ?? contract.restCycleRequired,
    requiredEvidence: uniqueStrings([
      ...OMEGA_CODE_WORKER_ADAPTER_REQUIRED_EVIDENCE,
      ...contract.expectedEvidence,
      ...(input.requiredEvidence ?? [])
    ]),
    maxConcurrentLanes: positiveInteger(input.maxConcurrentLanes, "maxConcurrentLanes"),
    metadata: input.metadata
  }) as unknown as OmegaCodeWorkerLanePolicy;
}

export function createOmegaCodeWorkerAdapterKitResult(
  options: CreateOmegaCodeWorkerAdapterKitResultOptions
): OmegaCodeWorkerAdapterKitResult {
  const manifest = manifestFromOptions(options);
  const generatedAt = options.generatedAt ?? nowIso();
  const lanePolicy = createOmegaCodeWorkerLanePolicy(manifest, options.lanePolicy);
  const evidence = normalizeKitEvidence(options.evidence);
  const pendingAsWarning = options.allowPendingEvidence === true;
  const preSecretGates = [
    manifestGate(manifest),
    lanePolicyGate(lanePolicy),
    redactionGate(lanePolicy),
    executionGate(evidence, pendingAsWarning),
    workerPoolReceiptGate(evidence, pendingAsWarning),
    workerPoolEvalGate(evidence, pendingAsWarning)
  ];
  const baseForRedaction = compact({
    protocol: OMEGA_CODE_WORKER_ADAPTER_KIT_PROTOCOL,
    adapterId: manifest.adapterId,
    generatedAt,
    manifest: delegatedWorkerAdapterManifestToJson(manifest),
    lanePolicy,
    gates: preSecretGates,
    evidence,
    metadata: options.metadata
  });
  const gates = [
    ...preSecretGates,
    redactionSecretGate(baseForRedaction, [
      ...(options.forbiddenSubstrings ?? []),
      ...(options.redactionSecrets ?? [])
    ])
  ];
  const status = kitStatus(gates);
  const ready = status === "passed";
  const summary = kitSummary(manifest, lanePolicy, evidence, gates, status, ready);
  const shape = compact({
    protocol: OMEGA_CODE_WORKER_ADAPTER_KIT_PROTOCOL,
    adapterId: manifest.adapterId,
    generatedAt,
    status,
    ready,
    manifest: delegatedWorkerAdapterManifestToJson(manifest),
    lanePolicy,
    gates,
    evidence,
    summary,
    metadata: options.metadata
  });
  const fingerprint = stableFingerprint(shape);
  return compact({
    ...shape,
    kitId: options.kitId ?? `code-worker-adapter-kit-${fingerprint.slice(0, 16)}`,
    manifest,
    fingerprint
  }) as unknown as OmegaCodeWorkerAdapterKitResult;
}

export function omegaCodeWorkerAdapterKitResultToJson(result: OmegaCodeWorkerAdapterKitResult): JsonObject {
  return compact({
    ...result,
    manifest: delegatedWorkerAdapterManifestToJson(result.manifest),
    lanePolicy: result.lanePolicy,
    gates: result.gates.map((gate) => ({ ...gate })),
    evidence: result.evidence,
    summary: result.summary
  }) as unknown as JsonObject;
}

export function summarizeOmegaCodeWorkerAdapterKitResult(result: OmegaCodeWorkerAdapterKitResult): JsonObject {
  return compact({
    protocol: result.protocol,
    kitId: result.kitId,
    adapterId: result.adapterId,
    status: result.status,
    ready: result.ready,
    runtimeKind: result.manifest.runtimeKind,
    mode: result.manifest.mode,
    taskDelivery: result.lanePolicy.taskDelivery,
    gates: result.gates.length,
    failedGates: result.gates.filter((gate) => gate.status === "failed").length,
    warningGates: result.gates.filter((gate) => gate.status === "warning").length,
    delegatedWorkRecords: result.evidence.delegatedWorkRecordIds.length,
    workerPoolRecordReady: result.evidence.workerPoolRecordId !== undefined || result.evidence.workerPoolRecordRef !== undefined,
    workerPoolEvalReady: result.evidence.workerPoolEvalRecordId !== undefined || result.evidence.workerPoolEvalRecordRef !== undefined
  });
}

export function isOmegaCodeWorkerAdapterKitResult(value: unknown): value is OmegaCodeWorkerAdapterKitResult {
  return isObject(value)
    && value.protocol === OMEGA_CODE_WORKER_ADAPTER_KIT_PROTOCOL
    && typeof value.kitId === "string"
    && typeof value.adapterId === "string"
    && typeof value.generatedAt === "string"
    && typeof value.status === "string"
    && typeof value.ready === "boolean"
    && isOmegaDelegatedWorkerAdapterManifest(value.manifest)
    && isObject(value.lanePolicy)
    && Array.isArray(value.gates)
    && isObject(value.evidence)
    && typeof value.fingerprint === "string";
}

export function parseOmegaCodeWorkerAdapterKitResult(value: unknown): OmegaCodeWorkerAdapterKitResult {
  if (!isObject(value) || value.protocol !== OMEGA_CODE_WORKER_ADAPTER_KIT_PROTOCOL) {
    throw new Error("Unsupported code worker adapter kit result.");
  }
  if (!isOmegaCodeWorkerAdapterKitResult(value)) {
    throw new Error("Invalid code worker adapter kit result.");
  }
  verifyKitResultIntegrity(value);
  return value;
}

function manifestFromOptions(options: CreateOmegaCodeWorkerAdapterKitResultOptions): OmegaDelegatedWorkerAdapterManifest {
  if (options.manifest !== undefined) {
    return parseCodeWorkerManifest(options.manifest);
  }
  if (options.manifestInput !== undefined) {
    return createOmegaCodeWorkerAdapterManifest(options.manifestInput);
  }
  throw new Error("Code worker adapter kit requires a manifest or manifestInput.");
}

function parseCodeWorkerManifest(value: OmegaDelegatedWorkerAdapterManifest | unknown): OmegaDelegatedWorkerAdapterManifest {
  const manifest = isOmegaDelegatedWorkerAdapterManifest(value)
    ? value
    : parseOmegaDelegatedWorkerAdapterManifest(value);
  if (manifest.protocol !== OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL) {
    throw new Error("Unsupported code worker adapter manifest protocol.");
  }
  return manifest;
}

function normalizeKitEvidence(input: OmegaCodeWorkerAdapterKitEvidenceInput | undefined): OmegaCodeWorkerAdapterKitEvidence {
  const delegatedWorkRecordIds = uniqueStrings(input?.delegatedWorkRecordIds ?? []);
  const workerPoolRecordId = optionalText(input?.workerPoolRecordId);
  const workerPoolEvalRecordId = optionalText(input?.workerPoolEvalRecordId);
  const adapterRecordId = optionalText(input?.adapterRecordId);
  return compact({
    adapterRecordId,
    adapterRecordRef: optionalText(input?.adapterRecordRef) ?? (adapterRecordId !== undefined ? `omega://delegated-worker-adapter-records/${adapterRecordId}` : undefined),
    delegatedWorkRecordIds,
    delegatedWorkRecordRefs: uniqueStrings([
      ...delegatedWorkRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`),
      ...(input?.delegatedWorkRecordRefs ?? [])
    ]),
    workerPoolRecordId,
    workerPoolRecordRef: optionalText(input?.workerPoolRecordRef) ?? (workerPoolRecordId !== undefined ? `omega://delegated-work-artifact-records/${workerPoolRecordId}` : undefined),
    workerPoolStatus: optionalText(input?.workerPoolStatus),
    workerPoolEvalRecordId,
    workerPoolEvalRecordRef: optionalText(input?.workerPoolEvalRecordRef) ?? (workerPoolEvalRecordId !== undefined ? `omega://delegated-work-artifact-records/${workerPoolEvalRecordId}` : undefined),
    workerPoolEvalStatus: optionalText(input?.workerPoolEvalStatus),
    proofRefs: uniqueStrings(input?.proofRefs ?? []),
    releaseEvidenceRefs: uniqueStrings(input?.releaseEvidenceRefs ?? []),
    metadata: input?.metadata
  }) as unknown as OmegaCodeWorkerAdapterKitEvidence;
}

function manifestGate(manifest: OmegaDelegatedWorkerAdapterManifest): OmegaCodeWorkerAdapterKitGate {
  const status = manifest.command.trim() === "" ? "failed" : "passed";
  return kitGate(
    "manifest",
    status,
    status === "passed"
      ? `Adapter manifest ${manifest.adapterId} is valid.`
      : "Adapter manifest is missing an executable command.",
    [`omega://delegated-worker-adapters/${manifest.adapterId}`],
    {
      protocol: manifest.protocol,
      runtimeKind: manifest.runtimeKind,
      mode: manifest.mode
    }
  );
}

function lanePolicyGate(policy: OmegaCodeWorkerLanePolicy): OmegaCodeWorkerAdapterKitGate {
  const missing = OMEGA_CODE_WORKER_ADAPTER_REQUIRED_EVIDENCE.filter((protocol) => !policy.requiredEvidence.includes(protocol));
  return kitGate(
    "lane_policy",
    missing.length === 0 ? "passed" : "failed",
    missing.length === 0
      ? "Lane policy requires delegated-work session, supervisor-pool, and supervisor-pool-eval evidence."
      : `Lane policy is missing required evidence protocols: ${missing.join(", ")}.`,
    [],
    { requiredEvidence: [...policy.requiredEvidence] }
  );
}

function redactionGate(policy: OmegaCodeWorkerLanePolicy): OmegaCodeWorkerAdapterKitGate {
  const passed = policy.transcriptPolicy !== "none";
  return kitGate(
    "redaction",
    passed ? "passed" : "failed",
    passed
      ? `Transcript policy is ${policy.transcriptPolicy}.`
      : "Transcript policy must not persist raw worker transcripts into promotion evidence.",
    []
  );
}

function executionGate(
  evidence: OmegaCodeWorkerAdapterKitEvidence,
  pendingAsWarning: boolean
): OmegaCodeWorkerAdapterKitGate {
  const hasExecution = evidence.delegatedWorkRecordIds.length > 0 || evidence.delegatedWorkRecordRefs.length > 0;
  return kitGate(
    "delegated_work_execution",
    hasExecution ? "passed" : pendingAsWarning ? "warning" : "failed",
    hasExecution
      ? "At least one delegated-work session record is attached."
      : "No delegated-work session record is attached yet.",
    evidence.delegatedWorkRecordRefs
  );
}

function workerPoolReceiptGate(
  evidence: OmegaCodeWorkerAdapterKitEvidence,
  pendingAsWarning: boolean
): OmegaCodeWorkerAdapterKitGate {
  const ref = evidence.workerPoolRecordRef !== undefined ? [evidence.workerPoolRecordRef] : [];
  const hasPool = evidence.workerPoolRecordId !== undefined || evidence.workerPoolRecordRef !== undefined;
  const nonReady = evidence.workerPoolStatus !== undefined && evidence.workerPoolStatus !== "ready";
  return kitGate(
    "worker_pool_receipt",
    hasPool && !nonReady ? "passed" : hasPool ? "failed" : pendingAsWarning ? "warning" : "failed",
    hasPool && !nonReady
      ? "Worker supervisor pool receipt is attached."
      : nonReady
        ? `Worker supervisor pool status is ${evidence.workerPoolStatus}.`
      : "Worker supervisor pool receipt is missing.",
    ref,
    evidence.workerPoolStatus !== undefined ? { workerPoolStatus: evidence.workerPoolStatus } : undefined
  );
}

function workerPoolEvalGate(
  evidence: OmegaCodeWorkerAdapterKitEvidence,
  pendingAsWarning: boolean
): OmegaCodeWorkerAdapterKitGate {
  const ref = evidence.workerPoolEvalRecordRef !== undefined ? [evidence.workerPoolEvalRecordRef] : [];
  const hasEval = evidence.workerPoolEvalRecordId !== undefined || evidence.workerPoolEvalRecordRef !== undefined;
  const nonPassed = evidence.workerPoolEvalStatus !== undefined && evidence.workerPoolEvalStatus !== "passed";
  return kitGate(
    "worker_pool_eval",
    hasEval && !nonPassed ? "passed" : hasEval && evidence.workerPoolEvalStatus === "warning" ? "warning" : hasEval ? "failed" : pendingAsWarning ? "warning" : "failed",
    hasEval && !nonPassed
      ? "Worker supervisor pool eval is attached."
      : nonPassed
        ? `Worker supervisor pool eval status is ${evidence.workerPoolEvalStatus}.`
      : "Worker supervisor pool eval is missing.",
    ref,
    evidence.workerPoolEvalStatus !== undefined ? { workerPoolEvalStatus: evidence.workerPoolEvalStatus } : undefined
  );
}

function redactionSecretGate(base: unknown, forbiddenSubstrings: readonly string[]): OmegaCodeWorkerAdapterKitGate {
  const serialized = JSON.stringify(base);
  const leaked = uniqueStrings(forbiddenSubstrings).filter((secret) => serialized.includes(secret));
  return kitGate(
    "no_forbidden_substrings",
    leaked.length === 0 ? "passed" : "failed",
    leaked.length === 0
      ? "No forbidden substrings were found in the adapter kit result."
      : `${leaked.length} forbidden substring${leaked.length === 1 ? "" : "s"} appeared in adapter kit evidence.`,
    [],
    leaked.length === 0 ? undefined : { leakedCount: leaked.length }
  );
}

function kitGate(
  id: string,
  status: OmegaCodeWorkerAdapterKitGateStatus,
  summary: string,
  evidenceRefs: readonly string[],
  metadata?: JsonObject
): OmegaCodeWorkerAdapterKitGate {
  return compact({
    id,
    status,
    summary,
    evidenceRefs: uniqueStrings(evidenceRefs),
    metadata
  }) as unknown as OmegaCodeWorkerAdapterKitGate;
}

function kitStatus(gates: readonly OmegaCodeWorkerAdapterKitGate[]): OmegaCodeWorkerAdapterKitStatus {
  if (gates.some((gate) => gate.status === "failed")) return "failed";
  if (gates.some((gate) => gate.status === "warning")) return "warning";
  return "passed";
}

function kitSummary(
  manifest: OmegaDelegatedWorkerAdapterManifest,
  policy: OmegaCodeWorkerLanePolicy,
  evidence: OmegaCodeWorkerAdapterKitEvidence,
  gates: readonly OmegaCodeWorkerAdapterKitGate[],
  status: OmegaCodeWorkerAdapterKitStatus,
  ready: boolean
): JsonObject {
  return compact({
    status,
    ready,
    adapterId: manifest.adapterId,
    runtimeKind: manifest.runtimeKind,
    mode: manifest.mode,
    taskDelivery: policy.taskDelivery,
    requiredEvidence: [...policy.requiredEvidence],
    gates: gates.length,
    failedGates: gates.filter((gate) => gate.status === "failed").length,
    warningGates: gates.filter((gate) => gate.status === "warning").length,
    delegatedWorkRecords: evidence.delegatedWorkRecordIds.length,
    workerPoolRecordReady: evidence.workerPoolRecordId !== undefined || evidence.workerPoolRecordRef !== undefined,
    workerPoolEvalReady: evidence.workerPoolEvalRecordId !== undefined || evidence.workerPoolEvalRecordRef !== undefined
  });
}

function summarizeTerminalWorkerProfile(input: {
  readonly runtimeContract: OmegaWorkerRuntimeContract;
  readonly adapterManifest: OmegaDelegatedWorkerAdapterManifest;
  readonly controlPolicy: OmegaTerminalWorkerControlPolicy;
  readonly patchPolicy: OmegaTerminalWorkerPatchPolicy;
  readonly transcriptPolicy: OmegaTerminalWorkerTranscriptPolicy;
  readonly negotiationPolicy: OmegaTerminalWorkerNegotiationPolicy;
  readonly requiredEvidence: readonly string[];
  readonly releaseGates: readonly string[];
}): JsonObject {
  return compact({
    runtimeId: input.runtimeContract.runtimeId,
    runtimeMode: input.runtimeContract.mode,
    adapterId: input.adapterManifest.adapterId,
    adapterMode: input.adapterManifest.mode,
    taskDelivery: input.runtimeContract.taskDelivery,
    eventPrefixes: [...input.runtimeContract.eventPrefixes],
    controlChannel: input.controlPolicy.channel,
    requiresSupervisorAnswer: input.controlPolicy.requiresSupervisorAnswer,
    patchCaptureRequired: input.patchPolicy.required,
    patchCaptureMethod: input.patchPolicy.method,
    transcriptCompactionRequired: input.transcriptPolicy.required,
    transcriptKeepRecent: input.transcriptPolicy.keepRecent,
    negotiationRequired: input.negotiationPolicy.required,
    mailboxRequired: input.negotiationPolicy.mailboxRequired,
    requiredEvidence: input.requiredEvidence.length,
    releaseGates: [...input.releaseGates]
  });
}

function positiveInteger(value: number | undefined, key: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${key} must be a positive integer.`);
  }
  return value;
}

function optionalText(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== "" ? value.trim() : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function mergeJsonObjects(...objects: readonly (JsonObject | undefined)[]): JsonObject {
  const merged: Record<string, JsonValue> = {};
  for (const object of objects) {
    if (object === undefined) continue;
    for (const [key, value] of Object.entries(object)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

/**
 * A profile read back is checked against its fingerprint, so a profile edited to weaken a policy (no patch
 * capture, no approvals) is refused. `profileId` sits outside the fingerprint (the default id is derived
 * from it), so a default-form id must equal the one the fingerprint derives; a caller-chosen id is a label
 * the profile's author owns and is not checked.
 */
function verifyTerminalProfileIntegrity(value: OmegaTerminalWorkerProfile): void {
  const shape = compact({
    protocol: value.protocol,
    generatedAt: value.generatedAt,
    name: value.name,
    runtimeContract: omegaWorkerRuntimeContractToJson(value.runtimeContract),
    adapterManifest: delegatedWorkerAdapterManifestToJson(value.adapterManifest),
    controlPolicy: value.controlPolicy,
    commandApprovalPolicy: value.commandApprovalPolicy,
    patchPolicy: value.patchPolicy,
    transcriptPolicy: value.transcriptPolicy,
    negotiationPolicy: value.negotiationPolicy,
    requiredEvidence: value.requiredEvidence,
    releaseGates: value.releaseGates,
    summary: value.summary,
    metadata: value.metadata
  });
  if (stableFingerprint(shape) !== value.fingerprint) {
    throw new Error("Invalid omega-terminal-worker-profile/v0 artifact: fingerprint does not match its contents; the profile was edited.");
  }
  const defaultId = /^terminal-worker-profile-[0-9a-f]{16}$/.test(value.profileId);
  if (defaultId && value.profileId !== `terminal-worker-profile-${value.fingerprint.slice(0, 16)}`) {
    throw new Error("Invalid omega-terminal-worker-profile/v0 artifact: profileId does not match its fingerprint; the profile was edited.");
  }
}

/**
 * Re-derive what {@link createOmegaCodeWorkerAdapterKitResult} decided and hashed, and refuse a kit whose
 * stored verdict or fingerprint disagrees. The fingerprint is an unkeyed hash: this catches an edited
 * `kit.json` (say, `ready: true` on a failed kit), not a writer that also recomputes the hash.
 */
function verifyKitResultIntegrity(value: OmegaCodeWorkerAdapterKitResult): void {
  const gates = value.gates as readonly OmegaCodeWorkerAdapterKitGate[];
  const status = kitStatus(gates);
  if (value.status !== status) {
    throw new Error(`Invalid code worker adapter kit result: status ${value.status} does not match its gates (${status}).`);
  }
  if (value.ready !== (status === "passed")) {
    throw new Error(`Invalid code worker adapter kit result: ready ${String(value.ready)} does not match status ${status}.`);
  }
  const shape = compact({
    protocol: value.protocol,
    adapterId: value.adapterId,
    generatedAt: value.generatedAt,
    status: value.status,
    ready: value.ready,
    manifest: delegatedWorkerAdapterManifestToJson(value.manifest),
    lanePolicy: value.lanePolicy,
    gates: value.gates,
    evidence: value.evidence,
    summary: value.summary,
    metadata: value.metadata
  });
  if (stableFingerprint(shape) !== value.fingerprint) {
    throw new Error("Invalid code worker adapter kit result: fingerprint does not match its contents; the kit was edited.");
  }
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

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export * from "./claude-code-worker.js";
