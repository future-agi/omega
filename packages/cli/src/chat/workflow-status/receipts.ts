import type { JsonObject, ToolDefinition } from "@omega/core";
import { browserDriverStatus } from "../browser-driver-status.js";
import type { ChatMcpServerConfig } from "../config.js";
import { connectorCatalogStatus } from "../connector-catalog-status.js";
import {
  CHAT_WORKFLOW_MODE_CONTROL_COMMAND,
  CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER,
} from "../workflow-route-override.js";
import { buildWorkflowRouteReceiptInspection } from "../workflow-receipt-surface.js";
import {
  omegaTaskDistributionInventory,
  type OmegaTaskDistributionInventory,
} from "../task-distribution-catalog.js";
import {
  omegaTaskTreeCoreInventory,
  type OmegaTaskTreeCoreInventory,
} from "../task-tree-core-catalog.js";
import type { ChatWorkflowTaskTreeLaneMix } from "../workflow-lane-mix.js";
import type { ChatWorkflowTaskTreeOrganCoverage } from "../workflow-organ-coverage.js";
import {
  summarizeWorkflowOrganismEvidence,
  workflowOrganismPreflightAuditIssue,
} from "../workflow-organism-summary.js";
import { workflowPlanningContextStatusJson } from "../workflow-planning-context.js";
import {
  workflowTaskTreeContinuationActions,
  workflowTaskTreeToolNextActions,
} from "../workflow-task-tree-continuation-actions.js";
import { workflowTaskTreeExecutionCapabilitiesJson } from "../workflow-task-tree-execution-capabilities.js";
import {
  workflowTaskTreeParallelTeamRouteAction,
  workflowTaskTreeParallelTeamRoutesJson,
} from "../workflow-task-tree-parallel-team-routes.js";
import { workflowTaskTreeParallelTeamExecutionsJson } from "../workflow-task-tree-parallel-team-executions.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import {
  CHAT_WORKFLOW_STATUS_TOOL_PROTOCOL,
  type WorkflowStatusRoutingState,
  type WorkflowStatusToolResult,
} from "./types.js";

interface WorkflowStatusReceiptInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly route: WorkflowStatusRoutingState;
  readonly tools: readonly ToolDefinition[];
  readonly mcpServers: readonly ChatMcpServerConfig[];
  readonly taskTreeReceiptCount: number;
  readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
}

export function workflowStatusReceipt(input: WorkflowStatusReceiptInput): WorkflowStatusToolResult {
  const names = new Set(input.tools.map((tool) => tool.name));
  const taskTree = omegaTaskTreeCoreInventory(names);
  const distribution = omegaTaskDistributionInventory(names);
  const browser = browserDriverStatus({ toolNames: names });
  const connectors = connectorCatalogStatus({
    configuredServerNames: input.mcpServers.map((server) => server.name),
  });
  const inspection = buildWorkflowRouteReceiptInspection({
    ...(input.lastWorkflowReceipt !== undefined ? { receipt: input.lastWorkflowReceipt } : {}),
    selector: "last",
  });
  return {
    ok: true,
    protocol: CHAT_WORKFLOW_STATUS_TOOL_PROTOCOL,
    capability: "workflow/route status",
    projectId: input.projectId,
    sessionId: input.sessionId,
    workspaceRoot: input.workspaceRoot,
    route: {
      mode: input.route.mode,
      ...(input.route.override !== undefined ? { override: input.route.override } : {}),
      ...(input.route.preferredOrganismTaskTreeRoute !== undefined ? { preferredOrganismTaskTreeRoute: input.route.preferredOrganismTaskTreeRoute } : {}),
      valid: [...CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER],
      recommended: "elastic",
      recommendedCommand: CHAT_WORKFLOW_MODE_CONTROL_COMMAND,
      setCommand: CHAT_WORKFLOW_MODE_CONTROL_COMMAND,
    },
    latest: latestWorkflow(input.lastWorkflowReceipt, [...inspection.summary]),
    taskTree: {
      receiptCount: input.taskTreeReceiptCount,
      coreReady: taskTree.coreReady,
      threeLaneToolsReady: distribution.threeLaneToolsReady,
      coreTools: [...taskTree.coreTools],
      missingCoreTools: [...taskTree.missingCoreTools],
      organismEntrypoints: [...taskTree.organismEntrypoints],
      workflowCapabilityTools: [...taskTree.workflowCapabilityTools],
      distributionTools: [...distribution.distributionTools],
      lanes: taskTreeLaneStatusJson(distribution),
      tools: taskTreeToolStatusJson(names, taskTree, distribution),
    },
    drivers: {
      browser,
    },
    connectors,
    nextActions: [...nextActions(input.lastWorkflowReceipt, names)],
    commands: {
      route: "/route --json",
      routeLast: "/route last --json",
      now: "/now --json",
      inspectTaskTree: "inspect_task_tree",
      taskTreeReceipts: "task_tree_receipts",
      driveTaskTree: "drive_task_tree",
      scheduleTask: "schedule_task",
      requestBackgroundMerge: "request_background_merge",
      browser: "/browser --json",
      connectors: "/connect --json",
    },
    safety: {
      readOnly: true,
      startsModelTurn: false,
      startsTaskTree: false,
      startsBackgroundTasks: false,
      startsBrowser: false,
      mutatesRoute: false,
      readsFiles: false,
      probesNetwork: false,
      writes: false,
    },
  } satisfies WorkflowStatusToolResult;
}

