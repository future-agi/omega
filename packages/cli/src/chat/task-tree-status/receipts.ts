import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "../task-tree-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "../task-tree-dispatch-tool.js";
import {
  workflowTaskTreeExecutionCapabilitiesForTools,
  workflowTaskTreeExecutionCapabilitiesJson,
} from "../workflow-task-tree-execution-capabilities.js";
import { workflowTaskTreePartialLaneMixAction } from "../workflow-lane-mix.js";
import { workflowTaskTreePartialOrganCoverageAction } from "../workflow-organ-coverage.js";
import { workflowOrganismPreflightAuditAction } from "../workflow-organism-preflight-audit.js";
import { formatOrganismEntryWorkstreamContractSummary } from "../task-tree-planning-intent.js";
import {
  summarizeTaskTreeArtifactPending,
  taskTreeArtifactPendingAction,
} from "../task-tree-node-artifacts/index.js";
import type {
  TaskTreeStatus,
  TaskTreeStatusRequest,
} from "./types.js";
import { OMEGA_CHAT_TASK_TREE_STATUS_PROTOCOL } from "./types.js";

export function taskTreeStatusRuntimeUnavailableReceipt(): JsonObject {
  return {
    ok: false,
    protocol: OMEGA_CHAT_TASK_TREE_STATUS_PROTOCOL,
    reason: "background_runtime_not_ready",
    nextActions: ["Retry after the chat background runtime is initialized."],
  };
}

export function taskTreeStatusResult(input: {
  readonly request: TaskTreeStatusRequest;
  readonly status: TaskTreeStatus;
  readonly tools?: readonly ToolDefinition[];
}): JsonObject {
  const capabilities = input.tools !== undefined ? taskTreeStatusExecutionCapabilities(input.tools) : undefined;
  return {
    ok: true,
    protocol: OMEGA_CHAT_TASK_TREE_STATUS_PROTOCOL,
    dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "status",
    task: input.request.dispatch.task,
    complete: input.status.complete,
    verified: false,
    waitMs: input.request.waitMs,
    ...(input.request.selector !== undefined ? { selector: input.request.selector as unknown as JsonObject } : {}),
    counts: input.status.counts as unknown as JsonObject,
    pendingMerge: input.status.mergePendingNodes.length,
    ...(artifactPendingJson(input.status) ?? {}),
    ...(input.status.laneMix !== undefined ? { laneMix: input.status.laneMix as unknown as JsonObject } : {}),
    ...(input.status.organCoverage !== undefined ? { organCoverage: input.status.organCoverage as unknown as JsonObject } : {}),
    ...(input.status.preflightAudit !== undefined ? { preflightAudit: input.status.preflightAudit as unknown as JsonObject } : {}),
    ...(input.status.workstreamContract !== undefined
      ? { workstreamContract: input.status.workstreamContract as unknown as JsonObject }
      : {}),
    ...(capabilities !== undefined ? { executionCapabilities: capabilities.json } : {}),
    nodes: input.status.nodes as unknown as JsonValue,
    readyBackgroundNodes: nodeRefs(input.status.readyBackgroundNodes),
    readyDirectNodes: nodeRefs(input.status.readyDirectNodes),
    readySocietyNodes: nodeRefs(input.status.readySocietyNodes),
    readySocietyParallelTeamRoutes: input.status.readySocietyParallelTeamRoutes as unknown as JsonValue,
    runningNodes: nodeRefs(input.status.runningNodes),
    blockedNodes: nodeRefs(input.status.blockedNodes),
    waitingNodes: nodeRefs(input.status.waitingNodes),
    mergePendingNodes: nodeRefs(input.status.mergePendingNodes),
    nextActions: nextActions(input.status, capabilities) as JsonValue,
  };
}

export interface TaskTreeStatusExecutionCapabilities {
  readonly backgroundAdvanceAvailable: boolean;
  readonly directAdvanceAvailable: boolean;
  readonly elasticAdvanceAvailable: boolean;
  readonly societyAdvanceAvailable: boolean;
  readonly json: JsonObject;
}

