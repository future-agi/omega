import type { OmegaTaskDistributionInventory } from "../task-distribution-catalog.js";
import type { OmegaTaskTreeCoreInventory } from "../task-tree-core-catalog.js";
import {
  summarizeWorkflowOrganismEvidence,
} from "../workflow-organism-summary.js";
import {
  workflowTaskTreeContinuationActions,
  workflowTaskTreeToolNextActions,
} from "../workflow-task-tree-continuation-actions.js";
import { workflowTaskTreeParallelTeamRouteAction } from "../workflow-task-tree-parallel-team-routes.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

export interface SocietyStatusNextActionsInput {
  readonly names: ReadonlySet<string>;
  readonly taskTree: OmegaTaskTreeCoreInventory;
  readonly distribution: OmegaTaskDistributionInventory;
  readonly receipt?: ChatWorkflowTurnReceipt;
}

export function societyStatusNextActions(input: SocietyStatusNextActionsInput): readonly string[] {
  const missingLanes = missingDistributionLanes(input.distribution);
  if (missingLanes.length > 0) {
    return [
      `Three-lane task distribution is incomplete (missing ${missingLanes.join(", ")}); do not claim background/society/direct execution until those lane tools are visible.`,
      ...(missingLanes.includes("society")
        ? ["Attach run_task_tree_elastic or run_task_tree_society/delegate_to_society before claiming society execution."]
        : []),
    ];
  }
  const receipt = input.receipt;
  if (receipt === undefined) {
    if (!input.taskTree.coreReady) {
      return [
        `Task-tree core tools are incomplete (missing ${input.taskTree.missingCoreTools.join(", ")}); do not claim autonomous dependency distribution is ready.`,
      ];
    }
    return input.names.has("run_task_tree")
      ? ["For complex/full-capability work, call run_task_tree before claiming society execution; inspect workflow_status for the settled receipt."]
      : ["No settled society workflow evidence exists yet; stay direct unless task-tree tools become visible."];
  }
  const taskTree = receipt.execution.taskTree;
  if (taskTree.mergePendingTaskIds !== undefined && taskTree.mergePendingTaskIds.length > 0 && input.names.has("request_background_merge")) {
    return [`Call request_background_merge with id ${taskTree.mergePendingTaskIds[0]} before claiming society/task-distribution completion.`];
  }
  if (taskTree.continuation !== undefined) {
    return workflowTaskTreeContinuationActions({
      continuation: taskTree.continuation,
      hasDriveTaskTree: input.names.has("drive_task_tree"),
      hasScheduleTask: input.names.has("schedule_task"),
    });
  }
  const parallelTeamAction = workflowTaskTreeParallelTeamRouteAction({
    routes: taskTree.parallelTeamRoutes,
    executions: taskTree.parallelTeamExecutions,
    hasAdvanceTaskTree: input.names.has("advance_task_tree"),
    hasFixedSociety: input.names.has("run_task_tree_society") || input.names.has("delegate_to_society"),
  });
  if (parallelTeamAction !== undefined) {
    return [parallelTeamAction];
  }
  const taskTreeToolActions = workflowTaskTreeToolNextActions({ receipt });
  if (taskTreeToolActions.length > 0) {
    return taskTreeToolActions;
  }

  const organismEvidence = summarizeWorkflowOrganismEvidence(receipt);
  if (taskTree.executionCapabilities !== undefined && organismEvidence.routes !== "full") {
    return ["Do not claim full Omega society/task-distribution execution until executionCapabilities show background, direct, and an elastic or delegated society route."];
  }
  if (isSocietyRelevantWorkflow(receipt) && !organismEvidence.societyEvidence) {
    return ["Do not claim society integration from planned society nodes alone; run an elastic/delegated society node or inspect member-tool evidence."];
  }
  if (isFullOrganismWorkflow(receipt) && organismEvidence.lanes !== "full") {
    return ["Do not claim the three-lane organism breakdown is covered until background, society, and direct evidence are present or explicitly out of scope."];
  }
  if (isFullOrganismWorkflow(receipt) && organismEvidence.directEvidenceRequired && !organismEvidence.directEvidence) {
    return ["Do not claim direct coordinator coverage until a direct task-tree node has executed or the task tree is complete."];
  }
  if (isFullOrganismWorkflow(receipt) && !organismEvidence.taskTreeComplete) {
    return ["Do not claim full Omega society/task-distribution completion until the task tree reports complete and merge review is clear."];
  }
  return ["Use society_status for society/tool posture, then ground completion claims in workflow_status and task-tree receipts."];
}

function missingDistributionLanes(distribution: OmegaTaskDistributionInventory): string[] {
  return [
    distribution.background.available ? undefined : "background",
    distribution.society.available ? undefined : "society",
    distribution.direct.available ? undefined : "direct",
  ].filter((lane): lane is string => lane !== undefined);
}

function isSocietyRelevantWorkflow(receipt: ChatWorkflowTurnReceipt): boolean {
  const taskTree = receipt.execution.taskTree;
  return isFullOrganismWorkflow(receipt)
    || receipt.routeMode === "society"
    || receipt.routeMode === "elastic"
    || receipt.taskTreeRoute === "society"
    || receipt.taskTreeRoute === "elastic"
    || receipt.execution.society?.expected === true
    || (taskTree.laneMix?.societyLaneCount ?? 0) > 0;
}

function isFullOrganismWorkflow(receipt: ChatWorkflowTurnReceipt): boolean {
  return receipt.routeMode === "organism"
    || receipt.classifier.route === "organism"
    || receipt.execution.suggestedTool === "run_task_tree"
    || receipt.execution.taskTree.expected;
}