function taskTreeToolStatusJson(
  names: ReadonlySet<string>,
  taskTree: OmegaTaskTreeCoreInventory,
  distribution: OmegaTaskDistributionInventory,
): JsonObject {
  return {
    run: taskTree.organismEntrypoints.includes("run_task_tree"),
    dispatch: taskTree.organismEntrypoints.includes("dispatch_task_tree"),
    drive: taskTree.coreTools.includes("drive_task_tree"),
    advance: taskTree.organismEntrypoints.includes("advance_task_tree"),
    inspect: taskTree.coreTools.includes("inspect_task_tree"),
    receipts: names.has("task_tree_receipts"),
    continuation: names.has("continue_task_tree"),
    mergeReview: distribution.background.tools.includes("request_background_merge"),
  };
}

function taskTreeLaneStatusJson(distribution: OmegaTaskDistributionInventory): JsonObject {
  return {
    background: {
      available: distribution.background.available,
      tools: [...distribution.background.tools],
    },
    society: {
      available: distribution.society.available,
      fixedAvailable: distribution.society.fixedAvailable,
      elasticAvailable: distribution.society.elasticAvailable,
      tools: [...distribution.society.tools],
    },
    direct: {
      available: distribution.direct.available,
      tools: [...distribution.direct.tools],
    },
  };
}

