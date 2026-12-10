import type { JsonObject, ToolDefinition } from "@omega/core";
import {
  omegaTaskDistributionInventory,
  type OmegaTaskDistributionInventory,
} from "./task-distribution-catalog.js";
import {
  omegaTaskTreeCoreInventory,
} from "./task-tree-core-catalog.js";

export type ChatWorkflowTaskTreeExecutionRoute = "background" | "direct" | "elastic" | "society";

export interface ChatWorkflowTaskTreeExecutionRouteCapability {
  readonly available: boolean;
  readonly tools?: readonly string[];
}

export interface ChatWorkflowTaskTreeExecutionCapabilities {
  readonly taskTreeCoreReady?: boolean;
  readonly threeLaneToolsReady?: boolean;
  readonly advanceToolReady?: boolean;
  readonly coreTools?: readonly string[];
  readonly missingCoreTools?: readonly string[];
  readonly organismEntrypoints?: readonly string[];
  readonly workflowCapabilityTools?: readonly string[];
  readonly distributionTools?: readonly string[];
  readonly routes?: {
    readonly background?: ChatWorkflowTaskTreeExecutionRouteCapability;
    readonly direct?: ChatWorkflowTaskTreeExecutionRouteCapability;
    readonly elastic?: ChatWorkflowTaskTreeExecutionRouteCapability;
    readonly society?: ChatWorkflowTaskTreeExecutionRouteCapability;
  };
}

const ROUTES: readonly ChatWorkflowTaskTreeExecutionRoute[] = [
  "background",
  "direct",
  "elastic",
  "society",
];

export interface ChatWorkflowTaskTreeExecutionCapabilityInventory {
  readonly backgroundAdvanceAvailable: boolean;
  readonly directAdvanceAvailable: boolean;
  readonly elasticAdvanceAvailable: boolean;
  readonly societyAdvanceAvailable: boolean;
  readonly capabilities: ChatWorkflowTaskTreeExecutionCapabilities;
}

export function workflowTaskTreeExecutionCapabilitiesForTools(
  tools: readonly ToolDefinition[],
): ChatWorkflowTaskTreeExecutionCapabilityInventory {
  const names = new Set(tools.map((tool) => tool.name));
  const taskTree = omegaTaskTreeCoreInventory(names);
  const distribution = omegaTaskDistributionInventory(names);
  const advanceToolReady = names.has("advance_task_tree");
  const backgroundAdvanceAvailable = advanceToolReady && distribution.background.available;
  const directAdvanceAvailable = advanceToolReady && distribution.direct.tools.includes("run_task_tree_direct");
  const elasticAdvanceAvailable = advanceToolReady && distribution.society.elasticAvailable;
  const societyAdvanceAvailable = advanceToolReady && distribution.society.fixedAvailable;
  return {
    backgroundAdvanceAvailable,
    directAdvanceAvailable,
    elasticAdvanceAvailable,
    societyAdvanceAvailable,
    capabilities: {
      taskTreeCoreReady: taskTree.coreReady,
      threeLaneToolsReady: distribution.threeLaneToolsReady,
      advanceToolReady,
      coreTools: [...taskTree.coreTools],
      missingCoreTools: [...taskTree.missingCoreTools],
      organismEntrypoints: [...taskTree.organismEntrypoints],
      workflowCapabilityTools: [...taskTree.workflowCapabilityTools],
      distributionTools: [...distribution.distributionTools],
      routes: {
        background: capabilityRoute(backgroundAdvanceAvailable, distribution.background.tools),
        direct: capabilityRoute(directAdvanceAvailable, distribution.direct.tools),
        elastic: capabilityRoute(elasticAdvanceAvailable, elasticSocietyTools(distribution)),
        society: capabilityRoute(societyAdvanceAvailable, fixedSocietyTools(distribution)),
      },
    },
  };
}

export function workflowTaskTreeExecutionCapabilitiesFromJsonObjects(
  values: readonly JsonObject[],
): ChatWorkflowTaskTreeExecutionCapabilities | undefined {
  for (const value of values) {
    const capabilities = parseWorkflowTaskTreeExecutionCapabilities(value.executionCapabilities);
    if (capabilities !== undefined) {
      return capabilities;
    }
  }
  return undefined;
}

