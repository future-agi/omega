import {
  buildChatOrganismRouteReadinessForWorkflowReceipt,
  type ChatOrganismCockpitRouteReadiness,
} from "../organism-cockpit.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

export interface TuiWorkflowRouteReadinessSummary {
  readonly readiness: ChatOrganismCockpitRouteReadiness;
  readonly value: string;
  readonly chipLabel: string;
}

export function workflowRouteReadinessSummary(
  receipt: ChatWorkflowTurnReceipt,
): TuiWorkflowRouteReadinessSummary | undefined {
  if (!workflowReceiptTargetsOrganismProof(receipt) || !workflowReceiptHasProofEvidence(receipt)) {
    return undefined;
  }
  const readiness = buildChatOrganismRouteReadinessForWorkflowReceipt(receipt);
  if (readiness.status !== "partial") {
    return undefined;
  }
  const value = `${readiness.nextProofCommand} · ${readiness.summary}`;
  return {
    readiness,
    value,
    chipLabel: `needs proof · ${value}`,
  };
}

function workflowReceiptTargetsOrganismProof(receipt: ChatWorkflowTurnReceipt): boolean {
  const organismRoute = receipt.routeMode === "organism" ||
    (receipt.routeMode === "auto" && receipt.classifier.route === "organism");
  if (!organismRoute) {
    return false;
  }
  const taskTree = receipt.execution.taskTree;
  return taskTree.expected ||
    taskTree.toolCalled ||
    receipt.execution.suggestedTool === "run_task_tree" ||
    receipt.execution.suggestedTool === "drive_task_tree" ||
    receipt.taskTreeRoute !== undefined ||
    receipt.execution.society !== undefined ||
    (receipt.execution.memberTools?.length ?? 0) > 0;
}

function workflowReceiptHasProofEvidence(receipt: ChatWorkflowTurnReceipt): boolean {
  const taskTree = receipt.execution.taskTree;
  return taskTree.laneMix !== undefined ||
    (taskTree.dispatchStartedCount ?? 0) > 0 ||
    (taskTree.directStepCount ?? 0) > 0 ||
    (taskTree.societyStepCount ?? 0) > 0 ||
    (taskTree.elasticStepCount ?? 0) > 0 ||
    receipt.taskTreeRoute === "elastic" ||
    receipt.execution.society !== undefined ||
    (receipt.execution.memberTools?.length ?? 0) > 0;
}
