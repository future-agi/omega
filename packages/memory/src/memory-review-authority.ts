/**
 * Human review authority for memory decisions (`omega-memory-review/v1`).
 *
 * WHY THIS EXISTS AS ITS OWN MODULE: two different capabilities — promoting accumulated memory into
 * institutional knowledge (`memory-promotion-queue.ts`) and resolving a contradiction
 * (`memory-contradiction-review.ts`) — must both be decidable ONLY by a person. If each module wrote
 * its own authority check, one of them would eventually be relaxed "just for automation" and the
 * property would be gone. There is exactly one check, here, and it is fail-closed.
 *
 * The asymmetry is deliberate and is the whole point:
 *
 *   - An AGENT may PROPOSE without limit. Proposal is cheap and reversible.
 *   - Only a HUMAN may DECIDE. There is no policy flag, no confidence threshold and no "trusted
 *     agent" escape hatch that turns an agent into a deciding authority, because the value of the
 *     institutional record is precisely that a person put their name on it.
 *
 * A vendor whose incentive is retention wants the opposite: automatic accumulation, because volume
 * is lock-in. A gate that refuses the vendor's own writes is only rational for a vendor selling the
 * customer's *ownership* of the result.
 *
 * Every decision is receipted and hash-chained with the SAME canonical hasher the memory event log
 * uses (`event-log/hash-chain.ts`), so a decision log is tamper-evident and a decision can
 * be cited from the record it produced.
 */

import { hashCanonical } from "./event-log/index.js";
import type { JsonObject, JsonValue } from "./types.js";

/** Version identifier stamped on human memory-review receipts. */
export const OMEGA_MEMORY_REVIEW_PROTOCOL = "omega-memory-review/v1" as const;

/** The genesis link of a decision chain: a fixed, domain-separated anchor. */
export const OMEGA_MEMORY_REVIEW_GENESIS_HASH = hashCanonical(`${OMEGA_MEMORY_REVIEW_PROTOCOL}:genesis`);

/**
 * Who is acting. `kind` is load-bearing: it is the field {@link assertHumanReviewAuthority} reads,
 * and the only value that can decide anything is `"human"`.
 */
export interface MemoryReviewer {
  readonly kind: "human" | "agent" | "system";
  /** Stable identity (email, user id, agent id). Recorded verbatim on the receipt. */
  readonly id: string;
  readonly displayName?: string;
  /** Optional role string, recorded for audit. It is NOT consulted by the authority check. */
  readonly role?: string;
}

/** Thrown when a non-human tried to decide. Never downgraded to a warning. */
export class MemoryReviewAuthorityError extends Error {
  readonly code = "memory_review_requires_human" as const;
  constructor(
    readonly action: string,
    readonly reviewer: MemoryReviewer
  ) {
    super(
      `${action} requires a HUMAN reviewer; refusing a decision from reviewer kind "${reviewer.kind}" (${reviewer.id}). ` +
        "An agent may propose, but only a person can approve accumulated memory into institutional knowledge " +
        "or adjudicate a contradiction. There is no override."
    );
    this.name = "MemoryReviewAuthorityError";
  }
}

/** Thrown when a reviewer identity is structurally unusable (no id). */
export class MemoryReviewIdentityError extends Error {
  readonly code = "memory_review_identity_missing" as const;
  constructor(action: string) {
    super(`${action} requires a reviewer identity with a non-empty id; an anonymous approval is not auditable.`);
    this.name = "MemoryReviewIdentityError";
  }
}

/**
 * Thrown when a decision names a reviewer the call did not authenticate: the caller bound to the call is a
 * different identity, or the host requires a bound caller and none was given.
 */
export class MemoryReviewUnauthenticatedError extends Error {
  readonly code = "memory_review_unauthenticated" as const;
  constructor(
    readonly action: string,
    readonly declaredId: string,
    readonly authenticatedId: string | undefined
  ) {
    super(
      authenticatedId === undefined
        ? `${action} requires the reviewer to be the authenticated caller, and this call names none; a declared reviewer is not an identity.`
        : `${action}: the declared reviewer "${declaredId}" is not the authenticated caller "${authenticatedId}".`
    );
    this.name = "MemoryReviewUnauthenticatedError";
  }
}