export function parseWorkflowTaskTreeExecutionCapabilities(
  value: unknown,
): ChatWorkflowTaskTreeExecutionCapabilities | undefined {
  if (!isJsonObjectValue(value)) {
    return undefined;
  }
  const routes = executionCapabilityRoutes(value);
  const taskTreeCoreReady = booleanField(value, "taskTreeCoreReady");
  const threeLaneToolsReady = booleanField(value, "threeLaneToolsReady");
  const advanceToolReady = booleanField(value, "advanceToolReady");
  const coreTools = optionalStringArrayField(value, "coreTools");
  const missingCoreTools = optionalStringArrayField(value, "missingCoreTools");
  const organismEntrypoints = optionalStringArrayField(value, "organismEntrypoints");
  const workflowCapabilityTools = optionalStringArrayField(value, "workflowCapabilityTools");
  const distributionTools = optionalStringArrayField(value, "distributionTools");
  if (
    routes === undefined &&
    taskTreeCoreReady === undefined &&
    threeLaneToolsReady === undefined &&
    advanceToolReady === undefined &&
    coreTools === undefined &&
    missingCoreTools === undefined &&
    organismEntrypoints === undefined &&
    workflowCapabilityTools === undefined &&
    distributionTools === undefined
  ) {
    return undefined;
  }
  return {
    ...(taskTreeCoreReady !== undefined ? { taskTreeCoreReady } : {}),
    ...(threeLaneToolsReady !== undefined ? { threeLaneToolsReady } : {}),
    ...(advanceToolReady !== undefined ? { advanceToolReady } : {}),
    ...(coreTools !== undefined ? { coreTools } : {}),
    ...(missingCoreTools !== undefined ? { missingCoreTools } : {}),
    ...(organismEntrypoints !== undefined ? { organismEntrypoints } : {}),
    ...(workflowCapabilityTools !== undefined ? { workflowCapabilityTools } : {}),
    ...(distributionTools !== undefined ? { distributionTools } : {}),
    ...(routes !== undefined ? { routes } : {}),
  };
}

export function workflowTaskTreeExecutionCapabilitiesJson(
  capabilities: ChatWorkflowTaskTreeExecutionCapabilities,
): JsonObject {
  const routes = executionCapabilityRoutesJson(capabilities.routes);
  return {
    ...(capabilities.taskTreeCoreReady !== undefined ? { taskTreeCoreReady: capabilities.taskTreeCoreReady } : {}),
    ...(capabilities.threeLaneToolsReady !== undefined ? { threeLaneToolsReady: capabilities.threeLaneToolsReady } : {}),
    ...(capabilities.advanceToolReady !== undefined ? { advanceToolReady: capabilities.advanceToolReady } : {}),
    ...(capabilities.coreTools !== undefined ? { coreTools: [...capabilities.coreTools] } : {}),
    ...(capabilities.missingCoreTools !== undefined ? { missingCoreTools: [...capabilities.missingCoreTools] } : {}),
    ...(capabilities.organismEntrypoints !== undefined ? { organismEntrypoints: [...capabilities.organismEntrypoints] } : {}),
    ...(capabilities.workflowCapabilityTools !== undefined
      ? { workflowCapabilityTools: [...capabilities.workflowCapabilityTools] }
      : {}),
    ...(capabilities.distributionTools !== undefined ? { distributionTools: [...capabilities.distributionTools] } : {}),
    ...(routes !== undefined ? { routes } : {}),
  };
}

export function formatWorkflowTaskTreeExecutionRoutesSummary(
  capabilities: ChatWorkflowTaskTreeExecutionCapabilities | undefined,
  options: {
    readonly prefix?: boolean;
    readonly separator?: string;
    readonly style?: "long" | "short";
  } = {},
): string | undefined {
  if (capabilities?.routes === undefined) {
    return undefined;
  }
  const style = options.style ?? "long";
  const separator = options.separator ?? "; ";
  const labels: Record<ChatWorkflowTaskTreeExecutionRoute, string> = style === "short"
    ? {
        background: "bg",
        direct: "dir",
        elastic: "el",
        society: "soc",
      }
    : {
        background: "background",
        direct: "direct",
        elastic: "elastic",
        society: "society",
      };
  const body = ROUTES
    .map((route) => `${labels[route]} ${yesNo(capabilities.routes?.[route]?.available === true, style)}`)
    .join(separator);
  return options.prefix === false ? body : `route capability: ${body}`;
}

