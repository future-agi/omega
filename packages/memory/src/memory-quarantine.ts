import type { MemoryRecord } from "./types.js";

/**
 * QUARANTINE — the shelf for memory that was written but not endorsed.
 *
 * A machine may write what it observed; only a review may make it reusable. A
 * distiller that materializes an unreviewed profile straight into active
 * procedural memory has produced institutional knowledge out of a guess: the
 * next recall hands the agent a "lesson" nobody stood behind, at the same rank
 * as a policy a person actually set. The tag that says `needs_review` on such a
 * record enforces nothing; it is a label, and a label is not a gate.
 *
 * Quarantine is the honest middle. The record is kept — durable, inspectable,
 * listable, exportable — but:
 *
 *   - RECALL EXCLUDES IT. The admission predicate in `stores/memory.ts` declines
 *     a quarantined record unless the query says `includeQuarantined: true`, so
 *     the exclusion holds for every store and backend that shares that predicate
 *     rather than depending on each caller to remember.
 *   - ITS IMPORTANCE SHOULD BE CAPPED at {@link MEMORY_QUARANTINE_MAX_IMPORTANCE},
 *     so a record that is later released cannot arrive outranking reviewed
 *     knowledge. The cap is the WRITER'S job: stores do not apply it (a
 *     quarantined `put` keeps the importance it was given), so every writer
 *     that stamps {@link memoryQuarantineVerdict} must also pass the importance
 *     through {@link clampQuarantinedImportance}.
 *
 * Release is deliberately NOT a flag on the writing command. Anyone can type
 * `--approved-by`; a self-declared approval is the same theatre as a
 * `needs_review` tag. Promotion runs through the human review queue in
 * `memory-promotion-queue.ts` (`omega-memory-promotion/v1`), where only a person
 * may approve and the decision is hash-chained and names the approver.
 */

/** Reserved `MemoryRecord.metadata` key holding the quarantine verdict. */
export const MEMORY_QUARANTINE_METADATA_KEY = "omegaQuarantine" as const;

/** Tag stamped on quarantined records so an operator can list them. */
export const MEMORY_QUARANTINE_TAG = "omega-quarantined" as const;

/**
 * Importance ceiling for quarantined memory. Well under any reviewed record's,
 * so an unreviewed observation cannot outrank endorsed knowledge if it is ever
 * recalled deliberately. Applied by {@link clampQuarantinedImportance}, which
 * the writer calls; stores do not enforce it.
 */
export const MEMORY_QUARANTINE_MAX_IMPORTANCE = 0.2;

/** Quarantine metadata containing a true marker, reason, optional source status, and human-release instructions. */
export type MemoryQuarantineVerdict = {
  /** Always true; presence of the key is what the admission predicate reads. */
  readonly quarantined: true;
  /** Why this record is not reusable yet, e.g. `"needs_review"`. */
  readonly reason: string;
  /** Free-form source status that produced the quarantine, when there is one. */
  readonly status?: string;
  /** How a person releases it. */
  readonly release: string;
};

/** Input to `memoryQuarantineVerdict`: why a record must stay out of recall until reviewed. */
export interface MemoryQuarantineInput {
  /** Why the record is quarantined, recorded on the verdict for the reviewer. */
  readonly reason: string;
  /** Free-text status carried on the verdict (for example the review state). Omitted when undefined. */
  readonly status?: string | undefined;
}

/** The metadata block to merge into a record that must not be recalled yet. */
export function memoryQuarantineVerdict(input: MemoryQuarantineInput): MemoryQuarantineVerdict {
  return {
    quarantined: true,
    reason: input.reason,
    ...(ownField(input, "status") !== undefined ? { status: ownField(input, "status")! } : {}),
    release: "Promote through the human memory review queue (omega-memory-promotion/v1); recall excludes this record until then."
  } as MemoryQuarantineVerdict;
}

/** True when this record is quarantined and therefore outside default recall. */
export function isQuarantinedMemoryRecord(record: Pick<MemoryRecord, "metadata">): boolean {
  const verdict = record.metadata?.[MEMORY_QUARANTINE_METADATA_KEY];
  return typeof verdict === "object" && verdict !== null && !Array.isArray(verdict)
    ? (verdict as { quarantined?: unknown }).quarantined === true
    : false;
}

/** Clamp an importance score to the quarantine ceiling. */
export function clampQuarantinedImportance(importance: number): number {
  return Number.isFinite(importance)
    ? Math.min(Math.max(importance, 0), MEMORY_QUARANTINE_MAX_IMPORTANCE)
    : MEMORY_QUARANTINE_MAX_IMPORTANCE;
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "./internal/own-fields.js";
