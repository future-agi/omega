import type { TaskTreeDispatchPlanningContext } from "./task-tree-dispatch-tool.js";
import { formatOrganismEntryWorkstreamContractSummary } from "./task-tree-planning-intent.js";

export function taskTreeExecutionContextPromptLines(
  context: TaskTreeDispatchPlanningContext | undefined,
): readonly string[] {
  if (context === undefined) {
    return [];
  }
  const lines = ["Planning context:"];
  if (context.planningIntent !== undefined) {
    lines.push(`- planning intent: ${context.planningIntent}`);
  }
  if (context.complexitySignals !== undefined && context.complexitySignals.length > 0) {
    lines.push(`- complexity signals: ${context.complexitySignals.join(", ")}`);
  }
  if (context.workstreamContract !== undefined) {
    lines.push(`- ${formatOrganismEntryWorkstreamContractSummary(context.workstreamContract)}`);
  }
  if (context.environmentSnapshot !== undefined) {
    lines.push("- environment snapshot:");
    lines.push(context.environmentSnapshot);
  }
  return lines.length > 1 ? [...lines, ""] : [];
}
