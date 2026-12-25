import type { JsonObject } from "@omega/core";
import {
  isJsonObject,
  numberField,
  oneLine,
  stringField,
  truncateText,
} from "./utils.js";
import { ORCHESTRATION_OUTCOME_TOOL_NAME, orchestrationScriptOutcomeLines } from "./orchestration-script-outcome.js";

export function statusToolCardDetail(name: string, content: JsonObject): string | undefined {
  const lines = statusToolSummaryLines(name, content);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

export function statusToolSummary(name: string, content: JsonObject): string | undefined {
  const lines = statusToolSummaryLines(name, content);
  return lines.length > 0 ? lines.join(" · ") : undefined;
}

function statusToolSummaryLines(name: string, content: JsonObject): readonly string[] {
  switch (name) {
    case "society_status":
      return societyStatusLines(content);
    case "workflow_status":
      return workflowStatusLines(content);
    case "organism_status":
      return organismStatusLines(content);
    case "memory_status":
      return memoryStatusLines(content);
    case "tooling_status":
      return toolingStatusLines(content);
    case "framework_status":
      return frameworkStatusLines(content);
    case "harness_status":
      return harnessStatusLines(content);
    case "component_status":
      return componentStatusLines(content);
    case "realtime_status":
      return realtimeStatusLines(content);
    case "safety_status":
      return safetyStatusLines(content);
    case ORCHESTRATION_OUTCOME_TOOL_NAME:
      return orchestrationScriptOutcomeLines(name, content);
    case "forget":
      return forgetCardLines(content);
    default:
      return [];
  }
}

/** The card of the chat's `forget` tool: what was erased, in the memory's own words, or that nothing was. */
export function forgetCardLines(content: JsonObject): readonly string[] {
  const count = numberField(content, "forgotten");
  if (count === undefined) return [];
  const quoted = (value: unknown): string => `“${truncateText(oneLine(String(value)), 160)}”`;
  const list = (field: string): JsonObject[] => (Array.isArray(content[field]) ? content[field] : []).filter(isJsonObject);
  const unverified = new Set(list("proof").flatMap((item, index) => (item["verified"] === false ? [index] : [])));
  const erased = Array.isArray(content["erased"]) ? content["erased"] : [], failed = list("failed"), left = list("stillStored").length, more = numberField(content, "moreStored") ?? 0;
  return [
    ...(erased.length > 0 ? erased.map((text, index) => `${unverified.has(index) ? "erased, not confirmed" : "erased for good"}: ${quoted(text)}`)
      : count > 0 ? [`erased for good: ${count} ${count === 1 ? "memory" : "memories"}`]
        : content["reason"] === "which_memory" ? ["nothing erased: it is not clear which memory is meant"]
          : failed.length === 0 ? [`nothing erased: ${content["ok"] === false ? "memory could not be read" : "no memory matches"}`] : []),
    ...failed.map((item) => `not erased: ${truncateText(oneLine(stringField(item, "reason") ?? "the delete failed"), 160)}`),
    ...(left > 0 ? [more > 0 ? `still stored: ${left} and ${more} more memories say the same` : `still stored: ${left} other ${left === 1 ? "memory says" : "memories say"} the same`] : [])
  ];
}

/** The one line of the collapsed card: the first line of the full card, or the counts when only a part was erased. */
export function forgetCardSummary(content: JsonObject): string | undefined {
  const count = numberField(content, "forgotten") ?? 0, failed = Array.isArray(content["failed"]) ? content["failed"].length : 0;
  return count > 0 && failed > 0 ? `${count} erased for good, ${failed} not erased` : forgetCardLines(content)[0];
}

function societyStatusLines(content: JsonObject): readonly string[] {
  const taskDistribution = jsonObjectField(content, "taskDistribution");
  const lanes = jsonObjectField(taskDistribution, "lanes");
  const latestWorkflow = jsonObjectField(content, "latestWorkflow");
  const organismEvidence = jsonObjectField(latestWorkflow, "organismEvidence");
  const routes = stringField(organismEvidence, "routes");
  return [
    `society three-lane ${yesNoUnknown(booleanField(taskDistribution, "threeLaneBreakdown"))}` +
      ` · bg ${yesNoUnknown(booleanField(lanes, "background"))}` +
      ` · soc ${yesNoUnknown(booleanField(lanes, "society"))}` +
      ` · dir ${yesNoUnknown(booleanField(lanes, "direct"))}` +
      (routes !== undefined ? ` · routes ${routes}` : "") +
      latestWorkflowActionSuffix(latestWorkflow),
    ...nextActionLines(content),
  ];
}

function workflowStatusLines(content: JsonObject): readonly string[] {
  const route = jsonObjectField(content, "route");
  const latest = jsonObjectField(content, "latest");
  const taskTree = jsonObjectField(content, "taskTree");
  const latestTaskTree = jsonObjectField(latest, "taskTree");
  const laneStatus = jsonObjectField(taskTree, "lanes");
  const organismEvidence = jsonObjectField(latest, "organismEvidence");
  const routeMode = stringField(latest, "routeMode") ?? stringField(route, "mode") ?? "unknown";
  const lanes = stringField(organismEvidence, "lanes");
  const organs = stringField(organismEvidence, "organs");
  const routes = stringField(organismEvidence, "routes");
  return [
    `workflow ${routeMode} · latest ${yesNoUnknown(booleanField(latest, "available"))}` +
      ` · three-lane ${yesNoUnknown(booleanField(taskTree, "threeLaneToolsReady"))}` +
      laneAvailabilitySuffix(laneStatus),
    ...(arrayLength(latestTaskTree, "parallelTeamRoutes") > 0
      ? [`soc teams ready ${arrayLength(latestTaskTree, "parallelTeamRoutes")}`]
      : []),
    ...(arrayLength(latestTaskTree, "parallelTeamExecutions") > 0
      ? [`soc teams executed ${arrayLength(latestTaskTree, "parallelTeamExecutions")}`]
      : []),
    ...evidenceLines(lanes, organs, routes),
    ...nextActionLines(content),
  ];
}

function organismStatusLines(content: JsonObject): readonly string[] {
  const organism = jsonObjectField(content, "organism");
  const lanes = jsonObjectField(content, "lanes");
  const evidence = jsonObjectField(content, "evidence");
  const organismEvidence = jsonObjectField(evidence, "organismEvidence");
  const routes = stringField(organismEvidence, "routes");
  const evidenceLanes = stringField(organismEvidence, "lanes");
  const organs = stringField(organismEvidence, "organs");
  return [
    `organism full ${yesNoUnknown(booleanField(organism, "fullCapabilityVisible"))}` +
      ` · core ${yesNoUnknown(booleanField(organism, "taskTreeCoreReady"))}` +
      ` · organs ${yesNoUnknown(booleanField(organism, "statusOrgansReady"))}` +
      ` · three-lane ${yesNoUnknown(booleanField(organism, "threeLaneToolsReady"))}` +
      laneAvailabilitySuffix(lanes),
    ...evidenceLines(evidenceLanes, organs, routes),
    ...nextActionLines(content),
  ];
}

function memoryStatusLines(content: JsonObject): readonly string[] {
  const memory = jsonObjectField(content, "memory");
  const scopes = jsonObjectField(memory, "scopes");
  const counts = jsonObjectField(scopes, "counts");
  const brain = jsonObjectField(content, "sharedBrain");
  const living = jsonObjectField(content, "livingMemory");
  const latestWorkflow = jsonObjectField(content, "latestWorkflow");
  const memoryEvidence = jsonObjectField(latestWorkflow, "memoryEvidence");
  const livingLine = Object.keys(living).length > 0
    ? [
        `living recall ${numberField(living, "recallCount") ?? 0}` +
          ` · episodes ${numberField(living, "episodesSinceLastDream") ?? numberField(living, "episodesCaptured") ?? 0}` +
          ` · dreams ${numberField(living, "dreamCount") ?? 0}` +
          (booleanField(living, "dreamReady") === true ? " · /dream ready" : "")
      ]
    : [];
  return [
    `memory records ${numberField(memory, "recordCount") ?? 0}` +
      ` · conventions ${numberField(memory, "learnedCount") ?? 0}` +
      ` · workspace ${numberField(counts, "workspace") ?? 0}` +
      ` · session ${numberField(counts, "session") ?? 0}` +
      ` · brain ${yesNoUnknown(booleanField(brain, "attached"))}` +
      ` · shared ${yesNoUnknown(booleanField(brain, "shared"))}`,
    ...livingLine,
    workflowEvidenceLine("memory workflow", latestWorkflow, memoryEvidence),
    ...nextActionLines(content),
  ];
}

function toolingStatusLines(content: JsonObject): readonly string[] {
  const tools = jsonObjectField(content, "tools");
  const mcp = jsonObjectField(content, "mcp");
  const mcpServers = jsonObjectField(mcp, "servers");
  const bridgedTools = jsonObjectField(mcp, "bridgedTools");
  const smartRouting = jsonObjectField(mcp, "smartRouting");
  const connectors = jsonObjectField(content, "connectors");
  const drivers = jsonObjectField(content, "drivers");
  const browser = jsonObjectField(drivers, "browser");
  const latestWorkflow = jsonObjectField(content, "latestWorkflow");
  const toolingEvidence = jsonObjectField(latestWorkflow, "toolingEvidence");
  const routingLine = booleanField(smartRouting, "active") === true
    ? [
        `mcp smart routing on · deferred ${numberField(smartRouting, "deferredCount") ?? 0}` +
          ` · saved ~${numberField(smartRouting, "savedTokens") ?? 0} tok (-${numberField(smartRouting, "savingsPct") ?? 0}%)`
      ]
    : [];
  return [
    `tooling tools ${numberField(tools, "total") ?? 0}` +
      ` · mcp ${numberField(tools, "mcp") ?? 0}` +
      ` · writes ${numberField(tools, "writesOrActs") ?? 0}` +
      ` · search ${yesNoUnknown(booleanField(tools, "toolSearchEnabled"))}`,
    `tooling platform servers ${numberField(mcpServers, "total") ?? 0}` +
      ` · bridged ${numberField(bridgedTools, "total") ?? 0}` +
      ` · browser ${yesNoUnknown(booleanField(browser, "available"))}` +
      ` · connectors ${numberField(connectors, "configured") ?? 0}`,
    ...routingLine,
    workflowEvidenceLine("tooling workflow", latestWorkflow, toolingEvidence),
    ...nextActionLines(content),
  ];
}

function frameworkStatusLines(content: JsonObject): readonly string[] {
  const runtimeOrgans = jsonObjectField(content, "runtimeOrgans");
  const flagship = jsonObjectField(runtimeOrgans, "flagship");
  const forge = jsonObjectField(runtimeOrgans, "toolForge");
  const rsi = jsonObjectField(runtimeOrgans, "recursiveSelfImprovement");
  const why = jsonObjectField(runtimeOrgans, "causalAttribution");
  const latestWorkflow = jsonObjectField(content, "latestWorkflow");
  const frameworkEvidence = jsonObjectField(latestWorkflow, "frameworkEvidence");
  return [
    `framework flagship ${yesNoUnknown(booleanField(flagship, "enabled"))}` +
      ` · forge ${yesNoUnknown(booleanField(forge, "enabled"))}` +
      ` · rsi ${yesNoUnknown(booleanField(rsi, "enabled"))}` +
      ` · why ${yesNoUnknown(booleanField(why, "enabled"))}` +
      ` · traces ${numberField(why, "lastTraceEvents") ?? 0}`,
    workflowEvidenceLine("framework workflow", latestWorkflow, frameworkEvidence),
    ...nextActionLines(content),
  ];
}

function harnessStatusLines(content: JsonObject): readonly string[] {
  const runtime = jsonObjectField(content, "runtime");
  const reality = jsonObjectField(content, "realityKernel");
  const quorum = jsonObjectField(reality, "quorum");
  const promotion = jsonObjectField(content, "promotionKernel");
  const verifiedPaths = jsonObjectField(content, "verifiedPaths");
  const release = jsonObjectField(verifiedPaths, "release");
  const memory = jsonObjectField(verifiedPaths, "memory");
  const toolAdmission = jsonObjectField(verifiedPaths, "toolAdmission");
  const latestWorkflow = jsonObjectField(content, "latestWorkflow");
  const harnessEvidence = jsonObjectField(latestWorkflow, "harnessEvidence");
  return [
    `harness attached ${yesNoUnknown(booleanField(runtime, "attachedToChat"))}` +
      ` · durable ${yesNoUnknown(booleanField(runtime, "durable"))}` +
      ` · quorum ${yesNoUnknown(booleanField(quorum, "available"))}` +
      ` · refute ${yesNoUnknown(booleanField(quorum, "refutationOracleSupported"))}`,
    `harness promote release ${yesNoUnknown(booleanField(release, "available"))}` +
      ` · memory ${yesNoUnknown(booleanField(memory, "available"))}` +
      ` · tools ${yesNoUnknown(booleanField(toolAdmission, "available"))}` +
      ` · ledger ${yesNoUnknown(booleanField(promotion, "durableLedger"))}`,
    workflowEvidenceLine("harness workflow", latestWorkflow, harnessEvidence),
    ...nextActionLines(content),
  ];
}

function componentStatusLines(content: JsonObject): readonly string[] {
  const release = jsonObjectField(content, "release");
  const coverage = jsonObjectField(release, "coverage");
  const localWiring = jsonObjectField(content, "localWiring");
  const modelTools = jsonObjectField(content, "modelTools");
  const latestWorkflow = jsonObjectField(content, "latestWorkflow");
  const componentEvidence = jsonObjectField(latestWorkflow, "componentEvidence");
  return [
    `component release ${stringField(release, "status") ?? "unknown"}` +
      ` · coverage ${numberField(coverage, "ready") ?? 0}/${numberField(coverage, "total") ?? 0}` +
      ` · local ${stringField(localWiring, "status") ?? "unknown"}` +
      ` · wired ${numberField(localWiring, "wired") ?? 0}/${numberField(localWiring, "requiredAreas") ?? 0}`,
    `component tools ${numberField(modelTools, "total") ?? 0}` +
      ` · status-organs ${arrayLength(modelTools, "statusOrgans")}`,
    workflowEvidenceLine("component workflow", latestWorkflow, componentEvidence),
    ...nextActionLines(content),
  ];
}

function realtimeStatusLines(content: JsonObject): readonly string[] {
  const realtime = jsonObjectField(content, "realtime");
  const personalProcess = jsonObjectField(realtime, "personalProcess");
  const notification = jsonObjectField(realtime, "notificationReceipt");
  const latestWorkflow = jsonObjectField(content, "latestWorkflow");
  const realtimeEvidence = jsonObjectField(latestWorkflow, "realtimeEvidence");
  return [
    `realtime attached ${yesNoUnknown(booleanField(realtime, "attached"))}` +
      ` · server ${stringField(realtime, "serverSource") ?? "unknown"}` +
      ` · personal ${stringField(personalProcess, "status") ?? "none"}` +
      ` · active ${numberField(personalProcess, "activeRealtimeSessions") ?? 0}`,
    `realtime notify ${stringField(notification, "status") ?? "unknown"}` +
      ` · requested ${yesNoUnknown(booleanField(notification, "requested"))}`,
    workflowEvidenceLine("realtime workflow", latestWorkflow, realtimeEvidence),
    ...nextActionLines(content),
  ];
}

function safetyStatusLines(content: JsonObject): readonly string[] {
  const permission = jsonObjectField(content, "permission");
  const autoApproval = jsonObjectField(permission, "autoApproval");
  const approvals = jsonObjectField(permission, "sessionApprovedShellPrefixes");
  const sandbox = jsonObjectField(content, "sandbox");
  const configuredReadRoots = jsonObjectField(sandbox, "configuredReadRoots");
  const extraReadRoots = jsonObjectField(sandbox, "extraReadRoots");
  const gates = jsonObjectField(content, "gates");
  const latestWorkflow = jsonObjectField(content, "latestWorkflow");
  const safetyEvidence = jsonObjectField(latestWorkflow, "safetyEvidence");
  return [
    `safety mode ${stringField(permission, "mode") ?? "unknown"}` +
      ` · blocked ${yesNoUnknown(booleanField(autoApproval, "mutationsBlocked"))}` +
      ` · shell ${yesNoUnknown(booleanField(autoApproval, "shellCommands"))}` +
      ` · approvals ${numberField(approvals, "count") ?? 0}` +
      ` · reads ${numberField(configuredReadRoots, "count") ?? 0}+${numberField(extraReadRoots, "count") ?? 0}`,
    `safety merge ${truncateText(oneLine(stringField(gates, "backgroundMerge") ?? "unknown"), 72)}`,
    workflowEvidenceLine("safety workflow", latestWorkflow, safetyEvidence),
    ...nextActionLines(content),
  ];
}

function laneAvailabilitySuffix(content: JsonObject): string {
  if (Object.keys(content).length === 0) {
    return "";
  }
  return ` · bg ${yesNoUnknown(booleanField(jsonObjectField(content, "background"), "available"))}` +
    ` · soc ${yesNoUnknown(booleanField(jsonObjectField(content, "society"), "available"))}` +
    ` · dir ${yesNoUnknown(booleanField(jsonObjectField(content, "direct"), "available"))}`;
}

function workflowEvidenceLine(label: string, latestWorkflow: JsonObject, evidence: JsonObject): string {
  return `${label} ${yesNoUnknown(booleanField(latestWorkflow, "present"))}` +
    ` · signals ${arrayLength(evidence, "workflowSignals")}` +
    latestWorkflowActionSuffix(latestWorkflow);
}

function latestWorkflowActionSuffix(latestWorkflow: JsonObject): string {
  const organismStatusActions = stringArrayField(jsonObjectField(latestWorkflow, "organismStatus"), "nextActions");
  const preflightActions = stringArrayField(jsonObjectField(jsonObjectField(latestWorkflow, "taskTree"), "preflightAudit"), "nextActions");
  const actions = organismStatusActions.length > 0 ? organismStatusActions : preflightActions;
  const firstAction = actions[0];
  return firstAction !== undefined
    ? ` · workflow action${actions.length > 1 ? ` (+${actions.length - 1})` : ""} ${truncateText(oneLine(firstAction), 120)}`
    : "";
}

function evidenceLines(lanes: string | undefined, organs: string | undefined, routes: string | undefined): readonly string[] {
  const parts = [
    lanes !== undefined ? `lanes ${lanes}` : undefined,
    organs !== undefined ? `organs ${organs}` : undefined,
    routes !== undefined ? `routes ${routes}` : undefined,
  ].filter((item): item is string => item !== undefined);
  return parts.length > 0 ? [`evidence ${parts.join(" · ")}`] : [];
}

function nextActionLines(content: JsonObject): readonly string[] {
  const actions = stringArrayField(content, "nextActions");
  const firstAction = actions[0];
  return firstAction !== undefined
    ? [`action${actions.length > 1 ? ` (+${actions.length - 1})` : ""} ${truncateText(oneLine(firstAction), 180)}`]
    : [];
}

function jsonObjectField(content: JsonObject, key: string): JsonObject {
  const value = content[key];
  return value !== undefined && isJsonObject(value) ? value : {};
}

function stringArrayField(content: JsonObject, key: string): readonly string[] {
  const value = content[key];
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string");
}

function booleanField(content: JsonObject, key: string): boolean | undefined {
  const value = content[key];
  return typeof value === "boolean" ? value : undefined;
}

function arrayLength(content: JsonObject, key: string): number {
  const value = content[key];
  return Array.isArray(value) ? value.length : 0;
}

function yesNoUnknown(value: boolean | undefined): string {
  if (value === undefined) {
    return "?";
  }
  return value ? "y" : "n";
}
