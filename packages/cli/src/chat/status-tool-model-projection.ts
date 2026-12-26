import type { JsonObject, JsonValue } from "@omega/core";

const COMMON_KEYS = ["ok", "protocol", "capability"] as const;
const CAPABILITY_KEYS = ["available", "partial", "tools", "missing", "enabled", "ready"] as const;

function object(value: JsonValue | undefined): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function pick(value: JsonValue | undefined, keys: readonly string[]): JsonObject {
  const source = object(value);
  const projected: JsonObject = {};
  if (source === undefined) return projected;
  for (const key of keys) {
    if (source[key] !== undefined) projected[key] = source[key]!;
  }
  return projected;
}

function compactCapabilities(value: JsonValue | undefined): JsonObject {
  const source = object(value);
  const projected: JsonObject = {};
  if (source === undefined) return projected;
  for (const [name, capability] of Object.entries(source)) {
    projected[name] = pick(capability, CAPABILITY_KEYS);
  }
  return projected;
}

function common(value: JsonValue): { source: JsonObject; projected: JsonObject } {
  const source = object(value) ?? {};
  return { source, projected: pick(source, COMMON_KEYS) };
}

export function toolingStatusModelProjection(value: JsonValue): JsonValue {
  const { source, projected } = common(value);
  const drivers = object(source.drivers);
  const mcp = object(source.mcp);
  projected.tools = pick(source.tools, [
    "total",
    "builtin",
    "mcp",
    "readOnly",
    "writesOrActs",
    "destructive",
    "risks",
    "toolSearchEnabled",
    "statusOrgans",
    "names",
  ]);
  projected.browser = pick(drivers?.browser, ["available", "partial", "presentTools", "engine"]);
  if (source.connectors !== undefined) projected.connectors = source.connectors;
  projected.mcp = {
    servers: pick(mcp?.servers, ["total", "trusted", "gated", "unavailable", "names"]),
    bridgedTools: pick(mcp?.bridgedTools, ["total", "names"]),
    supervision: pick(mcp?.supervision, ["tracked", "ready", "degraded", "dead", "breakersOpen", "guidance"]),
  };
  if (source.platform !== undefined) projected.platform = source.platform;
  if (source.latestWorkflow !== undefined) projected.latestWorkflow = source.latestWorkflow;
  if (source.nextActions !== undefined) projected.nextActions = source.nextActions;
  if (source.safety !== undefined) projected.safety = source.safety;
  return projected;
}

export function organismStatusModelProjection(value: JsonValue): JsonValue {
  const { source, projected } = common(value);
  if (source.model !== undefined) projected.model = source.model;
  if (source.agents !== undefined) projected.agents = source.agents;
  if (source.organism !== undefined) projected.organism = source.organism;
  projected.route = pick(source.route, [
    "mode",
    "override",
    "teams",
    "preferredOrganismTaskTreeRoute",
    "recommended",
  ]);
  if (source.lanes !== undefined) projected.lanes = source.lanes;
  projected.capabilities = compactCapabilities(source.capabilities);
  if (source.connectors !== undefined) projected.connectors = source.connectors;
  if (source.evidence !== undefined) {
    projected.evidence = pick(source.evidence, [
      "taskTreeReceiptCount",
      "backgroundTaskCount",
      "latestWorkflow",
    ]);
  }
  if (source.nextActions !== undefined) projected.nextActions = source.nextActions;
  if (source.safety !== undefined) projected.safety = source.safety;
  return projected;
}

export function frameworkStatusModelProjection(value: JsonValue): JsonValue {
  const { source, projected } = common(value);
  const runtimeOrgans = object(source.runtimeOrgans);
  if (source.model !== undefined) projected.model = source.model;
  projected.runtimeOrgans = {
    flagship: pick(runtimeOrgans?.flagship, ["enabled", "partial", "leanMode", "organs"]),
    manifest: pick(runtimeOrgans?.manifest, ["available", "protocol"]),
    contextRot: pick(runtimeOrgans?.contextRot, ["enabled"]),
    foraging: pick(runtimeOrgans?.foraging, ["enabled"]),
    metacognition: pick(runtimeOrgans?.metacognition, ["enabled"]),
    pressure: pick(runtimeOrgans?.pressure, ["enabled"]),
    embodiedCuriosity: pick(runtimeOrgans?.embodiedCuriosity, ["enabled", "embodimentEnabled"]),
    recursiveSelfImprovement: pick(runtimeOrgans?.recursiveSelfImprovement, ["enabled", "optInFlag", "persistsAgentSpec"]),
    toolForge: pick(runtimeOrgans?.toolForge, ["enabled", "visibleTools", "optInFlag"]),
    causalAttribution: pick(runtimeOrgans?.causalAttribution, ["enabled", "lastTraceEvents"]),
    deterministicEval: pick(runtimeOrgans?.deterministicEval, ["enabled"]),
    learning: pick(runtimeOrgans?.learning, ["enabled"]),
  };
  if (source.tools !== undefined) projected.tools = source.tools;
  if (source.latestWorkflow !== undefined) projected.latestWorkflow = source.latestWorkflow;
  if (source.nextActions !== undefined) projected.nextActions = source.nextActions;
  if (source.safety !== undefined) projected.safety = source.safety;
  return projected;
}

export function memoryStatusModelProjection(value: JsonValue): JsonValue {
  const { source, projected } = common(value);
  const memory = object(source.memory);
  const capabilities = object(memory?.capabilities);
  projected.memory = {
    ...pick(memory, ["summary", "recordCount", "learnedCount", "scopes", "recentRecords"]),
    capabilities: {
      ...pick(capabilities, ["searchSupported", "opsSupported", "rollbackSupported", "rollbackMode"]),
      safety: pick(object(capabilities?.safety), [
        "noSecretReads",
        "noModelTurn",
        "noNetwork",
        "noServerStart",
        "contentBehavior",
      ]),
    },
  };
  if (source.sharedBrain !== undefined) projected.sharedBrain = source.sharedBrain;
  if (source.latestWorkflow !== undefined) projected.latestWorkflow = source.latestWorkflow;
  if (source.nextActions !== undefined) projected.nextActions = source.nextActions;
  if (source.safety !== undefined) projected.safety = source.safety;
  return projected;
}
