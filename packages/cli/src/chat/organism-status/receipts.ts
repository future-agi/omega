import type { JsonObject, ToolDefinition } from "@omega/core";
import type { ChatMcpServerConfig } from "../config.js";
import {
  chatFlagshipOrgansAvailable,
  resolveChatRuntimeCapabilityManifest,
  type ChatRuntimeCapabilityManifest,
  type ChatRuntimeOrganManifest,
} from "../omega-runtime.js";
import {
  CHAT_ORGANISM_STATUS_TOOL_PROTOCOL,
  type OrganismStatusBackgroundTask,
  type OrganismStatusFlags,
  type OrganismStatusRoutingState,
  type OrganismStatusToolResult,
} from "./types.js";
import { browserDriverStatus, BROWSER_DRIVER_TOOLS } from "../browser-driver-status.js";
import { connectorCatalogStatus } from "../connector-catalog-status.js";
import { omegaStatusOrganInventory } from "../status-organ-catalog.js";
import {
  omegaTaskDistributionInventory,
  type OmegaTaskDistributionInventory,
} from "../task-distribution-catalog.js";
import {
  OMEGA_TASK_TREE_WORKFLOW_CAPABILITY_TOOLS,
  omegaTaskTreeCoreInventory,
} from "../task-tree-core-catalog.js";
import {
  summarizeWorkflowOrganismEvidence,
  workflowOrganismPreflightAuditIssue,
} from "../workflow-organism-summary.js";
import { workflowPlanningContextStatusJson } from "../workflow-planning-context.js";
import {
  workflowTaskTreeContinuationActions,
  workflowTaskTreeToolNextActions,
} from "../workflow-task-tree-continuation-actions.js";
import {
  workflowTaskTreeParallelTeamRouteAction,
  workflowTaskTreeParallelTeamRoutesJson,
} from "../workflow-task-tree-parallel-team-routes.js";
import { workflowTaskTreeParallelTeamExecutionsJson } from "../workflow-task-tree-parallel-team-executions.js";
import {
  CHAT_WORKFLOW_MODE_CONTROL_COMMAND,
  CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER,
} from "../workflow-route-override.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

interface OrganismStatusReceiptInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly model: string;
  readonly providerId: string;
  readonly tools: readonly ToolDefinition[];
  readonly mcpServers: readonly ChatMcpServerConfig[];
  readonly route: OrganismStatusRoutingState;
  readonly taskTreeReceiptCount: number;
  readonly backgroundTasks: readonly OrganismStatusBackgroundTask[];
  readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
  readonly flags: OrganismStatusFlags;
  readonly runtimeManifest?: ChatRuntimeCapabilityManifest;
}

// The forge is on when the runtime offers forge_tool; improve_tool comes only with a forge that can repair
// (RuntimeToolForge.canRepair(): a health ledger, a store and selfHeal), as chat has with a workspace store.
const FORGE_CONTROL = "forge_tool";

