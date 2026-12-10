import type { JsonObject, JsonValue } from "@omega/core";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL, type ChatTaskPlanNode } from "../task-tree-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "../task-tree-dispatch-tool.js";
import {
  OMEGA_CHAT_TASK_SOCIETY_PROTOCOL,
  type TaskTreeSocietyDeferredReason,
  type TaskTreeSocietyEvidence,
  type TaskTreeSocietyRequest,
} from "./types.js";
import {
  taskTreeNodeArtifactFailureAction,
  taskTreeNodeArtifactCompleted,
  type TaskTreeNodeArtifactResult,
} from "../task-tree-node-artifacts.js";
import {
  taskTreePlanningContextReceipt,
  taskTreeWorkstreamContractAction,
} from "../task-tree-planning-context-receipt.js";
import { societyNodeResultCompleted } from "./completion.js";

export function taskTreeSocietyRuntimeUnavailableReceipt(): JsonObject {
  return {
    ok: false,
    protocol: OMEGA_CHAT_TASK_SOCIETY_PROTOCOL,
    reason: "background_runtime_not_ready",
    nextActions: ["Retry after the chat background runtime is initialized."],
  };
}

export function taskTreeSocietyDeferredNode(
  node: ChatTaskPlanNode,
  reason: TaskTreeSocietyDeferredReason,
): JsonObject {
  return {
    id: node.id,
    title: node.title,
    objective: node.objective,
    role: node.role,
    lane: node.lane,
    dependsOn: [...node.dependsOn],
    reason,
  };
}

export function taskTreeSocietyNodeNotFoundReceipt(request: TaskTreeSocietyRequest): JsonObject {
  const planningContext = taskTreePlanningContextReceipt(request.dispatch.planningContext);
  const workstreamAction = taskTreeWorkstreamContractAction(request.dispatch.planningContext);
  return {
    ok: false,
    protocol: OMEGA_CHAT_TASK_SOCIETY_PROTOCOL,
    dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "society",
    task: request.dispatch.task,
    ...(request.nodeId !== undefined ? { requestedNodeId: request.nodeId } : {}),
    ...(planningContext !== undefined ? { planningContext } : {}),
    reason: "node_not_found",
    nextActions: [
      ...(workstreamAction !== undefined ? [workstreamAction] : []),
      "Call run_task_tree_society with a nodeId from the dispatch_task_tree receipt.",
    ],
  };
}

export function taskTreeSocietyResult(input: {
  readonly request: TaskTreeSocietyRequest;
  readonly node?: ChatTaskPlanNode;
  readonly delegateTask?: string;
  readonly delegateResult?: JsonValue;
  readonly nodeArtifact?: TaskTreeNodeArtifactResult;
  readonly dependencyEvidence: readonly TaskTreeSocietyEvidence[];
  readonly deferred: readonly JsonObject[];
}): JsonObject {
  const node = input.node;
  const planningContext = taskTreePlanningContextReceipt(input.request.dispatch.planningContext);
  const workstreamAction = taskTreeWorkstreamContractAction(input.request.dispatch.planningContext);
  const artifactAction = taskTreeNodeArtifactFailureAction(input.nodeArtifact);
  const completed = societyNodeResultCompleted(input.delegateResult);
  return {
    ok: node !== undefined && completed && taskTreeNodeArtifactCompleted(input.nodeArtifact),
    protocol: OMEGA_CHAT_TASK_SOCIETY_PROTOCOL,
    dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "society",
    task: input.request.dispatch.task,
    executes: input.delegateResult !== undefined,
    ...(input.delegateResult !== undefined && !completed ? { reason: "node_result_not_deliverable" } : {}),
    verified: false,
    waitMs: input.request.waitMs,
    ...(input.request.parallelTeams !== undefined ? { parallelTeams: [...input.request.parallelTeams] } : {}),
    ...(planningContext !== undefined ? { planningContext } : {}),
    ...(node !== undefined ? {
      node: {
        id: node.id,
        title: node.title,
        role: node.role,
        lane: node.lane,
        dependsOn: [...node.dependsOn],
      } as JsonObject,
    } : {}),
    dependencyEvidence: input.dependencyEvidence as unknown as JsonValue,
    ...(input.delegateTask !== undefined ? { delegateTask: input.delegateTask } : {}),
    ...(input.delegateResult !== undefined ? { delegateResult: input.delegateResult } : {}),
    ...(input.nodeArtifact !== undefined ? { nodeArtifact: input.nodeArtifact as unknown as JsonObject } : {}),
    deferred: [...input.deferred],
    deferredCount: input.deferred.length,
    nextActions: [
      ...(artifactAction !== undefined ? [artifactAction] : []),
      ...(workstreamAction !== undefined ? [workstreamAction] : []),
      "Use the delegateResult as a society artifact, not as proof of merge.",
      "Run continue_task_tree for newly unblocked background lanes.",
      "Run run_task_tree_society again for remaining ready society nodes.",
    ] as JsonValue,
  };
}
