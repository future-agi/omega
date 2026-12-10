import type { JsonObject } from "@omega/core";
import { workflowPlanningContextStatusJson } from "./workflow-planning-context.js";
import { summarizeWorkflowOrganismEvidence } from "./workflow-organism-summary.js";
import { workflowTaskTreeExecutionCapabilitiesJson } from "./workflow-task-tree-execution-capabilities.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export function latestWorkflowStatusBase(receipt: ChatWorkflowTurnReceipt | undefined): JsonObject {
  if (receipt === undefined) {
    return {
      present: false,
    };
  }
  const taskTree = receipt.execution.taskTree;
  const planningContext = workflowPlanningContextStatusJson(taskTree.planningContext);
  return {
    present: true,
    routeMode: receipt.routeMode,
    source: receipt.source,
    classifier: {
      route: receipt.classifier.route,
      signalCount: receipt.classifier.signalCount,
      signals: [...receipt.classifier.signals],
      ...(receipt.classifier.suggestedTool !== undefined ? { suggestedTool: receipt.classifier.suggestedTool } : {}),
    },
    organismEvidence: organismEvidenceJson(receipt),
    ...(receipt.execution.organismStatus !== undefined
      ? { organismStatus: organismStatusJson(receipt.execution.organismStatus) }
      : {}),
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
      laneMix: taskTree.laneMix === undefined
        ? { available: false }
        : {
            available: true,
            nodeCount: taskTree.laneMix.nodeCount,
            backgroundLaneCount: taskTree.laneMix.backgroundLaneCount,
            societyLaneCount: taskTree.laneMix.societyLaneCount,
            directLaneCount: taskTree.laneMix.directLaneCount,
            fullOrganismLaneMix: taskTree.laneMix.fullOrganismLaneMix,
          },
      organCoverage: taskTree.organCoverage === undefined
        ? { available: false }
        : {
            available: true,
            coveredNodeCount: taskTree.organCoverage.coveredNodeCount,
            externalResearchNodeCount: taskTree.organCoverage.externalResearchNodeCount,
            runtimeOrganNodeCount: taskTree.organCoverage.runtimeOrganNodeCount,
            capabilityMapNodeCount: taskTree.organCoverage.capabilityMapNodeCount,
            ...(taskTree.organCoverage.connectorAppNodeCount !== undefined
              ? { connectorAppNodeCount: taskTree.organCoverage.connectorAppNodeCount }
              : {}),
            fullStackOrganCoverage: taskTree.organCoverage.fullStackOrganCoverage,
          },
      preflightAudit: taskTree.preflightAudit === undefined
        ? { available: false }
        : {
            available: true,
            ...(taskTree.preflightAudit as unknown as JsonObject),
          },
      ...(taskTree.executionCapabilities !== undefined
        ? { executionCapabilities: workflowTaskTreeExecutionCapabilitiesJson(taskTree.executionCapabilities) }
        : {}),
      ...(planningContext !== undefined ? { planningContext } : {}),
      continuation: taskTree.continuation === undefined
        ? { available: false }
        : {
            available: true,
            event: taskTree.continuation.event,
            scheduleWhen: taskTree.continuation.scheduleWhen,
            approvalRequired: taskTree.continuation.approvalRequired,
            ...(taskTree.continuation.driveLatest !== undefined ? { driveLatest: taskTree.continuation.driveLatest } : {}),
            ...(taskTree.continuation.driveRoute !== undefined ? { driveRoute: taskTree.continuation.driveRoute } : {}),
            ...(taskTree.continuation.driveWaitMs !== undefined ? { driveWaitMs: taskTree.continuation.driveWaitMs } : {}),
            ...(taskTree.continuation.driveMaxSteps !== undefined ? { driveMaxSteps: taskTree.continuation.driveMaxSteps } : {}),
          },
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

export function workflowReceiptSignals(
  receipt: ChatWorkflowTurnReceipt,
  pattern: RegExp,
  extraSignals: readonly string[] = [],
): string[] {
  const taskTree = receipt.execution.taskTree;
  return [...new Set([
    ...receipt.classifier.signals,
    ...(taskTree.planningContext?.complexitySignals ?? []),
    ...(taskTree.planningContext?.environmentCapabilities ?? []),
    ...(taskTree.planningContext?.environmentConnectorApps ?? []),
    ...workflowExecutionSignals(receipt),
    ...extraSignals,
  ].filter((signal) => matchesSignal(pattern, signal)))];
}

function workflowExecutionSignals(receipt: ChatWorkflowTurnReceipt): readonly string[] {
  const taskTree = receipt.execution.taskTree;
  const capabilities = taskTree.executionCapabilities;
  return [
    receipt.routeMode,
    receipt.classifier.route,
    ...(receipt.classifier.suggestedTool !== undefined ? [receipt.classifier.suggestedTool] : []),
    ...(receipt.execution.suggestedTool !== undefined ? [receipt.execution.suggestedTool] : []),
    ...(receipt.execution.organismStatus?.toolName !== undefined ? [receipt.execution.organismStatus.toolName] : []),
    ...(taskTree.toolName !== undefined ? [taskTree.toolName] : []),
    ...(taskTree.phase !== undefined ? [taskTree.phase] : []),
    ...(taskTree.stopReason !== undefined ? [taskTree.stopReason] : []),
    ...(taskTree.mergeRequestTool !== undefined ? [taskTree.mergeRequestTool] : []),
    ...(taskTree.continuation !== undefined ? continuationSignals(taskTree.continuation) : []),
    ...(taskTree.laneMix !== undefined ? laneMixSignals(taskTree.laneMix) : []),
    ...(taskTree.organCoverage !== undefined ? organCoverageSignals(taskTree.organCoverage) : []),
    ...(capabilities?.coreTools ?? []),
    ...(capabilities?.missingCoreTools ?? []),
    ...(capabilities?.organismEntrypoints ?? []),
    ...(capabilities?.workflowCapabilityTools ?? []),
    ...(capabilities?.distributionTools ?? []),
    ...executionCapabilityRouteSignals(capabilities?.routes),
    ...(receipt.execution.society !== undefined ? societySignals(receipt.execution.society) : []),
    ...(receipt.execution.memberTools ?? []).flatMap((tool) => [
      tool.family,
      `${tool.family}:${tool.toolName}`,
      tool.toolName,
    ]),
  ];
}

function continuationSignals(continuation: NonNullable<ChatWorkflowTurnReceipt["execution"]["taskTree"]["continuation"]>): readonly string[] {
  return [
    "continuation",
    continuation.event,
    continuation.scheduleWhen,
    ...(continuation.driveRoute !== undefined ? [continuation.driveRoute] : []),
  ];
}

function laneMixSignals(laneMix: NonNullable<ChatWorkflowTurnReceipt["execution"]["taskTree"]["laneMix"]>): readonly string[] {
  return [
    ...laneMix.lanes,
    ...(laneMix.backgroundLaneCount > 0 ? ["background", "background lane"] : []),
    ...(laneMix.societyLaneCount > 0 ? ["society", "society lane"] : []),
    ...(laneMix.directLaneCount > 0 ? ["direct", "direct lane"] : []),
    ...(laneMix.fullOrganismLaneMix ? ["full organism lane mix"] : []),
  ];
}

function organCoverageSignals(coverage: NonNullable<ChatWorkflowTurnReceipt["execution"]["taskTree"]["organCoverage"]>): readonly string[] {
  return [
    ...coverage.coveredOrgans,
    ...(coverage.externalResearchNodeCount > 0 ? ["external research"] : []),
    ...(coverage.runtimeOrganNodeCount > 0 ? ["runtime organs"] : []),
    ...(coverage.capabilityMapNodeCount > 0 ? ["capability map"] : []),
    ...((coverage.connectorAppNodeCount ?? 0) > 0 ? ["connector apps"] : []),
    ...(coverage.fullStackOrganCoverage ? ["full stack organ coverage"] : []),
  ];
}

function executionCapabilityRouteSignals(
  routes: NonNullable<ChatWorkflowTurnReceipt["execution"]["taskTree"]["executionCapabilities"]>["routes"] | undefined,
): readonly string[] {
  if (routes === undefined) {
    return [];
  }
  return Object.entries(routes).flatMap(([route, capability]) => {
    if (capability === undefined) {
      return [];
    }
    return [
      route,
      `${route} route`,
      `${route} route ${capability.available ? "available" : "unavailable"}`,
      ...(capability.tools ?? []),
    ];
  });
}

function societySignals(society: NonNullable<ChatWorkflowTurnReceipt["execution"]["society"]>): readonly string[] {
  return [
    "society",
    society.route,
    `${society.route} society`,
    ...(society.engaged ? ["society engaged"] : []),
  ];
}

function matchesSignal(pattern: RegExp, signal: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(signal);
}
