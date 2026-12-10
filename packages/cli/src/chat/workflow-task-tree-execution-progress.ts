import type { ChatWorkflowTaskTreeExecution } from "./workflow-turn-receipt.js";

export interface ChatWorkflowTaskTreeExecutionProgress {
  readonly value: string;
  readonly complete: boolean;
}

export function formatWorkflowTaskTreeExecutionProgress(
  taskTree: ChatWorkflowTaskTreeExecution,
  options: { readonly separator?: string } = {},
): ChatWorkflowTaskTreeExecutionProgress | undefined {
  const separator = options.separator ?? " · ";
  const direct = taskTree.directStepCount ?? 0;
  const society = taskTree.societyStepCount ?? 0;
  const elastic = taskTree.elasticStepCount ?? 0;
  const mergePending = Math.max(
    taskTree.mergePendingNodeIds?.length ?? 0,
    taskTree.mergePendingTaskIds?.length ?? 0,
  );
  if (direct + society + elastic + mergePending === 0) {
    return undefined;
  }
  const parts: string[] = [];
  if ((taskTree.dispatchStartedCount ?? 0) > 0) {
    parts.push(`background ${taskTree.dispatchStartedCount}`);
  }
  if (direct > 0) {
    parts.push(`direct ${direct}`);
  }
  if (society > 0) {
    parts.push(`society ${society}`);
  }
  if (elastic > 0) {
    parts.push(`elastic ${elastic}`);
  }
  if ((taskTree.driveStepCount ?? 0) > 0) {
    parts.push(`drive ${taskTree.driveStepCount}`);
  }
  if (mergePending > 0) {
    parts.push(`merge pending ${mergePending}`);
  }
  const complete = workflowTaskTreeExecutionProgressComplete(taskTree);
  parts.push(`complete ${complete ? "yes" : "no"}`);
  return {
    value: parts.join(separator),
    complete,
  };
}

export function workflowTaskTreeExecutionProgressComplete(taskTree: ChatWorkflowTaskTreeExecution): boolean {
  if ((taskTree.mergePendingNodeIds?.length ?? 0) > 0 || (taskTree.mergePendingTaskIds?.length ?? 0) > 0) {
    return false;
  }
  return taskTree.driveComplete === true ||
    taskTree.phase === "complete" ||
    taskTree.stopReason === "complete" ||
    taskTree.stopReason === "drive_complete";
}