export function workflowTaskTreeExecutionRoutesComplete(
  capabilities: ChatWorkflowTaskTreeExecutionCapabilities | undefined,
): boolean {
  if (capabilities?.routes === undefined) {
    return false;
  }
  return ROUTES.every((route) => capabilities.routes?.[route]?.available === true);
}

export function workflowTaskTreeDistributionRoutesReady(
  capabilities: ChatWorkflowTaskTreeExecutionCapabilities | undefined,
): boolean {
  if (capabilities?.routes === undefined) {
    return false;
  }
  if (
    capabilities.taskTreeCoreReady === false ||
    capabilities.threeLaneToolsReady === false ||
    capabilities.advanceToolReady === false
  ) {
    return false;
  }
  return capabilities.routes.background?.available === true &&
    capabilities.routes.direct?.available === true &&
    (
      capabilities.routes.elastic?.available === true ||
      capabilities.routes.society?.available === true
    );
}

function executionCapabilityRoutes(value: JsonObject): ChatWorkflowTaskTreeExecutionCapabilities["routes"] | undefined {
  const rawRoutes = value.routes;
  if (!isJsonObjectValue(rawRoutes)) {
    return undefined;
  }
  const routes = Object.fromEntries(
    ROUTES.flatMap((route) => {
      const capability = executionCapabilityRoute(rawRoutes[route]);
      return capability !== undefined ? [[route, capability]] : [];
    }),
  ) as NonNullable<ChatWorkflowTaskTreeExecutionCapabilities["routes"]>;
  return Object.keys(routes).length > 0 ? routes : undefined;
}

function executionCapabilityRoute(value: unknown): ChatWorkflowTaskTreeExecutionRouteCapability | undefined {
  if (!isJsonObjectValue(value)) {
    return undefined;
  }
  const available = booleanField(value, "available");
  const tools = optionalStringArrayField(value, "tools");
  if (available === undefined && tools === undefined) {
    return undefined;
  }
  return {
    available: available ?? false,
    ...(tools !== undefined ? { tools } : {}),
  };
}

function executionCapabilityRoutesJson(
  routes: ChatWorkflowTaskTreeExecutionCapabilities["routes"] | undefined,
): JsonObject | undefined {
  if (routes === undefined) {
    return undefined;
  }
  const out: JsonObject = {};
  for (const route of ROUTES) {
    const capability = routes[route];
    if (capability !== undefined) {
      out[route] = {
        available: capability.available,
        ...(capability.tools !== undefined ? { tools: [...capability.tools] } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function capabilityRoute(
  available: boolean,
  tools: readonly string[],
): ChatWorkflowTaskTreeExecutionRouteCapability {
  return {
    available,
    tools: [...tools],
  };
}

function elasticSocietyTools(distribution: OmegaTaskDistributionInventory): string[] {
  return distribution.society.tools.filter((tool) =>
    tool === "run_task_tree_elastic" ||
    tool === "advance_task_tree" ||
    tool === "drive_task_tree" ||
    tool === "run_task_tree"
  );
}

function fixedSocietyTools(distribution: OmegaTaskDistributionInventory): string[] {
  return distribution.society.tools.filter((tool) =>
    tool === "run_task_tree_society" ||
    tool === "delegate_to_society"
  );
}

function isJsonObjectValue(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function booleanField(value: JsonObject, key: string): boolean | undefined {
  const field = value[key];
  return typeof field === "boolean" ? field : undefined;
}

function optionalStringArrayField(value: JsonObject, key: string): readonly string[] | undefined {
  const field = value[key];
  if (!Array.isArray(field)) {
    return undefined;
  }
  return field.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

function yesNo(value: boolean, style: "long" | "short"): string {
  if (style === "short") {
    return value ? "y" : "n";
  }
  return value ? "yes" : "no";
}
