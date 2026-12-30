import type { JsonObject, RunOutput, ToolResult } from "@omega/core";
import type { OrganismWorkflowChoice } from "./organism-workflow-choice.js";
import type { ChatWorkflowRouteOverride } from "./workflow-route-override.js";
import type { SocietyTree } from "../society/contract.js";
import { countSocietyAgentOutcomes } from "../society/fold-tree.js";
import type {
  SocietyCandidateReconciliationReceipt,
  SocietyCandidateResolutionReceipt,
} from "../society/candidate-reconciliation.js";
import type { UsageTotals } from "../society/usage-counter.js";
import type { SocietyParticipantUsage } from "../society/society-usage-ledger.js";
import {
  parseChatWorkflowTurnRouteControl,
  type ChatWorkflowTaskTreeRoute,
  type ChatWorkflowTurnRoute,
  type ChatWorkflowTurnRouteControlMessage,
  type ChatWorkflowTurnRouteSource,
} from "./workflow-turn-route.js";
import {
  parseChatWorkflowTaskTreeContinuationControl,
  type ChatWorkflowTaskTreeContinuationControlMessage,
} from "./workflow-task-tree-continuation-control.js";
import {
  workflowTaskTreeOrganCoverageFromJsonObjects,
  type ChatWorkflowTaskTreeOrganCoverage,
} from "./workflow-organ-coverage.js";
import {
  workflowTaskTreeLaneMixFromJsonObjects,
  type ChatWorkflowTaskTreeLaneMix,
} from "./workflow-lane-mix.js";
import {
  workflowOrganismPreflightAuditFromJsonObjects,
  type ChatWorkflowOrganismPreflightAudit,
} from "./workflow-organism-preflight-audit.js";
import {
  parseOrganismEntryWorkstreamContract,
  type OrganismEntryWorkstreamContract,
} from "./task-tree-planning-intent.js";
import {
  workflowTaskTreeExecutionCapabilitiesFromJsonObjects,
  type ChatWorkflowTaskTreeExecutionCapabilities,
} from "./workflow-task-tree-execution-capabilities.js";
import {
  workflowTaskTreeParallelTeamRoutesFromJsonObjects,
  type ChatWorkflowTaskTreeParallelTeamRoute,
} from "./workflow-task-tree-parallel-team-routes.js";
import {
  workflowTaskTreeParallelTeamExecutionsFromJsonObjects,
  type ChatWorkflowTaskTreeParallelTeamExecution,
} from "./workflow-task-tree-parallel-team-executions.js";

export const CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL = "omega-chat-workflow-turn-receipt/v0" as const;

export interface ChatWorkflowTurnReceipt {
  readonly outputTruncation?: RunOutput["outputTruncation"];
  readonly protocol: typeof CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL;
  readonly routeMode: ChatWorkflowRouteOverride;
  readonly source: ChatWorkflowTurnRouteSource;
  readonly classifier: {
    readonly route: OrganismWorkflowChoice["route"];
    readonly reason: string;
    readonly signalCount: number;
    readonly signals: readonly string[];
    /** Present only when the signals alone would have routed differently (auto-routing is opt-in). */
    readonly signalRoute?: OrganismWorkflowChoice["route"];
    readonly suggestedTool?: string;
  };
  readonly routeControl: boolean;
  readonly taskTreeRoute?: ChatWorkflowTaskTreeRoute;
  readonly workstreamContract?: OrganismEntryWorkstreamContract;
  readonly execution: {
    readonly modelTurn: true;
    readonly suggestedTool?: "run_task_tree" | "drive_task_tree";
    readonly organismStatus?: ChatWorkflowOrganismStatusExecution;
    readonly taskTree: ChatWorkflowTaskTreeExecution;
    readonly mergeReview?: ChatWorkflowMergeReviewExecution;
    readonly society?: ChatWorkflowSocietyExecution;
    readonly memberTools?: readonly ChatWorkflowMemberToolEvidence[];
    readonly candidateReconciliation?: SocietyCandidateReconciliationReceipt;
    readonly candidateResolution?: SocietyCandidateResolutionReceipt;
  };
}

export interface ChatWorkflowOrganismStatusExecution {
  readonly toolCalled: true;
  readonly toolName: "organism_status";
  readonly resultId: string;
  readonly ok: boolean;
  readonly fullCapabilityVisible?: boolean;
  readonly taskTreeCoreReady?: boolean;
  readonly statusOrgansReady?: boolean;
  readonly threeLaneToolsReady?: boolean;
  readonly missingStatusOrgans?: readonly string[];
  readonly missingCoreTools?: readonly string[];
  readonly nextActions?: readonly string[];
}

