import { Box, Text } from "ink";
import {
  formatWorkflowMemberToolFamilySummary,
  summarizeWorkflowMemberToolsByFamily,
  workflowMemberToolSummaryHasFailures,
} from "../../workflow-member-tools.js";
import { formatWorkflowTaskTreeLaneMixSummary } from "../../workflow-lane-mix.js";
import { formatWorkflowTaskTreeOrganCoverageSummary } from "../../workflow-organ-coverage.js";
import {
  formatWorkflowOrganismNextActionSummary,
  formatWorkflowOrganismPreflightAuditSummary,
} from "../../workflow-organism-preflight-audit.js";
import { formatWorkflowOrganismEvidenceSummary } from "../../workflow-organism-summary.js";
import { formatWorkflowPlanningContextSummary } from "../../workflow-planning-context.js";
import {
  formatWorkflowTaskTreeExecutionRoutesSummary,
  workflowTaskTreeExecutionRoutesComplete,
} from "../../workflow-task-tree-execution-capabilities.js";
import { formatWorkflowTaskTreeParallelTeamExecutionsSummary } from "../../workflow-task-tree-parallel-team-executions.js";
import { formatWorkflowTaskTreeParallelTeamRoutesSummary } from "../../workflow-task-tree-parallel-team-routes.js";
import {
  formatWorkflowTaskTreeExecutionProgress,
  workflowTaskTreeExecutionProgressComplete,
} from "../../workflow-task-tree-execution-progress.js";
import {
  formatWorkflowOperatorActionSummary,
  workflowOperatorActionSummary,
} from "../../workflow-operator-actions.js";
import type { ChatWorkflowTurnReceipt } from "../../workflow-turn-receipt.js";
import {
  formatOrganismEntryWorkstreamContractSummary,
  type OrganismEntryWorkstreamContract,
} from "../../task-tree-planning-intent.js";
import type { WithTheme } from "../types.js";
import { workflowRouteReadinessSummary } from "../workflow-route-readiness.js";
import { workflowReceiptHudChip, type TuiWorkflowReceiptChipTone } from "../workflow-receipt-chip.js";

export interface WorkflowReceiptPanelProps extends WithTheme {
  readonly receipt: ChatWorkflowTurnReceipt;
}

interface WorkflowReceiptPanelLine {
  readonly label: string;
  readonly value: string;
  readonly tone?: TuiWorkflowReceiptChipTone;
}

function toneColor(tone: TuiWorkflowReceiptChipTone | undefined, theme: WithTheme["theme"]): string {
  if (tone === "highlight") {
    return theme.highlight;
  }
  if (tone === "warn") {
    return theme.warn;
  }
  return theme.text;
}

function taskTreeLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine {
  const taskTree = receipt.execution.taskTree;
  const parts = [
    taskTree.toolCalled ? "called" : taskTree.expected ? "pending" : "not expected",
  ];
  if (taskTree.toolName !== undefined) {
    parts.push(taskTree.toolName);
  }
  if (receipt.taskTreeRoute !== undefined) {
    parts.push(`route ${formatTaskTreeRouteLabel(receipt.taskTreeRoute)}`);
  }
  if (taskTree.phase !== undefined) {
    parts.push(taskTree.phase);
  }
  if (taskTree.stopReason !== undefined) {
    parts.push(taskTree.stopReason);
  }
  if (taskTree.dispatchStartedCount !== undefined) {
    parts.push(`${taskTree.dispatchStartedCount} dispatched`);
  }
  if (taskTree.driveStepCount !== undefined) {
    parts.push(`${taskTree.driveStepCount} drive steps`);
  }
  if (taskTree.directStepCount !== undefined) {
    parts.push(`${taskTree.directStepCount} direct`);
  }
  if (taskTree.elasticStepCount !== undefined) {
    parts.push(`${taskTree.elasticStepCount} auto-team`);
  }
  if (taskTree.societyStepCount !== undefined) {
    parts.push(`${taskTree.societyStepCount} team`);
  }
  if (taskTree.driveComplete === true) {
    parts.push("complete");
  }
  if (taskTree.mergePendingNodeIds !== undefined && taskTree.mergePendingNodeIds.length > 0) {
    parts.push(`${taskTree.mergePendingNodeIds.length} merge pending`);
  }
  return {
    label: "plan",
    value: parts.join(" · "),
    tone: taskTree.toolCalled || taskTree.expected ? "warn" : "muted",
  };
}

function mergeReviewLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const mergeReview = receipt.execution.mergeReview;
  if (mergeReview !== undefined) {
    const parts = [
      mergeReview.toolName ?? "request_background_merge",
      mergeReview.taskId ?? "unknown task",
    ];
    if (mergeReview.ok !== undefined) {
      parts.push(mergeReview.ok ? "ok" : "failed");
    }
    return {
      label: "merge",
      value: parts.join(" · "),
      tone: mergeReview.ok === false ? "warn" : "highlight",
    };
  }
  const taskTree = receipt.execution.taskTree;
  if (taskTree.mergeRequestTool === undefined || taskTree.mergePendingTaskIds === undefined || taskTree.mergePendingTaskIds.length === 0) {
    return undefined;
  }
  return {
    label: "merge",
    value: `${taskTree.mergeRequestTool} · ${taskTree.mergePendingTaskIds.join(", ")}`,
    tone: "warn",
  };
}

function societyLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const society = receipt.execution.society;
  if (society === undefined) {
    return undefined;
  }
  const parts = [
    society.route === "elastic" ? "auto team" : "fixed team",
    `${society.totalAgents} agents`,
    ...(society.failedAgents !== undefined && society.failedAgents > 0 ? [`${society.failedAgents} failed`] : []),
    `${society.totalTools} tools`,
    `${society.finalTextChars} chars`,
  ];
  if (society.inputTokens !== undefined || society.outputTokens !== undefined) {
    parts.push(`${society.inputTokens ?? 0} in/${society.outputTokens ?? 0} out`);
  }
  return {
    label: "agents",
    value: parts.join(" · "),
    tone: (society.failedAgents ?? 0) > 0 ? "warn" : "highlight",
  };
}

function memberToolLines(receipt: ChatWorkflowTurnReceipt): readonly WorkflowReceiptPanelLine[] {
  return summarizeWorkflowMemberToolsByFamily(receipt.execution.memberTools)
    .map((group) => ({
      label: group.family === "elastic" ? "auto tools" : "team tools",
      value: formatWorkflowMemberToolFamilySummary(group.summary, " · "),
      tone: workflowMemberToolSummaryHasFailures(group.summary) ? "warn" : "highlight",
    }));
}

function organismStatusLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const status = receipt.execution.organismStatus;
  if (status === undefined) {
    return undefined;
  }
  const parts = [
    status.ok ? "ok" : "failed",
  ];
  if (status.fullCapabilityVisible !== undefined) {
    parts.push(`full ${status.fullCapabilityVisible ? "yes" : "no"}`);
  }
  if (status.statusOrgansReady !== undefined) {
    parts.push(`organs ${status.statusOrgansReady ? "ready" : "missing"}`);
  }
  if (status.threeLaneToolsReady !== undefined) {
    parts.push(`lanes ${status.threeLaneToolsReady ? "ready" : "missing"}`);
  }
  if (status.missingStatusOrgans !== undefined && status.missingStatusOrgans.length > 0) {
    parts.push(`missing ${status.missingStatusOrgans.length}`);
  }
  const nextAction = formatWorkflowOrganismNextActionSummary(status.nextActions, {
    maxLength: 120,
  });
  if (nextAction !== undefined) {
    parts.push(nextAction);
  }
  return {
    label: "status",
    value: parts.join(" · "),
    tone: status.ok && status.fullCapabilityVisible !== false ? "highlight" : "warn",
  };
}

function planningContextLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const planningContext = receipt.execution.taskTree.planningContext;
  if (planningContext === undefined) {
    return undefined;
  }
  return {
    label: "planning",
    value: formatWorkflowPlanningContextSummary(planningContext, {
      prefix: false,
      separator: " · ",
      includeWorkstreamContract: false,
    }),
    tone: "highlight",
  };
}

function workstreamContractForReceipt(receipt: ChatWorkflowTurnReceipt): OrganismEntryWorkstreamContract | undefined {
  return receipt.workstreamContract ?? receipt.execution.taskTree.planningContext?.workstreamContract;
}

function workstreamContractLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const contract = workstreamContractForReceipt(receipt);
  if (contract === undefined) {
    return undefined;
  }
  return {
    label: "scope",
    value: formatOrganismEntryWorkstreamContractSummary(contract),
    tone: "highlight",
  };
}

function laneMixLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const laneMix = receipt.execution.taskTree.laneMix;
  if (laneMix === undefined) {
    return undefined;
  }
  return {
    label: "work split",
    value: formatWorkflowTaskTreeLaneMixSummary(laneMix, {
      prefix: false,
      separator: " · ",
    }),
    tone: laneMix.fullOrganismLaneMix ? "highlight" : "warn",
  };
}

function organismLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const summary = formatWorkflowOrganismEvidenceSummary(receipt, {
    prefix: false,
    separator: " · ",
  });
  if (summary === undefined) {
    return undefined;
  }
  return {
    label: "coverage",
    value: summary,
    tone: summary.includes("partial") || summary.includes("control plane no") ? "warn" : "highlight",
  };
}

function routeReadinessLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  if (workflowOperatorActionSummary(receipt) !== undefined || taskTreeNextActionLine(receipt) !== undefined) {
    return undefined;
  }
  const summary = workflowRouteReadinessSummary(receipt);
  if (summary === undefined) {
    return undefined;
  }
  return {
    label: "readiness",
    value: summary.value,
    tone: "warn",
  };
}

function organCoverageLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const organCoverage = receipt.execution.taskTree.organCoverage;
  if (organCoverage === undefined) {
    return undefined;
  }
  return {
    label: "components",
    value: formatWorkflowTaskTreeOrganCoverageSummary(organCoverage, {
      prefix: false,
      separator: " · ",
    }),
    tone: organCoverage.fullStackOrganCoverage ? "highlight" : "warn",
  };
}

function preflightAuditLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const audit = receipt.execution.taskTree.preflightAudit;
  if (audit === undefined) {
    return undefined;
  }
  return {
    label: "checks",
    value: formatWorkflowOrganismPreflightAuditSummary(audit, {
      prefix: false,
      separator: " · ",
      includeNextAction: true,
    }),
    tone: audit.clean ? "highlight" : "warn",
  };
}

function routeCapabilityLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const capabilities = receipt.execution.taskTree.executionCapabilities;
  const summary = formatWorkflowTaskTreeExecutionRoutesSummary(capabilities, {
    prefix: false,
    separator: " · ",
  });
  if (summary === undefined) {
    return undefined;
  }
  return {
    label: "routes",
    value: summary,
    tone: workflowTaskTreeExecutionRoutesComplete(capabilities) ? "highlight" : "warn",
  };
}

function executionProgressLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const progress = formatWorkflowTaskTreeExecutionProgress(receipt.execution.taskTree, {
    separator: " · ",
  });
  if (progress === undefined) {
    return undefined;
  }
  return {
    label: "progress",
    value: progress.value,
    tone: progress.complete ? "highlight" : "warn",
  };
}

function parallelTeamRoutesLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const summary = formatWorkflowTaskTreeParallelTeamRoutesSummary(receipt.execution.taskTree.parallelTeamRoutes, {
    prefix: false,
    separator: " · ",
  });
  if (summary === undefined) {
    return undefined;
  }
  return {
    label: "teams",
    value: summary,
    tone: "warn",
  };
}

function parallelTeamExecutionsLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const summary = formatWorkflowTaskTreeParallelTeamExecutionsSummary(receipt.execution.taskTree.parallelTeamExecutions, {
    prefix: false,
    separator: " · ",
  });
  if (summary === undefined) {
    return undefined;
  }
  return {
    label: "teams run",
    value: summary,
    tone: "highlight",
  };
}

function continuationLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const continuation = receipt.execution.taskTree.continuation;
  if (continuation === undefined) {
    return undefined;
  }
  const parts = [
    `on ${continuation.event}`,
    continuation.approvalRequired ? "schedule approval" : "schedule",
  ];
  if (continuation.driveLatest === true) {
    parts.push("drive latest");
  }
  if (continuation.driveRoute !== undefined) {
    parts.push(`route ${formatTaskTreeRouteLabel(continuation.driveRoute)}`);
  }
  return {
    label: "continue",
    value: parts.join(" · "),
    tone: "highlight",
  };
}

function formatTaskTreeRouteLabel(route: string): string {
  if (route === "auto") {
    return "auto (compat)";
  }
  return displayRouteMode(route);
}

/** Plain display words for internal route-mode ids (the JSON keeps the raw ids). */
function displayRouteMode(route: string): string {
  switch (route) {
    case "organism":
      return "planned tasks";
    case "society":
      return "fixed team";
    case "elastic":
      return "auto team";
    default:
      return route;
  }
}

function taskTreeComplete(taskTree: ChatWorkflowTurnReceipt["execution"]["taskTree"]): boolean {
  return workflowTaskTreeExecutionProgressComplete(taskTree);
}

function taskTreeNextActionLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const taskTree = receipt.execution.taskTree;
  if (taskTreeComplete(taskTree)) {
    return undefined;
  }
  const action = formatWorkflowOrganismNextActionSummary(taskTree.nextActions, {
    prefix: false,
    maxLength: 160,
  });
  if (action === undefined) {
    return undefined;
  }
  return {
    label: "next",
    value: action,
    tone: "warn",
  };
}

