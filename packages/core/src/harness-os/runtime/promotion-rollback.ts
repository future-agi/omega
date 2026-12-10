// Omega Agent Harness OS - kernel-mediated promotion ROLLBACK entrypoint (Phase 2B.5).
//
// The promotion kernel can mint a `promote` decision and record it in the append-only, hash-chained
// ledger, but until now there was no way to REVERSE one. This module adds that seam without breaking
// the ledger's discipline: a rollback is not an edit, it is a NEW superseding decision.
//
//   promotion.rollback(decisionId, { reason, actor })
//     1. loads the target decision from the ledger (single source of truth);
//     2. refuses a typed PromotionRollbackError when the id is unknown, the target is not a
//        `promote` (you cannot roll back a refusal / quarantine), or it was ALREADY rolled back
//        (double-rollback), or the request is malformed;
//     3. mints a superseding decision THROUGH the one kernel path (`decideRollback`), whose
//        top-level `rollbackRef` links to the rolled-back decision and whose `metadata.rollback`
//        marker names it;
//     4. appends that decision as a new chained ledger entry - the original entry is NEVER mutated.
//
// Reads recover the "effective" status (promoted-then-rolled-back) from the pair via
// `readEffectivePromotionStatus` - a promote is effective until a rollback that references its id
// appears later in the ledger.

import type { PromotionDecision } from "../../harness-os-contracts.js";
import {
  decidePromotion,
  decideRollback,
  readPromotionRollbackMarker,
  type DecidePromotionInput,
  type PromotionRollbackMarker
} from "../../harness-os-promotion-kernel.js";
import type { PromotionLedger, PromotionLedgerEntry } from "./promotion-ledger.js";
import type { HarnessOsPromotionApi, PromotionRollbackOptions } from "./types.js";

/** Machine-readable refusal codes for {@link PromotionRollbackError}. */
export type PromotionRollbackErrorCode =
  | "unknown_decision"
  | "not_a_promotion"
  | "already_rolled_back"
  | "invalid_request";

/**
 * Thrown by {@link HarnessOsPromotionApi.rollback} when a rollback cannot proceed. Every case is a
 * refusal, never a silent no-op: an unknown id, a non-`promote` target, a target already reversed,
 * or a malformed request (empty reason / actor).
 */
export class PromotionRollbackError extends Error {
  readonly code: PromotionRollbackErrorCode;
  /** The target decision id the rollback was attempted against, when known. */
  readonly decisionId?: string;

  constructor(code: PromotionRollbackErrorCode, message: string, decisionId?: string) {
    super(message);
    this.name = "PromotionRollbackError";
    this.code = code;
    if (decisionId !== undefined) {
      this.decisionId = decisionId;
    }
  }
}

/** The effective status of a decision once rollbacks are taken into account. */
export interface EffectivePromotionStatus {
  /** The decision being described. */
  readonly decision: PromotionDecision;
  /** True when a later rollback decision references this decision's id. */
  readonly rolledBack: boolean;
  /** The id of the superseding rollback decision, when `rolledBack`. */
  readonly rolledBackByDecisionId?: string;
  /** When the superseding rollback was decided (its `decidedAt`), when `rolledBack`. */
  readonly rolledBackAt?: string;
  /** The rollback marker (actor / reason) off the superseding decision, when `rolledBack`. */
  readonly rollback?: PromotionRollbackMarker;
}

/** Find the rollback decision (if any) that supersedes `decisionId`, scanning append order. */
function findRollbackFor(entries: readonly PromotionLedgerEntry[], decisionId: string): PromotionDecision | undefined {
  for (const entry of entries) {
    const marker = readPromotionRollbackMarker(entry.decision);
    if (marker !== undefined && marker.rolledBackDecisionId === decisionId) {
      return entry.decision;
    }
  }
  return undefined;
}