export interface ChatWorkflowTaskTreeExecution {
  readonly expected: boolean;
  readonly toolCalled: boolean;
  readonly toolName?: ChatWorkflowTaskTreeToolName;
  readonly resultId?: string;
  readonly ok?: boolean;
  /**
   * OMEGA-QA-038 — the tool call was REFUSED at the approval gate, so the plan never executed. Kept
   * apart from a plain `ok:false` because the two need different words: a declined action is the
   * user's decision and is terminal, a failure is something that went wrong. The durable record
   * carries it so a resumed session and a receipt reader see the same terminal outcome the transcript
   * showed, which is exactly what "saved only an echo of the original request" was missing.
   */
  readonly declined?: true;
  readonly phase?: string;
  readonly stopReason?: string;
  readonly dispatchStartedCount?: number;
  readonly driveStepCount?: number;
  readonly directStepCount?: number;
  readonly societyStepCount?: number;
  readonly elasticStepCount?: number;
  readonly driveComplete?: boolean;
  readonly mergePendingNodeIds?: readonly string[];
  readonly mergePendingTaskIds?: readonly string[];
  readonly mergeRequestTool?: "request_background_merge";
  readonly laneMix?: ChatWorkflowTaskTreeLaneMix;
  readonly organCoverage?: ChatWorkflowTaskTreeOrganCoverage;
  readonly preflightAudit?: ChatWorkflowOrganismPreflightAudit;
  readonly executionCapabilities?: ChatWorkflowTaskTreeExecutionCapabilities;
  readonly parallelTeamRoutes?: readonly ChatWorkflowTaskTreeParallelTeamRoute[];
  readonly parallelTeamExecutions?: readonly ChatWorkflowTaskTreeParallelTeamExecution[];
  readonly planningContext?: ChatWorkflowTaskTreePlanningContext;
  readonly continuation?: ChatWorkflowTaskTreeContinuation;
  readonly nextActions?: readonly string[];
}

type ChatWorkflowTaskTreeToolName =
  | "run_task_tree"
  | "dispatch_task_tree"
  | "advance_task_tree"
  | "drive_task_tree"
  | "inspect_task_tree"
  | "run_task_tree_direct"
  | "run_task_tree_society"
  | "run_task_tree_elastic";

export interface ChatWorkflowTaskTreePlanningContext {
  readonly planningIntent?: string;
  readonly complexitySignalCount: number;
  readonly complexitySignals: readonly string[];
  readonly environmentSnapshotPresent: boolean;
  readonly environmentSnapshotChars?: number;
  readonly environmentCapabilities?: readonly string[];
  readonly environmentConnectorApps?: readonly string[];
  readonly workstreamContract?: OrganismEntryWorkstreamContract;
}

export interface ChatWorkflowTaskTreeContinuation {
  readonly event: string;
  readonly scheduleWhen: string;
  readonly prompt: string;
  readonly approvalRequired: boolean;
  readonly driveLatest?: boolean;
  readonly driveRoute?: string;
  readonly driveWaitMs?: number;
  readonly driveMaxSteps?: number;
}

export interface ChatWorkflowMergeReviewExecution {
  readonly requested: boolean;
  readonly toolCalled: boolean;
  readonly toolName?: "request_background_merge";
  readonly resultId?: string;
  readonly ok?: boolean;
  readonly taskId?: string;
  readonly artifactId?: string;
  readonly mode?: string;
  readonly mergeCommand?: string;
}

export interface ChatWorkflowMemberToolEvidence {
  readonly family: "elastic" | "society";
  readonly toolName: string;
  readonly resultId: string;
  readonly ok: boolean;
  readonly unitId?: string;
  readonly memberId?: string;
  readonly subtaskId?: string;
  readonly task?: string;
  /** Observation times, not physical tool-body duration; old receipts may have neither. */
  readonly plannedAtMs?: number;
  readonly settledAtMs?: number;
  readonly executionStatus?: "succeeded" | "failed" | "skipped";
  readonly skippedReason?: string;
  readonly error?: string;
}

export interface ChatWorkflowSocietyExecution {
  readonly expected: boolean;
  readonly engaged: boolean;
  readonly route: "fixed" | "elastic";
  readonly autoReason?: string;
  readonly nodeCount: number;
  readonly totalAgents: number;
  readonly totalTools: number;
  readonly finalTextChars: number;
  /** Members whose last run failed or timed out; absent when none did. */
  readonly failedAgents?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** The same tokens per participant and kind (SOC-S2): `planner`, each member, `synthesizer`. */
  readonly members?: readonly SocietyParticipantUsage[];
}