/**
 * The identity a host authenticated for a decision call (a session, a token, a CLI login). The reviewer's `id` must
 * equal it. A call that binds none is refused: there is no switch that turns this off.
 */
export interface MemoryReviewCaller {
  /** The authenticated identity, as the host's own authentication produced it. */
  readonly authenticatedCaller?: { readonly id: string };
}

/**
 * The one authority check. Returns the normalized reviewer on success; throws otherwise.
 *
 * Fail-closed on BOTH axes: a non-human kind is refused, and a human with no id is refused too —
 * an unattributable approval is worth no more than an automatic one. When the call binds an authenticated caller
 * (`caller.authenticatedCaller`), the reviewer's id must be that identity, so a declared `kind: "human"` is not
 * enough, and a call that binds none is refused with `memory_review_unauthenticated`. This is the default and has
 * no opt-out. To re-check a decision that was already recorded (not to make one), use {@link assertRecordedHumanReviewer}.
 */
export function assertHumanReviewAuthority(action: string, reviewer: MemoryReviewer, caller: MemoryReviewCaller = {}): MemoryReviewer {
  const id = reviewer.id?.trim() ?? "";
  if (id.length === 0) {
    throw new MemoryReviewIdentityError(action);
  }
  if (reviewer.kind !== "human") {
    throw new MemoryReviewAuthorityError(action, reviewer);
  }
  const bound = Object.hasOwn(caller, "authenticatedCaller") ? caller.authenticatedCaller : undefined;
  const boundId = bound !== undefined && Object.hasOwn(bound, "id") && typeof bound.id === "string" ? bound.id.trim() : undefined;
  if (boundId !== undefined && boundId.length > 0) {
    if (boundId !== id) throw new MemoryReviewUnauthenticatedError(action, id, boundId);
  } else {
    throw new MemoryReviewUnauthenticatedError(action, id, undefined);
  }
  return {
    kind: "human",
    id,
    ...(reviewer.displayName !== undefined ? { displayName: reviewer.displayName } : {}),
    ...(reviewer.role !== undefined ? { role: reviewer.role } : {})
  };
}

/**
 * Re-check the reviewer on a decision that was ALREADY made and recorded (a receipt read back from a verified chain).
 * It makes no decision, so it binds no caller: the identity was authenticated when the receipt was minted
 * ({@link assertHumanReviewAuthority}), and the receipt's hash chain is what proves it was not altered. Still fail-closed
 * on a non-human kind or a blank id. Never use it to authorize a new decision.
 */
export function assertRecordedHumanReviewer(action: string, reviewer: MemoryReviewer): MemoryReviewer {
  const id = reviewer.id?.trim() ?? "";
  if (id.length === 0) throw new MemoryReviewIdentityError(action);
  if (reviewer.kind !== "human") throw new MemoryReviewAuthorityError(action, reviewer);
  return { kind: "human", id, ...(reviewer.displayName !== undefined ? { displayName: reviewer.displayName } : {}), ...(reviewer.role !== undefined ? { role: reviewer.role } : {}) };
}

/** A single hash-chained decision receipt. `entryHash` covers every field except itself. */
export interface MemoryReviewReceipt {
  readonly protocol: typeof OMEGA_MEMORY_REVIEW_PROTOCOL;
  readonly seq: number;
  readonly id: string;
  /** What was decided about (candidate id, contradiction brief id, …). */
  readonly subjectId: string;
  readonly action: string;
  readonly verdict: string;
  readonly decidedBy: MemoryReviewer;
  readonly decidedAt: string;
  readonly note?: string;
  /** Decision-specific payload (edited content, chosen valid-time, …). */
  readonly detail?: JsonObject;
  readonly prevHash: string;
  readonly entryHash: string;
}

