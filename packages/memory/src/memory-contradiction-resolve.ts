/**
 * Adjudicating a contradiction — the human decision, its receipt, and the bi-temporal edge it writes.
 *
 * Split from `memory-contradiction-review.ts` because detecting a conflict and RESOLVING one are
 * different concerns with different authority: anything may run the detector, and only a person may
 * run this. Keeping the authority gate in a module that does nothing else makes it hard to relax by
 * accident.
 *
 * See `memory-contradiction-review.ts` for the brief a person reads, and the SEAM note on
 * {@link memoryRecordsAsOfResolutions} for how this hands off to the record-level temporal envelope.
 */

import {
  appendMemoryReviewReceipt,
  assertHumanReviewAuthority,
  reviewerToJson,
  type MemoryReviewReceipt,
  type MemoryReviewer
} from "./memory-review-authority.js";
import {
  OMEGA_MEMORY_CONTRADICTION_REVIEW_PROTOCOL,
  type ContradictionBrief,
  type ContradictionResolution
} from "./memory-contradiction-review.js";
import { isMemoryConnector, type MemoryStore } from "./stores/memory.js";
import type { JsonObject, MemoryRecord } from "./types.js";

/**
 * One typed edge the resolution implies.
 *
 * Deliberately an EDGE, not a record edit. The record store has no in-place update, and inventing
 * one to carry `invalidAt` would have been a contract change smuggled in behind a review feature.
 * More importantly it is the better model: Graphiti puts `valid_at`/`invalid_at` on the EDGE for
 * exactly this reason — the fact does not change, the relationship's period of validity does. So the
 * resolution is stored as a `MemoryLink` whose metadata carries the bi-temporal window and the
 * receipt, which is append-only, survives snapshot/projection, and leaves both statements intact.
 */
export interface ContradictionEdge {
  /** The statement that wins, or the statement being rejected. */
  readonly sourceId: string;
  readonly targetId: string;
  readonly kind: "updates" | "contradicts";
  readonly label: string;
  /** Bi-temporal + audit payload written onto the link. */
  readonly metadata: JsonObject;
  readonly why: string;
}

/** Input to `resolveMemoryContradiction`: a person's verdict on one contradiction brief. */
export interface ContradictionResolutionInput {
  /** The contradiction being resolved, from the contradiction review queue. */
  readonly brief: ContradictionBrief;
  /** Who decided. Must be a human reviewer; an agent is refused with `MemoryReviewAuthorityError`. */
  readonly reviewer: MemoryReviewer;
  /**
   * The identity the host authenticated for this call. `reviewer.id` must equal it; a call that binds none (or a
   * different one) throws `MemoryReviewUnauthenticatedError` (`memory_review_unauthenticated`). There is no opt-out.
   */
  readonly authenticatedCaller?: { readonly id: string };
  /**
   * The verdict. It decides the link edges returned: `newer_supersedes_older` invalidates the older
   * statement as of `validFrom` on an `updates` edge, and the other verdicts produce their own edges.
   */
  readonly resolution: ContradictionResolution;
  /** Free-text reason recorded on the review receipt. */
  readonly note?: string;
  /**
   * When the winning statement became true in the world, as an ISO-8601 timestamp. Only a person can supply it,
   * because the text does not say. When omitted, it is the newer record's recording time.
   */
  readonly validFrom?: string;
  /** Clock for the decision time, returning an ISO-8601 timestamp. Defaults to `new Date().toISOString()`. */
  readonly now?: () => string;
  /**
   * The existing review-receipt chain. The new receipt is appended to it (hash-linked to its last
   * entry) and its id is `<brief id>#<chain length>`. When omitted, the receipt starts a new chain.
   *
   * @default []
   */
  readonly chain?: readonly MemoryReviewReceipt[];
}

/** Human adjudication of a contradiction, its review receipt, and the computed typed-link mutations. */
export interface ContradictionResolutionResult {
  readonly brief: ContradictionBrief;
  readonly resolution: ContradictionResolution;
  readonly receipt: MemoryReviewReceipt;
  readonly edges: readonly ContradictionEdge[];
}

