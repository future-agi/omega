import type { RuntimeToolCallBudget } from "@omega/core";
import type { TurnToolCallBudget } from "./turn-tool-call-budget.js";

/**
 * Every delegated lane shares its launching turn's ledger while leaving the parent room to
 * inspect receipts and finish. All views reserve the same quarter (at most eight calls), so
 * mixed background/society fan-out neither multiplies the reserve nor adds capacity. Capture
 * at runner construction: replacing the controller's active turn cannot replenish old work.
 * Explicit lane budgets already encode their finalization/admission policy and stay intact.
 */
export function delegatedToolCallBudget(
  turn: TurnToolCallBudget | undefined,
  override?: RuntimeToolCallBudget,
): RuntimeToolCallBudget | undefined {
  if (override !== undefined) return override;
  if (turn === undefined) return undefined;
  const reserved = Math.min(turn.limit, 8, Math.max(1, Math.floor(turn.limit / 4)));
  return turn.withReservedRemaining(reserved);
}
