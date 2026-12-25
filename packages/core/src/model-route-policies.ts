import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileStoreLock } from "./file-store-lock.js";
import { nowIso } from "./id.js";
import {
  createModelRouteOptimizationRecommendation,
  type ModelRouteOptimizationOptions,
  ModelRouteOptimizationRecommendation,
  ModelRoutePolicyRecommendation,
  ModelRoutePriorityRecommendation,
  ModelRouteProviderOptimizationStats
} from "./optimization.js";
import {
  planPolicyPromotion,
  previousPolicyVersion,
  SUPERSEDED_POLICY_STATUS
} from "./policy-promotion.js";
import type { JsonObject, TraceEvent } from "./types.js";
export type ModelRoutePolicyStatus = "candidate" | "accepted" | "promoted" | "superseded" | "retired";
export type ModelRoutePolicyPromotionStatus = "accepted" | "promoted";

/** Input of `createModelRoutePolicyRecord`: a routing recommendation to record as a versioned policy. */
export interface ModelRoutePolicyCreateInput {
  /** The routing recommendation the policy records. */
  readonly recommendation: ModelRouteOptimizationRecommendation;
  /** The policy id; a new version is recorded under it. When absent, the recommended policy's id. */
  readonly policyId?: string;
  /** The router the policy applies to. When absent, the recommendation's router. */
  readonly routerId?: string;
  /**
   * The record's status: `"candidate"`, `"accepted"`, `"promoted"`, `"superseded"` or `"retired"`.
   *
   * @default "candidate"
   */
  readonly status?: ModelRoutePolicyStatus;
  /** The release the policy belongs to. */
  readonly releaseId?: string;
  /** Who owns the policy. */
  readonly ownerId?: string;
  /** Who reviewed the policy. */
  readonly reviewerId?: string;
  /** The reviewer's notes. */
  readonly reviewNotes?: string;
  /** Tags recorded on the policy; `model-route-policy` is always added. */
  readonly tags?: readonly string[];
  /** Free-form JSON recorded on the policy. */
  readonly metadata?: JsonObject;
}

/** Input of `reviewModelRoutePolicyRecord`: the new status and the review details. */
export interface ModelRoutePolicyReviewInput {
  /** The new status. Any status other than `"candidate"` records the review time. */
  readonly status: ModelRoutePolicyStatus;
  /** Who reviewed the policy. When absent, the record's current reviewer is kept. */
  readonly reviewerId?: string;
  /** The reviewer's notes. When absent, the record's current notes are kept. */
  readonly reviewNotes?: string;
  /** The release the policy belongs to. When absent, the record's current release is kept. */
  readonly releaseId?: string;
  /** Free-form JSON merged into the record's metadata. */
  readonly metadata?: JsonObject;
}

