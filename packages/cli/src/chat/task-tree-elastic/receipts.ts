import type { JsonObject, JsonValue } from "@omega/core";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "../task-tree-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "../task-tree-dispatch-tool.js";
import type { ChatTaskPlanNode } from "../task-tree-tool.js";
import type {
  TaskTreeSocietyEvidence,
} from "../task-tree-society-tool.js";
import {
  taskTreeNodeArtifactFailureAction,
  taskTreeNodeArtifactCompleted,
  type TaskTreeNodeArtifactResult,
} from "../task-tree-node-artifacts.js";
import {
  OMEGA_CHAT_TASK_ELASTIC_PROTOCOL,
  type TaskTreeElasticRequest,
  type TaskTreeElasticRunResult,
} from "./types.js";
import {
  taskTreePlanningContextReceipt,
  taskTreeWorkstreamContractAction,
} from "../task-tree-planning-context-receipt.js";
import { societyNodeResultCompleted } from "../task-tree-society/completion.js";

export function taskTreeElasticRuntimeUnavailableReceipt(): JsonObject {
  return {
    ok: false,
    protocol: OMEGA_CHAT_TASK_ELASTIC_PROTOCOL,
    reason: "background_runtime_not_ready",
    nextActions: ["Retry after the chat background runtime is initialized."],
  };
}

export function taskTreeElasticNodeNotFoundReceipt(request: TaskTreeElasticRequest): JsonObject {
  const planningContext = taskTreePlanningContextReceipt(request.dispatch.planningContext);
  const workstreamAction = taskTreeWorkstreamContractAction(request.dispatch.planningContext);
  return {
    ok: false,
    protocol: OMEGA_CHAT_TASK_ELASTIC_PROTOCOL,
    dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "elastic",
    task: request.dispatch.task,
    ...(request.nodeId !== undefined ? { requestedNodeId: request.nodeId } : {}),
    ...(planningContext !== undefined ? { planningContext } : {}),
    reason: "node_not_found",
    nextActions: [
      ...(workstreamAction !== undefined ? [workstreamAction] : []),
      "Call run_task_tree_elastic with a nodeId from the dispatch_task_tree receipt.",
    ],
  };
}

export function taskTreeElasticResult(input: {
  readonly request: TaskTreeElasticRequest;
  readonly node?: ChatTaskPlanNode;
  readonly elasticTask?: string;
  readonly elasticResult?: TaskTreeElasticRunResult;
  readonly nodeArtifact?: TaskTreeNodeArtifactResult;
  readonly dependencyEvidence: readonly TaskTreeSocietyEvidence[];
  readonly deferred: readonly JsonObject[];
  readonly deferredReason?: "tool_budget_exhausted";
}): JsonObject {
  const node = input.node;
  const planningContext = taskTreePlanningContextReceipt(input.request.dispatch.planningContext);
  const workstreamAction = taskTreeWorkstreamContractAction(input.request.dispatch.planningContext);
  const artifactAction = taskTreeNodeArtifactFailureAction(input.nodeArtifact);
  const completed = societyNodeResultCompleted(input.elasticResult as unknown as JsonValue);
  return {
    ok: node !== undefined && completed && taskTreeNodeArtifactCompleted(input.nodeArtifact),
    protocol: OMEGA_CHAT_TASK_ELASTIC_PROTOCOL,
    dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "elastic",
    task: input.request.dispatch.task,
    executes: input.elasticResult !== undefined,
    ...(input.deferredReason !== undefined ? { reason: input.deferredReason } : {}),
    ...(input.elasticResult !== undefined && !completed ? { reason: "node_result_not_deliverable" } : {}),
    verified: false,
    waitMs: input.request.waitMs,
    ...(planningContext !== undefined ? { planningContext } : {}),
    ...(input.request.maxMembers !== undefined ? { maxMembers: input.request.maxMembers } : {}),
    ...(input.request.maxConcurrent !== undefined ? { maxConcurrent: input.request.maxConcurrent } : {}),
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
    ...(input.elasticTask !== undefined ? { elasticTask: input.elasticTask } : {}),
    ...(input.elasticResult !== undefined ? {
      elasticResult: {
        text: input.elasticResult.text,
        deliverable: completed,
        ...(input.elasticResult.planSubstituted === true ? { planSubstituted: true } : {}),
        ...(input.elasticResult.brainContribution !== undefined
          ? { brainContribution: { ...input.elasticResult.brainContribution } as JsonObject } : {}),
        ...(input.elasticResult.usage !== undefined ? { usage: input.elasticResult.usage } : {}),
      } as JsonObject,
    } : {}),
    ...(input.nodeArtifact !== undefined ? { nodeArtifact: input.nodeArtifact as unknown as JsonObject } : {}),
    deferred: [...input.deferred],
    deferredCount: input.deferred.length,
    nextActions: [
      ...(input.deferredReason !== undefined ? [
        `No elastic execution started. In a new user turn call advance_task_tree with the original dispatch receipt, route "elastic", and nodeId ${JSON.stringify(node?.id)}; preserve the original retryTaskId when retrying a failed attempt. Do not retry within the exhausted turn.`,
      ] : []),
      ...(artifactAction !== undefined ? [artifactAction] : []),
      ...(workstreamAction !== undefined ? [workstreamAction] : []),
      ...(input.deferredReason === undefined ? [
        "Use the elasticResult as a fork-join society artifact, not as proof of merge.",
        "Run continue_task_tree for newly unblocked background lanes.",
        "Use run_task_tree_society when recursive delegated society is a better fit than elastic fork-join.",
      ] : []),
    ] as JsonValue,
  };
}