/** Mint the next receipt in a chain. Pure: the caller owns storage and ordering. */
export function appendMemoryReviewReceipt(
  chain: readonly MemoryReviewReceipt[],
  input: {
    readonly id: string;
    readonly subjectId: string;
    readonly action: string;
    readonly verdict: string;
    readonly decidedBy: MemoryReviewer;
    readonly decidedAt: string;
    readonly note?: string;
    readonly detail?: JsonObject;
  }
): MemoryReviewReceipt {
  const prev = chain.at(-1);
  const unsealed = {
    protocol: OMEGA_MEMORY_REVIEW_PROTOCOL,
    seq: chain.length,
    id: input.id,
    subjectId: input.subjectId,
    action: input.action,
    verdict: input.verdict,
    decidedBy: input.decidedBy,
    decidedAt: input.decidedAt,
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.detail !== undefined ? { detail: input.detail } : {}),
    prevHash: prev?.entryHash ?? OMEGA_MEMORY_REVIEW_GENESIS_HASH
  } as const;
  return { ...unsealed, entryHash: hashCanonical(unsealed) };
}

/** Recompute a receipt's content hash (over every field except `entryHash`). */
export function computeMemoryReviewReceiptHash(receipt: MemoryReviewReceipt): string {
  const rest: Record<string, unknown> = { ...receipt };
  delete rest.entryHash;
  return hashCanonical(rest);
}

/** Chain-check outcome with the number checked and optional first failing sequence, receipt id, and reason. */
export interface MemoryReviewChainVerification {
  readonly ok: boolean;
  readonly checked: number;
  readonly brokenAtSeq?: number;
  readonly brokenReceiptId?: string;
  readonly reason?: "prev_hash_mismatch" | "content_hash_mismatch" | "non_contiguous_seq";
}

/**
 * Verify a decision chain: edits, reorders, insertions and deletions all break it. Mirrors
 * `verifyMemoryChain` for memory events, so an operator learns ONE verification story.
 */
export function verifyMemoryReviewChain(chain: readonly MemoryReviewReceipt[]): MemoryReviewChainVerification {
  const ordered = [...chain].sort((left, right) => left.seq - right.seq);
  let expectedPrev = OMEGA_MEMORY_REVIEW_GENESIS_HASH;
  for (let index = 0; index < ordered.length; index += 1) {
    const receipt = ordered[index];
    if (receipt === undefined) {
      continue;
    }
    if (receipt.seq !== index) {
      return { ok: false, checked: index, brokenAtSeq: receipt.seq, brokenReceiptId: receipt.id, reason: "non_contiguous_seq" };
    }
    if (receipt.prevHash !== expectedPrev) {
      return { ok: false, checked: index, brokenAtSeq: receipt.seq, brokenReceiptId: receipt.id, reason: "prev_hash_mismatch" };
    }
    if (computeMemoryReviewReceiptHash(receipt) !== receipt.entryHash) {
      return { ok: false, checked: index, brokenAtSeq: receipt.seq, brokenReceiptId: receipt.id, reason: "content_hash_mismatch" };
    }
    expectedPrev = receipt.entryHash;
  }
  return { ok: true, checked: ordered.length };
}

/** Render a reviewer for a receipt line a person reads. */
export function describeMemoryReviewer(reviewer: MemoryReviewer): string {
  const name = reviewer.displayName !== undefined ? `${reviewer.displayName} <${reviewer.id}>` : reviewer.id;
  return reviewer.role !== undefined ? `${name} (${reviewer.role})` : name;
}

/** JSON-safe reviewer projection for record metadata. */
export function reviewerToJson(reviewer: MemoryReviewer): JsonObject {
  const out: Record<string, JsonValue> = { kind: reviewer.kind, id: reviewer.id };
  if (reviewer.displayName !== undefined) out.displayName = reviewer.displayName;
  if (reviewer.role !== undefined) out.role = reviewer.role;
  return out as JsonObject;
}