export interface ModelRoutePolicyApplicationInput {
  readonly recommendation: ModelRouteOptimizationRecommendation;
  readonly policyId?: string;
  readonly status?: ModelRoutePolicyPromotionStatus;
  readonly minConfidence?: number;
  readonly releaseId?: string;
  readonly ownerId?: string;
  readonly reviewerId?: string;
  readonly reviewNotes?: string;
  readonly tags?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface ModelRoutePolicyApplicationPlan {
  readonly ready: boolean;
  readonly reasons: readonly string[];
  readonly createInput?: ModelRoutePolicyCreateInput;
  readonly summary: JsonObject;
}

export interface ModelRoutePolicyRecord {
  readonly id: string;
  readonly policyId: string;
  readonly version: number;
  readonly status: ModelRoutePolicyStatus;
  readonly fingerprint: string;
  readonly routerId: string;
  readonly optimizationRecommendationId: string;
  readonly action: ModelRouteOptimizationRecommendation["action"];
  readonly reason: string;
  readonly confidence: number;
  readonly fallbackRate: number;
  readonly routedCalls: number;
  readonly policy: ModelRoutePolicyRecommendation;
  readonly routePriorities: readonly ModelRoutePriorityRecommendation[];
  readonly providerStats: readonly ModelRouteProviderOptimizationStats[];
  readonly evalGate: ModelRouteOptimizationRecommendation["evalGate"];
  readonly releaseId?: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly ownerId?: string;
  readonly reviewerId?: string;
  readonly reviewedAt?: string;
  readonly reviewNotes?: string;
  readonly previousVersionId?: string;
  readonly metadata?: JsonObject;
}

/** Narrows a list of route-policy records. Each field set must match; results come newest first. */
export interface ModelRoutePolicyRecordFilter {
  /** Only records of this policy id (or with this record id). */
  readonly policyId?: string;
  /** Only records for this router. */
  readonly routerId?: string;
  /** Only records with this status. */
  readonly status?: ModelRoutePolicyStatus;
  /** Only records with one of these statuses. */
  readonly statuses?: readonly ModelRoutePolicyStatus[];
  /** Only records for this release. */
  readonly releaseId?: string;
  /** Only records with this owner. */
  readonly ownerId?: string;
  /** Only records with this reviewer. */
  readonly reviewerId?: string;
  /** Only records that carry this tag. */
  readonly tag?: string;
  /** Only records that carry every one of these tags. */
  readonly tags?: readonly string[];
  /** Keep only the first this many matching records (the newest). */
  readonly limit?: number;
}

export interface ModelRoutePolicyRouterPatch {
  readonly routerId: string;
  readonly policy: ModelRoutePolicyRecommendation;
  readonly routePriorities: readonly ModelRoutePriorityRecommendation[];
  readonly evalGate: ModelRouteOptimizationRecommendation["evalGate"];
  readonly sourcePolicyRecordId: string;
  readonly sourcePolicyVersion: number;
  readonly rollbackPolicyRecordId?: string;
}

export type ModelRoutePolicyRollbackRehearsalStatus = "ready" | "blocked";
export type ModelRoutePolicyRollbackCheckStatus = "passed" | "failed" | "warning";
export type ModelRoutePolicyRollbackApplicationStatus = "applied" | "dry_run" | "needs_approval" | "blocked";
export type ModelRoutePolicyProductionComparisonStatus = "healthy" | "watch" | "rollback_recommended" | "insufficient_evidence";
export type ModelRoutePolicyProductionComparisonCheckStatus = "passed" | "warning" | "failed";

export interface ModelRoutePolicyRollbackCheck {
  readonly id: string;
  readonly status: ModelRoutePolicyRollbackCheckStatus;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface ModelRoutePolicyRollbackRehearsalOptions {
  readonly generatedAt?: string;
  readonly requireReleaseReadyCurrent?: boolean;
  readonly requireReleaseReadyRollback?: boolean;
  readonly expectedRollbackPolicyRecordId?: string;
  readonly metadata?: JsonObject;
}

export interface ModelRoutePolicyRollbackRehearsal {
  readonly id: string;
  readonly currentPolicyRecordId: string;
  readonly rollbackPolicyRecordId?: string;
  readonly policyId: string;
  readonly routerId: string;
  readonly generatedAt: string;
  readonly status: ModelRoutePolicyRollbackRehearsalStatus;
  readonly restorable: boolean;
  readonly checks: readonly ModelRoutePolicyRollbackCheck[];
  readonly routerPatch?: ModelRoutePolicyRouterPatch;
  readonly fingerprint: string;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

export interface ModelRoutePolicyRollbackApplicationOptions {
  readonly execute?: boolean;
  readonly approved?: boolean;
  readonly approvalId?: string;
  readonly approvedBy?: string;
  readonly reason?: string;
  readonly generatedAt?: string;
  readonly metadata?: JsonObject;
}

export interface ModelRoutePolicyRollbackApplication {
  readonly id: string;
  readonly currentPolicyRecordId: string;
  readonly rollbackPolicyRecordId: string;
  readonly rehearsalId: string;
  readonly policyId: string;
  readonly routerId: string;
  readonly generatedAt: string;
  readonly mode: "dry_run" | "apply";
  readonly status: ModelRoutePolicyRollbackApplicationStatus;
  readonly approved: boolean;
  readonly passed: boolean;
  readonly restoredPolicy?: ModelRoutePolicyRecord;
  readonly retiredPolicy?: ModelRoutePolicyRecord;
  readonly routerPatch?: ModelRoutePolicyRouterPatch;
  readonly approval?: JsonObject;
  readonly fingerprint: string;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

export interface ModelRoutePolicyProductionComparisonOptions {
  readonly generatedAt?: string;
  readonly minObservedCalls?: number;
  readonly maxFallbackRate?: number;
  readonly fallbackRegressionTolerance?: number;
  readonly minExpectedProviderSelectionRate?: number;
  readonly expectedPolicyId?: string;
  readonly requirePolicyIdMatch?: boolean;
  readonly metadata?: JsonObject;
}

export interface ModelRoutePolicyProductionComparisonCheck {
  readonly id: string;
  readonly status: ModelRoutePolicyProductionComparisonCheckStatus;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface ModelRoutePolicyProductionComparison {
  readonly id: string;
  readonly policyRecordId: string;
  readonly rollbackPolicyRecordId?: string;
  readonly policyId: string;
  readonly routerId: string;
  readonly generatedAt: string;
  readonly status: ModelRoutePolicyProductionComparisonStatus;
  readonly passed: boolean;
  readonly rollbackRecommended: boolean;
  readonly checks: readonly ModelRoutePolicyProductionComparisonCheck[];
  readonly baseline: JsonObject;
  readonly observed: JsonObject;
  readonly deltas: JsonObject;
  readonly recommendation: ModelRouteOptimizationRecommendation;
  readonly fingerprint: string;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

/**
 * Versioned model-route policies, created from route optimization recommendations and reviewed before
 * use. `InMemoryModelRoutePolicyStore` and `FileModelRoutePolicyStore` implement it. Promoting a
 * version supersedes the promoted version before it for the same policy and router.
 */
export interface ModelRoutePolicyStore {
  save(input: ModelRoutePolicyCreateInput): Promise<ModelRoutePolicyRecord>;
  get(id: string): Promise<ModelRoutePolicyRecord | undefined>;
  latest(filter?: ModelRoutePolicyRecordFilter | string): Promise<ModelRoutePolicyRecord | undefined>;
  list(filter?: ModelRoutePolicyRecordFilter | string): Promise<ModelRoutePolicyRecord[]>;
  review(id: string, input: ModelRoutePolicyReviewInput): Promise<ModelRoutePolicyRecord>;
  promote(id: string, input?: Omit<ModelRoutePolicyReviewInput, "status">): Promise<ModelRoutePolicyRecord>;
  retire(id: string, input?: Omit<ModelRoutePolicyReviewInput, "status">): Promise<ModelRoutePolicyRecord>;
}

interface ModelRoutePolicyStorePayload {
  readonly version: 1;
  readonly policies: readonly ModelRoutePolicyRecord[];
}

/** Keeps model-route policy records in memory. They are lost when the process exits. */
export class InMemoryModelRoutePolicyStore implements ModelRoutePolicyStore {
  private readonly records = new Map<string, ModelRoutePolicyRecord>();

  /**
   * Records a policy version, numbered one after the latest for the same policy and router. Returns the
   * latest record instead when nothing changed.
   */
  async save(input: ModelRoutePolicyCreateInput): Promise<ModelRoutePolicyRecord> {
    const existing = Array.from(this.records.values());
    const record = createModelRoutePolicyRecord(input, existing);
    this.applyWrite(planModelRoutePolicyWrite(record, existing, {
      created: !existing.some((candidate) => candidate.id === record.id)
    }));
    return record;
  }

  /** The record with this id, or `undefined`. */
  async get(id: string): Promise<ModelRoutePolicyRecord | undefined> {
    return this.records.get(id);
  }

  /** The most recently updated record matching the filter, or `undefined`. */
  async latest(filter?: ModelRoutePolicyRecordFilter | string): Promise<ModelRoutePolicyRecord | undefined> {
    return selectModelRoutePolicyRecord(Array.from(this.records.values()), filter);
  }

  /** Records matching the filter. */
  async list(filter?: ModelRoutePolicyRecordFilter | string): Promise<ModelRoutePolicyRecord[]> {
    return filterModelRoutePolicyRecords(Array.from(this.records.values()), filter);
  }

  /**
   * Sets a record's status, with optional reviewer, notes and release id. Throws when the id is
   * unknown.
   */
  async review(id: string, input: ModelRoutePolicyReviewInput): Promise<ModelRoutePolicyRecord> {
    const current = this.records.get(id);
    if (current === undefined) {
      throw new Error(`Model route policy not found: ${id}`);
    }
    const reviewed = reviewModelRoutePolicyRecord(current, input);
    this.applyWrite(planModelRoutePolicyWrite(reviewed, Array.from(this.records.values())));
    return reviewed;
  }

  /** Marks a record `promoted`, superseding the previously promoted version. */
  async promote(id: string, input: Omit<ModelRoutePolicyReviewInput, "status"> = {}): Promise<ModelRoutePolicyRecord> {
    return this.review(id, { ...input, status: "promoted" });
  }

  /** Marks a record `retired`. */
  async retire(id: string, input: Omit<ModelRoutePolicyReviewInput, "status"> = {}): Promise<ModelRoutePolicyRecord> {
    return this.review(id, { ...input, status: "retired" });
  }

  private applyWrite(plan: ReturnType<typeof planModelRoutePolicyWrite>): void {
    for (const superseded of plan.superseded) {
      this.records.set(superseded.id, superseded);
    }
    this.records.set(plan.record.id, plan.record);
  }
}

/**
 * Keeps model-route policy records in one JSON file, read again by every call. Each change takes a
 * cross-process file lock and rewrites a fresh read of the file. `omega model route-policy` uses it.
 */
export class FileModelRoutePolicyStore implements ModelRoutePolicyStore {
  private records = new Map<string, ModelRoutePolicyRecord>();

  /** `filePath` is the JSON file. It is created on the first write. */
  constructor(private readonly filePath: string) {}

  /** Records a policy version and writes the file. */
  async save(input: ModelRoutePolicyCreateInput): Promise<ModelRoutePolicyRecord> {
    // Parallel processes can share one file: lock across processes and write onto a fresh read.
    return withFileStoreLock(this.filePath, "model route policy store", async () => {
      this.records = await this.readRecords();
      const existing = Array.from(this.records.values());
      const record = createModelRoutePolicyRecord(input, existing);
      this.applyWrite(planModelRoutePolicyWrite(record, existing, {
        created: !existing.some((candidate) => candidate.id === record.id)
      }));
      await this.flush();
      return record;
    });
  }

  /** The record with this id, or `undefined`. */
  async get(id: string): Promise<ModelRoutePolicyRecord | undefined> {
    return (await this.readRecords()).get(id);
  }

  /** The most recently updated record matching the filter, or `undefined`. */
  async latest(filter?: ModelRoutePolicyRecordFilter | string): Promise<ModelRoutePolicyRecord | undefined> {
    return selectModelRoutePolicyRecord(Array.from((await this.readRecords()).values()), filter);
  }

  /** Records matching the filter. */
  async list(filter?: ModelRoutePolicyRecordFilter | string): Promise<ModelRoutePolicyRecord[]> {
    return filterModelRoutePolicyRecords(Array.from((await this.readRecords()).values()), filter);
  }

  /** Sets a record's status and writes the file. Throws when the id is unknown. */
  async review(id: string, input: ModelRoutePolicyReviewInput): Promise<ModelRoutePolicyRecord> {
    return withFileStoreLock(this.filePath, "model route policy store", async () => {
      this.records = await this.readRecords();
      const current = this.records.get(id);
      if (current === undefined) {
        throw new Error(`Model route policy not found: ${id}`);
      }
      const reviewed = reviewModelRoutePolicyRecord(current, input);
      this.applyWrite(planModelRoutePolicyWrite(reviewed, Array.from(this.records.values())));
      await this.flush();
      return reviewed;
    });
  }

  /** Marks a record `promoted`, superseding the previously promoted version, and writes the file. */
  async promote(id: string, input: Omit<ModelRoutePolicyReviewInput, "status"> = {}): Promise<ModelRoutePolicyRecord> {
    return this.review(id, { ...input, status: "promoted" });
  }

  /** Marks a record `retired` and writes the file. */
  async retire(id: string, input: Omit<ModelRoutePolicyReviewInput, "status"> = {}): Promise<ModelRoutePolicyRecord> {
    return this.review(id, { ...input, status: "retired" });
  }

  private applyWrite(plan: ReturnType<typeof planModelRoutePolicyWrite>): void {
    for (const superseded of plan.superseded) {
      this.records.set(superseded.id, superseded);
    }
    this.records.set(plan.record.id, plan.record);
  }

  // A map of the caller's own: unlocked reads never replace `this.records`, which only a locked write sets.
  private async readRecords(): Promise<Map<string, ModelRoutePolicyRecord>> {
    let records = new Map<string, ModelRoutePolicyRecord>();
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const policies = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(raw.policies)
          ? raw.policies
          : [];
      records = new Map(policies.filter(isModelRoutePolicyRecord).map((record) => [record.id, record]));
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return records;
  }

  private async flush(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const payload: ModelRoutePolicyStorePayload = {
      version: 1,
      policies: sortedModelRoutePolicyRecords(Array.from(this.records.values())).map(modelRoutePolicyRecordToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

/**
 * Checks whether a route optimization recommendation may become a policy: it needs routed calls, a
 * confidence of at least `minConfidence` (0.5 by default), a `model.route` eval gate, and, for a
 * promotion, route priorities. Returns the reasons when it may not, and the store input when it may.
 */
export function planModelRoutePolicyApplication(input: ModelRoutePolicyApplicationInput): ModelRoutePolicyApplicationPlan {
  const recommendation = input.recommendation;
  const minConfidence = input.minConfidence ?? 0.5;
  const reasons: string[] = [];
  if (recommendation.routedCalls <= 0) {
    reasons.push("model route recommendation has no routed calls");
  }
  if (recommendation.action === "collect-more-evidence") {
    reasons.push("model route recommendation requires more evidence before application");
  }
  if (recommendation.confidence < minConfidence) {
    reasons.push(`model route recommendation confidence ${recommendation.confidence.toFixed(3)} is below ${minConfidence.toFixed(3)}`);
  }
  if (recommendation.evalGate.kind !== "model.route") {
    reasons.push("model route recommendation does not include a model.route eval gate");
  }
  if (recommendation.action === "promote-stable-provider" && recommendation.routePriorities.length === 0) {
    reasons.push("stable provider promotion requires at least one route priority recommendation");
  }

  const policyId = normalizeModelRoutePolicyId(input.policyId ?? recommendation.recommendedPolicy.id);
  const summary = cleanObject({
    ready: reasons.length === 0,
    reasons,
    recommendationId: recommendation.id,
    action: recommendation.action,
    routerId: recommendation.routerId,
    policyId,
    status: input.status ?? "accepted",
    confidence: recommendation.confidence,
    minConfidence,
    routedCalls: recommendation.routedCalls,
    fallbackRate: recommendation.fallbackRate,
    routePriorityCount: recommendation.routePriorities.length,
    releaseId: input.releaseId
  });

  if (reasons.length > 0) {
    return { ready: false, reasons, summary };
  }

  return {
    ready: true,
    reasons: [],
    createInput: {
      recommendation,
      policyId,
      status: input.status ?? "accepted",
      ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
      ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
      ...(input.reviewerId !== undefined ? { reviewerId: input.reviewerId } : {}),
      ...(input.reviewNotes !== undefined ? { reviewNotes: input.reviewNotes } : {}),
      tags: uniqueStrings([...(input.tags ?? []), "model-route-application"]),
      metadata: cleanObject({
        ...(input.metadata ?? {}),
        source: "model-route-policy-application",
        recommendationId: recommendation.id,
        action: recommendation.action,
        routerId: recommendation.routerId,
        confidence: recommendation.confidence,
        fallbackRate: recommendation.fallbackRate
      })
    },
    summary
  };
}

/**
 * Builds a policy record from a recommendation, numbered one after the latest record for the same
 * policy and router, with status `candidate` unless the input says otherwise.
 */
export function createModelRoutePolicyRecord(
  input: ModelRoutePolicyCreateInput,
  existing: readonly ModelRoutePolicyRecord[] = []
): ModelRoutePolicyRecord {
  const recommendation = input.recommendation;
  const routerId = input.routerId ?? recommendation.routerId;
  const policyId = normalizeModelRoutePolicyId(input.policyId ?? recommendation.recommendedPolicy.id);
  const policy = cloneJson(recommendation.recommendedPolicy) as unknown as ModelRoutePolicyRecommendation;
  const routePriorities = recommendation.routePriorities.map((priority) => cloneJson(priority) as unknown as ModelRoutePriorityRecommendation);
  const evalGate = cloneJson(recommendation.evalGate) as unknown as ModelRouteOptimizationRecommendation["evalGate"];
  const providerStats = recommendation.providerStats.map((stats) => cloneJson(stats) as unknown as ModelRouteProviderOptimizationStats);
  const fingerprint = modelRoutePolicyFingerprint({ routerId, policy, routePriorities, evalGate });
  const status = input.status ?? "candidate";
  const previous = previousPolicyVersion(existing, {
    policyId,
    sameScope: (candidate) => candidate.policyId === policyId && candidate.routerId === routerId
  });
  const duplicate = previous?.fingerprint === fingerprint && previous.status === status ? previous : undefined;
  if (duplicate !== undefined) {
    return duplicate;
  }

  const version = previous === undefined ? 1 : previous.version + 1;
  const id = `model_route_policy_${stableFingerprint(cleanObject({ policyId, routerId, version, fingerprint })).slice(0, 16)}`;
  const createdAt = nowIso();
  const reviewedAt = status === "accepted" || status === "promoted" || status === "retired" ? createdAt : undefined;
  return cleanObject({
    id,
    policyId,
    version,
    status,
    fingerprint,
    routerId,
    optimizationRecommendationId: recommendation.id,
    action: recommendation.action,
    reason: recommendation.reason,
    confidence: recommendation.confidence,
    fallbackRate: recommendation.fallbackRate,
    routedCalls: recommendation.routedCalls,
    policy,
    routePriorities,
    providerStats,
    evalGate,
    releaseId: input.releaseId,
    tags: uniqueStrings([...(input.tags ?? []), "model-route-policy"]),
    createdAt,
    updatedAt: createdAt,
    ownerId: input.ownerId,
    reviewerId: input.reviewerId,
    reviewedAt,
    reviewNotes: input.reviewNotes,
    previousVersionId: previous?.id,
    metadata: input.metadata
  }) as unknown as ModelRoutePolicyRecord;
}

/** Returns a copy of the record with the new status and review details. */
export function reviewModelRoutePolicyRecord(
  record: ModelRoutePolicyRecord,
  input: ModelRoutePolicyReviewInput
): ModelRoutePolicyRecord {
  const updatedAt = nowIso();
  return cleanObject({
    ...record,
    status: input.status,
    updatedAt,
    reviewerId: input.reviewerId ?? record.reviewerId,
    reviewedAt: input.status === "candidate" ? undefined : updatedAt,
    reviewNotes: input.reviewNotes ?? record.reviewNotes,
    releaseId: input.releaseId ?? record.releaseId,
    metadata: cleanObject({
      ...(record.metadata ?? {}),
      ...(input.metadata ?? {})
    })
  }) as unknown as ModelRoutePolicyRecord;
}

/**
 * The write set for one model route policy record. A route policy is scoped by
 * policy id AND router id: the same policy id promoted on two different routers
 * is legitimate, two promoted versions on one router is not.
 *
 * Every ModelRoutePolicyStore implementation must persist `record` and every
 * entry of `superseded` in the same commit.
 */
export function planModelRoutePolicyWrite(
  record: ModelRoutePolicyRecord,
  existing: readonly ModelRoutePolicyRecord[],
  options: { readonly created?: boolean } = {}
): { readonly record: ModelRoutePolicyRecord; readonly superseded: readonly ModelRoutePolicyRecord[] } {
  return planPolicyPromotion({
    record,
    existing,
    ...(options.created !== undefined ? { created: options.created } : {}),
    sameScope: (candidate, current) =>
      candidate.policyId === current.policyId && candidate.routerId === current.routerId
  });
}

/** A JSON copy of a policy record, with undefined fields removed. */
export function modelRoutePolicyRecordToJson(record: ModelRoutePolicyRecord): ModelRoutePolicyRecord {
  return cleanObject({
    id: record.id,
    policyId: record.policyId,
    version: record.version,
    status: record.status,
    fingerprint: record.fingerprint,
    routerId: record.routerId,
    optimizationRecommendationId: record.optimizationRecommendationId,
    action: record.action,
    reason: record.reason,
    confidence: record.confidence,
    fallbackRate: record.fallbackRate,
    routedCalls: record.routedCalls,
    policy: cloneJson(record.policy),
    routePriorities: record.routePriorities.map((priority) => cloneJson(priority)),
    providerStats: record.providerStats.map((stats) => cloneJson(stats)),
    evalGate: cloneJson(record.evalGate),
    releaseId: record.releaseId,
    tags: [...record.tags],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ownerId: record.ownerId,
    reviewerId: record.reviewerId,
    reviewedAt: record.reviewedAt,
    reviewNotes: record.reviewNotes,
    previousVersionId: record.previousVersionId,
    metadata: record.metadata
  }) as unknown as ModelRoutePolicyRecord;
}

/** A short JSON summary of a policy record for listings. */
export function summarizeModelRoutePolicyRecord(record: ModelRoutePolicyRecord): JsonObject {
  return cleanObject({
    id: record.id,
    policyId: record.policyId,
    version: record.version,
    status: record.status,
    fingerprint: record.fingerprint,
    routerId: record.routerId,
    action: record.action,
    confidence: record.confidence,
    fallbackRate: record.fallbackRate,
    routedCalls: record.routedCalls,
    routePriorityCount: record.routePriorities.length,
    releaseId: record.releaseId,
    tags: [...record.tags],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ownerId: record.ownerId,
    reviewerId: record.reviewerId,
    reviewedAt: record.reviewedAt,
    previousVersionId: record.previousVersionId
  });
}

/**
 * The router settings a policy record carries (policy weights, route priorities, eval gate), plus the
 * record to roll back to.
 */
export function modelRoutePolicyRecordToRouterPatch(record: ModelRoutePolicyRecord): ModelRoutePolicyRouterPatch {
  return cleanObject({
    routerId: record.routerId,
    policy: cloneJson(record.policy),
    routePriorities: record.routePriorities.map((priority) => cloneJson(priority)),
    evalGate: cloneJson(record.evalGate),
    sourcePolicyRecordId: record.id,
    sourcePolicyVersion: record.version,
    rollbackPolicyRecordId: record.previousVersionId
  }) as unknown as ModelRoutePolicyRouterPatch;
}

/**
 * Checks, without changing anything, whether the current policy can be rolled back to an earlier
 * version, and returns each check with the router patch that would restore it.
 */
export function evaluateModelRoutePolicyRollbackRehearsal(
  current: ModelRoutePolicyRecord,
  rollbackPolicy: ModelRoutePolicyRecord | undefined,
  options: ModelRoutePolicyRollbackRehearsalOptions = {}
): ModelRoutePolicyRollbackRehearsal {
  const generatedAt = options.generatedAt ?? nowIso();
  const requireReleaseReadyCurrent = options.requireReleaseReadyCurrent ?? true;
  const requireReleaseReadyRollback = options.requireReleaseReadyRollback ?? true;
  const checks: ModelRoutePolicyRollbackCheck[] = [];

  checks.push(modelRoutePolicyRollbackCheck(
    "current_policy_release_ready",
    !requireReleaseReadyCurrent || isReleaseReadyModelRoutePolicyStatus(current.status),
    `Current policy ${current.id} is ${current.status}.`,
    {
      required: requireReleaseReadyCurrent,
      status: current.status,
      policyRecordId: current.id
    }
  ));
  checks.push(modelRoutePolicyRollbackCheck(
    "rollback_ref_present",
    current.previousVersionId !== undefined,
    current.previousVersionId !== undefined
      ? `Current policy points to rollback record ${current.previousVersionId}.`
      : "Current policy has no rollback policy reference.",
    cleanObject({ rollbackPolicyRecordId: current.previousVersionId })
  ));
  checks.push(modelRoutePolicyRollbackCheck(
    "rollback_policy_supplied",
    rollbackPolicy !== undefined,
    rollbackPolicy !== undefined
      ? `Rollback policy ${rollbackPolicy.id} was supplied.`
      : "Rollback policy record was not supplied.",
    cleanObject({ rollbackPolicyRecordId: rollbackPolicy?.id })
  ));
  checks.push(modelRoutePolicyRollbackCheck(
    "rollback_ref_matches",
    rollbackPolicy !== undefined &&
      current.previousVersionId !== undefined &&
      rollbackPolicy.id === current.previousVersionId &&
      (options.expectedRollbackPolicyRecordId === undefined || rollbackPolicy.id === options.expectedRollbackPolicyRecordId),
    rollbackPolicy !== undefined
      ? `Rollback policy ${rollbackPolicy.id} ${rollbackPolicy.id === current.previousVersionId ? "matches" : "does not match"} current rollback reference.`
      : "Rollback policy match cannot be checked without a record.",
    cleanObject({
      expectedRollbackPolicyRecordId: options.expectedRollbackPolicyRecordId ?? current.previousVersionId,
      rollbackPolicyRecordId: rollbackPolicy?.id
    })
  ));
  checks.push(modelRoutePolicyRollbackCheck(
    "same_policy_id",
    rollbackPolicy !== undefined && rollbackPolicy.policyId === current.policyId,
    rollbackPolicy !== undefined
      ? `Rollback policy belongs to ${rollbackPolicy.policyId}; current policy belongs to ${current.policyId}.`
      : "Rollback policy id cannot be checked without a record.",
    cleanObject({
      currentPolicyId: current.policyId,
      rollbackPolicyId: rollbackPolicy?.policyId
    })
  ));
  checks.push(modelRoutePolicyRollbackCheck(
    "same_router",
    rollbackPolicy !== undefined && rollbackPolicy.routerId === current.routerId,
    rollbackPolicy !== undefined
      ? `Rollback router ${rollbackPolicy.routerId}; current router ${current.routerId}.`
      : "Rollback router cannot be checked without a record.",
    cleanObject({
      currentRouterId: current.routerId,
      rollbackRouterId: rollbackPolicy?.routerId
    })
  ));
  checks.push(modelRoutePolicyRollbackCheck(
    "rollback_policy_release_ready",
    rollbackPolicy !== undefined && (!requireReleaseReadyRollback || isReleaseReadyModelRoutePolicyStatus(rollbackPolicy.status)),
    rollbackPolicy !== undefined
      ? `Rollback policy ${rollbackPolicy.id} is ${rollbackPolicy.status}.`
      : "Rollback policy readiness cannot be checked without a record.",
    cleanObject({
      required: requireReleaseReadyRollback,
      status: rollbackPolicy?.status
    })
  ));
  checks.push(modelRoutePolicyRollbackCheck(
    "router_patch_available",
    rollbackPolicy !== undefined &&
      rollbackPolicy.routePriorities.length > 0 &&
      rollbackPolicy.evalGate.kind === "model.route",
    rollbackPolicy !== undefined
      ? `Rollback policy has ${rollbackPolicy.routePriorities.length} route priority recommendation${rollbackPolicy.routePriorities.length === 1 ? "" : "s"} and ${rollbackPolicy.evalGate.kind} gate evidence.`
      : "Rollback router patch cannot be built without a record.",
    cleanObject({
      routePriorityCount: rollbackPolicy?.routePriorities.length,
      evalGateKind: rollbackPolicy?.evalGate.kind
    })
  ));
  checks.push(modelRoutePolicyRollbackCheck(
    "fingerprint_changes",
    rollbackPolicy !== undefined && rollbackPolicy.fingerprint !== current.fingerprint,
    rollbackPolicy !== undefined
      ? "Rollback policy fingerprint differs from current policy."
      : "Rollback fingerprint cannot be checked without a record.",
    cleanObject({
      currentFingerprint: current.fingerprint,
      rollbackFingerprint: rollbackPolicy?.fingerprint
    })
  ));

  const restorable = checks.every((check) => check.status !== "failed");
  const routerPatch = restorable && rollbackPolicy !== undefined
    ? modelRoutePolicyRecordToRouterPatch(rollbackPolicy)
    : undefined;
  const summary = cleanObject({
    status: restorable ? "ready" : "blocked",
    restorable,
    currentPolicyRecordId: current.id,
    rollbackPolicyRecordId: rollbackPolicy?.id ?? current.previousVersionId,
    policyId: current.policyId,
    routerId: current.routerId,
    checks: checks.length,
    passedChecks: checks.filter((check) => check.status === "passed").length,
    failedChecks: checks.filter((check) => check.status === "failed").length,
    warningChecks: checks.filter((check) => check.status === "warning").length,
    routerPatchReady: routerPatch !== undefined
  });
  const fingerprint = stableFingerprint(cleanObject({
    currentPolicyRecordId: current.id,
    rollbackPolicyRecordId: rollbackPolicy?.id,
    generatedAt,
    checks,
    routerPatch
  }));
  return cleanObject({
    id: `model_route_policy_rollback_rehearsal_${fingerprint.slice(0, 16)}`,
    currentPolicyRecordId: current.id,
    rollbackPolicyRecordId: rollbackPolicy?.id ?? current.previousVersionId,
    policyId: current.policyId,
    routerId: current.routerId,
    generatedAt,
    status: restorable ? "ready" : "blocked",
    restorable,
    checks,
    routerPatch,
    fingerprint,
    summary,
    metadata: options.metadata
  }) as unknown as ModelRoutePolicyRollbackRehearsal;
}

/**
 * Rolls a policy back to an earlier version after a matching, ready rehearsal. It is a dry run unless
 * `options.execute` is `true`, and needs `options.approved` to apply.
 */
export function applyModelRoutePolicyRollback(
  current: ModelRoutePolicyRecord,
  rollbackPolicy: ModelRoutePolicyRecord,
  rehearsal: ModelRoutePolicyRollbackRehearsal,
  options: ModelRoutePolicyRollbackApplicationOptions = {}
): ModelRoutePolicyRollbackApplication {
  const generatedAt = options.generatedAt ?? nowIso();
  const execute = options.execute === true;
  const approved = options.approved === true;
  const rehearsalMatches =
    rehearsal.currentPolicyRecordId === current.id &&
    rehearsal.rollbackPolicyRecordId === rollbackPolicy.id &&
    rehearsal.routerId === current.routerId &&
    rehearsal.policyId === current.policyId;
  const blockedReasons = [
    ...(!rehearsal.restorable || rehearsal.status !== "ready" ? ["rollback rehearsal is not ready"] : []),
    ...(!rehearsalMatches ? ["rollback rehearsal does not match supplied policies"] : []),
    ...(!isReleaseReadyModelRoutePolicyStatus(rollbackPolicy.status) ? [`rollback policy status is ${rollbackPolicy.status}`] : [])
  ];
  const needsApproval = execute && !approved;
  const status: ModelRoutePolicyRollbackApplicationStatus =
    blockedReasons.length > 0 ? "blocked" :
    needsApproval ? "needs_approval" :
    execute ? "applied" :
    "dry_run";
  const restoredPolicy = status === "applied"
    ? reviewModelRoutePolicyRecord(rollbackPolicy, {
      status: "promoted",
      ...(options.approvedBy !== undefined ? { reviewerId: options.approvedBy } : {}),
      reviewNotes: options.reason ?? `Rollback from ${current.id}.`,
      metadata: cleanObject({
        ...(rollbackPolicy.metadata ?? {}),
        rollbackApplication: true,
        rollbackFromPolicyRecordId: current.id,
        rollbackRehearsalId: rehearsal.id,
        approvalId: options.approvalId
      })
    })
    : undefined;
  const retiredPolicy = status === "applied"
    ? reviewModelRoutePolicyRecord(current, {
      status: "retired",
      ...(options.approvedBy !== undefined ? { reviewerId: options.approvedBy } : {}),
      reviewNotes: options.reason ?? `Rolled back to ${rollbackPolicy.id}.`,
      metadata: cleanObject({
        ...(current.metadata ?? {}),
        rollbackApplication: true,
        rolledBackToPolicyRecordId: rollbackPolicy.id,
        rollbackRehearsalId: rehearsal.id,
        approvalId: options.approvalId
      })
    })
    : undefined;
  const routerPatch = status === "blocked" || status === "needs_approval"
    ? undefined
    : modelRoutePolicyRecordToRouterPatch(restoredPolicy ?? rollbackPolicy);
  const approval = cleanObject({
    approved,
    approvalId: options.approvalId,
    approvedBy: options.approvedBy,
    reason: options.reason
  });
  const summary = cleanObject({
    status,
    mode: execute ? "apply" : "dry_run",
    approved,
    passed: status === "applied" || status === "dry_run",
    currentPolicyRecordId: current.id,
    rollbackPolicyRecordId: rollbackPolicy.id,
    rehearsalId: rehearsal.id,
    routerId: current.routerId,
    policyId: current.policyId,
    blockedReasons,
    routerPatchReady: routerPatch !== undefined
  });
  const fingerprint = stableFingerprint(cleanObject({
    currentPolicyRecordId: current.id,
    rollbackPolicyRecordId: rollbackPolicy.id,
    rehearsalId: rehearsal.id,
    generatedAt,
    status,
    approved,
    execute,
    routerPatch
  }));
  return cleanObject({
    id: `model_route_policy_rollback_${fingerprint.slice(0, 16)}`,
    currentPolicyRecordId: current.id,
    rollbackPolicyRecordId: rollbackPolicy.id,
    rehearsalId: rehearsal.id,
    policyId: current.policyId,
    routerId: current.routerId,
    generatedAt,
    mode: execute ? "apply" : "dry_run",
    status,
    approved,
    passed: status === "applied" || status === "dry_run",
    restoredPolicy,
    retiredPolicy,
    routerPatch,
    approval,
    fingerprint,
    summary,
    metadata: options.metadata
  }) as unknown as ModelRoutePolicyRollbackApplication;
}

/**
 * Compares a promoted policy's recorded expectations with routing events from production traces, and
 * says whether it is healthy, worth watching, or should be rolled back.
 */
export function compareModelRoutePolicyProductionEvidence(
  record: ModelRoutePolicyRecord,
  events: readonly TraceEvent[],
  options: ModelRoutePolicyProductionComparisonOptions = {}
): ModelRoutePolicyProductionComparison {
  const generatedAt = options.generatedAt ?? nowIso();
  const minObservedCalls = options.minObservedCalls ?? Math.max(3, Math.min(10, Math.max(1, record.routedCalls)));
  const maxFallbackRate = options.maxFallbackRate ?? 0.2;
  const fallbackRegressionTolerance = options.fallbackRegressionTolerance ?? 0.1;
  const minExpectedProviderSelectionRate = options.minExpectedProviderSelectionRate ?? 0.6;
  const expectedPolicyId = options.expectedPolicyId ?? record.policy.id;
  const optimizationOptions = cleanObject({
    routerId: record.routerId,
    minCalls: minObservedCalls,
    maxFallbackRate,
    learnedPolicyId: record.policy.id
  }) as unknown as ModelRouteOptimizationOptions;
  const recommendation = createModelRouteOptimizationRecommendation(events, optimizationOptions);
  const expectedProviderIds = expectedModelRouteProviderIds(record);
  const selectedProviderTotal = recommendation.providerStats.reduce((sum, provider) => sum + provider.selected, 0);
  const expectedProviderSelections = recommendation.providerStats
    .filter((provider) => expectedProviderIds.includes(provider.providerId))
    .reduce((sum, provider) => sum + provider.selected, 0);
  const expectedProviderSelectionRate = selectedProviderTotal === 0
    ? 0
    : Number((expectedProviderSelections / selectedProviderTotal).toFixed(3));
  const fallbackRateDelta = Number((recommendation.fallbackRate - record.fallbackRate).toFixed(3));
  const fallbackBudgetExceeded = recommendation.routedCalls >= minObservedCalls && recommendation.fallbackRate > maxFallbackRate;
  const fallbackRegressed = recommendation.routedCalls >= minObservedCalls &&
    recommendation.fallbackRate > record.fallbackRate + fallbackRegressionTolerance;
  const expectedProviderSelectionTooLow = expectedProviderIds.length > 0 &&
    recommendation.routedCalls >= minObservedCalls &&
    expectedProviderSelectionRate < minExpectedProviderSelectionRate;
  const policyIdMatched = recommendation.policyIds.includes(expectedPolicyId);
  const policyIdCheckStatus: ModelRoutePolicyProductionComparisonCheckStatus = policyIdMatched
    ? "passed"
    : options.requirePolicyIdMatch === true
      ? "failed"
      : "warning";
  const checks: ModelRoutePolicyProductionComparisonCheck[] = [
    modelRoutePolicyProductionComparisonCheck(
      "observed_calls",
      recommendation.routedCalls >= minObservedCalls ? "passed" : "failed",
      `${recommendation.routedCalls}/${minObservedCalls} routed production call${minObservedCalls === 1 ? "" : "s"} were available.`,
      {
        routedCalls: recommendation.routedCalls,
        minObservedCalls
      }
    ),
    modelRoutePolicyProductionComparisonCheck(
      "fallback_budget",
      fallbackBudgetExceeded ? "failed" : "passed",
      `Observed fallback rate ${recommendation.fallbackRate.toFixed(3)} against budget ${maxFallbackRate.toFixed(3)}.`,
      {
        fallbackRate: recommendation.fallbackRate,
        maxFallbackRate,
        fallbackCalls: recommendation.fallbackCalls,
        fallbackFailureCount: recommendation.fallbackFailureCount
      }
    ),
    modelRoutePolicyProductionComparisonCheck(
      "fallback_regression",
      fallbackRegressed ? "failed" : "passed",
      `Observed fallback rate delta ${fallbackRateDelta.toFixed(3)} from policy evidence baseline.`,
      {
        baselineFallbackRate: record.fallbackRate,
        observedFallbackRate: recommendation.fallbackRate,
        fallbackRateDelta,
        tolerance: fallbackRegressionTolerance
      }
    ),
    modelRoutePolicyProductionComparisonCheck(
      "expected_provider_selection",
      expectedProviderIds.length === 0
        ? "warning"
        : expectedProviderSelectionTooLow
          ? "failed"
          : "passed",
      expectedProviderIds.length === 0
        ? "Policy has no route priority providers to compare against production selections."
        : `Expected providers handled ${expectedProviderSelectionRate.toFixed(3)} of observed selections against floor ${minExpectedProviderSelectionRate.toFixed(3)}.`,
      {
        expectedProviderIds,
        expectedProviderSelections,
        selectedProviderTotal,
        expectedProviderSelectionRate,
        minExpectedProviderSelectionRate
      }
    ),
    modelRoutePolicyProductionComparisonCheck(
      "policy_id_seen",
      policyIdCheckStatus,
      policyIdMatched
        ? `Observed trace evidence includes policy ${expectedPolicyId}.`
        : `Observed trace evidence did not include expected policy ${expectedPolicyId}.`,
      {
        expectedPolicyId,
        observedPolicyIds: [...recommendation.policyIds],
        required: options.requirePolicyIdMatch === true
      }
    )
  ];
  const status = modelRoutePolicyProductionComparisonStatus(recommendation.routedCalls, minObservedCalls, checks);
  const rollbackRecommended = status === "rollback_recommended" && record.previousVersionId !== undefined;
  const baseline = cleanObject({
    policyRecordId: record.id,
    policyId: record.policyId,
    policyRecommendationId: record.policy.id,
    version: record.version,
    status: record.status,
    fallbackRate: record.fallbackRate,
    routedCalls: record.routedCalls,
    confidence: record.confidence,
    expectedProviderIds,
    routePriorityCount: record.routePriorities.length,
    rollbackPolicyRecordId: record.previousVersionId
  });
  const observed = cleanObject({
    recommendationId: recommendation.id,
    action: recommendation.action,
    routedCalls: recommendation.routedCalls,
    fallbackCalls: recommendation.fallbackCalls,
    fallbackFailureCount: recommendation.fallbackFailureCount,
    fallbackRate: recommendation.fallbackRate,
    confidence: recommendation.confidence,
    selectedProviderIds: recommendation.selectedProviderIds,
    policyIds: recommendation.policyIds,
    requiredModalities: recommendation.requiredModalities,
    providerStats: recommendation.providerStats,
    routePriorities: recommendation.routePriorities
  });
  const deltas = cleanObject({
    fallbackRateDelta,
    routedCallDelta: recommendation.routedCalls - record.routedCalls,
    expectedProviderSelectionRate,
    expectedProviderSelectionDelta: Number((expectedProviderSelectionRate - minExpectedProviderSelectionRate).toFixed(3))
  });
  const summary = cleanObject({
    status,
    passed: status === "healthy" || status === "watch",
    rollbackRecommended,
    policyRecordId: record.id,
    rollbackPolicyRecordId: record.previousVersionId,
    policyId: record.policyId,
    routerId: record.routerId,
    checks: checks.length,
    passedChecks: checks.filter((check) => check.status === "passed").length,
    warningChecks: checks.filter((check) => check.status === "warning").length,
    failedChecks: checks.filter((check) => check.status === "failed").length,
    observedFallbackRate: recommendation.fallbackRate,
    baselineFallbackRate: record.fallbackRate,
    maxFallbackRate,
    expectedProviderSelectionRate
  });
  const fingerprint = stableFingerprint(cleanObject({
    policyRecordId: record.id,
    generatedAt,
    status,
    baseline,
    observed,
    deltas,
    checks
  }));
  return cleanObject({
    id: `model_route_policy_production_compare_${fingerprint.slice(0, 16)}`,
    policyRecordId: record.id,
    rollbackPolicyRecordId: record.previousVersionId,
    policyId: record.policyId,
    routerId: record.routerId,
    generatedAt,
    status,
    passed: status === "healthy" || status === "watch",
    rollbackRecommended,
    checks,
    baseline,
    observed,
    deltas,
    recommendation,
    fingerprint,
    summary,
    metadata: options.metadata
  }) as unknown as ModelRoutePolicyProductionComparison;
}

/**
 * A stable fingerprint of the router id, policy, route priorities and eval gate. Two records with the
 * same fingerprint route identically.
 */
export function modelRoutePolicyFingerprint(value: {
  readonly routerId: string;
  readonly policy: ModelRoutePolicyRecommendation;
  readonly routePriorities: readonly ModelRoutePriorityRecommendation[];
  readonly evalGate: ModelRouteOptimizationRecommendation["evalGate"];
}): string {
  return stableFingerprint({
    routerId: value.routerId,
    policy: value.policy,
    routePriorities: value.routePriorities,
    evalGate: value.evalGate
  });
}

/** The most recently updated record matching the filter, or `undefined`. */
export function selectModelRoutePolicyRecord(
  records: readonly ModelRoutePolicyRecord[],
  filter?: ModelRoutePolicyRecordFilter | string
): ModelRoutePolicyRecord | undefined {
  return filterModelRoutePolicyRecords(records, filter)[0];
}

/** Same as `selectModelRoutePolicyRecord`. */
export function latestModelRoutePolicyRecord(
  records: readonly ModelRoutePolicyRecord[],
  filter?: ModelRoutePolicyRecordFilter | string
): ModelRoutePolicyRecord | undefined {
  return selectModelRoutePolicyRecord(records, filter);
}

/**
 * Records matching a filter (policy id or record id, router, status or statuses, release, owner,
 * reviewer, tags), most recently updated first, cut to `limit`. A string filter matches the policy id.
 */
export function filterModelRoutePolicyRecords(
  records: readonly ModelRoutePolicyRecord[],
  filter?: ModelRoutePolicyRecordFilter | string
): ModelRoutePolicyRecord[] {
  const normalized = typeof filter === "string" ? { policyId: filter } : (filter ?? {});
  const filtered = records.filter((record) => {
    if (normalized.policyId !== undefined && record.policyId !== normalizeModelRoutePolicyId(normalized.policyId) && record.id !== normalized.policyId) return false;
    if (normalized.routerId !== undefined && record.routerId !== normalized.routerId) return false;
    if (normalized.status !== undefined && record.status !== normalized.status) return false;
    if (normalized.statuses !== undefined && !normalized.statuses.includes(record.status)) return false;
    if (normalized.releaseId !== undefined && record.releaseId !== normalized.releaseId) return false;
    if (normalized.ownerId !== undefined && record.ownerId !== normalized.ownerId) return false;
    if (normalized.reviewerId !== undefined && record.reviewerId !== normalized.reviewerId) return false;
    if (normalized.tag !== undefined && !record.tags.includes(normalized.tag)) return false;
    if (normalized.tags !== undefined && !normalized.tags.every((tag) => record.tags.includes(tag))) return false;
    return true;
  });
  const sorted = sortedModelRoutePolicyRecords(filtered);
  return normalized.limit !== undefined ? sorted.slice(0, normalized.limit) : sorted;
}

function sortedModelRoutePolicyRecords(records: readonly ModelRoutePolicyRecord[]): ModelRoutePolicyRecord[] {
  return [...records].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt) ||
    right.version - left.version ||
    left.policyId.localeCompare(right.policyId)
  );
}

function modelRoutePolicyRollbackCheck(
  id: string,
  passed: boolean,
  summary: string,
  metadata?: JsonObject
): ModelRoutePolicyRollbackCheck {
  return cleanObject({
    id,
    status: passed ? "passed" : "failed",
    summary,
    metadata
  }) as unknown as ModelRoutePolicyRollbackCheck;
}

function modelRoutePolicyProductionComparisonCheck(
  id: string,
  status: ModelRoutePolicyProductionComparisonCheckStatus,
  summary: string,
  metadata?: JsonObject
): ModelRoutePolicyProductionComparisonCheck {
  return cleanObject({
    id,
    status,
    summary,
    metadata
  }) as unknown as ModelRoutePolicyProductionComparisonCheck;
}

function modelRoutePolicyProductionComparisonStatus(
  routedCalls: number,
  minObservedCalls: number,
  checks: readonly ModelRoutePolicyProductionComparisonCheck[]
): ModelRoutePolicyProductionComparisonStatus {
  if (routedCalls < minObservedCalls) {
    return "insufficient_evidence";
  }
  if (checks.some((check) => check.status === "failed")) {
    return "rollback_recommended";
  }
  if (checks.some((check) => check.status === "warning")) {
    return "watch";
  }
  return "healthy";
}

function expectedModelRouteProviderIds(record: ModelRoutePolicyRecord): string[] {
  return uniqueStrings([...record.routePriorities]
    .sort((left, right) => right.priority - left.priority || left.providerId.localeCompare(right.providerId))
    .map((priority) => priority.providerId));
}

function isReleaseReadyModelRoutePolicyStatus(status: ModelRoutePolicyStatus): boolean {
  // `superseded` is a version that WAS promoted and was replaced; it stays a
  // legitimate rollback target. `retired` is a withdrawal and is not.
  return status === "accepted" || status === "promoted" || status === SUPERSEDED_POLICY_STATUS;
}

function normalizeModelRoutePolicyId(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  return normalized || "model-route-policy";
}

function stableFingerprint(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (isJsonObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isModelRoutePolicyRecord(value: unknown): value is ModelRoutePolicyRecord {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.policyId === "string" &&
    typeof value.version === "number" &&
    isModelRoutePolicyStatus(value.status) &&
    typeof value.fingerprint === "string" &&
    typeof value.routerId === "string" &&
    isJsonObject(value.policy) &&
    Array.isArray(value.routePriorities) &&
    Array.isArray(value.providerStats) &&
    isJsonObject(value.evalGate) &&
    Array.isArray(value.tags) &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string";
}

function isModelRoutePolicyStatus(value: unknown): value is ModelRoutePolicyStatus {
  return value === "candidate" || value === "accepted" || value === "promoted" || value === "superseded" || value === "retired";
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return isJsonObject(error) && error.code === "ENOENT";
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
