import type { JsonObject, JsonValue } from "@omega/core";
import type { ChatWorkflowTaskTreeParallelTeamExecution } from "./workflow-task-tree-parallel-team-executions.js";

export interface ChatWorkflowTaskTreeParallelTeamRoute {
  readonly nodeId: string;
  readonly title: string;
  readonly parallelTeams: readonly string[];
}

export function workflowTaskTreeParallelTeamRoutesFromJsonObjects(
  values: readonly JsonObject[],
): readonly ChatWorkflowTaskTreeParallelTeamRoute[] | undefined {
  const routes: ChatWorkflowTaskTreeParallelTeamRoute[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const parsed = parseWorkflowTaskTreeParallelTeamRoutes(value.readySocietyParallelTeamRoutes);
    if (parsed === undefined) {
      continue;
    }
    for (const route of parsed) {
      const key = `${route.nodeId}\u0000${route.parallelTeams.join("\u0000")}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      routes.push(route);
    }
  }
  return routes.length > 0 ? routes : undefined;
}

export function parseWorkflowTaskTreeParallelTeamRoutes(
  value: unknown,
): readonly ChatWorkflowTaskTreeParallelTeamRoute[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const routes = value.flatMap((entry) => {
    if (!isJsonObjectValue(entry)) {
      return [];
    }
    const nodeId = stringField(entry, "nodeId");
    const parallelTeams = stringArrayField(entry, "parallelTeams");
    if (nodeId === undefined || parallelTeams.length === 0) {
      return [];
    }
    return [{
      nodeId,
      title: stringField(entry, "title") ?? nodeId,
      parallelTeams,
    }];
  });
  return routes.length > 0 ? routes : undefined;
}

export function workflowTaskTreeParallelTeamRoutesJson(
  routes: readonly ChatWorkflowTaskTreeParallelTeamRoute[],
): JsonValue {
  return routes.map((route) => ({
    nodeId: route.nodeId,
    title: route.title,
    parallelTeams: [...route.parallelTeams],
  })) as unknown as JsonValue;
}

export function formatWorkflowTaskTreeParallelTeamRoutesSummary(
  routes: readonly ChatWorkflowTaskTreeParallelTeamRoute[] | undefined,
  options: {
    readonly prefix?: string | false;
    readonly separator?: string;
  } = {},
): string | undefined {
  if (routes === undefined || routes.length === 0) {
    return undefined;
  }
  const separator = options.separator ?? "; ";
  const summary = routes
    .slice(0, 3)
    .map((route) => `${route.nodeId} ${route.parallelTeams.length} team${route.parallelTeams.length === 1 ? "" : "s"}`)
    .join(separator);
  const extra = routes.length > 3 ? `${separator}+${routes.length - 3} more` : "";
  if (options.prefix === false) {
    return `${summary}${extra}`;
  }
  return `${options.prefix ?? "parallel society:"} ${summary}${extra}`;
}

export function workflowTaskTreeParallelTeamRouteAction(input: {
  readonly routes: readonly ChatWorkflowTaskTreeParallelTeamRoute[] | undefined;
  readonly executions?: readonly ChatWorkflowTaskTreeParallelTeamExecution[] | undefined;
  readonly hasAdvanceTaskTree: boolean;
  readonly hasFixedSociety: boolean;
}): string | undefined {
  const route = workflowTaskTreePendingParallelTeamRoutes({
    routes: input.routes,
    executions: input.executions,
  })?.[0];
  if (route === undefined) {
    return undefined;
  }
  const teamList = route.parallelTeams.join(", ");
  if (!input.hasAdvanceTaskTree || !input.hasFixedSociety) {
    return `Ready contracted workstream society node ${route.nodeId} needs fixed-society parallel teams (${teamList}); attach advance_task_tree plus run_task_tree_society/delegate_to_society before claiming fixed-team execution.`;
  }
  return `Call advance_task_tree with route society for ${route.nodeId}; fixed society will seed parallelTeams (${teamList}). Use route auto only as an explicit fixed-society compatibility escape.`;
}

export function workflowTaskTreePendingParallelTeamRoutes(input: {
  readonly routes: readonly ChatWorkflowTaskTreeParallelTeamRoute[] | undefined;
  readonly executions?: readonly ChatWorkflowTaskTreeParallelTeamExecution[] | undefined;
}): readonly ChatWorkflowTaskTreeParallelTeamRoute[] | undefined {
  if (input.routes === undefined || input.routes.length === 0) {
    return undefined;
  }
  const executedNodeIds = new Set((input.executions ?? []).map((execution) => execution.nodeId));
  if (executedNodeIds.size === 0) {
    return input.routes;
  }
  const pending = input.routes.filter((route) => !executedNodeIds.has(route.nodeId));
  return pending.length > 0 ? pending : undefined;
}

function isJsonObjectValue(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: JsonObject, key: string): string | undefined {
  const field = value[key];
  return typeof field === "string" && field.trim().length > 0 ? field : undefined;
}

function stringArrayField(value: JsonObject, key: string): readonly string[] {
  const field = value[key];
  if (!Array.isArray(field)) {
    return [];
  }
  return field.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}
