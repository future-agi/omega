import type { JsonObject } from "@omega/core";
import type { TaskTreeDispatchPlanningContext } from "./task-tree-dispatch-tool.js";
import { formatOrganismEntryWorkstreamContractSummary } from "./task-tree-planning-intent.js";

export function taskTreePlanningContextReceipt(
  context: TaskTreeDispatchPlanningContext | undefined,
): JsonObject | undefined {
  if (
    context === undefined ||
    (context.planningIntent === undefined &&
      (context.complexitySignals === undefined || context.complexitySignals.length === 0) &&
      context.environmentSnapshot === undefined &&
      context.workstreamContract === undefined)
  ) {
    return undefined;
  }
  return {
    ...(context.planningIntent !== undefined ? { planningIntent: context.planningIntent } : {}),
    ...(context.complexitySignals !== undefined && context.complexitySignals.length > 0
      ? { complexitySignals: [...context.complexitySignals] }
      : {}),
    ...(context.environmentSnapshot !== undefined ? { environmentSnapshot: context.environmentSnapshot } : {}),
    ...(context.workstreamContract !== undefined
      ? { workstreamContract: context.workstreamContract as unknown as JsonObject }
      : {}),
  };
}

export function taskTreeWorkstreamContractAction(
  context: TaskTreeDispatchPlanningContext | undefined,
): string | undefined {
  return context?.workstreamContract !== undefined
    ? formatOrganismEntryWorkstreamContractSummary(context.workstreamContract)
    : undefined;
}
