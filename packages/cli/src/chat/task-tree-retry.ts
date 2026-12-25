import type { JsonObject } from "@omega/core";
import type { ChatBackgroundTask } from "./background-tasks.js";
import type { ChatTaskPlanNode } from "./task-tree-tool.js";
import type { ChatBackgroundTaskOriginPlanNode } from "./background-task-origin.js";
import type { TaskTreeAdvanceRequest, TaskTreeAdvanceRoute } from "./task-tree-advance/types.js";
import { dependencyBlocker, taskTreeEvidenceForRoot } from "./task-tree-society/evidence.js";
import { backgroundLaneForNode, nodeBackgroundTask } from "./task-tree-dispatch/receipts.js";
import { taskTreeBackgroundRetryEligible } from "./task-tree-background-retry.js";
import { taskTreeLaneAgentId } from "./background-worktree-base.js";

// Shared by every advance entry point, including drive/run and distinct tool instances. The
// original runtime records remain failed and block normal advancement throughout this attempt.
const retrying = new WeakSet<ChatBackgroundTask>();

function sameNode(left: ChatTaskPlanNode, right: ChatBackgroundTaskOriginPlanNode): boolean {
  return left.id === right.id && left.title === right.title &&
    left.role === right.role && left.lane === right.lane &&
    JSON.stringify(left.dependsOn) === JSON.stringify(right.dependsOn) &&
    JSON.stringify(left.successCriteria) === JSON.stringify(right.successCriteria) &&
    JSON.stringify(left.expectedEvidence) === JSON.stringify(right.expectedEvidence);
}

export function prepareTaskTreeRetry(request: TaskTreeAdvanceRequest, tasks: readonly ChatBackgroundTask[]):
  | { readonly ok: false; readonly result: JsonObject }
  | { readonly ok: true; readonly request: TaskTreeAdvanceRequest; readonly tasks: readonly ChatBackgroundTask[]; readonly retry: JsonObject; readonly release: () => void } {
  const fail = (reason: string) => ({ ok: false as const, result: {
    ok: false, executes: false, verified: false, reason, retryTaskId: request.retryTaskId ?? "",
    nextActions: ["Inspect the failed execution and its original task-tree receipt. Retry only that failed node after its dependencies complete; preserve prior receipts."],
  } });
  const failed = tasks.find((task) => task.id === request.retryTaskId);
  if (failed === undefined) return fail("retry_task_not_found");
  // A cancelled lane blocks its dependents exactly like a failed one, so it is retryable too.
  if (failed.status !== "failed" && failed.status !== "cancelled") return fail("retry_task_not_failed");
  if (failed.origin?.source !== "dispatch_task_tree") return fail("retry_requires_task_tree_artifact");
  const dispatch = request.continuation.dispatch;
  if (failed.origin.rootTask !== dispatch.task) return fail("retry_root_mismatch");
  const node = dispatch.nodes.find((entry) => entry.id === failed.origin!.node.id);
  const nodeLane = node !== undefined ? backgroundLaneForNode(node) : undefined;
  // A review node planned on the coder lane ran as the read-only researcher (F-TREE-08).
  const background = nodeLane !== undefined && taskTreeLaneAgentId({ agentId: nodeLane, origin: failed.origin }) === failed.target;
  if (!background && failed.artifact === undefined) return fail("retry_requires_task_tree_artifact");
  if (background && !taskTreeBackgroundRetryEligible(failed)) return fail("retry_requires_settled_background_execution");
  if (node === undefined || !sameNode(node, failed.origin.node)
    || (background ? nodeBackgroundTask(dispatch.task, node) : node.objective) !== failed.task
    || (request.nodeId !== undefined && request.nodeId !== node.id)) return fail("retry_node_mismatch");
  const route: TaskTreeAdvanceRoute | undefined = background ? "background"
    : failed.target === "direct" && node.lane === "direct" ? "direct"
    : (failed.target === "elastic" || failed.target === "society") && node.lane === "society" ? failed.target : undefined;
  if (route === undefined) return fail("retry_lane_not_supported");
  const attempts = tasks.filter((task) => task.origin?.source === "dispatch_task_tree" && task.origin.rootTask === dispatch.task && task.origin.node.id === node.id);
  if (attempts.some((task) => task.status === "done")) return fail("retry_node_already_done");
  if (attempts.some((task) => task.status === "running" || retrying.has(task))) return fail("retry_node_already_running");
  const blocker = dependencyBlocker(node, taskTreeEvidenceForRoot(tasks, dispatch.task));
  if (blocker !== undefined) return fail(blocker);
  // Explicitly retry the latest failed record. Do not run an old node definition over newer lineage.
  if (attempts.at(-1) !== failed) return fail("retry_attempt_superseded");
  for (const attempt of attempts) retrying.add(attempt);
  const { retryTaskId: _retry, ...base } = request;
  return {
    ok: true,
    request: { ...base, nodeId: node.id, route, continuation: { ...request.continuation,
      dispatch: { ...dispatch, nodes: [node], planningContext: { ...dispatch.planningContext,
        environmentSnapshot: [dispatch.planningContext?.environmentSnapshot ?? "",
          `Explicit retry of failed execution ${failed.id}. Prior failure: ${textStart(failed.error ?? "node_execution_failed", 500)}.`,
          "The prior attempt remains failed; produce a new result. Its partial output is not completed dependency evidence.",
        ].join("\n") } } } },
    tasks: tasks.filter((task) => !attempts.includes(task)),
    retry: { previousTaskId: failed.id, ...(failed.artifact !== undefined ? { previousArtifactId: failed.artifact.id } : {}), nodeId: node.id, route },
    release: () => { for (const attempt of attempts) retrying.delete(attempt); },
  };
}
import { textStart } from "../society/text-start.js";
