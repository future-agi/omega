import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { formatWorkflowOrganismPreflightAuditSummary } from "./workflow-organism-preflight-audit.js";
import { workflowTaskTreeDistributionRoutesReady } from "./workflow-task-tree-execution-capabilities.js";

export interface WorkflowOrganismSummaryOptions {
  readonly prefix?: string | false;
  readonly separator?: string;
}

export type WorkflowOrganismEvidenceCompleteness = "missing" | "partial" | "full";

export interface WorkflowOrganismEvidence {
  readonly available: boolean;
  readonly summary?: string;
  readonly lanes: WorkflowOrganismEvidenceCompleteness;
  readonly organs: WorkflowOrganismEvidenceCompleteness;
  readonly routes: WorkflowOrganismEvidenceCompleteness;
  readonly controlPlane: boolean;
  readonly societyEvidence: boolean;
  readonly directEvidenceRequired: boolean;
  readonly directEvidence: boolean;
  readonly taskTreeComplete: boolean;
  readonly connectorApps: readonly string[];
  readonly connectorAppNodeCount: number;
  readonly connectorAppEvidence: boolean;
  readonly fullOrganismEvidence: boolean;
}

export function workflowOrganismPreflightAuditIssue(receipt: ChatWorkflowTurnReceipt): string | undefined {
  const status = receipt.execution.organismStatus;
  if (status !== undefined) {
    if (!status.ok) {
      return "organism_status preflight did not complete successfully";
    }
    const issues: string[] = [];
    if (status.fullCapabilityVisible === false) {
      issues.push("full capability not visible");
    }
    if (status.taskTreeCoreReady === false) {
      issues.push("task-tree core not ready");
    }
    if (status.statusOrgansReady === false) {
      issues.push("status organs not ready");
    }
    if (status.threeLaneToolsReady === false) {
      issues.push("three-lane tools not ready");
    }
    if (status.missingStatusOrgans !== undefined && status.missingStatusOrgans.length > 0) {
      issues.push(`missing status organs: ${status.missingStatusOrgans.join(", ")}`);
    }
    if (status.missingCoreTools !== undefined && status.missingCoreTools.length > 0) {
      issues.push(`missing task-tree core tools: ${status.missingCoreTools.join(", ")}`);
    }
    if (issues.length === 0) {
      return undefined;
    }
    return appendPreflightNextAction(issues.join("; "), status.nextActions);
  }
  const taskTreeAudit = receipt.execution.taskTree.preflightAudit;
  return taskTreeAudit !== undefined && !taskTreeAudit.clean
    ? appendPreflightNextAction(formatWorkflowOrganismPreflightAuditSummary(taskTreeAudit, { prefix: false }), taskTreeAudit.nextActions)
    : undefined;
}

function appendPreflightNextAction(issue: string, actions: readonly string[] | undefined): string {
  const action = actions?.[0];
  return action === undefined ? issue : `${issue}; next action: ${action.replace(/[.]+$/u, "")}`;
}

export function workflowOrganismPreflightNextActions(receipt: ChatWorkflowTurnReceipt): readonly string[] {
  const statusActions = receipt.execution.organismStatus?.nextActions ?? [];
  if (statusActions.length > 0) {
    return statusActions;
  }
  return receipt.execution.taskTree.preflightAudit?.nextActions ?? [];
}

export function formatWorkflowOrganismEvidenceSummary(
  receipt: ChatWorkflowTurnReceipt,
  options: WorkflowOrganismSummaryOptions = {},
): string | undefined {
  const evidence = summarizeWorkflowOrganismEvidence(receipt, {
    ...(options.separator !== undefined ? { separator: options.separator } : {}),
  });
  if (!evidence.available || evidence.summary === undefined) {
    return undefined;
  }
  if (options.prefix === false) {
    return evidence.summary;
  }
  return `${options.prefix ?? "organism:"} ${evidence.summary}`;
}

