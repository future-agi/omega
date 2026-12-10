/**
 * The tenancy of an institutional record: the tenant id a write must name, and the one earlier record a write of
 * the same approval may hand back.
 *
 * `writeInstitutionalMemory` is idempotent: written again, an approval returns the record it already produced. It
 * finds that record over the administrator's `list()`, which returns every tenant's records, and it used to match
 * on the decision receipt alone. The tenancy is chosen when the approval is written (`options.tenancy`; neither the
 * candidate nor its receipt names one), so one approval may be written into several tenancies, and a caller that
 * wrote a receipt another tenancy had already written got that tenancy's record back: its id, its content and its
 * tenant ids, and no record of its own. The match now also requires exactly the tenancy the write stamps on the
 * record, compared with ingestion's `sameTenancy` over the same tuple (scope, owner, org, workspace, agent and
 * session), so a write finds its own earlier record and nothing else. Ids compare exactly, as recall compares them:
 * `Acme` and `acme` are two tenants to both.
 *
 * Within that tenancy the earlier record must also be what writing this approval stores, and still be live:
 * - the approved text, and the proposed kind when there is one;
 * - the `institutional` tag and every proposed tag (the receipt pins them; per-call `extraTags` are not compared);
 * - every field of `metadata.institutional` that is fixed once the decision is made: the receipt id and hash, the
 *   protocol, the candidate id, the fingerprint, the approver, the approval time and the proposer. `occurrences` and
 *   `sourceRecordIds` are not compared, because a re-proposal after the decision still adds to them;
 * - not expired (`memoryRecordTtlExpired`) and not quarantined (`isQuarantinedMemoryRecord`): recall withholds such a
 *   record, the write sets neither, and no repo path sets either on a record already written.
 * A receipt id and hash are no secret once the decision is made, and every tenant view may write into the shared
 * `global` scope (and into a tuple that names no org), so a record another writer put there carrying the receipt
 * is handed back only when it is exactly the live record the write would store. Anything else (another text or
 * tag, a forged approver, an expired or quarantined copy) is passed over, and the approved record is written
 * beside it.
 *
 * A record retired as history is still the approval's record and is returned: a bi-temporal closure (temporal
 * adjudication supersedes an approved policy with `applyTemporalEnvelope`) or a later record that names it in
 * `metadata.supersedes`. Writing the approval again must not bring a retired fact back. A copy planted already
 * closed is therefore returned too; a view that can write such a record can also delete the live one.
 *
 * The ids are the caller's claim. Behind a trust boundary, write through a tenant view
 * (`createTenantScopedMemoryStore`), which refuses a record its identity could not read back.
 *
 * Every tenant id is read as its holder's OWN property (PFL-R2-S7-N1): `options.tenancy` and its five ids once, into one
 * frozen object with no prototype (`institutionalTenancy`, or `NO_TENANCY` when the options name none), and both sides
 * of the lookup's comparison (`sameTenancy`). An id that exists only on a prototype, such as one a prototype-pollution
 * bug elsewhere in the process put on `Object.prototype`, is no id: it does not satisfy the id the scope requires, is
 * not stamped on the record, and neither selects nor matches another tenancy's record.
 *
 * Internal: `memory-promotion-queue.ts` uses it; no barrel re-exports it.
 */
import { hashCanonical } from "./event-log/index.js";
import { sameTenancy } from "./ingest/pipeline.js";
import { isQuarantinedMemoryRecord } from "./memory-quarantine.js";
import { reviewerToJson, type MemoryReviewer, type MemoryReviewReceipt } from "./memory-review-authority.js";
import { memoryRecordTtlExpired, type MemoryStore } from "./stores/memory.js";
import type { MemoryDocumentBinding } from "./ingest/types.js";
import type { InstitutionalMemoryTenancy, MemoryPromotionCandidate, WriteInstitutionalMemoryOptions } from "./memory-promotion-queue.js";
import type { JsonObject, MemoryKind, MemoryRecord, MemoryScope } from "./types.js";

