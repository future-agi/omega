import type {
  ChatWorkflowTaskTreeContinuation,
  ChatWorkflowTurnReceipt,
} from "./workflow-turn-receipt.js";
import { DEFAULT_TASK_TREE_CONTINUATION_ROUTE } from "./task-tree-continuation-hint.js";

export function workflowTaskTreeContinuationActions(input: {
  readonly continuation: ChatWorkflowTaskTreeContinuation;
  readonly hasDriveTaskTree: boolean;
  readonly hasScheduleTask: boolean;
}): readonly string[] {
  const actions: string[] = [];
  const route = input.continuation.driveRoute ?? DEFAULT_TASK_TREE_CONTINUATION_ROUTE;
  const waitMs = input.continuation.driveWaitMs ?? 1500;
  const maxSteps = input.continuation.driveMaxSteps ?? 3;
  if (input.hasDriveTaskTree) {
    actions.push(
      `Continue the existing task tree with drive_task_tree latest:true waitMs:${waitMs} maxSteps:${maxSteps} route:${route} instead of re-planning.`,
    );
  }
  if (input.hasScheduleTask) {
    actions.push(
      `For approved autonomous continuation, call schedule_task with when="${input.continuation.scheduleWhen}" and the stored continuation prompt; approval is required.`,
    );
  }
  if (actions.length > 0) {
    return actions;
  }
  return ["A task-tree continuation is pending, but drive_task_tree/schedule_task are not visible; inspect task_tree_receipts before re-planning."];
}

export function workflowTaskTreeToolNextActions(input: {
  readonly receipt: ChatWorkflowTurnReceipt;
}): readonly string[] {
  const taskTree = input.receipt.execution.taskTree;
  if (!taskTree.toolCalled || taskTree.nextActions === undefined || taskTree.nextActions.length === 0) {
    return [];
  }
  return [...new Set(taskTree.nextActions)];
}