export function organismStatusReceipt(input: OrganismStatusReceiptInput): OrganismStatusToolResult {
  const runtimeManifest = input.runtimeManifest ?? resolveChatRuntimeCapabilityManifest(input.tools);
  const names = runtimeToolNames(input.tools, runtimeManifest);
  const legacyFlagshipEnabled = input.flags.flagshipOrgans ?? false;
  const legacyForgeEnabled = input.flags.forgeEnabled
    ?? names.has(FORGE_CONTROL);
  const runtimeOrgans = runtimeManifest?.organs
    ?? legacyRuntimeOrganManifest(legacyFlagshipEnabled, legacyForgeEnabled);
  const flagshipOrgans = chatFlagshipOrgansAvailable(runtimeOrgans);
  const forgeEnabled = runtimeOrgans.toolForgeEngine
    && names.has(FORGE_CONTROL);
  const browser = browserDriverStatus({ toolNames: names });
  const connectors = connectorCatalogStatus({
    configuredServerNames: input.mcpServers.map((server) => server.name),
  });
  const statusInventory = omegaStatusOrganInventory(names);
  const taskTree = omegaTaskTreeCoreInventory(names);
  const lanes = omegaTaskDistributionInventory(names);
  const capabilities = capabilityReadiness(
    names,
    input.flags,
    browser,
    connectors,
    runtimeOrgans,
    runtimeManifest,
  );
  const fullCapabilityVisible = statusInventory.ready
    && taskTree.coreReady
    && lanes.background.available
    && lanes.society.elasticAvailable
    && lanes.direct.available;
  return {
    ok: true,
    protocol: CHAT_ORGANISM_STATUS_TOOL_PROTOCOL,
    capability: "full Omega organism integration status",
    projectId: input.projectId,
    sessionId: input.sessionId,
    workspaceRoot: input.workspaceRoot,
    model: {
      id: input.model,
      providerId: input.providerId,
    },
    organism: {
      fullCapabilityVisible,
      taskTreeCoreReady: taskTree.coreReady,
      statusOrgansReady: statusInventory.ready,
      threeLaneToolsReady: lanes.threeLaneToolsReady,
      missingStatusOrgans: statusInventory.missingStatusOrgans,
      missingCoreTools: taskTree.missingCoreTools,
    },
    route: {
      mode: input.route.mode,
      ...(input.route.override !== undefined ? { override: input.route.override } : {}),
      ...(input.route.societyModeOn !== undefined ? { societyModeOn: input.route.societyModeOn } : {}),
      ...(input.route.societyAutoMode !== undefined ? { societyAutoMode: input.route.societyAutoMode } : {}),
      ...(input.route.societyElasticMode !== undefined ? { societyElasticMode: input.route.societyElasticMode } : {}),
      ...(input.route.preferredOrganismTaskTreeRoute !== undefined ? { preferredOrganismTaskTreeRoute: input.route.preferredOrganismTaskTreeRoute } : {}),
      valid: [...CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER],
      recommended: "elastic",
      recommendedCommand: CHAT_WORKFLOW_MODE_CONTROL_COMMAND,
      setCommand: CHAT_WORKFLOW_MODE_CONTROL_COMMAND,
    },
    lanes: laneReadinessJson(lanes),
    capabilities,
    connectors,
    evidence: latestEvidence({
      ...(input.lastWorkflowReceipt !== undefined ? { receipt: input.lastWorkflowReceipt } : {}),
      taskTreeReceiptCount: input.taskTreeReceiptCount,
      backgroundTasks: input.backgroundTasks,
    }),
    tools: {
      total: names.size,
      statusOrgans: statusInventory.statusOrgans,
      requiredStatusOrgans: statusInventory.requiredStatusOrgans,
      missingStatusOrgans: statusInventory.missingStatusOrgans,
      organismEntrypoints: taskTree.organismEntrypoints,
      distributionTools: lanes.distributionTools,
      driverTools: {
        browser: {
          required: [...BROWSER_DRIVER_TOOLS],
          present: BROWSER_DRIVER_TOOLS.filter((tool) => names.has(tool)),
          missing: BROWSER_DRIVER_TOOLS.filter((tool) => !names.has(tool)),
        },
      },
    },
    flags: {
      setupConfigured: input.flags.setupConfigured ?? "unknown",
      sharedSocietyBrain: input.flags.sharedSocietyBrain ?? "unknown",
      learningEnabled: input.flags.learningEnabled ?? "unknown",
      rsiEnabled: input.flags.rsiEnabled ?? false,
      flagshipOrgans,
      forgeEnabled,
      preactionDeny: input.flags.preactionDeny ?? "unknown",
      fixedSocietyMemberTools: input.flags.fixedSocietyMemberTools ?? lanes.society.fixedAvailable,
      elasticMemberTools: input.flags.elasticMemberTools ?? lanes.society.elasticAvailable,
    },
    commands: {
      now: "/now --json",
      routeLast: "/route last --json",
      workflow: "workflow_status",
      harness: "harness_status",
      society: "society_status",
      framework: "framework_status",
      component: "component_status",
      memory: "memory_status",
      tooling: "tooling_status",
      safety: "safety_status",
      realtime: "realtime_status",
      browser: "/browser --json",
      connectors: "/connect --json",
      runTaskTree: "run_task_tree",
      driveTaskTree: "drive_task_tree",
      scheduleTask: "schedule_task",
    },
    nextActions: nextActions({
      names,
      missingStatusOrgans: statusInventory.missingStatusOrgans,
      taskTreeCoreReady: taskTree.coreReady,
      elasticSocietyReady: lanes.society.elasticAvailable,
      ...(input.lastWorkflowReceipt !== undefined ? { receipt: input.lastWorkflowReceipt } : {}),
    }),
    safety: {
      readOnly: true,
      startsModelTurn: false,
      startsTaskTree: false,
      startsSociety: false,
      startsBackgroundTasks: false,
      mutatesRoute: false,
      mutatesMemory: false,
      readsFiles: false,
      writes: false,
      probesNetwork: false,
    },
  } satisfies OrganismStatusToolResult;
}