/**
 * A tenant id exactly as given, or `undefined` when it is missing, not a string, or blank: a blank id is no id. This
 * is the rule ingestion's `requireDocumentBinding` applies to the id a scope requires.
 */
export function institutionalTenantId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** The tenant ids a write may name, in the order the write stamps them. */
const TENANT_ID_FIELDS = ["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const;

/**
 * No tenancy: one frozen object with no prototype, so no pollution of `Object.prototype` gives it a tenant id. The
 * tenancy of a write whose options have no `tenancy` of their own (or `undefined` or `null` there).
 */
const NO_TENANCY: InstitutionalMemoryTenancy = Object.freeze(Object.create(null) as InstitutionalMemoryTenancy);

/**
 * The tenancy a write names, read once: exactly the tenant ids `options.tenancy` holds as its OWN properties (and not
 * `undefined`), copied into a frozen object with no prototype, so every later read of it (the id the scope requires,
 * the ids stamped on the record, the binding the lookup compares) sees those ids and nothing a prototype adds.
 */
export function institutionalTenancy(options: Pick<WriteInstitutionalMemoryOptions, "tenancy">): InstitutionalMemoryTenancy {
  const given: unknown = Object.hasOwn(options, "tenancy") ? options.tenancy : undefined;
  if (given === undefined || given === null) {
    return NO_TENANCY;
  }
  const tenancy = Object.create(null) as Record<string, unknown>;
  for (const field of TENANT_ID_FIELDS) {
    const value = Object.hasOwn(given, field) ? (given as Record<string, unknown>)[field] : undefined;
    if (value !== undefined) {
      tenancy[field] = value;
    }
  }
  return Object.freeze(tenancy) as InstitutionalMemoryTenancy;
}

/**
 * The tenancy an institutional record is written under: its scope plus exactly the tenant ids the write names (as
 * `institutionalTenancy` read them), which are the ids the write copies onto the record. Frozen, with no prototype.
 */
export function institutionalRecordTenancy(scope: MemoryScope, tenancy: InstitutionalMemoryTenancy): MemoryDocumentBinding {
  const binding = Object.create(null) as Record<string, unknown>;
  binding.scope = scope;
  for (const field of TENANT_ID_FIELDS) {
    const value = Object.hasOwn(tenancy, field) ? tenancy[field] : undefined;
    if (value !== undefined) {
      binding[field] = value;
    }
  }
  return Object.freeze(binding) as unknown as MemoryDocumentBinding;
}

/** What writing one approval stores besides its tenancy and receipt, so what its earlier record must still hold. */
export interface InstitutionalRecordStamp {
  /** The approved text, stored as the record's `content`. */
  readonly content: string;
  /** The candidate's proposed kind, stored as the record's `kind`; absent when the candidate proposes none. */
  readonly kind?: MemoryKind;
  /** Tags every write of the approval stores: `institutional` and the proposed tags (not the per-call `extraTags`). */
  readonly tags: readonly string[];
  /** `metadata.institutional.protocol` as the write stamps it. */
  readonly protocol: string;
  /** `metadata.institutional.candidateId` as the write stamps it. */
  readonly candidateId: string;
  /** `metadata.institutional.fingerprint` as the write stamps it. */
  readonly fingerprint: string;
  /** `metadata.institutional.approvedBy` as the write stamps it. */
  readonly approvedBy: JsonObject;
  /** `metadata.institutional.approvedAt` as the write stamps it. */
  readonly approvedAt: string;
  /** `metadata.institutional.proposedBy` as the write stamps it. */
  readonly proposedBy: JsonObject;
}

/**
 * The stamp writing `candidate` stores, built with the same expressions as the write in `memory-promotion-queue.ts`
 * (the approved text `approvedContent ?? content`, `reviewerToJson(decidedBy ?? approver)`, `decidedAt ?? the
 * receipt's`). The positive twins in `memory-promotion-institutional-tenancy.test.ts` fail if the two drift apart.
 */
export function institutionalRecordStamp(
  candidate: Pick<
    MemoryPromotionCandidate,
    "id" | "content" | "approvedContent" | "proposedKind" | "proposedTags" | "fingerprint" | "decidedBy" | "decidedAt" | "proposedBy"
  >,
  receipt: Pick<MemoryReviewReceipt, "decidedAt">,
  protocol: string,
  approver: MemoryReviewer
): InstitutionalRecordStamp {
  return {
    content: candidate.approvedContent ?? candidate.content,
    ...(candidate.proposedKind !== undefined ? { kind: candidate.proposedKind } : {}),
    tags: ["institutional", ...candidate.proposedTags],
    protocol,
    candidateId: candidate.id,
    fingerprint: candidate.fingerprint,
    approvedBy: reviewerToJson(candidate.decidedBy ?? approver),
    approvedAt: candidate.decidedAt ?? receipt.decidedAt,
    proposedBy: { kind: candidate.proposedBy.kind, id: candidate.proposedBy.id }
  };
}

/**
 * The record `receipt` already produced in exactly `binding`'s tenancy, or `undefined`. A record another tenancy
 * wrote for the same receipt never matches, so neither its id nor its content reaches this caller. Nor does a
 * record in this tenancy that carries the receipt but not `stamp` (another text, kind, tag, candidate, protocol,
 * fingerprint, approver, approval time or proposer), or one that has expired or is quarantined: it is not this
 * approval's live record, so the caller writes the approved text instead of being handed it.
 */
export async function findInstitutionalRecord(
  store: MemoryStore,
  binding: MemoryDocumentBinding,
  receipt: Pick<MemoryReviewReceipt, "id" | "entryHash">,
  stamp: InstitutionalRecordStamp,
  nowMs: number = Date.now()
): Promise<MemoryRecord | undefined> {
  for (const existing of await store.list(binding.scope)) {
    if (sameTenancy(existing, binding) && isApprovalRecord(existing, receipt, stamp) && isLive(existing, nowMs)) {
      return existing;
    }
  }
  return undefined;
}

/** Whether `record` holds exactly what writing this approval stores: its receipt, its stamp, its text and its tags. */
function isApprovalRecord(
  record: MemoryRecord,
  receipt: Pick<MemoryReviewReceipt, "id" | "entryHash">,
  stamp: InstitutionalRecordStamp
): boolean {
  const earlier = record.metadata?.institutional;
  if (!isJsonRecord(earlier)) {
    return false;
  }
  return (
    earlier.decisionReceiptId === receipt.id &&
    earlier.decisionHash === receipt.entryHash &&
    earlier.candidateId === stamp.candidateId &&
    earlier.protocol === stamp.protocol &&
    earlier.fingerprint === stamp.fingerprint &&
    earlier.approvedAt === stamp.approvedAt &&
    sameJson(earlier.approvedBy, stamp.approvedBy) &&
    sameJson(earlier.proposedBy, stamp.proposedBy) &&
    record.content === stamp.content &&
    (stamp.kind === undefined || record.kind === stamp.kind) &&
    stamp.tags.every((tag) => record.tags.includes(tag))
  );
}

/** Whether recall's own expiry and quarantine gates still let `record` through at `nowMs`. */
function isLive(record: MemoryRecord, nowMs: number): boolean {
  return !memoryRecordTtlExpired(record.metadata, nowMs) && !isQuarantinedMemoryRecord(record);
}

/** Two JSON objects with the same keys and values, whatever the key order a store kept. */
function sameJson(stored: unknown, expected: JsonObject): boolean {
  return isJsonRecord(stored) && hashCanonical(stored) === hashCanonical(expected);
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
