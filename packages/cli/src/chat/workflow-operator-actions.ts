import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { DEFAULT_TASK_TREE_CONTINUATION_ROUTE } from "./task-tree-continuation-hint.js";
import { workflowTaskTreeSettled } from "./workflow-task-tree-state.js";

export interface WorkflowOperatorActionSummary {
  readonly commands: readonly string[];
  readonly urgent: boolean;
}

export function workflowOperatorActionSummary(receipt: ChatWorkflowTurnReceipt): WorkflowOperatorActionSummary | undefined {
  const taskTree = receipt.execution.taskTree;
  const commands: string[] = [];
  let urgent = false;

  const mergePendingTaskId = taskTree.mergePendingTaskIds?.[0];
  if (mergePendingTaskId !== undefined) {
    commands.push(`/merge-task ${mergePendingTaskId}`);
    urgent = true;
  }

  if (workflowTaskTreeNeedsOperatorInspection(receipt)) {
    const driveCommand = workflowTaskTreeDriveCommand(receipt);
    if (driveCommand !== undefined) {
      commands.push(driveCommand);
    }
    commands.push("/task-tree --json");
  }

  if (commands.length > 0 && (receipt.routeMode !== "direct" || taskTree.expected || taskTree.toolCalled || receipt.execution.society !== undefined)) {
    commands.push("/route last --json");
  }

  const unique = uniqueStrings(commands);
  if (unique.length === 0) {
    return undefined;
  }
  return {
    commands: unique,
    urgent,
  };
}

function workflowTaskTreeDriveCommand(receipt: ChatWorkflowTurnReceipt): string | undefined {
  const taskTree = receipt.execution.taskTree;
  if (workflowTaskTreeSettled(taskTree)) {
    return undefined;
  }
  if ((taskTree.mergePendingTaskIds?.length ?? 0) > 0 || (taskTree.mergePendingNodeIds?.length ?? 0) > 0) {
    return undefined;
  }
  const continuation = taskTree.continuation;
  if (continuation !== undefined) {
    const route = continuation.driveRoute ?? workflowTaskTreeDefaultDriveRoute(receipt);
    const waitMs = continuation.driveWaitMs ?? 1500;
    const maxSteps = continuation.driveMaxSteps ?? 3;
    return `/task-tree drive --route ${route} --wait-ms ${waitMs} --max-steps ${maxSteps}`;
  }
  if (taskTree.nextActions?.some((action) => /drive_task_tree|continue|continuation/iu.test(action)) === true) {
    return `/task-tree drive --route ${workflowTaskTreeDefaultDriveRoute(receipt)}`;
  }
  return undefined;
}

function workflowTaskTreeDefaultDriveRoute(receipt: ChatWorkflowTurnReceipt): string {
  return receipt.taskTreeRoute ?? DEFAULT_TASK_TREE_CONTINUATION_ROUTE;
}

export function formatWorkflowOperatorActionSummary(
  summary: WorkflowOperatorActionSummary | undefined,
  separator = " · ",
): string | undefined {
  if (summary === undefined || summary.commands.length === 0) {
    return undefined;
  }
  return summary.commands.join(separator);
}

function workflowTaskTreeNeedsOperatorInspection(receipt: ChatWorkflowTurnReceipt): boolean {
  const taskTree = receipt.execution.taskTree;
  if (!taskTree.expected && !taskTree.toolCalled) {
    return false;
  }
  if ((taskTree.mergePendingTaskIds?.length ?? 0) > 0 || (taskTree.mergePendingNodeIds?.length ?? 0) > 0) {
    return true;
  }
  // A settled tree (complete, or the planner chose the direct path) has nothing left to drive or
  // inspect, whatever this session's lane-tool readiness says; otherwise a finished turn kept an
  // "in progress · /task-tree --json" footer.
  if (workflowTaskTreeSettled(taskTree)) {
    return false;
  }
  if (taskTree.nextActions !== undefined && taskTree.nextActions.length > 0) {
    return true;
  }
  if (taskTree.continuation !== undefined) {
    return true;
  }
  if (taskTree.executionCapabilities !== undefined && (
    taskTree.executionCapabilities.taskTreeCoreReady === false ||
    taskTree.executionCapabilities.threeLaneToolsReady === false
  )) {
    return true;
  }
  if (taskTree.preflightAudit !== undefined && taskTree.preflightAudit.clean === false) {
    return true;
  }
  return false;
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}
