import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "../task-tree-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "../task-tree-dispatch-tool.js";
import type {
  TaskTreeDriveRun,
  TaskTreeDriveStep,
} from "./types.js";
import { OMEGA_CHAT_TASK_TREE_DRIVE_PROTOCOL } from "./types.js";
import {
  taskTreeBackgroundContinuationHint,
  taskTreeNeedsBackgroundContinuationHint,
} from "../task-tree-continuation-hint.js";
import { failedStepNestedNextActions } from "../task-tree-failure-actions.js";
import {
  summarizeTaskTreeArtifactPending,
  taskTreeArtifactPendingAction,
} from "../task-tree-node-artifacts/index.js";
import { formatOrganismEntryWorkstreamContractSummary } from "../task-tree-planning-intent.js";
import { workflowTaskTreePartialLaneMixAction } from "../workflow-lane-mix.js";
import { workflowTaskTreePartialOrganCoverageAction } from "../workflow-organ-coverage.js";
import { workflowOrganismPreflightAuditAction } from "../workflow-organism-preflight-audit.js";
import {
  taskTreeStatusExecutionCapabilities,
  type TaskTreeStatusExecutionCapabilities,
} from "../task-tree-status-tool.js";

export function taskTreeDriveRuntimeUnavailableReceipt(): JsonObject {
  return {
    ok: false,
    protocol: OMEGA_CHAT_TASK_TREE_DRIVE_PROTOCOL,
    reason: "background_runtime_not_ready",
    nextActions: ["Retry after the chat background runtime is initialized."],
  };
}

export function taskTreeDriveResult(
  run: TaskTreeDriveRun,
  input: { readonly tools?: readonly ToolDefinition[] } = {},
): JsonObject {
  const capabilities = input.tools !== undefined ? taskTreeStatusExecutionCapabilities(input.tools) : undefined;
  return {
    ok: run.stopReason !== "step_failed",
    protocol: OMEGA_CHAT_TASK_TREE_DRIVE_PROTOCOL,
    dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "drive",
    task: run.request.continuation.dispatch.task,
    route: run.request.route,
    executes: run.steps.length > 0,
    verified: false,
    complete: run.finalStatus.complete,
    stopReason: run.stopReason,
    maxSteps: run.request.maxSteps,
    stepCount: run.steps.length,
    waitMs: run.request.continuation.waitMs,
    ...(run.request.selector !== undefined ? { selector: run.request.selector as unknown as JsonObject } : {}),
    ...(run.finalStatus.preflightAudit !== undefined ? { preflightAudit: run.finalStatus.preflightAudit as unknown as JsonObject } : {}),
    ...(run.request.continuation.dispatch.planningContext !== undefined
      ? { planningContext: run.request.continuation.dispatch.planningContext as unknown as JsonObject }
      : {}),
    initialStatus: statusSummary(run.initialStatus, capabilities),
    finalStatus: statusDetail(run.finalStatus, capabilities),
    steps: run.steps.map((step) => stepReceipt(step, capabilities)) as unknown as JsonValue,
    ...(run.earlierResults !== undefined ? { earlierResults: run.earlierResults as unknown as JsonValue } : {}),
    ...(taskTreeNeedsBackgroundContinuationHint(run.stopReason)
      ? {
          continuationHint: continuationHintForRun(run) as JsonValue,
        }
      : {}),
    nextActions: nextActionsForRun(run) as JsonValue,
  };
}

function continuationHintForRun(run: TaskTreeDriveRun): JsonObject {
  return taskTreeBackgroundContinuationHint({
    route: run.request.route,
    maxSteps: run.request.maxSteps,
    ...(run.request.continuation.waitMs > 0 ? { waitMs: run.request.continuation.waitMs } : {}),
  });
}

function stepReceipt(
  step: TaskTreeDriveStep,
  capabilities: TaskTreeStatusExecutionCapabilities | undefined,
): JsonObject {
  return {
    index: step.index,
    phase: step.phase,
    route: step.route,
    before: statusSummary(step.before, capabilities),
    after: statusSummary(step.after, capabilities),
    result: step.result as JsonValue,
  };
}

function statusSummary(
  status: TaskTreeDriveRun["finalStatus"],
  capabilities: TaskTreeStatusExecutionCapabilities | undefined,
): JsonObject {
  return {
    complete: status.complete,
    counts: status.counts as unknown as JsonObject,
    ...(status.laneMix !== undefined ? { laneMix: status.laneMix as unknown as JsonObject } : {}),
    ...(status.organCoverage !== undefined ? { organCoverage: status.organCoverage as unknown as JsonObject } : {}),
    ...(status.preflightAudit !== undefined ? { preflightAudit: status.preflightAudit as unknown as JsonObject } : {}),
    readyBackground: nodeIds(status.readyBackgroundNodes),
    readyDirect: nodeIds(status.readyDirectNodes),
    readySociety: nodeIds(status.readySocietyNodes),
    ...(status.readySocietyParallelTeamRoutes.length > 0
      ? { readySocietyParallelTeamRoutes: status.readySocietyParallelTeamRoutes as unknown as JsonValue }
      : {}),
    running: nodeIds(status.runningNodes),
    blocked: nodeIds(status.blockedNodes),
    waiting: nodeIds(status.waitingNodes),
    mergePending: nodeIds(status.mergePendingNodes),
    mergePendingTasks: taskIds(status.mergePendingNodes),
    pendingMerge: status.mergePendingNodes.length,
    ...(artifactPendingJson(status) ?? {}),
    ...(capabilities !== undefined ? { executionCapabilities: capabilities.json } : {}),
  };
}

