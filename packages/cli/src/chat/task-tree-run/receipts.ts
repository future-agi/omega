import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "../task-tree-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "../task-tree-dispatch-tool.js";
import { taskTreeDriveResult } from "../task-tree-drive-tool.js";
import { taskTreeStatusExecutionCapabilities } from "../task-tree-status-tool.js";
import {
  OMEGA_CHAT_TASK_TREE_RUN_PROTOCOL,
  type TaskTreeRun,
} from "./types.js";
import {
  taskTreeBackgroundContinuationHint,
  taskTreeNeedsBackgroundContinuationHint,
} from "../task-tree-continuation-hint.js";
import { failedStepNestedNextActions } from "../task-tree-failure-actions.js";
import { formatOrganismEntryWorkstreamContractSummary } from "../task-tree-planning-intent.js";
import {
  workflowTaskTreeOrganCoverageFromJsonObjects,
  workflowTaskTreePartialOrganCoverageAction,
} from "../workflow-organ-coverage.js";
import {
  workflowTaskTreeLaneMixFromJsonObjects,
  workflowTaskTreePartialLaneMixAction,
} from "../workflow-lane-mix.js";
import {
  workflowOrganismPreflightAuditAction,
  workflowOrganismPreflightAuditFromJsonObjects,
} from "../workflow-organism-preflight-audit.js";

export function taskTreeRunRuntimeUnavailableReceipt(): JsonObject {
  return {
    ok: false,
    protocol: OMEGA_CHAT_TASK_TREE_RUN_PROTOCOL,
    reason: "background_runtime_not_ready",
    nextActions: ["Retry after the chat background runtime is initialized."],
  };
}

export function taskTreeRunResult(
  run: TaskTreeRun,
  input: { readonly tools?: readonly ToolDefinition[] } = {},
): JsonObject {
  const capabilities = input.tools !== undefined ? taskTreeStatusExecutionCapabilities(input.tools) : undefined;
  const drive = run.drive !== undefined ? taskTreeDriveResult(run.drive, input) : undefined;
  const preflightAudit = run.drive?.finalStatus.preflightAudit ??
    workflowOrganismPreflightAuditFromJsonObjects([run.dispatch]);
  return {
    ok: run.dispatch.ok !== false && (drive === undefined || drive.ok !== false),
    protocol: OMEGA_CHAT_TASK_TREE_RUN_PROTOCOL,
    dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "run",
    task: run.request.task,
    phase: run.phase,
    stopReason: run.stopReason,
    executes: run.dispatch.executes === true || drive?.executes === true,
    verified: false,
    ...(preflightAudit !== undefined ? { preflightAudit: preflightAudit as unknown as JsonObject } : {}),
    ...(capabilities !== undefined ? { executionCapabilities: capabilities.json } : {}),
    dispatch: run.dispatch as JsonValue,
    ...(drive !== undefined ? { drive: drive as JsonValue } : {}),
    ...(taskTreeNeedsBackgroundContinuationHint(run.stopReason)
      ? {
          continuationHint: continuationHintForRun(run) as JsonValue,
        }
      : {}),
    nextActions: nextActionsForRun(run) as JsonValue,
  };
}

function continuationHintForRun(run: TaskTreeRun): JsonObject {
  return taskTreeBackgroundContinuationHint({
    route: run.request.route,
    maxSteps: run.request.maxSteps,
    ...(run.request.waitMs > 0 ? { waitMs: run.request.waitMs } : {}),
  });
}

function nextActionsForRun(run: TaskTreeRun): readonly string[] {
  const preflightAction = workflowOrganismPreflightAuditAction(
    run.drive?.finalStatus.preflightAudit ?? workflowOrganismPreflightAuditFromJsonObjects([run.dispatch]),
  );
  const workstreamAction = run.request.workstreamContract !== undefined
    ? formatOrganismEntryWorkstreamContractSummary(run.request.workstreamContract)
    : undefined;
  const laneAction = workflowTaskTreePartialLaneMixAction(
    run.drive?.finalStatus.laneMix ?? workflowTaskTreeLaneMixFromJsonObjects([run.dispatch]),
  );
  const organAction = workflowTaskTreePartialOrganCoverageAction(
    run.drive?.finalStatus.organCoverage ?? workflowTaskTreeOrganCoverageFromJsonObjects([run.dispatch]),
  );
  const baseActions = nextActionsForStopReason(run);
  return [
    ...(preflightAction !== undefined ? [preflightAction] : []),
    ...(workstreamAction !== undefined ? [workstreamAction] : []),
    ...(laneAction !== undefined ? [laneAction] : []),
    ...(organAction !== undefined ? [organAction] : []),
    ...baseActions,
  ];
}

function nextActionsForStopReason(run: TaskTreeRun): readonly string[] {
  switch (run.stopReason) {
    case "single_path":
      return [
        "Planner chose the direct path; answer directly or use the specific Omega tool required by the task.",
      ];
    case "dispatch_background_started":
      return [
        "Inspect started background lanes before using results.",
        "Call drive_task_tree with latest:true after running lanes finish.",
        "For approved autonomous continuation, call schedule_task with continuationHint.scheduleTask.input.",
      ];
    case "dispatch_failed":
      return [
        "Inspect the dispatch result before retrying or changing launch limits.",
      ];
    case "drive_complete":
      return [
        "All task-tree nodes have done evidence; inspect artifacts before composing the final answer.",
        "Do not claim coder work is merged unless merge receipts prove it.",
      ];
    case "drive_merge_pending":
      return [
        "Call request_background_merge with a drive.finalStatus.mergePendingTasks task id before final completion, or use that node's mergeCommand from the operator lane.",
        "Do not claim coder work is merged until a merge receipt exists.",
      ];
    case "drive_background_started":
      return [
        "Inspect the newly started background lane before using its result.",
        "Call drive_task_tree with latest:true after running lanes finish.",
        "For approved autonomous continuation, call schedule_task with continuationHint.scheduleTask.input.",
      ];
    case "drive_waiting_or_running":
      return [
        "Wait for running dependencies or inspect current lanes before advancing again.",
        "For approved autonomous continuation, call schedule_task with continuationHint.scheduleTask.input.",
      ];
    case "drive_blocked":
      return [
        "Inspect blocked nodes and failed/stale/cancelled evidence before retrying the dependent path.",
      ];
    case "drive_idle":
      return [
        "No safe task-tree step ran; inspect drive.finalStatus for deferred reasons before retrying.",
      ];
    case "drive_step_failed":
      return [
        ...failedStepNestedNextActions(run.drive?.steps ?? []),
        "The latest drive step failed; inspect drive.steps[last].result before retrying.",
      ];
    case "drive_step_limit":
      return [
        "The bounded run hit maxSteps; call inspect_task_tree before deciding whether to continue.",
      ];
  }
}