export function summarizeWorkflowOrganismEvidence(
  receipt: ChatWorkflowTurnReceipt,
  options: Pick<WorkflowOrganismSummaryOptions, "separator"> = {},
): WorkflowOrganismEvidence {
  const taskTree = receipt.execution.taskTree;
  const laneMix = taskTree.laneMix;
  const organCoverage = taskTree.organCoverage;
  const controlPlane = hasOrganismControlPlaneEvidence(receipt);
  const societyEvidence = hasSocietyEvidence(receipt);
  const taskTreeComplete = hasTaskTreeCompletionEvidence(receipt);
  const directEvidenceRequired = (laneMix?.directLaneCount ?? 0) > 0;
  const directEvidence = hasDirectEvidence(receipt, taskTreeComplete);
  const connectorApps = receipt.execution.taskTree.planningContext?.environmentConnectorApps ?? [];
  const connectorAppNodeCount = taskTree.organCoverage?.connectorAppNodeCount ?? 0;
  const connectorAppEvidence = connectorApps.length > 0 || connectorAppNodeCount > 0;
  const preflightAuditIssue = workflowOrganismPreflightAuditIssue(receipt);
  const routes = executionRouteCompleteness(receipt);
  const lanes: WorkflowOrganismEvidenceCompleteness = laneMix === undefined
    ? "missing"
    : laneMix.fullOrganismLaneMix ? "full" : "partial";
  const organs: WorkflowOrganismEvidenceCompleteness = organCoverage === undefined
    ? "missing"
    : organCoverage.fullStackOrganCoverage ? "full" : "partial";
  const hasAnyEvidence = laneMix !== undefined
    || organCoverage !== undefined
    || controlPlane
    || societyEvidence
    || connectorAppEvidence
    || taskTree.executionCapabilities !== undefined
    || preflightAuditIssue !== undefined;
  if (!hasAnyEvidence) {
    return {
      available: false,
      lanes,
      organs,
      routes,
      controlPlane,
      societyEvidence,
      directEvidenceRequired,
      directEvidence,
      taskTreeComplete,
      connectorApps,
      connectorAppNodeCount,
      connectorAppEvidence,
      fullOrganismEvidence: false,
    };
  }
  const separator = options.separator ?? "; ";
  const summary = [
    laneMix === undefined ? undefined : `lanes ${lanes}`,
    organCoverage === undefined ? undefined : `organs ${organs}`,
    `control plane ${controlPlane ? "yes" : "no"}`,
    `society evidence ${societyEvidence ? "yes" : "no"}`,
    taskTree.executionCapabilities !== undefined ? `routes ${routes}` : undefined,
    connectorApps.length > 0 ? `connector apps ${connectorApps.join(",")}` : undefined,
    connectorApps.length === 0 && connectorAppNodeCount > 0 ? `connector apps mapped ${connectorAppNodeCount}` : undefined,
    preflightAuditIssue === undefined ? undefined : "preflight audit no",
  ].filter((part): part is string => part !== undefined).join(separator);
  return {
    available: true,
    summary,
    lanes,
    organs,
    routes,
    controlPlane,
    societyEvidence,
    directEvidenceRequired,
    directEvidence,
    taskTreeComplete,
    connectorApps,
    connectorAppNodeCount,
    connectorAppEvidence,
    fullOrganismEvidence: lanes === "full" &&
      organs === "full" &&
      controlPlane &&
      societyEvidence &&
      (!directEvidenceRequired || directEvidence) &&
      routes !== "partial" &&
      !(taskTree.executionCapabilities !== undefined && routes === "missing") &&
      taskTreeComplete &&
      preflightAuditIssue === undefined,
  };
}

function executionRouteCompleteness(receipt: ChatWorkflowTurnReceipt): WorkflowOrganismEvidenceCompleteness {
  const capabilities = receipt.execution.taskTree.executionCapabilities;
  if (capabilities === undefined) {
    return "missing";
  }
  if (capabilities.routes === undefined) {
    return "missing";
  }
  return workflowTaskTreeDistributionRoutesReady(capabilities) ? "full" : "partial";
}

function hasOrganismControlPlaneEvidence(receipt: ChatWorkflowTurnReceipt): boolean {
  if (receipt.execution.organismStatus?.ok === true) {
    return true;
  }
  const capabilities = receipt.execution.taskTree.planningContext?.environmentCapabilities ?? [];
  if (capabilities.some((capability) => capability === "organism control plane")) {
    return true;
  }
  return (receipt.execution.taskTree.organCoverage?.capabilityMapNodeCount ?? 0) > 0;
}

function hasSocietyEvidence(receipt: ChatWorkflowTurnReceipt): boolean {
  const taskTree = receipt.execution.taskTree;
  const society = receipt.execution.society;
  if (society?.engaged === true) {
    return true;
  }
  if ((receipt.execution.memberTools?.length ?? 0) > 0) {
    return true;
  }
  if ((taskTree.parallelTeamExecutions?.length ?? 0) > 0) {
    return true;
  }
  if ((taskTree.societyStepCount ?? 0) > 0 || (taskTree.elasticStepCount ?? 0) > 0) {
    return true;
  }
  return taskTree.driveComplete === true && (taskTree.laneMix?.societyLaneCount ?? 0) > 0;
}

function hasDirectEvidence(receipt: ChatWorkflowTurnReceipt, taskTreeComplete: boolean): boolean {
  const taskTree = receipt.execution.taskTree;
  if ((taskTree.laneMix?.directLaneCount ?? 0) <= 0) {
    return false;
  }
  if ((taskTree.directStepCount ?? 0) > 0) {
    return true;
  }
  return taskTreeComplete;
}

function hasTaskTreeCompletionEvidence(receipt: ChatWorkflowTurnReceipt): boolean {
  const taskTree = receipt.execution.taskTree;
  if (!taskTree.expected && !taskTree.toolCalled) {
    return false;
  }
  if ((taskTree.mergePendingNodeIds?.length ?? 0) > 0 || (taskTree.mergePendingTaskIds?.length ?? 0) > 0) {
    return false;
  }
  return taskTree.driveComplete === true ||
    taskTree.phase === "complete" ||
    taskTree.stopReason === "complete" ||
    taskTree.stopReason === "drive_complete";
}