export function taskTreeStatusExecutionCapabilities(tools: readonly ToolDefinition[]): TaskTreeStatusExecutionCapabilities {
  const inventory = workflowTaskTreeExecutionCapabilitiesForTools(tools);
  return {
    backgroundAdvanceAvailable: inventory.backgroundAdvanceAvailable,
    directAdvanceAvailable: inventory.directAdvanceAvailable,
    elasticAdvanceAvailable: inventory.elasticAdvanceAvailable,
    societyAdvanceAvailable: inventory.societyAdvanceAvailable,
    json: workflowTaskTreeExecutionCapabilitiesJson(inventory.capabilities),
  };
}

function nodeRefs(nodes: TaskTreeStatus["nodes"]): JsonValue {
  return nodes.map((node) => ({
    id: node.id,
    title: node.title,
    lane: node.lane,
    executionLane: node.executionLane,
    state: node.state,
    ...(node.reason !== undefined ? { reason: node.reason } : {}),
    ...(node.taskId !== undefined ? { taskId: node.taskId } : {}),
    ...(node.inspectCommand !== undefined ? { inspectCommand: node.inspectCommand } : {}),
    ...(node.mergeCommand !== undefined ? { mergeCommand: node.mergeCommand } : {}),
    ...(node.mergeRequired !== undefined ? { mergeRequired: node.mergeRequired } : {}),
    ...(node.mergeReviewed !== undefined ? { mergeReviewed: node.mergeReviewed } : {}),
    ...(node.mergeReceiptId !== undefined ? { mergeReceiptId: node.mergeReceiptId } : {}),
    ...(node.mergeReceiptStatus !== undefined ? { mergeReceiptStatus: node.mergeReceiptStatus } : {}),
    ...(node.artifactOnly === true ? { artifactOnly: true } : {}),
    ...(node.worktreeUnavailableReason !== undefined
      ? { worktreeUnavailableReason: node.worktreeUnavailableReason }
      : {}),
  })) as unknown as JsonValue;
}

function artifactPendingJson(status: TaskTreeStatus): JsonObject | undefined {
  const summary = summarizeTaskTreeArtifactPending(status.nodes);
  if (summary.environmentallyBlocked === 0) {
    return undefined;
  }
  return {
    artifactOnlyPending: summary.environmentallyBlocked,
    ...(summary.worktreeUnavailableReason !== undefined
      ? { worktreeUnavailableReason: summary.worktreeUnavailableReason }
      : {}),
  };
}

function nextActions(status: TaskTreeStatus, capabilities: TaskTreeStatusExecutionCapabilities | undefined): readonly string[] {
  const laneAction = workflowTaskTreePartialLaneMixAction(status.laneMix);
  const organAction = workflowTaskTreePartialOrganCoverageAction(status.organCoverage);
  const preflightAction = workflowOrganismPreflightAuditAction(status.preflightAudit);
  const workstreamAction = status.workstreamContract !== undefined
    ? formatOrganismEntryWorkstreamContractSummary(status.workstreamContract)
    : undefined;
  const baseActions = progressNextActions(status, capabilities);
  const retries = status.nodes.filter((node) => (node.state === "failed" || node.state === "cancelled") && node.taskId !== undefined
    && (node.backgroundRetryEligible === true || (node.artifactId !== undefined
      && (node.executionLane === "direct" || node.executionLane === "society"))));
  return [
    ...(preflightAction !== undefined ? [preflightAction] : []),
    ...(workstreamAction !== undefined ? [workstreamAction] : []),
    ...(laneAction !== undefined ? [laneAction] : []),
    ...(organAction !== undefined ? [organAction] : []),
    ...retries.map((node) => `Inspect ${node.inspectCommand}; if retry is warranted, call advance_task_tree with this original dispatch receipt and retryTaskId ${JSON.stringify(node.taskId)}. This runs only the failed or cancelled node and preserves its old receipt.`),
    ...baseActions,
  ];
}