function latestWorkflow(receipt: ChatWorkflowTurnReceipt | undefined, summary: readonly string[]): JsonObject {
  if (receipt === undefined) {
    return {
      available: false,
      summary: [...summary],
    };
  }
  const taskTree = receipt.execution.taskTree;
  const planningContext = workflowPlanningContextStatusJson(taskTree.planningContext);
  return {
    available: true,
    summary: [...summary],
    routeMode: receipt.routeMode,
    source: receipt.source,
    routeControl: receipt.routeControl,
    organismEvidence: organismEvidenceJson(receipt),
    ...(receipt.execution.organismStatus !== undefined
      ? { organismStatus: organismStatusJson(receipt.execution.organismStatus) }
      : {}),
    classifier: {
      route: receipt.classifier.route,
      reason: receipt.classifier.reason,
      signalCount: receipt.classifier.signalCount,
      signals: [...receipt.classifier.signals],
      ...(receipt.classifier.suggestedTool !== undefined ? { suggestedTool: receipt.classifier.suggestedTool } : {}),
    },
    taskTree: {
      expected: taskTree.expected,
      toolCalled: taskTree.toolCalled,
      ...(taskTree.toolName !== undefined ? { toolName: taskTree.toolName } : {}),
      ...(taskTree.ok !== undefined ? { ok: taskTree.ok } : {}),
      ...(taskTree.phase !== undefined ? { phase: taskTree.phase } : {}),
      ...(taskTree.stopReason !== undefined ? { stopReason: taskTree.stopReason } : {}),
      ...(taskTree.dispatchStartedCount !== undefined ? { dispatchStartedCount: taskTree.dispatchStartedCount } : {}),
      ...(taskTree.driveStepCount !== undefined ? { driveStepCount: taskTree.driveStepCount } : {}),
      ...(taskTree.directStepCount !== undefined ? { directStepCount: taskTree.directStepCount } : {}),
      ...(taskTree.elasticStepCount !== undefined ? { elasticStepCount: taskTree.elasticStepCount } : {}),
      ...(taskTree.societyStepCount !== undefined ? { societyStepCount: taskTree.societyStepCount } : {}),
      ...(taskTree.driveComplete !== undefined ? { driveComplete: taskTree.driveComplete } : {}),
      ...(taskTree.mergePendingNodeIds !== undefined ? { mergePendingNodeIds: [...taskTree.mergePendingNodeIds] } : {}),
      ...(taskTree.mergePendingTaskIds !== undefined ? { mergePendingTaskIds: [...taskTree.mergePendingTaskIds] } : {}),
      ...(taskTree.mergeRequestTool !== undefined ? { mergeRequestTool: taskTree.mergeRequestTool } : {}),
      ...(taskTree.nextActions !== undefined ? { nextActions: [...taskTree.nextActions] } : {}),
      ...(taskTree.laneMix !== undefined ? { laneMix: laneMixJson(taskTree.laneMix) } : {}),
      ...(taskTree.organCoverage !== undefined ? { organCoverage: organCoverageJson(taskTree.organCoverage) } : {}),
      ...(taskTree.preflightAudit !== undefined ? { preflightAudit: taskTree.preflightAudit as unknown as JsonObject } : {}),
      ...(taskTree.executionCapabilities !== undefined
        ? { executionCapabilities: workflowTaskTreeExecutionCapabilitiesJson(taskTree.executionCapabilities) }
        : {}),
      ...(taskTree.parallelTeamRoutes !== undefined
        ? { parallelTeamRoutes: workflowTaskTreeParallelTeamRoutesJson(taskTree.parallelTeamRoutes) }
        : {}),
      ...(taskTree.parallelTeamExecutions !== undefined
        ? { parallelTeamExecutions: workflowTaskTreeParallelTeamExecutionsJson(taskTree.parallelTeamExecutions) }
        : {}),
      ...(planningContext !== undefined ? { planningContext } : {}),
      ...(taskTree.continuation !== undefined ? {
        continuation: {
          event: taskTree.continuation.event,
          scheduleWhen: taskTree.continuation.scheduleWhen,
          prompt: taskTree.continuation.prompt,
          approvalRequired: taskTree.continuation.approvalRequired,
          ...(taskTree.continuation.driveLatest !== undefined ? { driveLatest: taskTree.continuation.driveLatest } : {}),
          ...(taskTree.continuation.driveRoute !== undefined ? { driveRoute: taskTree.continuation.driveRoute } : {}),
          ...(taskTree.continuation.driveWaitMs !== undefined ? { driveWaitMs: taskTree.continuation.driveWaitMs } : {}),
          ...(taskTree.continuation.driveMaxSteps !== undefined ? { driveMaxSteps: taskTree.continuation.driveMaxSteps } : {}),
        },
      } : {}),
    },
    society: receipt.execution.society === undefined
      ? { present: false }
      : {
          present: true,
          expected: receipt.execution.society.expected,
          engaged: receipt.execution.society.engaged,
          route: receipt.execution.society.route,
          nodeCount: receipt.execution.society.nodeCount,
          totalAgents: receipt.execution.society.totalAgents,
          totalTools: receipt.execution.society.totalTools,
        },
    memberTools: {
      total: receipt.execution.memberTools?.length ?? 0,
      elastic: receipt.execution.memberTools?.filter((item) => item.family === "elastic").length ?? 0,
      society: receipt.execution.memberTools?.filter((item) => item.family === "society").length ?? 0,
      failed: receipt.execution.memberTools?.filter((item) => !item.ok).length ?? 0,
    },
  };
}