export function buildChatWorkflowTurnReceipt(input: {
  readonly choice: OrganismWorkflowChoice;
  readonly route: ChatWorkflowTurnRoute;
  readonly routeControl?: ChatWorkflowTurnRouteControlMessage | ChatWorkflowTaskTreeContinuationControlMessage;
  readonly run: Pick<RunOutput, "toolResults" | "outputTruncation">;
  readonly candidateReconciliation?: SocietyCandidateReconciliationReceipt;
  readonly candidateResolution?: SocietyCandidateResolutionReceipt;
  /** The team that ran earlier in this turn, when this receipt is for the direct pass that followed it. */
  readonly society?: ChatWorkflowSocietyExecution;
}): ChatWorkflowTurnReceipt {
  const runControl = input.routeControl !== undefined
    ? parseChatWorkflowTurnRouteControl(input.routeControl.content)
    : undefined;
  const continuationControl = input.routeControl !== undefined
    ? parseChatWorkflowTaskTreeContinuationControl(input.routeControl.content)
    : undefined;
  const control = runControl ?? continuationControl;
  const taskTreeExpected = control !== undefined;
  const organismStatus = organismStatusExecution(input.run.toolResults);
  const taskTree = taskTreeExecution(input.run.toolResults, taskTreeExpected);
  const mergeReview = mergeReviewExecution(input.run.toolResults);
  const memberTools = memberToolEvidence(input.run.toolResults);
  return {
    ...(input.run.outputTruncation !== undefined ? { outputTruncation: input.run.outputTruncation } : {}),
    protocol: CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL,
    routeMode: input.route.routeMode,
    source: input.route.source,
    classifier: {
      route: input.choice.route,
      reason: input.choice.reason,
      signalCount: input.choice.signalCount,
      signals: input.choice.signals.map((signal) => signal.label),
      ...classifierSignalRoute(input.choice),
      ...(input.choice.suggestedTool !== undefined ? { suggestedTool: input.choice.suggestedTool } : {}),
    },
    routeControl: control !== undefined,
    ...(runControl !== undefined ? { taskTreeRoute: runControl.taskTreeRoute } : {}),
    ...(runControl?.workstreamContract !== undefined ? { workstreamContract: runControl.workstreamContract } : {}),
    execution: {
      modelTurn: true,
      ...(control !== undefined ? { suggestedTool: control.suggestedTool } : {}),
      ...(organismStatus !== undefined ? { organismStatus } : {}),
      taskTree,
      ...(input.society !== undefined ? { society: input.society } : {}),
      ...(mergeReview !== undefined ? { mergeReview } : {}),
      ...(memberTools.length > 0 ? { memberTools } : {}),
      ...(input.candidateReconciliation !== undefined
        ? { candidateReconciliation: input.candidateReconciliation }
        : {}),
      ...(input.candidateResolution !== undefined
        ? { candidateResolution: input.candidateResolution }
        : {}),
    },
  };
}

export function buildChatWorkflowSocietyTurnReceipt(input: {
  readonly choice: OrganismWorkflowChoice;
  readonly route: ChatWorkflowTurnRoute;
  readonly societyRoute: "fixed" | "elastic";
  readonly autoReason?: string;
  readonly tree: SocietyTree;
  readonly text: string;
  readonly usage: UsageTotals;
  /** Per-participant usage from the society turn's ledger. */
  readonly members?: readonly SocietyParticipantUsage[];
  readonly memberToolResults?: readonly ToolResult[];
  readonly candidateReconciliation?: SocietyCandidateReconciliationReceipt;
  readonly candidateResolution?: SocietyCandidateResolutionReceipt;
}): ChatWorkflowTurnReceipt {
  const memberTools = memberToolEvidence(input.memberToolResults ?? []);
  const failedAgents = countSocietyAgentOutcomes(input.tree).failed;
  return {
    protocol: CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL,
    routeMode: input.route.routeMode,
    source: input.route.source,
    classifier: {
      route: input.choice.route,
      reason: input.choice.reason,
      signalCount: input.choice.signalCount,
      signals: input.choice.signals.map((signal) => signal.label),
      ...classifierSignalRoute(input.choice),
      ...(input.choice.suggestedTool !== undefined ? { suggestedTool: input.choice.suggestedTool } : {}),
    },
    routeControl: false,
    execution: {
      modelTurn: true,
      taskTree: {
        expected: false,
        toolCalled: false,
      },
      society: {
        expected: true,
        engaged: true,
        route: input.societyRoute,
        ...(input.autoReason !== undefined ? { autoReason: input.autoReason } : {}),
        nodeCount: input.tree.nodes.size,
        totalAgents: input.tree.totalAgents,
        totalTools: input.tree.totalTools,
        finalTextChars: input.text.length,
        ...(failedAgents > 0 ? { failedAgents } : {}),
        ...(input.usage.inputTokens !== undefined ? { inputTokens: input.usage.inputTokens } : {}),
        ...(input.usage.outputTokens !== undefined ? { outputTokens: input.usage.outputTokens } : {}),
        ...(input.members !== undefined && input.members.length > 0 ? { members: input.members.map((entry) => ({ ...entry })) } : {}),
      },
      ...(memberTools.length > 0 ? { memberTools } : {}),
      ...(input.candidateReconciliation !== undefined
        ? { candidateReconciliation: input.candidateReconciliation }
        : {}),
      ...(input.candidateResolution !== undefined
        ? { candidateResolution: input.candidateResolution }
        : {}),
    },
  };
}

function classifierSignalRoute(choice: OrganismWorkflowChoice): { readonly signalRoute?: OrganismWorkflowChoice["route"] } {
  return choice.signalRoute !== undefined && choice.signalRoute !== choice.route
    ? { signalRoute: choice.signalRoute }
    : {};
}