function progressNextActions(status: TaskTreeStatus, capabilities: TaskTreeStatusExecutionCapabilities | undefined): readonly string[] {
  if (status.complete) {
    return [
      "All task-tree nodes have done evidence; inspect artifacts before composing the final answer.",
      "Do not claim coder work is merged unless merge receipts prove it.",
    ];
  }
  if (status.mergePendingNodes.length > 0) {
    const artifactPendingAction = taskTreeArtifactPendingAction(summarizeTaskTreeArtifactPending(status.nodes));
    return [
      ...(artifactPendingAction !== undefined ? [artifactPendingAction] : []),
      "Call request_background_merge with a mergePendingNodes[].taskId before final completion, or use that node's mergeCommand from the operator lane.",
      "Society/direct nodes may use those artifacts as untrusted evidence, but do not claim merged code until a merge receipt exists.",
    ];
  }
  if (status.blockedNodes.length > 0) {
    return [
      "Inspect failed, stale, cancelled, or dependency-blocked nodes before retrying dependent work.",
      "Resume or re-plan only the blocked node path; do not duplicate completed nodes.",
    ];
  }
  if (status.readyBackgroundNodes.length > 0) {
    if (capabilities !== undefined && !capabilities.backgroundAdvanceAvailable) {
      return [
        "Ready background nodes exist, but background advancement tools are not visible; attach advance_task_tree with background support before claiming progress.",
        "Do not skip dependency lanes or re-plan around completed evidence.",
      ];
    }
    return [
      "Call advance_task_tree with route background to start ready researcher/coder nodes.",
      "Inspect newly started lanes before using their results.",
    ];
  }
  if (status.readyDirectNodes.length > 0) {
    if (capabilities !== undefined && !capabilities.directAdvanceAvailable) {
      return [
        "Ready direct coordinator nodes exist, but direct execution is not visible; attach run_task_tree_direct and advance_task_tree before routing them.",
        "Do not route direct coordinator nodes through elastic or delegated society.",
      ];
    }
    return [
      "Call advance_task_tree with route direct for a ready direct coordinator node.",
      "Record the direct result as a coordinator artifact, not as proof of merge.",
    ];
  }
  if (status.readySocietyNodes.length > 0) {
    if (status.readySocietyParallelTeamRoutes.length > 0) {
      const route = status.readySocietyParallelTeamRoutes[0];
      if (capabilities !== undefined && !capabilities.societyAdvanceAvailable) {
        return [
          "Ready contracted workstream society nodes need delegated fixed-society execution to seed parallelTeams; attach run_task_tree_society/delegate_to_society with advance_task_tree, or explicitly choose elastic only if the fixed-team split is out of scope.",
          "Do not claim parallel society-team execution from planned workstream nodes alone.",
        ];
      }
      return [
        `Call advance_task_tree with route society for ${route?.nodeId}; fixed society will seed readySocietyParallelTeamRoutes[].parallelTeams. Use route auto only as an explicit fixed-society compatibility escape.`,
        "Record the delegated society result as an artifact, not as proof of merge.",
      ];
    }
    if (capabilities !== undefined && !capabilities.elasticAdvanceAvailable && !capabilities.societyAdvanceAvailable) {
      return [
        "Ready society nodes exist, but no elastic or delegated-society execution route is visible; attach run_task_tree_elastic or run_task_tree_society/delegate_to_society with advance_task_tree before claiming society integration.",
        "Do not claim society execution from planned society nodes alone.",
      ];
    }
    if (capabilities !== undefined && capabilities.elasticAdvanceAvailable && !capabilities.societyAdvanceAvailable) {
      return [
        "Call advance_task_tree with route elastic for a ready society node.",
        "Record the elastic society result as an artifact, not as proof of merge.",
      ];
    }
    if (capabilities !== undefined && !capabilities.elasticAdvanceAvailable && capabilities.societyAdvanceAvailable) {
      return [
        "Call advance_task_tree with route society for a ready society node.",
        "Record the delegated society result as an artifact, not as proof of merge.",
      ];
    }
    return [
      "Call advance_task_tree with route elastic or society for a ready society node.",
      "Record the society result as an artifact, not as proof of merge.",
    ];
  }
  if (status.runningNodes.length > 0) {
    return [
      "Wait briefly or inspect running lanes before deciding dependent nodes are ready.",
      "Call inspect_task_tree again after running lanes finish.",
    ];
  }
  return [
    "No node is currently ready; inspect waiting dependencies and existing evidence before retrying.",
  ];
}
