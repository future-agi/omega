import type { RuntimeToolCallBudget } from "@omega/core";
import type { TurnToolCallBudget } from "./turn-tool-call-budget.js";
import { delegatedToolCallBudget } from "./delegated-tool-call-budget.js";

/**
 * Background work shares its spawning turn's cap, but must leave the parent room to inspect
 * receipts and finish. Reserve the ordinary finalization quarter (at most eight calls) once
 * against the shared ledger: multiple lanes neither multiply the reserve nor gain new capacity.
 * Capture this view at launch so a later user turn cannot replenish a still-running lane.
 */
export function backgroundToolCallBudget(
  turn: TurnToolCallBudget | undefined,
): RuntimeToolCallBudget | undefined {
  return delegatedToolCallBudget(turn);
}

export interface CapturedBackgroundToolCallBudget {
  readonly turn: TurnToolCallBudget | undefined;
  readonly lane: RuntimeToolCallBudget | undefined;
}

/** Inspect the actual captured delegated view without spending or replenishing its ledger. */
export function backgroundToolCallAllowanceAvailable(budget: RuntimeToolCallBudget | undefined): boolean {
  if (budget === undefined) return true;
  try {
    const claim = budget.claim(0);
    return claim.admitted === 0 && Number.isSafeInteger(claim.remaining) && claim.remaining > 0;
  } catch { return false; }
}
