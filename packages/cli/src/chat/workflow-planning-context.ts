import type { JsonObject } from "@omega/core";
import type { ChatWorkflowTaskTreePlanningContext } from "./workflow-turn-receipt.js";
import { formatOrganismEntryWorkstreamContractSummary } from "./task-tree-planning-intent.js";

export interface WorkflowPlanningContextSummaryOptions {
  readonly prefix?: string | false;
  readonly separator?: string;
  readonly capabilityLimit?: number;
  readonly includeWorkstreamContract?: boolean;
}

export function formatWorkflowPlanningContextSummary(
  context: ChatWorkflowTaskTreePlanningContext,
  options: WorkflowPlanningContextSummaryOptions = {},
): string {
  const separator = options.separator ?? "; ";
  const parts: string[] = [];
  if (context.planningIntent !== undefined) {
    parts.push(`intent ${context.planningIntent}`);
  }
  parts.push(`signals ${context.complexitySignalCount}`);
  if (context.environmentSnapshotPresent) {
    parts.push(`snapshot ${context.environmentSnapshotChars ?? 0} chars`);
  }
  const capabilityLimit = options.capabilityLimit ?? 4;
  const capabilities = context.environmentCapabilities?.slice(0, capabilityLimit) ?? [];
  if (capabilities.length > 0) {
    parts.push(`capabilities ${capabilities.join(",")}`);
  }
  const connectorApps = context.environmentConnectorApps?.slice(0, capabilityLimit) ?? [];
  if (connectorApps.length > 0) {
    parts.push(`connectors ${connectorApps.join(",")}`);
  }
  if (context.workstreamContract !== undefined && options.includeWorkstreamContract !== false) {
    parts.push(formatOrganismEntryWorkstreamContractSummary(context.workstreamContract));
  }
  const summary = parts.join(separator);
  if (options.prefix === false) {
    return summary;
  }
  const prefix = options.prefix ?? "planning:";
  return summary.length > 0 ? `${prefix} ${summary}` : prefix;
}

export function workflowPlanningContextStatusJson(
  context: ChatWorkflowTaskTreePlanningContext | undefined,
): JsonObject | undefined {
  if (context === undefined) {
    return undefined;
  }
  return {
    summary: formatWorkflowPlanningContextSummary(context, { prefix: false }),
    ...(context.planningIntent !== undefined ? { planningIntent: context.planningIntent } : {}),
    complexitySignalCount: context.complexitySignalCount,
    complexitySignals: [...context.complexitySignals],
    environmentSnapshotPresent: context.environmentSnapshotPresent,
    ...(context.environmentSnapshotChars !== undefined ? { environmentSnapshotChars: context.environmentSnapshotChars } : {}),
    ...(context.environmentCapabilities !== undefined ? { environmentCapabilities: [...context.environmentCapabilities] } : {}),
    ...(context.environmentConnectorApps !== undefined ? { environmentConnectorApps: [...context.environmentConnectorApps] } : {}),
    ...(context.workstreamContract !== undefined
      ? {
          workstreamContract: context.workstreamContract as unknown as JsonObject,
          workstreamContractSummary: formatOrganismEntryWorkstreamContractSummary(context.workstreamContract),
        }
      : {}),
  };
}