/**
 * Record a person's adjudication and compute the mutations it implies. Human-only: an agent calling
 * this gets `MemoryReviewAuthorityError`, the same refusal the promotion queue gives. The reviewer is bound to
 * the authenticated caller: a call whose `authenticatedCaller` is missing or is a different id is refused with
 * `memory_review_unauthenticated`.
 */
export function resolveMemoryContradiction(input: ContradictionResolutionInput): ContradictionResolutionResult {
  const reviewer = assertHumanReviewAuthority(`Resolving contradiction ${input.brief.id}`, input.reviewer, {
    ...(Object.hasOwn(input, "authenticatedCaller") ? { authenticatedCaller: input.authenticatedCaller! } : {})
  });
  const now = input.now ?? (() => new Date().toISOString());
  const at = now();
  const validFrom = input.validFrom ?? input.brief.newer.recordedAt;
  const receipt = appendMemoryReviewReceipt(input.chain ?? [], {
    id: `${input.brief.id}#${(input.chain ?? []).length}`,
    subjectId: input.brief.id,
    action: "memory.contradiction.resolve",
    verdict: input.resolution,
    decidedBy: reviewer,
    decidedAt: at,
    ...(input.note !== undefined ? { note: input.note } : {}),
    detail: {
      scope: input.brief.scope,
      basis: input.brief.basis,
      subjectKey: input.brief.subjectKey,
      olderRecordId: input.brief.older.recordId,
      newerRecordId: input.brief.newer.recordId,
      validFrom
    } as JsonObject
  });
  return {
    brief: input.brief,
    resolution: input.resolution,
    receipt,
    edges: edgesFor(input.brief, input.resolution, reviewer, at, validFrom, receipt)
  };
}

function edgesFor(
  brief: ContradictionBrief,
  resolution: ContradictionResolution,
  reviewer: MemoryReviewer,
  decidedAt: string,
  validFrom: string,
  receipt: MemoryReviewReceipt
): ContradictionEdge[] {
  const stamp = (extra: JsonObject): JsonObject => ({
    protocol: OMEGA_MEMORY_CONTRADICTION_REVIEW_PROTOCOL,
    briefId: brief.id,
    resolution,
    resolvedBy: reviewerToJson(reviewer),
    resolvedAt: decidedAt,
    receiptId: receipt.id,
    receiptHash: receipt.entryHash,
    ...extra
  });
  switch (resolution) {
    case "newer_supersedes_older":
      return [
        {
          sourceId: brief.newer.recordId,
          targetId: brief.older.recordId,
          kind: "updates",
          label: `supersedes as of ${validFrom}`,
          // BI-TEMPORAL: the older statement was TRUE until `validFrom`. It is invalidated on the
          // EDGE, never deleted, so "what did we believe before this date" stays answerable.
          metadata: stamp({ validFrom, invalidAt: validFrom }),
          why: `A person judged that the fact CHANGED as of ${validFrom}; the older statement stays queryable as history.`
        }
      ];
    case "older_stands_reject_newer":
      return [
        {
          sourceId: brief.older.recordId,
          targetId: brief.newer.recordId,
          kind: "contradicts",
          label: "reviewer upheld the older statement",
          metadata: stamp({ rejectedRecordId: brief.newer.recordId, invalidAt: brief.newer.recordedAt }),
          why: "A person judged the newer statement wrong; it is invalidated rather than deleted, so the mistake stays auditable."
        }
      ];
    case "both_valid_different_context":
      return [
        {
          sourceId: brief.newer.recordId,
          targetId: brief.older.recordId,
          kind: "contradicts",
          label: "both valid in different contexts",
          metadata: stamp({ coexist: true }),
          why: "A person judged both true in different contexts; neither is invalidated."
        }
      ];
    case "both_wrong_reject_both":
      return [
        {
          sourceId: brief.newer.recordId,
          targetId: brief.older.recordId,
          kind: "contradicts",
          label: "reviewer rejected both statements",
          metadata: stamp({ rejectedRecordId: brief.newer.recordId, invalidAt: brief.newer.recordedAt, alsoRejectedRecordId: brief.older.recordId }),
          why: "Both marked invalid from their own recording times, retained for audit."
        }
      ];
    case "escalate":
      return [
        {
          sourceId: brief.newer.recordId,
          targetId: brief.older.recordId,
          kind: "contradicts",
          label: "escalated, unresolved",
          metadata: stamp({ escalated: true }),
          why: "Escalated: the conflict is recorded and visible, and nothing is invalidated."
        }
      ];
  }
}

