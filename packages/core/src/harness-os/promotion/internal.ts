/**
 * harness-os/promotion/internal.ts - private constants and helpers shared across the Promotion Kernel
 * components. NOT re-exported from `index.ts`: context resolution, subject/metadata builders, the
 * structural validation primitives (trusted-input path -> throw), and small utilities.
 */

import { nowIso } from "../../id.js";
import type { JsonObject } from "../../types.js";
import {
  createAgentProcessRef,
  type GroundTruthContract,
  type GroundTruthInsufficientDisposition,
  type GroundTruthReceipt,
  type GroundTruthTrustTier,
  type PromotionSubject
} from "../../harness-os-contracts.js";
import { PromotionKernelError, type PromotionKernelErrorCode } from "./errors.js";
import {
  OMEGA_PROMOTION_POLICY_PROTOCOL,
  type PromotionAntiTheaterPolicy,
  type PromotionEvidenceHygiene,
  type PromotionPolicyEvaluation,
  type PromotionPolicyInput,
  type PromotionPolicyViolationSeverity
} from "./types.js";

export const TRUST_TIER_ORDER: Record<GroundTruthTrustTier, number> = { weak: 0, medium: 1, strong: 2 };

export function trustTierSatisfies(actual: GroundTruthTrustTier, required: GroundTruthTrustTier): boolean {
  return TRUST_TIER_ORDER[actual] >= TRUST_TIER_ORDER[required];
}

// ---------------------------------------------------------------------------
// Context resolution helpers
// ---------------------------------------------------------------------------

export function resolveRequiredTrustTier(
  contract: GroundTruthContract | undefined,
  receipts: readonly GroundTruthReceipt[],
  minTrustTier: GroundTruthTrustTier | undefined
): GroundTruthTrustTier {
  let tier: GroundTruthTrustTier = "weak";
  const consider = (candidate: GroundTruthTrustTier | undefined): void => {
    if (candidate !== undefined && candidate in TRUST_TIER_ORDER && TRUST_TIER_ORDER[candidate] > TRUST_TIER_ORDER[tier]) {
      tier = candidate;
    }
  };
  consider(contract?.requiredTrustTier);
  for (const receipt of receipts) {
    consider(receipt.contract?.requiredTrustTier);
  }
  consider(minTrustTier);
  return tier;
}

/** The stricter (smaller) of policy.maxReceiptAgeMs and contract.freshnessMs, or undefined. */
export function resolveAgeBudgetMs(
  contract: GroundTruthContract | undefined,
  policy: PromotionAntiTheaterPolicy
): number | undefined {
  const candidates: number[] = [];
  if (typeof policy.maxReceiptAgeMs === "number" && Number.isFinite(policy.maxReceiptAgeMs) && policy.maxReceiptAgeMs >= 0) {
    candidates.push(policy.maxReceiptAgeMs);
  }
  if (typeof contract?.freshnessMs === "number" && Number.isFinite(contract.freshnessMs) && contract.freshnessMs >= 0) {
    candidates.push(contract.freshnessMs);
  }
  return candidates.length > 0 ? Math.min(...candidates) : undefined;
}

/** Stale evidence maps onto the contract's insufficient-evidence disposition; reject by default. */
export function dispositionToSeverity(disposition: GroundTruthInsufficientDisposition | undefined): PromotionPolicyViolationSeverity {
  return disposition === "needs_human" || disposition === "keep_trying" ? "needs_human" : "reject";
}

export function resolveProducerId(input: PromotionPolicyInput): string | undefined {
  const declared = nonEmpty(input.producer?.id);
  if (declared !== undefined) {
    return declared;
  }
  const processRef = input.subject?.processRef;
  return nonEmpty(processRef === undefined || processRef === null ? undefined : ownField(processRef, "agentId")) ?? nonEmpty(processRef?.id); // own agentId only (P-POLL)
}

export function resolveEvidenceHygiene(input: PromotionPolicyInput): PromotionEvidenceHygiene {
  if (input.evidenceHygiene !== undefined) {
    return input.evidenceHygiene;
  }
  return readEvidenceHygieneFromMetadata(input.subject?.metadata);
}

function readEvidenceHygieneFromMetadata(metadata: JsonObject | undefined): PromotionEvidenceHygiene {
  const raw = metadata?.evidenceHygiene;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const candidate = raw as Record<string, unknown>;
  const hygiene: { -readonly [K in keyof PromotionEvidenceHygiene]: PromotionEvidenceHygiene[K] } = {};
  if (candidate.benchmarkGoldUsed === true) hygiene.benchmarkGoldUsed = true;
  if (candidate.privateDataUsed === true) hygiene.privateDataUsed = true;
  return hygiene;
}

// ---------------------------------------------------------------------------
// Subject / metadata builders
// ---------------------------------------------------------------------------

interface BuildSubjectArgs {
  readonly kind: string;
  readonly id: string;
  readonly ref?: string | undefined;
  readonly producerId?: string | undefined;
  readonly memoryScopeRefs?: PromotionSubject["memoryScopeRefs"] | undefined;
  readonly metadata?: JsonObject | undefined;
}