function artifactPendingJson(status: TaskTreeDriveRun["finalStatus"]): JsonObject | undefined {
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

function statusDetail(
  status: TaskTreeDriveRun["finalStatus"],
  capabilities: TaskTreeStatusExecutionCapabilities | undefined,
): JsonObject {
  return {
    ...statusSummary(status, capabilities),
    nodes: status.nodes.map((node) => ({
      id: node.id,
      title: node.title,
      role: node.role,
      lane: node.lane,
      executionLane: node.executionLane,
      state: node.state,
      dependsOn: [...node.dependsOn],
      ...(node.reason !== undefined ? { reason: node.reason } : {}),
      ...(node.taskId !== undefined ? { taskId: node.taskId } : {}),
      ...(node.artifactId !== undefined ? { artifactId: node.artifactId } : {}),
      ...(node.agent !== undefined ? { agent: node.agent } : {}),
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
    })) as unknown as JsonValue,
  };
}

function nodeIds(nodes: readonly { readonly id: string }[]): string[] {
  return nodes.map((node) => node.id);
}

function taskIds(nodes: readonly { readonly taskId?: string }[]): string[] {
  return nodes.flatMap((node) => node.taskId !== undefined ? [node.taskId] : []);
}

function nextActionsForRun(run: TaskTreeDriveRun): readonly string[] {
  const preflightAction = workflowOrganismPreflightAuditAction(run.finalStatus.preflightAudit);
  const workstreamAction = run.request.continuation.dispatch.planningContext?.workstreamContract !== undefined
    ? formatOrganismEntryWorkstreamContractSummary(run.request.continuation.dispatch.planningContext.workstreamContract)
    : undefined;
  const laneAction = workflowTaskTreePartialLaneMixAction(run.finalStatus.laneMix);
  const organAction = workflowTaskTreePartialOrganCoverageAction(run.finalStatus.organCoverage);
  const baseActions = nextActionsForStopReason(run);
  return [
    ...(preflightAction !== undefined ? [preflightAction] : []),
    ...(workstreamAction !== undefined ? [workstreamAction] : []),
    ...(laneAction !== undefined ? [laneAction] : []),
    ...(organAction !== undefined ? [organAction] : []),
    ...baseActions,
  ];
}

function nextActionsForStopReason(run: TaskTreeDriveRun): readonly string[] {
  switch (run.stopReason) {
    case "complete":
      return [
        ...(run.earlierResults !== undefined && run.earlierResults.length > 0
          ? ["This task was done before in this chat, so nobody was started now. earlierResults holds what was found then, each with its time. To have it done again, start it with a task that says what is new."]
          : []),
        "All task-tree nodes have done evidence; inspect final artifacts before composing the final answer.",
        "Do not claim coder work is merged unless merge receipts prove it.",
      ];
    case "merge_pending": {
      const artifactPendingAction = taskTreeArtifactPendingAction(
        summarizeTaskTreeArtifactPending(run.finalStatus.nodes),
      );
      return [
        ...(artifactPendingAction !== undefined ? [artifactPendingAction] : []),
        "Call request_background_merge with a finalStatus.mergePendingTasks task id before final completion, or use that node's mergeCommand from the operator lane.",
        "Do not claim coder work is merged until a merge receipt exists.",
      ];
    }
    case "background_started":
      return [
        "Inspect the newly started background lane before using its result.",
        "Call drive_task_tree again after running lanes finish, or inspect_task_tree to read current state.",
        "For approved autonomous continuation, call schedule_task with continuationHint.scheduleTask.input.",
      ];
    case "blocked":
      return [
        "Inspect blocked nodes and failed/stale/cancelled evidence before retrying the dependent path.",
      ];
    case "waiting_or_running":
      return [
        "Wait for running dependencies or inspect current lanes before advancing again.",
        "For approved autonomous continuation, call schedule_task with continuationHint.scheduleTask.input.",
      ];
    case "idle":
      return [
        "No safe task-tree step ran; inspect finalStatus for deferred reasons before retrying.",
      ];
    case "step_failed":
      return [
        ...failedStepNestedNextActions(run.steps),
        "The latest advance step failed; inspect steps[last].result before retrying.",
      ];
    case "step_limit":
      return [
        "The bounded driver hit maxSteps; call inspect_task_tree before deciding whether to continue.",
      ];
  }
}