/** Applied link IDs and unapplied source-to-target pairs, with a reason when the store lacks typed links. */
export interface ApplyContradictionResolutionResult {
  readonly applied: readonly string[];
  readonly unapplied: readonly string[];
  /** Present when the store cannot hold typed links at all. */
  readonly reason?: string;
}

/**
 * Apply the resolution to a store that can hold typed links (`MemoryConnector`).
 *
 * A store that cannot is told so explicitly and nothing is reported as applied — a resolution the
 * store silently dropped is exactly the class of lie this lane exists to prevent.
 */
export async function applyMemoryContradictionResolution(
  store: MemoryStore,
  result: ContradictionResolutionResult
): Promise<ApplyContradictionResolutionResult> {
  if (!isMemoryConnector(store)) {
    return {
      applied: [],
      unapplied: result.edges.map((edge) => `${edge.sourceId}->${edge.targetId}`),
      reason: "store is not a MemoryConnector and cannot hold the typed resolution links"
    };
  }
  const applied: string[] = [];
  for (const edge of result.edges) {
    const link = await store.createLink({
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      kind: edge.kind,
      label: edge.label,
      metadata: edge.metadata
    });
    applied.push(link.id);
  }
  return { applied, unapplied: [] };
}

/**
 * The records still believed at `asOf`, according to the contradiction resolutions people recorded in
 * `links`.
 *
 * The function answers "what did we believe on this date", where contradiction detection only answers "what do
 * we believe now". A record is excluded when a resolution link invalidated it at or before `asOf`; the
 * statement that won is excluded when `asOf` is earlier than the `validFrom` a person supplied.
 *
 * It is not a general bi-temporal query: the record-level validity envelope
 * (`validFrom`/`validTo`/`recordedAt`/`invalidatedAt`) is the authority for that, and its
 * `BitemporalEnvelope.openDecisionId` field is what this module's {@link MemoryReviewReceipt} fills. This
 * function reads only the links this module wrote, which is why its name says `Resolutions` and not
 * `AsOf`.
 *
 * @param records - The memory records to filter.
 * @param links - Memory links; only the resolution links this module wrote are read.
 * @param asOf - The date to answer for, as an ISO-8601 timestamp.
 * @returns The records believed at `asOf`.
 */
export function memoryRecordsAsOfResolutions(
  records: readonly MemoryRecord[],
  links: readonly { readonly sourceId: string; readonly targetId: string; readonly metadata?: JsonObject }[],
  asOf: string
): MemoryRecord[] {
  const invalidAtByRecord = new Map<string, string>();
  const validFromByRecord = new Map<string, string>();
  for (const link of links) {
    const metadata = link.metadata;
    if (metadata?.protocol !== OMEGA_MEMORY_CONTRADICTION_REVIEW_PROTOCOL) continue;
    const invalidAt = typeof metadata.invalidAt === "string" ? metadata.invalidAt : undefined;
    const validFrom = typeof metadata.validFrom === "string" ? metadata.validFrom : undefined;
    if (invalidAt !== undefined) invalidAtByRecord.set(link.targetId, invalidAt);
    if (validFrom !== undefined) validFromByRecord.set(link.sourceId, validFrom);
    const alsoRejected = metadata.alsoRejectedRecordId;
    if (typeof alsoRejected === "string" && invalidAt !== undefined) invalidAtByRecord.set(alsoRejected, invalidAt);
  }
  return records.filter((record) => {
    const invalidAt = invalidAtByRecord.get(record.id);
    if (invalidAt !== undefined && asOf >= invalidAt) return false;
    const validFrom = validFromByRecord.get(record.id);
    if (validFrom !== undefined && asOf < validFrom) return false;
    return true;
  });
}
