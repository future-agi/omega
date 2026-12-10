import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import {
  formatWorkflowMemberToolSummary,
  summarizeWorkflowMemberTools,
} from "./workflow-member-tools.js";
import { formatWorkflowTaskTreeLaneMixSummary } from "./workflow-lane-mix.js";
import { formatWorkflowTaskTreeOrganCoverageSummary } from "./workflow-organ-coverage.js";
import {
  formatWorkflowOrganismNextActionSummary,
  formatWorkflowOrganismPreflightAuditSummary,
} from "./workflow-organism-preflight-audit.js";
import { formatWorkflowOrganismEvidenceSummary } from "./workflow-organism-summary.js";
import { formatWorkflowPlanningContextSummary } from "./workflow-planning-context.js";
import { formatWorkflowTaskTreeExecutionRoutesSummary } from "./workflow-task-tree-execution-capabilities.js";
import { formatWorkflowTaskTreeParallelTeamExecutionsSummary } from "./workflow-task-tree-parallel-team-executions.js";
import { formatWorkflowTaskTreeParallelTeamRoutesSummary } from "./workflow-task-tree-parallel-team-routes.js";
import {
  formatWorkflowOperatorActionSummary,
  workflowOperatorActionSummary,
} from "./workflow-operator-actions.js";
import { formatOrganismEntryWorkstreamContractSummary } from "./task-tree-planning-intent.js";
import { CHAT_WORKFLOW_ROUTE_CONTROL_COMMAND } from "./workflow-route-override.js";
import { formatSocietyParticipantUsage } from "../society/society-usage-ledger.js";

export const CHAT_WORKFLOW_ROUTE_RECEIPT_INSPECTION_PROTOCOL =
  "omega-chat-workflow-route-receipt-inspection/v0" as const;

export interface ChatWorkflowRouteReceiptInspection {
  readonly protocol: typeof CHAT_WORKFLOW_ROUTE_RECEIPT_INSPECTION_PROTOCOL;
  readonly command: "/route";
  readonly selector: string;
  readonly available: boolean;
  readonly summary: readonly string[];
  readonly receipt?: ChatWorkflowTurnReceipt;
  readonly execution: {
    readonly modelTurn: false;
    readonly pendingTurnQueued: false;
    readonly affectsFutureTurns: false;
  };
  readonly next: {
    readonly inspectRoute: "/route";
    readonly inspectLastReceipt: "/route last";
    readonly setRoute: typeof CHAT_WORKFLOW_ROUTE_CONTROL_COMMAND;
  };
}

export function buildWorkflowRouteReceiptInspection(input: {
  readonly receipt?: ChatWorkflowTurnReceipt;
  readonly selector: string;
}): ChatWorkflowRouteReceiptInspection {
  return {
    protocol: CHAT_WORKFLOW_ROUTE_RECEIPT_INSPECTION_PROTOCOL,
    command: "/route",
    selector: input.selector,
    available: input.receipt !== undefined,
    summary: input.receipt !== undefined
      ? summarizeWorkflowTurnReceipt(input.receipt)
      : ["no settled workflow route receipt yet"],
    ...(input.receipt !== undefined ? { receipt: input.receipt } : {}),
    execution: {
      modelTurn: false,
      pendingTurnQueued: false,
      affectsFutureTurns: false,
    },
    next: {
      inspectRoute: "/route",
      inspectLastReceipt: "/route last",
      setRoute: CHAT_WORKFLOW_ROUTE_CONTROL_COMMAND,
    },
  };
}

export function formatWorkflowRouteReceiptInspection(input: {
  readonly receipt?: ChatWorkflowTurnReceipt;
  readonly json: boolean;
  readonly selector: string;
}): string {
  const inspection = buildWorkflowRouteReceiptInspection({
    ...(input.receipt !== undefined ? { receipt: input.receipt } : {}),
    selector: input.selector,
  });
  if (input.json) {
    return `${JSON.stringify({ workflowRouteReceipt: inspection })}\n`;
  }
  if (input.receipt === undefined) {
    return [
      "",
      "  route receipt: none yet",
      "  next: send a turn, then run /route last",
      "",
    ].join("\n");
  }
  return [
    "",
    "  route receipt:",
    ...inspection.summary.map((line) => `  ${line}`),
    "",
  ].join("\n");
}