function operatorActionLine(receipt: ChatWorkflowTurnReceipt): WorkflowReceiptPanelLine | undefined {
  const summary = workflowOperatorActionSummary(receipt);
  const value = formatWorkflowOperatorActionSummary(summary, " · ");
  if (summary === undefined || value === undefined) {
    return undefined;
  }
  return {
    label: "operator",
    value,
    tone: summary.urgent ? "warn" : "highlight",
  };
}

export function workflowReceiptPanelLines(receipt: ChatWorkflowTurnReceipt): readonly WorkflowReceiptPanelLine[] {
  const rows: WorkflowReceiptPanelLine[] = [
    {
      label: "route",
      value: `${displayRouteMode(receipt.routeMode)} · ${receipt.source}`,
    },
    {
      label: "routing",
      value: `${receipt.classifier.route === "organism" ? "multi-step" : "direct"} · ${receipt.classifier.signalCount} signal${receipt.classifier.signalCount === 1 ? "" : "s"}`,
      tone: receipt.classifier.route === "organism" ? "warn" : "muted",
    },
    taskTreeLine(receipt),
  ];
  const laneMix = laneMixLine(receipt);
  if (laneMix !== undefined) {
    rows.push(laneMix);
  }
  const organism = organismLine(receipt);
  if (organism !== undefined) {
    rows.push(organism);
  }
  const routeReadiness = routeReadinessLine(receipt);
  if (routeReadiness !== undefined) {
    rows.push(routeReadiness);
  }
  const organismStatus = organismStatusLine(receipt);
  if (organismStatus !== undefined) {
    rows.push(organismStatus);
  }
  const preflight = preflightAuditLine(receipt);
  if (preflight !== undefined) {
    rows.push(preflight);
  }
  const routeCapability = routeCapabilityLine(receipt);
  if (routeCapability !== undefined) {
    rows.push(routeCapability);
  }
  const progress = executionProgressLine(receipt);
  if (progress !== undefined) {
    rows.push(progress);
  }
  const taskTreeNextAction = taskTreeNextActionLine(receipt);
  if (taskTreeNextAction !== undefined) {
    rows.push(taskTreeNextAction);
  }
  const parallelTeamExecutions = parallelTeamExecutionsLine(receipt);
  if (parallelTeamExecutions !== undefined) {
    rows.push(parallelTeamExecutions);
  }
  const parallelTeamRoutes = parallelTeamRoutesLine(receipt);
  if (parallelTeamRoutes !== undefined) {
    rows.push(parallelTeamRoutes);
  }
  const organCoverage = organCoverageLine(receipt);
  if (organCoverage !== undefined) {
    rows.push(organCoverage);
  }
  const workstreamContract = workstreamContractLine(receipt);
  if (workstreamContract !== undefined) {
    rows.push(workstreamContract);
  }
  const planningContext = planningContextLine(receipt);
  if (planningContext !== undefined) {
    rows.push(planningContext);
  }
  const society = societyLine(receipt);
  if (society !== undefined) {
    rows.push(society);
  }
  rows.push(...memberToolLines(receipt));
  const operatorAction = operatorActionLine(receipt);
  if (operatorAction !== undefined) {
    rows.push(operatorAction);
  }
  const mergeReview = mergeReviewLine(receipt);
  if (mergeReview !== undefined) {
    rows.push(mergeReview);
  }
  const continuation = continuationLine(receipt);
  if (continuation !== undefined) {
    rows.push(continuation);
  }
  return rows;
}

export function WorkflowReceiptPanel({ theme, receipt }: WorkflowReceiptPanelProps) {
  const chip = workflowReceiptHudChip(receipt);
  const rows = workflowReceiptPanelLines(receipt);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={toneColor(chip.tone, theme)} backgroundColor={theme.panel} paddingX={1}>
      <Box flexDirection="column">
        <Text color={toneColor(chip.tone, theme)} bold>{"◇ how this ran"}</Text>
        <Text color={theme.dim} wrap="wrap">{chip.label}</Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {rows.map((row) => (
          <Box key={row.label} flexDirection="row">
            <Box width={11} flexShrink={0}>
              <Text color={theme.dim}>{row.label.padEnd(10)}</Text>
            </Box>
            <Box flexGrow={1}>
              <Text color={toneColor(row.tone, theme)} wrap="wrap">{row.value}</Text>
            </Box>
          </Box>
        ))}
      </Box>
    </Box>
  );
}
