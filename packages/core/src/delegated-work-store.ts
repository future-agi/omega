import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  delegatedWorkArtifactToJson,
  isOmegaCodeAgentSession,
  isOmegaCodeWorkerReplSession,
  isOmegaCodeWorkerPrototypeProof,
  isOmegaCapabilityRuntimeMeshPlan,
  isDelegatedWorkSession,
  isOmegaCodeReviewReceipt,
  isOmegaDelegatedWorkDispatchPlan,
  isOmegaDelegatedWorkDispatchRunEval,
  isOmegaDelegatedWorkDispatchRunReceipt,
  isOmegaDelegatedWorkerSupervisorPoolEval,
  isOmegaDelegatedWorkerSupervisorPoolReceipt,
  isOmegaInteractiveWorkerSession,
  isOmegaInteractiveWorkerSessionEval,
  isOmegaInteractiveWorkerResponderPolicyOptimizationProfile,
  isOmegaDelegatedWorkTeamOptimizationProfile,
  isOmegaMergeReconciliationReceipt,
  isOmegaRestCycleConsolidation,
  isOmegaWorktreeLease,
  isOmegaWorktreeScopeHandoffEval,
  summarizeDelegatedWorkSession,
  summarizeOmegaCodeAgentSession,
  summarizeOmegaCodeWorkerReplSession,
  summarizeOmegaCodeWorkerPrototypeProof,
  summarizeOmegaCapabilityRuntimeMeshPlan,
  summarizeOmegaCodeReviewReceipt,
  summarizeOmegaDelegatedWorkDispatchPlan,
  summarizeOmegaDelegatedWorkDispatchRunEval,
  summarizeOmegaDelegatedWorkDispatchRunReceipt,
  summarizeOmegaDelegatedWorkerSupervisorPoolEval,
  summarizeOmegaDelegatedWorkerSupervisorPoolReceipt,
  summarizeOmegaInteractiveWorkerSession,
  summarizeOmegaInteractiveWorkerSessionEval,
  summarizeOmegaInteractiveWorkerResponderPolicyOptimizationProfile,
  summarizeOmegaDelegatedWorkTeamOptimizationProfile,
  summarizeOmegaMergeReconciliationReceipt,
  summarizeOmegaRestCycleConsolidation,
  summarizeOmegaWorktreeLease,
  summarizeOmegaWorktreeScopeHandoffEval,
  type DelegatedWorkSession,
  type OmegaCodeReviewReceipt,
  type OmegaDelegatedWorkArtifact,
  type OmegaCodeAgentSession,
  type OmegaCodeWorkerPrototypeProof,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval,
  type OmegaInteractiveWorkerResponderPolicyOptimizationProfile,
  type OmegaMergeReconciliationReceipt,
  type OmegaRestCycleConsolidation,
  type OmegaWorktreeLease
} from "./delegated-work.js";
import {
  isOmegaCodeWorkerPatchReleaseGate,
  summarizeOmegaCodeWorkerPatchReleaseGate
} from "./code-worker-patch-release-gate.js";
import {
  isOmegaWorkerRecoveryExecution,
  summarizeOmegaWorkerRecoveryExecution
} from "./worker-recovery-execution.js";
import {
  isOmegaWorkerPatchCapture,
  isOmegaWorkerPatchComparison,
  isOmegaWorkerPatchPolicyEval,
  summarizeOmegaWorkerPatchComparison,
  summarizeOmegaWorkerPatchCapture,
  summarizeOmegaWorkerPatchPolicyEval
} from "./worker-patch-capture.js";
import { withFileStoreLock } from "./file-store-lock.js";
import { createId } from "./id.js";
import type { JsonObject } from "./types.js";

/**
 * Single source of truth for delegated-work artifact kinds. The kind type is
 * DERIVED from this array, and every consumer that validates a kind (the store
 * guard, the server query validator, the CLI `--kind` parser) reads from it, so
 * adding a kind here is the only edit needed and no consumer can silently drift.
 */
export const OMEGA_DELEGATED_WORK_ARTIFACT_KINDS = [
  "worktree_lease",
  "worktree_scope_handoff_eval",
  "delegated_work_session",
  "code_review_receipt",
  "merge_reconciliation_receipt",
  "rest_cycle_consolidation",
  "dispatch_plan",
  "dispatch_run_receipt",
  "worker_supervisor_pool_receipt",
  "worker_supervisor_pool_eval",
  "interactive_worker_session",
  "interactive_worker_session_eval",
  "responder_policy_optimization_profile",
  "capability_runtime_mesh_plan",
  "code_agent_session",
  "code_worker_repl_session",
  "code_worker_prototype_proof",
  "dispatch_run_eval",
  "team_optimization_profile",
  "worker_patch_capture",
  "worker_patch_comparison",
  "worker_patch_policy_eval",
  "code_worker_patch_release_gate",
  "worker_recovery_execution"
] as const;