export function summarizeWorkflowTurnReceipt(receipt: ChatWorkflowTurnReceipt): readonly string[] {
  const lines = [
    `route: ${receipt.routeMode} (${receipt.source})`,
    `classifier: ${receipt.classifier.route}; ${receipt.classifier.signalCount} signal(s); ${receipt.classifier.reason}`,
  ];
  if (receipt.classifier.suggestedTool !== undefined) {
    lines.push(`suggested tool: ${receipt.classifier.suggestedTool}`);
  }
  if (receipt.workstreamContract !== undefined) {
    lines.push(formatOrganismEntryWorkstreamContractSummary(receipt.workstreamContract));
  }
  const society = receipt.execution.society;
  if (society !== undefined) {
    lines.push([
      `society: ${society.engaged ? "engaged" : "not engaged"}`,
      society.route,
      `${society.totalAgents} agent(s)`,
      `${society.totalTools} tool(s)`,
      `${society.finalTextChars} char(s)`,
    ].join("; "));
    const tokens = formatUsageTokens(society.inputTokens, society.outputTokens);
    if (tokens !== undefined) {
      lines.push(`society tokens: ${tokens}`);
    }
    const memberTokens = society.members !== undefined ? formatSocietyParticipantUsage(society.members) : undefined;
    if (memberTokens !== undefined) {
      lines.push(`society ${memberTokens}`);
    }
    if (society.autoReason !== undefined) {
      lines.push(`society auto reason: ${society.autoReason}`);
    }
  }
  const memberTools = summarizeWorkflowMemberTools(receipt.execution.memberTools);
  if (memberTools.length > 0) {
    lines.push(`member tools: ${formatWorkflowMemberToolSummary(memberTools)}`);
  }
  const organismStatus = receipt.execution.organismStatus;
  if (organismStatus !== undefined) {
    const statusParts = [
      "organism-status: called yes",
      `ok ${yesNo(organismStatus.ok)}`,
    ];
    if (organismStatus.fullCapabilityVisible !== undefined) {
      statusParts.push(`full capability ${yesNo(organismStatus.fullCapabilityVisible)}`);
    }
    if (organismStatus.statusOrgansReady !== undefined) {
      statusParts.push(`status organs ${yesNo(organismStatus.statusOrgansReady)}`);
    }
    if (organismStatus.threeLaneToolsReady !== undefined) {
      statusParts.push(`three lanes ${yesNo(organismStatus.threeLaneToolsReady)}`);
    }
    if (organismStatus.missingStatusOrgans !== undefined && organismStatus.missingStatusOrgans.length > 0) {
      statusParts.push(`missing ${organismStatus.missingStatusOrgans.join(",")}`);
    }
    const nextAction = formatWorkflowOrganismNextActionSummary(organismStatus.nextActions);
    if (nextAction !== undefined) {
      statusParts.push(nextAction);
    }
    lines.push(statusParts.join("; "));
  }
  const organismSummary = formatWorkflowOrganismEvidenceSummary(receipt);
  if (organismSummary !== undefined) {
    lines.push(organismSummary);
  }
  const taskTree = receipt.execution.taskTree;
  const taskTreeParts = [
    `task-tree: expected ${yesNo(taskTree.expected)}`,
    `called ${yesNo(taskTree.toolCalled)}`,
  ];
  if (taskTree.toolName !== undefined) {
    taskTreeParts.push(`tool ${taskTree.toolName}`);
  }
  if (taskTree.phase !== undefined) {
    taskTreeParts.push(`phase ${taskTree.phase}`);
  }
  if (taskTree.stopReason !== undefined) {
    taskTreeParts.push(`stop ${taskTree.stopReason}`);
  }
  if (taskTree.dispatchStartedCount !== undefined) {
    taskTreeParts.push(`dispatch ${taskTree.dispatchStartedCount}`);
  }
  if (taskTree.driveStepCount !== undefined) {
    taskTreeParts.push(`drive ${taskTree.driveStepCount}`);
  }
  if (taskTree.directStepCount !== undefined) {
    taskTreeParts.push(`direct ${taskTree.directStepCount}`);
  }
  if (taskTree.elasticStepCount !== undefined) {
    taskTreeParts.push(`elastic ${taskTree.elasticStepCount}`);
  }
  if (taskTree.societyStepCount !== undefined) {
    taskTreeParts.push(`society ${taskTree.societyStepCount}`);
  }
  if (taskTree.mergePendingNodeIds !== undefined && taskTree.mergePendingNodeIds.length > 0) {
    taskTreeParts.push(`merge pending ${taskTree.mergePendingNodeIds.join(",")}`);
  }
  lines.push(taskTreeParts.join("; "));
  if (taskTree.laneMix !== undefined) {
    lines.push(formatWorkflowTaskTreeLaneMixSummary(taskTree.laneMix));
  }
  if (taskTree.organCoverage !== undefined) {
    lines.push(formatWorkflowTaskTreeOrganCoverageSummary(taskTree.organCoverage));
  }
  if (taskTree.preflightAudit !== undefined) {
    lines.push(formatWorkflowOrganismPreflightAuditSummary(taskTree.preflightAudit, {
      includeNextAction: true,
    }));
  }
  const routeCapability = formatWorkflowTaskTreeExecutionRoutesSummary(taskTree.executionCapabilities);
  if (routeCapability !== undefined) {
    lines.push(routeCapability);
  }
  const operatorActions = formatWorkflowOperatorActionSummary(workflowOperatorActionSummary(receipt), " · ");
  if (operatorActions !== undefined) {
    lines.push(`operator commands: ${operatorActions}`);
  }
  const parallelTeamRoutes = formatWorkflowTaskTreeParallelTeamRoutesSummary(taskTree.parallelTeamRoutes);
  const parallelTeamExecutions = formatWorkflowTaskTreeParallelTeamExecutionsSummary(taskTree.parallelTeamExecutions);
  if (parallelTeamExecutions !== undefined) {
    lines.push(parallelTeamExecutions);
  }
  if (parallelTeamRoutes !== undefined) {
    lines.push(parallelTeamRoutes);
  }
  if (taskTree.planningContext !== undefined) {
    lines.push(formatWorkflowPlanningContextSummary(taskTree.planningContext, {
      includeWorkstreamContract: receipt.workstreamContract === undefined,
    }));
  }
  if (taskTree.mergeRequestTool !== undefined && taskTree.mergePendingTaskIds !== undefined && taskTree.mergePendingTaskIds.length > 0) {
    lines.push(`merge review: call ${taskTree.mergeRequestTool} with id ${taskTree.mergePendingTaskIds[0]}`);
  }
  if (taskTree.continuation !== undefined) {
    lines.push([
      `continuation: ${taskTree.continuation.event}`,
      `schedule ${taskTree.continuation.scheduleWhen}`,
      taskTree.continuation.approvalRequired ? "approval required" : "approval unknown",
    ].join("; "));
  }
  const taskTreeNextAction = formatWorkflowOrganismNextActionSummary(taskTree.nextActions);
  if (taskTreeNextAction !== undefined) {
    lines.push(`task-tree next: ${taskTreeNextAction}`);
  }
  const mergeReview = receipt.execution.mergeReview;
  if (mergeReview !== undefined) {
    const parts = [
      "merge-review: requested",
      `called ${yesNo(mergeReview.toolCalled)}`,
    ];
    if (mergeReview.toolName !== undefined) {
      parts.push(`tool ${mergeReview.toolName}`);
    }
    if (mergeReview.taskId !== undefined) {
      parts.push(`task ${mergeReview.taskId}`);
    }
    if (mergeReview.artifactId !== undefined) {
      parts.push(`artifact ${mergeReview.artifactId}`);
    }
    if (mergeReview.ok !== undefined) {
      parts.push(`ok ${yesNo(mergeReview.ok)}`);
    }
    lines.push(parts.join("; "));
  }
  return lines;
}

function formatUsageTokens(inputTokens: number | undefined, outputTokens: number | undefined): string | undefined {
  if (inputTokens === undefined && outputTokens === undefined) {
    return undefined;
  }
  return `in ${inputTokens ?? 0}, out ${outputTokens ?? 0}`;
}

function yesNo(value: boolean): "yes" | "no" {
  return value ? "yes" : "no";
}
