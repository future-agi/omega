import type { JsonValue } from "@omega/core";
import type { TaskTreeNodeArtifactInput } from "./types.js";

function jsonValueText(value: JsonValue): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function formatTaskTreeNodeArtifact(input: TaskTreeNodeArtifactInput): string {
  const source = input.source === "task_tree_elastic"
    ? "elastic"
    : input.source === "task_tree_direct" ? "direct" : "society";
  const lines = [
    `Task-tree ${source} node artifact`,
    `Root task: ${input.rootTask}`,
    `Node ${input.node.id}: ${input.node.title}`,
    `Role: ${input.node.role}`,
    `Lane: ${input.node.lane}`,
    `Status: ${input.status ?? "done"}`,
    ...(input.error !== undefined ? [`Error: ${input.error}`] : []),
    "",
    "Result:",
    jsonValueText(input.result),
    "",
    "Objective:",
    input.node.objective,
    "",
    "Prompt:",
    input.prompt,
  ];
  return lines.join("\n");
}