function organismStatusExecution(toolResults: readonly ToolResult[]): ChatWorkflowOrganismStatusExecution | undefined {
  const result = latestOrganismStatusToolResult(toolResults);
  if (result === undefined) {
    return undefined;
  }
  const content = isJsonObjectValue(result.content) ? result.content : {};
  const organism = jsonObjectField(content, "organism");
  const optional: {
    fullCapabilityVisible?: boolean;
    taskTreeCoreReady?: boolean;
    statusOrgansReady?: boolean;
    threeLaneToolsReady?: boolean;
    missingStatusOrgans?: readonly string[];
    missingCoreTools?: readonly string[];
    nextActions?: readonly string[];
  } = {};
  const fullCapabilityVisible = booleanField(organism, "fullCapabilityVisible");
  if (fullCapabilityVisible !== undefined) {
    optional.fullCapabilityVisible = fullCapabilityVisible;
  }
  const taskTreeCoreReady = booleanField(organism, "taskTreeCoreReady");
  if (taskTreeCoreReady !== undefined) {
    optional.taskTreeCoreReady = taskTreeCoreReady;
  }
  const statusOrgansReady = booleanField(organism, "statusOrgansReady");
  if (statusOrgansReady !== undefined) {
    optional.statusOrgansReady = statusOrgansReady;
  }
  const threeLaneToolsReady = booleanField(organism, "threeLaneToolsReady");
  if (threeLaneToolsReady !== undefined) {
    optional.threeLaneToolsReady = threeLaneToolsReady;
  }
  const missingStatusOrgans = stringArrayField(organism, "missingStatusOrgans");
  if (missingStatusOrgans.length > 0) {
    optional.missingStatusOrgans = missingStatusOrgans;
  }
  const missingCoreTools = stringArrayField(organism, "missingCoreTools");
  if (missingCoreTools.length > 0) {
    optional.missingCoreTools = missingCoreTools;
  }
  const nextActions = stringArrayField(content, "nextActions");
  if (nextActions.length > 0) {
    optional.nextActions = nextActions;
  }
  return {
    toolCalled: true,
    toolName: "organism_status",
    resultId: result.id,
    ok: result.ok !== false,
    ...optional,
  };
}

function latestOrganismStatusToolResult(toolResults: readonly ToolResult[]): (ToolResult & { readonly name: "organism_status" }) | undefined {
  return [...toolResults]
    .reverse()
    .find((candidate): candidate is ToolResult & { readonly name: "organism_status" } =>
      candidate.name === "organism_status"
    );
}