function legacyRuntimeOrganManifest(
  flagshipEnabled: boolean,
  forgeEnabled: boolean,
): ChatRuntimeOrganManifest {
  return {
    contextManager: flagshipEnabled,
    metacognition: flagshipEnabled,
    curiosity: flagshipEnabled,
    toolSkill: flagshipEnabled,
    embodiedToolLoop: flagshipEnabled,
    foraging: flagshipEnabled,
    pressure: flagshipEnabled,
    embodiment: flagshipEnabled,
    embodiedCuriosity: flagshipEnabled,
    contextRot: true,
    toolForgeEngine: forgeEnabled,
  };
}

function runtimeToolNames(
  tools: readonly ToolDefinition[],
  manifest: ChatRuntimeCapabilityManifest | undefined,
): Set<string> {
  return new Set([
    ...tools.map((tool) => tool.name),
    ...(manifest?.tools ?? []),
  ]);
}

function laneReadinessJson(lanes: OmegaTaskDistributionInventory): JsonObject {
  return {
    background: {
      available: lanes.background.available,
      tools: [...lanes.background.tools],
    },
    society: {
      available: lanes.society.available,
      fixedAvailable: lanes.society.fixedAvailable,
      elasticAvailable: lanes.society.elasticAvailable,
      tools: [...lanes.society.tools],
    },
    direct: {
      available: lanes.direct.available,
      tools: [...lanes.direct.tools],
    },
  };
}

function capabilityReadiness(
  names: ReadonlySet<string>,
  flags: OrganismStatusFlags,
  browser: JsonObject,
  connectors: JsonObject,
  runtimeOrgans: ChatRuntimeOrganManifest,
  runtimeManifest: ChatRuntimeCapabilityManifest | undefined,
): JsonObject {
  const forgeEnabled = runtimeOrgans.toolForgeEngine
    && names.has(FORGE_CONTROL);
  return {
    workflow: capability(names, OMEGA_TASK_TREE_WORKFLOW_CAPABILITY_TOOLS),
    memory: capability(names, ["memory_status", "remember", "recall"]),
    tooling: capability(names, ["tooling_status", "tool_search"]),
    browser,
    connectors,
    society: {
      ...capability(names, ["society_status", "run_task_tree_elastic", "run_task_tree_society", "delegate_to_society"]),
      sharedBrain: flags.sharedSocietyBrain ?? "unknown",
    },
    harness: capability(names, ["harness_status"]),
    framework: {
      ...capability(names, ["framework_status", "forge_tool", "improve_tool"]),
      manifest: {
        available: runtimeManifest !== undefined,
        protocol: runtimeManifest?.protocol ?? null,
      },
      flagshipOrgans: chatFlagshipOrgansAvailable(runtimeOrgans),
      organs: frameworkOrganStates(runtimeOrgans),
      forgeEnabled,
      rsiEnabled: flags.rsiEnabled ?? false,
    },
    component: capability(names, ["component_status"]),
    realtime: capability(names, ["realtime_status"]),
    safety: capability(names, ["safety_status"]),
  };
}

function capability(names: ReadonlySet<string>, expected: readonly string[]): JsonObject {
  const tools = present(names, expected);
  const missing = expected.filter((name) => !names.has(name));
  return {
    available: missing.length === 0,
    partial: tools.length > 0 && missing.length > 0,
    tools,
    missing,
  };
}