function organismEvidenceJson(receipt: ChatWorkflowTurnReceipt): JsonObject {
  const evidence = summarizeWorkflowOrganismEvidence(receipt);
  return {
    available: evidence.available,
    ...(evidence.summary !== undefined ? { summary: evidence.summary } : {}),
    lanes: evidence.lanes,
    organs: evidence.organs,
    routes: evidence.routes,
    controlPlane: evidence.controlPlane,
    societyEvidence: evidence.societyEvidence,
    directEvidenceRequired: evidence.directEvidenceRequired,
    directEvidence: evidence.directEvidence,
    taskTreeComplete: evidence.taskTreeComplete,
    connectorAppEvidence: evidence.connectorAppEvidence,
    ...(evidence.connectorApps.length > 0 ? { connectorApps: [...evidence.connectorApps] } : {}),
    ...(evidence.connectorAppNodeCount > 0 ? { connectorAppNodeCount: evidence.connectorAppNodeCount } : {}),
    fullOrganismEvidence: evidence.fullOrganismEvidence,
  };
}

function organismStatusJson(status: NonNullable<ChatWorkflowTurnReceipt["execution"]["organismStatus"]>): JsonObject {
  return {
    toolCalled: status.toolCalled,
    toolName: status.toolName,
    resultId: status.resultId,
    ok: status.ok,
    ...(status.fullCapabilityVisible !== undefined ? { fullCapabilityVisible: status.fullCapabilityVisible } : {}),
    ...(status.taskTreeCoreReady !== undefined ? { taskTreeCoreReady: status.taskTreeCoreReady } : {}),
    ...(status.statusOrgansReady !== undefined ? { statusOrgansReady: status.statusOrgansReady } : {}),
    ...(status.threeLaneToolsReady !== undefined ? { threeLaneToolsReady: status.threeLaneToolsReady } : {}),
    ...(status.missingStatusOrgans !== undefined ? { missingStatusOrgans: [...status.missingStatusOrgans] } : {}),
    ...(status.missingCoreTools !== undefined ? { missingCoreTools: [...status.missingCoreTools] } : {}),
    ...(status.nextActions !== undefined ? { nextActions: [...status.nextActions] } : {}),
  };
}

function laneMixJson(laneMix: ChatWorkflowTaskTreeLaneMix): JsonObject {
  return {
    nodeCount: laneMix.nodeCount,
    lanes: [...laneMix.lanes],
    researcherLaneCount: laneMix.researcherLaneCount,
    coderLaneCount: laneMix.coderLaneCount,
    societyLaneCount: laneMix.societyLaneCount,
    directLaneCount: laneMix.directLaneCount,
    backgroundLaneCount: laneMix.backgroundLaneCount,
    fullOrganismLaneMix: laneMix.fullOrganismLaneMix,
  };
}

function organCoverageJson(coverage: ChatWorkflowTaskTreeOrganCoverage): JsonObject {
  return {
    coveredNodeCount: coverage.coveredNodeCount,
    coveredOrgans: [...coverage.coveredOrgans],
    externalResearchNodeCount: coverage.externalResearchNodeCount,
    runtimeOrganNodeCount: coverage.runtimeOrganNodeCount,
    capabilityMapNodeCount: coverage.capabilityMapNodeCount,
    ...(coverage.connectorAppNodeCount !== undefined ? { connectorAppNodeCount: coverage.connectorAppNodeCount } : {}),
    fullStackOrganCoverage: coverage.fullStackOrganCoverage,
  };
}