function taskTreeExecution(
  toolResults: readonly ToolResult[],
  expected: boolean,
): ChatWorkflowTaskTreeExecution {
  const taskTreeResults = taskTreeToolResults(toolResults);
  const result = taskTreeResults.at(-1);
  if (result === undefined) {
    return {
      expected,
      toolCalled: false,
    };
  }
  const content = isJsonObjectValue(result.content) ? result.content : {};
  const dispatch = result.name === "dispatch_task_tree"
    ? content
    : jsonObjectField(content, "dispatch");
  const drive = jsonObjectField(content, "drive");
  const initialStatus = jsonObjectField(drive, "initialStatus");
  const topLevelInitialStatus = jsonObjectField(content, "initialStatus");
  const finalStatus = jsonObjectField(drive, "finalStatus");
  const topLevelFinalStatus = jsonObjectField(content, "finalStatus");
  const finalStatusForMerge = Object.keys(finalStatus).length > 0 ? finalStatus : topLevelFinalStatus;
  const phase = stringField(content, "phase") ?? taskTreeModePhase(result.name, content);
  const stopReason = stringField(content, "stopReason");
  const dispatchStartedCount = numberField(dispatch, "startedCount");
  const driveStepCount = numberField(drive, "stepCount") ?? numberField(content, "stepCount");
  const directStepCount = driveStepNodeLaneCount([drive, content], "direct") +
    advanceTaskTreeExecutionCount(taskTreeResults, "direct") +
    lowerLevelTaskTreeExecutionCount(taskTreeResults, "run_task_tree_direct");
  const societyStepCount = driveStepPhaseCount([drive, content], "society") +
    advanceTaskTreeExecutionCount(taskTreeResults, "society") +
    lowerLevelTaskTreeExecutionCount(taskTreeResults, "run_task_tree_society");
  const elasticStepCount = driveStepPhaseCount([drive, content], "elastic") +
    advanceTaskTreeExecutionCount(taskTreeResults, "elastic") +
    lowerLevelTaskTreeExecutionCount(taskTreeResults, "run_task_tree_elastic");
  const driveComplete = booleanField(finalStatus, "complete") ?? booleanField(topLevelFinalStatus, "complete") ?? booleanField(content, "complete");
  const mergePendingNodeIds = stringArrayField(finalStatusForMerge, "mergePending");
  const mergePendingTaskIds = mergePendingTaskIdsField(finalStatusForMerge);
  const laneMix = laneMixField(dispatch, finalStatus, topLevelFinalStatus, content);
  const organCoverage = organCoverageField(dispatch, finalStatus, topLevelFinalStatus, content);
  const preflightAudit = preflightAuditField(dispatch, drive, finalStatus, topLevelFinalStatus, content);
  const executionCapabilities = executionCapabilitiesField(finalStatus, topLevelFinalStatus, content, drive);
  const parallelTeamRoutes = parallelTeamRoutesField(initialStatus, topLevelInitialStatus, finalStatus, topLevelFinalStatus, content, dispatch);
  const parallelTeamExecutions = parallelTeamExecutionsField(taskTreeResults);
  const planningContext = planningContextField(content, dispatch);
  const continuation = continuationField(content);
  const nextActions = stringArrayField(content, "nextActions");
  // OMEGA-QA-038 — `rejectedToolResult` (core) is the ONE shape an approval decline takes:
  // `ok:false` plus `content.approval === "rejected"`. Reading the shape rather than the reason
  // string keeps this independent of the gate's wording.
  const declined = result.ok === false && stringField(content, "approval") === "rejected";
  return {
    expected,
    toolCalled: true,
    toolName: result.name,
    resultId: result.id,
    // Core marks any non-throwing tool call ok; the task-tree tools report their own failure (a
    // drive_step_failed run, a runtime that was not ready) as `content.ok: false`. Reading only the
    // ToolResult flag rendered a failed tree as "in progress · /task-tree --json".
    ok: result.ok && content.ok !== false,
    ...(declined ? { declined: true as const } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(dispatchStartedCount !== undefined ? { dispatchStartedCount } : {}),
    ...(driveStepCount !== undefined ? { driveStepCount } : {}),
    ...(directStepCount > 0 ? { directStepCount } : {}),
    ...(societyStepCount > 0 ? { societyStepCount } : {}),
    ...(elasticStepCount > 0 ? { elasticStepCount } : {}),
    ...(driveComplete !== undefined ? { driveComplete } : {}),
    ...(mergePendingNodeIds.length > 0 ? { mergePendingNodeIds } : {}),
    ...(mergePendingTaskIds.length > 0 ? { mergePendingTaskIds, mergeRequestTool: "request_background_merge" as const } : {}),
    ...(laneMix !== undefined ? { laneMix } : {}),
    ...(organCoverage !== undefined ? { organCoverage } : {}),
    ...(preflightAudit !== undefined ? { preflightAudit } : {}),
    ...(executionCapabilities !== undefined ? { executionCapabilities } : {}),
    ...(parallelTeamRoutes !== undefined ? { parallelTeamRoutes } : {}),
    ...(parallelTeamExecutions !== undefined ? { parallelTeamExecutions } : {}),
    ...(planningContext !== undefined ? { planningContext } : {}),
    ...(continuation !== undefined ? { continuation } : {}),
    ...(nextActions.length > 0 ? { nextActions } : {}),
  };
}

function taskTreeToolResults(toolResults: readonly ToolResult[]): readonly (ToolResult & { readonly name: ChatWorkflowTaskTreeToolName })[] {
  return toolResults.filter((candidate): candidate is ToolResult & { readonly name: ChatWorkflowTaskTreeToolName } =>
    (candidate.name === "run_task_tree" && !isHandedBack(candidate.content)) ||
    candidate.name === "dispatch_task_tree" ||
    candidate.name === "advance_task_tree" ||
    candidate.name === "drive_task_tree" ||
    candidate.name === "inspect_task_tree" ||
    candidate.name === "run_task_tree_direct" ||
    candidate.name === "run_task_tree_society" ||
    candidate.name === "run_task_tree_elastic"
  );
}

function taskTreeModePhase(name: ChatWorkflowTaskTreeToolName, content: JsonObject): string | undefined {
  if (
    name === "dispatch_task_tree" ||
    name === "advance_task_tree" ||
    name === "drive_task_tree" ||
    name === "inspect_task_tree" ||
    name === "run_task_tree_direct" ||
    name === "run_task_tree_society" ||
    name === "run_task_tree_elastic"
  ) {
    return stringField(content, "mode");
  }
  return undefined;
}

function lowerLevelTaskTreeExecutionCount(
  results: readonly (ToolResult & { readonly name: ChatWorkflowTaskTreeToolName })[],
  name: Extract<ChatWorkflowTaskTreeToolName, "run_task_tree_direct" | "run_task_tree_society" | "run_task_tree_elastic">,
): number {
  return results.filter((result) =>
    result.name === name &&
    result.ok !== false &&
    isJsonObjectValue(result.content) &&
    booleanField(result.content, "executes") === true
  ).length;
}

function advanceTaskTreeExecutionCount(
  results: readonly (ToolResult & { readonly name: ChatWorkflowTaskTreeToolName })[],
  phase: "direct" | "society" | "elastic",
): number {
  return results.filter((result) =>
    result.name === "advance_task_tree" &&
    result.ok !== false &&
    isJsonObjectValue(result.content) &&
    booleanField(result.content, "executes") === true &&
    stringField(result.content, "phase") === phase
  ).length;
}

function mergeReviewExecution(toolResults: readonly ToolResult[]): ChatWorkflowMergeReviewExecution | undefined {
  const result = latestMergeReviewToolResult(toolResults);
  if (result === undefined) {
    return undefined;
  }
  const content = isJsonObjectValue(result.content) ? result.content : {};
  const taskId = stringField(content, "taskId");
  const artifactId = stringField(content, "artifactId");
  const mode = stringField(content, "mode");
  const mergeCommand = stringField(content, "mergeCommand");
  return {
    requested: true,
    toolCalled: true,
    toolName: "request_background_merge",
    resultId: result.id,
    ok: result.ok,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(artifactId !== undefined ? { artifactId } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(mergeCommand !== undefined ? { mergeCommand } : {}),
  };
}

function latestMergeReviewToolResult(toolResults: readonly ToolResult[]): (ToolResult & { readonly name: "request_background_merge" }) | undefined {
  return [...toolResults]
    .reverse()
    .find((candidate): candidate is ToolResult & { readonly name: "request_background_merge" } =>
      candidate.name === "request_background_merge"
    );
}

function memberToolEvidence(toolResults: readonly ToolResult[]): readonly ChatWorkflowMemberToolEvidence[] {
  const byResultId = new Set<string>();
  const evidence: ChatWorkflowMemberToolEvidence[] = [];
  for (const result of toolResults) {
    const next = memberToolEvidenceFromResult(result);
    if (next === undefined || byResultId.has(next.resultId)) {
      continue;
    }
    byResultId.add(next.resultId);
    evidence.push(next);
  }
  return evidence;
}

function memberToolDiagnostics(result: ToolResult): Partial<ChatWorkflowMemberToolEvidence> {
  const metadata = result.metadata ?? {};
  const observation = jsonObjectField(metadata, "societyMemberObservation");
  const plannedAt = numberField(observation, "plannedAtMs");
  const settledAt = numberField(observation, "settledAtMs");
  const plannedAtMs = plannedAt !== undefined && Number.isSafeInteger(plannedAt) && plannedAt >= 0 ? plannedAt : undefined;
  const settledAtMs = settledAt !== undefined && Number.isSafeInteger(settledAt) && settledAt >= 0 ? settledAt : undefined;
  const skippedReason = metadata["runtimeToolCallBudgetDenied"] === true ? "tool_budget_exhausted"
    : metadata["runtimeFinalizationToolCallDenied"] === true ? "final_response_only"
    : metadata["runtimeToolDenied"] === true ? "tool_not_allowed"
    : metadata["providerToolResultMediaDenied"] === true ? "unsupported_tool_result_media"
    : metadata["preActionDenied"] === true ? "pre_action_denied"
    // A call of a turn the provider declined or cut at its output limit: recorded, never run.
    : metadata["runtimeNotRun"] === "provider_declined" ? "provider_declined"
    : metadata["runtimeNotRun"] === "output_limit_stop" ? "output_limit_stop" : undefined;
  // Historical records without observations remain unknown; do not backfill invented timings/status.
  if (plannedAtMs === undefined && settledAtMs === undefined && skippedReason === undefined && result.error === undefined) return {};
  return {
    ...(plannedAtMs !== undefined ? { plannedAtMs } : {}),
    ...(settledAtMs !== undefined ? { settledAtMs } : {}),
    executionStatus: skippedReason !== undefined ? "skipped" : result.ok ? "succeeded" : "failed",
    ...(skippedReason !== undefined ? { skippedReason } : {}),
    ...(result.error !== undefined ? { error: result.error.slice(0, 1_200) } : {}),
  };
}

function memberToolEvidenceFromResult(result: ToolResult): ChatWorkflowMemberToolEvidence | undefined {
  if (result.name.startsWith("elastic:")) {
    const content = isJsonObjectValue(result.content) ? result.content : {};
    const toolName = stringField(content, "tool") ?? result.name.slice("elastic:".length);
    const unitId = stringField(content, "unitId");
    const task = stringField(content, "subtask");
    return {
      family: "elastic",
      toolName,
      resultId: result.id,
      ok: result.ok !== false,
      ...memberToolDiagnostics(result),
      ...(unitId !== undefined ? { unitId } : {}),
      ...(task !== undefined ? { task } : {}),
    };
  }
  if (result.name.startsWith("society:")) {
    const content = isJsonObjectValue(result.content) ? result.content : {};
    const toolName = stringField(content, "tool") ?? result.name.slice("society:".length);
    const memberId = stringField(content, "memberId");
    const subtaskId = stringField(content, "subtaskId");
    const task = stringField(content, "objective");
    return {
      family: "society",
      toolName,
      resultId: result.id,
      ok: result.ok !== false,
      ...memberToolDiagnostics(result),
      ...(memberId !== undefined ? { memberId } : {}),
      ...(subtaskId !== undefined ? { subtaskId } : {}),
      ...(task !== undefined ? { task } : {}),
    };
  }
  return undefined;
}

function isJsonObjectValue(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonObjectField(value: JsonObject, key: string): JsonObject {
  const field = value[key];
  return isJsonObjectValue(field) ? field : {};
}

function stringField(value: JsonObject, key: string): string | undefined {
  const field = value[key];
  return typeof field === "string" && field.trim().length > 0 ? field : undefined;
}

function numberField(value: JsonObject, key: string): number | undefined {
  const field = value[key];
  return typeof field === "number" && Number.isFinite(field) ? field : undefined;
}

function booleanField(value: JsonObject, key: string): boolean | undefined {
  const field = value[key];
  return typeof field === "boolean" ? field : undefined;
}

function driveStepPhaseCount(values: readonly JsonObject[], phase: "society" | "elastic"): number {
  return values.reduce((count, value) => count + driveStepPhaseCountFrom(value, phase), 0);
}

function driveStepPhaseCountFrom(value: JsonObject, phase: "society" | "elastic"): number {
  const steps = value.steps;
  if (!Array.isArray(steps)) {
    return 0;
  }
  return steps.filter((step) => isJsonObjectValue(step) && step.phase === phase).length;
}

function driveStepNodeLaneCount(values: readonly JsonObject[], lane: "direct"): number {
  return values.reduce((count, value) => count + driveStepNodeLaneCountFrom(value, lane), 0);
}

function driveStepNodeLaneCountFrom(value: JsonObject, lane: "direct"): number {
  const steps = value.steps;
  if (!Array.isArray(steps)) {
    return 0;
  }
  return steps.filter((step) => isJsonObjectValue(step) && driveStepNodeLane(step) === lane).length;
}

function driveStepNodeLane(step: JsonObject): string | undefined {
  const node = jsonObjectField(step, "node");
  const result = jsonObjectField(step, "result");
  const resultNode = jsonObjectField(result, "node");
  const nestedResult = jsonObjectField(result, "result");
  const nestedNode = jsonObjectField(nestedResult, "node");
  return stringField(nestedNode, "lane") ??
    stringField(resultNode, "lane") ??
    stringField(node, "lane");
}

function stringArrayField(value: JsonObject, key: string): readonly string[] {
  const field = value[key];
  if (!Array.isArray(field)) {
    return [];
  }
  return field.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

function mergePendingTaskIdsField(value: JsonObject): readonly string[] {
  const explicit = stringArrayField(value, "mergePendingTasks");
  if (explicit.length > 0) {
    return explicit;
  }
  const nodes = value.nodes;
  if (!Array.isArray(nodes)) {
    return [];
  }
  return nodes.flatMap((node) => {
    if (!isJsonObjectValue(node) || node.state !== "merge_pending") {
      return [];
    }
    const taskId = stringField(node, "taskId");
    return taskId !== undefined ? [taskId] : [];
  });
}

function continuationField(content: JsonObject): ChatWorkflowTaskTreeContinuation | undefined {
  const hint = jsonObjectField(content, "continuationHint");
  const scheduleTask = jsonObjectField(hint, "scheduleTask");
  const scheduleInput = jsonObjectField(scheduleTask, "input");
  const driveTaskTree = jsonObjectField(hint, "driveTaskTree");
  const driveInput = jsonObjectField(driveTaskTree, "input");
  const event = stringField(hint, "event");
  const scheduleWhen = stringField(scheduleInput, "when");
  const prompt = stringField(scheduleInput, "prompt") ?? stringField(hint, "prompt");
  if (event === undefined || scheduleWhen === undefined || prompt === undefined) {
    return undefined;
  }
  const driveLatest = booleanField(driveInput, "latest");
  const driveRoute = stringField(driveInput, "route");
  const driveWaitMs = numberField(driveInput, "waitMs");
  const driveMaxSteps = numberField(driveInput, "maxSteps");
  return {
    event,
    scheduleWhen,
    prompt,
    approvalRequired: booleanField(scheduleTask, "approvalRequired") === true,
    ...(driveLatest !== undefined ? { driveLatest } : {}),
    ...(driveRoute !== undefined ? { driveRoute } : {}),
    ...(driveWaitMs !== undefined ? { driveWaitMs } : {}),
    ...(driveMaxSteps !== undefined ? { driveMaxSteps } : {}),
  };
}

function laneMixField(
  dispatch: JsonObject,
  finalStatus: JsonObject,
  topLevelFinalStatus: JsonObject,
  content: JsonObject,
): ChatWorkflowTaskTreeLaneMix | undefined {
  return workflowTaskTreeLaneMixFromJsonObjects([
    finalStatus,
    topLevelFinalStatus,
    dispatch,
    content,
  ]);
}

function organCoverageField(
  dispatch: JsonObject,
  finalStatus: JsonObject,
  topLevelFinalStatus: JsonObject,
  content: JsonObject,
): ChatWorkflowTaskTreeOrganCoverage | undefined {
  return workflowTaskTreeOrganCoverageFromJsonObjects([
    finalStatus,
    topLevelFinalStatus,
    dispatch,
    content,
  ]);
}

function preflightAuditField(
  dispatch: JsonObject,
  drive: JsonObject,
  finalStatus: JsonObject,
  topLevelFinalStatus: JsonObject,
  content: JsonObject,
): ChatWorkflowOrganismPreflightAudit | undefined {
  return workflowOrganismPreflightAuditFromJsonObjects([
    finalStatus,
    topLevelFinalStatus,
    drive,
    dispatch,
    content,
  ]);
}

function executionCapabilitiesField(
  finalStatus: JsonObject,
  topLevelFinalStatus: JsonObject,
  content: JsonObject,
  drive: JsonObject,
): ChatWorkflowTaskTreeExecutionCapabilities | undefined {
  return workflowTaskTreeExecutionCapabilitiesFromJsonObjects([
    finalStatus,
    topLevelFinalStatus,
    content,
    drive,
  ]);
}

function parallelTeamRoutesField(
  initialStatus: JsonObject,
  topLevelInitialStatus: JsonObject,
  finalStatus: JsonObject,
  topLevelFinalStatus: JsonObject,
  content: JsonObject,
  dispatch: JsonObject,
): readonly ChatWorkflowTaskTreeParallelTeamRoute[] | undefined {
  return workflowTaskTreeParallelTeamRoutesFromJsonObjects([
    finalStatus,
    topLevelFinalStatus,
    content,
    initialStatus,
    topLevelInitialStatus,
    dispatch,
  ]);
}

function parallelTeamExecutionsField(
  results: readonly (ToolResult & { readonly name: ChatWorkflowTaskTreeToolName })[],
): readonly ChatWorkflowTaskTreeParallelTeamExecution[] | undefined {
  const values = results
    .map((result) => result.content)
    .filter((content): content is JsonObject => isJsonObjectValue(content));
  return workflowTaskTreeParallelTeamExecutionsFromJsonObjects(values);
}

function planningContextField(content: JsonObject, dispatch: JsonObject): ChatWorkflowTaskTreePlanningContext | undefined {
  const context = Object.keys(dispatch).length > 0
    ? jsonObjectField(dispatch, "planningContext")
    : jsonObjectField(content, "planningContext");
  if (Object.keys(context).length === 0) {
    return undefined;
  }
  const planningIntent = stringField(context, "planningIntent");
  const complexitySignals = stringArrayField(context, "complexitySignals");
  const environmentSnapshot = stringField(context, "environmentSnapshot");
  const workstreamContract = parseOrganismEntryWorkstreamContract(jsonObjectField(context, "workstreamContract"));
  if (
    planningIntent === undefined &&
    complexitySignals.length === 0 &&
    environmentSnapshot === undefined &&
    workstreamContract === undefined
  ) {
    return undefined;
  }
  const environmentCapabilities = environmentSnapshot !== undefined
    ? environmentCapabilityLabels(environmentSnapshot)
    : [];
  const environmentConnectorApps = environmentSnapshot !== undefined
    ? environmentConnectorAppLabels(environmentSnapshot)
    : [];
  return {
    ...(planningIntent !== undefined ? { planningIntent } : {}),
    complexitySignalCount: complexitySignals.length,
    complexitySignals,
    environmentSnapshotPresent: environmentSnapshot !== undefined,
    ...(environmentSnapshot !== undefined ? { environmentSnapshotChars: environmentSnapshot.length } : {}),
    ...(environmentCapabilities.length > 0 ? { environmentCapabilities } : {}),
    ...(environmentConnectorApps.length > 0 ? { environmentConnectorApps } : {}),
    ...(workstreamContract !== undefined ? { workstreamContract } : {}),
  };
}

function environmentCapabilityLabels(snapshot: string): readonly string[] {
  const labels: string[] = [];
  for (const line of snapshot.split(/\r?\n/u)) {
    const match = /^-\s*([^:]+):/u.exec(line.trim());
    if (match?.[1] !== undefined) {
      labels.push(match[1].trim());
    }
  }
  return [...new Set(labels)].slice(0, 12);
}

function environmentConnectorAppLabels(snapshot: string): readonly string[] {
  const connectorLine = snapshot
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => /^-\s*connector app tools:/iu.test(line));
  if (connectorLine === undefined) {
    return [];
  }
  const connectorList = /connectors:\s*(.+)$/iu.exec(connectorLine)?.[1];
  if (connectorList === undefined) {
    return [];
  }
  const labels = connectorList
    .replace(/\.$/u, "")
    .split(";")
    .map((entry) => entry.trim())
    .map((entry) => /^([a-z0-9][a-z0-9-]*)\b/iu.exec(entry)?.[1]?.toLowerCase())
    .filter((entry): entry is string => entry !== undefined && entry.length > 0 && !entry.startsWith("+"));
  return [...new Set(labels)].slice(0, 12);
}
import { isHandedBack } from "./many-agents-wish.js";
