import type { JsonObject, JsonValue } from "@omega/core";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL, type ChatTaskPlanNode } from "../task-tree-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "../task-tree-dispatch-tool.js";
import type {
  TaskTreeSocietyEvidence,
} from "../task-tree-society-tool.js";
import {
  taskTreeNodeArtifactFailureAction,
  taskTreeNodeArtifactCompleted,
  type TaskTreeNodeArtifactResult,
} from "../task-tree-node-artifacts.js";
import {
  OMEGA_CHAT_TASK_DIRECT_PROTOCOL,
  type TaskTreeDirectRequest,
  type TaskTreeDirectRunResult,
} from "./types.js";
import {
  taskTreePlanningContextReceipt,
  taskTreeWorkstreamContractAction,
} from "../task-tree-planning-context-receipt.js";

export function taskTreeDirectRuntimeUnavailableReceipt(): JsonObject {
  return {
    ok: false,
    protocol: OMEGA_CHAT_TASK_DIRECT_PROTOCOL,
    reason: "background_runtime_not_ready",
    nextActions: ["Retry after the chat background runtime is initialized."],
  };
}

export function taskTreeDirectRunnerUnavailableReceipt(request: TaskTreeDirectRequest): JsonObject {
  const planningContext = taskTreePlanningContextReceipt(request.dispatch.planningContext);
  const workstreamAction = taskTreeWorkstreamContractAction(request.dispatch.planningContext);
  return {
    ok: false,
    protocol: OMEGA_CHAT_TASK_DIRECT_PROTOCOL,
    dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "direct",
    task: request.dispatch.task,
    executes: false,
    waitMs: request.waitMs,
    ...(request.nodeId !== undefined ? { requestedNodeId: request.nodeId } : {}),
    ...(planningContext !== undefined ? { planningContext } : {}),
    reason: "direct_runner_not_available",
    nextActions: [
      ...(workstreamAction !== undefined ? [workstreamAction] : []),
      "Attach run_task_tree_direct support before advancing ready direct coordinator nodes.",
      "Do not route direct coordinator nodes through run_task_tree_elastic or run_task_tree_society.",
    ],
  };
}

export function taskTreeDirectNodeNotFoundReceipt(request: TaskTreeDirectRequest): JsonObject {
  const planningContext = taskTreePlanningContextReceipt(request.dispatch.planningContext);
  const workstreamAction = taskTreeWorkstreamContractAction(request.dispatch.planningContext);
  return {
    ok: false,
    protocol: OMEGA_CHAT_TASK_DIRECT_PROTOCOL,
    dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "direct",
    task: request.dispatch.task,
    ...(request.nodeId !== undefined ? { requestedNodeId: request.nodeId } : {}),
    ...(planningContext !== undefined ? { planningContext } : {}),
    reason: "node_not_found",
    nextActions: [
      ...(workstreamAction !== undefined ? [workstreamAction] : []),
      "Call run_task_tree_direct with a nodeId from the dispatch_task_tree receipt.",
    ],
  };
}

export function taskTreeDirectDeferredNode(
  node: ChatTaskPlanNode,
  reason: string,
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

export function taskTreeDirectResult(input: {
  readonly request: TaskTreeDirectRequest;
  readonly node?: ChatTaskPlanNode;
  readonly directTask?: string;
  readonly directResult?: TaskTreeDirectRunResult;
  readonly nodeArtifact?: TaskTreeNodeArtifactResult;
  readonly dependencyEvidence: readonly TaskTreeSocietyEvidence[];
  readonly deferred: readonly JsonObject[];
}): JsonObject {
  const node = input.node;
  const planningContext = taskTreePlanningContextReceipt(input.request.dispatch.planningContext);
  const workstreamAction = taskTreeWorkstreamContractAction(input.request.dispatch.planningContext);
  const artifactAction = taskTreeNodeArtifactFailureAction(input.nodeArtifact);
  return {
    ok: node !== undefined && input.directResult?.completion === "complete" && taskTreeNodeArtifactCompleted(input.nodeArtifact),
    protocol: OMEGA_CHAT_TASK_DIRECT_PROTOCOL,
    dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "direct",
    task: input.request.dispatch.task,
    executes: input.directResult !== undefined,
    verified: false,
    ...(input.directResult !== undefined && input.directResult.completion !== "complete" ? { reason: input.directResult.reason ?? "invalid_decision" } : {}),
    waitMs: input.request.waitMs,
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
    ...(input.directTask !== undefined ? { directTask: input.directTask } : {}),
    ...(input.directResult !== undefined ? {
      directResult: input.directResult as unknown as JsonObject,
    } : {}),
    ...(input.nodeArtifact !== undefined ? { nodeArtifact: input.nodeArtifact as unknown as JsonObject } : {}),
    deferred: [...input.deferred],
    deferredCount: input.deferred.length,
    nextActions: [
      ...(artifactAction !== undefined ? [artifactAction] : []),
      ...(workstreamAction !== undefined ? [workstreamAction] : []),
      ...(input.directResult !== undefined && input.directResult.completion !== "complete"
        ? ["The direct node did not complete. Inspect its blocked decision or rejected response diagnostics and resolve the missing evidence before retrying; do not unblock dependent nodes."]
        : ["Run continue_task_tree for newly unblocked background lanes."]),
      "Use the directResult as a coordinator artifact, not as proof of merge.",
      "Run advance_task_tree again for remaining ready direct or society nodes.",
    ] as JsonValue,
  };
}