function frameworkOrganStates(organs: ChatRuntimeOrganManifest): JsonObject {
  return {
    contextManager: organs.contextManager,
    metacognition: organs.metacognition,
    curiosity: organs.curiosity,
    toolSkill: organs.toolSkill,
    embodiedToolLoop: organs.embodiedToolLoop,
    foraging: organs.foraging,
    pressure: organs.pressure,
    embodiment: organs.embodiment,
    embodiedCuriosity: organs.embodiedCuriosity,
    contextRot: organs.contextRot,
    toolForgeEngine: organs.toolForgeEngine,
  };
}

function latestEvidence(input: {
  readonly receipt?: ChatWorkflowTurnReceipt;
  readonly taskTreeReceiptCount: number;
  readonly backgroundTasks: readonly OrganismStatusBackgroundTask[];
}): JsonObject {
  const receipt = input.receipt;
  const background = backgroundCounts(input.backgroundTasks);
  if (receipt === undefined) {
    return {
      latestWorkflowReceipt: { available: false },
      taskTreeReceipts: { count: input.taskTreeReceiptCount },
      backgroundTasks: background,
    };
  }
  const taskTree = receipt.execution.taskTree;
  return {
    latestWorkflowReceipt: {
      available: true,
      routeMode: receipt.routeMode,
      source: receipt.source,
      routeControl: receipt.routeControl,
      classifierSignals: receipt.classifier.signalCount,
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
      ...(taskTree.driveStepCount !== undefined ? { driveStepCount: taskTree.driveStepCount } : {}),
      ...(taskTree.directStepCount !== undefined ? { directStepCount: taskTree.directStepCount } : {}),
      ...(taskTree.elasticStepCount !== undefined ? { elasticStepCount: taskTree.elasticStepCount } : {}),
      ...(taskTree.societyStepCount !== undefined ? { societyStepCount: taskTree.societyStepCount } : {}),
      ...(taskTree.driveComplete !== undefined ? { driveComplete: taskTree.driveComplete } : {}),
      laneMix: taskTree.laneMix === undefined
        ? { available: false }
        : {
            available: true,
            backgroundLaneCount: taskTree.laneMix.backgroundLaneCount,
            societyLaneCount: taskTree.laneMix.societyLaneCount,
            directLaneCount: taskTree.laneMix.directLaneCount,
            fullOrganismLaneMix: taskTree.laneMix.fullOrganismLaneMix,
          },
      organCoverage: taskTree.organCoverage === undefined
        ? { available: false }
        : {
            available: true,
            externalResearchNodeCount: taskTree.organCoverage.externalResearchNodeCount,
            runtimeOrganNodeCount: taskTree.organCoverage.runtimeOrganNodeCount,
            capabilityMapNodeCount: taskTree.organCoverage.capabilityMapNodeCount,
            ...(taskTree.organCoverage.connectorAppNodeCount !== undefined ? { connectorAppNodeCount: taskTree.organCoverage.connectorAppNodeCount } : {}),
            fullStackOrganCoverage: taskTree.organCoverage.fullStackOrganCoverage,
          },
      preflightAudit: taskTree.preflightAudit === undefined
        ? { available: false }
        : {
            available: true,
            ...(taskTree.preflightAudit as unknown as JsonObject),
          },
      parallelTeamRoutes: taskTree.parallelTeamRoutes === undefined
        ? { available: false }
        : {
            available: true,
            routes: workflowTaskTreeParallelTeamRoutesJson(taskTree.parallelTeamRoutes),
          },
      parallelTeamExecutions: taskTree.parallelTeamExecutions === undefined
        ? { available: false }
        : {
            available: true,
            executions: workflowTaskTreeParallelTeamExecutionsJson(taskTree.parallelTeamExecutions),
          },
      planningContext: workflowPlanningContextStatusJson(taskTree.planningContext) ?? { available: false },
      continuation: taskTree.continuation === undefined
        ? { available: false }
        : {
            available: true,
            event: taskTree.continuation.event,
            scheduleWhen: taskTree.continuation.scheduleWhen,
            prompt: taskTree.continuation.prompt,
            driveLatest: taskTree.continuation.driveLatest ?? false,
            ...(taskTree.continuation.driveRoute !== undefined ? { driveRoute: taskTree.continuation.driveRoute } : {}),
            ...(taskTree.continuation.driveWaitMs !== undefined ? { driveWaitMs: taskTree.continuation.driveWaitMs } : {}),
            ...(taskTree.continuation.driveMaxSteps !== undefined ? { driveMaxSteps: taskTree.continuation.driveMaxSteps } : {}),
            approvalRequired: taskTree.continuation.approvalRequired,
          },
    },
    society: receipt.execution.society === undefined
      ? { engaged: false }
      : {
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
    taskTreeReceipts: { count: input.taskTreeReceiptCount },
    backgroundTasks: background,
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

function backgroundCounts(tasks: readonly OrganismStatusBackgroundTask[]): JsonObject {
  return {
    total: tasks.length,
    running: tasks.filter((task) => task.status === "running").length,
    done: tasks.filter((task) => task.status === "done").length,
    failed: tasks.filter((task) => task.status === "failed").length,
    waiting: tasks.filter((task) => task.status === "waiting" || task.status === "queued").length,
  };
}

function present(names: ReadonlySet<string>, candidates: readonly string[]): string[] {
  return candidates.filter((name) => names.has(name));
}

function nextActions(input: {
  readonly names: ReadonlySet<string>;
  readonly missingStatusOrgans: readonly string[];
  readonly taskTreeCoreReady: boolean;
  readonly elasticSocietyReady: boolean;
  readonly receipt?: ChatWorkflowTurnReceipt;
}): string[] {
  if (input.missingStatusOrgans.length > 0) {
    return [`Do not claim full Omega organism integration until these status organs are visible: ${input.missingStatusOrgans.join(", ")}.`];
  }
  if (!input.taskTreeCoreReady) {
    return ["Task-tree core tools are incomplete; do not claim autonomous dependency distribution is ready."];
  }
  if (!input.elasticSocietyReady) {
    return ["Elastic society route is not visible; do not claim full Omega organism integration until run_task_tree_elastic is available."];
  }
  const receipt = input.receipt;
  if (receipt === undefined) {
    return input.names.has("run_task_tree")
      ? ["For complex/full-capability work, start with run_task_tree and use workflow_status for the settled receipt."]
      : ["No settled workflow evidence exists yet; stay direct unless task-tree tools become visible."];
  }
  const taskTree = receipt.execution.taskTree;
  const organismEvidence = summarizeWorkflowOrganismEvidence(receipt);
  if (taskTree.continuation !== undefined) {
    return [...workflowTaskTreeContinuationActions({
      continuation: taskTree.continuation,
      hasDriveTaskTree: input.names.has("drive_task_tree"),
      hasScheduleTask: input.names.has("schedule_task"),
    })];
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
    return [...taskTreeToolActions];
  }
  if (isFullOrganismWorkflow(receipt) && organismEvidence.lanes !== "full") {
    return ["Do not claim full organism lane coverage until background, society, and direct lane evidence is present or explicitly out of scope."];
  }
  if (isFullOrganismWorkflow(receipt) && organismEvidence.organs !== "full") {
    return ["Do not claim full-stack Omega organism coverage until external-research and runtime-organ evidence is present or explicitly out of scope."];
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
  if (isFullOrganismWorkflow(receipt) && taskTree.executionCapabilities !== undefined && organismEvidence.routes !== "full") {
    return ["Do not claim full Omega organism execution until background, direct, and at least one society execution route are visible in executionCapabilities."];
  }
  if (isFullOrganismWorkflow(receipt) && !organismEvidence.taskTreeComplete) {
    return ["Do not claim full Omega organism completion until the task tree reports complete and merge review is clear."];
  }
  const preflightAuditIssue = workflowOrganismPreflightAuditIssue(receipt);
  if (isFullOrganismWorkflow(receipt) && preflightAuditIssue !== undefined) {
    return [`Do not claim full Omega organism readiness until organism_status preflight is clean: ${preflightAuditIssue}.`];
  }
  return ["Use organism_status for integration posture, then ground completion claims in workflow_status and task-tree receipts."];
}

function isFullOrganismWorkflow(receipt: ChatWorkflowTurnReceipt): boolean {
  return receipt.routeMode === "organism"
    || receipt.classifier.route === "organism"
    || receipt.execution.suggestedTool === "run_task_tree"
    || receipt.execution.taskTree.expected;
}
