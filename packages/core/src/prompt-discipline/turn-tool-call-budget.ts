import type { RuntimeToolCallBudget, RuntimeToolCallBudgetClaim } from "../runtime.js";

/** Point-in-time snapshot of tool-call counts and remaining budget for a turn. */
export interface TurnToolCallBudgetSnapshot {
  readonly limit: number;
  readonly admitted: number;
  readonly remaining: number;
  /** Planned calls refused by this shared ledger; the runtime emits one denied ToolResult per call. */
  readonly deniedResultCount: number;
}

/**
 * One outer turn's aggregate tool-call ledger. Claims are synchronous so parallel root/member
 * plans cannot observe the same slot. Nested runs capture this object itself: replacing the
 * controller's pointer for a later turn cannot mutate or replenish an already-running old turn.
 */
export interface TurnToolCallBudget extends RuntimeToolCallBudget {
  readonly limit: number;
  /**
   * Share this ledger while preserving `reservedRemaining` calls for a later phase. Denials are
   * still counted on the outer ledger, so strict-cap witnesses remain complete.
   */
  withReservedRemaining(reservedRemaining: number): RuntimeToolCallBudget;
  /**
   * Share this ledger while preserving later capacity and bounding one child consumer. The child
   * limit is admission capacity, not a second budget: every admitted and denied call is still
   * recorded on this outer ledger and therefore on the strict task witness.
   */
  withReservedRemainingAndAdmissionLimit(
    reservedRemaining: number,
    admissionLimit: number,
  ): RuntimeToolCallBudget;
  snapshot(): TurnToolCallBudgetSnapshot;
}

/** Create a bounded per-turn tool-call budget tracker. */
export function createTurnToolCallBudget(limit: number): TurnToolCallBudget {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError("Turn tool-call budget limit must be a non-negative safe integer.");
  }
  let admitted = 0;
  let deniedResultCount = 0;
  const claim = (requested: number, reservedRemaining: number): RuntimeToolCallBudgetClaim => {
    if (!Number.isSafeInteger(requested) || requested < 0) {
      throw new RangeError("Tool-call budget claims must request a non-negative safe integer.");
    }
    const available = Math.max(0, limit - admitted - reservedRemaining);
    const granted = Math.min(requested, available);
    admitted += granted;
    deniedResultCount += requested - granted;
    return { admitted: granted, remaining: Math.max(0, limit - admitted - reservedRemaining) };
  };
  const validateReservedRemaining = (reservedRemaining: number): void => {
    if (
      !Number.isSafeInteger(reservedRemaining) ||
      reservedRemaining < 0 ||
      reservedRemaining > limit
    ) {
      throw new RangeError(
        "Reserved tool-call capacity must be a safe integer within the turn limit.",
      );
    }
  };
  return {
    limit,
    claim(requested: number): RuntimeToolCallBudgetClaim {
      return claim(requested, 0);
    },
    withReservedRemaining(reservedRemaining: number): RuntimeToolCallBudget {
      validateReservedRemaining(reservedRemaining);
      return {
        claim(requested: number): RuntimeToolCallBudgetClaim {
          return claim(requested, reservedRemaining);
        },
      };
    },
    withReservedRemainingAndAdmissionLimit(
      reservedRemaining: number,
      admissionLimit: number,
    ): RuntimeToolCallBudget {
      validateReservedRemaining(reservedRemaining);
      if (!Number.isSafeInteger(admissionLimit) || admissionLimit < 0 || admissionLimit > limit) {
        throw new RangeError(
          "Child tool-call admission capacity must be a safe integer within the turn limit.",
        );
      }
      let childAdmitted = 0;
      return {
        claim(requested: number): RuntimeToolCallBudgetClaim {
          if (!Number.isSafeInteger(requested) || requested < 0) {
            throw new RangeError(
              "Tool-call budget claims must request a non-negative safe integer.",
            );
          }
          const outerAvailable = Math.max(0, limit - admitted - reservedRemaining);
          const childAvailable = Math.max(0, admissionLimit - childAdmitted);
          const granted = Math.min(requested, outerAvailable, childAvailable);
          admitted += granted;
          childAdmitted += granted;
          deniedResultCount += requested - granted;
          return {
            admitted: granted,
            remaining: Math.min(
              Math.max(0, limit - admitted - reservedRemaining),
              Math.max(0, admissionLimit - childAdmitted),
            ),
          };
        },
      };
    },
    snapshot: () => ({ limit, admitted, remaining: limit - admitted, deniedResultCount }),
  };
}