function nextActions(receipt: ChatWorkflowTurnReceipt | undefined, names: ReadonlySet<string>): readonly string[] {
  if (receipt === undefined) {
    return names.has("run_task_tree")
      ? ["For complex/full-capability work, call run_task_tree before finalizing.", "For narrow turns, stay direct."]
      : ["No settled workflow receipt yet; use available task-tree tools only when the request is dependency-shaped."];
  }
  const taskTree = receipt.execution.taskTree;
  if (taskTree.mergePendingTaskIds !== undefined && taskTree.mergePendingTaskIds.length > 0 && names.has("request_background_merge")) {
    return [`Call request_background_merge with id ${taskTree.mergePendingTaskIds[0]} before finalizing.`];
  }
  if (taskTree.continuation !== undefined) {
    return workflowTaskTreeContinuationActions({
      continuation: taskTree.continuation,
      hasDriveTaskTree: names.has("drive_task_tree"),
      hasScheduleTask: names.has("schedule_task"),
    });
  }
  const parallelTeamAction = workflowTaskTreeParallelTeamRouteAction({
    routes: taskTree.parallelTeamRoutes,
    executions: taskTree.parallelTeamExecutions,
    hasAdvanceTaskTree: names.has("advance_task_tree"),
    hasFixedSociety: names.has("run_task_tree_society") || names.has("delegate_to_society"),
  });
  if (parallelTeamAction !== undefined) {
    return [parallelTeamAction];
  }
  const taskTreeToolActions = workflowTaskTreeToolNextActions({ receipt });
  if (taskTreeToolActions.length > 0) {
    return taskTreeToolActions;
  }
  const organismEvidence = summarizeWorkflowOrganismEvidence(receipt);
  if (isFullOrganismWorkflow(receipt) && organismEvidence.lanes !== "full") {
    return ["Do not claim the three-lane organism breakdown is covered until background, society, and direct evidence are present or out of scope."];
  }
  if (isFullOrganismWorkflow(receipt) && organismEvidence.organs !== "full") {
    return ["Do not claim full-stack Omega organism coverage until external-research and runtime-organ evidence are present or out of scope."];
  }
  if (isFullOrganismWorkflow(receipt) && !organismEvidence.controlPlane) {
    return ["Do not claim Omega organism control-plane coverage until organism_status or capability-map evidence is present."];
  }
  if (isFullOrganismWorkflow(receipt) && !organismEvidence.societyEvidence) {
    return ["Do not claim society or elastic-society integration until society execution, elastic execution, or member-tool evidence is present."];
  }
  if (isFullOrganismWorkflow(receipt) && organismEvidence.directEvidenceRequired && !organismEvidence.directEvidence) {
    return ["Do not claim direct coordinator coverage until a direct task-tree node has executed or the task tree is complete."];
  }
  if (isFullOrganismWorkflow(receipt) && receipt.execution.taskTree.executionCapabilities !== undefined && organismEvidence.routes !== "full") {
    return ["Do not claim full Omega organism execution until background, direct, and at least one society execution route are visible in executionCapabilities."];
  }
  if (isFullOrganismWorkflow(receipt) && !organismEvidence.taskTreeComplete) {
    return ["Do not claim full Omega organism completion until the task tree reports complete and merge review is clear."];
  }
  const preflightAuditIssue = workflowOrganismPreflightAuditIssue(receipt);
  if (isFullOrganismWorkflow(receipt) && preflightAuditIssue !== undefined) {
    return [`Do not claim full Omega organism readiness until organism_status preflight is clean: ${preflightAuditIssue}.`];
  }
  return ["Use the latest workflow receipt as evidence; inspect task_tree_receipts or inspect_task_tree when more detail is needed."];
}

function isFullOrganismWorkflow(receipt: ChatWorkflowTurnReceipt): boolean {
  return receipt.routeMode === "organism"
    || receipt.classifier.route === "organism"
    || receipt.execution.suggestedTool === "run_task_tree"
    || receipt.execution.taskTree.expected;
}