export type OmegaDelegatedWorkArtifactKind = (typeof OMEGA_DELEGATED_WORK_ARTIFACT_KINDS)[number];

export interface OmegaDelegatedWorkArtifactRecordCreateInput {
  readonly artifact: OmegaDelegatedWorkArtifact | unknown;
  readonly id?: string;
  readonly source?: string;
  readonly tags?: readonly string[];
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkArtifactRecord {
  readonly id: string;
  readonly artifactId: string;
  readonly protocol: string;
  readonly kind: OmegaDelegatedWorkArtifactKind;
  readonly status: string;
  readonly createdAt: string;
  readonly artifactCreatedAt: string;
  readonly fingerprint: string;
  readonly source?: string;
  readonly tags: readonly string[];
  readonly summary: JsonObject;
  readonly artifact: OmegaDelegatedWorkArtifact;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly sessionId?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkArtifactRecordFilter {
  readonly protocol?: string;
  readonly kind?: OmegaDelegatedWorkArtifactKind;
  readonly status?: string;
  readonly source?: string;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly sessionId?: string;
  readonly tag?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}

export interface OmegaDelegatedWorkArtifactStore {
  save(input: OmegaDelegatedWorkArtifactRecordCreateInput | OmegaDelegatedWorkArtifactRecord): Promise<OmegaDelegatedWorkArtifactRecord>;
  get(id: string): Promise<OmegaDelegatedWorkArtifactRecord | undefined>;
  list(filter?: OmegaDelegatedWorkArtifactRecordFilter): Promise<OmegaDelegatedWorkArtifactRecord[]>;
}

interface OmegaDelegatedWorkArtifactStorePayload {
  readonly version: 1;
  readonly records: readonly OmegaDelegatedWorkArtifactRecord[];
}

export class InMemoryOmegaDelegatedWorkArtifactStore implements OmegaDelegatedWorkArtifactStore {
  private readonly records = new Map<string, OmegaDelegatedWorkArtifactRecord>();

  async save(input: OmegaDelegatedWorkArtifactRecordCreateInput | OmegaDelegatedWorkArtifactRecord): Promise<OmegaDelegatedWorkArtifactRecord> {
    const record = normalizeOmegaDelegatedWorkArtifactRecord(input);
    const current = this.records.get(record.id);
    if (current !== undefined) {
      assertDelegatedWorkArtifactRecordIdentity(current, record);
      return current;
    }
    this.records.set(record.id, record);
    return record;
  }

  async get(id: string): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
    return this.records.get(id);
  }

  async list(filter?: OmegaDelegatedWorkArtifactRecordFilter): Promise<OmegaDelegatedWorkArtifactRecord[]> {
    return filterOmegaDelegatedWorkArtifactRecords(Array.from(this.records.values()), filter);
  }
}

export class FileOmegaDelegatedWorkArtifactStore implements OmegaDelegatedWorkArtifactStore {
  constructor(private readonly filePath: string) {}

  async save(input: OmegaDelegatedWorkArtifactRecordCreateInput | OmegaDelegatedWorkArtifactRecord): Promise<OmegaDelegatedWorkArtifactRecord> {
    return withFileStoreLock(this.filePath, "delegated-work artifact store", async () => {
      const records = await this.readRecords();
      const record = normalizeOmegaDelegatedWorkArtifactRecord(input);
      const current = records.get(record.id);
      if (current !== undefined) {
        assertDelegatedWorkArtifactRecordIdentity(current, record);
        return current;
      }
      records.set(record.id, record);
      await this.flush(records);
      return record;
    });
  }

  async get(id: string): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
    return (await this.readRecords()).get(id);
  }

  async list(filter?: OmegaDelegatedWorkArtifactRecordFilter): Promise<OmegaDelegatedWorkArtifactRecord[]> {
    const records = await this.readRecords();
    return filterOmegaDelegatedWorkArtifactRecords(Array.from(records.values()), filter);
  }

