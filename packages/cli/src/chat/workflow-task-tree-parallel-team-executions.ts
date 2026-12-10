import type { JsonObject, JsonValue } from "@omega/core";
import { OMEGA_CHAT_TASK_SOCIETY_PROTOCOL } from "./task-tree-society/types.js";

export interface ChatWorkflowTaskTreeParallelTeamExecution {
  readonly nodeId: string;
  readonly title: string;
  readonly parallelTeams: readonly string[];
}

export function workflowTaskTreeParallelTeamExecutionsFromJsonObjects(
  values: readonly JsonObject[],
): readonly ChatWorkflowTaskTreeParallelTeamExecution[] | undefined {
  const executions: ChatWorkflowTaskTreeParallelTeamExecution[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    collectParallelTeamExecutions(value, executions, seen, 0);
  }
  return executions.length > 0 ? executions : undefined;
}

export function workflowTaskTreeParallelTeamExecutionsJson(
  executions: readonly ChatWorkflowTaskTreeParallelTeamExecution[],
): JsonValue {
  return executions.map((execution) => ({
    nodeId: execution.nodeId,
    title: execution.title,
    parallelTeams: [...execution.parallelTeams],
  })) as unknown as JsonValue;
}

export function formatWorkflowTaskTreeParallelTeamExecutionsSummary(
  executions: readonly ChatWorkflowTaskTreeParallelTeamExecution[] | undefined,
  options: {
    readonly prefix?: string | false;
    readonly separator?: string;
  } = {},
): string | undefined {
  if (executions === undefined || executions.length === 0) {
    return undefined;
  }
  const separator = options.separator ?? "; ";
  const summary = executions
    .slice(0, 3)
    .map((execution) => `${execution.nodeId} ${execution.parallelTeams.length} team${execution.parallelTeams.length === 1 ? "" : "s"}`)
    .join(separator);
  const extra = executions.length > 3 ? `${separator}+${executions.length - 3} more` : "";
  if (options.prefix === false) {
    return `${summary}${extra}`;
  }
  return `${options.prefix ?? "parallel society executed:"} ${summary}${extra}`;
}

function collectParallelTeamExecutions(
  value: unknown,
  executions: ChatWorkflowTaskTreeParallelTeamExecution[],
  seen: Set<string>,
  depth: number,
): void {
  if (depth > 8) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectParallelTeamExecutions(entry, executions, seen, depth + 1);
    }
    return;
  }
  if (!isJsonObjectValue(value)) {
    return;
  }

  const execution = parseParallelTeamExecution(value);
  if (execution !== undefined) {
    const key = `${execution.nodeId}\u0000${execution.parallelTeams.join("\u0000")}`;
    if (!seen.has(key)) {
      seen.add(key);
      executions.push(execution);
    }
  }

  for (const child of Object.values(value)) {
    collectParallelTeamExecutions(child, executions, seen, depth + 1);
  }
}

function parseParallelTeamExecution(value: JsonObject): ChatWorkflowTaskTreeParallelTeamExecution | undefined {
  const protocol = stringField(value, "protocol");
  const mode = stringField(value, "mode");
  const executes = booleanField(value, "executes");
  if (protocol !== OMEGA_CHAT_TASK_SOCIETY_PROTOCOL && !(mode === "society" && executes === true)) {
    return undefined;
  }
  const parallelTeams = stringArrayField(value, "parallelTeams");
  if (parallelTeams.length === 0) {
    return undefined;
  }
  const node = jsonObjectField(value, "node");
  const nodeId = stringField(node, "id") ?? stringField(value, "nodeId");
  if (nodeId === undefined) {
    return undefined;
  }
  return {
    nodeId,
    title: stringField(node, "title") ?? stringField(value, "title") ?? nodeId,
    parallelTeams,
  };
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

function booleanField(value: JsonObject, key: string): boolean | undefined {
  const field = value[key];
  return typeof field === "boolean" ? field : undefined;
}

function stringArrayField(value: JsonObject, key: string): readonly string[] {
  const field = value[key];
  if (!Array.isArray(field)) {
    return [];
  }
  return field.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}