export function buildSubject(args: BuildSubjectArgs): PromotionSubject {
  const subject: { -readonly [K in keyof PromotionSubject]: PromotionSubject[K] } = { kind: args.kind, id: args.id };
  if (args.ref !== undefined) subject.ref = args.ref;
  if (args.producerId !== undefined) {
    subject.processRef = createAgentProcessRef({ id: args.producerId, agentId: args.producerId });
  }
  if (args.memoryScopeRefs !== undefined) subject.memoryScopeRefs = args.memoryScopeRefs;
  if (args.metadata !== undefined) subject.metadata = args.metadata;
  return subject;
}

export function mergePolicyMetadata(base: JsonObject | undefined, evaluation: PromotionPolicyEvaluation): JsonObject {
  const promotionPolicy: JsonObject = {
    protocol: OMEGA_PROMOTION_POLICY_PROTOCOL,
    decision: evaluation.decision,
    requiredTrustTier: evaluation.requiredTrustTier,
    evaluatedAt: evaluation.evaluatedAt,
    reasonCodes: [...evaluation.reasonCodes],
    rules: evaluation.rules.map((report) => {
      const entry: JsonObject = { ruleId: report.ruleId, code: report.code, status: report.status };
      if (report.severity !== undefined) entry.severity = report.severity;
      if (report.message.length > 0) entry.message = report.message;
      if (report.detail !== undefined) entry.detail = report.detail;
      return entry;
    })
  };
  return { ...(base ?? {}), promotionPolicy };
}

export function mergeMetadata(
  base: JsonObject | undefined,
  extra: Record<string, unknown>,
  hygiene: PromotionEvidenceHygiene | undefined
): JsonObject | undefined {
  const merged: Record<string, unknown> = { ...(base ?? {}) };
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) merged[key] = value;
  }
  const hygieneEntry = compactHygiene(hygiene);
  if (hygieneEntry !== undefined) {
    merged.evidenceHygiene = hygieneEntry;
  }
  return Object.keys(merged).length > 0 ? (merged as JsonObject) : undefined;
}

function compactHygiene(hygiene: PromotionEvidenceHygiene | undefined): JsonObject | undefined {
  if (hygiene === undefined) {
    return undefined;
  }
  const entry: JsonObject = {};
  if (hygiene.benchmarkGoldUsed === true) entry.benchmarkGoldUsed = true;
  if (hygiene.privateDataUsed === true) entry.privateDataUsed = true;
  return Object.keys(entry).length > 0 ? entry : undefined;
}

export function summarizeEvaluation(
  subjectKind: string,
  subjectId: string,
  decision: string,
  reasonCodes: readonly string[]
): string {
  const codes = reasonCodes.length > 0 ? `codes=[${reasonCodes.join(",")}]` : "codes=[]";
  return `${OMEGA_PROMOTION_POLICY_PROTOCOL} subject=${subjectKind}:${subjectId} decision=${decision} ${codes}`;
}

// ---------------------------------------------------------------------------
// Structural validation primitives (trusted-input path -> throw)
// ---------------------------------------------------------------------------

export function assertRecord(value: unknown, code: PromotionKernelErrorCode, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PromotionKernelError(code, `${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

export function assertNonEmptyString(value: unknown, code: PromotionKernelErrorCode, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new PromotionKernelError(code, `${field} is required and must be a non-empty string.`, field);
  }
  return value.trim();
}

export function assertOptionalString(value: unknown, code: PromotionKernelErrorCode, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new PromotionKernelError(code, `${field} must be a string when present.`, field);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function assertOptionalBoolean(value: unknown, code: PromotionKernelErrorCode, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new PromotionKernelError(code, `${field} must be a boolean when present.`, field);
  }
  return value;
}

export function assertOptionalFiniteNumber(value: unknown, code: PromotionKernelErrorCode, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PromotionKernelError(code, `${field} must be a finite number when present.`, field);
  }
  return value;
}

export function assertOptionalMetadata(value: unknown, code: PromotionKernelErrorCode, field: string): JsonObject | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PromotionKernelError(code, `${field} must be a JSON object when present.`, field);
  }
  return value as JsonObject;
}

export function assertOptionalHygiene(value: unknown, code: PromotionKernelErrorCode, field: string): PromotionEvidenceHygiene | undefined {
  if (value === undefined) return undefined;
  const record = assertRecord(value, code, field);
  const hygiene: { -readonly [K in keyof PromotionEvidenceHygiene]: PromotionEvidenceHygiene[K] } = {};
  const benchmarkGoldUsed = assertOptionalBoolean(record.benchmarkGoldUsed, code, `${field}.benchmarkGoldUsed`);
  const privateDataUsed = assertOptionalBoolean(record.privateDataUsed, code, `${field}.privateDataUsed`);
  if (benchmarkGoldUsed !== undefined) hygiene.benchmarkGoldUsed = benchmarkGoldUsed;
  if (privateDataUsed !== undefined) hygiene.privateDataUsed = privateDataUsed;
  return hygiene;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

/** Assign a trimmed, non-empty string to `key`, or leave it absent (exactOptional-safe). */
export function assignText(target: Record<string, unknown>, key: string, value: string | undefined): void {
  const text = nonEmpty(value);
  if (text !== undefined) {
    setOwn(target, key, text); // no inherited setter swallows the field (P-POLL PP-53)
  }
}

export function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length > 0 ? text : undefined;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "unknown error";
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField, setOwn } from "../../own-fields.js";
