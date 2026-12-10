import type { ChatWorkflowTaskTreeExecution } from "./workflow-turn-receipt.js";

/**
 * One reading of a turn's final task-tree state, shared by the settled footer chip and the operator
 * actions so they cannot drift. The footer used to say "in progress" for any tree with next actions,
 * which every stop reason has — including a planner that chose the direct path and a drive that
 * stopped blocked — so a finished turn kept a stale "in progress · /task-tree --json" line.
 */

/** Every planned node has done evidence and nothing awaits a merge. */
export function workflowTaskTreeComplete(taskTree: ChatWorkflowTaskTreeExecution): boolean {
  if ((taskTree.mergePendingNodeIds?.length ?? 0) > 0 || (taskTree.mergePendingTaskIds?.length ?? 0) > 0) {
    return false;
  }
  return taskTree.driveComplete === true ||
    taskTree.phase === "complete" ||
    taskTree.stopReason === "complete" ||
    taskTree.stopReason === "drive_complete";
}

/** The planner chose the direct path: no tree was dispatched, so nothing can still be pending. */
export function workflowTaskTreeSinglePath(taskTree: ChatWorkflowTaskTreeExecution): boolean {
  return taskTree.toolCalled && (taskTree.stopReason === "single_path" || taskTree.phase === "single");
}

/** No task-tree work from this turn can still be running or waiting on the operator. */
export function workflowTaskTreeSettled(taskTree: ChatWorkflowTaskTreeExecution): boolean {
  return workflowTaskTreeComplete(taskTree) || workflowTaskTreeSinglePath(taskTree);
}

export type WorkflowTaskTreeProgressLabel = "in progress" | "paused" | "blocked" | "stalled";

/**
 * Plain word for an unsettled tree, from how its last run stopped. Only running or waiting lanes
 * are "in progress"; a blocked drive, an idle drive and a step-limited drive each say so.
 */
export function workflowTaskTreeProgressLabel(taskTree: ChatWorkflowTaskTreeExecution): WorkflowTaskTreeProgressLabel {
  switch (taskTree.stopReason) {
    case "blocked":
    case "drive_blocked":
      return "blocked";
    case "idle":
    case "drive_idle":
      return "stalled";
    case "step_limit":
    case "drive_step_limit":
      return "paused";
    default:
      return "in progress";
  }
}