  // Readers use their own snapshot and cannot replace a locked writers pending records.
  private async readRecords(): Promise<Map<string, OmegaDelegatedWorkArtifactRecord>> {
    const next = new Map<string, OmegaDelegatedWorkArtifactRecord>();
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const records = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(raw.records)
          ? raw.records
          : [];
      for (const record of records.filter(isOmegaDelegatedWorkArtifactRecord).map(normalizeOmegaDelegatedWorkArtifactRecord)) {
        const current = next.get(record.id);
        if (current !== undefined) {
          assertDelegatedWorkArtifactRecordIdentity(current, record);
          continue;
        }
        next.set(record.id, record);
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return next;
  }

  private async flush(records: ReadonlyMap<string, OmegaDelegatedWorkArtifactRecord>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${createId("delegated_work_store_tmp")}.tmp`;
    const payload: OmegaDelegatedWorkArtifactStorePayload = {
      version: 1,
      records: sortedOmegaDelegatedWorkArtifactRecords(Array.from(records.values())).map(omegaDelegatedWorkArtifactRecordToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export function createOmegaDelegatedWorkArtifactRecord(input: OmegaDelegatedWorkArtifactRecordCreateInput): OmegaDelegatedWorkArtifactRecord {
  const artifact = parseOmegaDelegatedWorkArtifact(input.artifact);
  const kind = delegatedWorkArtifactKind(artifact);
  const artifactId = delegatedWorkArtifactId(artifact);
  const status = delegatedWorkArtifactStatus(artifact);
  const artifactCreatedAt = delegatedWorkArtifactCreatedAt(artifact);
  const fingerprint = delegatedWorkArtifactFingerprint(artifact);
  const id = optionalText(input.id) ?? `odw-${fingerprint.slice(0, 16)}`;
  return cleanObject({
    id,
    artifactId,
    protocol: artifact.protocol,
    kind,
    status,
    createdAt: optionalText(input.createdAt) ?? new Date().toISOString(),
    artifactCreatedAt,
    fingerprint,
    source: optionalText(input.source),
    tags: uniqueStrings([
      "delegated-work",
      kind,
      artifact.protocol,
      status,
      ...(input.tags ?? [])
    ]),
    summary: delegatedWorkArtifactSummary(artifact),
    artifact,
    planId: delegatedWorkArtifactPlanId(artifact),
    workItemId: delegatedWorkArtifactWorkItemId(artifact),
    sessionId: delegatedWorkArtifactSessionId(artifact),
    metadata: input.metadata
  }) as unknown as OmegaDelegatedWorkArtifactRecord;
}

export function omegaDelegatedWorkArtifactRecordToJson(record: OmegaDelegatedWorkArtifactRecord): OmegaDelegatedWorkArtifactRecord {
  return cleanObject({
    id: record.id,
    artifactId: record.artifactId,
    protocol: record.protocol,
    kind: record.kind,
    status: record.status,
    createdAt: record.createdAt,
    artifactCreatedAt: record.artifactCreatedAt,
    fingerprint: record.fingerprint,
    source: record.source,
    tags: [...record.tags],
    summary: record.summary,
    artifact: delegatedWorkArtifactToJson(record.artifact),
    planId: record.planId,
    workItemId: record.workItemId,
    sessionId: ownField(record, "sessionId"),
    metadata: record.metadata
  }) as unknown as OmegaDelegatedWorkArtifactRecord;
}

export function filterOmegaDelegatedWorkArtifactRecords(
  records: readonly OmegaDelegatedWorkArtifactRecord[],
  filter: OmegaDelegatedWorkArtifactRecordFilter = {}
): OmegaDelegatedWorkArtifactRecord[] {
  const tags = uniqueStrings([...(filter.tags ?? []), ...(filter.tag !== undefined ? [filter.tag] : [])]);
  const filtered = sortedOmegaDelegatedWorkArtifactRecords(records).filter((record) => {
    if (filter.protocol !== undefined && record.protocol !== filter.protocol) return false;
    if (filter.kind !== undefined && record.kind !== filter.kind) return false;
    if (ownField(filter, "status") !== undefined && record.status !== ownField(filter, "status")) return false;
    if (filter.source !== undefined && record.source !== filter.source) return false;
    if (filter.planId !== undefined && record.planId !== filter.planId) return false;
    if (filter.workItemId !== undefined && record.workItemId !== filter.workItemId) return false;
    if (ownField(filter, "sessionId") !== undefined && ownField(record, "sessionId") !== ownField(filter, "sessionId")) return false;
    return tags.every((tag) => record.tags.includes(tag));
  });
  if (filter.limit === undefined) {
    return filtered;
  }
  const limit = Math.max(0, Math.floor(filter.limit));
  return limit === 0 ? [] : filtered.slice(-limit);
}

export function latestOmegaWorktreeLeaseRecords(
  records: readonly OmegaDelegatedWorkArtifactRecord[]
): OmegaDelegatedWorkArtifactRecord[] {
  const latestByLeaseId = new Map<string, OmegaDelegatedWorkArtifactRecord>();
  for (const record of sortedOmegaDelegatedWorkArtifactRecords(records)) {
    const lease = omegaWorktreeLeaseFromDelegatedWorkRecord(record);
    if (lease === undefined) {
      continue;
    }
    latestByLeaseId.set(lease.leaseId, record);
  }
  return sortedOmegaDelegatedWorkArtifactRecords(Array.from(latestByLeaseId.values()));
}

export function activeOmegaWorktreeLeaseRecords(
  records: readonly OmegaDelegatedWorkArtifactRecord[]
): OmegaDelegatedWorkArtifactRecord[] {
  return latestOmegaWorktreeLeaseRecords(records).filter((record) => omegaWorktreeLeaseFromDelegatedWorkRecord(record)?.status === "active");
}

export function parseOmegaDelegatedWorkArtifact(value: OmegaDelegatedWorkArtifact | unknown): OmegaDelegatedWorkArtifact {
  if (isOmegaWorktreeLease(value)) {
    return value;
  }
  if (isOmegaWorktreeScopeHandoffEval(value)) {
    return value;
  }
  if (isDelegatedWorkSession(value)) {
    return value;
  }
  if (isOmegaCodeReviewReceipt(value)) {
    return value;
  }
  if (isOmegaMergeReconciliationReceipt(value)) {
    return value;
  }
  if (isOmegaRestCycleConsolidation(value)) {
    return value;
  }
  if (isOmegaDelegatedWorkDispatchPlan(value)) {
    return value;
  }
  if (isOmegaDelegatedWorkDispatchRunReceipt(value)) {
    return value;
  }
  if (isOmegaDelegatedWorkerSupervisorPoolReceipt(value)) {
    return value;
  }
  if (isOmegaDelegatedWorkerSupervisorPoolEval(value)) {
    return value;
  }
  if (isOmegaInteractiveWorkerSession(value)) {
    return value;
  }
  if (isOmegaInteractiveWorkerSessionEval(value)) {
    return value;
  }
  if (isOmegaInteractiveWorkerResponderPolicyOptimizationProfile(value)) {
    return value;
  }
  if (isOmegaCapabilityRuntimeMeshPlan(value)) {
    return value;
  }
  if (isOmegaCodeAgentSession(value)) {
    return value;
  }
  if (isOmegaCodeWorkerReplSession(value)) {
    return value;
  }
  if (isOmegaCodeWorkerPrototypeProof(value)) {
    return value;
  }
  if (isOmegaDelegatedWorkDispatchRunEval(value)) {
    return value;
  }
  if (isOmegaDelegatedWorkTeamOptimizationProfile(value)) {
    return value;
  }
  if (isOmegaCodeWorkerPatchReleaseGate(value)) {
    return value;
  }
  if (isOmegaWorkerPatchCapture(value)) {
    return value;
  }
  if (isOmegaWorkerRecoveryExecution(value)) {
    return value;
  }
  if (isOmegaWorkerPatchComparison(value)) {
    return value;
  }
  if (isOmegaWorkerPatchPolicyEval(value)) {
    return value;
  }
  throw new Error("Unsupported Omega delegated-work artifact.");
}

export function isOmegaDelegatedWorkArtifactRecord(value: unknown): value is OmegaDelegatedWorkArtifactRecord {
  return isJsonObject(value)
    && typeof value.id === "string"
    && typeof value.artifactId === "string"
    && typeof value.protocol === "string"
    && isOmegaDelegatedWorkArtifactKind(value.kind)
    && typeof ownField(value, "status") === "string"
    && typeof value.createdAt === "string"
    && typeof value.artifactCreatedAt === "string"
    && typeof value.fingerprint === "string"
    && (value.source === undefined || typeof value.source === "string")
    && Array.isArray(value.tags)
    && value.tags.every((tag) => typeof tag === "string")
    && isJsonObject(value.summary)
    && isJsonObject(value.artifact)
    && (value.planId === undefined || typeof value.planId === "string")
    && (value.workItemId === undefined || typeof value.workItemId === "string")
    && (ownField(value, "sessionId") === undefined || typeof ownField(value, "sessionId") === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function normalizeOmegaDelegatedWorkArtifactRecord(
  input: OmegaDelegatedWorkArtifactRecordCreateInput | OmegaDelegatedWorkArtifactRecord
): OmegaDelegatedWorkArtifactRecord {
  if (isOmegaDelegatedWorkArtifactRecord(input)) {
    const record = createOmegaDelegatedWorkArtifactRecord(cleanObject({
      id: input.id,
      artifact: input.artifact,
      source: input.source,
      tags: input.tags,
      createdAt: input.createdAt,
      metadata: input.metadata
    }) as unknown as OmegaDelegatedWorkArtifactRecordCreateInput);
    if (input.fingerprint !== record.fingerprint) {
      throw new Error(
        `Omega delegated-work artifact record fingerprint mismatch for ${input.id}: expected ${record.fingerprint}, received ${input.fingerprint}.`
      );
    }
    return omegaDelegatedWorkArtifactRecordToJson(record);
  }
  return omegaDelegatedWorkArtifactRecordToJson(createOmegaDelegatedWorkArtifactRecord(input));
}

function assertDelegatedWorkArtifactRecordIdentity(
  current: OmegaDelegatedWorkArtifactRecord,
  next: OmegaDelegatedWorkArtifactRecord
): void {
  if (current.fingerprint !== next.fingerprint) {
    throw new Error(
      `Omega delegated-work artifact record identity conflict for ${next.id}: existing fingerprint ${current.fingerprint} differs from ${next.fingerprint}.`
    );
  }
}

function delegatedWorkArtifactKind(artifact: OmegaDelegatedWorkArtifact): OmegaDelegatedWorkArtifactKind {
  if (isOmegaWorkerRecoveryExecution(artifact)) return "worker_recovery_execution";
  if (isOmegaCodeWorkerPatchReleaseGate(artifact)) return "code_worker_patch_release_gate";
  if (isOmegaWorkerPatchPolicyEval(artifact)) return "worker_patch_policy_eval";
  if (isOmegaWorkerPatchComparison(artifact)) return "worker_patch_comparison";
  if (isOmegaWorkerPatchCapture(artifact)) return "worker_patch_capture";
  if (isOmegaWorktreeScopeHandoffEval(artifact)) return "worktree_scope_handoff_eval";
  if (isOmegaWorktreeLease(artifact)) return "worktree_lease";
  if (isDelegatedWorkSession(artifact)) return "delegated_work_session";
  if (isOmegaCodeReviewReceipt(artifact)) return "code_review_receipt";
  if (isOmegaMergeReconciliationReceipt(artifact)) return "merge_reconciliation_receipt";
  if (isOmegaRestCycleConsolidation(artifact)) return "rest_cycle_consolidation";
  if (isOmegaDelegatedWorkTeamOptimizationProfile(artifact)) return "team_optimization_profile";
  if (isOmegaInteractiveWorkerResponderPolicyOptimizationProfile(artifact)) return "responder_policy_optimization_profile";
  if (isOmegaCapabilityRuntimeMeshPlan(artifact)) return "capability_runtime_mesh_plan";
  if (isOmegaCodeAgentSession(artifact)) return "code_agent_session";
  if (isOmegaCodeWorkerReplSession(artifact)) return "code_worker_repl_session";
  if (isOmegaCodeWorkerPrototypeProof(artifact)) return "code_worker_prototype_proof";
  if (isOmegaDelegatedWorkDispatchRunEval(artifact)) return "dispatch_run_eval";
  if (isOmegaDelegatedWorkerSupervisorPoolEval(artifact)) return "worker_supervisor_pool_eval";
  if (isOmegaInteractiveWorkerSessionEval(artifact)) return "interactive_worker_session_eval";
  if (isOmegaInteractiveWorkerSession(artifact)) return "interactive_worker_session";
  if (isOmegaDelegatedWorkerSupervisorPoolReceipt(artifact)) return "worker_supervisor_pool_receipt";
  if (isOmegaDelegatedWorkDispatchRunReceipt(artifact)) return "dispatch_run_receipt";
  return "dispatch_plan";
}

function delegatedWorkArtifactId(artifact: OmegaDelegatedWorkArtifact): string {
  if (isOmegaWorkerRecoveryExecution(artifact)) return artifact.executionId;
  if (isOmegaCodeWorkerPatchReleaseGate(artifact)) return artifact.gateId;
  if (isOmegaWorkerPatchPolicyEval(artifact)) return artifact.evalId;
  if (isOmegaWorkerPatchComparison(artifact)) return artifact.comparisonId;
  if (isOmegaWorkerPatchCapture(artifact)) return artifact.captureId;
  if (isOmegaWorktreeScopeHandoffEval(artifact)) return artifact.evalId;
  if (isOmegaWorktreeLease(artifact)) return artifact.leaseId;
  if (isDelegatedWorkSession(artifact)) return artifact.sessionId;
  if (isOmegaDelegatedWorkDispatchPlan(artifact)) return artifact.planId;
  if (isOmegaDelegatedWorkDispatchRunReceipt(artifact)) return artifact.receiptId;
  if (isOmegaDelegatedWorkerSupervisorPoolReceipt(artifact)) return artifact.receiptId;
  if (isOmegaDelegatedWorkerSupervisorPoolEval(artifact)) return artifact.evalId;
  if (isOmegaInteractiveWorkerSession(artifact)) return artifact.receiptId;
  if (isOmegaInteractiveWorkerSessionEval(artifact)) return artifact.evalId;
  if (isOmegaInteractiveWorkerResponderPolicyOptimizationProfile(artifact)) return artifact.profileId;
  if (isOmegaCapabilityRuntimeMeshPlan(artifact)) return artifact.meshId;
  if (isOmegaCodeAgentSession(artifact)) return artifact.caseFileId;
  if (isOmegaCodeWorkerReplSession(artifact)) return artifact.replSessionId;
  if (isOmegaCodeWorkerPrototypeProof(artifact)) return artifact.proofId;
  if (isOmegaDelegatedWorkDispatchRunEval(artifact)) return artifact.evalId;
  if (isOmegaDelegatedWorkTeamOptimizationProfile(artifact)) return artifact.profileId;
  return artifact.receiptId;
}

function delegatedWorkArtifactStatus(artifact: OmegaDelegatedWorkArtifact): string {
  if (isOmegaWorkerRecoveryExecution(artifact)) {
    return workerRecoveryExecutionStatus(artifact);
  }
  if (isOmegaCodeWorkerPatchReleaseGate(artifact)) {
    return artifact.stage;
  }
  return artifact.status;
}

function delegatedWorkArtifactCreatedAt(artifact: OmegaDelegatedWorkArtifact): string {
  if (isOmegaWorkerRecoveryExecution(artifact)) return artifact.at;
  if (isOmegaCodeWorkerPatchReleaseGate(artifact)) return artifact.openedAt;
  if (isOmegaWorktreeScopeHandoffEval(artifact)) return artifact.evaluatedAt;
  if (isOmegaWorkerPatchPolicyEval(artifact)) return artifact.evaluatedAt;
  if (isOmegaWorkerPatchComparison(artifact)) return artifact.createdAt;
  if (isOmegaWorkerPatchCapture(artifact)) return artifact.createdAt;
  if (isOmegaWorktreeLease(artifact)) return artifact.createdAt;
  if (isDelegatedWorkSession(artifact)) return artifact.createdAt;
  if (isOmegaCodeReviewReceipt(artifact)) return artifact.reviewedAt;
  if (isOmegaMergeReconciliationReceipt(artifact)) return artifact.reconciledAt;
  if (isOmegaDelegatedWorkDispatchPlan(artifact)) return artifact.createdAt;
  if (isOmegaDelegatedWorkDispatchRunReceipt(artifact)) return artifact.createdAt;
  if (isOmegaDelegatedWorkerSupervisorPoolReceipt(artifact)) return artifact.createdAt;
  if (isOmegaDelegatedWorkerSupervisorPoolEval(artifact)) return artifact.evaluatedAt;
  if (isOmegaInteractiveWorkerSession(artifact)) return artifact.createdAt;
  if (isOmegaInteractiveWorkerSessionEval(artifact)) return artifact.evaluatedAt;
  if (isOmegaInteractiveWorkerResponderPolicyOptimizationProfile(artifact)) return artifact.createdAt;
  if (isOmegaCapabilityRuntimeMeshPlan(artifact)) return artifact.createdAt;
  if (isOmegaCodeAgentSession(artifact)) return artifact.createdAt;
  if (isOmegaCodeWorkerReplSession(artifact)) return artifact.createdAt;
  if (isOmegaCodeWorkerPrototypeProof(artifact)) return artifact.generatedAt;
  if (isOmegaDelegatedWorkDispatchRunEval(artifact)) return artifact.evaluatedAt;
  if (isOmegaDelegatedWorkTeamOptimizationProfile(artifact)) return artifact.createdAt;
  return artifact.consolidatedAt;
}

function delegatedWorkArtifactFingerprint(artifact: OmegaDelegatedWorkArtifact): string {
  return artifact.fingerprint;
}

function delegatedWorkArtifactSummary(artifact: OmegaDelegatedWorkArtifact): JsonObject {
  if (isOmegaWorkerRecoveryExecution(artifact)) return summarizeOmegaWorkerRecoveryExecution(artifact);
  if (isOmegaCodeWorkerPatchReleaseGate(artifact)) return summarizeOmegaCodeWorkerPatchReleaseGate(artifact);
  if (isOmegaWorkerPatchPolicyEval(artifact)) return summarizeOmegaWorkerPatchPolicyEval(artifact);
  if (isOmegaWorkerPatchComparison(artifact)) return summarizeOmegaWorkerPatchComparison(artifact);
  if (isOmegaWorkerPatchCapture(artifact)) return summarizeOmegaWorkerPatchCapture(artifact);
  if (isOmegaWorktreeScopeHandoffEval(artifact)) return summarizeOmegaWorktreeScopeHandoffEval(artifact);
  if (isOmegaWorktreeLease(artifact)) return summarizeOmegaWorktreeLease(artifact);
  if (isDelegatedWorkSession(artifact)) return summarizeDelegatedWorkSession(artifact);
  if (isOmegaCodeReviewReceipt(artifact)) return summarizeOmegaCodeReviewReceipt(artifact);
  if (isOmegaMergeReconciliationReceipt(artifact)) return summarizeOmegaMergeReconciliationReceipt(artifact);
  if (isOmegaDelegatedWorkDispatchPlan(artifact)) return summarizeOmegaDelegatedWorkDispatchPlan(artifact);
  if (isOmegaDelegatedWorkDispatchRunReceipt(artifact)) return summarizeOmegaDelegatedWorkDispatchRunReceipt(artifact);
  if (isOmegaDelegatedWorkerSupervisorPoolReceipt(artifact)) return summarizeOmegaDelegatedWorkerSupervisorPoolReceipt(artifact);
  if (isOmegaDelegatedWorkerSupervisorPoolEval(artifact)) return summarizeOmegaDelegatedWorkerSupervisorPoolEval(artifact);
  if (isOmegaInteractiveWorkerSession(artifact)) return summarizeOmegaInteractiveWorkerSession(artifact);
  if (isOmegaInteractiveWorkerSessionEval(artifact)) return summarizeOmegaInteractiveWorkerSessionEval(artifact);
  if (isOmegaInteractiveWorkerResponderPolicyOptimizationProfile(artifact)) return summarizeOmegaInteractiveWorkerResponderPolicyOptimizationProfile(artifact);
  if (isOmegaCapabilityRuntimeMeshPlan(artifact)) return summarizeOmegaCapabilityRuntimeMeshPlan(artifact);
  if (isOmegaCodeAgentSession(artifact)) return summarizeOmegaCodeAgentSession(artifact);
  if (isOmegaCodeWorkerReplSession(artifact)) return summarizeOmegaCodeWorkerReplSession(artifact);
  if (isOmegaCodeWorkerPrototypeProof(artifact)) return summarizeOmegaCodeWorkerPrototypeProof(artifact);
  if (isOmegaDelegatedWorkDispatchRunEval(artifact)) return summarizeOmegaDelegatedWorkDispatchRunEval(artifact);
  if (isOmegaDelegatedWorkTeamOptimizationProfile(artifact)) return summarizeOmegaDelegatedWorkTeamOptimizationProfile(artifact);
  return summarizeOmegaRestCycleConsolidation(artifact);
}

function delegatedWorkArtifactPlanId(artifact: OmegaDelegatedWorkArtifact): string | undefined {
  if (isOmegaWorkerRecoveryExecution(artifact)) return artifact.planId;
  if (isOmegaCodeWorkerPatchReleaseGate(artifact)) return artifact.planId;
  if (isOmegaWorktreeScopeHandoffEval(artifact)) return artifact.planId;
  if (isOmegaWorkerPatchPolicyEval(artifact)) {
    return uniqueOrUndefined(metadataStringList(artifact.metadata, "planId", "planIds"));
  }
  if (isOmegaDelegatedWorkTeamOptimizationProfile(artifact)) {
    return artifact.planId;
  }
  if (isOmegaInteractiveWorkerResponderPolicyOptimizationProfile(artifact)) {
    return artifact.planId;
  }
  if (isOmegaCapabilityRuntimeMeshPlan(artifact)) {
    return artifact.planId;
  }
  if (isOmegaCodeAgentSession(artifact)) {
    return artifact.planId;
  }
  if (isOmegaCodeWorkerReplSession(artifact)) {
    return uniqueOrUndefined(metadataStringList(artifact.metadata, "planId", "planIds"));
  }
  if (isOmegaCodeWorkerPrototypeProof(artifact)) {
    return uniqueOrUndefined(metadataStringList(artifact.metadata, "planId", "planIds"));
  }
  if (isOmegaDelegatedWorkDispatchRunEval(artifact)) {
    return artifact.planId;
  }
  if (isOmegaDelegatedWorkerSupervisorPoolEval(artifact)) {
    return artifact.planId;
  }
  if (isOmegaInteractiveWorkerSessionEval(artifact)) {
    return artifact.planId;
  }
  if (isOmegaInteractiveWorkerSession(artifact)) {
    return artifact.planId;
  }
  if (isOmegaDelegatedWorkDispatchRunReceipt(artifact)) {
    return artifact.planId;
  }
  if (isOmegaDelegatedWorkerSupervisorPoolReceipt(artifact)) {
    return artifact.planId;
  }
  if (isOmegaDelegatedWorkDispatchPlan(artifact)) {
    return artifact.planId;
  }
  if (isOmegaWorkerPatchCapture(artifact)) {
    return artifact.planId;
  }
  if (isOmegaWorkerPatchComparison(artifact)) {
    return uniqueOrUndefined(metadataStringList(artifact.metadata, "planId", "planIds"));
  }
  if (isDelegatedWorkSession(artifact) || isOmegaCodeReviewReceipt(artifact)) {
    return artifact.planId ?? uniqueOrUndefined(metadataStringList(artifact.metadata, "planId", "planIds"));
  }
  return uniqueOrUndefined(metadataStringList(artifact.metadata, "planId", "planIds"));
}

function delegatedWorkArtifactWorkItemId(artifact: OmegaDelegatedWorkArtifact): string | undefined {
  if (isOmegaCodeWorkerPatchReleaseGate(artifact)) {
    return artifact.workItemId;
  }
  if (isOmegaWorktreeScopeHandoffEval(artifact)) {
    return artifact.workItemId;
  }
  if (isOmegaWorkerPatchPolicyEval(artifact)) {
    return uniqueOrUndefined(metadataStringList(artifact.metadata, "workItemId", "workItemIds"));
  }
  if (isOmegaInteractiveWorkerSessionEval(artifact)) {
    return artifact.workItemId;
  }
  if (isOmegaInteractiveWorkerSession(artifact)) {
    return artifact.workItemId;
  }
  if (isOmegaCodeAgentSession(artifact)) {
    return artifact.workItemId;
  }
  if (isOmegaCodeWorkerReplSession(artifact)) {
    return uniqueOrUndefined(metadataStringList(artifact.metadata, "workItemId", "workItemIds"));
  }
  if (isOmegaCodeWorkerPrototypeProof(artifact)) {
    return uniqueOrUndefined(metadataStringList(artifact.metadata, "workItemId", "workItemIds"));
  }
  if (isOmegaDelegatedWorkDispatchPlan(artifact)) {
    return uniqueOrUndefined(artifact.workItems.map((item) => item.workItemId));
  }
  if (isOmegaWorkerPatchCapture(artifact)) {
    return artifact.workItemId;
  }
  if (isOmegaWorkerPatchComparison(artifact)) {
    return uniqueOrUndefined(metadataStringList(artifact.metadata, "workItemId", "workItemIds"));
  }
  if (isDelegatedWorkSession(artifact) || isOmegaCodeReviewReceipt(artifact)) {
    return artifact.workItemId ?? uniqueOrUndefined(metadataStringList(artifact.metadata, "workItemId", "workItemIds"));
  }
  return uniqueOrUndefined(metadataStringList(artifact.metadata, "workItemId", "workItemIds"));
}

function delegatedWorkArtifactSessionId(artifact: OmegaDelegatedWorkArtifact): string | undefined {
  if (isOmegaWorkerRecoveryExecution(artifact)) return uniqueOrUndefined(artifact.sessionOutcomes.map((outcome) => outcome.sessionId));
  if (isOmegaCodeWorkerPatchReleaseGate(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaWorktreeScopeHandoffEval(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaWorkerPatchPolicyEval(artifact)) return uniqueOrUndefined(metadataStringList(artifact.metadata, "sessionId", "sessionIds"));
  if (isOmegaWorkerPatchComparison(artifact)) return uniqueOrUndefined(metadataStringList(artifact.metadata, "sessionId", "sessionIds"));
  if (isOmegaWorkerPatchCapture(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaDelegatedWorkTeamOptimizationProfile(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaInteractiveWorkerResponderPolicyOptimizationProfile(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaCapabilityRuntimeMeshPlan(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaCodeAgentSession(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaCodeWorkerReplSession(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaCodeWorkerPrototypeProof(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaDelegatedWorkDispatchRunEval(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaDelegatedWorkerSupervisorPoolEval(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaInteractiveWorkerSessionEval(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaInteractiveWorkerSession(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaDelegatedWorkDispatchRunReceipt(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaDelegatedWorkerSupervisorPoolReceipt(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaDelegatedWorkDispatchPlan(artifact)) return ownField(artifact, "sessionId");
  if (isDelegatedWorkSession(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaCodeReviewReceipt(artifact)) return ownField(artifact, "sessionId");
  if (isOmegaMergeReconciliationReceipt(artifact) || isOmegaRestCycleConsolidation(artifact)) return uniqueOrUndefined(artifact.sessionIds);
  return uniqueOrUndefined(metadataStringList(artifact.metadata, "sessionId", "sessionIds"));
}

function sortedOmegaDelegatedWorkArtifactRecords<T extends OmegaDelegatedWorkArtifactRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.artifactCreatedAt !== right.artifactCreatedAt) return left.artifactCreatedAt.localeCompare(right.artifactCreatedAt);
    // Stable sort preserves the store's insertion order for equal timestamps.
    return 0;
  });
}

function omegaWorktreeLeaseFromDelegatedWorkRecord(record: OmegaDelegatedWorkArtifactRecord): OmegaWorktreeLease | undefined {
  return record.kind === "worktree_lease" && isOmegaWorktreeLease(record.artifact) ? record.artifact : undefined;
}

function isOmegaDelegatedWorkArtifactKind(value: unknown): value is OmegaDelegatedWorkArtifactKind {
  return typeof value === "string" && (OMEGA_DELEGATED_WORK_ARTIFACT_KINDS as readonly string[]).includes(value);
}

function optionalText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function uniqueOrUndefined(values: readonly string[]): string | undefined {
  const unique = uniqueStrings(values);
  return unique.length === 1 ? unique[0] : undefined;
}

function metadataStringList(metadata: JsonObject | undefined, singular: string, plural: string): string[] {
  if (metadata === undefined) {
    return [];
  }
  const values: string[] = [];
  const single = ownField(metadata, singular); // the metadata's own ids (P-POLL PP-56; SWEEP-RESULTS)
  if (typeof single === "string" && single.trim()) {
    values.push(single.trim());
  }
  const many = ownField(metadata, plural);
  if (Array.isArray(many)) {
    values.push(...many.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim()));
  }
  return uniqueStrings(values);
}

function workerRecoveryExecutionStatus(artifact: { readonly counts: { readonly missing: number; readonly resumed: number; readonly restarted: number; readonly needsInput: number; readonly redelivered: number; readonly alreadyRedelivered: number; readonly transitionsApplied: number } }): string {
  if (artifact.counts.missing > 0) {
    return "attention_required";
  }
  if (
    artifact.counts.resumed > 0 ||
    artifact.counts.restarted > 0 ||
    artifact.counts.needsInput > 0 ||
    artifact.counts.redelivered > 0 ||
    artifact.counts.alreadyRedelivered > 0 ||
    artifact.counts.transitionsApplied > 0
  ) {
    return "applied";
  }
  return "blocked";
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "./own-fields.js";
import { parseJsonOfFile } from "@omega/memory/json-fault";
