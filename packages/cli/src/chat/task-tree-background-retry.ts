import type { ChatBackgroundTask } from "./background-tasks.js";
import { parseBackgroundExecutionReceipt } from "./background-execution-receipt.js";
import { taskTreeLaneAgentId } from "./background-worktree-base.js";

/**
 * A native failed ordinary lane can have no artifact; its settled execution receipt is required. A
 * researcher/coder lane the operator cancelled (`/cancel-task`, `k` in /processes) is just as
 * retryable once its receipt is settled: by the aborted run's rejection handler, or at cancel time for
 * a stale lane that has no run. Otherwise its dependents stayed dependency_failed with no way forward.
 * Cancelled direct/elastic/society lanes are not retryable: cancel deletes their artifact, so retry
 * refuses them with retry_requires_task_tree_artifact.
 */
export function taskTreeBackgroundRetryEligible(task: ChatBackgroundTask): boolean {
  const lane = task.origin?.node.lane;
  return (task.status === "failed" || task.status === "cancelled") && task.origin?.source === "dispatch_task_tree"
    // A review node planned on the coder lane ran as the read-only researcher (F-TREE-08).
    && (lane === "researcher" || lane === "coder") && task.target === taskTreeLaneAgentId({ agentId: lane, origin: task.origin! })
    && typeof task.completedAt === "string" && task.completedAt.length > 0
    && typeof task.error === "string" && task.error.length > 0
    && parseBackgroundExecutionReceipt(task.executionReceipt)?.settled === true;
}
