import type { JsonValue } from "@omega/core";
import { ownField } from "../../own-fields.js";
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

/** The answer that an artifact holds: the text of a node's result, or the whole of an artifact in another form. */
export function taskTreeNodeArtifactAnswer(artifact: string): string {
  const [head, ...rest] = artifact.split("\n\nResult:\n");
  if (rest.length === 0 || !/^Task-tree (?:elastic|direct|society) node artifact\n/u.test(head!)) return artifact;
  const result = rest.join("\n\nResult:\n");
  // The strings of a JSON text hold no line break, so the first one of these ends it.
  const end = result.startsWith("{") ? result.indexOf("\n}\n\nObjective:\n") : -1;
  if (end < 0) return result.split("\n\nObjective:\n")[0]!;
  try {
    const text = ownField(JSON.parse(result.slice(0, end + 2)) as object, "text");
    return typeof text === "string" ? text : result.slice(0, end + 2);
  } catch {
    return result.slice(0, end + 2);
  }
}