/**
 * Compute the effective status of the ledger decision with `decisionId`, or undefined when no such
 * decision exists. A `promote` is effective until a rollback referencing its id appears later; the
 * caller reads "promoted-then-rolled-back" from `rolledBack`.
 */
export function readEffectivePromotionStatus(
  entries: readonly PromotionLedgerEntry[],
  decisionId: string
): EffectivePromotionStatus | undefined {
  const targetIndex = entries.findIndex((entry) => entry.decision.id === decisionId);
  const target = entries[targetIndex]?.decision;
  if (target === undefined) {
    return undefined;
  }
  const rollback = findRollbackFor(entries.slice(targetIndex + 1), decisionId);
  if (rollback === undefined) {
    return { decision: target, rolledBack: false };
  }
  const marker = readPromotionRollbackMarker(rollback);
  return {
    decision: target,
    rolledBack: true,
    rolledBackByDecisionId: rollback.id,
    rolledBackAt: rollback.decidedAt,
    ...(marker !== undefined ? { rollback: marker } : {})
  };
}

/** Dependencies for {@link createHarnessOsPromotionApi}. */
export interface HarnessOsPromotionApiDeps {
  /** The append-only, hash-chained decision ledger backing the promotions plane. */
  readonly ledger: PromotionLedger;
  /** Injected ISO clock so rollback timestamps are deterministic in tests. Defaults to the ledger's own. */
  readonly nowIso?: () => string;
}

/**
 * Compose the promotion API surface (`decide` + `rollback` + `ledger`). Both mutating paths record
 * THROUGH the one kernel and append to the same ledger, so the ledger remains the single source of
 * truth and every promote / refusal / rollback is a hash-chained entry.
 */
export function createHarnessOsPromotionApi(deps: HarnessOsPromotionApiDeps): HarnessOsPromotionApi {
  const { ledger, nowIso } = deps;
  return {
    decide(input: DecidePromotionInput): PromotionDecision {
      // The harness clock dates receipts, so it must also date the decision that checks their age.
      // An explicit `input.now` still wins.
      return ledger.record(decidePromotion({ ...(nowIso !== undefined ? { now: nowIso } : {}), ...input }));
    },
    rollback(rolledBackDecisionId: string, options: PromotionRollbackOptions): PromotionDecision {
      const id = typeof rolledBackDecisionId === "string" ? rolledBackDecisionId.trim() : "";
      if (id.length === 0) {
        throw new PromotionRollbackError("invalid_request", "rollback requires a non-empty decision id.");
      }
      const reason = typeof options?.reason === "string" ? options.reason.trim() : "";
      const actor = typeof options?.actor === "string" ? options.actor.trim() : "";
      if (reason.length === 0) {
        throw new PromotionRollbackError("invalid_request", "rollback requires a non-empty reason.", id);
      }
      if (actor.length === 0) {
        throw new PromotionRollbackError("invalid_request", "rollback requires a non-empty actor.", id);
      }

      const entries = ledger.list();
      const targetIndex = entries.findIndex((entry) => entry.decision.id === id);
      const target = entries[targetIndex]?.decision;
      if (target === undefined) {
        throw new PromotionRollbackError("unknown_decision", `No promotion decision with id '${id}' exists in the ledger.`, id);
      }
      if (target.decision !== "promote") {
        throw new PromotionRollbackError(
          "not_a_promotion",
          `Decision '${id}' is a '${target.decision}', not a 'promote'; only a promotion can be rolled back.`,
          id
        );
      }
      const existing = findRollbackFor(entries.slice(targetIndex + 1), id);
      if (existing !== undefined) {
        throw new PromotionRollbackError(
          "already_rolled_back",
          `Decision '${id}' was already rolled back by '${existing.id}'.`,
          id
        );
      }

      const decision = decideRollback({
        subject: target.subject,
        rolledBackDecisionId: id,
        reason,
        actor,
        ...(nowIso !== undefined ? { now: nowIso } : {})
      });
      return ledger.record(decision);
    },
    ledger
  };
}
